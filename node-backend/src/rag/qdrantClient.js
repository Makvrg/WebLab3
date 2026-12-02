import crypto from 'node:crypto';
import { config } from '../config.js';

const QDRANT_TIMEOUT_MS = 30_000;
const DEFAULT_UPSERT_BATCH_SIZE = 64;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getQdrantConfig() {
    const { qdrantUrl, qdrantCollection } = config.rag;
    if (!qdrantUrl || !qdrantCollection) {
        throw new Error('Не настроены QDRANT_URL или QDRANT_COLLECTION');
    }
    return { qdrantUrl, qdrantCollection };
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

async function qdrantRequest(pathname, { method = 'GET', body, allowNotFound = false } = {}) {
    const { qdrantUrl } = getQdrantConfig();
    const url = `${qdrantUrl}${pathname}`;
    let response;

    try {
        response = await fetch(url, {
            method,
            headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(QDRANT_TIMEOUT_MS),
        });
    } catch (err) {
        const reason = err?.name === 'TimeoutError'
            ? `превышен таймаут ${QDRANT_TIMEOUT_MS} мс`
            : (err?.message || String(err));
        const error = new Error(`Ошибка подключения к Qdrant (${qdrantUrl}): ${reason}`);
        error.code = 'QDRANT_CONNECTION_ERROR';
        throw error;
    }

    if (response.status === 404 && allowNotFound) {
        return { status: 404, data: null };
    }

    const rawText = await response.text().catch(() => '');
    let parsed = null;
    if (rawText) {
        try {
            parsed = JSON.parse(rawText);
        } catch {
            // оставляем parsed = null
        }
    }

    if (!response.ok) {
        const detail = parsed?.status?.error || parsed?.error || rawText.slice(0, 300) || response.statusText;
        const error = new Error(`Qdrant вернул HTTP ${response.status} (${method} ${pathname}): ${detail}`);
        error.code = 'QDRANT_HTTP_ERROR';
        error.status = response.status;
        throw error;
    }

    return { status: response.status, data: parsed };
}

/**
 * Проверяет наличие коллекции в Qdrant, пересоздаёт при recreate=true и валидирует размерность векторов.
 */
export async function ensureCollection(vectorSize, { recreate = false } = {}) {
    if (!Number.isInteger(vectorSize) || vectorSize <= 0) {
        throw new Error(`Некорректная размерность вектора для Qdrant: ${vectorSize}`);
    }

    const { qdrantCollection } = getQdrantConfig();
    const collectionPath = `/collections/${encodeURIComponent(qdrantCollection)}`;

    if (recreate) {
        await qdrantRequest(collectionPath, { method: 'DELETE', allowNotFound: true });
    }

    const existing = await qdrantRequest(collectionPath, { method: 'GET', allowNotFound: true });
    if (existing.status === 404) {
        await qdrantRequest(collectionPath, {
            method: 'PUT',
            body: {
                vectors: {
                    size: vectorSize,
                    distance: 'Cosine',
                },
            },
        });
        return { created: true, recreated: recreate, vectorSize };
    }

    const existingVectorSize = extractVectorSize(existing.data?.result);
    if (existingVectorSize !== null && existingVectorSize !== vectorSize) {
        throw new Error(
            `Несовпадение размерности векторов коллекции "${qdrantCollection}": в Qdrant ${existingVectorSize}, получено ${vectorSize}`
        );
    }

    return { created: false, recreated: false, vectorSize: existingVectorSize ?? vectorSize };
}

/**
 * Загружает точки { id, vector, payload } в коллекцию Qdrant батчами.
 */
export async function upsertPoints(points, { batchSize = DEFAULT_UPSERT_BATCH_SIZE } = {}) {
    if (!Array.isArray(points) || points.length === 0) {
        return { upsertedCount: 0 };
    }

    const { qdrantCollection } = getQdrantConfig();
    const pointsPath = `/collections/${encodeURIComponent(qdrantCollection)}/points?wait=true`;
    const safeBatchSize = Math.max(1, Math.floor(Number(batchSize) || DEFAULT_UPSERT_BATCH_SIZE));

    for (let offset = 0; offset < points.length; offset += safeBatchSize) {
        const batch = points.slice(offset, offset + safeBatchSize).map((point) => ({
            id: normalizePointId(point.id),
            vector: point.vector,
            payload: point.payload ?? {},
        }));

        await qdrantRequest(pointsPath, {
            method: 'PUT',
            body: { points: batch },
        });
    }

    return { upsertedCount: points.length };
}

/**
 * Выполняет семантический поиск ближайших чанков в Qdrant.
 */
export async function searchPoints(queryVector, { limit = 6, scoreThreshold = 0.35 } = {}) {
    if (!Array.isArray(queryVector) || queryVector.length === 0) {
        throw new Error('Вектор запроса для Qdrant не может быть пустым');
    }

    const { qdrantCollection } = getQdrantConfig();
    const searchPath = `/collections/${encodeURIComponent(qdrantCollection)}/points/search`;

    const { data } = await qdrantRequest(searchPath, {
        method: 'POST',
        body: {
            vector: queryVector,
            limit,
            score_threshold: scoreThreshold,
            with_payload: true,
        },
    });

    const hits = Array.isArray(data?.result) ? data.result : [];
    return hits.map((hit) => ({
        id: hit.id,
        score: hit.score,
        payload: hit.payload ?? {},
    }));
}

/**
 * Возвращает статистику коллекции Qdrant или { exists: false, pointsCount: 0 }.
 */
export async function getCollectionStats() {
    const { qdrantCollection } = getQdrantConfig();
    const collectionPath = `/collections/${encodeURIComponent(qdrantCollection)}`;

    const { status, data } = await qdrantRequest(collectionPath, {
        method: 'GET',
        allowNotFound: true,
    });

    if (status === 404) {
        return { exists: false, pointsCount: 0 };
    }

    const result = data?.result ?? {};
    return {
        exists: true,
        pointsCount: result.points_count ?? 0,
        status: result.status ?? 'unknown',
        vectorSize: extractVectorSize(result),
    };
}
