import Busboy from 'busboy';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { readJsonBody, sendJson } from '../http/httpUtils.js';
import { authenticateRequest } from '../security/jwtVerifier.js';
import { getCollectionStats } from './qdrantClient.js';
import {
    getActiveJob,
    getJob,
    getLastIndexMeta,
    releaseIndexingLock,
    tryAcquireIndexingLock,
} from './ragJobStore.js';
import { enqueueIndexingJob, ragIndexQueue } from './ragQueue.js';
import { answerQuestion } from './ragService.js';

const ADMIN_ROLE = 'ADMIN';
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const BULL_ACTIVE_STATES = new Set(['waiting', 'active', 'delayed', 'waiting-children', 'prioritized']);

async function isBullJobActive(jobId) {
    try {
        const bullJob = await ragIndexQueue.getJob(jobId);
        if (!bullJob) {
            return false;
        }
        const state = await bullJob.getState();
        return BULL_ACTIVE_STATES.has(state);
    } catch (err) {
        console.warn(`[RagHandler] Не удалось проверить состояние задачи ${jobId} в BullMQ:`, err?.message || err);
        return true;
    }
}

function parseBooleanFlag(value, defaultValue = true) {
    if (typeof value !== 'string') {
        return defaultValue;
    }
    const normalized = value.trim().toLowerCase();
    if (normalized === 'false' || normalized === '0' || normalized === 'no') {
        return false;
    }
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
        return true;
    }
    return defaultValue;
}

function createHttpError(status, message) {
    const error = new Error(message);
    error.httpStatus = status;
    return error;
}

function parseMultipartUpload(req, targetFilePath) {
    return new Promise((resolve, reject) => {
        const busboy = Busboy({
            headers: req.headers,
            limits: {
                fileSize: MAX_UPLOAD_BYTES,
                files: 1,
            },
        });

        let settled = false;
        let hasFile = false;
        let originalFileName = 'result.json';
        let bytesReceived = 0;
        let recreateRaw = 'true';
        let fileWritePromise = null;
        let activeWriteStream = null;

        const fail = (err) => {
            if (settled) {
                return;
            }
            settled = true;
            if (activeWriteStream) {
                activeWriteStream.destroy();
            }
            req.unpipe(busboy);
            req.resume();
            reject(err);
        };

        busboy.on('field', (fieldname, val) => {
            if (fieldname === 'recreate') {
                recreateRaw = String(val ?? 'true');
            }
        });

        busboy.on('file', (fieldname, fileStream, info) => {
            if (fieldname !== 'file' || hasFile) {
                fileStream.resume();
                return;
            }

            hasFile = true;
            originalFileName = info?.filename ? path.basename(info.filename) : 'result.json';

            if (info?.filename && !/\.json$/i.test(originalFileName)) {
                fileStream.resume();
                fail(createHttpError(400, 'Поддерживаются только JSON-файлы выгрузки Telegram (.json)'));
                return;
            }

            const writeStream = fs.createWriteStream(targetFilePath);
            activeWriteStream = writeStream;

            fileWritePromise = new Promise((resWrite, rejWrite) => {
                writeStream.on('finish', resWrite);
                writeStream.on('error', rejWrite);
            });

            fileStream.on('data', (chunk) => {
                bytesReceived += chunk.length;
            });

            fileStream.on('limit', () => {
                fail(createHttpError(413, 'Файл слишком большой (максимум 50 МБ)'));
            });

            fileStream.on('error', (err) => fail(err));
            fileStream.pipe(writeStream);
        });

        busboy.on('filesLimit', () => {
            fail(createHttpError(400, 'За один запрос можно загрузить только один файл'));
        });

        busboy.on('error', (err) => fail(err));
        req.on('error', (err) => fail(err));

        busboy.on('finish', async () => {
            if (settled) {
                return;
            }
            try {
                if (fileWritePromise) {
                    await fileWritePromise;
                }
                if (!hasFile || bytesReceived === 0) {
                    fail(createHttpError(400, 'Файл выгрузки в поле "file" не передан или пуст'));
                    return;
                }
                settled = true;
                resolve({
                    originalFileName,
                    bytesReceived,
                    recreateCollection: parseBooleanFlag(recreateRaw, true),
                });
            } catch (err) {
                fail(err);
            }
        });

        req.pipe(busboy);
    });
}

async function validateTelegramJsonFile(filePath) {
    let parsed;
    try {
        const raw = await fs.promises.readFile(filePath, 'utf8');
        parsed = JSON.parse(raw);
    } catch {
        throw createHttpError(400, 'Переданный файл не является корректным JSON в кодировке UTF-8');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.messages)) {
        throw createHttpError(400, 'Некорректный Telegram JSON: ожидается объект с массивом messages');
    }
}

function mapRagServiceError(err) {
    if (err?.httpStatus) {
        return { status: err.httpStatus, message: err.message };
    }

    switch (err?.code) {
        case 'INVALID_QUESTION':
            return { status: 400, message: err.message };
        case 'LLM_NOT_CONFIGURED':
            return { status: 503, message: err.message };
        case 'OLLAMA_CONNECTION_ERROR':
        case 'QDRANT_CONNECTION_ERROR':
        case 'LLM_CONNECTION_ERROR':
        case 'OLLAMA_HTTP_ERROR':
        case 'QDRANT_HTTP_ERROR':
        case 'LLM_HTTP_ERROR':
            return { status: 502, message: err.message };
        default:
            return null;
    }
}

async function handleRagIndex(req, res, user) {
    if (user.role !== ADMIN_ROLE) {
        return sendJson(res, 403, { error: 'Forbidden: ADMIN role required' });
    }

    const contentType = req.headers['content-type'] || '';
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
        return sendJson(res, 400, { error: 'Ожидается multipart/form-data с полем file' });
    }

    const activeJob = await getActiveJob(isBullJobActive);
    if (activeJob) {
        return sendJson(res, 409, {
            error: 'Индексация уже выполняется. Дождитесь завершения текущей задачи.',
            activeJobId: activeJob.jobId,
        });
    }

    const jobId = crypto.randomUUID();
    const lock = await tryAcquireIndexingLock(jobId);
    if (!lock.acquired) {
        return sendJson(res, 409, {
            error: 'Индексация уже запускается или выполняется другим запросом. Попробуйте позже.',
            activeJobId: lock.activeJobId ?? null,
        });
    }

    const tempFilePath = path.join(config.rag.uploadDir, `${jobId}.json`);
    let queued;
    try {
        await fs.promises.mkdir(config.rag.uploadDir, { recursive: true });
        const { originalFileName, recreateCollection } = await parseMultipartUpload(req, tempFilePath);
        await validateTelegramJsonFile(tempFilePath);

        queued = await enqueueIndexingJob({
            jobId,
            filePath: tempFilePath,
            originalFileName,
            recreateCollection,
            userId: user.userId,
        });
    } catch (err) {
        await fs.promises.unlink(tempFilePath).catch(() => {});
        if (res.headersSent) {
            return;
        }
        if (err?.httpStatus) {
            return sendJson(res, err.httpStatus, { error: err.message });
        }
        console.error('[RagHandler] Ошибка постановки задачи индексации:', err);
        return sendJson(res, 500, { error: 'Не удалось поставить файл в очередь индексации' });
    } finally {
        await releaseIndexingLock(jobId);
    }

    return sendJson(res, 202, queued);
}

async function handleGetJobStatus(req, res, user, jobId) {
    if (user.role !== ADMIN_ROLE) {
        return sendJson(res, 403, { error: 'Forbidden: ADMIN role required' });
    }

    let job = await getJob(jobId);
    if (!job) {
        const bullJob = await ragIndexQueue.getJob(jobId).catch(() => null);
        if (bullJob) {
            const state = await bullJob.getState().catch(() => 'unknown');
            const progress = typeof bullJob.progress === 'object' && bullJob.progress !== null ? bullJob.progress : {};
            job = {
                jobId: bullJob.id,
                userId: bullJob.data?.userId ?? null,
                originalFileName: bullJob.data?.originalFileName ?? null,
                status: progress.status || (state === 'completed' ? 'COMPLETED' : state === 'failed' ? 'FAILED' : 'PROCESSING'),
                stage: progress.stage || state.toUpperCase(),
                processedChunks: Number(progress.processedChunks ?? 0),
                totalChunks: Number(progress.totalChunks ?? 0),
                message: progress.message || '',
                stats: bullJob.returnvalue ?? null,
                error: bullJob.failedReason || null,
            };
        }
    }

    if (!job) {
        return sendJson(res, 404, { error: 'Задача индексации не найдена' });
    }

    return sendJson(res, 200, job);
}

async function handleGetRagStats(req, res) {
    const [qdrantResult, lastMeta, activeJob] = await Promise.all([
        getCollectionStats().catch((err) => ({
            exists: false,
            pointsCount: 0,
            qdrantAvailable: false,
            qdrantError: err?.message || 'Qdrant недоступен',
        })),
        getLastIndexMeta(),
        getActiveJob(isBullJobActive),
    ]);

    return sendJson(res, 200, {
        collection: config.rag.qdrantCollection,
        exists: Boolean(qdrantResult.exists),
        pointsCount: qdrantResult.pointsCount ?? 0,
        vectorSize: qdrantResult.vectorSize ?? null,
        qdrantAvailable: qdrantResult.qdrantAvailable !== false,
        ...(qdrantResult.qdrantError ? { qdrantError: qdrantResult.qdrantError } : {}),
        lastIndexedAt: lastMeta?.lastIndexedAt ?? null,
        periodStart: lastMeta?.periodStart ?? null,
        periodEnd: lastMeta?.periodEnd ?? null,
        totalRawMessages: lastMeta?.totalRawMessages ?? 0,
        cleanedCount: lastMeta?.cleanedCount ?? 0,
        chunkCount: lastMeta?.chunkCount ?? 0,
        activeJob,
    });
}

async function handleRagQuery(req, res) {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.question !== 'string') {
        return sendJson(res, 400, { error: 'Поле question обязательно и должно быть строкой' });
    }

    try {
        const result = await answerQuestion(body.question);
        return sendJson(res, 200, result);
    } catch (err) {
        const mapped = mapRagServiceError(err);
        if (mapped) {
            return sendJson(res, mapped.status, { error: mapped.message });
        }
        throw err;
    }
}

/**
 * Обрабатывает HTTP-маршруты /api/rt/rag/* и возвращает true, если маршрут совпал.
 */
export async function handleRagRoute(req, res, pathname) {
    if (!pathname.startsWith('/api/rt/rag/')) {
        return false;
    }

    const user = authenticateRequest(req);
    if (!user) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/rt/rag/index') {
        await handleRagIndex(req, res, user);
        return true;
    }

    if (req.method === 'GET' && pathname === '/api/rt/rag/stats') {
        await handleGetRagStats(req, res);
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/rt/rag/query') {
        await handleRagQuery(req, res);
        return true;
    }

    const jobMatch = pathname.match(/^\/api\/rt\/rag\/jobs\/([^/]+)$/);
    if (req.method === 'GET' && jobMatch) {
        await handleGetJobStatus(req, res, user, decodeURIComponent(jobMatch[1]));
        return true;
    }

    sendJson(res, 404, { error: 'Not Found', path: pathname });
    return true;
}
