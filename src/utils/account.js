const config = require('../config/index.js')
const DataPersistence = require('./data-persistence')
const TokenManager = require('./token-manager')
const AccountRotator = require('./account-rotator')
const { logger } = require('./logger')
const { generateDeterministicFingerprint } = require('./fingerprint')

const createDefaultStats = () => ({
    chat: { input: 0, output: 0 },
    cli: { calls: 0, input: 0, output: 0 }
})

const ensureAccountFingerprint = (account) => {
    if (!account || !account.email) return
    if (!account.fingerprint || typeof account.fingerprint !== 'object' || !account.fingerprint.deviceId) {
        try {
            account.fingerprint = generateDeterministicFingerprint(account.email)
            logger.info(`Generated deterministic fingerprint for ${account.email}`, 'ACCOUNT')
        } catch (err) {
            logger.error(`Failed to generate fingerprint for ${account.email}: ${err.message}`, 'ACCOUNT')
        }
    }
}

const ensureStats = (account) => {
    if (!account) return
    if (!account.stats || typeof account.stats !== 'object') {
        account.stats = createDefaultStats()
    } else {
        if (!account.stats.chat || typeof account.stats.chat !== 'object') {
            account.stats.chat = { input: 0, output: 0 }
        } else {
            account.stats.chat.input = Number(account.stats.chat.input) || 0
            account.stats.chat.output = Number(account.stats.chat.output) || 0
        }
        if (!account.stats.cli || typeof account.stats.cli !== 'object') {
            account.stats.cli = { calls: 0, input: 0, output: 0 }
        } else {
            account.stats.cli.calls = Number(account.stats.cli.calls) || 0
            account.stats.cli.input = Number(account.stats.cli.input) || 0
            account.stats.cli.output = Number(account.stats.cli.output) || 0
        }
    }
    if (!account.statsHistory || typeof account.statsHistory !== 'object') {
        account.statsHistory = {}
    }
}

const _formatDateKey = (offsetDays) => {
    const d = new Date()
    d.setDate(d.getDate() + offsetDays)
    const yyyy = d.getFullYear()
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    return `${yyyy}-${mm}-${dd}`
}

const _getTodayKey = () => _formatDateKey(0)
const _getYesterdayKey = () => _formatDateKey(-1)
const _dateKeyDaysAgo = (n) => _formatDateKey(-n)

const _hasNonZeroStats = (stats) => {
    if (!stats || typeof stats !== 'object') return false
    const c = stats.chat || {}
    const l = stats.cli || {}
    return (Number(c.input) || 0) > 0
        || (Number(c.output) || 0) > 0
        || (Number(l.calls) || 0) > 0
        || (Number(l.input) || 0) > 0
        || (Number(l.output) || 0) > 0
}

const STATS_HISTORY_RETENTION_DAYS = 90

class Account {
    constructor() {
        this.dataPersistence = new DataPersistence()
        this.tokenManager = new TokenManager()
        this.accountRotator = new AccountRotator()

        this.accountTokens = []
        this.isInitialized = false
        this.initError = null
        this._refreshingEmails = new Set()

        this.defaultHeaders = config.defaultHeaders || {}

        this.cliRequestNumberInterval = null
        this.cliDailyResetInterval = null

        this._initPromise = this._initialize()
    }

    async _initialize() {
        try {
            await this.loadAccountTokens()

            if (config.autoRefresh) {
                this.refreshInterval = setInterval(
                    () => this.autoRefreshTokens(),
                    (config.autoRefreshInterval || 60) * 1000
                )
            }

            this.isInitialized = true
            this.initError = null
            logger.success(`账户管理器初始化完成，共加载 ${this.accountTokens.length} 个账户`, 'ACCOUNT')
        } catch (error) {
            this.isInitialized = false
            this.initError = error
            logger.error('账户管理器初始化失败', 'ACCOUNT', '', error)
        }
    }

    getUnavailableReason() {
        if (this.initError) {
            return `账户管理器初始化失败：${this.initError.message}`
        }
        if (!this.isInitialized) {
            return '账户管理器尚未初始化完成，请稍后重试'
        }
        if (!Array.isArray(this.accountTokens) || this.accountTokens.length === 0) {
            return '没有可用的账户，请在管理面板中添加账户'
        }
        return null
    }

    async loadAccountTokens() {
        try {
            this.accountTokens = await this.dataPersistence.loadAccounts()

            this.accountTokens.forEach(ensureStats)
            this.accountTokens.forEach(ensureAccountFingerprint)

            if (config.dataSaveMode === 'none' && this.accountTokens.length > 0) {
                await this._loginEnvironmentAccounts()
            }

            await this._validateAndCleanTokens()

            this.accountRotator.setAccounts(this.accountTokens)

            if (this.accountTokens.length > 0) {
                if (config.cliEnabled) {
                    logger.info(`后台初始化所有 ${this.accountTokens.length} 个账户的 CLI`, 'ACCOUNT')
                    Promise.allSettled(
                        this.accountTokens.map(account => this._initializeCliAccount(account))
                    ).then(() => {
                        const cliReady = this.accountTokens.filter(a => a.cli_info).length
                        const cliUnsupported = this.accountTokens.filter(a => a.cli_unavailable_reason === 'unsupported').length
                        logger.success(`CLI 初始化完成: ${cliReady} 个可用, ${cliUnsupported} 个不支持`, 'CLI')
                    })
                } else {
                    this.accountTokens.forEach(account => this._markCliDisabled(account))
                    logger.info(`CLI 已关闭，${this.accountTokens.length} 个账户标记为 disabled`, 'CLI')
                }
            }

            this._setupDailyResetTimer()

            logger.success(`成功加载 ${this.accountTokens.length} 个账户`, 'ACCOUNT')
        } catch (error) {
            logger.error('加载账户令牌失败', 'ACCOUNT', '', error)
            this.accountTokens = []
            this.accountRotator.setAccounts(this.accountTokens)
            throw error
        }
    }

    async _loginEnvironmentAccounts() {
        const loginPromises = this.accountTokens.map(async (account) => {
            if (!this.tokenManager.validateToken(account.token)) {
                const updated = await this.tokenManager.refreshToken(account)
                if (updated) {
                    Object.assign(account, updated)
                }
            }
            return account
        })

        this.accountTokens = await Promise.all(loginPromises)
    }

    _markCliDisabled(account) {
        account.cli_info = null
        account.cli_unavailable_reason = 'disabled'
    }

    async _initializeCliAccount(account) {
        if (!config.cliEnabled) {
            this._markCliDisabled(account)
            return null
        }
        try {
            const cliManager = require('./cli.manager')
            const cliAccount = await cliManager.initCliAccount(account.token, account)

            if (cliAccount.access_token && cliAccount.refresh_token && cliAccount.expiry_date) {
                account.cli_unavailable_reason = null
                account.cli_info = {
                    access_token: cliAccount.access_token,
                    refresh_token: cliAccount.refresh_token,
                    expiry_date: cliAccount.expiry_date,
                    refresh_token_interval: setInterval(async () => {
                        try {
                            const refreshToken = await cliManager.refreshAccessToken({
                                access_token: account.cli_info.access_token,
                                refresh_token: account.cli_info.refresh_token,
                                expiry_date: account.cli_info.expiry_date
                            }, account)
                            if (refreshToken.access_token && refreshToken.refresh_token && refreshToken.expiry_date) {
                                account.cli_info.access_token = refreshToken.access_token
                                account.cli_info.refresh_token = refreshToken.refresh_token
                                account.cli_info.expiry_date = refreshToken.expiry_date
                                logger.info(`CLI账户 ${account.email} 令牌刷新成功`, 'CLI')
                            }
                        } catch (error) {
                            logger.error(`CLI账户 ${account.email} 令牌刷新失败`, 'CLI', '', error)
                        }
                    }, 1000 * 60 * 60 * 2),
                    request_number: 0
                }
                logger.success(`CLI账户 ${account.email} 初始化成功`, 'CLI')
            } else {
                account.cli_info = null
                account.cli_unavailable_reason = 'unsupported'
                logger.error(`CLI账户 ${account.email} 初始化失败：无效的响应数据`, 'CLI', '', cliAccount)
            }
        } catch (error) {
            account.cli_info = null
            account.cli_unavailable_reason = 'unsupported'
            logger.error(`CLI账户 ${account.email} 初始化失败`, 'CLI', '', error)
        }
    }

    _setupDailyResetTimer() {
        logger.info('设置每日 00:00 重置定时器（CLI 请求次数 + daily stats）', 'CLI')

        const now = new Date()
        const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0)
        const timeDiff = tomorrow.getTime() - now.getTime()

        logger.info(`距离下次重置还有 ${Math.round(timeDiff / 1000 / 60)} 分钟`, 'CLI')

        this.cliRequestNumberInterval = setTimeout(() => {
            this._resetDailyCounters()

            this.cliDailyResetInterval = setInterval(() => {
                this._resetDailyCounters()
            }, 24 * 60 * 60 * 1000)
        }, timeDiff)
    }

    async _resetDailyCounters() {
        const cliAccounts = this.accountTokens.filter(account => account.cli_info)
        cliAccounts.forEach(account => {
            account.cli_info.request_number = 0
        })

        const yesterday = _getYesterdayKey()
        const cutoff = _dateKeyDaysAgo(STATS_HISTORY_RETENTION_DAYS)
        let archivedCount = 0

        this.accountTokens.forEach(account => {
            ensureStats(account)

            for (const key of Object.keys(account.statsHistory)) {
                if (key < cutoff) {
                    delete account.statsHistory[key]
                }
            }

            if (_hasNonZeroStats(account.stats)) {
                account.statsHistory[yesterday] = {
                    chat: { ...account.stats.chat },
                    cli: { ...account.stats.cli }
                }
                archivedCount++
            }

            account.stats.chat.input = 0
            account.stats.chat.output = 0
            account.stats.cli.calls = 0
            account.stats.cli.input = 0
            account.stats.cli.output = 0
        })

        logger.info(
            `已重置 ${cliAccounts.length} 个CLI账户请求次数 + ${this.accountTokens.length} 个账户 daily stats，归档 ${archivedCount} 条 statsHistory[${yesterday}]`,
            'CLI'
        )

        try {
            await this.dataPersistence.saveAllAccounts(this.accountTokens)
        } catch (error) {
            logger.error('每日重置后 persist 失败', 'ACCOUNT', '', error)
        }
    }

    getTodayKey() {
        return _getTodayKey()
    }

    async archiveYesterdayForTest() {
        if (this._initPromise) {
            await this._initPromise
        }
        if (!this.isInitialized || !Array.isArray(this.accountTokens) || this.accountTokens.length === 0) {
            throw new Error('account manager not initialized — refusing to archive (would wipe data)')
        }
        return this._resetDailyCounters()
    }

    _resetCliRequestNumbers() {
        return this._resetDailyCounters()
    }

    _buildPersistPayload(account, overrides = {}) {
        return {
            password: overrides.password !== undefined ? overrides.password : account.password,
            token: overrides.token !== undefined ? overrides.token : account.token,
            expires: overrides.expires !== undefined ? overrides.expires : account.expires,
            refresh_token: overrides.refresh_token !== undefined ? overrides.refresh_token : (account.refresh_token ?? null),
            authCookies: overrides.authCookies !== undefined ? overrides.authCookies : (account.authCookies ?? null),
            bx_ua: overrides.bx_ua !== undefined ? overrides.bx_ua : (account.bx_ua ?? null),
            bx_umidtoken: overrides.bx_umidtoken !== undefined ? overrides.bx_umidtoken : (account.bx_umidtoken ?? null),
            proxy: overrides.proxy !== undefined ? overrides.proxy : (account.proxy ?? null)
        }
    }

    async _validateAndCleanTokens() {
        const validAccounts = []

        for (const account of this.accountTokens) {
            if (account.token && this.tokenManager.validateToken(account.token)) {
                validAccounts.push(account)
            } else if ((account.email && account.password) || account.refresh_token || account.authCookies) {
                logger.info(`令牌无效或为旧版 v1 格式，尝试通过 v2 鉴权刷新: ${account.email}`, 'TOKEN', '🔄')
                const updatedAccount = await this.tokenManager.refreshToken(account)
                if (updatedAccount && this.tokenManager.validateToken(updatedAccount.token)) {
                    Object.assign(account, updatedAccount)
                    validAccounts.push(account)
                    await this.dataPersistence.saveAccount(account.email, this._buildPersistPayload(account))
                }
            }
        }

        this.accountTokens = validAccounts
    }

    getAccountsNeedingRefresh(thresholdSeconds = config.tokenRefreshThresholdSeconds || 180) {
        return this.accountTokens.filter(account =>
            this.tokenManager.isTokenExpiringSoon(account.token, thresholdSeconds)
        )
    }

    async autoRefreshTokens(thresholdSeconds = config.tokenRefreshThresholdSeconds || 180) {
        if (!this.isInitialized) {
            return 0
        }

        const needsRefresh = this.getAccountsNeedingRefresh(thresholdSeconds)
        if (needsRefresh.length === 0) {
            return 0
        }

        logger.info(`发现 ${needsRefresh.length} 个 access_token 即将过期，开始无感续期`, 'TOKEN', '🔄')

        let successCount = 0
        let failedCount = 0

        for (const account of needsRefresh) {
            if (this._refreshingEmails.has(account.email)) continue
            this._refreshingEmails.add(account.email)
            try {
                const updatedAccount = await this.tokenManager.refreshToken(account)
                if (updatedAccount) {
                    const index = this.accountTokens.findIndex(acc => acc.email === account.email)
                    if (index !== -1) {
                        this.accountTokens[index] = updatedAccount
                    }

                    await this.dataPersistence.saveAccount(account.email, this._buildPersistPayload(updatedAccount))
                    this.accountRotator.resetFailures(account.email)
                    successCount++
                } else {
                    this.accountRotator.recordFailure(account.email)
                    failedCount++
                }
            } catch (error) {
                this.accountRotator.recordFailure(account.email)
                failedCount++
                logger.error(`账户 ${account.email} 刷新过程中出错`, 'TOKEN', '', error)
            } finally {
                this._refreshingEmails.delete(account.email)
            }

            await this._delay(500)
        }

        this.accountRotator.setAccounts(this.accountTokens)

        if (successCount > 0 || failedCount > 0) {
            logger.success(`令牌巡检刷新完成: 成功 ${successCount} 个，失败 ${failedCount} 个`, 'TOKEN')
        }
        return successCount
    }

    getAccount(excludedEmails = []) {
        if (!this.isInitialized) {
            logger.warn('账户管理器尚未初始化完成', 'ACCOUNT')
            return null
        }

        if (this.accountTokens.length === 0) {
            logger.error('没有可用的账户令牌', 'ACCOUNT')
            return null
        }

        const account = this.accountRotator.getNextAccount(excludedEmails)
        if (!account) {
            logger.error('所有账户令牌都不可用', 'ACCOUNT')
            return null
        }

        if (this.tokenManager.isTokenExpiringSoon(account.token, 60) && !this._refreshingEmails.has(account.email)) {
            this.refreshAccountToken(account.email).catch(() => {})
        }

        return account
    }

    getAccountToken() {
        const account = this.getAccount()
        return account ? account.token : null
    }

    getAccountByEmail(email) {
        return this.accountRotator.getAccountByEmail(email)
    }

    getAccountByToken(token) {
        if (!token) return null
        return this.accountTokens.find(acc => acc.token === token) || null
    }

    getTokenByEmail(email) {
        return this.accountRotator.getTokenByEmail(email)
    }

    async _saveUpdatedAccounts(updatedAccounts) {
        try {
            for (const account of updatedAccounts) {
                await this.dataPersistence.saveAccount(account.email, this._buildPersistPayload(account))
            }
        } catch (error) {
            logger.error('保存更新后的账户数据失败', 'ACCOUNT', '', error)
        }
    }

    async refreshAccountToken(email) {
        if (this._refreshingEmails.has(email)) return false
        const account = this.accountTokens.find(acc => acc.email === email)
        if (!account) {
            logger.error(`未找到邮箱为 ${email} 的账户`, 'ACCOUNT')
            return false
        }

        this._refreshingEmails.add(email)
        try {
            const updatedAccount = await this.tokenManager.refreshToken(account)
            if (updatedAccount) {
                const index = this.accountTokens.findIndex(acc => acc.email === email)
                if (index !== -1) {
                    this.accountTokens[index] = updatedAccount
                }

                await this.dataPersistence.saveAccount(email, this._buildPersistPayload(updatedAccount))
                this.accountRotator.resetFailures(email)
                return true
            }
            return false
        } finally {
            this._refreshingEmails.delete(email)
        }
    }

    async generateMarkdownTable(websites, mode) {
        if (!Array.isArray(websites) || websites.length === 0) {
            return ''
        }

        let markdown = ''
        if (mode === 'table') {
            markdown += '| **序号** | **网站URL** | **来源** |\n'
            markdown += '|:---|:---|:---|\n'
        }

        const DEFAULT_TITLE = '未知标题'
        const DEFAULT_URL = 'https://www.baidu.com'
        const DEFAULT_HOSTNAME = '未知来源'

        websites.forEach((site, index) => {
            const { title, url, hostname } = site
            const urlCell = `[${title || DEFAULT_TITLE}](${url || DEFAULT_URL})`
            const hostnameCell = hostname || DEFAULT_HOSTNAME
            if (mode === 'table') {
                markdown += `| ${index + 1} | ${urlCell} | ${hostnameCell} |\n`
            } else {
                markdown += `[${index + 1}] ${urlCell} | 来源: ${hostnameCell}\n`
            }
        })

        return markdown
    }

    getAllAccountKeys() {
        return this.accountTokens
    }

    async login(email, password, proxy) {
        const accountLike = proxy ? { proxy } : {}
        ensureAccountFingerprint({ email, ...accountLike })
        return await this.tokenManager.login(email, password, accountLike)
    }

    getHealthStats() {
        const tokenStats = this.tokenManager.getTokenHealthStats(this.accountTokens)
        const rotatorStats = this.accountRotator.getStats()

        return {
            accounts: tokenStats,
            rotation: rotatorStats,
            initialized: this.isInitialized
        }
    }

    recordAccountFailure(email, code) {
        this.accountRotator.recordFailure(email, code)
    }

    recordAccountError(email, code) {
        this.accountRotator.recordError(email, code)
    }

    recordAccountQuotaExhausted(email, retryAfterSeconds = null) {
        this.accountRotator.recordQuotaExhausted(email, retryAfterSeconds)
    }

    accumulateStats(email, kind, delta) {
        if (!email || !delta) return
        const account = this.accountTokens.find(acc => acc.email === email)
        if (!account) return

        ensureStats(account)

        const input = Number(delta.input) || 0
        const output = Number(delta.output) || 0
        const calls = Number(delta.calls) || 0

        if (kind === 'chat') {
            account.stats.chat.input += input
            account.stats.chat.output += output
        } else if (kind === 'cli') {
            account.stats.cli.calls += calls
            account.stats.cli.input += input
            account.stats.cli.output += output
        } else {
            return
        }

        try {
            this.dataPersistence.saveAccountStats(email, account.stats)
        } catch (error) {
            logger.error(`accumulateStats persist 调度失败 (${email})`, 'STATS', '', error)
        }
    }

    resetAccountFailures(email) {
        this.accountRotator.resetFailures(email)
    }

    async addAccount(email, password, proxy = null, extraAuth = {}) {
        try {
            const existingAccount = this.accountTokens.find(acc => acc.email === email)
            if (existingAccount) {
                logger.warn(`账户 ${email} 已存在`, 'ACCOUNT')
                return false
            }

            const newAccount = {
                email,
                password,
                token: null,
                expires: 0,
                refresh_token: extraAuth.refresh_token || null,
                authCookies: extraAuth.authCookies || null,
                bx_ua: extraAuth.bx_ua || null,
                bx_umidtoken: extraAuth.bx_umidtoken || null,
                proxy: (typeof proxy === 'string' && proxy.trim()) ? proxy.trim() : null,
                stats: createDefaultStats()
            }
            ensureAccountFingerprint(newAccount)

            const token = await this.tokenManager.login(email, password, newAccount)
            if (!token) {
                logger.error(`账户 ${email} 登录失败，无法添加`, 'ACCOUNT')
                return false
            }

            const decoded = this.tokenManager.validateToken(token)
            if (!decoded) {
                logger.error(`账户 ${email} 令牌无效，无法添加`, 'ACCOUNT')
                return false
            }

            newAccount.token = token
            newAccount.expires = decoded.exp

            this.accountTokens.push(newAccount)
            const insertedIndex = this.accountTokens.length - 1

            const saved = await this.dataPersistence.saveAccount(email, newAccount)
            if (!saved) {
                this.accountTokens.splice(insertedIndex, 1)
                this.accountRotator.setAccounts(this.accountTokens)
                logger.error(`账户 ${email} 持久化失败，已回滚内存数据`, 'ACCOUNT')
                return false
            }

            this.accountRotator.setAccounts(this.accountTokens)

            this._initializeCliAccount(newAccount).catch(err => {
                logger.error(`新账户 CLI 初始化失败: ${email}`, 'ACCOUNT', '', err)
            })

            logger.success(`成功添加账户: ${email}`, 'ACCOUNT')
            return true
        } catch (error) {
            logger.error(`添加账户失败 (${email})`, 'ACCOUNT', '', error)
            return false
        }
    }

    async addAccountWithToken(email, password, token, expires, proxy = null, extraAuth = {}) {
        try {
            const existingAccount = this.accountTokens.find(acc => acc.email === email)
            if (existingAccount) {
                logger.warn(`账户 ${email} 已存在`, 'ACCOUNT')
                return false
            }

            const newAccount = {
                email,
                password,
                token,
                expires,
                refresh_token: extraAuth.refresh_token || null,
                authCookies: extraAuth.authCookies || null,
                bx_ua: extraAuth.bx_ua || null,
                bx_umidtoken: extraAuth.bx_umidtoken || null,
                proxy: (typeof proxy === 'string' && proxy.trim()) ? proxy.trim() : null,
                stats: createDefaultStats()
            }
            ensureAccountFingerprint(newAccount)

            this.accountTokens.push(newAccount)
            const insertedIndex = this.accountTokens.length - 1

            const saved = await this.dataPersistence.saveAccount(email, newAccount)
            if (!saved) {
                this.accountTokens.splice(insertedIndex, 1)
                this.accountRotator.setAccounts(this.accountTokens)
                logger.error(`账户 ${email} 持久化失败，已回滚内存数据`, 'ACCOUNT')
                return false
            }

            this.accountRotator.setAccounts(this.accountTokens)

            this._initializeCliAccount(newAccount).catch(err => {
                logger.error(`新账户 CLI 初始化失败: ${email}`, 'ACCOUNT', '', err)
            })

            logger.success(`成功添加账户: ${email}`, 'ACCOUNT')
            return true
        } catch (error) {
            logger.error(`添加账户失败 (${email})`, 'ACCOUNT', '', error)
            return false
        }
    }

    async updateAccountProxy(email, proxy) {
        try {
            const account = this.accountTokens.find(acc => acc.email === email)
            if (!account) {
                logger.warn(`账户 ${email} 不存在`, 'ACCOUNT')
                return false
            }

            const oldProxy = account.proxy || null
            const newProxy = (typeof proxy === 'string' && proxy.trim()) ? proxy.trim() : null

            if (oldProxy === newProxy) {
                logger.info(`账户 ${email} 代理未变化，无需更新`, 'ACCOUNT')
                return true
            }

            account.proxy = newProxy
            const saved = await this.dataPersistence.saveAccount(email, this._buildPersistPayload(account, { proxy: newProxy }))
            if (!saved) {
                account.proxy = oldProxy
                logger.error(`账户 ${email} 代理持久化失败，已回滚内存数据`, 'ACCOUNT')
                return false
            }

            if (oldProxy && oldProxy !== newProxy) {
                const { invalidateProxyAgent } = require('./proxy-helper')
                invalidateProxyAgent(oldProxy)
            }

            logger.success(`账户 ${email} 代理更新成功 (${oldProxy || '无'} → ${newProxy || '无'})`, 'ACCOUNT')
            return true
        } catch (error) {
            logger.error(`更新账户 ${email} 代理失败`, 'ACCOUNT', '', error)
            return false
        }
    }

    async removeAccount(email) {
        try {
            const index = this.accountTokens.findIndex(acc => acc.email === email)
            if (index === -1) {
                logger.warn(`账户 ${email} 不存在`, 'ACCOUNT')
                return false
            }

            this.accountTokens.splice(index, 1)
            this.accountRotator.setAccounts(this.accountTokens)

            logger.success(`成功移除账户: ${email}`, 'ACCOUNT')
            return true
        } catch (error) {
            logger.error(`移除账户失败 (${email})`, 'ACCOUNT', '', error)
            return false
        }
    }

    deleteAccount(email) {
        const index = this.accountTokens.findIndex(t => t.email === email)
        if (index !== -1) {
            this.accountTokens.splice(index, 1)
            this.accountRotator.setAccounts(this.accountTokens)
            return true
        }
        return false
    }

    async initializeCliForAccount(account) {
        if (!account) {
            logger.error('账户对象不能为空', 'CLI')
            return false
        }

        try {
            await this._initializeCliAccount(account)
            return true
        } catch (error) {
            logger.error(`为账户 ${account.email} 初始化CLI失败`, 'CLI', '', error)
            return false
        }
    }

    async _delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms))
    }

    destroy() {
        if (this.refreshInterval) {
            clearInterval(this.refreshInterval)
            this.refreshInterval = null
        }

        if (this.cliRequestNumberInterval) {
            clearTimeout(this.cliRequestNumberInterval)
            this.cliRequestNumberInterval = null
        }

        if (this.cliDailyResetInterval) {
            clearInterval(this.cliDailyResetInterval)
            this.cliDailyResetInterval = null
        }

        this.accountTokens.forEach(account => {
            if (account.cli_info && account.cli_info.refresh_token_interval) {
                clearInterval(account.cli_info.refresh_token_interval)
                account.cli_info.refresh_token_interval = null
            }
        })

        this.accountRotator.reset()
        logger.info('账户管理器已清理资源', 'ACCOUNT', '🧹')
    }
}

if (!(process.env.API_KEY || config.apiKey)) {
    logger.error('请务必设置 API_KEY 环境变量', 'CONFIG', '⚙️')
    process.exit(1)
}

const accountManager = new Account()

process.on('exit', () => {
    if (accountManager) {
        accountManager.destroy()
    }
})

process.on('SIGINT', () => {
    if (accountManager) {
        accountManager.destroy()
    }
    process.exit(0)
})

module.exports = accountManager