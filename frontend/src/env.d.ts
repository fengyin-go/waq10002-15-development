/// <reference types="vite/client" />

import type { HandoverBatch } from '@/domain/handover'
import type { EntryRow } from '@/data/types'

interface ImportMetaEnv {
  readonly VITE_API_BASE?: string
  readonly VITE_APP_NAME?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

// 负载测试/调试入口：自动化脚本在页面里直接播种大表与试验数据。
interface PipelinePatrolTestApi {
  seedPiggingArchive: (count: number) => number
  getPiggingCount: () => number
  resetAll: () => void
  seedBatches: (batches: HandoverBatch[]) => number
  listBatches: () => HandoverBatch[]
  listRows: (key: string) => EntryRow[]
  listEntries: (key: string) => EntryRow[]
  createEntry: (key: string, values: Record<string, string>) => { ok: boolean; message: string }
  runAction: (key: string, id: number, action: string) => { ok: boolean; message: string }
  submitHandover: (
    contractorIds: number[],
    turnoverId: number,
  ) => { ok: boolean; message: string; accepted: unknown[]; rejected: unknown[] }
  storageKeyFor: (key: string) => string
  readonly version: string
}

declare global {
  interface Window {
    pipelinePatrol?: PipelinePatrolTestApi
  }
}

export {}
