const MAX_AUTHOR_GAP_MS = 10 * 60 * 1000;
const TARGET_CHUNK_CHARS = 1000;
const MAX_CHUNK_CHARS = 1400;
const CHUNK_OVERLAP_CHARS = 200;
const UNKNOWN_AUTHOR = 'Неизвестный автор';

function formatMessageHeader(msg) {
    return `[ID: ${msg.originalId} | ${msg.date} | ${msg.author}]`;
}

function formatMessageEntry(msg) {
    return `${formatMessageHeader(msg)}\n${msg.text}`;
}

function buildSourceMessage(msg) {
    return {
        messageId: msg.originalId,
        author: msg.author,
        date: msg.date,
        text: msg.text,
    };
}

/**
 * Находит оптимальную позицию разреза текста (сначала по переносу строки, затем по границе предложения или пробелу).
 */
function findSplitIndex(text, start, maxEnd) {
    if (maxEnd >= text.length) {
        return text.length;
    }

    const minPreferred = start + Math.floor((maxEnd - start) * 0.5);

    const newlinePos = text.lastIndexOf('\n', maxEnd);
    if (newlinePos >= minPreferred) {
        return newlinePos + 1;
    }

    for (const delimiter of ['. ', '! ', '? ', '; ']) {
        const sentencePos = text.lastIndexOf(delimiter, maxEnd - 1);
        if (sentencePos >= minPreferred) {
            return sentencePos + delimiter.length;
        }
    }

    const spacePos = text.lastIndexOf(' ', maxEnd);
    if (spacePos >= minPreferred) {
        return spacePos + 1;
    }

    return maxEnd;
}

function splitLongMessageIntoSlices(text, maxBodyChars, overlapChars) {
    const slices = [];
    const safeMaxBody = Math.max(250, maxBodyChars);
    const safeOverlap = Math.min(overlapChars, Math.floor(safeMaxBody / 3));

    let start = 0;
    while (start < text.length) {
        const targetEnd = Math.min(text.length, start + safeMaxBody);
        const end = findSplitIndex(text, start, targetEnd);
        const part = text.slice(start, end).trim();

        if (part.length > 0) {
            slices.push(part);
        }

        if (end >= text.length) {
            break;
        }

        const nextStart = Math.max(start + 1, end - safeOverlap);
        // Сдвигаем начало перекрытия к ближайшему пробелу/переносу вперед, чтобы не рвать слово посередине
        const boundaryShift = text.indexOf(' ', nextStart);
        start = boundaryShift !== -1 && boundaryShift < end ? boundaryShift + 1 : nextStart;
    }

    return slices;
}

function createChunkObject(chunkIndex, chunkText, group) {
    const uniqueAuthors = [];
    const seenAuthors = new Set();

    for (const msg of group) {
        if (!seenAuthors.has(msg.author)) {
            seenAuthors.add(msg.author);
            uniqueAuthors.push(msg.author);
        }
    }

    return {
        chunkIndex,
        chunkText,
        charLength: chunkText.length,
        messageIds: group.map((msg) => msg.originalId),
        authors: uniqueAuthors,
        dateFrom: group[0].date,
        dateTo: group[group.length - 1].date,
        sourceMessages: group.map(buildSourceMessage),
    };
}

function canJoinGroup(group, groupIds, groupFormattedLength, nextMsg, nextEntryLength) {
    const lastMsg = group[group.length - 1];
    const combinedLength = groupFormattedLength + 2 + nextEntryLength;

    const isReplyToGroup = nextMsg.replyToMessageId !== null
        && nextMsg.replyToMessageId !== undefined
        && groupIds.has(nextMsg.replyToMessageId);

    if (isReplyToGroup && combinedLength <= MAX_CHUNK_CHARS) {
        return true;
    }

    const sameKnownAuthor = nextMsg.author !== UNKNOWN_AUTHOR && lastMsg.author === nextMsg.author;
    const gapMs = nextMsg.timestampMs - lastMsg.timestampMs;

    return sameKnownAuthor
        && gapMs >= 0
        && gapMs <= MAX_AUTHOR_GAP_MS
        && combinedLength <= TARGET_CHUNK_CHARS;
}

function flushGroupToChunks(group, chunks) {
    if (group.length === 0) {
        return;
    }

    if (group.length === 1) {
        const singleMsg = group[0];
        const fullFormatted = formatMessageEntry(singleMsg);

        if (fullFormatted.length > MAX_CHUNK_CHARS) {
            const header = formatMessageHeader(singleMsg);
            const maxBodyChars = MAX_CHUNK_CHARS - header.length - 1;
            const slices = splitLongMessageIntoSlices(singleMsg.text, maxBodyChars, CHUNK_OVERLAP_CHARS);

            for (const sliceText of slices) {
                const chunkText = `${header}\n${sliceText}`;
                chunks.push(createChunkObject(chunks.length, chunkText, group));
            }
            return;
        }
    }

    const chunkText = group.map(formatMessageEntry).join('\n\n');
    chunks.push(createChunkObject(chunks.length, chunkText, group));
}

/**
 * Группирует очищенные сообщения чата объявлений в смысловые чанки с сохранением связей с исходными сообщениями.
 */
export function chunkMessages(messages) {
    if (!Array.isArray(messages) || messages.length === 0) {
        return {
            chunks: [],
            chunkStats: {
                totalChunks: 0,
                avgLength: 0,
                minLength: 0,
                maxLength: 0,
            },
        };
    }

    const chunks = [];
    let currentGroup = [];
    let currentGroupIds = new Set();
    let currentFormattedLength = 0;

    for (const msg of messages) {
        const entry = formatMessageEntry(msg);

        if (currentGroup.length === 0) {
            currentGroup = [msg];
            currentGroupIds = new Set([msg.originalId]);
            currentFormattedLength = entry.length;
            continue;
        }

        if (canJoinGroup(currentGroup, currentGroupIds, currentFormattedLength, msg, entry.length)) {
            currentGroup.push(msg);
            currentGroupIds.add(msg.originalId);
            currentFormattedLength += 2 + entry.length;
        } else {
            flushGroupToChunks(currentGroup, chunks);
            currentGroup = [msg];
            currentGroupIds = new Set([msg.originalId]);
            currentFormattedLength = entry.length;
        }
    }

    flushGroupToChunks(currentGroup, chunks);

    let totalLength = 0;
    let minLength = Number.POSITIVE_INFINITY;
    let maxLength = 0;

    for (const chunk of chunks) {
        totalLength += chunk.charLength;
        if (chunk.charLength < minLength) {
            minLength = chunk.charLength;
        }
        if (chunk.charLength > maxLength) {
            maxLength = chunk.charLength;
        }
    }

    return {
        chunks,
        chunkStats: {
            totalChunks: chunks.length,
            avgLength: chunks.length > 0 ? Math.round(totalLength / chunks.length) : 0,
            minLength: chunks.length > 0 ? minLength : 0,
            maxLength: chunks.length > 0 ? maxLength : 0,
        },
    };
}
