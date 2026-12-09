import { beforeEach, describe, expect, it } from 'vitest'
import type { SimpleStorage } from '@/data/local-store'
import {
  LEGACY_STORAGE_KEY,
  moduleStorageKey,
  setStorage,
  listRows,
  allRows,
  saveRows,
} from '@/data/local-store'
import { setHandoverStorage } from '@/data/handover-store'
import { SEED_ROWS } from '@/data/seed'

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
  has(key: string): boolean {
    return this.map.has(key)
  }
}

describe('本地存储迁移与模块隔离', () => {
  let store: MemoryStorage
  beforeEach(() => {
    store = new MemoryStorage()
    setStorage(store)
    setHandoverStorage(new MemoryStorage())
  })

  it('老版本单键数据首次读取时迁到独立模块键，并删除旧键', () => {
    const legacy = {
      contractor: [
        { id: 99, status: '已确认', pending: false, abnormal: false, 登记编号: 'OLD-SG' },
      ],
      turnover: [
        { id: 7, status: '待确认', pending: true, abnormal: false, 登记编号: 'OLD-JJ' },
      ],
    }
    store.setItem(LEGACY_STORAGE_KEY, JSON.stringify(legacy))

    const contractor = listRows('contractor')
    expect(contractor).toHaveLength(1)
    expect(contractor[0]['登记编号']).toBe('OLD-SG')

    // 独立模块键已写入
    expect(store.has(moduleStorageKey('contractor'))).toBe(true)
    expect(store.has(moduleStorageKey('turnover'))).toBe(true)
    // 旧的整库键已清理，后续刷新不再解析大 blob
    expect(store.has(LEGACY_STORAGE_KEY)).toBe(false)

    // 模拟刷新：重置内存缓存后仍能从独立键读到迁移结果
    setStorage(store)
    const afterRefresh = listRows('contractor')
    expect(afterRefresh[0]['登记编号']).toBe('OLD-SG')
  })

  it('损坏的旧键不会阻断，各模块回退示例数据', () => {
    store.setItem(LEGACY_STORAGE_KEY, '{不是合法 JSON')
    const rows = listRows('turnover')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows).toEqual(SEED_ROWS.turnover)
  })

  it('单模块写入只动自己的键，不重写其它模块（大表隔离的关键）', () => {
    allRows() // 触发初始化
    const piggingKey = moduleStorageKey('pigging')
    const beforePigging = store.getItem(piggingKey) as string

    // 写班组交接，不应改动清管记录的存储内容
    const turnover = listRows('turnover')
    const updated = [...turnover, { ...turnover[0], id: 999 }]
    saveRows('turnover', updated)

    expect(store.getItem(piggingKey)).toBe(beforePigging)
    expect(store.getItem(moduleStorageKey('turnover'))).toContain('999')
  })
})
