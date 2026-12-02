const MIN_MEANINGFUL_LENGTH = 10;
const UNKNOWN_AUTHOR = 'Неизвестный автор';

const INVISIBLE_CHARS_RE = /[\u200B\uFEFF\u200E\u200F\u2060]/g;
const HORIZONTAL_SPACES_RE = /[ \t\f\v]+/g;
const EXCESS_NEWLINES_RE = /\n{3,}/g;
const HAS_LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;

// Короткие ценовые сообщения (например: "5000руб", "1000р", "2к", "2500") имеют смысл в контексте объявлений
const PRICE_ONLY_RE = /^\d[\d\s.,]*(?:р|руб\.?|₽|к|k|тыс\.?)?$/i;

// Служебные и антиспам-боты, чьи технические уведомления не содержат объявлений
const SERVICE_BOT_AUTHORS = new Set([
    'chatkeeperbot',
    'grouphelpbot',
    'combot',
    'missrose_bot',
    'shieldy_bot',
    'iris_cm_bot',
]);

// Односложные диалоговые реплики и стоп-фразы без смысловой нагрузки для поиска
const STOP_PHRASES = new Set([
    'ок',
    'окей',
    'ok',
    'спс',
    'спасибо',
    'благодарю',
    'плюс',
    'бронь',
    'продано',
    'продан',
    'продана',
    'забрали',
    'забрал',
    'забрала',
    'актуально',
    'есть',
    'в лс',
    'написал',
    'написала',
    'ответил',
    'ответила',
    'привет',
    'всем привет',
    'понял',
    'поняла',
    'понятно',
    'ага',
    'угу',
    'да',
    'нет',
    'хорошо',
    'ладно',
    'ясно',
    'ап',
    'up',
    'лс',
    'торг',
    'цена',
]);

function createInvalidExportError(message) {
    const error = new Error(message);
    error.name = 'INVALID_TELEGRAM_EXPORT';
    error.code = 'INVALID_TELEGRAM_EXPORT';
    return error;
}

/**
 * Извлекает плоский текст из поля `text` экспорта Telegram Desktop,
 * где значение может быть строкой или массивом строк/объектов форматирования.
 */
export function extractMessageText(rawText) {
    if (typeof rawText === 'string') {
        return rawText;
    }

    if (Array.isArray(rawText)) {
        return rawText
            .map((part) => {
                if (typeof part === 'string') {
                    return part;
                }
                if (part && typeof part === 'object' && typeof part.text === 'string') {
                    return part.text;
                }
                return '';
            })
            .join('');
    }

    return '';
}

function normalizeMessageText(rawText) {
    return rawText
        .replace(INVISIBLE_CHARS_RE, '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => line.replace(HORIZONTAL_SPACES_RE, ' ').trim())
        .join('\n')
        .replace(EXCESS_NEWLINES_RE, '\n\n')
        .trim();
}

function resolveAuthor(msg) {
    if (typeof msg.from === 'string' && msg.from.trim().length > 0) {
        return msg.from.trim();
    }
    if (typeof msg.actor === 'string' && msg.actor.trim().length > 0) {
        return msg.actor.trim();
    }
    if (typeof msg.from_id === 'string' && msg.from_id.trim().length > 0) {
        return msg.from_id.trim();
    }
    return UNKNOWN_AUTHOR;
}

function parseTimestampMs(msg) {
    if (msg.date_unixtime !== undefined && msg.date_unixtime !== null) {
        const unixSeconds = Number(msg.date_unixtime);
        if (Number.isFinite(unixSeconds)) {
            return unixSeconds * 1000;
        }
    }

    if (typeof msg.date === 'string' && msg.date.trim().length > 0) {
        const parsed = Date.parse(msg.date);
        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }

    return 0;
}

function isServiceBotMessage(msg) {
    const fromNormalized = typeof msg.from === 'string' ? msg.from.trim().toLowerCase() : '';
    const fromIdNormalized = typeof msg.from_id === 'string' ? msg.from_id.trim().toLowerCase() : '';
    return SERVICE_BOT_AUTHORS.has(fromNormalized) || SERVICE_BOT_AUTHORS.has(fromIdNormalized);
}

function isPriceExpression(text) {
    if (!PRICE_ONLY_RE.test(text)) {
        return false;
    }
    const digitsOnly = text.replace(/\D/g, '');
    return digitsOnly.length >= 2 || /(?:р|руб|₽|к|k|тыс)/i.test(text);
}

function isNoiseMessage(text) {
    // Сообщения только из эмодзи, знаков препинания и спецсимволов
    if (!HAS_LETTER_OR_DIGIT_RE.test(text)) {
        return true;
    }

    // Проверка на стоп-фразы без смысловых деталей (с сохранением знаков внутри короткой проверки)
    const normalizedPhrase = text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (normalizedPhrase.length === 0 || STOP_PHRASES.has(normalizedPhrase)) {
        return true;
    }

    if (text.length < MIN_MEANINGFUL_LENGTH && !isPriceExpression(text)) {
        return true;
    }

    return false;
}

function compareMessages(a, b) {
    if (a.timestampMs !== b.timestampMs) {
        return a.timestampMs - b.timestampMs;
    }

    const numA = Number(a.originalId);
    const numB = Number(b.originalId);
    if (Number.isFinite(numA) && Number.isFinite(numB)) {
        return numA - numB;
    }

    return String(a.originalId).localeCompare(String(b.originalId), undefined, { numeric: true });
}

/**
 * Парсит и очищает JSON-выгрузку Telegram Desktop, возвращая отсортированные сообщения и статистику фильтрации.
 */
export function parseAndCleanMessages(exportData) {
    if (!exportData || typeof exportData !== 'object' || Array.isArray(exportData) || !Array.isArray(exportData.messages)) {
        throw createInvalidExportError('Некорректный формат Telegram JSON: ожидается объект с массивом messages');
    }

    const chatName = typeof exportData.name === 'string' && exportData.name.trim().length > 0
        ? exportData.name.trim()
        : 'Без названия';

    let excludedService = 0;
    let excludedEmpty = 0;
    let excludedNoise = 0;
    const cleanedMessages = [];

    for (const msg of exportData.messages) {
        if (!msg || typeof msg !== 'object' || msg.type !== 'message') {
            excludedService += 1;
            continue;
        }

        const text = normalizeMessageText(extractMessageText(msg.text));
        if (text.length === 0) {
            excludedEmpty += 1;
            continue;
        }

        if (isServiceBotMessage(msg) || isNoiseMessage(text)) {
            excludedNoise += 1;
            continue;
        }

        const timestampMs = parseTimestampMs(msg);
        const date = typeof msg.date === 'string' && msg.date.trim().length > 0
            ? msg.date.trim()
            : new Date(timestampMs).toISOString();

        cleanedMessages.push({
            originalId: msg.id,
            author: resolveAuthor(msg),
            date,
            timestampMs,
            replyToMessageId: msg.reply_to_message_id ?? null,
            text,
        });
    }

    cleanedMessages.sort(compareMessages);

    const periodStart = cleanedMessages.length > 0 ? cleanedMessages[0].date : null;
    const periodEnd = cleanedMessages.length > 0 ? cleanedMessages[cleanedMessages.length - 1].date : null;

    return {
        messages: cleanedMessages,
        stats: {
            chatName,
            totalRawMessages: exportData.messages.length,
            excludedService,
            excludedEmpty,
            excludedNoise,
            cleanedCount: cleanedMessages.length,
            periodStart,
            periodEnd,
        },
    };
}
