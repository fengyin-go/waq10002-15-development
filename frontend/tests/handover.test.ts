import { beforeEach, describe, expect, it } from 'vitest'
import type { SimpleStorage } from '@/data/local-store'
import { saveRows, setStorage } from '@/data/local-store'
import { resetBatches, setHandoverStorage } from '@/data/handover-store'
import {
  confirmTurnover,
  createEntry,
  getContractorHandovers,
  getTurnoverHandoverItems,
  listEntries,
  resetModule,
  runAction,
  submitContractorHandover,
  withdrawTurnover,
} from '@/api/local-service'
import { MODULES } from '@/data/modules'
import type { EntryRow } from '@/data/types'

// 用内存存储隔离 localStorage，纯 Node 环境也能验证持久化语义。
class MemoryStorage implements SimpleStorage {
  private map = new Map<string, string>()
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value)
  }
  removeItem(key: string): void {
    this.map.delete(key)
  }
}

function contractorRow(regNo: string, status = '已确认', abnormal = false): EntryRow {
  return {
    id: 0,
    status,
    pending: status !== '已确认',
    abnormal,
    承包商名称: '北站运维承包商',
    工作内容: `施工 ${regNo}`,
    施工日期: '2026-12-08',
    登记编号: regNo,
    负责人: '赵卫东',
    生效版本: 'v1',
    附注: regNo,
  }
}

function turnoverRow(regNo: string, receiver: string, status = '待确认'): EntryRow {
  return {
    id: 0,
    status,
    pending: status !== '已确认',
    abnormal: status === '已撤回',
    交班人员: '夜班值班员',
    接班人员: receiver,
    交接地点: '北站中控室',
    登记编号: regNo,
    负责人: '夜班值班员',
    生效版本: 'v1',
    附注: regNo,
  }
}

function seedContractor(rows: EntryRow[]): EntryRow[] {
  const saved = rows.map((row, index) => ({ ...row, id: index + 1 }))
  // 直接通过 createEntry 无法指定状态，这里借助 reset 后的模块数据：
  // 先建草稿再逐条流转到目标状态。
  for (const row of saved) {
    const result = createEntry('contractor', {
      承包商名称: String(row.承包商名称),
      工作内容: String(row.工作内容),
      施工日期: String(row.施工日期),
      登记编号: String(row.登记编号),
      负责人: String(row.负责人),
      生效版本: String(row.生效版本),
      附注: String(row.附注),
    })
    expect(result.ok).toBe(true)
    if (row.status === '已确认') {
      const id = listEntries('contractor').items.at(-1)?.id as number
      expect(runAction('contractor', id, '提交确认').ok).toBe(true)
      expect(runAction('contractor', id, '确认记录').ok).toBe(true)
    } else if (row.status === '已撤回') {
      const id = listEntries('contractor').items.at(-1)?.id as number
      expect(runAction('contractor', id, '撤回记录').ok).toBe(true)
    }
  }
  return listEntries('contractor').items
}

function seedTurnover(rows: EntryRow[]): EntryRow[] {
  for (const row of rows) {
    const result = createEntry('turnover', {
      交班人员: String(row.交班人员),
      接班人员: String(row.接班人员),
      交接地点: String(row.交接地点),
      登记编号: String(row.登记编号),
      负责人: String(row.负责人),
      生效版本: String(row.生效版本),
      附注: String(row.附注),
    })
    expect(result.ok).toBe(true)
    const id = listEntries('turnover').items.at(-1)?.id as number
    if (row.status === '待确认' || row.status === '已确认' || row.status === '已撤回') {
      expect(runAction('turnover', id, '提交确认').ok).toBe(true)
    }
    if (row.status === '已确认') {
      expect(confirmTurnover(id).ok).toBe(true)
    }
    if (row.status === '已撤回') {
      expect(withdrawTurnover(id).ok).toBe(true)
    }
  }
  return listEntries('turnover').items
}

function findByRegNo(key: string, regNo: string): EntryRow {
  const row = listEntries(key).items.find((item) => item['登记编号'] === regNo)
  if (!row) throw new Error(`缺少测试数据 ${regNo}`)
  return row
}

beforeEach(() => {
  setStorage(new MemoryStorage())
  setHandoverStorage(new MemoryStorage())
  MODULES.forEach((meta) => resetModule(meta.key))
  // 场景测试自建数据，先清空承包商日志与班组交接的示例/北站种子，避免计数污染。
  saveRows('contractor', [])
  saveRows('turnover', [])
  resetBatches()
})

describe('承包商日志批量交班', () => {
  it('勾选多条已确认日志一次提交，结果落到交接单待确认清单，交接单仍待确认', () => {
    seedContractor([contractorRow('SG-101'), contractorRow('SG-102'), contractorRow('SG-103'), contractorRow('SG-104')])
    const turnovers = seedTurnover([turnoverRow('JJ-201', '早班接班员')])
    const jj201 = turnovers.find((row) => row['登记编号'] === 'JJ-201') as EntryRow
    const ids = listEntries('contractor').items.map((row) => Number(row.id))

    const outcome = submitContractorHandover(ids, Number(jj201.id))
    expect(outcome.ok).toBe(true)
    expect(outcome.accepted).toHaveLength(4)

    const items = getTurnoverHandoverItems(Number(jj201.id))
    expect(items.map((item) => item.constructionNo).sort()).toEqual(['SG-101', 'SG-102', 'SG-103', 'SG-104'])
    expect(items.every((item) => item.state === '待接续')).toBe(true)

    const refreshed = findByRegNo('turnover', 'JJ-201')
    expect(refreshed.status).toBe('待确认')
  })

  it('撤回的日志不能提交，未撤回的仍可提交', () => {
    const rows = seedContractor([
      contractorRow('SG-201', '已确认'),
      contractorRow('SG-202', '已撤回', true),
      contractorRow('SG-203', '草稿'),
    ])
    const jj = seedTurnover([turnoverRow('JJ-301', '早班接班员')])[0]
    const outcome = submitContractorHandover(rows.map((row) => Number(row.id)), Number(jj.id))

    expect(outcome.ok).toBe(true)
    expect(outcome.accepted.map((item) => item.constructionNo)).toEqual(['SG-201'])
    expect(outcome.rejected).toHaveLength(2)
    expect(outcome.rejected.map((item) => item.constructionNo).sort()).toEqual(['SG-202', 'SG-203'])
    expect(outcome.rejected.find((item) => item.constructionNo === 'SG-202')?.reason).toContain('撤回')
  })

  it('同一项施工不能在同一张交接单里重复提交，但可挂到不同交接单', () => {
    seedContractor([contractorRow('SG-101'), contractorRow('SG-102')])
    const turnovers = seedTurnover([
      turnoverRow('JJ-201', '早班接班员'),
      turnoverRow('JJ-202', '白班接班员'),
    ])
    const jj201 = turnovers.find((row) => row['登记编号'] === 'JJ-201') as EntryRow
    const jj202 = turnovers.find((row) => row['登记编号'] === 'JJ-202') as EntryRow
    const sg101 = findByRegNo('contractor', 'SG-101')
    const sg102 = findByRegNo('contractor', 'SG-102')

    expect(submitContractorHandover([Number(sg101.id)], Number(jj201.id)).ok).toBe(true)
    const duplicate = submitContractorHandover([Number(sg101.id), Number(sg102.id)], Number(jj201.id))
    expect(duplicate.ok).toBe(true)
    expect(duplicate.accepted.map((item) => item.constructionNo)).toEqual(['SG-102'])
    expect(duplicate.rejected[0].reason).toContain('JJ-201')

    const otherSheet = submitContractorHandover([Number(sg101.id), Number(sg102.id)], Number(jj202.id))
    expect(otherSheet.ok).toBe(true)
    expect(otherSheet.accepted.map((item) => item.constructionNo).sort()).toEqual(['SG-101', 'SG-102'])
  })

  it('已确认、已撤回或仍在草稿的交接单不能接收施工', () => {
    seedContractor([contractorRow('SG-401')])
    const rows = seedTurnover([
      turnoverRow('JJ-401', '甲', '已确认'),
      turnoverRow('JJ-402', '乙', '已撤回'),
      turnoverRow('JJ-403', '丙', '草稿'),
    ])
    const sg = findByRegNo('contractor', 'SG-401')
    const confirmed = rows.find((row) => row['登记编号'] === 'JJ-401') as EntryRow
    const withdrawn = rows.find((row) => row['登记编号'] === 'JJ-402') as EntryRow
    const draft = rows.find((row) => row['登记编号'] === 'JJ-403') as EntryRow

    expect(submitContractorHandover([Number(sg.id)], Number(confirmed.id)).ok).toBe(false)
    expect(submitContractorHandover([Number(sg.id)], Number(withdrawn.id)).ok).toBe(false)
    const draftResult = submitContractorHandover([Number(sg.id)], Number(draft.id))
    expect(draftResult.ok).toBe(false)
    expect(draftResult.message).toContain('待确认')
  })
})

describe('班组交接确认与接续互斥', () => {
  it('北站场景：SG-101 同时挂 JJ-201/JJ-202，先确认 JJ-202 后 JJ-201 中该项被拦，无争用项仍可接续', () => {
    seedContractor([contractorRow('SG-101'), contractorRow('SG-102'), contractorRow('SG-103')])
    const turnovers = seedTurnover([
      turnoverRow('JJ-201', '北站早班接班员'),
      turnoverRow('JJ-202', '北站白班接班员'),
    ])
    const jj201 = turnovers.find((row) => row['登记编号'] === 'JJ-201') as EntryRow
    const jj202 = turnovers.find((row) => row['登记编号'] === 'JJ-202') as EntryRow
    const sg101 = findByRegNo('contractor', 'SG-101')
    const sg102 = findByRegNo('contractor', 'SG-102')
    const sg103 = findByRegNo('contractor', 'SG-103')

    // 先 SG-101 -> JJ-201（同时挂一项无争用的 SG-103），再 SG-101+SG-102 -> JJ-202
    expect(
      submitContractorHandover([Number(sg101.id), Number(sg103.id)], Number(jj201.id)).ok,
    ).toBe(true)
    expect(
      submitContractorHandover([Number(sg101.id), Number(sg102.id)], Number(jj202.id)).ok,
    ).toBe(true)

    // 接班员先确认 JJ-202
    const confirm202 = confirmTurnover(Number(jj202.id))
    expect(confirm202.ok).toBe(true)
    expect(confirm202.message).toContain('2 条')
    expect(findByRegNo('turnover', 'JJ-202').status).toBe('已确认')

    // 再处理 JJ-201：SG-101 互斥失败，无争用的 SG-103 照常接下，部分成功单据仍确认
    const confirm201 = confirmTurnover(Number(jj201.id))
    expect(confirm201.ok).toBe(true)
    expect(confirm201.taken.map((item) => item.constructionNo)).toEqual(['SG-103'])
    expect(confirm201.blocked).toHaveLength(1)
    const blocked = confirm201.blocked[0]
    expect(blocked.constructionNo).toBe('SG-101')
    expect(blocked.conflict).toContain('JJ-202')
    expect(findByRegNo('turnover', 'JJ-201').status).toBe('已确认')

    // 争用信息可查明：哪项施工、涉及哪张交接单
    const items201 = getTurnoverHandoverItems(Number(jj201.id))
    const blockedView = items201.find((item) => item.constructionNo === 'SG-101')
    expect(blockedView?.state).toBe('争用拦截')
    expect(blockedView?.conflict).toContain('SG-101')
    expect(blockedView?.conflict).toContain('JJ-202')
    expect(blockedView?.receiver).toBe('')
    const takenView = items201.find((item) => item.constructionNo === 'SG-103')
    expect(takenView?.state).toBe('已接下')
    expect(takenView?.receiver).toBe('北站早班接班员')

    // JJ-202 上无争用的 SG-102 已正常接下
    const items202 = getTurnoverHandoverItems(Number(jj202.id))
    const sg102View = items202.find((item) => item.constructionNo === 'SG-102')
    expect(sg102View?.state).toBe('已接下')
    expect(sg102View?.receiver).toBe('北站白班接班员')
  })

  it('全部条目都被争用时办不成，交接单维持待确认，施工未实际交出', () => {
    seedContractor([contractorRow('SG-501')])
    const turnovers = seedTurnover([
      turnoverRow('JJ-501', '甲'),
      turnoverRow('JJ-502', '乙'),
    ])
    const jj501 = turnovers.find((row) => row['登记编号'] === 'JJ-501') as EntryRow
    const jj502 = turnovers.find((row) => row['登记编号'] === 'JJ-502') as EntryRow
    const sg = findByRegNo('contractor', 'SG-501')

    submitContractorHandover([Number(sg.id)], Number(jj501.id))
    submitContractorHandover([Number(sg.id)], Number(jj502.id))

    expect(confirmTurnover(Number(jj501.id)).ok).toBe(true)
    const loser = confirmTurnover(Number(jj502.id))
    expect(loser.ok).toBe(false)
    expect(loser.blocked).toHaveLength(1)
    expect(loser.blocked[0].conflict).toContain('JJ-501')
    expect(findByRegNo('turnover', 'JJ-502').status).toBe('待确认')
  })

  it('撤回一张尚未确认的交接单后，另一张仍可接续同一项施工', () => {
    seedContractor([contractorRow('SG-601')])
    const turnovers = seedTurnover([
      turnoverRow('JJ-601', '甲'),
      turnoverRow('JJ-602', '乙'),
    ])
    const jj601 = turnovers.find((row) => row['登记编号'] === 'JJ-601') as EntryRow
    const jj602 = turnovers.find((row) => row['登记编号'] === 'JJ-602') as EntryRow
    const sg = findByRegNo('contractor', 'SG-601')

    submitContractorHandover([Number(sg.id)], Number(jj601.id))
    submitContractorHandover([Number(sg.id)], Number(jj602.id))

    const withdrawn = withdrawTurnover(Number(jj601.id))
    expect(withdrawn.ok).toBe(true)
    expect(findByRegNo('turnover', 'JJ-601').status).toBe('已撤回')

    const confirmed = confirmTurnover(Number(jj602.id))
    expect(confirmed.ok).toBe(true)
    expect(confirmed.taken.map((item) => item.constructionNo)).toEqual(['SG-601'])
    const view = getTurnoverHandoverItems(Number(jj602.id))[0]
    expect(view.state).toBe('已接下')
    expect(view.receiver).toBe('乙')
  })

  it('已确认的交接单不能撤回', () => {
    seedContractor([contractorRow('SG-701')])
    const jj = seedTurnover([turnoverRow('JJ-701', '甲')])[0]
    const sg = findByRegNo('contractor', 'SG-701')
    submitContractorHandover([Number(sg.id)], Number(jj.id))
    expect(confirmTurnover(Number(jj.id)).ok).toBe(true)
    expect(withdrawTurnover(Number(jj.id)).ok).toBe(false)
  })

  it('刷新后重新打开已确认交接单，仍能查到施工编号与实际接班人', () => {
    seedContractor([contractorRow('SG-801'), contractorRow('SG-802')])
    const jj = seedTurnover([turnoverRow('JJ-801', '夜班接班人周正')])[0]
    const ids = listEntries('contractor').items.map((row) => Number(row.id))
    submitContractorHandover(ids, Number(jj.id))
    expect(confirmTurnover(Number(jj.id)).ok).toBe(true)

    // 模拟刷新：所有读取都重新走存储层（内存存储即等价于 localStorage 持久化）
    const views = getTurnoverHandoverItems(Number(jj.id))
    expect(views).toHaveLength(2)
    expect(views.every((item) => item.state === '已接下')).toBe(true)
    expect(views.every((item) => item.receiver === '夜班接班人周正')).toBe(true)
    expect(views.map((item) => item.constructionNo).sort()).toEqual(['SG-801', 'SG-802'])

    const contractorId = Number(findByRegNo('contractor', 'SG-801').id)
    const handovers = getContractorHandovers(contractorId)
    expect(handovers).toHaveLength(1)
    expect(handovers[0].taken).toBe(true)
    expect(handovers[0].turnoverNo).toBe('JJ-801')
  })

  it('重复交接只生效一次：确认后的交接单再点确认被拒', () => {
    seedContractor([contractorRow('SG-901')])
    const jj = seedTurnover([turnoverRow('JJ-901', '甲')])[0]
    const sg = findByRegNo('contractor', 'SG-901')
    submitContractorHandover([Number(sg.id)], Number(jj.id))
    expect(confirmTurnover(Number(jj.id)).ok).toBe(true)
    const again = runAction('turnover', Number(jj.id), '确认记录')
    expect(again.ok).toBe(false)
    expect(again.message).toContain('已确认')
  })
})

describe('负载场景数据隔离', () => {
  it('清管归档大表不干扰批量交班与确认链路', () => {
    // 模拟 12000 条归档清管记录：通过存储层直接写大表
    const big: EntryRow[] = Array.from({ length: 12000 }, (_, index) => ({
      id: index + 1,
      status: '已确认',
      pending: false,
      abnormal: false,
      清管器编号: `PIGG-ARCH-${index}`,
      收发站名称: '北站',
      运行时刻: '2026-11-01',
      登记编号: `PIGG-ARCH-${index}`,
      负责人: '台账',
      生效版本: 'v1',
      附注: '归档',
    }))
    // 借助 local-store 的 saveRows 直接落盘
    saveRows('pigging', big)

    seedContractor([
      contractorRow('SG-A1'),
      contractorRow('SG-A2'),
      contractorRow('SG-A3'),
      contractorRow('SG-A4'),
    ])
    const jj = seedTurnover([turnoverRow('JJ-A1', '负载试验接班人')])[0]
    const ids = listEntries('contractor').items.map((row) => Number(row.id))

    const submit = submitContractorHandover(ids, Number(jj.id))
    expect(submit.ok).toBe(true)
    expect(submit.accepted).toHaveLength(4)

    const confirmed = confirmTurnover(Number(jj.id))
    expect(confirmed.ok).toBe(true)
    expect(confirmed.taken).toHaveLength(4)

    // 清管归档原数保留
    expect(listEntries('pigging').items).toHaveLength(12000)
    // 每次刷新仍查得到实际接下的四条施工
    const views = getTurnoverHandoverItems(Number(jj.id))
    expect(views.filter((item) => item.taken)).toHaveLength(4)
  })
})
