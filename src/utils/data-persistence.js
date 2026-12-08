const fs = require('fs').promises
const path = require('path')
const config = require('../config/index.js')
const redisClient = require('./redis')
const { logger } = require('./logger')
const { resolveRuntimePath } = require('./runtime-paths')

/**
 * 数据持久化管理器
 * 统一处理账户数据的存储和读取
 */
const STATS_PERSIST_DEBOUNCE_MS = 5000
const BACKUP_MIN_INTERVAL_MS = 5 * 60 * 1000
const RENAME_RETRY_DELAYS_MS = [20, 50, 100]

let fileWriteQueue = Promise.resolve()
let tmpFileCounter = 0
let lastBackupAt = 0

const enqueueFileTask = (task) => {
  const result = fileWriteQueue.then(task, task)
  fileWriteQueue = result.then(() => { }, () => { })
  return result
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

class DataPersistence {
  constructor() {
    this.dataFilePath = resolveRuntimePath('data', 'data.json')
    this.backupFilePath = `${this.dataFilePath}.bak`
    this._statsPersistTimers = new Map()
    this._statsPendingPayload = new Map()
  }

  async loadAccounts() {
    try {
      switch (config.dataSaveMode) {
        case 'redis':
          return await this._loadFromRedis()
        case 'file':
          return await this._loadFromFile()
        case 'none':
          return await this._loadFromEnv()
        default:
          logger.error(`不支持的数据保存模式: ${config.dataSaveMode}`, 'DATA')
          throw new Error(`不支持的数据保存模式: ${config.dataSaveMode}`)
      }
    } catch (error) {
      logger.error('加载账户数据失败', 'DATA', '', error)
      throw error
    }
  }

  async saveAccount(email, accountData) {
    try {
      switch (config.dataSaveMode) {
        case 'redis':
          return await this._saveToRedis(email, accountData)
        case 'file':
          return await this._saveToFile(email, accountData)
        case 'none':
          logger.warn('环境变量模式不支持保存账户数据', 'DATA')
          return false
        default:
          logger.error(`不支持的数据保存模式: ${config.dataSaveMode}`, 'DATA')
          throw new Error(`不支持的数据保存模式: ${config.dataSaveMode}`)
      }
    } catch (error) {
      logger.error(`保存账户数据失败 (${email})`, 'DATA', '', error)
      return false
    }
  }

  async loadSettings() {
    try {
      switch (config.dataSaveMode) {
        case 'redis':
          return (await redisClient.getSettings()) || {}
        case 'file':
          return await this._loadSettingsFromFile()
        case 'none':
          return {}
        default:
          logger.error(`不支持的数据保存模式: ${config.dataSaveMode}`, 'DATA')
          return {}
      }
    } catch (error) {
      logger.error('加载运行时设置失败', 'DATA', '', error)
      return {}
    }
  }

  async saveSettings(partial) {
    try {
      switch (config.dataSaveMode) {
        case 'redis':
          return await redisClient.setSettings(partial)
        case 'file':
          return await this._saveSettingsToFile(partial)
        case 'none':
          logger.warn('环境变量模式不支持保存运行时设置', 'DATA')
          return false
        default:
          logger.error(`不支持的数据保存模式: ${config.dataSaveMode}`, 'DATA')
          return false
      }
    } catch (error) {
      logger.error('保存运行时设置失败', 'DATA', '', error)
      return false
    }
  }

  async _loadSettingsFromFile() {
    return enqueueFileTask(async () => {
      const data = await this._readDataFile()
      return (data.settings && typeof data.settings === 'object') ? data.settings : {}
    })
  }

  async _saveSettingsToFile(partial) {
    return enqueueFileTask(async () => {
      const data = await this._readDataFile()
      data.settings = { ...(data.settings || {}), ...partial }
      await this._writeDataFile(data)
      return true
    })
  }

  async saveAllAccounts(accounts) {
    try {
      switch (config.dataSaveMode) {
        case 'redis':
          return await this._saveAllToRedis(accounts)
        case 'file':
          return await this._saveAllToFile(accounts)
        case 'none':
          logger.warn('环境变量模式不支持保存账户数据', 'DATA')
          return false
        default:
          logger.error(`不支持的数据保存模式: ${config.dataSaveMode}`, 'DATA')
          throw new Error(`不支持的数据保存模式: ${config.dataSaveMode}`)
      }
    } catch (error) {
      logger.error('批量保存账户数据失败', 'DATA', '', error)
      return false
    }
  }

  async _loadFromRedis() {
    const accounts = await redisClient.getAllAccounts()
    return accounts.length > 0 ? accounts : []
  }

  async _loadFromFile() {
    return enqueueFileTask(async () => {
      const data = await this._readDataFile()
      return data.accounts || []
    })
  }

  async _loadFromEnv() {
    if (!process.env.ACCOUNTS) {
      return []
    }

    const { parseAccountLine } = require('./account-parser')
    const accountTokens = process.env.ACCOUNTS.split(',')
    const accounts = []

    for (const item of accountTokens) {
      const parsed = parseAccountLine(item)
      if (parsed) {
        accounts.push({ ...parsed, token: null, expires: null })
      }
    }

    return accounts
  }

  async _saveToRedis(email, accountData) {
    return await redisClient.setAccount(email, accountData)
  }

  /**
   * 保存到文件（MERGE 语义，支持 v2 refresh_token、authCookies 与 Baxia 风控头持久化）
   * @private
   */
  async _saveToFile(email, accountData) {
    return enqueueFileTask(async () => {
      const data = await this._readDataFile()

      if (!data.accounts) {
        data.accounts = []
      }

      const existingIndex = data.accounts.findIndex(account => account.email === email)
      const existing = existingIndex !== -1 ? data.accounts[existingIndex] : {}

      const merged = { ...existing, email }
      if (accountData.password !== undefined) merged.password = accountData.password
      if (accountData.token !== undefined) merged.token = accountData.token
      if (accountData.expires !== undefined) merged.expires = accountData.expires
      if (accountData.refresh_token !== undefined) merged.refresh_token = accountData.refresh_token ?? null
      if (accountData.authCookies !== undefined) merged.authCookies = accountData.authCookies ?? null
      if (accountData.bx_ua !== undefined) merged.bx_ua = accountData.bx_ua ?? null
      if (accountData.bx_umidtoken !== undefined) merged.bx_umidtoken = accountData.bx_umidtoken ?? null
      if (accountData.proxy !== undefined) merged.proxy = accountData.proxy ?? null
      if (accountData.stats !== undefined) merged.stats = accountData.stats
      if (accountData.statsHistory !== undefined) merged.statsHistory = accountData.statsHistory
      if (accountData.fingerprint !== undefined) merged.fingerprint = accountData.fingerprint

      if (existingIndex !== -1) {
        data.accounts[existingIndex] = merged
      } else {
        data.accounts.push(merged)
      }

      await this._writeDataFile(data)
      return true
    })
  }

  async _saveAllToRedis(accounts) {
    let successCount = 0
    for (const account of accounts) {
      const success = await this._saveToRedis(account.email, account)
      if (success) successCount++
    }
    return successCount === accounts.length
  }

  async _saveAllToFile(accounts) {
    return enqueueFileTask(async () => {
      const data = await this._readDataFile()

      data.accounts = accounts.map(account => ({
        email: account.email,
        password: account.password,
        token: account.token,
        expires: account.expires,
        refresh_token: account.refresh_token ?? null,
        authCookies: account.authCookies ?? null,
        bx_ua: account.bx_ua ?? null,
        bx_umidtoken: account.bx_umidtoken ?? null,
        proxy: account.proxy ?? null,
        stats: account.stats ?? undefined,
        statsHistory: account.statsHistory ?? undefined,
        fingerprint: account.fingerprint ?? undefined
      }))

      await this._writeDataFile(data)
      return true
    })
  }

  saveAccountStats(email, stats) {
    if (config.dataSaveMode === 'none') {
      return false
    }
    if (!email || !stats) {
      return false
    }

    this._statsPendingPayload.set(email, stats)
    const prev = this._statsPersistTimers.get(email)
    if (prev) clearTimeout(prev)

    const timer = setTimeout(async () => {
      this._statsPersistTimers.delete(email)
      const payload = this._statsPendingPayload.get(email)
      this._statsPendingPayload.delete(email)
      if (!payload) return
      try {
        await this.saveAccount(email, { stats: payload })
      } catch (error) {
        logger.error(`stats 持久化失败 (${email})`, 'STATS', '', error)
      }
    }, STATS_PERSIST_DEBOUNCE_MS)

    this._statsPersistTimers.set(email, timer)
    return true
  }

  async _readDataFile() {
    await this._ensureDataFileExists()

    const fileContent = await fs.readFile(this.dataFilePath, 'utf-8')
    let data
    try {
      data = JSON.parse(fileContent)
    } catch (parseError) {
      return await this._recoverFromBackup(parseError, fileContent.length)
    }

    await this._refreshBackup(fileContent, data)
    return data
  }

  async _recoverFromBackup(parseError, brokenSize) {
    logger.error(
      `数据文件损坏: ${this.dataFilePath} (${brokenSize} 字符) — ${parseError.message}`,
      'DATA'
    )

    let backupContent = null
    let backupData
    try {
      backupContent = await fs.readFile(this.backupFilePath, 'utf-8')
      backupData = JSON.parse(backupContent)
    } catch (backupError) {
      backupData = null
    }

    if (!backupData || typeof backupData !== 'object') {
      logger.error(
        `备份不可用 (${this.backupFilePath})，账户数据无法自动恢复；` +
        '损坏文件已原样保留，请人工修复后重启服务',
        'DATA'
      )
      throw new Error(`数据文件 ${this.dataFilePath} 损坏且无可用备份: ${parseError.message}`)
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const quarantinePath = `${this.dataFilePath}.corrupt-${stamp}`
    try {
      await fs.copyFile(this.dataFilePath, quarantinePath)
    } catch (copyError) {
      logger.warn(`损坏文件留证失败: ${quarantinePath}`, 'DATA', '', copyError)
    }

    await this._writeFileAtomic(this.dataFilePath, backupContent)
    logger.warn(
      `已用备份恢复数据文件（${(backupData.accounts || []).length} 个账户）；` +
      `损坏副本: ${quarantinePath}`,
      'DATA'
    )
    return backupData
  }

  async _writeDataFile(data) {
    const content = JSON.stringify(data, null, 2)
    await this._writeFileAtomic(this.dataFilePath, content)
    await this._refreshBackup(content, data)
  }

  async _writeFileAtomic(targetPath, content) {
    const tmpPath = `${targetPath}.${process.pid}.${++tmpFileCounter}.tmp`
    let handle = null
    try {
      handle = await fs.open(tmpPath, 'w')
      await handle.writeFile(content, 'utf-8')
      await handle.sync()
      await handle.close()
      handle = null

      await this._renameWithRetry(tmpPath, targetPath)
    } catch (error) {
      if (handle) {
        try { await handle.close() } catch (closeError) { /* 已经失败，忽略 */ }
      }
      try { await fs.unlink(tmpPath) } catch (unlinkError) { /* 临时文件可能不存在 */ }
      throw error
    }
  }

  async _renameWithRetry(fromPath, toPath) {
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(fromPath, toPath)
        return
      } catch (error) {
        const retriable = error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY'
        if (!retriable || attempt >= RENAME_RETRY_DELAYS_MS.length) {
          throw error
        }
        await sleep(RENAME_RETRY_DELAYS_MS[attempt])
      }
    }
  }

  async _refreshBackup(content, data) {
    if (!data || !Array.isArray(data.accounts) || data.accounts.length === 0) {
      return
    }

    const now = Date.now()
    if (now - lastBackupAt < BACKUP_MIN_INTERVAL_MS) {
      return
    }
    lastBackupAt = now

    try {
      await this._writeFileAtomic(this.backupFilePath, content)
    } catch (error) {
      logger.warn('备份文件写入失败（不影响主数据文件）', 'DATA', '', error)
    }
  }

  async _ensureDataFileExists() {
    try {
      await fs.access(this.dataFilePath)
    } catch (error) {
      logger.info('数据文件不存在，正在创建默认文件...', 'FILE', '📁')

      const dirPath = path.dirname(this.dataFilePath)
      await fs.mkdir(dirPath, { recursive: true })

      const defaultData = {
        defaultHeaders: null,
        defaultCookie: null,
        accounts: []
      }

      await this._writeFileAtomic(this.dataFilePath, JSON.stringify(defaultData, null, 2))
      logger.success('默认数据文件创建成功', 'FILE')
    }
  }
}

module.exports = DataPersistence