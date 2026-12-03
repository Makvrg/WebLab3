import fs from 'node:fs';
import process from 'node:process';

const DEFAULT_WEBRTC_ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
];

function loadJwtPublicKey() {
    const keyPath = process.env.JWT_PUBLIC_KEY_PATH;
    if (keyPath && keyPath.trim().length > 0) {
        return fs.readFileSync(keyPath.trim(), 'utf8');
    }
    if (process.env.JWT_PUBLIC_KEY && process.env.JWT_PUBLIC_KEY.trim().length > 0) {
        return process.env.JWT_PUBLIC_KEY.replace(/\\n/g, '\n');
    }
    return null;
}

function parseWebRtcIceServers() {
    const raw = process.env.WEBRTC_ICE_SERVERS;
    if (!raw || raw.trim().length === 0) {
        return DEFAULT_WEBRTC_ICE_SERVERS;
    }

    try {
        const parsed = JSON.parse(raw);
        if (
            Array.isArray(parsed) &&
            parsed.length > 0 &&
            parsed.every((item) => item && typeof item === 'object' && 'urls' in item)
        ) {
            return parsed;
        }
        console.warn('[Config] WEBRTC_ICE_SERVERS должен быть непустым JSON-массивом объектов с полем urls, используется дефолтный STUN');
    } catch (err) {
        console.warn('[Config] Не удалось распарсить WEBRTC_ICE_SERVERS, используется дефолтный STUN:', err?.message || err);
    }

    return DEFAULT_WEBRTC_ICE_SERVERS;
}

function readEnvString(name, fallback = '') {
    const raw = process.env[name];
    if (typeof raw === 'string' && raw.trim().length > 0) {
        return raw.trim();
    }
    return fallback;
}

function normalizeUrl(value, fallback = '') {
    const raw = typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
    return raw.replace(/\/+$/, '');
}

function readEnvThreshold(name, fallback) {
    const raw = process.env[name];
    if (typeof raw !== 'string' || raw.trim().length === 0) {
        return fallback;
    }
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0 && parsed < 1) {
        return parsed;
    }
    console.warn(`[Config] ${name} должен быть числом в интервале (0, 1), используется ${fallback}`);
    return fallback;
}

function readEnvPositiveInt(name, fallback = null) {
    const raw = process.env[name];
    if (typeof raw !== 'string' || raw.trim().length === 0) {
        return fallback;
    }
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const config = {
    port: Number(process.env.PORT),
    javaBackendUrl: process.env.JAVA_BACKEND_URL,
    jwtPublicKey: loadJwtPublicKey(),
    internalApiSecret: process.env.INTERNAL_API_SECRET,
    corsOrigin: process.env.CORS_ORIGIN,
    webrtcPublicIp: process.env.WEBRTC_PUBLIC_IP,
    webrtcPortMin: Number(process.env.WEBRTC_PORT_MIN),
    webrtcPortMax: Number(process.env.WEBRTC_PORT_MAX),
    webrtcIceServers: parseWebRtcIceServers(),
    rag: {
        redisUrl: normalizeUrl(process.env.REDIS_URL, 'redis://redis:6379'),
        qdrantUrl: normalizeUrl(process.env.QDRANT_URL, 'http://qdrant:6333'),
        qdrantCollection: readEnvString('QDRANT_COLLECTION', 'vyazma_baraholka'),
        ollamaBaseUrl: normalizeUrl(process.env.OLLAMA_BASE_URL, 'http://host.docker.internal:11434'),
        ollamaEmbedModel: readEnvString('OLLAMA_EMBED_MODEL', 'bge-m3'),
        ollamaEmbedMaxTokens: readEnvPositiveInt('OLLAMA_EMBED_MAX_TOKENS', null),
        maxQuestionLength: readEnvPositiveInt('RAG_MAX_QUESTION_LENGTH', 1000),
        llmApiBaseUrl: normalizeUrl(process.env.LLM_API_BASE_URL),
        llmApiKey: readEnvString('LLM_API_KEY'),
        llmModel: readEnvString('LLM_MODEL'),
        uploadDir: readEnvString('RAG_UPLOAD_DIR', '/app/data/uploads'),
        searchScoreThreshold: readEnvThreshold('RAG_SCORE_THRESHOLD', 0.24),
    },
};
