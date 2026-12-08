/**
 * 本地可视化浏览器半自动登录采集器（过阿里云滑块 + 自动抓取 v2 Token/Cookie + 同步至 Vercel/Redis）
 *
 * 使用方法：
 *   1. 安装依赖（仅需执行一次）：npm install playwright-core axios
 *   2. 在项目根目录新建 accounts.txt，每行一个账号，格式：邮箱:密码（支持 邮箱:密码|代理URL）
 *   3. 运行脚本：
 *      node scripts/browser-login-harvester.js --url https://qwen2-api-jet.vercel.app --key 你的API_KEY
 */

const fs = require('fs')
const path = require('path')
const axios = require('axios')

let chromium
try {
    chromium = require('playwright-core').chromium
} catch (e) {
    try {
        chromium = require('playwright').chromium
    } catch (err) {
        console.error('❌ 缺少 playwright-core 依赖，请先在项目根目录运行：npm install playwright-core')
        process.exit(1)
    }
}

function parseCliArgs() {
    const args = process.argv.slice(2)
    const opts = {
        url: process.env.TARGET_API_URL || 'https://qwen2-api-jet.vercel.app',
        key: process.env.API_KEY || '',
        file: path.resolve(process.cwd(), 'accounts.txt'),
        out: path.resolve(process.cwd(), 'harvested-sessions.json'),
        skipExisting: true
    }

    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--url' && args[i + 1]) opts.url = args[++i].replace(/\/+$/, '')
        else if (args[i] === '--key' && args[i + 1]) opts.key = args[++i]
        else if (args[i] === '--file' && args[i + 1]) opts.file = path.resolve(process.cwd(), args[++i])
        else if (args[i] === '--no-skip') opts.skipExisting = false
    }
    return opts
}

function findLocalBrowserExecutable() {
    const candidates = [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/usr/bin/google-chrome'
    ]
    for (const p of candidates) {
        if (p && fs.existsSync(p)) return p
    }
    return null
}

function loadAccountsFromFile(filePath) {
    if (!fs.existsSync(filePath)) {
        console.error(`❌ 找不到账号列表文件: ${filePath}`)
        console.error('请在项目根目录创建 accounts.txt，每行填写一个账号（格式：邮箱:密码）')
        process.exit(1)
    }

    const lines = fs.readFileSync(filePath, 'utf-8').split(/\r?\n/)
    const list = []
    for (const raw of lines) {
        const line = raw.trim()
        if (!line || line.startsWith('#')) continue
        const [credPart, proxyPart] = line.split('|')
        const colonIdx = credPart.indexOf(':')
        if (colonIdx <= 0) continue
        const email = credPart.slice(0, colonIdx).trim()
        const password = credPart.slice(colonIdx + 1).trim()
        const proxy = proxyPart ? proxyPart.trim() : null
        if (email && password) {
            list.push({ email, password, proxy })
        }
    }
    return list
}

function loadLocalProgress(outPath) {
    if (!fs.existsSync(outPath)) return {}
    try {
        return JSON.parse(fs.readFileSync(outPath, 'utf-8'))
    } catch {
        return {}
    }
}

function saveLocalProgress(outPath, data) {
    fs.writeFileSync(outPath, JSON.stringify(data, null, 2), 'utf-8')
}

async function fetchRemoteExistingEmails(apiUrl, apiKey) {
    try {
        const res = await axios.get(`${apiUrl}/api/accounts`, {
            headers: { Authorization: `Bearer ${apiKey}` },
            timeout: 15000
        })
        if (res.data?.status && Array.isArray(res.data.accounts)) {
            const validSet = new Set()
            for (const acc of res.data.accounts) {
                // 仅跳过已经有 refresh_token 且未过期的账号
                if (acc.hasRefreshToken && acc.expires && acc.expires * 1000 > Date.now()) {
                    validSet.add(acc.email)
                }
            }
            return validSet
        }
    } catch (e) {
        console.warn(`⚠️ 获取线上已有账号列表失败（将直接逐个导入）: ${e.message}`)
    }
    return new Set()
}

async function uploadSessionToServer(apiUrl, apiKey, sessionPayload) {
    const res = await axios.post(`${apiUrl}/api/accounts/import-session`, sessionPayload, {
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`
        },
        timeout: 20000
    })
    return res.data
}

async function harvestSingleAccount(browser, item, index, total) {
    const contextOptions = {
        viewport: { width: 1280, height: 800 },
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai'
    }
    if (item.proxy) {
        contextOptions.proxy = { server: item.proxy }
    }

    const context = await browser.newContext(contextOptions)
    // 抹除自动化特征，降低滑块难度
    await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
    })

    const page = await context.newPage()

    let capturedBxUa = null
    let capturedBxUmid = null
    let capturedTokens = null

    // 监听发往 auth.qwen.ai/api/v2/auths/signin 的请求头与响应体
    page.on('request', req => {
        if (req.url().includes('/api/v2/auths/signin') && req.method() === 'POST') {
            const h = req.headers()
            if (h['bx-ua']) capturedBxUa = h['bx-ua']
            if (h['bx-umidtoken']) capturedBxUmid = h['bx-umidtoken']
        }
    })

    page.on('response', async res => {
        if (res.url().includes('/api/v2/auths/signin') && res.request().method() === 'POST') {
            try {
                const json = await res.json()
                const payload = (json.data && typeof json.data === 'object') ? json.data : json
                if (payload && payload.access_token) {
                    capturedTokens = {
                        access_token: payload.access_token,
                        refresh_token: payload.refresh_token || null
                    }
                } else if (json.success === false) {
                    console.log(`   ⚠️ 登录响应提示: ${json.data?.code || ''} ${json.data?.details || JSON.stringify(json)}`)
                }
            } catch {
                // 忽略非 JSON 响应
            }
        }
    })

    try {
        console.log(`\n[${index}/${total}] 正在打开登录页: ${item.email}`)
        await page.goto('https://chat.qwen.ai/auth?action=signin', {
            waitUntil: 'domcontentloaded',
            timeout: 30000
        })

        // 等待并自动填充邮箱和密码框
        const emailInput = page.locator('input[type="email"], input[name="email"], input[placeholder*="邮箱"], input[placeholder*="Email"]').first()
        const passInput = page.locator('input[type="password"], input[name="password"]').first()

        await emailInput.waitFor({ state: 'visible', timeout: 20000 })
        await emailInput.fill(item.email)
        await page.waitForTimeout(300)
        await passInput.fill(item.password)
        await page.waitForTimeout(400)

        // 尝试自动点击登录按钮
        const submitBtn = page.locator('button[type="submit"], button:has-text("登录"), button:has-text("Sign in"), button:has-text("Log in")').first()
        if (await submitBtn.isVisible()) {
            await submitBtn.click()
        }

        console.log(`   👉 如果浏览器中弹出【滑块验证码】，请用鼠标手动滑动完成验证（最长等待 3 分钟）...`)

        // 轮询等待捕获到 access_token（最多等 180 秒）
        const deadline = Date.now() + 180 * 1000
        while (!capturedTokens && Date.now() < deadline) {
            await page.waitForTimeout(500)
        }

        if (!capturedTokens) {
            throw new Error('等待登录成功超时（180秒内未捕获到 access_token）')
        }

        // 稍等 1 秒让 Set-Cookie 写入浏览器上下文
        await page.waitForTimeout(1000)
        const cookies = await context.cookies(['https://chat.qwen.ai', 'https://auth.qwen.ai', 'https://qwen.ai'])
        const cookieMap = new Map()
        for (const c of cookies) {
            cookieMap.set(c.name, c.value)
        }
        if (capturedTokens.refresh_token) {
            cookieMap.set('refresh_token', capturedTokens.refresh_token)
        }
        const authCookies = Array.from(cookieMap.entries()).map(([k, v]) => `${k}=${v}`).join('; ')

        return {
            email: item.email,
            password: item.password,
            token: capturedTokens.access_token,
            refresh_token: capturedTokens.refresh_token,
            authCookies,
            bx_ua: capturedBxUa,
            bx_umidtoken: capturedBxUmid,
            proxy: item.proxy || null
        }
    } finally {
        await context.close()
    }
}

async function main() {
    const opts = parseCliArgs()
    if (!opts.key) {
        console.error('❌ 请通过 --key 参数指定你的 API_KEY（管理员密钥），例如：')
        console.error('   node scripts/browser-login-harvester.js --url https://qwen2-api-jet.vercel.app --key sk-123456')
        process.exit(1)
    }

    const executablePath = findLocalBrowserExecutable()
    if (!executablePath) {
        console.error('❌ 未在默认路径找到 Chrome 或 Edge 浏览器，请确认本机已安装 Chrome 或 Edge。')
        process.exit(1)
    }

    const accounts = loadAccountsFromFile(opts.file)
    console.log(`📋 共读取 ${accounts.length} 个账号，目标服务器: ${opts.url}`)
    console.log(`🌐 使用本地浏览器: ${executablePath}`)

    const remoteExisting = opts.skipExisting ? await fetchRemoteExistingEmails(opts.url, opts.key) : new Set()
    const localSaved = loadLocalProgress(opts.out)

    const browser = await chromium.launch({
        executablePath,
        headless: false, // 必须为 false，可视化窗口以便手动滑块
        args: ['--disable-blink-features=AutomationControlled']
    })

    let successCount = 0
    let failCount = 0

    try {
        for (let i = 0; i < accounts.length; i++) {
            const item = accounts[i]
            if (opts.skipExisting && remoteExisting.has(item.email)) {
                console.log(`[${i + 1}/${accounts.length}] ⏭️ 跳过已在线账号: ${item.email}`)
                continue
            }

            try {
                const sessionPayload = await harvestSingleAccount(browser, item, i + 1, accounts.length)
                localSaved[item.email] = { ...sessionPayload, harvestedAt: new Date().toISOString() }
                saveLocalProgress(opts.out, localSaved)

                const uploadRes = await uploadSessionToServer(opts.url, opts.key, sessionPayload)
                if (uploadRes.status) {
                    successCount++
                    console.log(`   ✅ [${i + 1}/${accounts.length}] ${item.email} 采集并同步到线上 Redis 成功！`)
                } else {
                    failCount++
                    console.error(`   ❌ 上传线上失败 (${item.email}): ${uploadRes.message}`)
                }
            } catch (err) {
                failCount++
                console.error(`   ❌ [${i + 1}/${accounts.length}] ${item.email} 失败: ${err.message}`)
            }
        }
    } finally {
        await browser.close()
    }

    console.log(`\n🎉 全部处理完成！本次成功同步: ${successCount} 个，失败: ${failCount} 个`)
    console.log(`💾 本地备份文件已保存至: ${opts.out}`)
}

main().catch(err => {
    console.error('程序运行异常:', err)
    process.exit(1)
})