import { listBatches, appendBatches, resetBatches } from '@/data/handover-store'
import { moduleStorageKey, resetRows, saveRows, listRows } from '@/data/local-store'
import { MODULES } from '@/data/modules'
import type { EntryRow } from '@/data/types'
import type { HandoverBatch } from '@/domain/handover'
import {
  createEntry,
  listEntries,
  runAction,
  submitContractorHandover,
} from '@/api/local-service'

// 仅供自动化负载测试与调试使用：往独立模块键里播种归档大表，
// 不经过整库序列化，模拟 12000 条已归档清管记录的真实存储压力。
function seedPiggingArchive(count: number): number {
  const total = Math.max(0, Math.floor(count))
  const rows: EntryRow[] = new Array(total)
  for (let i = 0; i < total; i += 1) {
    const seq = String(i + 1).padStart(5, '0')
    rows[i] = {
      id: i + 1,
      status: '已确认',
      pending: false,
      abnormal: false,
      清管器编号: `PIGG-ARCH-${seq}`,
      收发站名称: '北站清管收发区',
      运行时刻: '2026-11-01 08:00',
      登记编号: `PIGG-ARCH-${seq}`,
      负责人: '归档台账',
      生效版本: 'v1',
      附注: '已归档清管记录',
    }
  }
  saveRows('pigging', rows)
  return rows.length
}

function resetAll(): void {
  for (const meta of MODULES) {
    resetRows(meta.key)
  }
  resetBatches()
}

export function installTestApi(): void {
  if (typeof window === 'undefined') return
  window.pipelinePatrol = {
    version: '1.0.0',
    seedPiggingArchive,
    getPiggingCount: () => listRows('pigging').length,
    resetAll,
    seedBatches: (batches: HandoverBatch[]) => appendBatches(batches).length,
    listBatches,
    listRows: (key: string) => listRows(key),
    listEntries: (key: string) => listEntries(key).items,
    createEntry,
    runAction,
    submitHandover: (contractorIds: number[], turnoverId: number) =>
      submitContractorHandover(contractorIds, turnoverId),
    storageKeyFor: (key: string) => moduleStorageKey(key),
  }
}
