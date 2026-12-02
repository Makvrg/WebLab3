# Промпты и пошаговый план реализации ЛР №7 (RAG по Telegram-чату «ВЯЗЬМА БАРАХОЛКА»)

Этот документ содержит последовательный набор промптов для выполнения лабораторной работы №7 поверх существующей архитектуры ЛР №1–6.

## Принятые архитектурные решения
- **Фронтенд (ЛР №5)**: новая страница `/rag` в AnalogJS (`frontend/src/app/pages/rag/`). Доступ к поиску и вопросам — всем авторизованным пользователям (`USER` и `ADMIN`), панель загрузки и запуска индексации — только `ADMIN`.
- **Бэкенд RAG (ЛР №6)**: отдельный модуль `node-backend/src/rag/` в существующем `node-backend` (чистый ESM на `node:http`).
- **Очередь фоновых задач**: **Redis + BullMQ** (`redis:7-alpine` в `docker-compose.yml`). Воркер запускается в процессе `node-backend`, чтобы напрямую публиковать события прогресса в `appEvents`.
- **Транспорт прогресса в реальном времени**: существующий **WebRTC DataChannel** из ЛР №6 (`werift`, `PeerManager`, `WebRtcService`) с новым типом сообщения `RAG_PROGRESS` (по аналогии с `CSV_PROGRESS`).
  > **Примечание для отчёта:** в ТЗ упоминается «через WebSocket из ЛР №6», но в вашем проекте в ЛР №6 для realtime-доставки используется WebRTC DataChannel, поэтому ЛР №7 переиспользует именно его (плюс REST fallback `GET /api/rt/rag/jobs/:jobId`).
- **Векторная БД**: **Qdrant** отдельным контейнером в `docker-compose.yml` (общение через HTTP REST API).
- **Эмбеддинги**: локальная **Ollama** с мультиязычной моделью `bge-m3` (1024 размерность, хорошо понимает русский язык и объявления барахолки).
- **LLM**: внешнее **OpenAI-совместимое API** (OpenAI / OpenRouter / Gemini и т.п.), ключ и модель передаются через `.env`.

---

## Обязательные требования ПЕРЕД запуском промптов (подготовка окружения)

Выполните все 4 пункта до того, как отдавать промпты ИИ-ассистенту:

1. **Получить API-ключ и параметры для LLM**
   Подготовьте (у напарника или в личном кабинете провайдера) три значения для `.env`:
   - `LLM_API_BASE_URL` — базовый URL OpenAI-совместимого API (например, `https://openrouter.ai/api/v1` или `https://api.openai.com/v1`).
   - `LLM_API_KEY` — секретный API-ключ.
   - `LLM_MODEL` — идентификатор модели (например, `openai/gpt-4o-mini` или `google/gemini-2.0-flash-001` для OpenRouter).

2. **Выгрузить историю чата «ВЯЗЬМА БАРАХОЛКА» из Telegram**
   - Откройте Telegram Desktop -> зайдите в чат «ВЯЗЬМА БАРАХОЛКА» -> меню (`⋮`) -> **Export chat history**.
   - Формат выберите **Machine-readable JSON** (`result.json`).
   - Медиафайлы (фото, видео, голосовые) **отключите**, чтобы экспорт был компактным и быстро загружался.
   - Сохраните файл `result.json` на компьютер (используется для тестирования парсера и загрузки через интерфейс RAG).

3. **Установить и запустить Ollama с моделью эмбеддингов `bge-m3`**
   - Установите Ollama на хост-машину (macOS / Linux / Windows) и запустите её.
   - Скачайте модель эмбеддингов:
     ```bash
     ollama pull bge-m3
     ```
   - Проверьте, что Ollama отвечает и строит вектор размерности 1024:
     ```bash
     curl -s http://localhost:11434/api/embed -d '{"model":"bge-m3","input":"Продам велосипед в Вязьме"}' | head -c 300
     ```

4. **Убедиться, что база проекта ЛР №1–6 запускается**
   - Проверьте наличие сгенерированных ключей (`secrets/jwt_private.pem`, `secrets/jwt_public.pem`) и TLS-сертификатов (`nginx/certs/server.crt`, `nginx/certs/server.key`), либо сгенерируйте их скриптами из `scripts/`.
   - Убедитесь, что `docker compose up --build` поднимает проект без ошибок.

### Правило работы с промптами
Выполняйте промпты **строго по порядку (1 -> 6)**. После каждого промпта выполняйте указанную в нём проверку. Если ассистент что-то пропустил или сломал, исправьте это до перехода к следующему шагу.

---

## Промпт 1. Инфраструктура: Qdrant, Redis, конфигурация и Nginx

Скопируй и отправь ассистенту:

```text
Задача: подготовить инфраструктуру и конфигурацию проекта для модуля RAG (ЛР №7) в Docker Compose, Nginx и node-backend.

Сначала изучи существующие файлы:
- docker-compose.yml
- .env.example
- nginx/nginx.conf
- node-backend/package.json
- node-backend/Dockerfile
- node-backend/src/config.js

Что нужно сделать:

1. Обнови `docker-compose.yml`:
   - Добавь сервис `redis`:
     - образ `redis:7-alpine`
     - healthcheck через `redis-cli ping`
     - volume `redis_data:/data` (добавь `redis_data:` в корневой `volumes:`)
   - Добавь сервис `qdrant`:
     - образ `qdrant/qdrant:latest`
     - пробрось порт `127.0.0.1:6333:6333` (чтобы можно было открывать Qdrant Dashboard локально)
     - volume `qdrant_data:/qdrant/storage` (добавь `qdrant_data:` в корневой `volumes:`)
   - В сервисе `node-backend`:
     - добавь `extra_hosts: ["host.docker.internal:host-gateway"]` (чтобы контейнер видел Ollama на хосте)
     - добавь volume `./rag_uploads:/app/data/uploads` (или named volume `rag_uploads:/app/data/uploads`) для временного хранения загруженных JSON-файлов для очереди BullMQ
     - добавь переменные окружения:
       - `REDIS_URL=${REDIS_URL:-redis://redis:6379}`
       - `QDRANT_URL=${QDRANT_URL:-http://qdrant:6333}`
       - `QDRANT_COLLECTION=${QDRANT_COLLECTION:-vyazma_baraholka}`
       - `OLLAMA_BASE_URL=${OLLAMA_BASE_URL:-http://host.docker.internal:11434}`
       - `OLLAMA_EMBED_MODEL=${OLLAMA_EMBED_MODEL:-bge-m3}`
       - `LLM_API_BASE_URL=${LLM_API_BASE_URL}`
       - `LLM_API_KEY=${LLM_API_KEY}`
       - `LLM_MODEL=${LLM_MODEL}`
       - `RAG_UPLOAD_DIR=/app/data/uploads`
     - добавь в `depends_on` зависимость от `redis` (condition: service_healthy) и `qdrant`.

2. Обнови `.env.example` (не удаляя старые переменные):
   Добавь туда шаблон новых переменных `REDIS_URL`, `QDRANT_URL`, `QDRANT_COLLECTION`, `OLLAMA_BASE_URL`, `OLLAMA_EMBED_MODEL`, `LLM_API_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`.

3. Обнови `nginx/nginx.conf`:
   - В `server` на 443 порту добавь `location /api/rt/rag/` по аналогии с `location /api/rt/csv/`:
     - `proxy_pass http://node-backend:4000;`
     - `proxy_http_version 1.1;`
     - `proxy_buffering off;`
     - `proxy_read_timeout 180s;`
     - `proxy_send_timeout 180s;`
     - передачу заголовков `Host`, `Cookie $http_cookie`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto`.
   - Убедись, что `client_max_body_size 50M;` сохранён.

4. Обнови `node-backend/package.json` и `node-backend/Dockerfile`:
   - Добавь в dependencies `bullmq`, `ioredis` и `busboy` (последний нужен для надёжного разбора `multipart/form-data` до 50 МБ без искажения UTF-8).
   - Убедись, что `node-backend/Dockerfile` создаёт папку `/app/data/uploads` и корректно устанавливает зависимости (`npm install --omit=dev`).

5. Обнови `node-backend/src/config.js`:
   - Добавь секцию `rag` в экспортируемый объект `config` (поддерживай значения по умолчанию там, где это уместно, и аккуратно нормализуй URL без завершающего слэша):
     - `redisUrl`
     - `qdrantUrl`
     - `qdrantCollection`
     - `ollamaBaseUrl`
     - `ollamaEmbedModel`
     - `llmApiBaseUrl`
     - `llmApiKey`
     - `llmModel`
     - `uploadDir`

Ограничения:
- Не трогай существующий Java-бэкенд и существующие эндпоинты WebRTC / CSV.
- В конце кратко перечисли изменённые файлы и напомни, какие строки добавить в локальный `.env`.
```

**Проверка после Промпта 1:**
1. Перенесите новые переменные из `.env.example` в свой `.env` и заполните `LLM_API_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`.
2. Выполните `cd node-backend && npm install`, чтобы обновился `package-lock.json`.
3. Поднимите контейнеры `docker compose up -d redis qdrant` и проверьте:
   ```bash
   curl -s http://127.0.0.1:6333/collections
   ```

---

## Промпт 2. Модуль подготовки данных: парсинг Telegram JSON, очистка и чанкинг

Скопируй и отправь ассистенту:

```text
Задача: реализовать модуль загрузки, очистки и чанкинга выгрузки Telegram-чата «ВЯЗЬМА БАРАХОЛКА» внутри `node-backend/src/rag/`.

Сначала проанализируй формат JSON-экспорта Telegram Desktop (`result.json`):
- Корневой объект содержит `name`, `type`, `id`, массив `messages`.
- У сообщения есть поля `id`, `type`, `date`, `date_unixtime`, `from`, `from_id`, `reply_to_message_id`, `text`, `text_entities`.
- Важная особенность Telegram-экспорта: поле `text` может быть как обычной строкой, так и массивом, где элементы — это строки и объекты вида `{ "type": "link" | "hashtag" | "bold" | ..., "text": "..." }`.

Что нужно реализовать в `node-backend/src/rag/`:

1. Создай файл `node-backend/src/rag/telegramParser.js`:
   - Функция `extractMessageText(rawText)`:
     - Если `rawText` строка -> вернуть её.
     - Если `rawText` массив -> склеить строки и `item.text` из объектов в одну строку.
     - Иначе вернуть `''`.
   - Функция `parseAndCleanMessages(exportData)`:
     - Валидирует структуру JSON (`exportData` должен быть объектом с массивом `messages`; если нет — бросает понятную ошибку с кодом/именем `INVALID_TELEGRAM_EXPORT`).
     - Проходит по всем элементам `messages` и применяет явные правила очистки (со счетчиками причин отсева для статистики!):
       1. Пропускает сервисные сообщения (`msg.type !== 'message'`, например вступления в чат, закрепления, смена фото).
       2. Пропускает сообщения от явных спам/служебных ботов при пустом или шаблонном мусорном тексте (если `text` пустой после нормализации).
       3. Нормализует текст: убирает невидимые символы (`\u200b`, `\ufeff`), заменяет множественные пробелы/переносы (больше 2 подряд) на аккуратные переносы, обрезает пробелы по краям.
       4. Отсеивает пустые сообщения (картинки/стикеры без подписи) и короткий диалоговый шум без смысловой нагрузки (например, сообщения короче 10 символов или состоящие только из эмодзи/знаков препинания/слов вроде «ок», «спс», «плюс», «бронь», «продано» без деталей — при этом не удаляй короткие осмысленные объявления/цены длиннее порога, порог и список стоп-фраз вынеси в константы).
     - Для каждого очищенного сообщения сохраняет строго:
       - `originalId`: число/строка исходного ID сообщения (`msg.id`)
       - `author`: строка (`msg.from?.trim() || msg.actor?.trim() || msg.from_id || 'Неизвестный автор'`)
       - `date`: ISO-строка или исходная дата `msg.date`
       - `timestampMs`: число миллисекунд для сортировки и расчёта временных окон
       - `replyToMessageId`: `msg.reply_to_message_id ?? null`
       - `text`: очищенный текст
     - Сортирует очищенные сообщения по `timestampMs` и `originalId`.
     - Возвращает `{ messages, stats }`, где `stats` содержит:
       - `chatName`
       - `totalRawMessages`
       - `excludedService`
       - `excludedEmpty`
       - `excludedNoise`
       - `cleanedCount`
       - `periodStart` (минимальная дата)
       - `periodEnd` (максимальная дата)

2. Создай файл `node-backend/src/rag/chunker.js`:
   - Реализуй чанкинг переписки, адаптированный под чат объявлений:
     - Идея: в барахолке объявление обычно является самостоятельным сообщением, но иногда продавец пишет 2–3 сообщения подряд (например, текст + цена/уточнение в течение нескольких минут) или отвечает реплаем на своё же объявление.
     - Собери сообщения в смысловые блоки (группы):
       - Объединяй соседние сообщения в один блок, если:
         a) текущее сообщение является `replyToMessageId` к сообщению в текущем блоке (в пределах разумного размера чанка), ИЛИ
         b) у сообщений одинаковый `author` и разница по времени <= 10 минут (`MAX_AUTHOR_GAP_MS`), и суммарная длина не превышает `TARGET_CHUNK_CHARS` (например, `1000` символов).
       - Если одно длинное сообщение превышает `MAX_CHUNK_CHARS` (например, `1400` символов), разрезай его на пересекающиеся подчанки с перекрытием `CHUNK_OVERLAP_CHARS` (например, `200` символов) по границам предложений/переносов строк, чтобы не терять смысл на стыках.
     - Формат текста каждого чанка (то, по чему строятся эмбеддинги и что пойдёт в LLM):
       Каждое сообщение внутри чанка форматируй единообразно, например:
       `[ID: <originalId> | <date> | <author>]\n<text>`
     - Каждый чанк должен обязательно хранить связь со всеми исходными сообщениями, из которых он собран:
       - `chunkIndex` (порядковый номер)
       - `chunkText` (форматированный текст чанка)
       - `charLength`
       - `messageIds`: массив `originalId`
       - `authors`: уникальный массив авторов
       - `dateFrom`, `dateTo`
       - `sourceMessages`: массив `{ messageId, author, date, text }` (оригинальная цитата каждого сообщения в чанке!)
     - Возвращай `{ chunks, chunkStats }` (число чанков, средняя/мин/макс длина чанка).

3. Создай CLI-скрипт проверки `node-backend/scripts/inspect-rag-data.mjs`:
   - Принимает путь к `result.json` как аргумент командной строки.
   - Запускает `parseAndCleanMessages` и `chunkMessages`.
   - Печатает в консоль сводную статистику (период выгрузки, число сырых/очищенных/отфильтрованных сообщений, число чанков, среднюю длину) и выводит 3 примера получившихся чанков со списком `sourceMessages`.

Ограничения:
- Пиши чистый ESM JavaScript, в стиле остального `node-backend` (понятные имена, константы вверху файла, краткие комментарии к нетривиальной логике).
- Не добавляй лишних зависимостей для парсинга.
```

**Проверка после Промпта 2:**
Запустите скрипт на реальном `result.json` (заменив путь на ваш):
```bash
node node-backend/scripts/inspect-rag-data.mjs ./path/to/result.json
```
Убедитесь, что статистика адекватная, период дат верный, текст из массивов Telegram склеивается без `[object Object]`, а каждый чанк содержит `sourceMessages` с текстом, автором, датой и ID. **Сохраните цифры из вывода** — они понадобятся для отчёта!

---

## Промпт 3. Клиенты для Ollama (эмбеддинги), Qdrant (векторная БД) и внешней LLM

Скопируй и отправь ассистенту:

```text
Задача: реализовать три независимых инфраструктурных клиента в `node-backend/src/rag/`:
1) клиент эмбеддингов через Ollama (`bge-m3`),
2) клиент векторного хранилища Qdrant (через встроенный `fetch` и REST API Qdrant),
3) клиент внешней OpenAI-совместимой LLM API.

Сначала прочитай `node-backend/src/config.js`, чтобы использовать точные имена полей конфига.

Что нужно реализовать:

1. `node-backend/src/rag/ollamaClient.js`:
   - Использует `config.rag.ollamaBaseUrl` и `config.rag.ollamaEmbedModel` (`bge-m3`).
   - Функция `embedTexts(texts, { batchSize = 16 } = {})`:
     - Принимает массив строк, разбивает на батчи по `batchSize`.
     - Делает `POST ${ollamaBaseUrl}/api/embed` с `{ model, input: batch }` и таймаутом (например, через `AbortSignal.timeout(60_000)`).
     - Обрабатывает оба возможных формата ответа Ollama (`data.embeddings` — массив векторов, либо fallback на `data.embedding`).
     - Проверяет, что количество векторов совпадает с размером батча и каждый вектор — непустой массив чисел.
     - При сетевой ошибке или HTTP != 200 кидает информативную ошибку (например, если модель не скачана или Ollama не запущена).
   - Функция `embedQuery(text)`: обёртка над `embedTexts([text])`, возвращает один вектор.

2. `node-backend/src/rag/qdrantClient.js`:
   - Использует `config.rag.qdrantUrl` и `config.rag.qdrantCollection`.
   - Работает с Qdrant REST API через `fetch`:
     - `ensureCollection(vectorSize, { recreate = false } = {})`:
       - Если `recreate === true`, удаляет коллекцию `DELETE /collections/${collection}` (игнорируя 404).
       - Проверяет существование коллекции `GET /collections/${collection}`.
       - Если её нет (404) — создаёт `PUT /collections/${collection}` с `{ vectors: { size: vectorSize, distance: 'Cosine' } }`.
       - Если коллекция существует и `recreate === false`, проверяет совместимость размерности вектора и кидает понятную ошибку при несовпадении.
     - `upsertPoints(points, { batchSize = 64 } = {})`:
       - Принимает массив `{ id, vector, payload }`, где `id` — валидный UUID (можно `crypto.randomUUID()` или детерминированный UUIDv5/хеш-UUID из индекса, чтобы не дублировать точки при повторах).
       - Шлёт батчами `PUT /collections/${collection}/points?wait=true` с `{ points: batch }`.
     - `searchPoints(queryVector, { limit = 6, scoreThreshold = 0.35 } = {})`:
       - Шлёт `POST /collections/${collection}/points/search` с `{ vector: queryVector, limit, score_threshold: scoreThreshold, with_payload: true }`.
       - Возвращает нормализованный массив `{ id, score, payload }`.
     - `getCollectionStats()`:
       - Делает `GET /collections/${collection}`. Если 404 — возвращает `{ exists: false, pointsCount: 0 }`.
       - Иначе возвращает `{ exists: true, pointsCount: result.points_count ?? 0, status: result.status, vectorSize }`.

3. `node-backend/src/rag/llmClient.js`:
   - Использует `config.rag.llmApiBaseUrl`, `config.rag.llmApiKey`, `config.rag.llmModel`.
   - Если `llmApiKey` или `llmApiBaseUrl` или `llmModel` не заданы — выбрасывает понятную ошибку `LLM_NOT_CONFIGURED`.
   - Функция `generateRagAnswer({ question, chunks })`:
     - Формирует строгий промпт для LLM:
       - Системная инструкция: ты ассистент по поиску объявлений в Telegram-чате «ВЯЗЬМА БАРАХОЛКА». Отвечай ТОЛЬКО на основании переданных фрагментов переписки. Ничего не додумывай, не выдумывай цены, характеристики, контакты или наличие товара, если их нет в тексте.
       - Отдельно пропиши 3 случая поведения:
         1) Если найденные сообщения полностью отвечают на вопрос -> дай чёткий ответ и перечисли факты со ссылками на ID сообщений.
         2) Если найденные сообщения подтверждают только ЧАСТЬ ответа (например, товар есть, но нужная характеристика — размер, цена, район, состояние — не указана) -> приведи известные сведения и явно укажи, каких именно данных не хватает (`status: "PARTIAL"`, заполнен `missingInfo`).
         3) Если в переданных фрагментах нет подтверждения / нет релевантного товара -> честно сообщи об этом (`status: "NOT_FOUND"`).
       - Попроси LLM вернуть ответ в строгом JSON-формате (используй `response_format: { type: 'json_object' }` с надёжным fallback-парсингом JSON, если модель обернёт ответ в markdown ```json ... ```):
         ```json
         {
           "status": "ANSWERED" | "PARTIAL" | "NOT_FOUND",
           "answer": "текст ответа на русском языке",
           "missingInfo": "строка с перечнем недостающих данных или null",
           "usedMessageIds": [12345, 12346]
         }
         ```
     - Вызывает `POST ${llmApiBaseUrl}/chat/completions` с `Authorization: Bearer ${llmApiKey}`, `temperature: 0.1`, таймаутом (например, 60 сек).
     - Валидирует и нормализует ответ:
       - Если `usedMessageIds` не пустой — оставляет только те ID, которые реально присутствуют в переданных чанках (защита от галлюцинации ID!).
       - Если LLM вернула невалидный JSON, но есть текст — аккуратно оборачивает его как fallback, не роняя сервер.

Ограничения:
- Не хардкодь API-ключи или модели; всё только через `config.rag`.
- Логируй ключевые ошибки без утечки `LLM_API_KEY` в логи.
```

**Проверка после Промпта 3:**
Проверьте через `node -e` (или маленький временный тест), что `embedQuery('тест')` обращается к `http://localhost:11434` (вне Docker) и возвращает массив из 1024 чисел, а `llmClient` корректно читает конфиг.

---

## Промпт 4. Очередь BullMQ, прогресс по WebRTC и HTTP API RAG в `node-backend`

Скопируй и отправь ассистенту:

```text
Задача: связать парсер, чанкер, эмбеддинги, Qdrant и LLM в полноценный RAG-модуль в `node-backend` с фоновой очередью BullMQ, передачей прогресса через WebRTC DataChannel и HTTP-эндпоинтами.

Сначала обязательно прочитай файлы:
- node-backend/src/index.js
- node-backend/src/events.js
- node-backend/src/security/jwtVerifier.js
- node-backend/src/http/httpUtils.js
- node-backend/src/webrtc/protocol.js
- node-backend/src/webrtc/peerManager.js

Что нужно реализовать:

1. Расширь WebRTC-протокол в `node-backend/src/webrtc/protocol.js` и `node-backend/src/webrtc/peerManager.js`:
   - В `protocol.js`:
     - Добавь `RAG_PROGRESS: 'RAG_PROGRESS'` в `CHANNEL_TYPES`.
     - Добавь функцию `createRagProgressPayload(progressEvent)`, возвращающую объект:
       - `type: CHANNEL_TYPES.RAG_PROGRESS`
       - `userId`: ID инициатора задачи
       - `jobId`: string
       - `status`: `'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED'`
       - `stage`: `'QUEUED' | 'PARSING' | 'CLEANING' | 'CHUNKING' | 'EMBEDDING' | 'UPSERTING' | 'COMPLETED' | 'FAILED'`
       - `processedChunks`: number
       - `totalChunks`: number
       - `message`: string (человекочитаемое описание этапа)
       - `stats`: object | null (статистика: `totalRawMessages`, `cleanedCount`, `chunkCount`, `periodStart`, `periodEnd`)
       - `error`: string | null
   - В `peerManager.js`:
     - В `bindAppEvents(appEvents)` добавь подписку `appEvents.on('rag:progress', (progressEvent) => ...)`, которая по аналогии с `csv:progress` отправляет сериализованный `createRagProgressPayload(progressEvent)` в открытый `dataChannel` всех сессий, у которых `session.role === ADMIN_ROLE` (и если задан `progressEvent.userId`, то в первую очередь этому пользователю, или всем активным ADMIN-сессиям).

2. Создай сервис и очередь RAG в `node-backend/src/rag/`:
   - `node-backend/src/rag/ragJobStore.js` (или хранение метаданных последнего индекса/задач в памяти + Redis, чтобы `GET /api/rt/rag/jobs/:jobId` и `GET /api/rt/rag/stats` всегда отдавали актуальный прогресс, этап, обработанные чанки, статистику и ошибку, даже если пользователь обновил страницу).
   - `node-backend/src/rag/ragQueue.js`:
     - Подключение к `config.rag.redisUrl` через `ioredis` (`maxRetriesPerRequest: null` — обязательное требование BullMQ!).
     - Экспорт очереди `ragIndexQueue = new Queue('rag-indexing', { connection })`.
     - Функция `enqueueIndexingJob({ jobId, filePath, originalFileName, recreateCollection, userId })`: ставит задачу в BullMQ с `jobId` и возвращает `{ jobId, status: 'QUEUED' }`.
   - `node-backend/src/rag/ragWorker.js`:
     - Инициализирует `new Worker('rag-indexing', async (job) => { ... }, { connection, concurrency: 1 })`.
     - Последовательно проходит этапы, обновляя состояние в `ragJobStore` + `job.updateProgress(...)` и вызывая `appEvents.emit('rag:progress', ...)`:
       1) `PARSING`: читает JSON из `filePath` и парсит.
       2) `CLEANING`: очищает сообщения, сохраняет статистику.
       3) `CHUNKING`: разбивает на чанки.
       4) `EMBEDDING`: батчами (например, по 16 чанков) строит эмбеддинги через `ollamaClient.embedTexts`, после каждого батча отправляет `RAG_PROGRESS` с обновлённым `processedChunks` и `totalChunks`!
       5) `UPSERTING`: вызывает `qdrantClient.ensureCollection(vectorSize, { recreate: recreateCollection })` и батчами записывает точки в Qdrant. В `payload` каждой точки сохраняет:
          - `chunkIndex`, `chunkText`, `messageIds`, `authors`, `dateFrom`, `dateTo`, `sourceMessages` (массив `{ messageId, author, date, text }`).
       6) `COMPLETED`: фиксирует итоговую статистику (`periodStart`, `periodEnd`, `totalRawMessages`, `cleanedCount`, `chunkCount`), отправляет финальный `RAG_PROGRESS`.
     - В `try / catch / finally`:
       - При любой ошибке переводит задачу в `FAILED`, отправляет `RAG_PROGRESS` с `stage: 'FAILED'` и понятным текстом `error`.
       - В `finally` удаляет временный загруженный файл `filePath` (чтобы не копить мусор на диске).
     - Также экспортирует `closeRagQueueAndWorker()` для graceful shutdown.

3. Создай `node-backend/src/rag/ragService.js`:
   - Функция `answerQuestion(question)`:
     - Валидирует непустой `question` (макс. например 1000 символов).
     - Получает эмбеддинг вопроса через `ollamaClient.embedQuery(question)`.
     - Ищет в Qdrant (`limit: 6`, `scoreThreshold: 0.32` — значение вынеси в константу).
     - Если Qdrant вернул 0 фрагментов:
       - НЕ вызывает лишний раз LLM, сразу возвращает `{ status: 'NOT_FOUND', answer: 'По вашему запросу в переписке «ВЯЗЬМА БАРАХОЛКА» подходящих объявлений не найдено.', missingInfo: null, sources: [] }`.
     - Если фрагменты найдены:
       - Передаёт их и `question` в `llmClient.generateRagAnswer`.
       - Сопоставляет `usedMessageIds` (а если LLM при `ANSWERED`/`PARTIAL` не указала конкретные ID, но ответ дала, берёт `sourceMessages` из топ-чанка/использованных чанков; при `NOT_FOUND` возвращает пустой или диагностический список в зависимости от ответа, но лучше при `NOT_FOUND` не показывать нерелевантные источники как подтверждение).
       - Дедуплицирует `sources` по `messageId` и возвращает для каждого источника строго:
         `{ messageId, author, date, quote, score }`.
       - Возвращает `{ status, answer, missingInfo, sources }`.

4. Создай `node-backend/src/rag/ragHandler.js` и подключи маршруты в `node-backend/src/index.js`:
   - `POST /api/rt/rag/index`:
     - Доступ: `authenticateRequest(req)`, только `user.role === 'ADMIN'` (иначе 401/403).
     - Парсит `multipart/form-data` через `busboy` с ограничением файла до 50 МБ (`50 * 1024 * 1024`), извлекает файл `file` (`.json`) и опциональное поле `recreate` (`true`/`false`, по умолчанию `true`).
     - Проверяет, что файл не пустой и валидный JSON с массивом `messages` (быстрая pre-валидация или проверка на корректный JSON до/после записи), сохраняет во временный файл `${config.rag.uploadDir}/${jobId}.json`.
     - Вызывает `enqueueIndexingJob(...)` и сразу отвечает HTTP `202` (`{ jobId, status: 'QUEUED' }`).
   - `GET /api/rt/rag/jobs/:jobId`:
     - Доступ: `ADMIN`. Возвращает текущее состояние задачи из `ragJobStore` / BullMQ (или 404).
   - `GET /api/rt/rag/stats`:
     - Доступ: любой авторизованный пользователь (`USER` или `ADMIN`).
     - Возвращает статистику коллекции Qdrant (`pointsCount`, `exists`) + метаданные последней индексации (`lastIndexedAt`, `periodStart`, `periodEnd`, `totalRawMessages`, `cleanedCount`, `chunkCount`, `activeJob`).
   - `POST /api/rt/rag/query`:
     - Доступ: любой авторизованный пользователь (`USER` или `ADMIN`).
     - Читает JSON `{ question }` через `readJsonBody(req)`, вызывает `ragService.answerQuestion(question)`, возвращает 200.
   - В `node-backend/src/index.js`:
     - В `bootstrap()` запускай `startRagWorker()`.
     - В `shutdown()` вызывай `await closeRagQueueAndWorker()`.

Ограничения:
- Не ломай `/api/rt/csv/*`, `/api/rtc/session`, `/internal/events`.
- Используй единый формат JSON-ошибок (`{ error: '...' }`).
```

**Проверка после Промпта 4:**
1. Пересоберите и запустите стек: `docker compose up --build -d`.
2. Проверьте логи `docker compose logs -f node-backend` — должно быть без ошибок подключения к Redis и Qdrant.
3. Проверьте healthcheck: `curl -k https://localhost/api/rt/health`.

---

## Промпт 5. Фронтенд: страница `/rag`, сервис, WebRTC-прогресс, RBAC и навигация

Скопируй и отправь ассистенту:

```text
Задача: добавить страницу RAG (`/rag`) во фронтенд (Angular 22 + AnalogJS), подключить обработку событий `RAG_PROGRESS` из WebRTC и настроить навигацию и SSR-авторизацию.

Сначала обязательно прочитай существующие файлы фронтенда, чтобы точно соблюсти стиль, сигналы (signals), SSR и дизайн-систему:
- frontend/src/styles.css
- frontend/src/app/entity/RealtimeEvents.ts
- frontend/src/app/services/api.constants.ts
- frontend/src/app/services/webrtc.service.ts
- frontend/src/app/services/auth.interceptor.ts
- frontend/src/app/components/navbar/navbar.component.html
- frontend/src/app/components/csv-modal/csv-modal.component.html
- frontend/src/app/components/csv-modal/csv-modal.component.ts
- frontend/src/server/middleware/auth.ts

Что нужно сделать:

1. Обнови `frontend/src/app/entity/RealtimeEvents.ts` и создай `frontend/src/app/entity/Rag.ts`:
   - В `RealtimeEvents.ts` добавь интерфейс `RagProgressEvent` (с `type: 'RAG_PROGRESS'`, `userId`, `jobId`, `status`, `stage`, `processedChunks`, `totalChunks`, `message`, `stats`, `error`).
   - В `Rag.ts` опиши типы:
     - `RagAnswerStatus = 'ANSWERED' | 'PARTIAL' | 'NOT_FOUND'`
     - `RagSourceMessage { messageId: number | string; author: string; date: string; quote: string; score?: number }`
     - `RagQueryResponse { status: RagAnswerStatus; answer: string; missingInfo: string | null; sources: RagSourceMessage[] }`
     - `RagIndexStartResponse { jobId: string; status: string }`
     - `RagStatsResponse { exists: boolean; pointsCount: number; lastIndex?: { ... } | null; activeJob?: RagProgressEvent | null }`

2. Обнови `frontend/src/app/services/webrtc.service.ts`:
   - Добавь `_ragProgress$: Subject<RagProgressEvent>` и публичный `ragProgress$: Observable<RagProgressEvent>`.
   - В `channel.onmessage` обрабатывай `parsed.type === 'RAG_PROGRESS'` и прокидывай через `this.ngZone.run(() => this._ragProgress$.next(parsed))`.
   - Заверши `_ragProgress$` в `ngOnDestroy()`.

3. Обнови `frontend/src/app/services/api.constants.ts` и создай `frontend/src/app/services/rag.service.ts`:
   - В `api.constants.ts` добавь `export const RAG_URL = \`${RT_URL}/rag\`;` (так как префикс `/api/rt` уже поддерживается `authInterceptor` для SSR и браузера).
   - В `RagService` (`providedIn: 'root'`) реализуй методы:
     - `getStats(): Observable<RagStatsResponse>` -> `GET ${RAG_URL}/stats`
     - `getJobStatus(jobId: string): Observable<RagProgressEvent>` -> `GET ${RAG_URL}/jobs/${jobId}`
     - `startIndexing(file: File, recreate: boolean): Observable<RagIndexStartResponse>` -> `POST ${RAG_URL}/index` (`FormData` с `file` и `recreate`)
     - `askQuestion(question: string): Observable<RagQueryResponse>` -> `POST ${RAG_URL}/query`

4. Создай страницу `frontend/src/app/pages/rag/`:
   - Файлы: `index.page.ts`, `index.page.html`, `index.page.css` (standalone-компонент, стиль согласован с `styles.css`: `.card`, `.btn`, `.btn-primary`, `.alert-box`, и т.д.).
   - Защита и SSR:
     - Используй `isPlatformBrowser(this.platformId)` перед подпиской на WebRTC и при работе с `File`.
     - Получай `isAdmin` и `isAuthenticated` из `UserContextService`.
   - Блок 1 — Статус базы знаний и индексация (для `USER` — компактная инфо-плашка о наличии индекса и количестве фрагментов; панель запуска индексации видна **только при `isAdmin()`**):
     - Выбор `.json` файла (экспорт Telegram `result.json`), опциональный чекбокс «Пересоздать индекс с нуля» (по умолчанию включён).
     - Кнопка «Запустить индексацию».
     - После получения `jobId`:
       - Отображай `ID задачи (jobId)`, текущий этап (`PARSING`, `CLEANING`, `CHUNKING`, `EMBEDDING`, `UPSERTING`, `COMPLETED`, `FAILED` с понятной русской расшифровкой), прогресс-бар и счётчик `processedChunks / totalChunks`.
       - Подписывайся на `webRtcService.ragProgress$` (фильтруя по текущему `jobId`, если он известен) + добавь страховочный редкий опрос `getJobStatus(jobId)` только если WebRTC отключён (`webRtcService.status() !== 'connected'`).
       - При `COMPLETED` покажи результат выполнения (статистику: период выгрузки, количество сообщений после очистки, количество фрагментов) и обнови `getStats()`.
       - При `FAILED` покажи блок ошибки (`.alert-box.alert-danger`) с текстом причины сбоя.
   - Блок 2 — Поиск и вопрос по объявлениям (доступен всем авторизованным пользователям):
     - Поле ввода вопроса (`<textarea>` или `<input>`) + несколько кликабельных примеров-подсказок (например: «Кто продаёт велосипед?», «Какие есть объявления о сдаче квартиры?», «Продаётся ли детская коляска в отличном состоянии и какая цена?»).
     - Кнопка «Найти ответ» со спиннером на время запроса, блокировка кнопки при пустом поле или отсутствии индекса (с подсказкой, если `pointsCount === 0`).
     - Вывод ответа LLM:
       - Бейдж статуса (`Полный ответ`, `Частичное подтверждение`, `Нет подтверждения в переписке`).
       - Основной текст ответа.
       - Если `status === 'PARTIAL'` и есть `missingInfo` — отдельный блок (предупреждение) с тем, каких именно данных не хватает в найденных сообщениях.
       - Если `status === 'NOT_FOUND'` — понятное сообщение пользователю, что подтверждающих объявлений не найдено.
     - Под ответом блок «Сообщения-источники»:
       - Карточки для каждого элемента из `sources`:
         - Цитата (`quote`)
         - Автор (`author`)
         - Дата (`date`, красиво отформатированная)
         - Исходный ID сообщения (`messageId`)

5. Обнови маршрутизацию и навигацию:
   - В `frontend/src/server/middleware/auth.ts`: добавь `path === '/rag' || path.startsWith('/rag/')` в `isProtectedPage` (чтобы неавторизованных перенаправляло на `/login`, но обычные `USER` могли заходить на `/rag`).
   - В `frontend/src/app/components/navbar/navbar.component.html`: добавь ссылку `<a routerLink="/rag" routerLinkActive="nav-link-active" class="btn">Поиск по чату</a>` внутри блока `@if (isAuthenticated())` (доступно и `USER`, и `ADMIN`).

Ограничения:
- Соблюдай строгий TypeScript из `tsconfig.json` (`noPropertyAccessFromIndexSignature: true`, `noImplicitOverride: true` и т.д.).
- Проверь, что `npm run build` в папке `frontend/` проходит без ошибок TypeScript/SSR.
```

**Проверка после Промпта 5:**
1. Запустите локально проверку сборки фронта: `cd frontend && npm run build`.
2. Пересоберите и запустите весь проект: `docker compose up --build -d`.
3. Войдите под `ADMIN`, откройте `https://localhost/rag` и проверьте:
   - горит индикатор `RT` (WebRTC подключён);
   - загружается `result.json`, видны `jobId`, смена этапов, прогресс фрагментов и итоговая статистика;
   - под `USER` на странице `/rag` нет панели индексации, но работает форма вопросов.

---

## Промпт 6. Проверка качества RAG на реальных данных и сбор материалов для отчёта

Скопируй и отправь ассистенту (или выполни тест-скрипт после запуска системы):

```text
Задача: добавить воспроизводимый набор тестовых запросов и вспомогательный скрипт/инструкцию проверки качества RAG (для ЛР №7 и раздела отчёта), не ломая боевой код.

Что нужно сделать:

1. Создай скрипт проверки качества RAG `node-backend/scripts/eval-rag.mjs` (или `scripts/eval-rag.mjs`):
   - Принимает URL (по умолчанию `https://localhost/api/rt/rag/query`), логин/пароль или cookie/JWT (можно авторизоваться через `/api/auth/login` с игнорированием self-signed сертификата в dev-режиме).
   - Прогоняет набор контрольных вопросов к чату «ВЯЗЬМА БАРАХОЛКА» (адаптируй или сделай конфигурируемыми под реальные товары из выгрузки):
     1) **Прямой вопрос по объявлению** (точное совпадение товара).
     2) **Перефразированный вопрос** (другими словами/синонимами, например вместо «велосипед» — «двухколёсный транспорт для ребёнка/взрослого» или по смыслу реального объявления из твоей выгрузки).
     3) **Вопрос с недостающей характеристикой** (товар в чате есть, но спрашивается параметр, которого автор не указал — например, цвет, год выпуска, район или точный вес -> система должна вернуть `PARTIAL` и указать, чего не хватает).
     4) **Вопрос про отсутствующий товар/услугу** (например, «Кто продаёт космический корабль или серверную стойку HP в Вязьме?» -> система должна вернуть `NOT_FOUND` и не галлюцинировать).
   - Для каждого запроса выводит в консоль:
     - статус (`ANSWERED` / `PARTIAL` / `NOT_FOUND`)
     - ответ LLM
     - `missingInfo`
     - список источников (`messageId`, `author`, `date`, превью `quote`)
     - время ответа.

2. Обнови `README.md` (или добавь раздел в `docs/lab7-runbook.md` с краткой инструкцией запуска проекта для сдачи):
   - Как сгенерировать ключи/сертификаты.
   - Какие переменные заполнить в `.env`.
   - Как запустить Ollama (`bge-m3`) и весь стек через `docker compose up --build -d`.
   - Где открыть приложение (`https://localhost/rag`) и панель Qdrant (`http://127.0.0.1:6333/dashboard`).

Ограничения:
- Не придумывай в документации фейковые цифры выгрузки или фейковые ответы — оставь понятные места или команду, чтобы подставить реальные замеры после прогона.
```

**Финальная проверка всей ЛР №7:**
1. Прогоните `eval-rag.mjs` на живом проиндексированном чате «ВЯЗЬМА БАРАХОЛКА».
2. Сверьте хотя бы 3 ответа с реальными сообщениями в `result.json` по `messageId` (цитата, автор, дата должны совпадать 1-в-1).
3. Проверьте сценарий ошибки (например, загрузите битый JSON или временно остановите Ollama и запустите индексацию — на UI должна показаться ошибка, а не бесконечная загрузка).
4. Откройте `http://127.0.0.1:6333/dashboard` и сохраните скриншот коллекции `vyazma_baraholka` для отчёта.
