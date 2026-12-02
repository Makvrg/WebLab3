import IORedis from 'ioredis';
import { config } from '../config.js';

const JOB_KEY_PREFIX = 'rag:job:';
const LAST_INDEX_KEY = 'rag:meta:last_index';
const ACTIVE_JOB_KEY = 'rag:meta:active_job';
const INDEX_LOCK_KEY = 'rag:lock:indexing';
const INDEX_LOCK_TTL_SECONDS = 180;
const RELEASE_INDEX_LOCK_LUA = [
    "if redis.call('get', KEYS[1]) == ARGV[1]",
    "then return redis.call('del', KEYS[1])",
    'else return 0 end',
].join(' ');
const JOB_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_MEMORY_JOBS = 100;
const ACTIVE_STATUSES = new Set(['QUEUED', 'PROCESSING']);

const memoryJobs = new Map();
let memoryLastIndexMeta = null;
let memoryActiveJobId = null;
let memoryIndexingLockJobId = null;
let redisClient = null;

function getRedisClient() {
    if (!redisClient) {
        redisClient = new IORedis(config.rag.redisUrl, {
            maxRetriesPerRequest: null,
            enableReadyCheck: false,
        });
        redisClient.on('error', (err) => {
            console.warn('[RagJobStore] Ошибка подключения к Redis:', err?.message || err);
        });
    }
    return redisClient;
}

function rememberJobInMemory(job) {
    if (!job?.jobId) {
        return;
    }
    if (memoryJobs.has(job.jobId)) {
        memoryJobs.delete(job.jobId);
    }
    memoryJobs.set(job.jobId, job);

    while (memoryJobs.size > MAX_MEMORY_JOBS) {
        const oldestKey = memoryJobs.keys().next().value;
        if (oldestKey !== undefined) {
            memoryJobs.delete(oldestKey);
        } else {
            break;
        }
    }
}

async function safeRedisSet(key, value, ttlSeconds = null) {
    try {
        const client = getRedisClient();
        const serialized = JSON.stringify(value);
        if (ttlSeconds) {
            await client.set(key, serialized, 'EX', ttlSeconds);
        } else {
            await client.set(key, serialized);
        }
    } catch (err) {
        console.warn(`[RagJobStore] Не удалось записать ключ ${key} в Redis:`, err?.message || err);
    }
}

async function safeRedisGetJson(key) {
    try {
        const raw = await getRedisClient().get(key);
        if (!raw) {
            return null;
        }
        return JSON.parse(raw);
    } catch (err) {
        console.warn(`[RagJobStore] Не удалось прочитать ключ ${key} из Redis:`, err?.message || err);
        return null;
    }
}

async function safeRedisDelete(key) {
    try {
        await getRedisClient().del(key);
    } catch (err) {
        console.warn(`[RagJobStore] Не удалось удалить ключ ${key} из Redis:`, err?.message || err);
    }
}

export async function createJob({ jobId, userId, originalFileName, recreateCollection }) {
    const nowIso = new Date().toISOString();
    const record = {
        jobId: String(jobId),
        userId: userId ?? null,
        originalFileName: originalFileName || 'result.json',
        recreateCollection: Boolean(recreateCollection),
        status: 'QUEUED',
        stage: 'QUEUED',
        processedChunks: 0,
        totalChunks: 0,
        message: 'Задача поставлена в очередь индексации',
        stats: null,
        error: null,
        createdAt: nowIso,
        updatedAt: nowIso,
    };

    rememberJobInMemory(record);
    memoryActiveJobId = record.jobId;

    await Promise.all([
        safeRedisSet(`${JOB_KEY_PREFIX}${record.jobId}`, record, JOB_TTL_SECONDS),
        safeRedisSet(ACTIVE_JOB_KEY, { jobId: record.jobId }),
    ]);

    return record;
}

export async function updateJob(jobId, patch) {
    const id = String(jobId);
    const existing = (await getJob(id)) || {
        jobId: id,
        userId: patch.userId ?? null,
        originalFileName: patch.originalFileName ?? null,
        recreateCollection: patch.recreateCollection ?? true,
        createdAt: new Date().toISOString(),
    };

    const nowIso = new Date().toISOString();
    const updated = {
        ...existing,
        ...patch,
        jobId: id,
        updatedAt: nowIso,
    };

    rememberJobInMemory(updated);

    const tasks = [safeRedisSet(`${JOB_KEY_PREFIX}${id}`, updated, JOB_TTL_SECONDS)];

    if (ACTIVE_STATUSES.has(updated.status)) {
        memoryActiveJobId = id;
        tasks.push(safeRedisSet(ACTIVE_JOB_KEY, { jobId: id }));
    } else if (updated.status === 'COMPLETED' || updated.status === 'FAILED') {
        if (memoryActiveJobId === id) {
            memoryActiveJobId = null;
            tasks.push(safeRedisDelete(ACTIVE_JOB_KEY));
        } else if (memoryActiveJobId === null) {
            const storedActive = await safeRedisGetJson(ACTIVE_JOB_KEY);
            if (storedActive?.jobId === id) {
                tasks.push(safeRedisDelete(ACTIVE_JOB_KEY));
            }
        }
    }

    if (updated.status === 'COMPLETED' && updated.stats) {
        const meta = {
            lastIndexedAt: nowIso,
            periodStart: updated.stats.periodStart ?? null,
            periodEnd: updated.stats.periodEnd ?? null,
            totalRawMessages: updated.stats.totalRawMessages ?? 0,
            cleanedCount: updated.stats.cleanedCount ?? 0,
            chunkCount: updated.stats.chunkCount ?? 0,
            originalFileName: updated.originalFileName ?? null,
            jobId: id,
        };
        memoryLastIndexMeta = meta;
        tasks.push(safeRedisSet(LAST_INDEX_KEY, meta));
    }

    await Promise.all(tasks);
    return updated;
}

export async function getJob(jobId) {
    if (!jobId) {
        return null;
    }
    const id = String(jobId);
    const inMem = memoryJobs.get(id);
    if (inMem) {
        return inMem;
    }

    const fromRedis = await safeRedisGetJson(`${JOB_KEY_PREFIX}${id}`);
    if (fromRedis) {
        rememberJobInMemory(fromRedis);
        return fromRedis;
    }
    return null;
}

export async function getLastIndexMeta() {
    if (memoryLastIndexMeta) {
        return memoryLastIndexMeta;
    }
    const fromRedis = await safeRedisGetJson(LAST_INDEX_KEY);
    if (fromRedis) {
        memoryLastIndexMeta = fromRedis;
        return fromRedis;
    }
    return null;
}

export async function getActiveJob(verifyInQueue = null) {
    let activeId = memoryActiveJobId;
    if (!activeId) {
        const stored = await safeRedisGetJson(ACTIVE_JOB_KEY);
        activeId = stored?.jobId ?? null;
    }
    if (!activeId) {
        return null;
    }

    const job = await getJob(activeId);
    if (!job || !ACTIVE_STATUSES.has(job.status)) {
        if (memoryActiveJobId === activeId) {
            memoryActiveJobId = null;
            await safeRedisDelete(ACTIVE_JOB_KEY);
        } else if (memoryActiveJobId === null) {
            const stored = await safeRedisGetJson(ACTIVE_JOB_KEY);
            if (stored?.jobId === activeId) {
                await safeRedisDelete(ACTIVE_JOB_KEY);
            }
        }
        return null;
    }

    if (typeof verifyInQueue === 'function') {
        const stillActive = await verifyInQueue(job.jobId);
        if (stillActive === false) {
            await updateJob(job.jobId, {
                status: 'FAILED',
                stage: 'FAILED',
                message: 'Задача индексации прервана перезапуском сервера',
                error: 'Индексация была прервана (воркер перезапущен или не найден в очереди)',
            });
            return null;
        }
    }

    return job;
}

export async function tryAcquireIndexingLock(jobId) {
    const lockOwner = String(jobId);
    if (memoryIndexingLockJobId !== null) {
        return { acquired: false, activeJobId: memoryIndexingLockJobId };
    }

    // Занимаем локальный флаг синхронно до любого await, чтобы исключить гонку в текущем процессе
    memoryIndexingLockJobId = lockOwner;

    try {
        const result = await getRedisClient().set(
            INDEX_LOCK_KEY,
            lockOwner,
            'EX',
            INDEX_LOCK_TTL_SECONDS,
            'NX'
        );
        if (result === 'OK') {
            return { acquired: true, activeJobId: lockOwner };
        }

        const holderId = await getRedisClient().get(INDEX_LOCK_KEY).catch(() => null);
        if (memoryIndexingLockJobId === lockOwner) {
            memoryIndexingLockJobId = null;
        }
        return { acquired: false, activeJobId: holderId || null };
    } catch (err) {
        console.warn('[RagJobStore] Не удалось захватить блокировку в Redis, используется локальная блокировка:', err?.message || err);
        return { acquired: true, activeJobId: lockOwner };
    }
}

export async function releaseIndexingLock(jobId) {
    const lockOwner = String(jobId);
    if (memoryIndexingLockJobId === lockOwner) {
        memoryIndexingLockJobId = null;
    }

    try {
        await getRedisClient().eval(
            RELEASE_INDEX_LOCK_LUA,
            1,
            INDEX_LOCK_KEY,
            lockOwner
        );
    } catch (err) {
        console.warn('[RagJobStore] Не удалось освободить блокировку в Redis:', err?.message || err);
    }
}

export async function closeJobStore() {
    if (!redisClient) {
        return;
    }
    const client = redisClient;
    redisClient = null;
    try {
        await client.quit();
    } catch {
        client.disconnect();
    }
}
