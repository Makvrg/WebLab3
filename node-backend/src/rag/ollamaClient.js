import { config } from '../config.js';

const EMBED_TIMEOUT_MS = 60_000;
const SHOW_TIMEOUT_MS = 10_000;
const DEFAULT_BATCH_SIZE = 16;
const DEFAULT_BGE_CONTEXT_TOKENS = 8192;
const BGE_SPECIAL_TOKENS_MARGIN = 8;
const SEGMENT_OVERLAP_RATIO = 0.15;

const modelContextCache = new Map();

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

function createOllamaError(status, detail, baseUrl, model) {
    const hint = status === 404 || /not found/i.test(detail)
        ? ` Возможно, модель "${model}" не скачана (выполните: ollama pull ${model}).`
        : '';

    const error = new Error(`Ollama вернула HTTP ${status}: ${detail || 'Unknown error'}.${hint}`);
    error.code = 'OLLAMA_HTTP_ERROR';
    error.status = status;
    return error;
}

function isContextLengthError(status, detail) {
    return status === 400 && /context length|too long|exceeds.*length|input length/i.test(detail);
}

async function callOllamaEmbedApi(batch, baseUrl, model, { truncate = true } = {}) {
    const endpoint = `${baseUrl}/api/embed`;
    let response;

    try {
        response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, input: batch, truncate }),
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

        if (isContextLengthError(response.status, detail)) {
            const ctxErr = createOllamaError(response.status, detail, baseUrl, model);
            ctxErr.code = 'OLLAMA_CONTEXT_LENGTH_EXCEEDED';
            throw ctxErr;
        }

        throw createOllamaError(response.status, detail || response.statusText, baseUrl, model);
    }

    const data = await response.json();
    let vectors = null;

    if (Array.isArray(data?.embeddings)) {
        vectors = data.embeddings;
    } else if (Array.isArray(data?.embedding) && batch.length === 1) {
        vectors = [data.embedding];
    }

    validateEmbeddingBatch(vectors, batch.length);

    return {
        vectors,
        promptEvalCount: typeof data?.prompt_eval_count === 'number' && Number.isFinite(data.prompt_eval_count)
            ? data.prompt_eval_count
            : null,
    };
}

/**
 * Консервативная локальная оценка числа BGE-токенов (SentencePiece/WordPiece)
 * для предварительной проверки до или вместо обрезки моделью.
 */
export function estimateBgeTokenCount(text) {
    if (typeof text !== 'string' || text.trim().length === 0) {
        return 0;
    }

    const normalized = text.trim();
    const tokens = normalized.match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) || [];
    let estimated = 2;

    for (const token of tokens) {
        if (/^[\p{L}\p{N}]+$/u.test(token)) {
            estimated += Math.max(1, Math.ceil(token.length / 3));
        } else {
            estimated += 1;
        }
    }

    return estimated;
}

/**
 * Возвращает максимальную длину контекстного окна модели эмбеддингов BGE (в токенах).
 * Значение берётся из Ollama /api/show (bert.context_length) и при наличии ограничивается OLLAMA_EMBED_MAX_TOKENS.
 */
export async function getEmbedContextLength() {
    const { ollamaBaseUrl, ollamaEmbedModel, ollamaEmbedMaxTokens } = config.rag;
    if (!ollamaBaseUrl || !ollamaEmbedModel) {
        throw new Error('Не настроены OLLAMA_BASE_URL или OLLAMA_EMBED_MODEL');
    }

    const cacheKey = `${ollamaBaseUrl}|${ollamaEmbedModel}`;
    let detectedLimit = modelContextCache.get(cacheKey);

    if (!detectedLimit) {
        detectedLimit = DEFAULT_BGE_CONTEXT_TOKENS;
        try {
            const response = await fetch(`${ollamaBaseUrl}/api/show`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: ollamaEmbedModel }),
                signal: AbortSignal.timeout(SHOW_TIMEOUT_MS),
            });

            if (response.ok) {
                const data = await response.json();
                const modelInfo = data?.model_info && typeof data.model_info === 'object' ? data.model_info : {};
                for (const [key, value] of Object.entries(modelInfo)) {
                    if (key.endsWith('.context_length') && typeof value === 'number' && Number.isFinite(value) && value > 0) {
                        detectedLimit = value;
                        break;
                    }
                }
            }
        } catch {
            // Используем безопасное значение по умолчанию
        }
        modelContextCache.set(cacheKey, detectedLimit);
    }

    if (typeof ollamaEmbedMaxTokens === 'number' && ollamaEmbedMaxTokens > 0) {
        return Math.min(detectedLimit, ollamaEmbedMaxTokens);
    }

    return detectedLimit;
}

function l2NormalizeVector(vector) {
    let normSq = 0;
    for (const value of vector) {
        normSq += value * value;
    }
    const norm = Math.sqrt(normSq);
    if (!Number.isFinite(norm) || norm === 0) {
        return [...vector];
    }
    return vector.map((value) => value / norm);
}

function poolWeightedVectors(items) {
    if (items.length === 0) {
        return [];
    }
    if (items.length === 1) {
        return l2NormalizeVector(items[0].vector);
    }

    const dims = items[0].vector.length;
    const sum = new Array(dims).fill(0);
    let totalWeight = 0;

    for (const item of items) {
        const unit = l2NormalizeVector(item.vector);
        const weight = Math.max(1, item.weight || 1);
        totalWeight += weight;
        for (let i = 0; i < dims; i += 1) {
            sum[i] += unit[i] * weight;
        }
    }

    const averaged = sum.map((val) => val / Math.max(1, totalWeight));
    return l2NormalizeVector(averaged);
}

function splitTextIntoTokenSegments(text, maxTokensPerSegment) {
    const trimmed = text.trim();
    if (!trimmed) {
        return [];
    }

    const estimatedTotal = Math.max(1, estimateBgeTokenCount(trimmed));
    const avgCharsPerToken = trimmed.length / estimatedTotal;
    const targetChars = Math.max(32, Math.floor(maxTokensPerSegment * avgCharsPerToken * 0.8));
    const overlapChars = Math.max(8, Math.floor(targetChars * SEGMENT_OVERLAP_RATIO));

    const segments = [];
    let start = 0;

    while (start < trimmed.length) {
        let end = Math.min(trimmed.length, start + targetChars);
        if (end < trimmed.length) {
            const minBreak = start + Math.floor(targetChars * 0.5);
            const spaceBreak = trimmed.lastIndexOf(' ', end);
            if (spaceBreak >= minBreak) {
                end = spaceBreak;
            }
        }

        const part = trimmed.slice(start, end).trim();
        if (part.length > 0) {
            segments.push(part);
        }

        if (end >= trimmed.length) {
            break;
        }

        const nextStart = Math.max(start + 1, end - overlapChars);
        const nextSpace = trimmed.indexOf(' ', nextStart);
        start = nextSpace !== -1 && nextSpace < end ? nextSpace + 1 : nextStart;
    }

    return segments;
}

async function embedSegmentSequentiallyWithBisection(segment, safeMaxTokens, baseUrl, model, results) {
    const trimmed = segment.trim();
    if (!trimmed) {
        return;
    }

    try {
        const { vectors, promptEvalCount } = await callOllamaEmbedApi([trimmed], baseUrl, model, { truncate: false });
        const actualTokens = promptEvalCount ?? estimateBgeTokenCount(trimmed);

        if (actualTokens <= safeMaxTokens || trimmed.length <= 16) {
            results.push({
                text: trimmed,
                vector: vectors[0],
                tokenCount: actualTokens,
                weight: Math.max(1, actualTokens),
            });
            return;
        }
    } catch (err) {
        if (err?.code !== 'OLLAMA_CONTEXT_LENGTH_EXCEEDED' || trimmed.length <= 16) {
            throw err;
        }
    }

    const mid = Math.floor(trimmed.length / 2);
    const rightSpace = trimmed.indexOf(' ', mid);
    const leftSpace = trimmed.lastIndexOf(' ', mid);
    const splitPos = rightSpace !== -1 && rightSpace - mid <= 20
        ? rightSpace
        : (leftSpace > 0 ? leftSpace : mid);

    const firstHalf = trimmed.slice(0, splitPos).trim();
    const secondHalf = trimmed.slice(splitPos).trim();

    if (firstHalf) {
        await embedSegmentSequentiallyWithBisection(firstHalf, safeMaxTokens, baseUrl, model, results);
    }
    if (secondHalf) {
        await embedSegmentSequentiallyWithBisection(secondHalf, safeMaxTokens, baseUrl, model, results);
    }
}

async function embedTextSequentially(text, maxTokens, baseUrl, model) {
    const safeMaxTokens = Math.max(16, maxTokens - BGE_SPECIAL_TOKENS_MARGIN);
    const initialSegments = splitTextIntoTokenSegments(text, safeMaxTokens);
    const sequentialResults = [];

    for (const segment of initialSegments) {
        await embedSegmentSequentiallyWithBisection(segment, safeMaxTokens, baseUrl, model, sequentialResults);
    }

    if (sequentialResults.length === 0) {
        throw new Error('Не удалось разбить запрос на сегменты для вычисления эмбеддинга');
    }

    const totalTokens = sequentialResults.reduce((acc, item) => acc + item.tokenCount, 0);
    const pooledVector = poolWeightedVectors(sequentialResults);

    return {
        vector: pooledVector,
        tokenCount: totalTokens,
        maxTokens,
        wasChunked: true,
        segmentCount: sequentialResults.length,
        segmentVectors: sequentialResults.map((item) => l2NormalizeVector(item.vector)),
    };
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
        try {
            const { vectors } = await callOllamaEmbedApi(batch, ollamaBaseUrl, ollamaEmbedModel, { truncate: false });
            allEmbeddings.push(...vectors);
        } catch (err) {
            if (err?.code !== 'OLLAMA_CONTEXT_LENGTH_EXCEEDED') {
                throw err;
            }
            const maxTokens = await getEmbedContextLength();
            for (const item of batch) {
                const res = await embedTextSequentially(item, maxTokens, ollamaBaseUrl, ollamaEmbedModel);
                allEmbeddings.push(res.vector);
            }
        }
    }

    return allEmbeddings;
}

/**
 * Проверяет число токенов в запросе и соответствие окну BGE.
 * Если запрос не помещается в контекстное окно BGE, разбивает его на сегменты и обрабатывает последовательно.
 */
export async function embedQueryWithMeta(text) {
    const query = typeof text === 'string' ? text.trim() : '';
    if (!query) {
        throw new Error('Поисковый запрос для эмбеддинга не может быть пустым');
    }

    const { ollamaBaseUrl, ollamaEmbedModel } = config.rag;
    if (!ollamaBaseUrl || !ollamaEmbedModel) {
        throw new Error('Не настроены OLLAMA_BASE_URL или OLLAMA_EMBED_MODEL');
    }

    const maxTokens = await getEmbedContextLength();
    const safeMaxTokens = Math.max(16, maxTokens - BGE_SPECIAL_TOKENS_MARGIN);
    const estimatedTokens = estimateBgeTokenCount(query);

    if (estimatedTokens <= safeMaxTokens) {
        try {
            const { vectors, promptEvalCount } = await callOllamaEmbedApi([query], ollamaBaseUrl, ollamaEmbedModel, { truncate: false });
            const actualTokens = promptEvalCount ?? estimatedTokens;

            if (actualTokens <= maxTokens) {
                const vector = vectors[0];
                return {
                    vector,
                    tokenCount: actualTokens,
                    maxTokens,
                    wasChunked: false,
                    segmentCount: 1,
                    segmentVectors: [vector],
                };
            }
        } catch (err) {
            if (err?.code !== 'OLLAMA_CONTEXT_LENGTH_EXCEEDED') {
                throw err;
            }
        }
    }

    console.warn(
        `[OllamaClient] Запрос (~${estimatedTokens} токенов) превышает безопасный лимит окна BGE (${maxTokens} токенов). Выполняется последовательная сегментная обработка.`
    );
    return embedTextSequentially(query, maxTokens, ollamaBaseUrl, ollamaEmbedModel);
}

/**
 * Вычисляет эмбеддинг для одного поискового запроса.
 */
export async function embedQuery(text) {
    const result = await embedQueryWithMeta(text);
    return result.vector;
}
