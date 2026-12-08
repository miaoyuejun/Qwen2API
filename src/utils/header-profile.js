/**
 * Central browser header profile derived from per-account fingerprint.
 * Aligned with live capture (2026-12): auth.qwen.ai v2 & chat.qwen.ai v2.
 */

const config = require('../config/index.js')
const { generateUUID } = require('./tools')

const QWEN_BX_V = config.qwenBxV || '2.5.37'
const CHROME_VERSIONS = ['158.0.0.0', '157.0.0.0', '156.0.0.0', '155.0.0.0']

function pickChromeVersion(fingerprint) {
    if (!fingerprint || !fingerprint.hash) return CHROME_VERSIONS[0]
    const idx = parseInt(fingerprint.hash.slice(30, 32), 16) % CHROME_VERSIONS.length
    return CHROME_VERSIONS[idx]
}

function platformToSecChUa(platform) {
    if (platform === 'MacIntel') return '"macOS"'
    if (platform === 'Win32') return '"Windows"'
    if (platform && platform.startsWith('Linux')) return '"Linux"'
    return '"Windows"'
}

function buildUserAgent(fingerprint) {
    const ver = pickChromeVersion(fingerprint)
    const platform = fingerprint && fingerprint.platform
    if (platform === 'MacIntel') {
        return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`
    }
    if (platform && platform.startsWith('Linux')) {
        return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`
    }
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`
}

function buildSecChUa(fingerprint) {
    const ver = pickChromeVersion(fingerprint)
    const major = ver.split('.')[0]
    return `"Chromium";v="${major}", "Not.A/Brand";v="24", "Google Chrome";v="${major}"`
}

/**
 * 生成前端一致的 timezone 头，例如: "Tue Dec 08 2026 11:21:29 GMT+0800"
 */
function buildBrowserTimezoneHeader() {
    const str = new Date().toString()
    const match = str.match(/^[A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{2}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT[+-]\d{4}/)
    return match ? match[0] : str.split(' (')[0]
}

const LEGACY_HEADERS = {
    'sec-ch-ua-platform': '"Windows"',
    'accept-language': 'zh-CN,zh;q=0.9',
    'sec-ch-ua': '"Chromium";v="158", "Not.A/Brand";v="24", "Google Chrome";v="158"',
    'sec-ch-ua-mobile': '?0',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'
}

const LEGACY_UA = LEGACY_HEADERS['user-agent']

function _resolveBaseFingerprintHeaders(account) {
    if (!config.antidetectTier1Enabled) {
        return {
            ...LEGACY_HEADERS,
            'timezone': buildBrowserTimezoneHeader()
        }
    }

    const fp = account && account.fingerprint
    const ua = fp ? buildUserAgent(fp) : LEGACY_UA
    const secChUa = fp ? buildSecChUa(fp) : LEGACY_HEADERS['sec-ch-ua']
    const secChPlatform = fp ? platformToSecChUa(fp.platform) : LEGACY_HEADERS['sec-ch-ua-platform']
    const language = fp ? fp.language || 'zh-CN' : 'zh-CN'

    return {
        'sec-ch-ua-platform': secChPlatform,
        'accept-language': language.includes('-') ? `${language},${language.split('-')[0]};q=0.9` : language,
        'sec-ch-ua': secChUa,
        'sec-ch-ua-mobile': '?0',
        'user-agent': ua,
        'timezone': buildBrowserTimezoneHeader()
    }
}

/**
 * Build full request headers for chat.qwen.ai v2 endpoints (chats/new, completions, etc.).
 */
function buildRequestHeaders(account, options = {}) {
    const baseFpHeaders = _resolveBaseFingerprintHeaders(account)
    const bxUa = (account && account.bx_ua) || options.bxUa || config.qwenBxUa || ''
    const bxUmidtoken = (account && account.bx_umidtoken) || options.bxUmidtoken || config.qwenBxUmidtoken || ''

    const headers = {
        ...baseFpHeaders,
        'content-type': 'application/json',
        'accept': options.accept || 'application/json, text/plain, */*',
        'accept-encoding': 'gzip, deflate, br, zstd',
        'source': 'web',
        'bx-v': QWEN_BX_V,
        'connection': 'keep-alive',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin'
    }

    if (bxUa) headers['bx-ua'] = bxUa
    if (bxUmidtoken) headers['bx-umidtoken'] = bxUmidtoken

    if (options.chatBaseUrl) {
        headers['referer'] = `${options.chatBaseUrl}${options.refererPath || '/'}`
        headers['host'] = options.chatBaseUrl.replace(/^https?:\/\//, '')
        headers['origin'] = options.chatBaseUrl
    }

    if (options.token) {
        const cookieParts = []
        if (account && account.authCookies) {
            cookieParts.push(account.authCookies)
        }
        if (options.ssxmodItna) cookieParts.push(`ssxmod_itna=${options.ssxmodItna}`)
        if (options.ssxmodItna2) cookieParts.push(`ssxmod_itna2=${options.ssxmodItna2}`)
        if (cookieParts.length > 0) {
            headers['cookie'] = cookieParts.join('; ')
        }
        headers['authorization'] = `Bearer ${options.token}`
    }

    if (options.extra) Object.assign(headers, options.extra)

    return headers
}

/**
 * Build request headers for auth.qwen.ai v2 endpoints (signin / refresh).
 * @param {Object} account
 * @param {Object} options
 * @param {boolean} [options.includeBaxia=true] - signin 需要 bx-ua / bx-umidtoken；refresh 抓包不带
 */
function buildAuthRequestHeaders(account, options = {}) {
    const baseFpHeaders = _resolveBaseFingerprintHeaders(account)
    const chatOrigin = (options.chatBaseUrl || config.qwenChatProxyUrl || 'https://chat.qwen.ai').replace(/\/+$/, '')
    const authBase = (options.authBaseUrl || config.qwenAuthProxyUrl || 'https://auth.qwen.ai').replace(/\/+$/, '')
    const includeBaxia = options.includeBaxia !== false

    const headers = {
        ...baseFpHeaders,
        'accept': 'application/json, text/plain, */*',
        'accept-encoding': 'gzip, deflate, br, zstd',
        'source': 'web',
        'origin': chatOrigin,
        'referer': options.referer || `${chatOrigin}/`,
        'x-request-id': options.requestId || generateUUID(),
        'x-request-origin': chatOrigin,
        'host': authBase.replace(/^https?:\/\//, ''),
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-site'
    }

    if (options.contentType !== null) {
        headers['content-type'] = options.contentType || 'application/json'
    }

    if (includeBaxia) {
        const bxUa = (account && account.bx_ua) || options.bxUa || config.qwenBxUa || ''
        const bxUmidtoken = (account && account.bx_umidtoken) || options.bxUmidtoken || config.qwenBxUmidtoken || ''
        if (bxUa) headers['bx-ua'] = bxUa
        if (bxUmidtoken) headers['bx-umidtoken'] = bxUmidtoken
    }

    if (options.cookie) {
        headers['cookie'] = options.cookie
    }
    if (options.extra) {
        Object.assign(headers, options.extra)
    }

    return headers
}

module.exports = {
    buildRequestHeaders,
    buildAuthRequestHeaders,
    buildBrowserTimezoneHeader,
    buildUserAgent,
    buildSecChUa,
    platformToSecChUa,
    pickChromeVersion,
    LEGACY_HEADERS,
    LEGACY_UA,
    QWEN_BX_V
}