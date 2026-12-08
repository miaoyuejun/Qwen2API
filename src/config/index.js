const dotenv = require('dotenv')
dotenv.config()

/**
 * 解析API_KEY环境变量，支持逗号分隔的多个key
 * @returns {Object} 包含apiKeys数组和adminKey的对象
 */
const parseApiKeys = (apiKeyEnv = process.env.API_KEY) => {
    if (!apiKeyEnv) {
        return { apiKeys: [], adminKey: null }
    }

    const slots = apiKeyEnv.split(',').map(key => key.trim())
    const emptyAt = slots.map((key, index) => (key.length === 0 ? index + 1 : 0)).filter(Boolean)
    if (emptyAt.length > 0) {
        throw new Error(
            `API_KEY 有 ${emptyAt.length} 个空槽位（第 ${emptyAt.join('、')} 位，共 ${slots.length} 位）——` +
            '多半是环境变量没有展开。请检查部署时是否注入了全部密钥（例如 compose 的 ${...} 是否有值）。'
        )
    }
    return {
        apiKeys: slots,
        adminKey: slots.length > 0 ? slots[0] : null
    }
}

const { apiKeys, adminKey } = parseApiKeys()

const config = {
    dataSaveMode: process.env.DATA_SAVE_MODE || "none",
    apiKeys: apiKeys,
    adminKey: adminKey,
    batchLoginConcurrency: Math.max(1, parseInt(process.env.BATCH_LOGIN_CONCURRENCY) || 5),
    simpleModelMap: process.env.SIMPLE_MODEL_MAP === 'true' ? true : false,
    modelMap: process.env.MODEL_MAP || '',
    modelsCacheTtl: process.env.MODELS_CACHE_TTL !== undefined ? Math.max(0, parseInt(process.env.MODELS_CACHE_TTL, 10) || 0) : 3600,
    listenAddress: process.env.LISTEN_ADDRESS || null,
    listenPort: process.env.SERVICE_PORT || 3000,
    searchInfoMode: process.env.SEARCH_INFO_MODE === 'table' ? "table" : "text",
    outThink: process.env.OUTPUT_THINK === 'true' ? true : false,
    legacyReasoningInContent: process.env.LEGACY_REASONING_IN_CONTENT === 'true' ? true : false,
    redisURL: process.env.REDIS_URL || null,
    // v2 access_token 有效期仅 15 分钟（900s），改为每 60 秒巡检一次，剩余不足 3 分钟时自动走 refresh_token 续期
    autoRefresh: true,
    autoRefreshInterval: Math.max(30, parseInt(process.env.AUTO_REFRESH_INTERVAL, 10) || 60),
    tokenRefreshThresholdSeconds: Math.max(60, parseInt(process.env.TOKEN_REFRESH_THRESHOLD_SECONDS, 10) || 180),
    cacheMode: process.env.CACHE_MODE || "default",
    logLevel: process.env.LOG_LEVEL || "INFO",
    enableFileLog: process.env.ENABLE_FILE_LOG === 'true',
    logDir: process.env.LOG_DIR || "./logs",
    maxLogFileSize: parseInt(process.env.MAX_LOG_FILE_SIZE) || 10,
    maxLogFiles: parseInt(process.env.MAX_LOG_FILES) || 5,
    // 自定义反代URL配置
    qwenChatProxyUrl: process.env.QWEN_CHAT_PROXY_URL || "https://chat.qwen.ai",
    qwenAuthProxyUrl: process.env.QWEN_AUTH_PROXY_URL || "https://auth.qwen.ai",
    qwenCliProxyUrl: process.env.QWEN_CLI_PROXY_URL || "https://portal.qwen.ai",
    // Baxia 风控头配置（对齐实测抓包）
    qwenBxV: process.env.QWEN_BX_V || "2.5.37",
    qwenBxUa: process.env.QWEN_BX_UA || "",
    qwenBxUmidtoken: process.env.QWEN_BX_UMIDTOKEN || "",
    // 代理配置
    proxyUrl: process.env.PROXY_URL || null,
    cliEnabled: process.env.ENABLE_CLI === 'true',
    chatRetryCount: Math.max(0, parseInt(process.env.CHAT_RETRY_COUNT, 10) || 1),
    chatRetryBackoffMs: Math.max(0, parseInt(process.env.CHAT_RETRY_BACKOFF_MS, 10) || 400),
    agentTurnMaxAttempts: Math.min(
        6,
        Math.max(2, parseInt(process.env.AGENT_TURN_MAX_ATTEMPTS, 10) || 3)
    ),
    agentTurnMaxToolCalls: (() => {
        const raw = parseInt(process.env.AGENT_TURN_MAX_TOOL_CALLS, 10)
        return Number.isFinite(raw) ? Math.min(256, Math.max(4, raw)) : 24
    })(),
    agentTurnAllowProseWithTools: process.env.AGENT_TURN_ALLOW_PROSE_WITH_TOOLS === 'true',
    agentTurnAcceptBareFinal: process.env.AGENT_TURN_ACCEPT_BARE_FINAL === 'true',
    agentContextFileThresholdBytes: Math.max(
        32 * 1024,
        parseInt(process.env.AGENT_CONTEXT_FILE_THRESHOLD_BYTES, 10) || 90 * 1024
    ),
    agentContextLivePromptBytes: Math.max(
        8 * 1024,
        parseInt(process.env.AGENT_CONTEXT_LIVE_PROMPT_BYTES, 10) || 48 * 1024
    ),
    agentContextFallbackPromptBytes: Math.max(
        8 * 1024,
        parseInt(process.env.AGENT_CONTEXT_FALLBACK_PROMPT_BYTES, 10) || 84 * 1024
    ),
    agentParseBreakerSeconds: (() => {
        const raw = parseInt(process.env.AGENT_PARSE_BREAKER_SECONDS, 10)
        return Number.isFinite(raw) && raw >= 0 ? raw : 300
    })(),
    chatChallengeBreakerSeconds: (() => {
        const raw = parseInt(process.env.CHAT_CHALLENGE_BREAKER_SECONDS, 10)
        return Number.isFinite(raw) && raw >= 0 ? raw : 60
    })(),
    agentParseMaxPerWindow: (() => {
        const raw = parseInt(process.env.AGENT_PARSE_MAX_PER_WINDOW, 10)
        return Number.isFinite(raw) && raw >= 0 ? raw : 6
    })(),
    agentParseWindowSeconds: (() => {
        const raw = parseInt(process.env.AGENT_PARSE_WINDOW_SECONDS, 10)
        return Number.isFinite(raw) && raw > 0 ? raw : 120
    })(),
    agentContextPrefixReuse: process.env.AGENT_CONTEXT_PREFIX_REUSE !== 'false',
    agentContextPrefixTtlSeconds: (() => {
        const raw = parseInt(process.env.AGENT_CONTEXT_PREFIX_TTL_SECONDS, 10)
        return Number.isFinite(raw) && raw > 0 ? raw : 1800
    })(),
    agentContextPrefixMaxEntries: (() => {
        const raw = parseInt(process.env.AGENT_CONTEXT_PREFIX_MAX_ENTRIES, 10)
        return Number.isFinite(raw) && raw > 0 ? raw : 200
    })(),
    antidetectTier1Enabled: process.env.ANTIDETECT_TIER1_ENABLED !== 'false',
    anthropicPingIntervalMs: Math.max(
        1000,
        parseInt(process.env.ANTHROPIC_PING_INTERVAL_MS, 10) || 15000
    )
}

config.parseApiKeys = parseApiKeys

module.exports = config