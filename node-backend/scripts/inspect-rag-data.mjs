import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parseAndCleanMessages } from '../src/rag/telegramParser.js';
import { chunkMessages } from '../src/rag/chunker.js';

function main() {
    const inputPath = process.argv[2];
    if (!inputPath) {
        console.error('Использование: node node-backend/scripts/inspect-rag-data.mjs <путь-к-result.json>');
        process.exit(1);
    }

    const resolvedPath = path.resolve(process.cwd(), inputPath);
    if (!fs.existsSync(resolvedPath)) {
        console.error(`Файл не найден: ${resolvedPath}`);
        process.exit(1);
    }

    const rawJson = fs.readFileSync(resolvedPath, 'utf8');
    const exportData = JSON.parse(rawJson);

    const { messages, stats } = parseAndCleanMessages(exportData);
    const { chunks, chunkStats } = chunkMessages(messages);

    console.log('=== Сводная статистика подготовки данных ===');
    console.log(`Чат:                  ${stats.chatName}`);
    console.log(`Период выгрузки:      ${stats.periodStart ?? '—'} .. ${stats.periodEnd ?? '—'}`);
    console.log(`Всего сырых записей:  ${stats.totalRawMessages}`);
    console.log(`Исключено сервисных:  ${stats.excludedService}`);
    console.log(`Исключено пустых:     ${stats.excludedEmpty}`);
    console.log(`Исключено шума:       ${stats.excludedNoise}`);
    console.log(`Очищено сообщений:    ${stats.cleanedCount}`);
    console.log('');
    console.log('=== Статистика чанкинга ===');
    console.log(`Количество чанков:    ${chunkStats.totalChunks}`);
    console.log(`Средняя длина чанка:  ${chunkStats.avgLength} симв.`);
    console.log(`Мин. длина чанка:     ${chunkStats.minLength} симв.`);
    console.log(`Макс. длина чанка:    ${chunkStats.maxLength} симв.`);
    console.log('');

    const examples = [];
    const multiMessageChunk = chunks.find((c) => c.sourceMessages.length > 1);
    const singleLongChunk = chunks.find((c) => c.sourceMessages.length === 1 && c.charLength > 250);

    for (const candidate of [chunks[0], multiMessageChunk, singleLongChunk, ...chunks]) {
        if (candidate && !examples.includes(candidate)) {
            examples.push(candidate);
        }
        if (examples.length >= 3) {
            break;
        }
    }

    console.log(`=== Примеры чанков (${examples.length}) ===`);
    for (const chunk of examples) {
        console.log(`\n--- Чанк #${chunk.chunkIndex} (длина: ${chunk.charLength}, сообщений: ${chunk.sourceMessages.length}) ---`);
        console.log(`Период: ${chunk.dateFrom} .. ${chunk.dateTo}`);
        console.log(`Авторы: ${chunk.authors.join(', ')}`);
        console.log(`ID сообщений: [${chunk.messageIds.join(', ')}]`);
        console.log('Текст чанка:');
        console.log(chunk.chunkText);
        console.log('sourceMessages:');
        console.log(JSON.stringify(chunk.sourceMessages, null, 2));
    }
}

main();
