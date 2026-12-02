import { config } from '../config.js';

const LLM_TIMEOUT_MS = 60_000;
const MAX_NETWORK_RETRIES = 2;
const RETRY_DELAY_MS = 800;
const VALID_STATUSES = new Set(['ANSWERED', 'PARTIAL', 'NOT_FOUND']);

const SYSTEM_PROMPT = `Ты ассистент по поиску объявлений в Telegram-чате «ВЯЗЬМА БАРАХОЛКА».
Отвечай ТОЛЬКО на основании переданных фрагментов переписки.
Ничего не додумывай и не выдумывай: запрещено придумывать цены, характеристики, контакты, адреса, районы или наличие товара, если их нет в тексте фрагментов.

Правила поведения для 3 ситуаций:
1) Если найденные сообщения полностью отвечают на вопрос -> поставь "status": "ANSWERED", дай чёткий ответ на русском языке, перечисли подтверждённые факты со ссылками на ID сообщений (например: [ID: 12345]), а "missingInfo" укажи null.
2) Если найденные сообщения подтверждают только ЧАСТЬ ответа (например, товар упоминается, но запрашиваемая характеристика — размер, цена, район, состояние или актуальность — не указана) -> поставь "status": "PARTIAL", приведи только известные из текста сведения со ссылками на ID и явно укажи в "missingInfo", каких именно данных не хватает.
3) Если в переданных фрагментах нет подтверждения или нет релевантного товара -> поставь "status": "NOT_FOUND", честно сообщи об этом в "answer", укажи "usedMessageIds": [], а "missingInfo": null.

Верни ответ СТРОГО в формате JSON-объекта без лишнего текста вокруг:
{
  "status": "ANSWERED" | "PARTIAL" | "NOT_FOUND",
  "answer": "текст ответа на русском языке",
  "missingInfo": "строка с перечнем недостающих данных или null",
  "usedMessageIds": [12345, 12346]
}`;

function createLlmNotConfiguredError() {
    const error = new Error('Внешняя LLM не настроена: проверьте LLM_API_BASE_URL, LLM_API_KEY и LLM_MODEL');
    error.name = 'LLM_NOT_CONFIGURED';
    error.code = 'LLM_NOT_CONFIGURED';
    return error;
}

function getLlmConfig() {
    const { llmApiBaseUrl, llmApiKey, llmModel } = config.rag;
    if (!llmApiBaseUrl || !llmApiKey || !llmModel) {
        throw createLlmNotConfiguredError();
    }
    return { llmApiBaseUrl, llmApiKey, llmModel };
}

function extractChunkData(chunk, index) {
    const payload = chunk?.payload && typeof chunk.payload === 'object' ? chunk.payload : chunk;
    const chunkText = typeof payload?.chunkText === 'string' ? payload.chunkText.trim() : '';
    const score = typeof chunk?.score === 'number' ? chunk.score.toFixed(3) : null;

    const ids = [];
    if (Array.isArray(payload?.messageIds)) {
        ids.push(...payload.messageIds);
    }
    if (Array.isArray(payload?.sourceMessages)) {
        for (const msg of payload.sourceMessages) {
            if (msg?.messageId !== undefined && msg?.messageId !== null) {
                ids.push(msg.messageId);
            }
        }
    }

    const header = score !== null
        ? `--- Фрагмент #${index + 1} (релевантность: ${score}) ---`
        : `--- Фрагмент #${index + 1} ---`;

    return {
        formatted: `${header}\n${chunkText}`,
        ids,
    };
}

function buildAllowedMessageIdsMap(chunks) {
    const allowedMap = new Map();
    for (const chunk of chunks) {
        const { ids } = extractChunkData(chunk, 0);
        for (const id of ids) {
            if (id !== undefined && id !== null) {
                allowedMap.set(String(id), id);
            }
        }
    }
    return allowedMap;
}

function extractMessageContent(data) {
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === 'string') {
        return content.trim();
    }
    if (Array.isArray(content)) {
        return content
            .map((part) => (typeof part === 'string' ? part : part?.text || ''))
            .join('')
            .trim();
    }
    return '';
}

function tryParseJsonResponse(rawText) {
    if (!rawText) {
        return null;
    }

    const candidates = [rawText];

    const fenceMatch = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch?.[1]) {
        candidates.push(fenceMatch[1].trim());
    }

    const firstBrace = rawText.indexOf('{');
    const lastBrace = rawText.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
        candidates.push(rawText.slice(firstBrace, lastBrace + 1));
    }

    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed;
            }
        } catch {
            // пробуем следующий вариант
        }
    }

    return null;
}

function resolveAllowedId(rawId, allowedIdsMap) {
    if (rawId === undefined || rawId === null) {
        return null;
    }

    const direct = String(rawId).trim();
    if (!direct) {
        return null;
    }
    if (allowedIdsMap.has(direct)) {
        return allowedIdsMap.get(direct);
    }

    const normalizedMatch = direct.match(/^\[?\s*(?:id\s*:?\s*|#)?\s*([A-Za-z0-9_-]+)\s*]?$/i);
    if (normalizedMatch?.[1] && allowedIdsMap.has(normalizedMatch[1])) {
        return allowedIdsMap.get(normalizedMatch[1]);
    }

    const embeddedMatch = direct.match(/(?:id\s*:?\s*|#)([A-Za-z0-9_-]+)/i);
    if (embeddedMatch?.[1] && allowedIdsMap.has(embeddedMatch[1])) {
        return allowedIdsMap.get(embeddedMatch[1]);
    }

    return null;
}

/**
 * Извлекает из произвольного текста уникальные ID сообщений, реально присутствующие в allowedIdsMap.
 */
export function extractAllowedIdsFromText(text, allowedIdsMap) {
    if (typeof text !== 'string' || text.trim().length === 0 || !(allowedIdsMap instanceof Map) || allowedIdsMap.size === 0) {
        return [];
    }

    const extracted = [];
    const seenKeys = new Set();

    const addIfAllowed = (candidate) => {
        if (!candidate) {
            return;
        }
        const key = String(candidate).trim();
        if (allowedIdsMap.has(key) && !seenKeys.has(key)) {
            seenKeys.add(key);
            extracted.push(allowedIdsMap.get(key));
        }
    };

    const explicitIdRe = /(?:\[\s*id\s*:?\s*|\bid\s*:?\s*|#)([A-Za-z0-9_-]+)\s*]?/gi;
    for (const match of text.matchAll(explicitIdRe)) {
        addIfAllowed(match[1]);
    }

    if (extracted.length > 0) {
        return extracted;
    }

    const tokenRe = /\b([A-Za-z0-9_-]+)\b/g;
    for (const match of text.matchAll(tokenRe)) {
        addIfAllowed(match[1]);
    }

    return extracted;
}

function normalizeLlmResult(rawContent, allowedIdsMap) {
    const parsed = tryParseJsonResponse(rawContent);

    if (!parsed) {
        const extractedIds = rawContent ? extractAllowedIdsFromText(rawContent, allowedIdsMap) : [];
        return {
            status: rawContent ? 'PARTIAL' : 'NOT_FOUND',
            answer: rawContent || 'Не удалось получить содержательный ответ от языковой модели.',
            missingInfo: null,
            usedMessageIds: extractedIds,
        };
    }

    const status = VALID_STATUSES.has(parsed.status) ? parsed.status : 'PARTIAL';
    const answer = typeof parsed.answer === 'string' && parsed.answer.trim().length > 0
        ? parsed.answer.trim()
        : (rawContent || 'Ответ не сформирован.');

    const missingInfo = typeof parsed.missingInfo === 'string' && parsed.missingInfo.trim().length > 0
        ? parsed.missingInfo.trim()
        : null;

    const usedMessageIds = [];
    const seenKeys = new Set();
    if (status !== 'NOT_FOUND') {
        if (Array.isArray(parsed.usedMessageIds)) {
            for (const rawId of parsed.usedMessageIds) {
                const resolved = resolveAllowedId(rawId, allowedIdsMap);
                if (resolved !== null && resolved !== undefined) {
                    const key = String(resolved);
                    if (!seenKeys.has(key)) {
                        seenKeys.add(key);
                        usedMessageIds.push(resolved);
                    }
                }
            }
        }

        if (usedMessageIds.length === 0) {
            const fromAnswer = extractAllowedIdsFromText(answer, allowedIdsMap);
            for (const resolved of fromAnswer) {
                const key = String(resolved);
                if (!seenKeys.has(key)) {
                    seenKeys.add(key);
                    usedMessageIds.push(resolved);
                }
            }
        }
    }

    return {
        status,
        answer,
        missingInfo,
        usedMessageIds,
    };
}

function formatFetchError(err) {
    if (err?.name === 'TimeoutError') {
        return `превышен таймаут ${LLM_TIMEOUT_MS} мс`;
    }
    const baseMsg = err?.message || String(err);
    const cause = err?.cause;
    if (!cause || typeof cause !== 'object') {
        return baseMsg;
    }
    const causeParts = [cause.code, cause.message].filter(Boolean);
    return causeParts.length > 0 ? `${baseMsg} (${causeParts.join(': ')})` : baseMsg;
}

async function fetchWithRetry(endpoint, options) {
    let lastError = null;
    for (let attempt = 0; attempt <= MAX_NETWORK_RETRIES; attempt += 1) {
        try {
            return await fetch(endpoint, {
                ...options,
                signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
            });
        } catch (err) {
            lastError = err;
            if (err?.name === 'TimeoutError' || attempt === MAX_NETWORK_RETRIES) {
                throw err;
            }
            console.warn(
                `[LlmClient] Повторная попытка ${attempt + 1}/${MAX_NETWORK_RETRIES} после сетевой ошибки:`,
                formatFetchError(err)
            );
            await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (attempt + 1)));
        }
    }
    throw lastError;
}

async function callChatCompletions({ llmApiBaseUrl, llmApiKey, llmModel }, messages, useJsonFormat = true) {
    const endpoint = `${llmApiBaseUrl}/chat/completions`;
    const body = {
        model: llmModel,
        temperature: 0.1,
        messages,
    };
    if (useJsonFormat) {
        body.response_format = { type: 'json_object' };
    }

    let response;
    try {
        response = await fetchWithRetry(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${llmApiKey}`,
            },
            body: JSON.stringify(body),
        });
    } catch (err) {
        const reason = formatFetchError(err);
        console.error(`[LlmClient] Ошибка сети при обращении к ${llmApiBaseUrl}:`, reason);
        const error = new Error(`Не удалось обратиться к LLM API: ${reason}`);
        error.code = 'LLM_CONNECTION_ERROR';
        throw error;
    }

    if (!response.ok) {
        const rawErr = await response.text().catch(() => '');
        // Некоторые OpenAI-совместимые модели не поддерживают response_format: json_object — повторяем без него
        if (useJsonFormat && response.status === 400 && /response_format/i.test(rawErr)) {
            return callChatCompletions({ llmApiBaseUrl, llmApiKey, llmModel }, messages, false);
        }

        let detail = rawErr.slice(0, 300);
        try {
            const parsedErr = JSON.parse(rawErr);
            if (parsedErr?.error?.message) {
                detail = parsedErr.error.message;
            }
        } catch {
            // оставляем detail
        }

        console.error(`[LlmClient] HTTP ${response.status} от ${llmApiBaseUrl} (модель ${llmModel}): ${detail}`);
        const error = new Error(`LLM API вернула HTTP ${response.status}: ${detail || response.statusText}`);
        error.code = 'LLM_HTTP_ERROR';
        error.status = response.status;
        throw error;
    }

    return response.json();
}

/**
 * Генерирует структурированный ответ RAG на основе вопроса и найденных чанков переписки.
 */
export async function generateRagAnswer({ question, chunks = [] }) {
    const llmConfig = getLlmConfig();

    const cleanQuestion = typeof question === 'string' ? question.trim() : '';
    if (!cleanQuestion) {
        throw new Error('Вопрос к RAG не может быть пустым');
    }

    if (!Array.isArray(chunks) || chunks.length === 0) {
        return {
            status: 'NOT_FOUND',
            answer: 'В проиндексированной переписке не найдено фрагментов, относящихся к вашему запросу.',
            missingInfo: null,
            usedMessageIds: [],
        };
    }

    const allowedIdsMap = buildAllowedMessageIdsMap(chunks);
    const formattedContext = chunks
        .map((chunk, index) => extractChunkData(chunk, index).formatted)
        .filter((text) => text.length > 0)
        .join('\n\n');

    const userPrompt = `Вопрос пользователя:\n${cleanQuestion}\n\nНайденные фрагменты переписки:\n${formattedContext}`;

    const data = await callChatCompletions(llmConfig, [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
    ]);

    const rawContent = extractMessageContent(data);
    return normalizeLlmResult(rawContent, allowedIdsMap);
}
