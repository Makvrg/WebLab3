import { config } from '../config.js';
import { generateRagAnswer } from './llmClient.js';
import { embedQueryWithMeta, embedTexts } from './ollamaClient.js';
import { ensureTextPayloadIndex, scrollPoints, searchPoints } from './qdrantClient.js';

const DEFAULT_MAX_QUESTION_LENGTH = 1000;
const DEFAULT_SEARCH_SCORE_THRESHOLD = 0.24;
const SEMANTIC_CANDIDATE_LIMIT = 45;
const TEXT_FILTERED_SEARCH_LIMIT = 35;
const TEXT_SCROLL_LIMIT = 25;
const MIN_FINAL_RELEVANCE_SCORE = 0.42;
const MIN_SOURCE_RELEVANCE_SCORE = 0.50;
const MAX_CHUNKS_FOR_LLM = 24;

// Разговорные и служебные слова, которые не задают предмет поиска в барахолке
const QUERY_STOP_WORDS = new Set([
    'хочу', 'купить', 'покупать', 'покупка', 'продать', 'продавать', 'продаёт', 'продает',
    'продаётся', 'продается', 'продаже', 'продам', 'продаю', 'сдать', 'сдаёт', 'сдает',
    'сдаётся', 'сдается', 'снять', 'нужен', 'нужна', 'нужно', 'нужны', 'ищу', 'искать',
    'найти', 'найди', 'покажи', 'покажите', 'подскажите', 'скажите', 'пожалуйста',
    'стоит', 'стоят', 'стоимость', 'цена', 'цены', 'цене', 'почем', 'почём', 'сколько',
    'кто', 'где', 'когда', 'куда', 'как', 'какой', 'какая', 'какие', 'какое', 'какую',
    'есть', 'ли', 'или', 'для', 'под', 'над', 'при', 'про', 'без', 'что', 'это', 'мне',
    'меня', 'у', 'в', 'во', 'на', 'по', 'из', 'от', 'до', 'за', 'с', 'со', 'о', 'об',
    'к', 'ко', 'не', 'ни', 'да', 'а', 'но', 'и', 'него', 'неё', 'нее', 'них', 'его', 'её',
    'объявление', 'объявления', 'объявлениях', 'объявлениям', 'предложение', 'предложения',
    'вариант', 'варианты', 'рассмотрю', 'также', 'здравствуйте', 'привет',
    'чат', 'чате', 'вязьма', 'вязьме', 'барахолка', 'барахолке', 'товар', 'вещь', 'вещи',
    'хорошем', 'отличном', 'новом', 'рабочем', 'недорогой', 'желательно', 'целым',
    'состоянии', 'год', 'выпуска', 'цвет', 'объем', 'объём', 'объемом', 'размер',
    'район', 'дефект', 'наличии', 'наличие', 'актуально', 'нибудь', 'то', 'литра',
    'общежития', 'общежитие', 'коробкой', 'коробка',
]);

const SEEK_BUYER_RE = /\b(?:кто\s+хочет\s+купить|кто\s+ищет|кто\s+покупает|кому\s+нуж(?:ен|на|но|ны)|есть\s+ли\s+спрос)\b/i;
const BUYER_REQUEST_RE = /(?:#куплю|#ищу|#сниму|\b(?:куплю|ищу|сниму)\b|кто[- ]?(?:нибудь|то)\s+прода[её]т|никто\s+не\s+прода[её]т|есть\s+у\s+кого\s+на\s+продажу)/i;
const SELLER_OFFER_RE = /(?:#продам|#продаю|#отдам|#сдам|тип\s+сделки:\s*#?продам|\b(?:продам|продаю|прода[её]тся|отдам|сдам|сда[её]тся|обменяю)\b)/i;
const PRICE_HINT_RE = /(?:\d[\d\s.,]*\s*(?:р|руб\.?|₽|к|k|тыс\.?)\b|цена\s*:)/i;
const SOLD_MARKER_RE = /(?:❗️\s*продано\s*❗️|\bпродано\b|снято\s+с\s+продажи)/i;

function createInvalidQuestionError(message) {
    const error = new Error(message);
    error.name = 'INVALID_QUESTION';
    error.code = 'INVALID_QUESTION';
    return error;
}

function stripRussianEnding(word) {
    if (word.length <= 4) {
        return word;
    }
    if (word.length >= 6) {
        return word.replace(/(?:ями|ами|ого|его|ому|ему|ыми|ими|ов|ев|ей|ий|ый|ой|ая|яя|ое|ее|ые|ие|ам|ям|ах|ях|ом|ем|ую|юю|у|ю|а|я|е|и|ы|о)$/u, '');
    }
    return word.replace(/(?:у|ю|а|я|е|и|ы|о)$/u, '');
}

function isSpecificKeyword(word) {
    return (/[a-z]/i.test(word) && word.length >= 2) || /\d/.test(word);
}

function isBrandOrModelKeyword(word) {
    return /[a-z]/i.test(word) && word.length >= 2;
}

function analyzeQuery(question) {
    const intent = SEEK_BUYER_RE.test(question) ? 'SEEK_BUYER' : 'SEEK_OFFER';
    const rawTokens = question
        .toLowerCase()
        .replace(/ё/g, 'е')
        .match(/[\p{L}\p{N}]{2,}/gu) || [];

    const keywords = [];
    const seen = new Set();
    for (const token of rawTokens) {
        if (QUERY_STOP_WORDS.has(token) || seen.has(token)) {
            continue;
        }
        seen.add(token);
        keywords.push(token);
    }

    // Приоритезируем специфические слова (бренды, модели, числа) в начале списка
    const prioritizedKeywords = [...keywords].sort((a, b) => {
        const specDiff = Number(isSpecificKeyword(b)) - Number(isSpecificKeyword(a));
        if (specDiff !== 0) {
            return specDiff;
        }
        return b.length - a.length;
    });

    const stems = [];
    const specificStems = [];
    const brandStems = [];
    const seenStems = new Set();
    for (const kw of keywords) {
        const stem = stripRussianEnding(kw);
        const normalizedStem = stem.length >= 3 ? stem : kw;
        if (!seenStems.has(normalizedStem)) {
            seenStems.add(normalizedStem);
            stems.push(normalizedStem);
            if (isSpecificKeyword(kw)) {
                specificStems.push(normalizedStem);
            }
            if (isBrandOrModelKeyword(kw)) {
                brandStems.push(normalizedStem);
            }
        }
    }

    const coreSubject = keywords.slice(0, 8).join(' ').trim();
    const expandedQueries = [];

    if (intent === 'SEEK_OFFER' && coreSubject) {
        expandedQueries.push(`продам продаю цена ${coreSubject}`);
        if (coreSubject.toLowerCase() !== question.toLowerCase()) {
            expandedQueries.push(coreSubject);
        }
    } else if (intent === 'SEEK_BUYER' && coreSubject) {
        expandedQueries.push(`куплю ищу ${coreSubject}`);
    }

    return {
        intent,
        keywords,
        prioritizedKeywords,
        stems,
        specificStems,
        brandStems,
        coreSubject,
        expandedQueries,
    };
}

function buildTextFilter(keywords, mode = 'should') {
    if (!Array.isArray(keywords) || keywords.length === 0) {
        return null;
    }

    const clauses = keywords.slice(0, 6).map((kw) => ({
        key: 'chunkText',
        match: { text: kw },
    }));

    return mode === 'must' ? { must: clauses } : { should: clauses };
}

function mergeCandidate(candidateMap, hit, queryKind) {
    const id = String(hit.id);
    const hasVectorScore = typeof hit.score === 'number' && Number.isFinite(hit.score);
    const hitScore = hasVectorScore ? hit.score : 0;
    const existing = candidateMap.get(id);

    if (!existing) {
        candidateMap.set(id, {
            id: hit.id,
            payload: hit.payload ?? {},
            bestVectorScore: hitScore,
            sellerVectorScore: queryKind === 'seller' ? hitScore : 0,
            rawVectorScore: queryKind === 'raw' ? hitScore : 0,
            textFilteredMatch: queryKind === 'textFilter' || queryKind === 'textScroll',
        });
        return;
    }

    if (hitScore > existing.bestVectorScore) {
        existing.bestVectorScore = hitScore;
    }
    if (queryKind === 'seller' && hitScore > existing.sellerVectorScore) {
        existing.sellerVectorScore = hitScore;
    }
    if (queryKind === 'raw' && hitScore > existing.rawVectorScore) {
        existing.rawVectorScore = hitScore;
    }
    if (queryKind === 'textFilter' || queryKind === 'textScroll') {
        existing.textFilteredMatch = true;
    }
}

function classifyChunkText(text) {
    const normalized = String(text ?? '');
    const hasBuyerSignal = BUYER_REQUEST_RE.test(normalized);
    const hasSellerSignal = SELLER_OFFER_RE.test(normalized) || PRICE_HINT_RE.test(normalized);
    const isSold = SOLD_MARKER_RE.test(normalized);

    return {
        isPureBuyerRequest: hasBuyerSignal && !hasSellerSignal,
        isSellerOffer: hasSellerSignal,
        isSold,
    };
}

function computeLexicalMetrics(text, stems, specificStems = [], brandStems = []) {
    if (!Array.isArray(stems) || stems.length === 0) {
        return { ratio: 0, specificRatio: 0, brandRatio: 0, matchedCount: 0 };
    }
    const lowerText = String(text ?? '').toLowerCase().replace(/ё/g, 'е');
    let matchedCount = 0;
    for (const stem of stems) {
        if (lowerText.includes(stem)) {
            matchedCount += 1;
        }
    }

    let specificMatched = 0;
    for (const spec of specificStems) {
        if (lowerText.includes(spec)) {
            specificMatched += 1;
        }
    }

    let brandMatched = 0;
    for (const brand of brandStems) {
        if (lowerText.includes(brand)) {
            brandMatched += 1;
        }
    }

    return {
        ratio: matchedCount / stems.length,
        specificRatio: specificStems.length > 0 ? specificMatched / specificStems.length : 0,
        brandRatio: brandStems.length > 0 ? brandMatched / brandStems.length : 0,
        matchedCount,
    };
}

function rankAndFilterCandidates(candidateMap, analysis) {
    const ranked = [];

    for (const candidate of candidateMap.values()) {
        const chunkText = String(candidate.payload?.chunkText ?? '');
        if (!chunkText.trim()) {
            continue;
        }

        const { isPureBuyerRequest, isSellerOffer, isSold } = classifyChunkText(chunkText);
        const lexical = computeLexicalMetrics(chunkText, analysis.stems, analysis.specificStems, analysis.brandStems);

        // Для поисковых запросов на покупку приоритезируем релевантность продавцов
        const baseVectorScore = analysis.intent === 'SEEK_OFFER' && candidate.sellerVectorScore > 0
            ? Math.max(candidate.sellerVectorScore, candidate.bestVectorScore * 0.92)
            : candidate.bestVectorScore;

        // Если точка пришла только через лексический scroll без векторного скора —
        // допускаем её к дальнейшему отбору только при сильном лексическом совпадении
        const effectiveBase = baseVectorScore > 0
            ? baseVectorScore
            : (lexical.ratio >= 0.5 || lexical.brandRatio > 0 ? 0.36 : 0);

        if (effectiveBase === 0) {
            continue;
        }

        let combinedScore = effectiveBase;
        combinedScore += 0.16 * lexical.ratio;
        if (lexical.specificRatio > 0) {
            combinedScore += 0.14 * lexical.specificRatio;
        }
        if (analysis.brandStems.length > 0) {
            combinedScore += lexical.brandRatio > 0 ? 0.25 * lexical.brandRatio : -0.15;
        }

        if (analysis.intent === 'SEEK_OFFER') {
            if (isSellerOffer) {
                combinedScore += 0.08;
            }
            if (isSold) {
                combinedScore -= 0.07;
            }
            if (isPureBuyerRequest) {
                combinedScore -= 0.32;
            }
        } else if (analysis.intent === 'SEEK_BUYER') {
            if (isPureBuyerRequest) {
                combinedScore += 0.10;
            }
        }

        const normalizedScore = Math.max(0, Math.min(1, Number(combinedScore.toFixed(4))));

        if (normalizedScore < MIN_FINAL_RELEVANCE_SCORE) {
            continue;
        }

        ranked.push({
            id: candidate.id,
            score: normalizedScore,
            vectorScore: candidate.bestVectorScore,
            lexicalRatio: lexical.ratio,
            specificRatio: lexical.specificRatio,
            isPureBuyerRequest,
            isSellerOffer,
            isSold,
            payload: candidate.payload,
        });
    }

    ranked.sort((a, b) => b.score - a.score);

    // Если ищем предложения о продаже и среди найденного есть объявления продавцов/с ценой —
    // отсекаем чужие запросы «Куплю ...», чтобы они не вытесняли реальные товары
    if (analysis.intent === 'SEEK_OFFER') {
        const nonBuyerHits = ranked.filter((item) => !item.isPureBuyerRequest);
        if (nonBuyerHits.length > 0) {
            return nonBuyerHits;
        }
    }

    return ranked;
}

function buildSourceIndex(hits, analysis) {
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
            const msgLexical = computeLexicalMetrics(msg.text, analysis.stems, analysis.specificStems);
            const msgScore = Number(
                Math.min(1, hit.score + 0.02 * msgLexical.ratio).toFixed(4)
            );
            const existing = byMessageId.get(key);
            if (!existing || msgScore > existing.score) {
                byMessageId.set(key, {
                    messageId: msg.messageId,
                    author: msg.author ?? 'Неизвестный автор',
                    date: msg.date ?? null,
                    quote: msg.text ?? '',
                    score: msgScore,
                });
            }
        }
    }

    return byMessageId;
}

function selectAnswerSources(llmResult, rankedHits, sourceByMessageId, analysis) {
    if (llmResult.status === 'NOT_FOUND') {
        return [];
    }

    const selected = [];
    const seen = new Set();

    const addMessageSource = (msgId) => {
        const key = String(msgId ?? '');
        const source = sourceByMessageId.get(key);
        if (source && !seen.has(key)) {
            seen.add(key);
            selected.push(source);
        }
    };

    // 1. Все ID, явно подтверждённые LLM
    if (Array.isArray(llmResult.usedMessageIds)) {
        for (const id of llmResult.usedMessageIds) {
            addMessageSource(id);
        }
    }

    // 2. Все подходящие по релевантности объявления из найденных чанков РАГа
    for (const hit of rankedHits) {
        const isStronglyRelevant = hit.score >= MIN_SOURCE_RELEVANCE_SCORE
            && (analysis.stems.length === 0 || hit.lexicalRatio > 0 || hit.vectorScore >= 0.58);

        if (!isStronglyRelevant) {
            continue;
        }

        const sourceMessages = Array.isArray(hit?.payload?.sourceMessages)
            ? hit.payload.sourceMessages
            : [];

        if (sourceMessages.length === 0) {
            continue;
        }

        if (sourceMessages.length === 1) {
            addMessageSource(sourceMessages[0].messageId);
            continue;
        }

        const matchedMsgs = analysis.stems.length > 0
            ? sourceMessages.filter((msg) => computeLexicalMetrics(msg.text, analysis.stems, analysis.specificStems).matchedCount > 0)
            : [];

        const targetMessages = matchedMsgs.length > 0 ? matchedMsgs : sourceMessages;
        for (const msg of targetMessages) {
            addMessageSource(msg.messageId);
        }
    }

    selected.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    return selected;
}

/**
 * Выполняет полный RAG-пайплайн:
 * проверка длины и токенов для окна BGE (с последовательной обработкой при превышении),
 * гибридный семантический + текстовый поиск в Qdrant, переранжирование по намерению,
 * генерация ответа LLM и возврат всех подходящих объявлений-источников.
 */
export async function answerQuestion(question) {
    const maxQuestionLength = config.rag.maxQuestionLength ?? DEFAULT_MAX_QUESTION_LENGTH;
    const cleanQuestion = typeof question === 'string' ? question.trim() : '';

    if (!cleanQuestion) {
        throw createInvalidQuestionError('Поле question обязательно и не может быть пустым');
    }
    if (cleanQuestion.length > maxQuestionLength) {
        throw createInvalidQuestionError(`Вопрос слишком длинный (максимум ${maxQuestionLength} символов)`);
    }

    // Проверка числа токенов запроса и соответствия контекстному окну BGE
    // (при выходе за окно BGE запрос автоматически обрабатывается последовательно по сегментам)
    const embedMeta = await embedQueryWithMeta(cleanQuestion);
    const analysis = analyzeQuery(cleanQuestion);
    const scoreThreshold = config.rag.searchScoreThreshold ?? DEFAULT_SEARCH_SCORE_THRESHOLD;

    await ensureTextPayloadIndex().catch(() => {});

    const expandedVectors = analysis.expandedQueries.length > 0
        ? await embedTexts(analysis.expandedQueries, { batchSize: analysis.expandedQueries.length })
        : [];

    const textShouldFilter = buildTextFilter(analysis.prioritizedKeywords, 'should');
    const brandKeywords = analysis.prioritizedKeywords.filter(isBrandOrModelKeyword);
    const searchTasks = [];

    // 1. Векторный поиск по исходному запросу (и по отдельным сегментам при последовательной разбивке)
    const rawVectors = embedMeta.wasChunked && embedMeta.segmentVectors.length > 1
        ? [embedMeta.vector, ...embedMeta.segmentVectors]
        : [embedMeta.vector];

    for (const vec of rawVectors) {
        searchTasks.push(
            searchPoints(vec, {
                limit: SEMANTIC_CANDIDATE_LIMIT,
                scoreThreshold,
            }).then((hits) => ({ kind: 'raw', hits }))
        );
    }

    // 2. Векторный поиск по намеренно переформулированному запросу (например, «продам цена ...»)
    for (let i = 0; i < expandedVectors.length; i += 1) {
        const kind = i === 0 && analysis.intent === 'SEEK_OFFER' ? 'seller' : 'subject';
        searchTasks.push(
            searchPoints(expandedVectors[i], {
                limit: SEMANTIC_CANDIDATE_LIMIT,
                scoreThreshold,
            }).then((hits) => ({ kind, hits }))
        );
    }

    // 3. Гибридный векторный поиск с фильтром по ключевым словам
    if (textShouldFilter) {
        const hybridVector = expandedVectors[0] || embedMeta.vector;
        searchTasks.push(
            searchPoints(hybridVector, {
                limit: TEXT_FILTERED_SEARCH_LIMIT,
                scoreThreshold: Math.min(scoreThreshold, 0.18),
                filter: textShouldFilter,
            })
                .then((hits) => ({ kind: 'textFilter', hits }))
                .catch(() => ({ kind: 'textFilter', hits: [] }))
        );
    }

    // 4. Точный текстовый добор + векторный поиск по специфическим брендам/моделям (Phillips, Lenovo, HP и т.п.)
    if (brandKeywords.length > 0) {
        const specificFilter = buildTextFilter(brandKeywords, 'should');
        const brandVector = expandedVectors[0] || embedMeta.vector;
        searchTasks.push(
            searchPoints(brandVector, {
                limit: TEXT_SCROLL_LIMIT,
                scoreThreshold: 0.10,
                filter: specificFilter,
            })
                .then((hits) => ({ kind: 'textFilter', hits }))
                .catch(() => ({ kind: 'textFilter', hits: [] }))
        );
        searchTasks.push(
            scrollPoints({
                filter: specificFilter,
                limit: TEXT_SCROLL_LIMIT,
            })
                .then((hits) => ({ kind: 'textScroll', hits }))
                .catch(() => ({ kind: 'textScroll', hits: [] }))
        );
    }

    const searchResults = await Promise.all(searchTasks);
    const candidateMap = new Map();

    for (const batch of searchResults) {
        for (const hit of batch.hits) {
            mergeCandidate(candidateMap, hit, batch.kind);
        }
    }

    const rankedHits = rankAndFilterCandidates(candidateMap, analysis);
    const chunksForLlm = rankedHits.slice(0, MAX_CHUNKS_FOR_LLM);

    const queryMeta = {
        queryTokens: embedMeta.tokenCount,
        maxBgeTokens: embedMeta.maxTokens,
        wasSequentiallyChunked: embedMeta.wasChunked,
        segmentsCount: embedMeta.segmentCount,
        totalMatchedChunks: rankedHits.length,
    };

    if (chunksForLlm.length === 0) {
        return {
            status: 'NOT_FOUND',
            answer: 'По вашему запросу в переписке «ВЯЗЬМА БАРАХОЛКА» подходящих объявлений не найдено.',
            missingInfo: null,
            sources: [],
            meta: queryMeta,
        };
    }

    const llmResult = await generateRagAnswer({
        question: cleanQuestion,
        chunks: chunksForLlm,
    });

    const sourceByMessageId = buildSourceIndex(rankedHits, analysis);
    const sources = selectAnswerSources(llmResult, rankedHits, sourceByMessageId, analysis);

    return {
        status: llmResult.status,
        answer: llmResult.answer,
        missingInfo: llmResult.missingInfo ?? null,
        sources,
        meta: queryMeta,
    };
}
