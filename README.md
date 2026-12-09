# 管线巡检台

巡检班组沿管线路线记录隐患点，按区段核对巡检完成状态。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 管线区段 | `segment` | 管线区段 | 区段编号、起点桩号、终点桩号 |
| 巡检路线 | `patrol` | 巡检路线 | 路线名称、覆盖区段、巡检频次 |
| 隐患记录 | `finding` | 隐患记录 | 隐患类型、发现时刻、所在桩号 |
| 泄漏检测 | `leak` | 泄漏检测 | 检测方式、浓度读数、检测时刻 |
| 压力记录 | `pressure` | 压力记录 | 压力数值、记录桩号、记录时刻 |
| 腐蚀评估 | `corrosion` | 腐蚀评估 | 评估位置、腐蚀等级、检测方法 |
| 维修登记 | `repair` | 维修登记 | 维修编号、维修内容、下达时刻 |
| 阴极保护 | `cathodic` | 阴极保护 | 保护点位、电位读数、测量时刻 |
| 阀门台账 | `valve` | 阀门台账 | 阀门编号、开关状态、所在桩号 |
| 标志桩 | `marker` | 标志桩 | 桩号名称、桩体类型、埋设位置 |
| 穿越记录 | `crossing` | 穿越记录 | 穿越类型、穿越位置、防护措施 |
| 廊道巡查 | `rightofway` | 廊道巡查 | 巡查段落、侵占类型、发现时刻 |
| 涂层检测 | `coating` | 涂层检测 | 检测段落、涂层类型、破损程度 |
| 清管记录 | `pigging` | 清管记录 | 清管器编号、收发站名称、运行时刻 |
| 应急演练 | `drill` | 应急演练 | 演练主题、参与班组、演练日期 |
| 作业许可 | `permit` | 作业许可 | 许可编号、作业内容、有效期至 |
| 承包商日志 | `contractor` | 承包商日志 | 承包商名称、工作内容、施工日期 |
| 班组交接 | `turnover` | 班组交接 | 交班人员、接班人员、交接地点 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `pipeline-patrol:entries` 这一项，或调用 `resetModule(模块)`。

## 承包商日志批量交班

值班员在「承包商日志」勾选若干条**已确认、当班尚未做完**的施工日志，一次批量提交给指定的
**待确认**班组交接单；已撤回（`abnormal`）的日志不能提交。提交结果落到该交接单的待确认清单，
此时交接单仍为待确认，施工尚未实际交给接班人。接班员在「班组交接」核对具体施工编号并点
「确认记录」后，才真正接下可继续的施工。规则集中在 `frontend/src/domain/handover.ts`，
批次独立持久化在 `pipeline-patrol:handover-batches`。

- **接续互斥**：同一项施工（按「登记编号」识别）在多张未确认交接单里重复挂单时，
  先确认者独占；后确认的一方在交接清单里把该条标为「争用拦截」，写明施工编号与已生效的交接单。
- **部分成功**：同一交接单内无争用的施工照常接下；若单内条目全部被争用，交接单维持待确认。
- **撤回释放**：撤回一张已提出接续、尚未确认的交接单会释放其待接续占用，另一张交接单仍可接续同一施工。
- **刷新留痕**：已确认交接单刷新后仍可查到已接下的施工编号、接续状态与实际接班人。
- 存储按模块拆成独立 localStorage 键（`pipeline-patrol:module:<模块>`），清管归档等大表
  不会在交接确认的热路径上被整体重写；首次打开自动从旧的单键 `pipeline-patrol:entries` 迁移。

### 测试

```bash
cd frontend
npm test                 # vitest 业务规则与存储迁移单测（Node，零浏览器依赖）
CHROMIUM_BIN=<支持 Emulation.setCPUThrottlingRate 的 Chrome> npm run load:test
CHROMIUM_BIN=<同上> npm run ui:smoke   # 真实 DOM 端到端冒烟（北站 SG/JJ 场景）
```

`tests/load/load-test.mjs` 用零依赖的 Chrome DevTools Protocol 驱动浏览器：开启
`Emulation.setCPUThrottlingRate`（6 倍 CPU 降速）、预置 12000 条已归档清管记录，再用五份
彼此独立的试验档各把四条互不争用的已确认日志批量提交给同一张待确认交接单并确认。每次测量
「按下确认记录 → 浏览器开始执行下一次计时回调」的间隔，五次中位数阈值 75 ms；同时校验每次
刷新后仍查得到实际接下的四条施工、清管归档保留原数。系统自带的 Debian Chromium 可能裁掉了
该 CDP 命令，可用 Chrome for Testing（设 `CHROMIUM_BIN` 指向其 `chrome` 可执行文件）。
