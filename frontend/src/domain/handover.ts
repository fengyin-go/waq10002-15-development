import type { EntryRow } from '@/data/types'

// 承包商日志批量交班：批次、条目与接续互斥的纯业务规则。
// 持久化由 data/handover-store 负责，本文件只做状态计算，方便单测与负载验证。

export const CONTRACTOR_MODULE = 'contractor'
export const TURNOVER_MODULE = 'turnover'
export const CONFIRMED = '已确认'
export const WITHDRAWN = '已撤回'

/** 单条施工日志在某张交接单里的接续记录。 */
export type HandoverItem = {
  id: number
  /** 承包商日志记录 id。 */
  contractorId: number
  /** 施工编号，取承包商日志的「登记编号」。 */
  constructionNo: string
  /** 指向的班组交接单 id。 */
  turnoverId: number
  /** 交接单的登记编号，便于争用时直接报出涉及哪张单。 */
  turnoverNo: string
  submittedAt: string
  /** 接班员确认交接单后是否实际接下。 */
  taken: boolean
  /** 确认交接单时该条被争用拦下的说明；空字符串表示无争用。 */
  conflict: string
  /** 实际接班人，取自交接单的「接班人员」，确认接下时写入。 */
  receiver: string
}

/** 一次批量提交形成一个批次，挂在指定交接单下。 */
export type HandoverBatch = {
  id: number
  turnoverId: number
  turnoverNo: string
  submittedAt: string
  items: HandoverItem[]
}

export type BatchSubmitInput = {
  contractorIds: number[]
  turnoverId: number
}

export type RejectedItem = {
  contractorId: number
  constructionNo: string
  reason: string
}

export type BatchSubmitOutcome = {
  ok: boolean
  message: string
  accepted: HandoverItem[]
  rejected: RejectedItem[]
  batch: HandoverBatch | null
}

export type ConfirmationItemView = HandoverItem & {
  /** 该条当前在交接单里的展示状态。 */
  state: '待接续' | '已接下' | '争用拦截'
}

export type ConfirmTurnoverOutcome = {
  ok: boolean
  message: string
  /** 本次确认实际接下的条目。 */
  taken: HandoverItem[]
  /** 被互斥规则拦下的条目（同一项施工已被别的交接单接下）。 */
  blocked: HandoverItem[]
}

function constructionNoOf(row: EntryRow): string {
  return String(row['登记编号'] ?? '').trim()
}

/** 值班员勾选的日志能否进入批量交班：必须是已确认、且未被撤回的当班施工。 */
export function eligibleContractorRow(row: EntryRow): boolean {
  return row.status === CONFIRMED && !row.abnormal
}

/** 同一批次内对同一项施工去重，避免一次提交里重复勾选。 */
function dedupeInputs(ids: number[]): number[] {
  const seen = new Set<number>()
  const result: number[] = []
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id)
      result.push(id)
    }
  }
  return result
}

/**
 * 批量提交：校验通过的条目落进交接单的待确认清单；撤回的日志不能提交。
 * 提交阶段允许同一项施工同时挂在多张未确认交接单上，互斥留到确认接续时裁决。
 */
export function planBatchSubmit(
  input: BatchSubmitInput,
  contractorRows: EntryRow[],
  turnoverRows: EntryRow[],
  batches: HandoverBatch[],
  nextItemSeq: number,
  batchId: number,
  nowIso: string,
): BatchSubmitOutcome {
  const turnover = turnoverRows.find((row) => Number(row.id) === Number(input.turnoverId))
  if (!turnover) {
    return {
      ok: false,
      message: '没有找到指定的班组交接单',
      accepted: [],
      rejected: [],
      batch: null,
    }
  }
  if (turnover.status === CONFIRMED) {
    return {
      ok: false,
      message: `交接单 ${turnover['登记编号']} 已确认，不能再追加施工`,
      accepted: [],
      rejected: [],
      batch: null,
    }
  }
  if (turnover.status === WITHDRAWN) {
    return {
      ok: false,
      message: `交接单 ${turnover['登记编号']} 已撤回，不能接收施工`,
      accepted: [],
      rejected: [],
      batch: null,
    }
  }
  if (turnover.status !== '待确认') {
    return {
      ok: false,
      message: `交接单 ${turnover['登记编号']} 当前为「${turnover.status}」，需先提交确认进入待确认后才能接收施工交班`,
      accepted: [],
      rejected: [],
      batch: null,
    }
  }

  const rejected: RejectedItem[] = []
  const accepted: HandoverItem[] = []
  const turnoverNo = String(turnover['登记编号'] ?? '')
  const ids = dedupeInputs(input.contractorIds.map((id) => Number(id)))
  let itemSeq = nextItemSeq

  // 这张交接单已有的待接续条目，同一项施工不重复挂单。
  const existingOnTurnover = new Set(
    batches
      .filter((batch) => batch.turnoverId === Number(input.turnoverId))
      .flatMap((batch) => batch.items.filter((item) => !item.taken).map((item) => item.contractorId)),
  )

  for (const contractorId of ids) {
    const row = contractorRows.find((candidate) => Number(candidate.id) === contractorId)
    if (!row) {
      rejected.push({ contractorId, constructionNo: '', reason: '找不到该承包商日志' })
      continue
    }
    const constructionNo = constructionNoOf(row)
    if (row.status === WITHDRAWN || row.abnormal) {
      rejected.push({ contractorId, constructionNo, reason: '已撤回的日志不能提交交班' })
      continue
    }
    if (row.status !== CONFIRMED) {
      rejected.push({
        contractorId,
        constructionNo,
        reason: `仅已确认的施工日志可交班，当前状态「${row.status}」`,
      })
      continue
    }
    if (!constructionNo) {
      rejected.push({ contractorId, constructionNo, reason: '施工编号（登记编号）缺失，无法交班' })
      continue
    }
    if (existingOnTurnover.has(contractorId)) {
      rejected.push({
        contractorId,
        constructionNo,
        reason: `施工 ${constructionNo} 已在交接单 ${turnoverNo} 的待确认清单中，请勿重复提交`,
      })
      continue
    }
    accepted.push({
      id: itemSeq++,
      contractorId,
      constructionNo,
      turnoverId: Number(input.turnoverId),
      turnoverNo,
      submittedAt: nowIso,
      taken: false,
      conflict: '',
      receiver: '',
    })
  }

  if (accepted.length === 0) {
    const reason = rejected[0]?.reason ?? '没有可提交的施工日志'
    return { ok: false, message: reason, accepted: [], rejected, batch: null }
  }

  const batch: HandoverBatch = {
    id: batchId,
    turnoverId: Number(input.turnoverId),
    turnoverNo,
    submittedAt: nowIso,
    items: accepted,
  }
  const message =
    rejected.length > 0
      ? `已提交 ${accepted.length} 条到交接单 ${turnoverNo}，${rejected.length} 条被拦下`
      : `已提交 ${accepted.length} 条施工到交接单 ${turnoverNo} 的待确认清单`
  return { ok: true, message, accepted, rejected, batch }
}

/** 已经实际接下某项施工的交接单编号（跨所有交接单，先确认者独占）。 */
function activeClaims(batches: HandoverBatch[]): Map<string, string> {
  const claims = new Map<string, string>()
  for (const batch of batches) {
    for (const item of batch.items) {
      if (item.taken && !claims.has(item.constructionNo)) {
        claims.set(item.constructionNo, item.turnoverNo)
      }
    }
  }
  return claims
}

/**
 * 接班员确认交接单：逐项裁决接续互斥。
 * 同一项施工只生效一次——已被其它交接单接下的条目标成争用拦截并写明涉及哪张单；
 * 同单内无争用的施工照常接下，部分成功也允许落盘。
 */
export function planConfirmTurnover(
  turnoverId: number,
  turnoverRows: EntryRow[],
  batches: HandoverBatch[],
): ConfirmTurnoverOutcome {
  const targetId = Number(turnoverId)
  const turnover = turnoverRows.find((row) => Number(row.id) === targetId)
  if (!turnover) {
    return { ok: false, message: '没有找到指定的班组交接单', taken: [], blocked: [] }
  }
  if (turnover.status === CONFIRMED) {
    return { ok: false, message: '该交接单已确认，不能重复确认', taken: [], blocked: [] }
  }
  if (turnover.status === WITHDRAWN) {
    return { ok: false, message: '该交接单已撤回，不能确认接续', taken: [], blocked: [] }
  }

  const receiver = String(turnover['接班人员'] ?? '')
  const claims = activeClaims(batches)
  const taken: HandoverItem[] = []
  const blocked: HandoverItem[] = []

  for (const batch of batches) {
    if (batch.turnoverId !== targetId) continue
    for (const item of batch.items) {
      if (item.taken) {
        taken.push(item)
        continue
      }
      const owner = claims.get(item.constructionNo)
      if (owner && owner !== item.turnoverNo) {
        item.conflict = `施工 ${item.constructionNo} 已被交接单 ${owner} 接下，本次接续互斥不生效`
        blocked.push(item)
        continue
      }
      item.taken = true
      item.conflict = ''
      item.receiver = receiver
      claims.set(item.constructionNo, item.turnoverNo)
      taken.push(item)
    }
  }

  if (taken.length === 0 && blocked.length > 0) {
    return {
      ok: false,
      message: `交接单内 ${blocked.length} 条施工均已被其它交接单接下，没有可接续的施工`,
      taken,
      blocked,
    }
  }
  if (blocked.length > 0) {
    return {
      ok: true,
      message: `已接下 ${taken.length} 条施工；${blocked.length} 条因接续互斥未生效，详情见交接清单`,
      taken,
      blocked,
    }
  }
  return {
    ok: true,
    message: taken.length
      ? `已确认交接，实际接下 ${taken.length} 条施工`
      : '交接单已确认，单内暂无待接续施工',
    taken,
    blocked,
  }
}

/** 撤回交接单：释放尚未接下的接续占用；已接下的施工保持有效，仅随单留痕。 */
export function planWithdrawTurnover(
  turnoverId: number,
  turnoverRows: EntryRow[],
  batches: HandoverBatch[],
): { ok: boolean; message: string; released: HandoverItem[] } {
  const targetId = Number(turnoverId)
  const turnover = turnoverRows.find((row) => Number(row.id) === targetId)
  if (!turnover) {
    return { ok: false, message: '没有找到指定的班组交接单', released: [] }
  }
  if (turnover.status === CONFIRMED) {
    return { ok: false, message: '已确认的交接单不能撤回', released: [] }
  }
  if (turnover.status === WITHDRAWN) {
    return { ok: false, message: '该交接单已撤回', released: [] }
  }
  const released: HandoverItem[] = []
  for (const batch of batches) {
    if (batch.turnoverId !== targetId) continue
    for (const item of batch.items) {
      if (!item.taken) {
        item.conflict = ''
        released.push(item)
      }
    }
  }
  return {
    ok: true,
    message: released.length
      ? `交接单已撤回，释放 ${released.length} 条待接续施工`
      : '交接单已撤回',
    released,
  }
}

/** 交接单明细：接班员核对具体施工编号、接续状态与实际接班人。 */
export function turnoverItems(turnoverId: number, batches: HandoverBatch[]): ConfirmationItemView[] {
  const targetId = Number(turnoverId)
  const views: ConfirmationItemView[] = []
  for (const batch of batches) {
    if (batch.turnoverId !== targetId) continue
    for (const item of batch.items) {
      const state: ConfirmationItemView['state'] = item.taken
        ? '已接下'
        : item.conflict
          ? '争用拦截'
          : '待接续'
      views.push({ ...item, state })
    }
  }
  return views
}

/** 承包商日志在所有交接单里的交班去向，供列表页标注。 */
export function contractorHandovers(
  contractorId: number,
  batches: HandoverBatch[],
): HandoverItem[] {
  const targetId = Number(contractorId)
  return batches
    .flatMap((batch) => batch.items)
    .filter((item) => item.contractorId === targetId)
}
