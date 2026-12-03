import crypto from 'node:crypto';
import { QdrantClient } from '@qdrant/js-client-rest';
import { config } from '../config.js';

const QDRANT_TIMEOUT_MS = 30_000;
const DEFAULT_UPSERT_BATCH_SIZE = 64;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ensuredTextIndexCollections = new Set();
let cachedClientUrl = null;
let cachedClient = null;

function getQdrantConfig() {
    const { qdrantUrl, qdrantCollection } = config.rag;
    if (!qdrantUrl || !qdrantCollection) {
        throw new Error('Не настроены QDRANT_URL или QDRANT_COLLECTION');
    }
    return { qdrantUrl, qdrantCollection };
}

function getClient() {
    const { qdrantUrl, qdrantCollection } = getQdrantConfig();
    if (!cachedClient || cachedClientUrl !== qdrantUrl) {
        cachedClientUrl = qdrantUrl;
        cachedClient = new QdrantClient({
            url: qdrantUrl,
            timeout: QDRANT_TIMEOUT_MS,
            checkCompatibility: false,
        });
    }
    return { client: cachedClient, qdrantUrl, qdrantCollection };
}

function normalizePointId(id) {
    if (id === undefined || id === null) {
        return crypto.randomUUID();
    }

    const str = String(id).trim();
    if (UUID_RE.test(str)) {
        return str.toLowerCase();
    }

    // Детерминированный UUID из произвольного идентификатора, чтобы повторная индексация не создавала дубликатов
    const hash = crypto.createHash('sha256').update(str).digest();
    hash[6] = (hash[6] & 0x0f) | 0x50;
    hash[8] = (hash[8] & 0x3f) | 0x80;
    const hex = hash.subarray(0, 16).toString('hex');

    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function extractVectorSize(collectionResult) {
    const vectors = collectionResult?.config?.params?.vectors;
    if (!vectors || typeof vectors !== 'object') {
        return null;
    }
    if (typeof vectors.size === 'number') {
        return vectors.size;
    }
    const firstNamed = Object.values(vectors)[0];
    return typeof firstNamed?.size === 'number' ? firstNamed.size : null;
}

function isNotFoundError(err) {
    return err?.status === 404 || err?.statusCode === 404;
}

function wrapQdrantError(err, qdrantUrl, operation) {
    const status = err?.status ?? err?.statusCode ?? null;
    if (status) {
        const detail = err?.data?.status?.error || err?.message || `HTTP ${status}`;
        const error = new Error(`Qdrant вернул HTTP ${status} (${operation}): ${detail}`);
        error.code = 'QDRANT_HTTP_ERROR';
        error.status = status;
        error.cause = err;
        return error;
    }

    const reason = err?.name === 'TimeoutError'
        ? `превышен таймаут ${QDRANT_TIMEOUT_MS} мс`
        : (err?.message || String(err));
    const error = new Error(`Ошибка подключения к Qdrant (${qdrantUrl}): ${reason}`);
    error.code = 'QDRANT_CONNECTION_ERROR';
    error.cause = err;
    return error;
}

/**
 * Гарантирует наличие полнотекстового индекса по полю chunkText для гибридного поиска.
 */
export async function ensureTextPayloadIndex() {
    const { client, qdrantUrl, qdrantCollection } = getClient();
    if (ensuredTextIndexCollections.has(qdrantCollection)) {
        return;
    }

    try {
        await client.createPayloadIndex(qdrantCollection, {
            field_name: 'chunkText',
            field_schema: {
                type: 'text',
                tokenizer: 'word',
                lowercase: true,
            },
            wait: true,
        });
        ensuredTextIndexCollections.add(qdrantCollection);
    } catch (err) {
        if (isNotFoundError(err)) {
            return;
        }
        throw wrapQdrantError(err, qdrantUrl, `createPayloadIndex ${qdrantCollection}`);
    }
}

/**
 * Проверяет наличие коллекции в Qdrant, пересоздаёт при recreate=true и валидирует размерность векторов.
 */
export async function ensureCollection(vectorSize, { recreate = false } = {}) {
    if (!Number.isInteger(vectorSize) || vectorSize <= 0) {
        throw new Error(`Некорректная размерность вектора для Qdrant: ${vectorSize}`);
    }

    const { client, qdrantUrl, qdrantCollection } = getClient();

    try {
        if (recreate) {
            ensuredTextIndexCollections.delete(qdrantCollection);
            try {
                await client.deleteCollection(qdrantCollection);
            } catch (err) {
                if (!isNotFoundError(err)) {
                    throw err;
                }
            }
        }

        const { exists } = await client.collectionExists(qdrantCollection);
        if (!exists) {
            await client.createCollection(qdrantCollection, {
                vectors: {
                    size: vectorSize,
                    distance: 'Cosine',
                },
            });
            await ensureTextPayloadIndex().catch(() => {});
            return { created: true, recreated: recreate, vectorSize };
        }

        const existingInfo = await client.getCollection(qdrantCollection);
        const existingVectorSize = extractVectorSize(existingInfo);
        if (existingVectorSize !== null && existingVectorSize !== vectorSize) {
            throw new Error(
                `Несовпадение размерности векторов коллекции "${qdrantCollection}": в Qdrant ${existingVectorSize}, получено ${vectorSize}`
            );
        }

        await ensureTextPayloadIndex().catch(() => {});
        return { created: false, recreated: false, vectorSize: existingVectorSize ?? vectorSize };
    } catch (err) {
        if (err?.message?.startsWith('Несовпадение размерности')) {
            throw err;
        }
        throw wrapQdrantError(err, qdrantUrl, `ensureCollection ${qdrantCollection}`);
    }
}

/**
 * Загружает точки { id, vector, payload } в коллекцию Qdrant батчами через QdrantClient.upsert.
 */
export async function upsertPoints(points, { batchSize = DEFAULT_UPSERT_BATCH_SIZE } = {}) {
    if (!Array.isArray(points) || points.length === 0) {
        return { upsertedCount: 0 };
    }

    const { client, qdrantUrl, qdrantCollection } = getClient();
    const safeBatchSize = Math.max(1, Math.floor(Number(batchSize) || DEFAULT_UPSERT_BATCH_SIZE));

    try {
        for (let offset = 0; offset < points.length; offset += safeBatchSize) {
            const batch = points.slice(offset, offset + safeBatchSize).map((point) => ({
                id: normalizePointId(point.id),
                vector: point.vector,
                payload: point.payload ?? {},
            }));

            await client.upsert(qdrantCollection, {
                wait: true,
                points: batch,
            });
        }

        return { upsertedCount: points.length };
    } catch (err) {
        throw wrapQdrantError(err, qdrantUrl, `upsert ${qdrantCollection}`);
    }
}

/**
 * Выполняет семантический поиск ближайших чанков в Qdrant через QdrantClient.query (опционально с payload-фильтром).
 */
export async function searchPoints(queryVector, { limit = 6, scoreThreshold = 0.35, filter = null } = {}) {
    if (!Array.isArray(queryVector) || queryVector.length === 0) {
        throw new Error('Вектор запроса для Qdrant не может быть пустым');
    }

    const { client, qdrantUrl, qdrantCollection } = getClient();

    try {
        const params = {
            query: queryVector,
            limit,
            score_threshold: scoreThreshold,
            with_payload: true,
        };
        if (filter && typeof filter === 'object') {
            params.filter = filter;
        }

        const result = await client.query(qdrantCollection, params);
        const hits = Array.isArray(result?.points) ? result.points : [];

        return hits.map((hit) => ({
            id: hit.id,
            score: hit.score,
            payload: hit.payload ?? {},
        }));
    } catch (err) {
        throw wrapQdrantError(err, qdrantUrl, `query ${qdrantCollection}`);
    }
}

/**
 * Извлекает точки коллекции по payload-фильтру через QdrantClient.scroll.
 */
export async function scrollPoints({ filter = null, limit = 50 } = {}) {
    const { client, qdrantUrl, qdrantCollection } = getClient();

    try {
        const params = {
            limit,
            with_payload: true,
            with_vector: false,
        };
        if (filter && typeof filter === 'object') {
            params.filter = filter;
        }

        const result = await client.scroll(qdrantCollection, params);
        const points = Array.isArray(result?.points) ? result.points : [];

        return points.map((point) => ({
            id: point.id,
            score: null,
            payload: point.payload ?? {},
        }));
    } catch (err) {
        throw wrapQdrantError(err, qdrantUrl, `scroll ${qdrantCollection}`);
    }
}

/**
 * Возвращает статистику коллекции Qdrant или { exists: false, pointsCount: 0 }.
 */
export async function getCollectionStats() {
    const { client, qdrantUrl, qdrantCollection } = getClient();

    try {
        const info = await client.getCollection(qdrantCollection);
        return {
            exists: true,
            pointsCount: info?.points_count ?? 0,
            status: info?.status ?? 'unknown',
            vectorSize: extractVectorSize(info),
        };
    } catch (err) {
        if (isNotFoundError(err)) {
            return { exists: false, pointsCount: 0 };
        }
        throw wrapQdrantError(err, qdrantUrl, `getCollection ${qdrantCollection}`);
    }
}
