import { config } from '../config.js';
import { generateRagAnswer } from './llmClient.js';
import { embedQuery } from './ollamaClient.js';
import { searchPoints } from './qdrantClient.js';

const MAX_QUESTION_LENGTH = 1000;
const SEARCH_LIMIT = 6;
const DEFAULT_SEARCH_SCORE_THRESHOLD = 0.32;

function createInvalidQuestionError(message) {
    const error = new Error(message);
    error.name = 'INVALID_QUESTION';
    error.code = 'INVALID_QUESTION';
    return error;
}

function buildSourceIndex(hits) {
    const byMessageId = new Map();

    for (const hit of hits) {
        const sourceMessages = Array.isArray(hit?.payload?.sourceMessages)
            ? hit.payload.sourceMessages
            : [];

        for (const msg of sourceMessages) {
            if (msg?.messageId === undefined || msg?.messageId === null) {
                continue;
            }
            const key = String(msg.messageId);
            const existing = byMessageId.get(key);
            if (!existing || hit.score > existing.score) {
                byMessageId.set(key, {
                    messageId: msg.messageId,
                    author: msg.author ?? 'Неизвестный автор',
                    date: msg.date ?? null,
                    quote: msg.text ?? '',
                    score: Number(hit.score.toFixed(4)),
                });
            }
        }
    }

    return byMessageId;
}

function selectAnswerSources(llmResult, hits, sourceByMessageId) {
    if (llmResult.status === 'NOT_FOUND') {
        return [];
    }

    const selected = [];
    const seen = new Set();

    if (Array.isArray(llmResult.usedMessageIds) && llmResult.usedMessageIds.length > 0) {
        for (const id of llmResult.usedMessageIds) {
            const key = String(id);
            const source = sourceByMessageId.get(key);
            if (source && !seen.has(key)) {
                seen.add(key);
                selected.push(source);
            }
        }
    }

    // Если LLM дала ответ без конкретных usedMessageIds — берём дедуплицированные источники из топ-2 чанков
    if (selected.length === 0 && hits.length > 0) {
        for (const hit of hits.slice(0, 2)) {
            const topMessages = Array.isArray(hit?.payload?.sourceMessages)
                ? hit.payload.sourceMessages
                : [];

            for (const msg of topMessages) {
                const key = String(msg?.messageId ?? '');
                const source = sourceByMessageId.get(key);
                if (source && !seen.has(key)) {
                    seen.add(key);
                    selected.push(source);
                }
            }
        }
    }

    return selected;
}

/**
 * Выполняет полный RAG-пайплайн: эмбеддинг вопроса -> поиск в Qdrant -> ответ LLM со строгой привязкой к источникам.
 */
export async function answerQuestion(question) {
    const cleanQuestion = typeof question === 'string' ? question.trim() : '';
    if (!cleanQuestion) {
        throw createInvalidQuestionError('Поле question обязательно и не может быть пустым');
    }
    if (cleanQuestion.length > MAX_QUESTION_LENGTH) {
        throw createInvalidQuestionError(`Вопрос слишком длинный (максимум ${MAX_QUESTION_LENGTH} символов)`);
    }

    const queryVector = await embedQuery(cleanQuestion);
    const scoreThreshold = config.rag.searchScoreThreshold ?? DEFAULT_SEARCH_SCORE_THRESHOLD;
    const hits = await searchPoints(queryVector, {
        limit: SEARCH_LIMIT,
        scoreThreshold,
    });

    if (hits.length === 0) {
        return {
            status: 'NOT_FOUND',
            answer: 'По вашему запросу в переписке «ВЯЗЬМА БАРАХОЛКА» подходящих объявлений не найдено.',
            missingInfo: null,
            sources: [],
        };
    }

    const llmResult = await generateRagAnswer({
        question: cleanQuestion,
        chunks: hits,
    });

    const sourceByMessageId = buildSourceIndex(hits);
    const sources = selectAnswerSources(llmResult, hits, sourceByMessageId);

    return {
        status: llmResult.status,
        answer: llmResult.answer,
        missingInfo: llmResult.missingInfo ?? null,
        sources,
    };
}
