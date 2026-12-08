const axios = require('axios')
const config = require('../config/index.js')
const { sha256Encrypt, JwtDecode, jitter } = require('./tools')
const { logger } = require('./logger')
const { applyProxyToAxiosConfig, getChatBaseUrl } = require('./proxy-helper')
const { buildAuthRequestHeaders } = require('./header-profile')

/**
 * 合并 Set-Cookie 数组与已有 Cookie 字符串
 */
function mergeCookies(existingCookieStr, setCookieHeaders, extraPairs = {}) {
    const jar = new Map()
    if (existingCookieStr && typeof existingCookieStr === 'string') {
        existingCookieStr.split(';').forEach(pair => {
            const idx = pair.indexOf('=')
            if (idx > 0) {
                const k = pair.slice(0, idx).trim()
                const v = pair.slice(idx + 1).trim()
                if (k) jar.set(k, v)
            }
        })
    }
    if (Array.isArray(setCookieHeaders)) {
        setCookieHeaders.forEach(raw => {
            const firstPart = String(raw || '').split(';')[0]
            const idx = firstPart.indexOf('=')
            if (idx > 0) {
                const k = firstPart.slice(0, idx).trim()
                const v = firstPart.slice(idx + 1).trim()
                if (k && v && v !== 'deleted' && v !== '""') {
                    jar.set(k, v)
                }
            }
        })
    }
    Object.entries(extraPairs).forEach(([k, v]) => {
        if (k && v) jar.set(k, v)
    })
    return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ')
}

function chatOriginClean(url) {
    return String(url || 'https://chat.qwen.ai').replace(/\/+$/, '')
}

class TokenManager {
    constructor() {
        this.defaultHeaders = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'
        }
    }

    get authBaseUrl() {
        return (config.qwenAuthProxyUrl || 'https://auth.qwen.ai').replace(/\/+$/, '')
    }

    get loginEndpoint() {
        return `${this.authBaseUrl}/api/v2/auths/signin`
    }

    get refreshEndpoint() {
        return `${this.authBaseUrl}/api/v2/auths/refresh`
    }

    /**
     * 登录获取 v2 access_token（15分钟有效）和 refresh_token（30天有效）
     */
    async login(email, password, account) {
        try {
            const chatBaseUrl = getChatBaseUrl()
            const headers = buildAuthRequestHeaders(account, {
                chatBaseUrl,
                authBaseUrl: this.authBaseUrl,
                referer: `${chatOriginClean(chatBaseUrl)}/auth`,
                includeBaxia: true,
                cookie: account?.authCookies || ''
            })

            if (!headers['bx-ua'] || !headers['bx-umidtoken']) {
                logger.warn(
                    `${email} 登录请求缺少 bx-ua 或 bx-umidtoken，auth.qwen.ai 将拒绝请求（请在 .env 配置 QWEN_BX_UA / QWEN_BX_UMIDTOKEN 或为账户单独配置）`,
                    'AUTH'
                )
            }

            const requestConfig = {
                headers,
                timeout: 15000
            }

            applyProxyToAxiosConfig(requestConfig, account)

            const response = await axios.post(this.loginEndpoint, {
                email: email,
                password: sha256Encrypt(password)
            }, requestConfig)

            const body = response.data || {}
            if (body.success === false) {
                const errCode = body.data?.code || 'unknown'
                const errDetail = body.data?.details || JSON.stringify(body)
                logger.error(`${email} v2 登录被上游拒绝 [${errCode}]: ${errDetail}`, 'AUTH')
                return null
            }

            const payload = (body.data && typeof body.data === 'object') ? body.data : body
            const accessToken = payload.access_token
            const refreshToken = payload.refresh_token || null

            if (accessToken) {
                const updatedCookies = mergeCookies(
                    account?.authCookies || '',
                    response.headers?.['set-cookie'],
                    refreshToken ? { refresh_token: refreshToken } : {}
                )

                if (account && typeof account === 'object') {
                    if (refreshToken) account.refresh_token = refreshToken
                    if (updatedCookies) account.authCookies = updatedCookies
                }

                logger.success(`${email} v2 登录成功 (access_token + refresh_token 已获取)`, 'AUTH')
                return accessToken
            } else {
                logger.error(`${email} 登录响应缺少 access_token: ${JSON.stringify(body).slice(0, 200)}`, 'AUTH')
                return null
            }
        } catch (error) {
            if (error.response) {
                const detail = error.response.data ? JSON.stringify(error.response.data).slice(0, 200) : ''
                logger.error(`${email} 登录失败 (${error.response.status}) ${detail}`, 'AUTH')
            } else if (error.request) {
                logger.error(`${email} 登录失败: 网络请求超时或无响应`, 'AUTH')
            } else {
                logger.error(`${email} 登录失败`, 'AUTH', '', error)
            }
            return null
        }
    }

    /**
     * 使用 GET https://auth.qwen.ai/api/v2/auths/refresh + Cookie(refresh_token) 无感刷新 access_token
     */
    async refreshViaEndpoint(account) {
        if (!account || (!account.refresh_token && !String(account.authCookies || '').includes('refresh_token='))) {
            return null
        }

        try {
            const cookieStr = mergeCookies(
                account.authCookies || '',
                null,
                account.refresh_token ? { refresh_token: account.refresh_token } : {}
            )

            const headers = buildAuthRequestHeaders(account, {
                chatBaseUrl: getChatBaseUrl(),
                authBaseUrl: this.authBaseUrl,
                includeBaxia: false,
                contentType: null,
                cookie: cookieStr
            })

            const requestConfig = {
                headers,
                timeout: 15000
            }
            applyProxyToAxiosConfig(requestConfig, account)

            const response = await axios.get(this.refreshEndpoint, requestConfig)
            const body = response.data || {}

            if (body.success === false) {
                const errCode = body.data?.code || 'unknown'
                const errDetail = body.data?.details || JSON.stringify(body)
                logger.warn(`${account.email} v2 refresh 失败 [${errCode}]: ${errDetail}`, 'TOKEN')
                return null
            }

            const payload = (body.data && typeof body.data === 'object') ? body.data : body
            const newAccessToken = payload.access_token
            const newRefreshToken = payload.refresh_token || account.refresh_token

            if (newAccessToken) {
                account.refresh_token = newRefreshToken
                account.authCookies = mergeCookies(
                    cookieStr,
                    response.headers?.['set-cookie'],
                    newRefreshToken ? { refresh_token: newRefreshToken } : {}
                )
                logger.success(`${account.email} 通过 GET /api/v2/auths/refresh 续期成功`, 'TOKEN')
                return newAccessToken
            }
            return null
        } catch (error) {
            const status = error.response?.status
            logger.warn(`${account.email} /api/v2/auths/refresh 请求异常 (${status || error.message})，将回退账密登录`, 'TOKEN')
            return null
        }
    }

    /**
     * 验证 JWT 令牌：必须未过期且 type === 'access_token'（拦截旧版 v1 token）
     */
    validateToken(token) {
        try {
            if (!token) return null

            const decoded = JwtDecode(token)
            if (!decoded || !decoded.exp) {
                return null
            }

            if (decoded.type !== 'access_token') {
                return null
            }

            const now = Math.floor(Date.now() / 1000)
            if (decoded.exp <= now) {
                return null
            }

            return decoded
        } catch (error) {
            logger.error('令牌验证失败', 'TOKEN', '', error)
            return null
        }
    }

    /**
     * 检查令牌是否即将过期（v2 access_token 总有效期 900s，默认剩余不足 180s 时触发刷新）
     */
    isTokenExpiringSoon(token, thresholdSeconds = config.tokenRefreshThresholdSeconds || 180) {
        const decoded = this.validateToken(token)
        if (!decoded) return true

        const now = Math.floor(Date.now() / 1000)
        return (decoded.exp - now) < thresholdSeconds
    }

    getTokenRemainingSeconds(token) {
        const decoded = this.validateToken(token)
        if (!decoded) return -1

        const now = Math.floor(Date.now() / 1000)
        return Math.max(0, decoded.exp - now)
    }

    getTokenRemainingHours(token) {
        const secs = this.getTokenRemainingSeconds(token)
        if (secs < 0) return -1
        return Math.round((secs / 3600) * 100) / 100
    }

    /**
     * 刷新单个账户令牌：优先走 GET /api/v2/auths/refresh，失效才走账密 signin
     */
    async refreshToken(account) {
        try {
            let newToken = await this.refreshViaEndpoint(account)

            if (!newToken && account.email && account.password) {
                newToken = await this.login(account.email, account.password, account)
            }

            if (!newToken) {
                return null
            }

            const decoded = this.validateToken(newToken)
            if (!decoded) {
                logger.error(`刷新后的令牌无效（非 v2 access_token）: ${account.email}`, 'TOKEN')
                return null
            }

            const updatedAccount = {
                ...account,
                token: newToken,
                expires: decoded.exp,
                refresh_token: account.refresh_token || null,
                authCookies: account.authCookies || null
            }

            const remainingSecs = this.getTokenRemainingSeconds(newToken)
            logger.success(`令牌刷新成功: ${account.email} (剩余有效期: ${remainingSecs}秒)`, 'TOKEN')

            return updatedAccount
        } catch (error) {
            logger.error(`刷新令牌失败 (${account.email})`, 'TOKEN', '', error)
            return null
        }
    }

    async batchRefreshTokens(accounts, thresholdSeconds = config.tokenRefreshThresholdSeconds || 180, onEachRefresh = null) {
        const needsRefresh = accounts.filter(account =>
            this.isTokenExpiringSoon(account.token, thresholdSeconds)
        )

        if (needsRefresh.length === 0) {
            logger.info('没有需要刷新的令牌', 'TOKEN')
            return { refreshed: [], failed: [] }
        }

        logger.info(`发现 ${needsRefresh.length} 个令牌需要刷新`, 'TOKEN')

        const refreshed = []
        const failed = []

        for (let i = 0; i < needsRefresh.length; i++) {
            const account = needsRefresh[i]
            const updatedAccount = await this.refreshToken(account)

            if (updatedAccount) {
                refreshed.push(updatedAccount)

                if (onEachRefresh && typeof onEachRefresh === 'function') {
                    try {
                        await onEachRefresh(updatedAccount, i + 1, needsRefresh.length)
                    } catch (error) {
                        logger.error(`刷新回调函数执行失败 (${account.email})`, 'TOKEN', '', error)
                    }
                }
            } else {
                failed.push(account)
            }

            await this._delay(jitter(800))
        }

        logger.success(`令牌刷新完成: 成功 ${refreshed.length} 个，失败 ${failed.length} 个`, 'TOKEN')
        return { refreshed, failed }
    }

    getTokenHealthStats(accounts) {
        const stats = {
            total: accounts.length,
            valid: 0,
            expired: 0,
            expiringSoon: 0,
            invalid: 0
        }

        accounts.forEach(account => {
            if (!account.token) {
                stats.invalid++
                return
            }

            const decoded = this.validateToken(account.token)
            if (!decoded) {
                stats.invalid++
                return
            }

            const now = Math.floor(Date.now() / 1000)
            if (decoded.exp <= now) {
                stats.expired++
            } else if (this.isTokenExpiringSoon(account.token)) {
                stats.expiringSoon++
            } else {
                stats.valid++
            }
        })

        return stats
    }

    async _delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms))
    }
}

module.exports = TokenManager