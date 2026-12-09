#!/usr/bin/env node
/**
 * 文末负载测试（零依赖，直接走 Chrome DevTools Protocol）。
 *
 * 场景：
 * - Chromium 6 倍 CPU 降速（Emulation.setCPUThrottleRate rate=6）
 * - 预置 12000 条已归档清管记录（独立 localStorage 键，不污染交接热路径）
 * - 五份彼此独立的试验档，每份把四条互不争用的已确认施工日志
 *   批量提交给同一张待确认交接单，再办确认
 * - 测量「按下确认记录」到「浏览器开始执行下一次计时回调」的间隔，
 *   五次中位数必须 ≤ 75 ms
 * - 每次刷新仍查得到实际接下的四条施工；清管归档保留原数
 *
 * 用法：node tests/load/load-test.mjs [baseUrl]
 * 默认 baseUrl=http://127.0.0.1:4173（vite preview 端口）
 */

const BASE_URL = process.argv[2] || 'http://127.0.0.1:4173'
const CPU_THROTTLE_RATE = 6
const PIGGING_ARCHIVE_COUNT = 12000
const TRIALS = 5
const LOGS_PER_TRIAL = 4
const MEDIAN_LIMIT_MS = 75

import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 浏览器刚退出时文件句柄可能还没释放，删目录做几次重试。
function removeProfile(dir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return }
    catch { const deadline = Date.now() + 200; while (Date.now() < deadline) { /* spin */ } }
  }
}

function launchChromium() {
  const profileDir = mkdtempSync(join(tmpdir(), 'patrol-cdp-'))
  const port = 9222 + Math.floor(Math.random() * 200)
  const args = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--about:blank',
  ]
  const bin =
    process.env.CHROMIUM_BIN ||
    (process.env.CHROME_CFT_BIN ? process.env.CHROME_CFT_BIN : 'chromium')
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  child.on('exit', () => removeProfile(profileDir))
  return { child, port, profileDir }
}

async function getWebSocketUrl(port) {
  const deadline = Date.now() + 15000
  let lastError
  while (Date.now() < deadline) {
    try {
      // 取页面级 target 的 WebSocket，Emulation/Page/Runtime 等域才完整可用。
      const response = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (response.ok) {
        const targets = await response.json()
        const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl)
        if (page) return { wsUrl: page.webSocketDebuggerUrl, targetId: page.id }
      }
    } catch (error) {
      lastError = error
    }
    await sleep(150)
  }
  throw new Error(`连不上 CDP 端口 ${port}: ${lastError?.message || 'timeout'}`)
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.nextId = 1
    this.pending = new Map()
    this.events = []
    this.sessionId = null
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true })
      this.ws.addEventListener('error', (event) => reject(new Error(`WebSocket 错误: ${event.message || 'unknown'}`)), { once: true })
    })
    this.ws.addEventListener('message', (event) => this.onMessage(event))
    // 直连页面级 target，无需再 attach；sessionId 留空即可。
    this.sessionId = null
    // 探测当前 Chrome 支持的 CPU 降速指令。
    this.cpuMethod = await this.detectCpuThrottleMethod()
  }

  async detectCpuThrottleMethod() {
    // 标准命令是 Emulation.setCPUThrottlingRate（rate=2 即 2 倍降速）；
    // 兼容个别构建里的旧名 setCPUThrottleRate。
    for (const method of ['Emulation.setCPUThrottlingRate', 'Emulation.setCPUThrottleRate']) {
      try {
        await this.send(method, { rate: 1 })
        return method
      } catch {
        // 试下一个候选
      }
    }
    return null
  }

  async setCpuThrottle(rate) {
    if (!this.cpuMethod) {
      throw new Error(
        '当前浏览器不支持 Emulation.setCPUThrottlingRate，无法设置 6 倍 CPU 降速。' +
          '请用完整的 Chrome/Chromium（或设 CHROMIUM_BIN 指向 Chrome for Testing）。',
      )
    }
    await this.send(this.cpuMethod, { rate })
  }

  onMessage(event) {
    const message = JSON.parse(event.data)
    if (message.id && this.pending.has(message.id)) {
      const { resolve, reject } = this.pending.get(message.id)
      this.pending.delete(message.id)
      if (message.error) reject(new Error(`${message.error.message}${message.error.data ? `: ${message.error.data}` : ''}`))
      else resolve(message.result)
      return
    }
    if (message.method) this.events.push(message)
  }

  send(method, params = {}) {
    const id = this.nextId++
    const payload = { id, method, params }
    if (this.sessionId) payload.sessionId = this.sessionId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify(payload))
    })
  }

  async eval(expression, awaitPromise = true) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    })
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text
      throw new Error(`页面脚本异常: ${description}`)
    }
    return result.result.value
  }

  async navigate(url) {
    await this.send('Page.enable')
    await this.send('Page.navigate', { url })
    // 等 load 事件
    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      const ready = await this.eval('document.readyState').catch(() => null)
      if (ready === 'complete') break
      await sleep(100)
    }
    // 等 Vue 应用与测试 API 就绪
    const apiReady = await this.eval(`(async () => {
      const until = Date.now() + 10000
      while (Date.now() < until) {
        if (window.pipelinePatrol) return true
        await new Promise(r => setTimeout(r, 50))
      }
      return false
    })()`)
    if (!apiReady) throw new Error('页面测试 API 未就绪')
  }

  close() {
    try {
      this.ws.close()
    } catch {
      /* ignore */
    }
  }
}

// 在页面上下文里执行的整段试验编排，返回结构化结果。
// 刷新后校验四条施工都已实际接下，且清管归档原数保留。
const PAGE_VERIFY = `(async (expectedPigging, expectedCount) => {
  const api = window.pipelinePatrol
  const pigging = api.getPiggingCount()
  const batches = api.listBatches()
  const taken = batches.flatMap(b => b.items).filter(i => i.taken)
  const receivers = [...new Set(taken.map(i => i.receiver))]
  return {
    pigging,
    piggingOk: pigging === expectedPigging,
    takenCount: taken.length,
    takenOk: taken.length === expectedCount,
    constructionNos: taken.map(i => i.constructionNo).sort(),
    receivers,
  }
})`

async function seedPiggingArchive(client) {
  await client.eval(`window.pipelinePatrol.seedPiggingArchive(${PIGGING_ARCHIVE_COUNT})`)
  const count = await client.eval('window.pipelinePatrol.getPiggingCount()')
  if (count !== PIGGING_ARCHIVE_COUNT) {
    throw new Error(`清管归档播种失败：期望 ${PIGGING_ARCHIVE_COUNT}，实际 ${count}`)
  }
}

// 通过真实界面与页面 API 完成一个试验档：
// 建 4 条已确认日志、1 张待确认交接单、批量提交、点确认并计时。
async function runTrialThroughUi(client, trialIndex) {
  const tag = `T${trialIndex + 1}`

  // 每份试验档彼此独立：只清承包商日志、班组交接与交班批次，清管归档保持不动。
  await client.eval(`(async () => {
    const api = window.pipelinePatrol
    localStorage.removeItem(api.storageKeyFor('contractor'))
    localStorage.removeItem(api.storageKeyFor('turnover'))
    localStorage.removeItem('pipeline-patrol:handover-batches')
  })()`)

  await client.navigate(`${BASE_URL}/contractor`)

  // 登记 4 条承包商日志并经「提交确认 → 确认记录」流转到已确认
  await client.eval(`(async () => {
    const api = window.pipelinePatrol
    for (let i = 1; i <= ${LOGS_PER_TRIAL}; i += 1) {
      const regNo = '${tag}-SG-' + i
      const created = api.createEntry('contractor', {
        承包商名称: '负载试验承包商',
        工作内容: '独立试验施工 ' + regNo,
        施工日期: '2026-12-09',
        登记编号: regNo,
        负责人: '值班员',
        生效版本: 'v1',
        附注: regNo,
      })
      if (!created.ok) throw new Error(created.message)
      const id = Number(api.listEntries('contractor').at(-1).id)
      const submit = api.runAction('contractor', id, '提交确认')
      if (!submit.ok) throw new Error(submit.message)
      const confirmed = api.runAction('contractor', id, '确认记录')
      if (!confirmed.ok) throw new Error(confirmed.message)
    }
  })()`)

  // 建 1 张待确认交接单
  await client.navigate(`${BASE_URL}/turnover`)
  const turnoverId = await client.eval(`(async () => {
    const api = window.pipelinePatrol
    const created = api.createEntry('turnover', {
      交班人员: '夜班值班员',
      接班人员: '负载试验接班人 ${tag}',
      交接地点: '北站中控室',
      登记编号: '${tag}-JJ-01',
      负责人: '夜班值班员',
      生效版本: 'v1',
      附注: '${tag}',
    })
    if (!created.ok) throw new Error(created.message)
    const id = Number(api.listEntries('turnover').at(-1).id)
    const submitted = api.runAction('turnover', id, '提交确认')
    if (!submitted.ok) throw new Error(submitted.message)
    return id
  })()`)

  // 四条互不争用的已确认日志批量提交给同一张待确认交接单
  await client.navigate(`${BASE_URL}/contractor`)
  await client.eval(`(async () => {
    const api = window.pipelinePatrol
    const rows = api.listEntries('contractor')
      .filter(r => String(r['登记编号']).startsWith('${tag}-SG-'))
    if (rows.length !== ${LOGS_PER_TRIAL}) throw new Error('试验日志数量不符: ' + rows.length)
    const outcome = api.submitHandover(rows.map(r => Number(r.id)), ${turnoverId})
    if (!outcome.ok) throw new Error(outcome.message)
    if (outcome.accepted.length !== ${LOGS_PER_TRIAL}) throw new Error('批量提交条数不符')
  })()`)

  // 重新进入交接页，确保界面反映待确认清单后再按真实按钮
  await client.navigate(`${BASE_URL}/turnover`)

  // 计时：按下确认记录 → 浏览器开始执行下一次 setTimeout 回调。
  // 两个时刻都在页面内用 performance.now() 取，规避 CDP 往返噪声。
  const timing = await client.eval(`(async () => {
    const testid = 'action-${turnoverId}-确认记录'
    const button = document.querySelector('[data-testid="' + testid + '"]')
    if (!button) throw new Error('找不到确认记录按钮: ' + testid)
    let clickStartedAt = 0
    const intervalMs = await new Promise((resolve) => {
      setTimeout(() => {
        resolve(performance.now() - clickStartedAt)
      }, 0)
      clickStartedAt = performance.now()
      button.click()
    })
    // 等 Vue 刷新与持久化落盘
    await new Promise(r => setTimeout(r, 300))
    const row = document.querySelector('[data-testid="row-${turnoverId}"]')
    const status = row ? row.getAttribute('data-status') : null
    return { intervalMs, status }
  })()`)

  if (timing.status !== '已确认') {
    throw new Error(`试验档 ${tag} 确认后状态应为已确认，实际 ${timing.status}`)
  }
  return timing.intervalMs
}

async function refreshAndVerify(client, trialIndex) {
  await client.navigate(`${BASE_URL}/turnover`)
  return client.eval(`${PAGE_VERIFY}(${PIGGING_ARCHIVE_COUNT}, ${LOGS_PER_TRIAL})`)
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// 预热轮：完整走一遍「建日志→建交接单→批量提交→确认」，不计时，
// 目的是触发相关模块的首次编译/解析，避免冷启动污染五次正式计时。
async function warmupCycle(client) {
  const tag = 'WARMUP'
  await client.eval(`(async () => {
    const api = window.pipelinePatrol
    localStorage.removeItem(api.storageKeyFor('contractor'))
    localStorage.removeItem(api.storageKeyFor('turnover'))
    localStorage.removeItem('pipeline-patrol:handover-batches')
  })()`)
  await client.navigate(`${BASE_URL}/contractor`)
  await client.eval(`(async () => {
    const api = window.pipelinePatrol
    for (let i = 1; i <= ${LOGS_PER_TRIAL}; i += 1) {
      const regNo = '${tag}-SG-' + i
      api.createEntry('contractor', {
        承包商名称: '预热承包商', 工作内容: regNo, 施工日期: '2026-12-09',
        登记编号: regNo, 负责人: '值班员', 生效版本: 'v1', 附注: regNo,
      })
      const id = Number(api.listEntries('contractor').at(-1).id)
      api.runAction('contractor', id, '提交确认')
      api.runAction('contractor', id, '确认记录')
    }
  })()`)
  await client.navigate(`${BASE_URL}/turnover`)
  const turnoverId = await client.eval(`(async () => {
    const api = window.pipelinePatrol
    api.createEntry('turnover', {
      交班人员: '夜班值班员', 接班人员: '预热接班人', 交接地点: '北站中控室',
      登记编号: '${tag}-JJ', 负责人: '夜班值班员', 生效版本: 'v1', 附注: '${tag}',
    })
    const id = Number(api.listEntries('turnover').at(-1).id)
    api.runAction('turnover', id, '提交确认')
    return id
  })()`)
  await client.navigate(`${BASE_URL}/contractor`)
  await client.eval(`(async () => {
    const api = window.pipelinePatrol
    const rows = api.listEntries('contractor').filter(r => String(r['登记编号']).startsWith('${tag}-SG-'))
    const outcome = api.submitHandover(rows.map(r => Number(r.id)), ${turnoverId})
    if (!outcome.ok) throw new Error('预热批量提交失败：' + outcome.message)
  })()`)
  await client.navigate(`${BASE_URL}/turnover`)
  await client.eval(`(async () => {
    const btn = document.querySelector('[data-testid="action-${turnoverId}-确认记录"]')
    if (!btn) throw new Error('预热找不到确认按钮')
    btn.click()
    await new Promise(r => setTimeout(r, 300))
  })()`)
}

async function main() {
  const { child, port, profileDir } = launchChromium()
  const exitHandler = () => {
    try { child.kill('SIGTERM') } catch { /* ignore */ }
    removeProfile(profileDir)
  }
  process.on('exit', exitHandler)
  process.on('SIGINT', () => { exitHandler(); process.exit(130) })

  try {
    const { wsUrl } = await getWebSocketUrl(port)
    const client = new CdpClient(wsUrl)
    await client.connect()
    await client.send('Runtime.enable')
    await client.send('Page.enable')
    // 6 倍 CPU 降速
    await client.setCpuThrottle(CPU_THROTTLE_RATE)
    console.log(`✓ CPU 降速方式：${client.cpuMethod}（rate=${CPU_THROTTLE_RATE}）`)

    await client.navigate(BASE_URL)
    await seedPiggingArchive(client)
    console.log(`✓ 已播种 ${PIGGING_ARCHIVE_COUNT} 条已归档清管记录，CPU 降速 ${CPU_THROTTLE_RATE}x`)

    // 预热：先完整跑一轮提交+确认（不计入五次计时），把模块编译/首次解析的冷启动开销排除掉。
    await warmupCycle(client)
    console.log('✓ 预热完成，开始五次正式计时试验档')

    const intervals = []
    const verifications = []
    for (let trial = 0; trial < TRIALS; trial += 1) {
      const interval = await runTrialThroughUi(client, trial)
      intervals.push(interval)
      const verify = await refreshAndVerify(client, trial)
      verifications.push(verify)
      console.log(
        `  试验档 ${trial + 1}: 确认记录→下次计时回调 ${interval.toFixed(2)} ms | ` +
        `刷新后接下 ${verify.takenCount} 条（${verify.takenOk ? 'OK' : 'FAIL'}）| ` +
        `清管 ${verify.pigging}（${verify.piggingOk ? 'OK' : 'FAIL'}）`,
      )
      if (!verify.takenOk || !verify.piggingOk) {
        throw new Error(`试验档 ${trial + 1} 刷新校验失败：${JSON.stringify(verify)}`)
      }
    }

    const med = median(intervals)
    console.log('\n========== 负载测试结果 ==========')
    console.log(`五次间隔（ms）: ${intervals.map((v) => v.toFixed(2)).join(', ')}`)
    console.log(`中位数: ${med.toFixed(2)} ms（阈值 ${MEDIAN_LIMIT_MS} ms）`)
    const allTaken = verifications.every((v) => v.takenOk && v.takenCount === LOGS_PER_TRIAL)
    const piggingKept = verifications.every((v) => v.piggingOk)
    console.log(`每次刷新实际接下四条施工: ${allTaken ? '通过' : '不通过'}`)
    console.log(`清管归档保留 ${PIGGING_ARCHIVE_COUNT} 条: ${piggingKept ? '通过' : '不通过'}`)
    const pass = med <= MEDIAN_LIMIT_MS && allTaken && piggingKept
    console.log(`总体结论: ${pass ? '通过 ✅' : '不通过 ❌'}`)
    client.close()
    process.exitCode = pass ? 0 : 1
  } finally {
    exitHandler()
  }
}

main().catch((error) => {
  console.error('负载测试执行失败：', error)
  process.exit(1)
})
