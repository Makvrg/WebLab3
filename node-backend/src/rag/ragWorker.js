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

async function processIndexingJob(job) {
    const { jobId, filePath, recreateCollection = true, userId = null } = job.data;
    let totalChunks = 0;
    let processedChunks = 0;
    let stats = null;

    try {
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
        stats = {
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
            stats,
        });

        const { chunks } = chunkMessages(messages);
        if (chunks.length === 0) {
            throw new Error('После очистки и чанкинга не осталось ни одного фрагмента для индексации');
        }

        totalChunks = chunks.length;
        stats = {
            ...stats,
            chunkCount: totalChunks,
        };

        await reportStage(job, {
            userId,
            jobId,
            status: 'PROCESSING',
            stage: 'EMBEDDING',
            processedChunks: 0,
            totalChunks,
            message: `Генерация эмбеддингов (0 / ${totalChunks})...`,
            stats,
        });

        const vectors = [];
        for (let offset = 0; offset < chunks.length; offset += EMBED_BATCH_SIZE) {
            const batch = chunks.slice(offset, offset + EMBED_BATCH_SIZE);
            const batchVectors = await embedTexts(
                batch.map((chunk) => chunk.chunkText),
                { batchSize: EMBED_BATCH_SIZE }
            );
            vectors.push(...batchVectors);
            processedChunks = vectors.length;

            await reportStage(job, {
                userId,
                jobId,
                status: 'PROCESSING',
                stage: 'EMBEDDING',
                processedChunks,
                totalChunks,
                message: `Генерация эмбеддингов (${processedChunks} / ${totalChunks})...`,
                stats,
            });
        }

        await reportStage(job, {
            userId,
            jobId,
            status: 'PROCESSING',
            stage: 'UPSERTING',
            processedChunks,
            totalChunks,
            message: `Сохранение ${totalChunks} векторов в Qdrant...`,
            stats,
        });

        const vectorSize = vectors[0].length;
        await ensureCollection(vectorSize, { recreate: Boolean(recreateCollection) });

        const points = chunks.map((chunk, idx) => ({
            id: `chunk-${chunk.chunkIndex}-${chunk.messageIds[0] ?? idx}`,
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
            processedChunks: totalChunks,
            totalChunks,
            message: `Индексация завершена: загружено ${totalChunks} чанков`,
            stats,
            error: null,
        });

        return stats;
    } catch (err) {
        const errorMessage = err?.message || 'Неизвестная ошибка во время индексации';
        console.error(`[RagWorker] Задача ${jobId} завершилась с ошибкой:`, errorMessage);

        await reportStage(job, {
            userId,
            jobId,
            status: 'FAILED',
            stage: 'FAILED',
            processedChunks,
            totalChunks,
            message: `Ошибка индексации: ${errorMessage}`,
            stats,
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
