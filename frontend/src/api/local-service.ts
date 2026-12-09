import { MODULE_BY_KEY } from '@/data/modules'
import { allRows, listRows, resetRows, saveRows } from '@/data/local-store'
import {
  listBatches,
  nextBatchId,
  nextItemId,
  resetBatches,
  saveBatches,
} from '@/data/handover-store'
import type { ActionResult, EntryRow, ModuleMeta, OverviewResult, PageResult } from '@/data/types'
import { domainFor } from '@/domain'
import {
  contractorHandovers,
  planBatchSubmit,
  planConfirmTurnover,
  planWithdrawTurnover,
  turnoverItems,
  type BatchSubmitOutcome,
  type ConfirmationItemView,
  type ConfirmTurnoverOutcome,
  type HandoverBatch,
  type HandoverItem,
} from '@/domain/handover'

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

export function listEntries(key: string, filters: Record<string, string> = {}): PageResult {
  const matched = filterRows(listRows(key), filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

export function createEntry(key: string, values: Record<string, string>): ActionResult {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) {
    return { ok: false, message: `缺少必填字段：${missing.join('、')}` }
  }
  const rows = listRows(key)
  const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
  const entry: EntryRow = {
    id,
    ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
    status: meta.statuses[0],
    pending: true,
    abnormal: false,
  }
  saveRows(key, [...rows, entry])
  return { ok: true, message: `${meta.entity}已登记` }
}

export function runAction(key: string, id: number, action: string): ActionResult {
  // 班组交接的确认/撤回要联动施工接续的互斥裁决，走专门链路。
  if (key === 'turnover' && (action === '确认记录' || action === '撤回记录')) {
    return action === '确认记录' ? confirmTurnover(id) : withdrawTurnover(id)
  }
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) {
    return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  }
  const rows = listRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }
  }
  const hold = meta.hold
  if (hold && action === hold.action) {
    const link = rows[index][hold.match_field]
    if (!link || listRows(hold.source).some(row => row[hold.match_field] === link && row.status === hold.source_status)) {
      return { ok: false, message: hold.message }
    }
  }
  const lastStatus = meta.statuses[meta.statuses.length - 1]
  const updated: EntryRow = {
    ...rows[index],
    status: target,
    pending: target !== lastStatus && target !== '已确认',
    abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
  }
  const next = [...rows]
  next[index] = updated
  saveRows(key, next)
  return { ok: true, message: `${meta.entity}已${action}，当前状态「${target}」` }
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  if (key === 'turnover' || key === 'contractor') {
    resetBatches()
  }
  return listEntries(key)
}

/**
 * 承包商日志批量交班：值班员勾选若干条已确认、当班未做完的施工日志，
 * 一次提交到指定的待确认交接单。撤回的日志不能提交。
 */
export function submitContractorHandover(
  contractorIds: number[],
  turnoverId: number,
): BatchSubmitOutcome {
  const contractorRows = listRows('contractor')
  const turnoverRows = listRows('turnover')
  const batches = listBatches()
  const outcome = planBatchSubmit(
    { contractorIds, turnoverId: Number(turnoverId) },
    contractorRows,
    turnoverRows,
    batches,
    nextItemId(batches),
    nextBatchId(batches),
    new Date().toISOString(),
  )
  if (outcome.ok && outcome.batch) {
    saveBatches([...batches, outcome.batch])
  }
  return outcome
}

/** 接班员确认交接单：同一项施工的接续互斥，重复交接只生效一次。 */
export function confirmTurnover(turnoverId: number): ConfirmTurnoverOutcome & ActionResult {
  const turnoverRows = listRows('turnover')
  const batches = listBatches()
  // 纯函数会就地修改批次条目，先克隆避免失败路径污染内存态。
  const working = JSON.parse(JSON.stringify(batches)) as HandoverBatch[]
  const outcome = planConfirmTurnover(turnoverId, turnoverRows, working)
  const index = turnoverRows.findIndex((row) => Number(row.id) === Number(turnoverId))
  if (index < 0) {
    return { ...outcome, ok: false, message: outcome.message }
  }
  if (outcome.taken.length === 0 && outcome.blocked.length > 0) {
    // 全部争用：交接单维持待确认，施工没有实际交给接班人。
    saveBatches(working)
    return { ...outcome, ok: false }
  }
  if (!outcome.ok) {
    return { ...outcome, ok: false }
  }
  saveBatches(working)
  const updated: EntryRow = {
    ...turnoverRows[index],
    status: '已确认',
    pending: false,
    abnormal: false,
  }
  const next = [...turnoverRows]
  next[index] = updated
  saveRows('turnover', next)
  return { ...outcome, ok: true }
}

/** 撤回已提出接续、尚未确认的交接单，释放其待接续占用。 */
export function withdrawTurnover(turnoverId: number): ActionResult {
  const turnoverRows = listRows('turnover')
  const batches = listBatches()
  const working = JSON.parse(JSON.stringify(batches)) as HandoverBatch[]
  const outcome = planWithdrawTurnover(turnoverId, turnoverRows, working)
  if (!outcome.ok) {
    return { ok: false, message: outcome.message }
  }
  saveBatches(working)
  const index = turnoverRows.findIndex((row) => Number(row.id) === Number(turnoverId))
  const updated: EntryRow = {
    ...turnoverRows[index],
    status: '已撤回',
    pending: false,
    abnormal: true,
  }
  const next = [...turnoverRows]
  next[index] = updated
  saveRows('turnover', next)
  return { ok: true, message: outcome.message }
}

/** 打开交接单核对：施工编号、接续状态、争用说明与实际接班人。 */
export function getTurnoverHandoverItems(turnoverId: number): ConfirmationItemView[] {
  return turnoverItems(turnoverId, listBatches())
}

/** 某条承包商日志的全部交班去向。 */
export function getContractorHandovers(contractorId: number): HandoverItem[] {
  return contractorHandovers(contractorId, listBatches())
}

/** 可作为批量交班目标的交接单：仅「待确认」的交接单接收施工。 */
export function handoverTargetTurnovers(): EntryRow[] {
  return listRows('turnover').filter((row) => row.status === '待确认')
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push([row.id, ...meta.fields.map((field) => row[field] ?? ''), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `﻿${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}


export function getOverview() {
  const all = allRows()
  const segments = all['segment'] || []
  const findings = all['finding'] || []
  const repairs = all['repair'] || []
  const pendingFindings = findings.filter(f => f.pending).length
  const pendingRepairs = repairs.filter(r => r.pending).length
  return {
    totalSegments: segments.length,
    confirmedSegments: segments.filter(s => s.status === '已确认').length,
    pendingFindings,
    pendingRepairs,
  }
}
