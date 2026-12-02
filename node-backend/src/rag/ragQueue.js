import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { config } from '../config.js';
import { appEvents } from '../events.js';
import { createJob } from './ragJobStore.js';

export const RAG_INDEX_QUEUE_NAME = 'rag-indexing';

const queueConnection = new IORedis(config.rag.redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
});

queueConnection.on('error', (err) => {
    console.error('[RagQueue] Ошибка подключения к Redis:', err?.message || err);
});

export const ragIndexQueue = new Queue(RAG_INDEX_QUEUE_NAME, {
    connection: queueConnection,
});

/**
 * Ставит задачу индексации Telegram JSON в очередь BullMQ и возвращает её начальный статус.
 */
export async function enqueueIndexingJob({ jobId, filePath, originalFileName, recreateCollection = true, userId = null }) {
    const jobRecord = await createJob({
        jobId,
        userId,
        originalFileName,
        recreateCollection,
    });

    await ragIndexQueue.add(
        'index-telegram-export',
        {
            jobId,
            filePath,
            originalFileName,
            recreateCollection: Boolean(recreateCollection),
            userId,
        },
        {
            jobId,
            removeOnComplete: 50,
            removeOnFail: 50,
        }
    );

    appEvents.emit('rag:progress', {
        userId: jobRecord.userId,
        jobId: jobRecord.jobId,
        status: 'QUEUED',
        stage: 'QUEUED',
        processedChunks: 0,
        totalChunks: 0,
        message: jobRecord.message,
        stats: null,
        error: null,
    });

    return {
        jobId: jobRecord.jobId,
        status: 'QUEUED',
    };
}

export async function closeRagQueue() {
    try {
        await ragIndexQueue.close();
    } catch (err) {
        console.warn('[RagQueue] Ошибка закрытия очереди:', err?.message || err);
    }

    try {
        await queueConnection.quit();
    } catch {
        queueConnection.disconnect();
    }
}
