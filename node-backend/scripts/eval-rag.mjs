import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_QUERY_URL = 'https://localhost/api/rt/rag/query';
const REQUEST_TIMEOUT_MS = 90_000;
const QUOTE_PREVIEW_MAX_CHARS = 180;

const DEFAULT_TEST_CASES = [
    {
        label: '1. Прямой вопрос по объявлению',
        expectedStatus: 'ANSWERED',
        question: 'Кто продаёт монитор Phillips 24 дюйма и какая у него цена и дефект?',
    },
    {
        label: '2. Перефразированный вопрос (синоним)',
        expectedStatus: 'ANSWERED',
        question: 'Есть ли в продаже спальная принадлежность для кровати размером 80 на 200 и сколько она стоит?',
    },
    {
        label: '3. Вопрос с недостающей характеристикой',
        expectedStatus: 'PARTIAL',
        question: 'Продаётся ли холодильник ЗИЛ и какой у него год выпуска, объём и цвет?',
    },
    {
        label: '4. Вопрос про отсутствующий товар',
        expectedStatus: 'NOT_FOUND',
        question: 'Кто продаёт космический корабль или серверную стойку HP 42U в Вязьме?',
    },
];

function printUsage() {
    console.log(`Использование:
  node node-backend/scripts/eval-rag.mjs [опции]

Опции:
  --url <url>           URL эндпоинта RAG (по умолчанию: ${DEFAULT_QUERY_URL})
  --auth-url <url>      URL логина (по умолчанию: <origin>/api/auth/login)
  --login <login>       Логин для /api/auth/login (или env RAG_EVAL_LOGIN)
  --password <pass>     Пароль для /api/auth/login (или env RAG_EVAL_PASSWORD)
  --cookie <cookie>     Готовый заголовок Cookie, например "accessToken=..." (или env RAG_EVAL_COOKIE)
  --token <jwt>         Bearer JWT-токен (или env RAG_EVAL_TOKEN)
  --questions <file>    Путь к JSON-файлу со списком тестовых вопросов [{ label, expectedStatus, question }]
  --strict-tls          Включить строгую проверку TLS-сертификата (по умолчанию self-signed разрешён)
  --help, -h            Показать эту справку`);
}

function parseCliArgs(argv) {
    const args = {
        url: process.env.RAG_QUERY_URL || DEFAULT_QUERY_URL,
        authUrl: process.env.RAG_AUTH_URL || '',
        login: process.env.RAG_EVAL_LOGIN || '',
        password: process.env.RAG_EVAL_PASSWORD || '',
        cookie: process.env.RAG_EVAL_COOKIE || '',
        token: process.env.RAG_EVAL_TOKEN || '',
        questionsPath: '',
        strictTls: false,
        help: false,
    };

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            args.help = true;
        } else if (arg === '--strict-tls') {
            args.strictTls = true;
        } else if (arg === '--url' && argv[i + 1]) {
            args.url = argv[++i];
        } else if (arg === '--auth-url' && argv[i + 1]) {
            args.authUrl = argv[++i];
        } else if (arg === '--login' && argv[i + 1]) {
            args.login = argv[++i];
        } else if (arg === '--password' && argv[i + 1]) {
            args.password = argv[++i];
        } else if (arg === '--cookie' && argv[i + 1]) {
            args.cookie = argv[++i];
        } else if (arg === '--token' && argv[i + 1]) {
            args.token = argv[++i];
        } else if (arg === '--questions' && argv[i + 1]) {
            args.questionsPath = argv[++i];
        } else {
            throw new Error(`Неизвестный аргумент: ${arg}`);
        }
    }

    return args;
}

function requestJson(targetUrl, { method = 'GET', headers = {}, body = null, strictTls = false } = {}) {
    const parsedUrl = new URL(targetUrl);
    const transport = parsedUrl.protocol === 'https:' ? https : http;
    const payload = body !== null ? JSON.stringify(body) : null;

    const requestHeaders = {
        Accept: 'application/json',
        ...headers,
    };
    if (payload !== null) {
        requestHeaders['Content-Type'] = 'application/json';
        requestHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    return new Promise((resolve, reject) => {
        const req = transport.request(
            parsedUrl,
            {
                method,
                headers: requestHeaders,
                rejectUnauthorized: strictTls,
                timeout: REQUEST_TIMEOUT_MS,
            },
            (res) => {
                const chunks = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('end', () => {
                    const rawBody = Buffer.concat(chunks).toString('utf8');
                    let json = null;
                    try {
                        json = rawBody ? JSON.parse(rawBody) : null;
                    } catch {
                        // оставляем json = null
                    }
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        rawBody,
                        json,
                    });
                });
            }
        );

        req.on('timeout', () => {
            req.destroy(new Error(`Превышен таймаут запроса (${REQUEST_TIMEOUT_MS} мс)`));
        });
        req.on('error', reject);

        if (payload !== null) {
            req.write(payload);
        }
        req.end();
    });
}

function extractCookieHeader(setCookieHeaders) {
    if (!Array.isArray(setCookieHeaders) || setCookieHeaders.length === 0) {
        return '';
    }
    return setCookieHeaders
        .map((entry) => String(entry).split(';')[0].trim())
        .filter(Boolean)
        .join('; ');
}

async function resolveAuthHeaders(args) {
    if (args.token) {
        return { Authorization: `Bearer ${args.token}` };
    }
    if (args.cookie) {
        return { Cookie: args.cookie };
    }
    if (!args.login || !args.password) {
        throw new Error(
            'Укажите учётные данные (--login и --password), --cookie или --token. Запустите с --help для справки.'
        );
    }

    const queryOrigin = new URL(args.url).origin;
    const authUrl = args.authUrl || `${queryOrigin}/api/auth/login`;
    const loginRes = await requestJson(authUrl, {
        method: 'POST',
        body: { login: args.login, password: args.password },
        strictTls: args.strictTls,
    });

    if (loginRes.status < 200 || loginRes.status >= 300) {
        const detail = loginRes.json?.error || loginRes.json?.message || loginRes.rawBody || `HTTP ${loginRes.status}`;
        throw new Error(`Не удалось авторизоваться (${authUrl}): ${detail}`);
    }

    const cookieHeader = extractCookieHeader(loginRes.headers['set-cookie']);
    if (!cookieHeader) {
        throw new Error(`Авторизация прошла (HTTP ${loginRes.status}), но сервер не вернул Set-Cookie`);
    }

    return { Cookie: cookieHeader };
}

function loadTestCases(questionsPath) {
    if (!questionsPath) {
        return DEFAULT_TEST_CASES;
    }

    const resolved = path.resolve(process.cwd(), questionsPath);
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (!Array.isArray(parsed) || parsed.length === 0) {
        throw new Error(`Файл вопросов ${resolved} должен содержать непустой JSON-массив`);
    }
    return parsed;
}

function formatQuotePreview(text) {
    const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (normalized.length <= QUOTE_PREVIEW_MAX_CHARS) {
        return normalized;
    }
    return `${normalized.slice(0, QUOTE_PREVIEW_MAX_CHARS)}…`;
}

async function main() {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.help) {
        printUsage();
        return;
    }

    const testCases = loadTestCases(args.questionsPath);
    const authHeaders = await resolveAuthHeaders(args);

    console.log(`=== Проверка качества RAG ===`);
    console.log(`URL: ${args.url}`);
    console.log(`Контрольных вопросов: ${testCases.length}\n`);

    let matchedExpected = 0;
    let totalDurationMs = 0;

    for (let i = 0; i < testCases.length; i += 1) {
        const testCase = testCases[i];
        const label = testCase.label || `Запрос #${i + 1}`;
        const startedAt = Date.now();

        console.log(`------------------------------------------------------------`);
        console.log(`${label}`);
        console.log(`Вопрос: ${testCase.question}`);
        if (testCase.expectedStatus) {
            console.log(`Ожидаемый статус: ${testCase.expectedStatus}`);
        }

        const response = await requestJson(args.url, {
            method: 'POST',
            headers: authHeaders,
            body: { question: testCase.question },
            strictTls: args.strictTls,
        });

        const elapsedMs = Date.now() - startedAt;
        totalDurationMs += elapsedMs;

        if (response.status < 200 || response.status >= 300 || !response.json) {
            const detail = response.json?.error || response.rawBody || `HTTP ${response.status}`;
            console.log(`Результат: ОШИБКА HTTP ${response.status} (${elapsedMs} мс): ${detail}\n`);
            continue;
        }

        const data = response.json;
        const isMatch = !testCase.expectedStatus || data.status === testCase.expectedStatus;
        if (isMatch) {
            matchedExpected += 1;
        }

        console.log(`Статус ответа: ${data.status} ${testCase.expectedStatus ? (isMatch ? '[OK]' : `[ОЖИДАЛОСЬ ${testCase.expectedStatus}]`) : ''}`);
        console.log(`Время ответа:  ${elapsedMs} мс`);
        console.log(`Ответ LLM:\n${data.answer}`);
        console.log(`missingInfo:   ${data.missingInfo ?? 'null'}`);

        const sources = Array.isArray(data.sources) ? data.sources : [];
        console.log(`Источники (${sources.length}):`);
        if (sources.length === 0) {
            console.log('  (нет источников)');
        } else {
            for (const src of sources) {
                const scoreStr = typeof src.score === 'number' ? ` | score=${src.score}` : '';
                console.log(`  - [ID: ${src.messageId}] ${src.author} (${src.date ?? '—'}${scoreStr})`);
                console.log(`    "${formatQuotePreview(src.quote)}"`);
            }
        }
        console.log('');
    }

    const avgMs = testCases.length > 0 ? Math.round(totalDurationMs / testCases.length) : 0;
    console.log(`============================================================`);
    console.log(`Итого совпадений по ожидаемому статусу: ${matchedExpected} / ${testCases.length}`);
    console.log(`Среднее время ответа: ${avgMs} мс`);
}

main().catch((err) => {
    console.error('[eval-rag] Ошибка:', err?.message || err);
    process.exit(1);
});
