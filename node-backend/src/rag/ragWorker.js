import crypto from 'node:crypto';
import fs from 'node:fs';
import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import { config } from '../config.js';
import { appEvents } from '../events.js';
import { chunkMessages } from './chunker.js';
import { embedTexts } from './ollamaClient.js';
import { ensureCollection, upsertPoints } from './qdrantClient.js';
import { closeJobStore, updateJob } from './ragJobStore.js';
import { RAG_INDEX_QUEUE_NAME, closeRagQueue } from './ragQueue.js';
import { parseAndCleanMessages } from './telegramParser.js';

const EMBED_BATCH_SIZE = 16;
const UPSERT_BATCH_SIZE = 64;

let workerInstance = null;
let workerConnection = null;

/**
 * Формирует детерминированный ID точки Qdrant из исходных ID сообщений и текста чанка
 * независимо от его порядкового номера chunkIndex в файле выгрузки.
 */
export function buildChunkPointId(chunk) {
    const messagePart = Array.isArray(chunk?.messageIds) && chunk.messageIds.length > 0
        ? chunk.messageIds.join(',')
        : 'empty';
    const textHash = crypto
        .createHash('sha256')
        .update(String(chunk?.chunkText ?? ''), 'utf8')
        .digest('hex')
        .slice(0, 16);
    return `chunk-${messagePart}-${textHash}`;
}

async function reportStage(job, payload) {
    const {
        userId,
        jobId,
        status,
        stage,
        processedChunks,
        totalChunks,
        message,
        stats = null,
        error = null,
    } = payload;

    await updateJob(jobId, {
        status,
        stage,
        processedChunks,
        totalChunks,
        message,
        stats,
        error,
    });

    try {
        await job.updateProgress({
            status,
            stage,
            processedChunks,
            totalChunks,
            message,
        });
    } catch {
        // Игнорируем сбой обновления прогресса внутри BullMQ
    }

    appEvents.emit('rag:progress', {
        userId,
        jobId,
        status,
        stage,
        processedChunks,
        totalChunks,
        message,
        stats,
        error,
    });
}

async function runIndexingPipeline(job, state) {
    const { jobId, filePath, recreateCollection = true, userId = null } = job.data;

    await reportStage(job, {
        userId,
        jobId,
        status: 'PROCESSING',
        stage: 'PARSING',
        processedChunks: 0,
        totalChunks: 0,
        message: 'Чтение и разбор JSON-файла выгрузки...',
    });

    const rawJson = await fs.promises.readFile(filePath, 'utf8');
    const exportData = JSON.parse(rawJson);

    await reportStage(job, {
        userId,
        jobId,
        status: 'PROCESSING',
        stage: 'CLEANING',
        processedChunks: 0,
        totalChunks: 0,
        message: 'Очистка сообщений от служебных записей и шума...',
    });

    const { messages, stats: parseStats } = parseAndCleanMessages(exportData);
    state.stats = {
        totalRawMessages: parseStats.totalRawMessages,
        cleanedCount: parseStats.cleanedCount,
        chunkCount: 0,
        periodStart: parseStats.periodStart,
        periodEnd: parseStats.periodEnd,
    };

    await reportStage(job, {
        userId,
        jobId,
        status: 'PROCESSING',
        stage: 'CHUNKING',
        processedChunks: 0,
        totalChunks: 0,
        message: `Формирование смысловых чанков из ${parseStats.cleanedCount} сообщений...`,
        stats: state.stats,
    });

    const { chunks } = chunkMessages(messages);
    if (chunks.length === 0) {
        throw new Error('После очистки и чанкинга не осталось ни одного фрагмента для индексации');
    }

    state.totalChunks = chunks.length;
    state.stats = {
        ...state.stats,
        chunkCount: state.totalChunks,
    };

    await reportStage(job, {
        userId,
        jobId,
        status: 'PROCESSING',
        stage: 'EMBEDDING',
        processedChunks: 0,
        totalChunks: state.totalChunks,
        message: `Генерация эмбеддингов (0 / ${state.totalChunks})...`,
        stats: state.stats,
    });

    const vectors = [];
    for (let offset = 0; offset < chunks.length; offset += EMBED_BATCH_SIZE) {
        const batch = chunks.slice(offset, offset + EMBED_BATCH_SIZE);
        const batchVectors = await embedTexts(
            batch.map((chunk) => chunk.chunkText),
            { batchSize: EMBED_BATCH_SIZE }
        );
        vectors.push(...batchVectors);
        state.processedChunks = vectors.length;

        await reportStage(job, {
            userId,
            jobId,
            status: 'PROCESSING',
            stage: 'EMBEDDING',
            processedChunks: state.processedChunks,
            totalChunks: state.totalChunks,
            message: `Генерация эмбеддингов (${state.processedChunks} / ${state.totalChunks})...`,
            stats: state.stats,
        });
    }

    await reportStage(job, {
        userId,
        jobId,
        status: 'PROCESSING',
        stage: 'UPSERTING',
        processedChunks: state.processedChunks,
        totalChunks: state.totalChunks,
        message: `Сохранение ${state.totalChunks} векторов в Qdrant...`,
        stats: state.stats,
    });

    const vectorSize = vectors[0].length;
    await ensureCollection(vectorSize, { recreate: Boolean(recreateCollection) });

    const points = chunks.map((chunk, idx) => ({
        id: buildChunkPointId(chunk),
        vector: vectors[idx],
        payload: {
            chunkIndex: chunk.chunkIndex,
            chunkText: chunk.chunkText,
            messageIds: chunk.messageIds,
            authors: chunk.authors,
            dateFrom: chunk.dateFrom,
            dateTo: chunk.dateTo,
            sourceMessages: chunk.sourceMessages,
        },
    }));

    await upsertPoints(points, { batchSize: UPSERT_BATCH_SIZE });

    await reportStage(job, {
        userId,
        jobId,
        status: 'COMPLETED',
        stage: 'COMPLETED',
        processedChunks: state.totalChunks,
        totalChunks: state.totalChunks,
        message: `Индексация завершена: загружено ${state.totalChunks} чанков`,
        stats: state.stats,
        error: null,
    });

    return state.stats;
}

async function processIndexingJob(job) {
    const { jobId, filePath, userId = null } = job.data;
    const state = {
        totalChunks: 0,
        processedChunks: 0,
        stats: null,
    };

    try {
        return await runIndexingPipeline(job, state);
    } catch (err) {
        const errorMessage = err?.message || 'Неизвестная ошибка во время индексации';
        console.error(`[RagWorker] Задача ${jobId} завершилась с ошибкой:`, errorMessage);

        await reportStage(job, {
            userId,
            jobId,
            status: 'FAILED',
            stage: 'FAILED',
            processedChunks: state.processedChunks,
            totalChunks: state.totalChunks,
            message: `Ошибка индексации: ${errorMessage}`,
            stats: state.stats,
            error: errorMessage,
        });

        throw err;
    } finally {
        if (filePath) {
            await fs.promises.unlink(filePath).catch(() => {});
        }
    }
}

/**
 * Запускает фоновый BullMQ-воркер для индексации Telegram-выгрузок.
 */
export function startRagWorker() {
    if (workerInstance) {
        return workerInstance;
    }

    workerConnection = new IORedis(config.rag.redisUrl, {
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
    });

    workerConnection.on('error', (err) => {
        console.error('[RagWorker] Ошибка подключения к Redis:', err?.message || err);
    });

    workerInstance = new Worker(RAG_INDEX_QUEUE_NAME, processIndexingJob, {
        connection: workerConnection,
        concurrency: 1,
    });

    workerInstance.on('error', (err) => {
        console.error('[RagWorker] Внутренняя ошибка воркера:', err?.message || err);
    });

    console.log(`[RagWorker] Воркер очереди "${RAG_INDEX_QUEUE_NAME}" запущен`);
    return workerInstance;
}

/**
 * Корректно останавливает воркер, очередь и клиент хранилища задач при завершении приложения.
 */
export async function closeRagQueueAndWorker() {
    if (workerInstance) {
        const activeWorker = workerInstance;
        workerInstance = null;
        try {
            await activeWorker.close();
        } catch (err) {
            console.warn('[RagWorker] Ошибка закрытия воркера:', err?.message || err);
        }
    }

    if (workerConnection) {
        const conn = workerConnection;
        workerConnection = null;
        try {
            await conn.quit();
        } catch {
            conn.disconnect();
        }
    }

    await closeRagQueue();
    await closeJobStore();
}
