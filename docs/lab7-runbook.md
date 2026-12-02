# Лабораторная работа №7 — Инструкция по запуску и проверке модуля RAG

Модуль RAG обеспечивает семантический поиск и ответы по выгрузке Telegram-чата «ВЯЗЬМА БАРАХОЛКА» (`result.json`) с использованием:
- **Redis + BullMQ** — фоновая очередь индексации;
- **Ollama (`bge-m3`)** — локальное вычисление векторных эмбеддингов (размерность `1024`);
- **Qdrant** — векторное хранилище и поиск ближайших фрагментов;
- **OpenAI-совместимой LLM API** — генерация ответа со строгой проверкой фактов и ссылок на сообщения;
- **WebRTC DataChannel (`RAG_PROGRESS`)** — трансляция прогресса индексации администратору в реальном времени.

---

## 1. Подготовка ключей и TLS-сертификатов

Перед первым запуском сгенерируйте RSA-ключи для JWT и самоподписанный TLS-сертификат для Nginx (через Git Bash / WSL / Linux/macOS shell):

```bash
./scripts/generate-jwt-keys.sh
./scripts/generate-tls-cert.sh
```

После выполнения появятся файлы:
- `secrets/jwt_private.pem`, `secrets/jwt_public.pem`
- `nginx/certs/server.key`, `nginx/certs/server.crt`

---

## 2. Настройка `.env`

Скопируйте шаблон `.env.example` в `.env` (если файл `.env` уже существует — дополните недостающие переменные) и заполните секреты и параметры LLM:

```env
POSTGRES_DB=app_db
POSTGRES_USER=postgres
POSTGRES_PASSWORD=<пароль_бд>
POSTGRES_PORT=5432

BACKEND_URL=http://backend:8080
NODE_BACKEND_URL=http://node-backend:4000

INTERNAL_API_SECRET=<случайный_секрет>
CORS_ORIGIN=https://localhost

WEBRTC_PUBLIC_IP=127.0.0.1
WEBRTC_ICE_SERVERS=

HTTPS_PORT=443
HTTP_PORT=80

REDIS_URL=redis://redis:6379
QDRANT_URL=http://qdrant:6333
QDRANT_COLLECTION=vyazma_baraholka
OLLAMA_BASE_URL=http://host.docker.internal:11434
OLLAMA_EMBED_MODEL=bge-m3

LLM_API_BASE_URL=<base_url_openai_compatible_api>
LLM_API_KEY=<api_key>
LLM_MODEL=<model_name>
```

> При работе `node-backend` в Docker контейнер обращается к Ollama на хостовой машине по `http://host.docker.internal:11434`.

---

## 3. Подготовка Ollama и модели эмбеддингов

Убедитесь, что Ollama запущена на хосте, и скачайте модель `bge-m3`:

```bash
ollama pull bge-m3
```

Быстрая проверка доступности Ollama на хосте:

```bash
curl -s http://127.0.0.1:11434/api/tags
```

---

## 4. Сборка и запуск всего стека

При изменении зависимостей `node-backend` обновите lockfile (если ещё не обновлён):

```bash
cd node-backend && npm install && cd ..
```

Соберите и поднимите все сервисы:

```bash
docker compose up --build -d
```

Проверка состояния:

```bash
docker compose logs -f node-backend
curl -k https://localhost/api/rt/health
curl -s http://127.0.0.1:6333/collections
```

---

## 5. Точки входа и интерфейсы

- **Веб-приложение (раздел RAG):** `https://localhost/rag`
  - Под ролью **`ADMIN`**: виден статус индекса, загрузка `result.json` (до 50 МБ), чекбокс пересоздания коллекции, прогресс индексации по WebRTC (`RT`) и форма вопросов.
  - Под ролью **`USER`**: виден статус базы знаний и форма поиска/вопросов (панель индексации скрыта).
- **Панель Qdrant Dashboard:** `http://127.0.0.1:6333/dashboard` (коллекция `vyazma_baraholka`).

---

## 6. Воспроизводимые проверки и сбор данных для отчёта

### 6.1. Статистика парсинга, очистки и чанкинга

Из корня проекта выполните:

```bash
node node-backend/scripts/inspect-rag-data.mjs docs/result.json
```

Команда выводит период выгрузки, количество сырых/очищенных/отфильтрованных сообщений, статистику чанков и 3 примера с `sourceMessages`.

### 6.2. Автопрогон контрольных вопросов к живому RAG

После индексации `result.json` через интерфейс `https://localhost/rag` выполните:

```bash
node node-backend/scripts/eval-rag.mjs --login <логин> --password <пароль>
```

Скрипт прогоняет 4 типа запросов (прямой вопрос, перефраз, запрос с недостающей характеристикой `PARTIAL` и запрос об отсутствующем товаре `NOT_FOUND`), печатает статус, ответ LLM, `missingInfo`, источники с `messageId` и время ответа. При необходимости можно передать свой набор вопросов через `--questions path/to/questions.json`.

### 6.3. Чек-лист приёмки ЛР №7

1. Сравнить минимум 3 ответа из `eval-rag.mjs` (или UI `/rag`) с исходными сообщениями в `docs/result.json` по `messageId` — цитата, автор и дата должны совпадать.
2. Проверить обработку ошибок на UI (загрузка невалидного JSON или индексация при остановленной Ollama): интерфейс должен отображать сообщение об ошибке, без бесконечного спиннера.
3. Открыть `http://127.0.0.1:6333/dashboard` и сохранить скриншот коллекции `vyazma_baraholka`.
