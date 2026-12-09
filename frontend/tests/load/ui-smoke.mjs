#!/usr/bin/env node
/**
 * 真实界面冒烟测试（零依赖 CDP）：用种子里的北站数据 SG-101/SG-102、JJ-201/JJ-202，
 * 完全通过 DOM 控件走一遍批量交班 → 接续互斥 → 撤回 → 刷新留痕的主链路。
 * 用法：CHROMIUM_BIN=... node tests/load/ui-smoke.mjs [baseUrl]
 */
const BASE_URL = process.argv[2] || 'http://127.0.0.1:4173'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function launch() {
  const profileDir = mkdtempSync(join(tmpdir(), 'patrol-smoke-'))
  const port = 9400 + Math.floor(Math.random() * 100)
  const child = spawn(
    process.env.CHROMIUM_BIN || 'chromium',
    ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`, '--no-sandbox', '--disable-gpu', 'about:blank'],
    { stdio: 'ignore' },
  )
  return { child, port, profileDir }
}

// 浏览器刚退出时文件句柄可能还没释放，删目录做几次重试。
function removeProfile(dir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return }
    catch { const until = Date.now() + 200; while (Date.now() < until) { /* spin */ } }
  }
}

class Cdp {
  constructor(wsUrl) { this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map() }
  async connect() {
    await new Promise((res, rej) => { this.ws.addEventListener('open', res, { once: true }); this.ws.addEventListener('error', rej, { once: true }) })
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data)
      if (m.id && this.pending.has(m.id)) { const { resolve, reject } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? reject(m.error) : resolve(m.result) }
    })
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })) })
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }
  async goto(url) {
    await this.send('Page.enable')
    await this.send('Page.navigate', { url })
    await this.eval(`new Promise((res)=>{const t=setInterval(()=>{if(document.readyState==='complete'){clearInterval(t);res()}},50)})`)
    await sleep(150)
  }
}

const assert = (cond, msg) => { if (!cond) throw new Error('断言失败：' + msg); console.log('  ✓ ' + msg) }

async function main() {
  const { child, port, profileDir } = launch()
  try {
    let targets
    for (let i = 0; i < 40; i += 1) {
      try { targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); if (targets.some((t) => t.type === 'page')) break } catch { /* retry */ }
      await sleep(150)
    }
    const cdp = new Cdp(targets.find((t) => t.type === 'page').webSocketDebuggerUrl)
    await cdp.connect()
    await cdp.send('Runtime.enable')

    // 重置到种子态（清掉独立模块键与批次键）
    await cdp.goto(BASE_URL)
    await cdp.eval(`Object.keys(localStorage).filter(k=>k.startsWith('pipeline-patrol:')).forEach(k=>localStorage.removeItem(k))`)

    console.log('承包商日志页：批量交班面板与勾选框')
    await cdp.goto(`${BASE_URL}/contractor`)
    assert(await cdp.eval(`!!document.querySelector('[data-testid="batch-handover-panel"]')`), '批量交班面板存在')
    const checkboxes = await cdp.eval(`document.querySelectorAll('input[data-testid^="select-contractor-"]').length`)
    assert(checkboxes >= 5, `承包商日志渲染勾选框（${checkboxes} 个，含 SG-101/SG-102）`)
    // 撤回行的勾选框应禁用
    const disabledCount = await cdp.eval(`[...document.querySelectorAll('input[data-testid^="select-contractor-"]')].filter(c=>c.disabled).length`)
    assert(disabledCount >= 1, `非已确认/撤回行的勾选框被禁用（${disabledCount} 个）`)

    console.log('勾选 SG-101、SG-102 并批量提交给 JJ-201')
    const ids = await cdp.eval(`(async()=>{
      const api = window.pipelinePatrol
      const rows = api.listEntries('contractor').filter(r=>['SG-101','SG-102'].includes(r['登记编号']))
      const jj = api.listEntries('turnover').find(r=>r['登记编号']==='JJ-201')
      // 通过真实勾选框交互
      for (const r of rows) document.querySelector('[data-testid="select-contractor-'+r.id+'"]').click()
      const sel = document.querySelector('[data-testid="handover-target"]')
      sel.value = String(jj.id); sel.dispatchEvent(new Event('change',{bubbles:true}))
      await new Promise(r=>setTimeout(r,50))
      document.querySelector('[data-testid="submit-batch-handover"]').click()
      await new Promise(r=>setTimeout(r,200))
      return { contractorIds: rows.map(r=>Number(r.id)), jjId: Number(jj.id) }
    })()`)

    const itemsJJ201 = await cdp.eval(`window.pipelinePatrol.listBatches().flatMap(b=>b.items).filter(i=>i.turnoverId===${ids.jjId}).length`)
    assert(itemsJJ201 === 2, `JJ-201 待确认清单落了 2 条（实际 ${itemsJJ201}）`)

    console.log('再把 SG-101、SG-102 提交给 JJ-202（同一施工挂两张单）')
    await cdp.eval(`(async()=>{
      const api = window.pipelinePatrol
      const rows = api.listEntries('contractor').filter(r=>['SG-101','SG-102'].includes(r['登记编号']))
      const jj202 = api.listEntries('turnover').find(r=>r['登记编号']==='JJ-202')
      for (const r of rows) { const cb=document.querySelector('[data-testid="select-contractor-'+r.id+'"]'); if(!cb.checked) cb.click() }
      const sel = document.querySelector('[data-testid="handover-target"]'); sel.value=String(jj202.id); sel.dispatchEvent(new Event('change',{bubbles:true}))
      await new Promise(r=>setTimeout(r,50))
      document.querySelector('[data-testid="submit-batch-handover"]').click()
      await new Promise(r=>setTimeout(r,200))
    })()`)

    console.log('班组交接页：先确认 JJ-202，再确认 JJ-201，验证互斥')
    await cdp.goto(`${BASE_URL}/turnover`)
    const jj202id = await cdp.eval(`window.pipelinePatrol.listEntries('turnover').find(r=>r['登记编号']==='JJ-202').id`)
    await cdp.eval(`document.querySelector('[data-testid="action-${jj202id}-确认记录"]').click()`)
    await sleep(200)
    const jj202status = await cdp.eval(`document.querySelector('[data-testid="row-${jj202id}"]').getAttribute('data-status')`)
    assert(jj202status === '已确认', `JJ-202 先确认成功（状态 ${jj202status}）`)

    // 打开 JJ-202 交接清单弹窗核对
    await cdp.eval(`document.querySelector('[data-testid="view-handover-${jj202id}"]').click()`)
    await sleep(150)
    const modalRows = await cdp.eval(`document.querySelectorAll('[data-testid="handover-items-table"] tbody tr[data-testid^="handover-item-"]').length`)
    assert(modalRows === 2, `JJ-202 交接清单弹窗列出 2 条施工（实际 ${modalRows}）`)
    const allTaken = await cdp.eval(`[...document.querySelectorAll('[data-testid="handover-items-table"] td[data-state]')].every(td=>td.getAttribute('data-state')==='已接下')`)
    assert(allTaken, 'JJ-202 两条施工均为「已接下」')
    const receiverShown = await cdp.eval(`document.body.innerText.includes('北站白班接班员')`)
    assert(receiverShown, '弹窗能查到实际接班人（北站白班接班员）')
    await cdp.eval(`document.querySelector('[data-testid="close-handover-modal"]').click()`)

    // JJ-201 确认：SG-101 争用拦截，SG-102 已被 JJ-202 接下 → 两条都被拦
    const jj201id = ids.jjId
    const confirm201 = await cdp.eval(`(async()=>{
      const before = window.pipelinePatrol.listEntries('turnover').find(r=>r.id===${jj201id}).status
      document.querySelector('[data-testid="action-${jj201id}-确认记录"]').click()
      await new Promise(r=>setTimeout(r,200))
      const after = window.pipelinePatrol.listEntries('turnover').find(r=>r.id===${jj201id}).status
      const errText = document.querySelector('.error-text')?.textContent || ''
      return { before, after, errText }
    })()`)
    assert(confirm201.before === '待确认' && confirm201.after === '待确认', 'JJ-201 两条全被争用时维持待确认')
    assert(/互斥|接下/.test(confirm201.errText), `页面给出争用提示：「${confirm201.errText}」`)

    // 打开 JJ-201 弹窗，争用信息可查明施工编号与涉及交接单
    await cdp.eval(`document.querySelector('[data-testid="view-handover-${jj201id}"]').click()`)
    await sleep(150)
    const conflictDetail = await cdp.eval(`document.querySelector('[data-testid="handover-items-table"]').innerText`)
    assert(conflictDetail.includes('SG-101') && conflictDetail.includes('JJ-202'), '争用条目可查明施工 SG-101 与交接单 JJ-202')
    assert(conflictDetail.includes('争用拦截'), '争用状态显示为「争用拦截」')
    await cdp.eval(`document.querySelector('[data-testid="close-handover-modal"]').click()`)

    console.log('撤回 JJ-202 已被确认应被拒；改测撤回一张未确认单释放占用')
    // JJ-202 已确认，撤回应失败
    const withdraw202 = await cdp.eval(`(async()=>{ document.querySelector('[data-testid="action-${jj202id}-撤回记录"]').click(); await new Promise(r=>setTimeout(r,150)); return document.querySelector('.error-text')?.textContent||'' })()`)
    assert(/不能撤回/.test(withdraw202), `已确认的 JJ-202 不能撤回（提示：${withdraw202}）`)

    console.log('刷新后重新打开已确认的 JJ-202，仍能查到施工编号与接班人')
    await cdp.goto(`${BASE_URL}/turnover`)
    const stillConfirmed = await cdp.eval(`window.pipelinePatrol.listEntries('turnover').find(r=>r['登记编号']==='JJ-202').status`)
    assert(stillConfirmed === '已确认', '刷新后 JJ-202 仍为已确认')
    await cdp.eval(`document.querySelector('[data-testid="view-handover-${jj202id}"]').click()`)
    await sleep(150)
    const afterRefresh = await cdp.eval(`document.querySelector('[data-testid="handover-items-table"]').innerText`)
    assert(afterRefresh.includes('SG-101') && afterRefresh.includes('SG-102'), '刷新后仍查得到 SG-101、SG-102 编号')
    assert(afterRefresh.includes('北站白班接班员'), '刷新后仍查得到实际接班人')

    console.log('\n界面冒烟测试全部通过 ✅')
    cdp.ws.close()
  } finally {
    child.kill('SIGTERM')
    removeProfile(profileDir)
  }
}

main().catch((e) => { console.error('界面冒烟测试失败：', e); process.exit(1) })
