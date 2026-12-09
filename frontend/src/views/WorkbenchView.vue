<template>
  <section class="page" :data-module="meta.key">
    <header class="page-head">
      <div>
        <h2>{{ meta.name }}</h2>
        <p class="page-desc">{{ meta.desc }}</p>
      </div>
      <div class="page-actions">
        <button class="btn primary" data-testid="open-create" type="button" @click="openCreate">
          登记{{ meta.entity }}
        </button>
        <button class="btn" data-testid="export" type="button" @click="exportRows">
          导出{{ meta.name }}清单
        </button>
      </div>
    </header>

    <div class="stat-row">
      <article v-for="item in stats" :key="item.label" class="stat-card">
        <span class="stat-label">{{ item.label }}</span>
        <strong class="stat-value">{{ item.value }}</strong>
      </article>
    </div>

    <p class="status-legend">
      <span v-for="item in statusSummary" :key="item.status" class="legend-item">
        {{ item.status }}：{{ item.count }}
      </span>
    </p>

    <!-- 承包商日志：批量交班入口 -->
    <div v-if="isContractor" class="handover-panel" data-testid="batch-handover-panel">
      <div class="handover-panel-head">
        <strong>批量交班</strong>
        <span class="handover-hint">勾选已确认、当班尚未做完的施工日志，一次提交给指定的待确认交接单；撤回的日志不能提交。</span>
      </div>
      <div class="handover-panel-body">
        <label class="filter-item">
          <span>目标交接单</span>
          <select v-model="handoverTargetId" data-testid="handover-target">
            <option value="">请选择待确认交接单</option>
            <option v-for="item in targetTurnovers" :key="String(item.id)" :value="String(item.id)">
              {{ item['登记编号'] }}（{{ item.status }}）
            </option>
          </select>        </label>
        <button
          class="btn primary"
          type="button"
          data-testid="submit-batch-handover"
          :disabled="selectedIds.size === 0 || !handoverTargetId"
          @click="submitBatch"
        >
          批量交班（已选 {{ selectedIds.size }} 条）
        </button>
        <button
          v-if="selectedIds.size > 0"
          class="btn ghost"
          type="button"
          data-testid="clear-selection"
          @click="selectedIds = new Set()"
        >
          清空勾选
        </button>
      </div>
      <ul v-if="batchRejections.length" class="handover-reject" data-testid="batch-rejections">
        <li v-for="(item, index) in batchRejections" :key="`${item.contractorId}-${index}`">
          {{ item.constructionNo || `日志#${item.contractorId}` }}：{{ item.reason }}
        </li>
      </ul>
    </div>

    <form class="filter-bar" @submit.prevent="reload">
      <label v-for="field in filterFields" :key="field" class="filter-item">
        <span>{{ field }}</span>
        <input v-model="filters[field]" :data-testid="`filter-${field}`" :placeholder="`按${field}检索`" />
      </label>
      <button class="btn" data-testid="query" type="submit">查询</button>
      <button class="btn ghost" data-testid="reset" type="button" @click="resetFilters">重置条件</button>
    </form>

    <div class="table-scroll"><table class="data-table">
      <thead>
        <tr>
          <th v-if="isContractor" class="col-check">选择</th>
          <th v-for="column in meta.fields" :key="column">{{ column }}</th>
          <th>当前状态</th>
          <th v-if="isContractor">交班去向</th>
          <th>可执行动作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="String(row.id)" :data-testid="`row-${row.id}`" :data-status="String(row.status)">
          <td v-if="isContractor" class="col-check">
            <input
              type="checkbox"
              :data-testid="`select-contractor-${row.id}`"
              :disabled="!canHandover(row)"
              :checked="selectedIds.has(Number(row.id))"
              @change="toggleSelect(Number(row.id), ($event.target as HTMLInputElement).checked)"
            />
          </td>
          <td v-for="column in meta.fields" :key="column">{{ row[column] ?? '—' }}</td>
          <td>{{ row.status }}</td>
          <td v-if="isContractor">
            <span v-if="handoverSummary(row.id) === ''" class="muted-text">未交班</span>
            <span v-else class="handover-tags" :data-testid="`handover-tags-${row.id}`">{{ handoverSummary(row.id) }}</span>
          </td>
          <td class="row-actions">
            <button
              v-if="isTurnover"
              class="link"
              type="button"
              :data-testid="`view-handover-${row.id}`"
              @click="openHandoverModal(row)"
            >
              交接清单<span v-if="handoverCount(row.id)">（{{ handoverCount(row.id) }}）</span>
            </button>
            <button
              v-for="action in meta.actions"
              :key="action"
              class="link"
              type="button"
              :data-testid="`action-${row.id}-${action}`"
              @click="runAction(action, row)"
            >
              {{ action }}
            </button>
          </td>
        </tr>
        <tr v-if="!rows.length">
          <td :colspan="tableColumnCount" class="empty-state">
            暂无{{ meta.name }}数据，可先登记{{ meta.entity }}
          </td>
        </tr>
      </tbody>
    </table></div>

    <div v-if="showCreate" class="modal-backdrop" data-testid="create-modal">
      <form class="modal" @submit.prevent="submitCreate">
        <h3>登记{{ meta.entity }}</h3>
        <label v-for="field in meta.fields" :key="field" class="create-field">
          <span>{{ field }}</span>
          <input v-model="createValues[field]" :data-testid="`create-${field}`" :required="meta.fields.slice(0, 3).includes(field)" />
        </label>
        <div class="page-actions">
          <button class="btn" type="button" @click="showCreate = false">取消</button>
          <button class="btn primary" data-testid="submit-create" type="submit" :disabled="creating">
            {{ creating ? '提交中…' : '确认登记' }}
          </button>
        </div>
      </form>
    </div>

    <!-- 班组交接：接续施工清单 -->
    <div v-if="handoverModal" class="modal-backdrop" data-testid="handover-modal" @click.self="handoverModal = null">
      <div class="modal">
        <h3>交接清单 · {{ handoverModal.turnoverNo }}</h3>
        <p class="page-desc">
          交接单状态「{{ handoverModal.status }}」，接班人员：{{ handoverModal.receiver }}
        </p>
        <div class="table-scroll">
          <table class="data-table" data-testid="handover-items-table">
            <thead>
              <tr>
                <th>施工编号</th>
                <th>提交时刻</th>
                <th>接续状态</th>
                <th>争用说明</th>
                <th>实际接班人</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in handoverModal.items" :key="String(item.id)" :data-testid="`handover-item-${item.id}`">
                <td>{{ item.constructionNo }}</td>
                <td>{{ formatTime(item.submittedAt) }}</td>
                <td :data-state="item.state">{{ item.state }}</td>
                <td>{{ item.conflict || '—' }}</td>
                <td>{{ item.receiver || '—' }}</td>
              </tr>
              <tr v-if="!handoverModal.items.length">
                <td colspan="5" class="empty-state">该交接单暂无待确认施工</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="page-actions">
          <button class="btn primary" type="button" data-testid="close-handover-modal" @click="handoverModal = null">
            关闭
          </button>
        </div>
      </div>
    </div>

    <footer class="page-foot">
      <span>共 {{ total }} 条{{ meta.name }}记录</span>
      <span v-if="errorMessage" class="error-text">{{ errorMessage }}</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'

import {
  createEntry,
  downloadEntries,
  getContractorHandovers,
  getTurnoverHandoverItems,
  handoverTargetTurnovers,
  listEntries,
  moduleMeta,
  runAction as applyAction,
  submitContractorHandover,
} from '@/api/local-service'
import { eligibleContractorRow } from '@/domain/handover'
import type { EntryRow } from '@/data/types'
import type { ConfirmationItemView, RejectedItem } from '@/domain/handover'

const props = defineProps<{ moduleKey: string }>()
const meta = moduleMeta(props.moduleKey)
const isContractor = props.moduleKey === 'contractor'
const isTurnover = props.moduleKey === 'turnover'
const rows = ref<EntryRow[]>([])
const total = ref(0)
const errorMessage = ref('')
const filters = ref<Record<string, string>>({})
const filterFields = meta.fields.slice(0, 3)
const showCreate = ref(false)
const creating = ref(false)
const createValues = ref<Record<string, string>>({})

// 批量交班状态
const selectedIds = ref<Set<number>>(new Set())
const handoverTargetId = ref('')
const targetTurnovers = ref<EntryRow[]>([])
const batchRejections = ref<RejectedItem[]>([])

const handoverModal = ref<{
  turnoverNo: string
  status: string
  receiver: string
  items: ConfirmationItemView[]
} | null>(null)

const tableColumnCount = computed(
  () => meta.fields.length + 2 + (isContractor ? 2 : 0),
)

const stats = computed(() => [
  { label: meta.metrics[0], value: total.value },
  { label: meta.metrics[1], value: rows.value.filter((row) => row.status === meta.statuses[1]).length },
  {
    label: meta.metrics[2],
    value: rows.value.filter((row) => row.status === (meta.statuses.includes('已确认') ? '已确认' : meta.statuses[meta.statuses.length - 1])).length,
  },
])
const statusSummary = computed(() =>
  meta.statuses.map((status) => ({
    status,
    count: rows.value.filter((row) => String(row.status) === status).length,
  })),
)

function canHandover(row: EntryRow): boolean {
  return eligibleContractorRow(row)
}

function toggleSelect(id: number, checked: boolean) {
  const next = new Set(selectedIds.value)
  if (checked) next.add(id)
  else next.delete(id)
  selectedIds.value = next
}

function handoverSummary(id: number | string): string {
  const items = getContractorHandovers(Number(id))
  if (!items.length) return ''
  return items
    .map((item) => {
      if (item.taken) return `${item.turnoverNo}·已接下`
      if (item.conflict) return `${item.turnoverNo}·争用拦截`
      return `${item.turnoverNo}·待接续`
    })
    .join('；')
}

function handoverCount(id: number | string): number {
  return getTurnoverHandoverItems(Number(id)).length
}

function openHandoverModal(row: EntryRow) {
  handoverModal.value = {
    turnoverNo: String(row['登记编号'] ?? row.id),
    status: String(row.status),
    receiver: String(row['接班人员'] ?? ''),
    items: getTurnoverHandoverItems(Number(row.id)),
  }
}

function formatTime(iso: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', { hour12: false })
}

async function submitBatch() {
  errorMessage.value = ''
  batchRejections.value = []
  if (selectedIds.value.size === 0) {
    errorMessage.value = '请先勾选要交班的施工日志'
    return
  }
  if (!handoverTargetId.value) {
    errorMessage.value = '请选择目标交接单'
    return
  }
  const outcome = submitContractorHandover(
    [...selectedIds.value],
    Number(handoverTargetId.value),
  )
  batchRejections.value = outcome.rejected
  if (!outcome.ok) {
    errorMessage.value = outcome.message
    return
  }
  errorMessage.value = outcome.message
  selectedIds.value = new Set()
  await reload()
}

function resetFilters() {
  filters.value = {}
  void reload()
}

async function exportRows() {
  errorMessage.value = ''
  try {
    await downloadEntries(meta.key, filters.value)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '导出失败'
  }
}

function openCreate() {
  createValues.value = Object.fromEntries(meta.fields.map((field) => [field, '']))
  errorMessage.value = ''
  showCreate.value = true
}

async function submitCreate() {
  creating.value = true
  errorMessage.value = ''
  try {
    const result = await createEntry(meta.key, createValues.value)
    if (!result.ok) throw new Error(result.message)
    showCreate.value = false
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '登记失败'
  } finally {
    creating.value = false
  }
}

async function runAction(action: string, row: EntryRow) {
  errorMessage.value = ''
  try {
    const result = await applyAction(meta.key, Number(row.id), action)
    if (!result.ok) throw new Error(result.message)
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '操作失败'
  }
}

let requestNumber = 0
async function reload() {
  const current = ++requestNumber
  errorMessage.value = ''
  try {
    const payload = await listEntries(meta.key, filters.value)
    if (current !== requestNumber) return
    rows.value = payload.items
    total.value = payload.total
    // 清掉已不在列表里的勾选，并刷新交接单下拉。
    const visibleIds = new Set(payload.items.map((row) => Number(row.id)))
    selectedIds.value = new Set([...selectedIds.value].filter((id) => visibleIds.has(id)))
    if (isContractor) {
      targetTurnovers.value = handoverTargetTurnovers()
      if (handoverTargetId.value && !targetTurnovers.value.some((item) => String(item.id) === handoverTargetId.value)) {
        handoverTargetId.value = ''
      }
    }
  } catch (error) {
    if (current === requestNumber) errorMessage.value = error instanceof Error ? error.message : '业务列表读取失败'
  }
}

onMounted(reload)
</script>
