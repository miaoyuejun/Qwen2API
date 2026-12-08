const express = require('express')
const router = express.Router()
const accountManager = require('../utils/account')
const { logger } = require('../utils/logger')
const { adminKeyVerify } = require('../middlewares/authorization')
const { parseAccountLine } = require('../utils/account-parser')
const config = require('../config/index.js')

const batchTasks = new Map()
const BATCH_TASK_TTL_MS = 1000 * 60 * 60

setInterval(() => {
    const now = Date.now()
    for (const [id, task] of batchTasks) {
        if (now - task.createdAt > BATCH_TASK_TTL_MS) {
            batchTasks.delete(id)
        }
    }
}, 1000 * 60 * 10)

/**
 * 获取所有账户列表（脱敏）
 */
router.get('/accounts', adminKeyVerify, async (req, res) => {
    try {
        const accounts = accountManager.getAllAccountKeys()
        const sanitized = accounts.map(acc => ({
            email: acc.email,
            hasToken: Boolean(acc.token),
            hasRefreshToken: Boolean(acc.refresh_token),
            expires: acc.expires || null,
            proxy: acc.proxy || null,
            cliReady: Boolean(acc.cli_info),
            cliUnavailableReason: acc.cli_unavailable_reason || null,
            stats: acc.stats || { chat: { input: 0, output: 0 }, cli: { calls: 0, input: 0, output: 0 } }
        }))

        res.json({
            status: true,
            total: sanitized.length,
            accounts: sanitized
        })
    } catch (error) {
        logger.error('获取账户列表失败', 'ACCOUNT', '', error)
        res.status(500).json({ status: false, message: error.message })
    }
})

/**
 * 新增：导入浏览器采集的完整 v2 会话（绕过服务端 signin，直接写入 access_token + refresh_token + Cookie + Baxia头）
 * POST /api/accounts/import-session
 */
router.post('/accounts/import-session', adminKeyVerify, async (req, res) => {
    try {
        const {
            email,
            password = '',
            token,
            refresh_token = null,
            authCookies = null,
            bx_ua = null,
            bx_umidtoken = null,
            proxy = null
        } = req.body || {}

        if (!email || !token) {
            return res.status(400).json({
                status: false,
                message: '缺少必填字段: email 或 token (access_token)'
            })
        }

        const decoded = accountManager.tokenManager.validateToken(token)
        if (!decoded) {
            return res.status(400).json({
                status: false,
                message: '提供的 token 无效、已过期或不是新版 v2 access_token'
            })
        }

        const cleanEmail = String(email).trim()
        const cleanProxy = (typeof proxy === 'string' && proxy.trim()) ? proxy.trim() : null
        const existing = accountManager.accountTokens.find(acc => acc.email === cleanEmail)

        if (existing) {
            if (password) existing.password = password
            existing.token = token
            existing.expires = decoded.exp
            if (refresh_token) existing.refresh_token = refresh_token
            if (authCookies) existing.authCookies = authCookies
            if (bx_ua) existing.bx_ua = bx_ua
            if (bx_umidtoken) existing.bx_umidtoken = bx_umidtoken
            if (cleanProxy !== null) existing.proxy = cleanProxy

            const saved = await accountManager.dataPersistence.saveAccount(
                cleanEmail,
                accountManager._buildPersistPayload(existing)
            )
            if (!saved) {
                return res.status(500).json({ status: false, message: '更新账号会话持久化失败' })
            }

            accountManager.accountRotator.resetFailures(cleanEmail)
            accountManager.accountRotator.setAccounts(accountManager.accountTokens)
            logger.success(`已通过浏览器会话更新账户: ${cleanEmail} (refresh_token=${Boolean(existing.refresh_token)})`, 'ACCOUNT')

            return res.json({
                status: true,
                action: 'updated',
                email: cleanEmail,
                expires: decoded.exp,
                hasRefreshToken: Boolean(existing.refresh_token)
            })
        }

        const added = await accountManager.addAccountWithToken(
            cleanEmail,
            password,
            token,
            decoded.exp,
            cleanProxy,
            {
                refresh_token,
                authCookies,
                bx_ua,
                bx_umidtoken
            }
        )

        if (!added) {
            return res.status(500).json({ status: false, message: '导入新账户失败' })
        }

        logger.success(`已通过浏览器会话导入新账户: ${cleanEmail} (refresh_token=${Boolean(refresh_token)})`, 'ACCOUNT')
        return res.json({
            status: true,
            action: 'created',
            email: cleanEmail,
            expires: decoded.exp,
            hasRefreshToken: Boolean(refresh_token)
        })
    } catch (error) {
        logger.error('导入浏览器会话失败', 'ACCOUNT', '', error)
        res.status(500).json({ status: false, message: error.message })
    }
})

/**
 * 添加单个账户（支持传统账密登录，或直接携带 token + refresh_token 导入）
 */
router.post('/accounts', adminKeyVerify, async (req, res) => {
    try {
        const { email, password, proxy, token, refresh_token, authCookies, bx_ua, bx_umidtoken } = req.body || {}
        if (!email) {
            return res.status(400).json({ status: false, message: '邮箱不能为空' })
        }

        if (token) {
            const decoded = accountManager.tokenManager.validateToken(token)
            if (!decoded) {
                return res.status(400).json({ status: false, message: '提供的令牌无效或已过期' })
            }
            const ok = await accountManager.addAccountWithToken(
                email.trim(),
                password || '',
                token,
                decoded.exp,
                proxy || null,
                { refresh_token, authCookies, bx_ua, bx_umidtoken }
            )
            return ok
                ? res.json({ status: true, message: '账户添加成功' })
                : res.status(400).json({ status: false, message: '账户已存在或保存失败' })
        }

        if (!password) {
            return res.status(400).json({ status: false, message: '密码不能为空' })
        }

        const success = await accountManager.addAccount(email.trim(), password, proxy || null, {
            refresh_token,
            authCookies,
            bx_ua,
            bx_umidtoken
        })

        if (success) {
            res.json({ status: true, message: '账户添加成功' })
        } else {
            res.status(400).json({ status: false, message: '账户登录失败或已存在' })
        }
    } catch (error) {
        logger.error('添加账户接口异常', 'ACCOUNT', '', error)
        res.status(500).json({ status: false, message: error.message })
    }
})

/**
 * 批量添加账户（异步任务）
 */
router.post('/accounts/batch', adminKeyVerify, async (req, res) => {
    try {
        const { accounts: rawAccounts } = req.body || {}
        let lines = []

        if (Array.isArray(rawAccounts)) {
            lines = rawAccounts
        } else if (typeof rawAccounts === 'string') {
            lines = rawAccounts.split(/\r?\n/)
        } else {
            return res.status(400).json({ status: false, message: '无效的账户列表格式' })
        }

        const parsedList = []
        let invalidCount = 0
        let skippedCount = 0

        for (const line of lines) {
            const trimmed = String(line || '').trim()
            if (!trimmed) continue
            const parsed = parseAccountLine(trimmed)
            if (!parsed) {
                invalidCount++
                continue
            }
            const exists = accountManager.accountTokens.some(a => a.email === parsed.email)
            if (exists) {
                skippedCount++
                continue
            }
            parsedList.push(parsed)
        }

        const taskId = `batch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
        const taskState = {
            id: taskId,
            status: 'running',
            total: parsedList.length + invalidCount + skippedCount,
            processed: invalidCount + skippedCount,
            success: 0,
            failed: 0,
            skipped: skippedCount,
            invalid: invalidCount,
            results: [],
            createdAt: Date.now()
        }
        batchTasks.set(taskId, taskState)

        res.json({
            status: true,
            taskId,
            message: '批量导入任务已启动'
        })

        ;(async () => {
            const concurrency = config.batchLoginConcurrency || 5
            let cursor = 0

            const worker = async () => {
                while (cursor < parsedList.length) {
                    const idx = cursor++
                    const item = parsedList[idx]
                    try {
                        const ok = await accountManager.addAccount(item.email, item.password, item.proxy || null)
                        if (ok) {
                            taskState.success++
                            taskState.results.unshift({ email: item.email, status: 'success', message: '登录成功' })
                        } else {
                            taskState.failed++
                            taskState.results.unshift({ email: item.email, status: 'failed', message: '登录失败' })
                        }
                    } catch (err) {
                        taskState.failed++
                        taskState.results.unshift({ email: item.email, status: 'failed', message: err.message || '登录异常' })
                    } finally {
                        taskState.processed++
                        if (taskState.results.length > 50) {
                            taskState.results.length = 50
                        }
                    }
                }
            }

            const workers = Array.from({ length: Math.min(concurrency, Math.max(1, parsedList.length)) }, () => worker())
            await Promise.all(workers)
            taskState.status = 'completed'
        })()
    } catch (error) {
        logger.error('批量添加账户失败', 'ACCOUNT', '', error)
        res.status(500).json({ status: false, message: error.message })
    }
})

/**
 * 查询批量导入任务进度
 */
router.get('/batchTasks/:taskId', adminKeyVerify, (req, res) => {
    const task = batchTasks.get(req.params.taskId)
    if (!task) {
        return res.status(404).json({ status: false, message: '任务不存在或已过期' })
    }
    res.json({ status: true, task })
})

/**
 * 更新账户代理
 */
router.put('/accounts/:email/proxy', adminKeyVerify, async (req, res) => {
    try {
        const email = decodeURIComponent(req.params.email)
        const { proxy } = req.body || {}
        const success = await accountManager.updateAccountProxy(email, proxy)
        if (success) {
            res.json({ status: true, message: '代理更新成功' })
        } else {
            res.status(400).json({ status: false, message: '代理更新失败' })
        }
    } catch (error) {
        res.status(500).json({ status: false, message: error.message })
    }
})

/**
 * 手动刷新单个账户令牌
 */
router.post('/accounts/:email/refresh', adminKeyVerify, async (req, res) => {
    try {
        const email = decodeURIComponent(req.params.email)
        const success = await accountManager.refreshAccountToken(email)
        if (success) {
            res.json({ status: true, message: '令牌刷新成功' })
        } else {
            res.status(400).json({ status: false, message: '令牌刷新失败' })
        }
    } catch (error) {
        res.status(500).json({ status: false, message: error.message })
    }
})

/**
 * 删除单个账户
 */
router.delete('/accounts/:email', adminKeyVerify, async (req, res) => {
    try {
        const email = decodeURIComponent(req.params.email)
        const removed = await accountManager.removeAccount(email)
        if (!removed) {
            return res.status(404).json({ status: false, message: '账户不存在' })
        }
        if (config.dataSaveMode === 'redis') {
            const redisClient = require('../utils/redis')
            await redisClient.deleteAccount(email)
        } else if (config.dataSaveMode === 'file') {
            await accountManager.dataPersistence.saveAllAccounts(accountManager.accountTokens)
        }
        res.json({ status: true, message: '账户删除成功' })
    } catch (error) {
        res.status(500).json({ status: false, message: error.message })
    }
})

module.exports = router