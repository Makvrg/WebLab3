import { config } from '../config.js';

const EMBED_TIMEOUT_MS = 60_000;
const DEFAULT_BATCH_SIZE = 16;

function validateEmbeddingBatch(vectors, expectedCount) {
    if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
        throw new Error(
            `Ollama вернула некорректное число эмбеддингов: ожидалось ${expectedCount}, получено ${Array.isArray(vectors) ? vectors.length : 'не массив'}`
        );
    }

    for (let i = 0; i < vectors.length; i += 1) {
        const vector = vectors[i];
        if (!Array.isArray(vector) || vector.length === 0 || !vector.every((v) => typeof v === 'number' && Number.isFinite(v))) {
            throw new Error(`Ollama вернула некорректный вектор эмбеддинга на позиции ${i}`);
        }
    }
}

async function requestOllamaEmbedBatch(batch, baseUrl, model) {
    const endpoint = `${baseUrl}/api/embed`;
    let response;

    try {
        response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, input: batch }),
            signal: AbortSignal.timeout(EMBED_TIMEOUT_MS),
        });
    } catch (err) {
        const reason = err?.name === 'TimeoutError'
            ? `превышен таймаут ${EMBED_TIMEOUT_MS} мс`
            : (err?.message || String(err));
        const error = new Error(`Не удалось подключиться к Ollama (${baseUrl}): ${reason}. Убедитесь, что Ollama запущена.`);
        error.code = 'OLLAMA_CONNECTION_ERROR';
        throw error;
    }

    if (!response.ok) {
        const rawError = await response.text().catch(() => '');
        let detail = rawError.slice(0, 300);
        try {
            const parsed = JSON.parse(rawError);
            if (parsed?.error) {
                detail = parsed.error;
            }
        } catch {
            // оставляем rawError
        }

        const hint = response.status === 404 || /not found/i.test(detail)
            ? ` Возможно, модель "${model}" не скачана (выполните: ollama pull ${model}).`
            : '';

        const error = new Error(`Ollama вернула HTTP ${response.status}: ${detail || response.statusText}.${hint}`);
        error.code = 'OLLAMA_HTTP_ERROR';
        error.status = response.status;
        throw error;
    }

    const data = await response.json();
    let vectors = null;

    if (Array.isArray(data?.embeddings)) {
        vectors = data.embeddings;
    } else if (Array.isArray(data?.embedding) && batch.length === 1) {
        vectors = [data.embedding];
    }

    validateEmbeddingBatch(vectors, batch.length);
    return vectors;
}

/**
 * Вычисляет эмбеддинги для массива текстов батчами через Ollama /api/embed.
 */
export async function embedTexts(texts, { batchSize = DEFAULT_BATCH_SIZE } = {}) {
    if (!Array.isArray(texts)) {
        throw new Error('Аргумент texts должен быть массивом строк');
    }
    if (texts.length === 0) {
        return [];
    }

    const { ollamaBaseUrl, ollamaEmbedModel } = config.rag;
    if (!ollamaBaseUrl || !ollamaEmbedModel) {
        throw new Error('Не настроены OLLAMA_BASE_URL или OLLAMA_EMBED_MODEL');
    }

    const safeBatchSize = Math.max(1, Math.floor(Number(batchSize) || DEFAULT_BATCH_SIZE));
    const allEmbeddings = [];

    for (let offset = 0; offset < texts.length; offset += safeBatchSize) {
        const batch = texts.slice(offset, offset + safeBatchSize).map((item) => String(item ?? ''));
        const batchVectors = await requestOllamaEmbedBatch(batch, ollamaBaseUrl, ollamaEmbedModel);
        allEmbeddings.push(...batchVectors);
    }

    return allEmbeddings;
}

/**
 * Вычисляет эмбеддинг для одного поискового запроса.
 */
export async function embedQuery(text) {
    const query = typeof text === 'string' ? text.trim() : '';
    if (!query) {
        throw new Error('Поисковый запрос для эмбеддинга не может быть пустым');
    }

    const [vector] = await embedTexts([query], { batchSize: 1 });
    return vector;
}
