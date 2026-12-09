import { SEED_ROWS } from './seed'
import type { EntryRow } from './types'

// 本地持久化：数据放在 localStorage 里，刷新、关掉再打开都还在。
// 每个业务模块各用一个键，单模块写入只序列化自己的数据，
// 这样清管记录这类大表不会拖慢班组交接确认等热路径。
export const LEGACY_STORAGE_KEY = 'pipeline-patrol:entries'
export const moduleStorageKey = (key: string): string => `pipeline-patrol:module:${key}`

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

// 便于测试替换存储实现，默认走浏览器 localStorage。
export interface SimpleStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function defaultStorage(): SimpleStorage | null {
  if (typeof window === 'undefined' || !window.localStorage) return null
  return window.localStorage
}

let storageImpl: SimpleStorage | null | undefined

export function setStorage(impl: SimpleStorage | null): void {
  storageImpl = impl
  cache = null
  legacyMigrated = false
}

function storage(): SimpleStorage | null {
  if (storageImpl !== undefined) return storageImpl
  storageImpl = defaultStorage()
  return storageImpl
}

let cache: Record<string, EntryRow[]> | null = null
let legacyMigrated = false

// 老版本把全部模块塞在一个键里；首次读到时把各模块迁到独立键，
// 迁移成功后删除旧键，避免每次刷新都重新解析整库大 blob。
function migrateLegacy(): void {
  if (legacyMigrated) return
  legacyMigrated = true
  const store = storage()
  if (!store) return
  const raw = store.getItem(LEGACY_STORAGE_KEY)
  if (!raw) return
  try {
    const parsed = JSON.parse(raw) as Record<string, EntryRow[]>
    for (const [key, rows] of Object.entries(parsed)) {
      if (store.getItem(moduleStorageKey(key)) === null) {
        store.setItem(moduleStorageKey(key), JSON.stringify(rows))
      }
    }
    store.removeItem(LEGACY_STORAGE_KEY)
  } catch {
    // 旧数据损坏时忽略，各模块回退到示例数据。
  }
}

function readModule(key: string): EntryRow[] {
  const fallback = clone(SEED_ROWS[key] ?? [])
  const store = storage()
  if (!store) return fallback
  migrateLegacy()
  const raw = store.getItem(moduleStorageKey(key))
  if (raw === null) {
    store.setItem(moduleStorageKey(key), JSON.stringify(fallback))
    return fallback
  }
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as EntryRow[]) : fallback
  } catch {
    store.setItem(moduleStorageKey(key), JSON.stringify(fallback))
    return fallback
  }
}

export function allRows(): Record<string, EntryRow[]> {
  if (cache === null) {
    cache = {}
    for (const key of Object.keys(SEED_ROWS)) {
      cache[key] = readModule(key)
    }
  }
  return cache
}

export function listRows(key: string): EntryRow[] {
  if (cache && cache[key]) return cache[key]
  const rows = readModule(key)
  if (cache) cache[key] = rows
  return rows
}

export function saveRows(key: string, rows: EntryRow[]): void {
  if (cache) cache[key] = rows
  const store = storage()
  if (store) {
    store.setItem(moduleStorageKey(key), JSON.stringify(rows))
  }
}

export function resetRows(key: string): EntryRow[] {
  const rows = clone(SEED_ROWS[key] ?? [])
  saveRows(key, rows)
  return rows
}
