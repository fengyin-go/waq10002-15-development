import type { SimpleStorage } from './local-store'
import type { HandoverBatch, HandoverItem } from '@/domain/handover'

// 批量交班记录独立落盘，键小、写入快，不受清管归档等大表影响。
const HANDOVER_STORAGE_KEY = 'pipeline-patrol:handover-batches'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

let handoverStorage: SimpleStorage | null | undefined

export function setHandoverStorage(impl: SimpleStorage | null): void {
  handoverStorage = impl
  cache = null
}

function storage(): SimpleStorage | null {
  if (handoverStorage !== undefined) return handoverStorage
  handoverStorage =
    typeof window === 'undefined' || !window.localStorage ? null : window.localStorage
  return handoverStorage
}

let cache: HandoverBatch[] | null = null

function readAll(): HandoverBatch[] {
  const store = storage()
  if (!store) return []
  const raw = store.getItem(HANDOVER_STORAGE_KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as HandoverBatch[]) : []
  } catch {
    return []
  }
}

export function listBatches(): HandoverBatch[] {
  if (cache === null) cache = readAll()
  return cache
}

export function saveBatches(batches: HandoverBatch[]): void {
  cache = batches
  const store = storage()
  if (store) store.setItem(HANDOVER_STORAGE_KEY, JSON.stringify(batches))
}

export function resetBatches(): HandoverBatch[] {
  const empty: HandoverBatch[] = []
  saveBatches(empty)
  return clone(empty)
}

export function nextBatchId(batches: HandoverBatch[]): number {
  return batches.reduce((max, batch) => Math.max(max, batch.id), 0) + 1
}

export function nextItemId(batches: HandoverBatch[]): number {
  return batches.reduce(
    (max, batch) => Math.max(max, ...batch.items.map((item) => item.id)),
    0,
  ) + 1
}

// 仅给测试/调试用：直接追加批次（load 测试里注入数据）。
export function appendBatches(incoming: HandoverBatch[]): HandoverBatch[] {
  const merged = [...listBatches(), ...clone(incoming)]
  saveBatches(merged)
  return merged
}

export type { HandoverBatch, HandoverItem }
