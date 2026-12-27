/**
 * dsh-token-stats-xg 纯逻辑层单元测试（Node 内置 test runner）。
 * 运行：node --test tests/
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addCost,
  addUsage,
  appendArchiveLine,
  archiveFilePath,
  buildReport,
  countArchiveDuplicates,
  createSessionFold,
  dayKey,
  defaultCostPlan,
  emptyState,
  emptyUsage,
  encodeArchiveLine,
  estimateRouteCost,
  foldSessionEvents,
  foldToStored,
  foldUsageSample,
  hourKey,
  hourlyHistogram,
  isLocalProvider,
  loadArchiveText,
  loadState,
  mergedSessions,
  NO_TITLE_SENTINEL,
  normalizeUsage,
  parseArchiveLine,
  pushRecent,
  readArchiveFile,
  renderReport,
  rewriteArchive,
  routeFromEvent,
  routeLabel,
  sampleFromEvent,
  sanitizeStoredSession,
  saveState,
  saveStateAsync,
  scanArchiveText,
  selectTitleBackfillTargets,
  serializeArchive,
  shouldCompactArchive,
  shouldRunTitleBackfill,
  stateFilePath,
  titleFromEvent,
  totalTokens,
  usageEqual,
  usageFromStream,
  zeroCost,
} from '../lib/logic.js'

const ts = (s) => new Date(s).getTime()
const DAY_A = ts('2026-08-20T10:00:00') // 本地 08-20
const DAY_B = ts('2026-08-21T09:30:00') // 本地 08-21
const NOW = ts('2026-08-21T12:00:00')
const PLAN = defaultCostPlan()

const ev = (type, time, data) => ({ type, time, data })

/** 与插件入口一致的折叠驱动（路由跟踪 + 样本提取 + 折叠） */
function foldLog(events, meta = { createdAt: 0 }) {
  const fold = createSessionFold(meta)
  for (const event of events) {
    const route = routeFromEvent(event)
    if (route !== null) fold.route = route
    const sample = sampleFromEvent(event, fold.route)
    if (sample === null) continue
    foldUsageSample(fold, sample)
  }
  return fold
}

const U = (inputTokens, outputTokens, extra = {}) => ({
  inputTokens,
  outputTokens,
  cacheReadTokens: extra.cacheReadTokens ?? 0,
  cacheWriteTokens: extra.cacheWriteTokens ?? 0,
  reasoningTokens: extra.reasoningTokens ?? 0,
})

// ---------- normalizeUsage / 基础 ----------

test('normalizeUsage：合法记录归一化（缺省可选桶补 0）', () => {
  assert.deepEqual(normalizeUsage({ inputTokens: 10, outputTokens: 5 }), U(10, 5))
  assert.deepEqual(
    normalizeUsage({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 7 }),
    U(1, 2, { cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 7 }),
  )
})

test('normalizeUsage：非法记录返回 null', () => {
  assert.equal(normalizeUsage(null), null)
  assert.equal(normalizeUsage(42), null)
  assert.equal(normalizeUsage({ outputTokens: 1 }), null) // 缺 inputTokens
  assert.equal(normalizeUsage({ inputTokens: 1 }), null) // 缺 outputTokens
  assert.equal(normalizeUsage({ inputTokens: -1, outputTokens: 1 }), null)
  assert.equal(normalizeUsage({ inputTokens: '10', outputTokens: 1 }), null)
})

test('totalTokens：输入三桶 + 输出，推理不重复计', () => {
  assert.equal(totalTokens(U(100, 50, { cacheReadTokens: 30, cacheWriteTokens: 5, reasoningTokens: 20 })), 185)
  assert.equal(totalTokens(emptyUsage()), 0)
})

test('dayKey：本地日期键', () => {
  assert.equal(dayKey(DAY_A), '2026-08-20')
  assert.equal(dayKey(DAY_B), '2026-08-21')
})

test('routeLabel：null → unknown', () => {
  assert.equal(routeLabel(null), 'unknown')
  assert.equal(routeLabel({ provider: 'p', model: 'm' }), 'p/m')
})

test('titleFromEvent：提取 session/title 标题并去空白；其他事件返回 undefined', () => {
  assert.equal(titleFromEvent(ev('session/title', 1, { title: '  配置修复  ' })), '配置修复')
  assert.equal(titleFromEvent(ev('session/title', 1, { title: '   ' })), undefined)
  assert.equal(titleFromEvent(ev('assistant/message', 1, {})), undefined)
  assert.equal(titleFromEvent(ev('turn/start', 1, null)), undefined)
})

// ---------- 折叠（去重累加） ----------

test('fold：chunk 样本被同步骤 message 最终样本替换，不重复计数', () => {
  const fold = foldLog([
    ev('assistant/chunk', DAY_A, { turn: 0, step: 0, chunk: { type: 'usage', usage: { inputTokens: 100, outputTokens: 10 } } }),
    ev('assistant/message', DAY_A, {
      turn: 0, step: 0,
      usage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 7 },
      message: { source: { provider: 'p1', model: 'm1' } },
    }),
  ])
  assert.equal(fold.requests, 1)
  assert.deepEqual(fold.totals, U(100, 50, { reasoningTokens: 7 }))
  assert.equal(fold.last.step, 0)
})

test('fold：新步骤样本才计入请求数（跨日按日归属）', () => {
  const fold = foldLog([
    ev('request/header', DAY_A, { header: { config: { provider: 'p1', model: 'm1' } }, reason: 'initial' }),
    ev('assistant/message', DAY_A, {
      turn: 0, step: 0,
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 5 },
      message: { source: { provider: 'p1', model: 'm1' } },
    }),
    ev('assistant/chunk', DAY_B, { turn: 0, step: 1, chunk: { type: 'usage', usage: { inputTokens: 200, outputTokens: 20, cacheWriteTokens: 3 } } }),
    ev('assistant/message', DAY_B, {
      turn: 0, step: 1,
      usage: { inputTokens: 200, outputTokens: 80, cacheWriteTokens: 3 },
      message: { source: { provider: 'p2', model: 'm2' } },
    }),
  ])
  assert.equal(fold.requests, 2)
  assert.deepEqual(fold.totals, U(300, 130, { cacheReadTokens: 5, cacheWriteTokens: 3 }))
  const dayA = fold.byDay['2026-08-20']
  const dayB = fold.byDay['2026-08-21']
  assert.deepEqual(dayA.usage, U(100, 50, { cacheReadTokens: 5 }))
  assert.equal(dayA.requests, 1)
  assert.deepEqual(dayB.usage, U(200, 80, { cacheWriteTokens: 3 }))
  // 步骤1 的 chunk 样本归属路由为 p1/m1（最近路由），message 最终样本归属 p2/m2：
  // 替换后 p2/m2 持有该步骤用量，p1/m1 只保留步骤0
  assert.deepEqual(fold.byDay['2026-08-21'].byRoute['p2/m2'].usage, U(200, 80, { cacheWriteTokens: 3 }))
  assert.equal(fold.byDay['2026-08-21'].byRoute['p1/m1'], undefined)
  assert.deepEqual(fold.byDay['2026-08-20'].byRoute['p1/m1'].usage, U(100, 50, { cacheReadTokens: 5 }))
})

test('fold：无 message 的失败请求保留 chunk 样本（请求级兜底）', () => {
  const fold = foldLog([
    ev('request/context', DAY_A, { provider: 'p1', model: 'm1' }),
    ev('assistant/chunk', DAY_A, { turn: 0, step: 0, chunk: { type: 'usage', usage: { inputTokens: 77, outputTokens: 0 } } }),
    // 请求失败：没有 assistant/message，也没有下一个步骤
  ])
  assert.equal(fold.requests, 1)
  assert.deepEqual(fold.totals, U(77, 0))
  assert.deepEqual(fold.byDay['2026-08-20'].byRoute['p1/m1'].usage, U(77, 0))
})

test('foldSessionEvents：fork 继承前缀只折叠会话自身事件，不重复计父会话历史', () => {
  // 父会话两个 turn 的用量（归属父会话条目，fork 种子会把它们带进子会话日志前缀）
  const parentLog = [
    ev('assistant/message', DAY_A, {
      turn: 1, step: 0,
      usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 2000 },
      message: { source: { provider: 'p1', model: 'm1' } },
    }),
    ev('assistant/message', DAY_A, {
      turn: 2, step: 0,
      usage: { inputTokens: 3000, outputTokens: 200, cacheReadTokens: 4000 },
      message: { source: { provider: 'p1', model: 'm1' } },
    }),
  ]
  // fork 子会话完整日志 = 种子（父前缀，= DSH inheritedEventCount）+ 自身事件
  const inheritedCount = parentLog.length
  const childOwn = [
    ev('assistant/message', DAY_B, {
      turn: 3, step: 0,
      usage: { inputTokens: 50, outputTokens: 10 },
      message: { source: { provider: 'p2', model: 'm2' } },
    }),
  ]
  const childFullLog = [...parentLog, ...childOwn]

  // 当前入口语义：只折叠 session.ownEvents()（inheritedCount 起的尾段）
  const fold = createSessionFold({ createdAt: 0 })
  foldSessionEvents(fold, childFullLog.slice(inheritedCount))
  assert.equal(fold.requests, 1)
  assert.deepEqual(fold.totals, U(50, 10))
  assert.equal(fold.lastActivity, DAY_B)
  assert.equal(Object.keys(fold.byDay).length, 1) // 父历史的 DAY_A 桶不出现
  assert.deepEqual(fold.byDay[dayKey(DAY_B)].usage, U(50, 10))

  // 旧行为锚点（≤1.4.0 整段折叠完整日志）：父历史被重复计入子条目
  const legacy = createSessionFold({ createdAt: 0 })
  foldSessionEvents(legacy, childFullLog)
  assert.equal(legacy.requests, 3)
  assert.deepEqual(legacy.totals, U(4050, 310, { cacheReadTokens: 6000 }))
})

test('fold：同步骤等值样本重复到达不产生变化', () => {
  const fold = foldLog([
    ev('assistant/chunk', DAY_A, { turn: 0, step: 0, chunk: { type: 'usage', usage: { inputTokens: 10, outputTokens: 1 } } }),
    ev('assistant/message', DAY_A, {
      turn: 0, step: 0,
      usage: { inputTokens: 10, outputTokens: 1 },
      message: { source: { provider: 'p1', model: 'm1' } },
    }),
  ])
  assert.equal(fold.requests, 1)
  assert.deepEqual(fold.totals, U(10, 1))
})

test('fold：跨日替换样本在旧日桶中做减法', () => {
  const fold = createSessionFold({ createdAt: 0 })
  foldUsageSample(fold, { turn: 0, step: 0, time: DAY_A, route: null, source: 'chunk', usage: U(100, 10) })
  // 同一 (turn, step) 的最终样本时间落在次日（跨午夜长步骤），路由也变了
  foldUsageSample(fold, { turn: 0, step: 0, time: DAY_B, route: { provider: 'p', model: 'm' }, source: 'message', usage: U(100, 50) })
  assert.equal(fold.requests, 1)
  assert.deepEqual(fold.totals, U(100, 50))
  // 旧日桶用量被减回 0；请求数归属保持在首样本所在日；路由条目被清理
  const dayA = fold.byDay[dayKey(DAY_A)]
  assert.ok(dayA !== undefined)
  assert.equal(dayA.requests, 1)
  assert.ok(usageEqual(dayA.usage, emptyUsage()))
  assert.equal(dayA.byRoute['unknown'], undefined)
  assert.deepEqual(fold.byDay[dayKey(DAY_B)].usage, U(100, 50))
  assert.deepEqual(fold.byDay[dayKey(DAY_B)].byRoute['p/m'].usage, U(100, 50))
  assert.equal(fold.byDay[dayKey(DAY_B)].byRoute['p/m'].requests, 1)
})

test('折叠：session/title 事件记录标题（后到者胜），foldToStored 携带', () => {
  const fold = createSessionFold({ createdAt: 0 })
  // 与插件入口一致：仅当 titleFromEvent 返回非 undefined 时才赋值
  const first = titleFromEvent(ev('session/title', 1, { title: 'Alpha 主题' }))
  if (first !== undefined) fold.title = first
  const second = titleFromEvent(ev('session/title', 2, { title: 'Beta 主题' }))
  if (second !== undefined) fold.title = second
  assert.equal(foldToStored(fold).title, 'Beta 主题')
  // 空白标题提取为 undefined：不覆盖已有标题
  assert.equal(titleFromEvent(ev('session/title', 3, { title: '   ' })), undefined)
  assert.equal(foldToStored(fold).title, 'Beta 主题')
  // 无标题事件：字段省略
  assert.equal(foldToStored(createSessionFold({ createdAt: 0 })).title, undefined)
})

test('foldToStored：丢弃内存态 last/route，保留聚合值', () => {
  const fold = foldLog([
    ev('assistant/message', DAY_A, {
      turn: 0, step: 0,
      usage: { inputTokens: 1, outputTokens: 2 },
      message: { source: { provider: 'p', model: 'm' } },
    }),
  ])
  const stored = foldToStored(fold)
  assert.ok('last' in stored === false)
  assert.ok('route' in stored === false)
  assert.equal(stored.requests, 1)
  assert.deepEqual(stored.totals, U(1, 2))
  assert.equal(stored.lastActivity, DAY_A)
  // 小时桶随折叠持久化（DAY_A = 2026-08-20T10:00 本地）
  assert.deepEqual(stored.byHour[hourKey(DAY_A)], { requests: 1, usage: U(1, 2) })
})

// ---------- 事件提取 ----------

test('sampleFromEvent：只提取 usage 样本', () => {
  assert.equal(sampleFromEvent(ev('assistant/chunk', DAY_A, { turn: 0, step: 0, chunk: { type: 'text', text: 'hi' } }), null), null)
  assert.equal(sampleFromEvent(ev('assistant/chunk', DAY_A, { turn: 0, step: 0, chunk: { type: 'usage', usage: { inputTokens: 'x', outputTokens: 1 } } }), null), null)
  assert.equal(sampleFromEvent(ev('tool/call', DAY_A, { callId: 'c1' }), null), null)
  assert.equal(sampleFromEvent(ev('assistant/message', DAY_A, { turn: 0, step: 0, message: {} }), null), null) // 无 usage

  const sample = sampleFromEvent(
    ev('assistant/message', DAY_A, {
      turn: 1, step: 2,
      usage: { inputTokens: 3, outputTokens: 4 },
      message: { source: { provider: 'p9', model: 'm9' } },
    }),
    null,
  )
  assert.equal(sample.turn, 1)
  assert.equal(sample.step, 2)
  assert.equal(sample.source, 'message')
  assert.deepEqual(sample.route, { provider: 'p9', model: 'm9' })
  assert.deepEqual(sample.usage, U(3, 4))
})

test('sampleFromEvent：历史 v0 回灌的 chunk 样本归属调用方传入的最近路由', () => {
  // 现词表里没有 assistant/chunk（v1→v2 迁移把它嵌进 assistant/message.stream）；
  // 只有 worker 的 v0 宽容回灌会喂进来，故保留该分支。
  const sample = sampleFromEvent(
    ev('assistant/chunk', DAY_A, { turn: 0, step: 0, chunk: { type: 'usage', usage: { inputTokens: 3, outputTokens: 4 } } }),
    { provider: 'pc', model: 'mc' },
  )
  assert.deepEqual(sample.route, { provider: 'pc', model: 'mc' })
  assert.equal(sample.source, 'chunk')
})

test('sampleFromEvent：message 缺 usage 时回退内嵌流的 usage 记录，缺 source 回退最近路由', () => {
  const sample = sampleFromEvent(
    ev('assistant/message', DAY_A, {
      turn: 2, step: 3,
      message: {},
      stream: [
        { type: 'text-chunks', time0: DAY_A + 100, dt: [0], texts: ['hi'] },
        { type: 'chunk', time: DAY_A + 900, chunk: { type: 'usage', usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 4 } } },
      ],
    }),
    { provider: 'pl', model: 'ml' },
  )
  assert.ok(sample !== null)
  assert.equal(sample.source, 'message')
  assert.deepEqual(sample.usage, U(12, 3, { cacheReadTokens: 4 }))
  assert.deepEqual(sample.route, { provider: 'pl', model: 'ml' })
})

test('usageFromStream：只认裸 chunk 记录里的 usage，打包 run 与非法输入不算', () => {
  assert.deepEqual(
    usageFromStream([{ type: 'chunk', time: DAY_A, chunk: { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } } }]),
    U(5, 2),
  )
  assert.equal(usageFromStream([{ type: 'text-chunks', time0: DAY_A, dt: [0], texts: ['a'] }]), null)
  assert.equal(usageFromStream([{ type: 'chunk', time: DAY_A, chunk: { type: 'usage', usage: { outputTokens: 1 } } }]), null)
  assert.equal(usageFromStream(undefined), null)
})

test('routeFromEvent：request/context 与 request/header 提取路由', () => {
  assert.deepEqual(routeFromEvent(ev('request/context', DAY_A, { provider: 'p', model: 'm' })), { provider: 'p', model: 'm' })
  assert.deepEqual(routeFromEvent(ev('request/header', DAY_A, { header: { config: { provider: 'p', model: 'm' } } })), { provider: 'p', model: 'm' })
  assert.equal(routeFromEvent(ev('request/header', DAY_A, { header: { config: { provider: 'p', model: '' } } })), null)
  assert.equal(routeFromEvent(ev('step/start', DAY_A, { turn: 0, step: 0 })), null)
  assert.equal(routeFromEvent(ev('request/context', DAY_A, { provider: 'p' })), null) // 缺 model
})

// ---------- 状态持久化 ----------

test('saveState/loadState：往返一致；文件缺失/损坏回退空状态', () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-stats-'))
  try {
    const file = stateFilePath(dir)
    assert.deepEqual(loadState(file), emptyState()) // 不存在

    const state = {
      version: 1,
      sessions: {
        'session-1': {
          cwd: 'D:\\work',
          createdAt: DAY_A,
          requests: 3,
          totals: U(10, 20, { cacheReadTokens: 2 }),
          lastActivity: DAY_B,
          byDay: {
            '2026-08-20': { requests: 2, usage: U(4, 8), byRoute: { 'p/m': { requests: 2, usage: U(4, 8) } } },
            '2026-08-21': { requests: 1, usage: U(6, 12, { cacheReadTokens: 2 }), byRoute: {} },
          },
          byHour: {
            '2026-08-20T10': { requests: 2, usage: U(4, 8) },
            '2026-08-21T09': { requests: 1, usage: U(6, 12, { cacheReadTokens: 2 }) },
          },
        },
      },
    }
    saveState(file, state)
    const reloaded = loadState(file)
    assert.deepEqual(reloaded, state)

    // title 字段往返保留
    state.sessions['session-1'].title = '标题 X'
    saveState(file, state)
    assert.equal(loadState(file).sessions['session-1'].title, '标题 X')

    writeFileSync(file, '{ not json', 'utf8')
    assert.deepEqual(loadState(file), emptyState()) // 损坏
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 报告 ----------

function twoSessionState() {
  const state = emptyState()
  state.sessions['session-aaa'] = {
    cwd: 'D:\\proj-a',
    agentPreset: 'cordis',
    createdAt: DAY_A - 1000,
    requests: 3,
    totals: U(100, 50, { cacheReadTokens: 10 }),
    lastActivity: DAY_B,
    byDay: {
      '2026-08-20': { requests: 2, usage: U(40, 20, { cacheReadTokens: 10 }), byRoute: { 'p1/m1': { requests: 2, usage: U(40, 20, { cacheReadTokens: 10 }) } } },
      '2026-08-21': { requests: 1, usage: U(60, 30), byRoute: { 'p1/m1': { requests: 1, usage: U(60, 30) } } },
    },
  }
  state.sessions['session-bbb'] = {
    createdAt: DAY_A,
    requests: 1,
    totals: U(10, 5),
    lastActivity: DAY_A,
    byDay: {
      '2026-08-20': { requests: 1, usage: U(10, 5), byRoute: { 'p2/m2': { requests: 1, usage: U(10, 5) } } },
    },
  }
  return state
}

test('buildReport：全部历史窗口（总量/按会话/按日/按模型）', () => {
  const report = buildReport(twoSessionState(), { now: NOW, recent: [], costPlan: PLAN })
  assert.equal(report.windowDays, null)
  assert.equal(report.total.requests, 4)
  assert.deepEqual(report.total.usage, U(110, 55, { cacheReadTokens: 10 }))
  assert.equal(report.total.totalTokens, 175)
  assert.equal(report.sessionCount, 2)
  assert.equal(report.trackedSessionCount, 2)
  // bySession 按 totalTokens 降序
  assert.equal(report.bySession[0].sessionId, 'session-aaa')
  assert.equal(report.bySession[1].sessionId, 'session-bbb')
  assert.equal(report.bySession[0].cwd, 'D:\\proj-a')
  assert.deepEqual(report.bySession[0].routes, ['p1/m1'])
  // byDay 升序
  assert.deepEqual(report.byDay.map(d => d.day), ['2026-08-20', '2026-08-21'])
  assert.equal(report.byDay[0].requests, 3)
  // byRoute 降序：p1/m1 = (40+20+10) + (60+30) = 160
  assert.equal(report.byRoute[0].route, 'p1/m1')
  assert.equal(report.byRoute[0].totalTokens, 160)
  assert.equal(report.byRoute[0].requests, 3)
})

test('buildReport：days 窗口只计窗口内用量（byRoute 同步过滤）', () => {
  const report = buildReport(twoSessionState(), { now: NOW, days: 1, recent: [], costPlan: PLAN })
  assert.equal(report.windowFrom, '2026-08-21')
  assert.equal(report.total.requests, 1)
  assert.deepEqual(report.total.usage, U(60, 30))
  assert.equal(report.sessionCount, 1)
  assert.equal(report.bySession[0].sessionId, 'session-aaa')
  assert.equal(report.byRoute.length, 1)
  assert.equal(report.byRoute[0].route, 'p1/m1')
  assert.deepEqual(report.byDay.map(d => d.day), ['2026-08-21'])
})

test('buildReport：sessionId 前缀过滤', () => {
  const report = buildReport(twoSessionState(), { now: NOW, sessionId: 'session-b', recent: [], costPlan: PLAN })
  assert.equal(report.sessionCount, 1)
  assert.equal(report.bySession[0].sessionId, 'session-bbb')
  assert.equal(report.total.requests, 1)
  assert.equal(report.trackedSessionCount, 2)
})

test('buildReport：limit 限制 bySession 行数（total 不受影响）', () => {
  const report = buildReport(twoSessionState(), { now: NOW, limit: 1, recent: [], costPlan: PLAN })
  assert.equal(report.bySession.length, 1)
  assert.equal(report.bySession[0].sessionId, 'session-aaa')
  assert.equal(report.total.requests, 4) // 总量仍含两个会话
})

test('buildReport：recent 按窗口过滤且倒序', () => {
  const recent = [
    { time: DAY_A, sessionId: 'session-aaa', route: { provider: 'p1', model: 'm1' }, source: 'message', usage: U(40, 20) },
    { time: DAY_B, sessionId: 'session-bbb', route: null, source: 'chunk', usage: U(1, 2) },
    { time: NOW, sessionId: 'session-aaa', route: { provider: 'p1', model: 'm1' }, source: 'message', usage: U(60, 30) },
  ]
  const full = buildReport(twoSessionState(), { now: NOW, recent, costPlan: PLAN })
  // 倒序：[NOW(p1/m1), DAY_B(route null), DAY_A(p1/m1)]
  assert.equal(full.recent.length, 3)
  assert.equal(full.recent[0].time, NOW)
  assert.equal(full.recent[1].routeLabel, 'unknown')
  assert.equal(full.recent[2].routeLabel, 'p1/m1')
  const windowed = buildReport(twoSessionState(), { now: NOW, days: 1, recent, costPlan: PLAN })
  assert.deepEqual(windowed.recent.map(c => c.time), [NOW, DAY_B])
})

test('buildReport：bySession/recent 行携带会话标题；recent 标题从状态解析', () => {
  const state = twoSessionState()
  state.sessions['session-aaa'].title = '项目A 调试'
  const recent = [
    { time: DAY_B, sessionId: 'session-aaa', route: null, source: 'message', usage: U(10, 5) },
    { time: DAY_A, sessionId: 'session-bbb', route: null, source: 'chunk', usage: U(1, 2) },
  ]
  const report = buildReport(state, { now: NOW, recent, costPlan: PLAN })
  assert.equal(report.bySession[0].title, '项目A 调试')
  assert.equal(report.bySession[1].title, undefined)
  assert.equal(report.recent[0].title, '项目A 调试') // 标题从状态解析（缓冲条目本身不含）
  assert.equal(report.recent[1].title, undefined)
})

// ---------- 渲染 ----------

test('renderReport：关键段落齐全', () => {
  const report = buildReport(twoSessionState(), {
    now: NOW,
    recent: [{ time: NOW, sessionId: 'session-aaa', route: { provider: 'p1', model: 'm1' }, source: 'message', usage: U(60, 30) }],
    costPlan: PLAN,
  })
  const text = renderReport(report)
  assert.ok(text.includes('【Token 用量统计】'))
  assert.ok(text.includes('全部历史'))
  assert.ok(text.includes('按模型'))
  assert.ok(text.includes('p1/m1'))
  assert.ok(text.includes('按日'))
  assert.ok(text.includes('按会话'))
  assert.ok(text.includes('最近调用'))
  assert.ok(text.includes('合计'))
})

test('renderReport：标题优先展示（标题 + 短 id），无标题回退 id', () => {
  const state = twoSessionState()
  state.sessions['session-aaa'].title = '项目A 调试'
  const report = buildReport(state, {
    now: NOW,
    recent: [{ time: NOW, sessionId: 'session-aaa', route: { provider: 'p1', model: 'm1' }, source: 'message', usage: U(60, 30) }],
    costPlan: PLAN,
  })
  const text = renderReport(report)
  assert.ok(text.includes('项目A 调试（session-aaa）')) // 按会话
  assert.ok(text.includes('项目A 调试（session-aaa）')) // 最近调用（同短 id）
  // 无标题会话行仍显示 id
  assert.ok(text.includes('session-bbb'))
  const plain = renderReport(buildReport(twoSessionState(), { now: NOW, recent: [], costPlan: PLAN }))
  assert.ok(plain.includes('session-aaa'))
})

// ---------- 环形缓冲 ----------

test('pushRecent：超限丢弃最旧条目', () => {
  const buffer = []
  for (let i = 0; i < 5; i += 1) {
    pushRecent(buffer, 3, { time: i, sessionId: 's', route: null, source: 'message', usage: U(i, 0) })
  }
  assert.equal(buffer.length, 3)
  assert.deepEqual(buffer.map(c => c.time), [2, 3, 4])
})

test('addUsage：逐桶累加', () => {
  assert.deepEqual(addUsage(U(1, 2, { cacheReadTokens: 3 }), U(4, 5, { cacheWriteTokens: 6, reasoningTokens: 7 })), U(5, 7, { cacheReadTokens: 3, cacheWriteTokens: 6, reasoningTokens: 7 }))
})

// ---------- 小时直方图 ----------

test('hourlyHistogram：从全量会话视图聚合持久化小时桶（当日 24 桶，含零桶）', () => {
  const now = ts('2026-08-21T12:30:00')
  const sessions = {
    'session-a': {
      createdAt: 0, requests: 2, totals: U(30, 3), lastActivity: now, byDay: {},
      byHour: {
        '2026-08-21T11': { requests: 1, usage: U(10, 1) },
        '2026-08-21T12': { requests: 1, usage: U(20, 2) },
      },
    },
    'session-b': {
      createdAt: 0, requests: 2, totals: U(14, 6), lastActivity: now, byDay: {},
      byHour: {
        '2026-08-21T12': { requests: 1, usage: U(3, 3, { cacheReadTokens: 4 }) },
        '2026-08-20T23': { requests: 1, usage: U(99, 9) }, // 前一日，不计
        '2026-08-21T25': { requests: 1, usage: U(88, 8) }, // 非法小时，不计
      },
    },
  }
  const rows = hourlyHistogram(sessions, now)
  assert.equal(rows.length, 24)
  assert.equal(rows[0].hour, '00')
  assert.equal(rows[23].hour, '23')
  const byHour = new Map(rows.map(r => [r.hour, r]))
  assert.equal(byHour.get('11').requests, 1)
  assert.equal(byHour.get('11').usage.inputTokens, 10)
  assert.equal(byHour.get('12').requests, 2) // 两会话同小时聚合
  assert.equal(byHour.get('12').usage.inputTokens, 23)
  assert.equal(byHour.get('12').usage.cacheReadTokens, 4)
  assert.equal(byHour.get('12').totalTokens, totalTokens(U(23, 5, { cacheReadTokens: 4 })))
  assert.equal(byHour.get('09').requests, 0) // 零桶
  assert.equal(rows.reduce((sum, r) => sum + r.requests, 0), 3) // 只计当日 3 次调用（a 的 11/12 点 + b 的 12 点）
  assert.equal(rows.reduce((sum, r) => sum + r.totalTokens, 0), totalTokens(U(33, 6, { cacheReadTokens: 4 })))
})

test('hourlyHistogram：空视图返回全零轴；桶起点为当日整点', () => {
  const now = ts('2026-08-21T12:30:00')
  const rows = hourlyHistogram({}, now)
  assert.equal(rows.length, 24)
  assert.ok(rows.every(r => r.requests === 0 && r.totalTokens === 0))
  assert.equal(rows[0].time, ts('2026-08-21T00:00:00'))
  assert.equal(rows[12].time, ts('2026-08-21T12:00:00'))
  assert.equal(rows[23].time, ts('2026-08-21T23:00:00'))
})

test('foldUsageSample：小时桶随样本累计（新步骤 +1 请求、替换减旧加新、跨小时转移）', () => {
  const fold = createSessionFold({ createdAt: 0 })
  const H11 = ts('2026-08-21T11:10:00')
  const H12 = ts('2026-08-21T12:10:00')
  const sample = (turn, step, time, usage) => ({ turn, step, time, route: { provider: 'p', model: 'm' }, source: 'message', usage })
  // 新步骤：小时桶 +1 请求
  foldUsageSample(fold, sample(1, 1, H11, U(10, 5)))
  assert.equal(fold.byHour[hourKey(H11)].requests, 1)
  assert.deepEqual(fold.byHour[hourKey(H11)].usage, U(10, 5))
  // 同步骤替换（跨小时）：旧小时清零清理，计数转到新小时
  foldUsageSample(fold, sample(1, 1, H12, U(20, 7)))
  assert.equal(fold.byHour[hourKey(H11)], undefined)
  assert.equal(fold.byHour[hourKey(H12)].requests, 1)
  assert.deepEqual(fold.byHour[hourKey(H12)].usage, U(20, 7))
  // 相同用量替换：无操作
  foldUsageSample(fold, sample(1, 1, H12, U(20, 7)))
  assert.equal(fold.byHour[hourKey(H12)].requests, 1)
  // 同小时新步骤：请求累加
  foldUsageSample(fold, sample(2, 1, H12, U(1, 1)))
  assert.equal(fold.byHour[hourKey(H12)].requests, 2)
  assert.deepEqual(fold.byHour[hourKey(H12)].usage, U(21, 8))
  // foldToStored 携带 byHour
  assert.deepEqual(foldToStored(fold).byHour[hourKey(H12)], { requests: 2, usage: U(21, 8) })
})

test('sanitizeStoredSession：小时桶缺失/非法宽容（缺失视为空，非法条目跳过）', () => {
  const base = { createdAt: 0, requests: 0, totals: U(0, 0), lastActivity: 0, byDay: {} }
  assert.deepEqual(sanitizeStoredSession(base), { createdAt: 0, requests: 0, totals: U(0, 0), lastActivity: 0, byDay: {}, byHour: {} })
  const parsed = sanitizeStoredSession({
    ...base,
    byHour: {
      '2026-08-21T12': { requests: 2, usage: U(3, 4) },
      '2026-08-21T13': { requests: -1, usage: { inputTokens: 'x', outputTokens: 1 } }, // usage 非法，跳过
      '2026-08-21T14': 'not object', // 非对象，跳过
      '2026-08-21T15': { usage: U(1, 1) }, // requests 缺失 → 0
    },
  })
  assert.deepEqual(parsed.byHour['2026-08-21T12'], { requests: 2, usage: U(3, 4) })
  assert.equal('2026-08-21T13' in parsed.byHour, false)
  assert.equal('2026-08-21T14' in parsed.byHour, false)
  assert.deepEqual(parsed.byHour['2026-08-21T15'], { requests: 0, usage: U(1, 1) })
})

// ---------- 费用估算 ----------

test('estimateRouteCost：DeepSeek 命中/未命中/输出分档，缓存写归未命中', () => {
  // deepseek-v4-flash 空闲价（2026-09-10 调价版）：miss 1 / hit 0.02 / out 4（元/百万）
  // miss = (1,000,000 + 100,000)/1e6 × 1 = 1.10；hit = 2,000,000/1e6 × 0.02 = 0.04
  // out = 500,000/1e6 × 4 = 2.00 → deepseek 合计 3.14
  const cost = estimateRouteCost(
    'deepseek-official/deepseek-v4-flash',
    U(1_000_000, 500_000, { cacheReadTokens: 2_000_000, cacheWriteTokens: 100_000 }),
    PLAN,
  )
  assert.deepEqual(cost, { deepseekYuan: 3.14, localYuan: 0, remoteYuan: 3.14, savedYuan: 0, totalYuan: 3.14 })
})

test('estimateRouteCost：DeepSeek 模型不在价目表内不计费', () => {
  assert.deepEqual(estimateRouteCost('deepseek-official/other-model', U(1, 1), PLAN), zeroCost())
})

test('estimateRouteCost：deepseek-flash（官方 API 名）按 v4-flash 价档计费', () => {
  // 与 deepseek-v4-flash 同价：miss = (1M+100K)/1e6 × 1 = 1.10；
  // hit = 2M/1e6 × 0.02 = 0.04；out = 500K/1e6 × 4 = 2.00 → 合计 3.14
  const cost = estimateRouteCost(
    'deepseek-official/deepseek-flash',
    U(1_000_000, 500_000, { cacheReadTokens: 2_000_000, cacheWriteTokens: 100_000 }),
    PLAN,
  )
  assert.deepEqual(cost, { deepseekYuan: 3.14, localYuan: 0, remoteYuan: 3.14, savedYuan: 0, totalYuan: 3.14 })
})

test('estimateRouteCost：本地按 GPU 负载折算电费（输出/未命中输入，缓存读不计）', () => {
  // 默认：decode 50 tok/s、prefill 1000 tok/s、600W、0.6 元/kWh
  // 输出 1M → 20000s；未命中输入 1M → 1000s；共 21000s = 3.5 kWh = 2.1 元
  const cost = estimateRouteCost('llama-local/Qwen-x', U(1_000_000, 1_000_000), PLAN)
  assert.ok(Math.abs(cost.localYuan - 2.1) < 1e-9)
  // Qwen-x 不在价目表 → 兜底 flash 价：miss 1M×1 + out 1M×4 = 5.0
  assert.ok(Math.abs(cost.remoteYuan - 5.0) < 1e-9)
  assert.ok(Math.abs(cost.savedYuan - 2.9) < 1e-9)
  assert.equal(cost.deepseekYuan, 0)
  assert.ok(Math.abs(cost.totalYuan - cost.localYuan) < 1e-9)
  // 缓存读不折算 GPU 时间：大量缓存读电费为 0，但远端等价仍按命中价计
  const cacheOnly = estimateRouteCost('llama-local/Qwen-x', U(0, 0, { cacheReadTokens: 100_000_000 }), PLAN)
  assert.equal(cacheOnly.localYuan, 0)
  assert.ok(Math.abs(cacheOnly.remoteYuan - 2.0) < 1e-9) // 100M × 0.02/百万
  assert.ok(Math.abs(cacheOnly.savedYuan - 2.0) < 1e-9)
  // 纯输出 1M → 20000s = 3.3333 kWh = 2.0 元；远端等价 = 1M × 4 = 4.0
  const outOnly = estimateRouteCost('llama-local/Qwen-x', U(0, 1_000_000), PLAN)
  assert.ok(Math.abs(outOnly.localYuan - 2.0) < 1e-9)
  assert.ok(Math.abs(outOnly.remoteYuan - 4.0) < 1e-9)
  assert.ok(Math.abs(outOnly.savedYuan - 2.0) < 1e-9)
})

test('estimateRouteCost：未知/未配置计费的 route 为零费用', () => {
  assert.deepEqual(estimateRouteCost('unknown', U(1, 1), PLAN), zeroCost())
  assert.deepEqual(estimateRouteCost('other-provider/m', U(1, 1), PLAN), zeroCost())
  assert.deepEqual(estimateRouteCost('no-slash', U(1, 1), PLAN), zeroCost())
})

test('estimateRouteCost：本地路由按同名模型估算等价远端费用与折算节约', () => {
  // 同名映射：llama-local/deepseek-v4-flash 按 deepseek-v4-flash 官网价计
  // 远端等价 = 3.14（同 DeepSeek 分档）；电费 = 11100s = 1.85kWh × 0.6 = 1.11 元
  const cost = estimateRouteCost(
    'llama-local/deepseek-v4-flash',
    U(1_000_000, 500_000, { cacheReadTokens: 2_000_000, cacheWriteTokens: 100_000 }),
    PLAN,
  )
  assert.equal(cost.deepseekYuan, 0)
  assert.ok(Math.abs(cost.localYuan - 1.11) < 1e-9)
  assert.ok(Math.abs(cost.remoteYuan - 3.14) < 1e-9)
  assert.ok(Math.abs(cost.savedYuan - 2.03) < 1e-9)
  assert.ok(Math.abs(cost.totalYuan - cost.localYuan) < 1e-9)
})

test('estimateRouteCost：localToRemoteModel 精确映射覆盖同名查找', () => {
  const plan = { ...PLAN, localToRemoteModel: { 'Qwen-x': 'deepseek-v4-flash' } }
  // 映射后按 deepseek-v4-flash 价：miss 1.10 + hit 0.04 + out 2.00 = 3.14
  const cost = estimateRouteCost(
    'llama-local/Qwen-x',
    U(1_000_000, 500_000, { cacheReadTokens: 2_000_000, cacheWriteTokens: 100_000 }),
    plan,
  )
  assert.ok(Math.abs(cost.remoteYuan - 3.14) < 1e-9)
  assert.ok(Math.abs(cost.savedYuan - (3.14 - cost.localYuan)) < 1e-9)
  // 未映射的模型走兜底 flash 价（不再为 0）
  const other = estimateRouteCost('llama-local/other', U(1, 1), plan)
  assert.ok(Math.abs(other.remoteYuan - 0.000005) < 1e-12) // (1×1 + 1×4)/1e6
})

test('estimateRouteCost：localToRemoteModel 前缀匹配（最长前缀优先，精确命中优先）', () => {
  const plan = { ...PLAN, localToRemoteModel: { Qwen: 'deepseek-v4-pro', 'Qwen3.8-27B': 'deepseek-v4-flash' } }
  const usage = U(1_000_000, 500_000, { cacheReadTokens: 2_000_000, cacheWriteTokens: 100_000 })
  // 最长前缀命中：Qwen3.8-27B-UD-IQ4_XS-176K-Text-MTP → flash 价 3.14
  const a = estimateRouteCost('llama-local/Qwen3.8-27B-UD-IQ4_XS-176K-Text-MTP', usage, plan)
  assert.ok(Math.abs(a.remoteYuan - 3.14) < 1e-9)
  // 仅短前缀命中：Qwen2.5-7B-Instruct → pro 价：miss 4.95 + hit 0.30 + out 6.75 = 12.0
  const b = estimateRouteCost('llama-local/Qwen2.5-7B-Instruct', usage, plan)
  assert.ok(Math.abs(b.remoteYuan - 12.0) < 1e-9)
  // 精确命中优先于前缀：加上精确键后按 flash 价
  const plan2 = { ...plan, localToRemoteModel: { ...plan.localToRemoteModel, 'Qwen2.5-7B-Instruct': 'deepseek-v4-flash' } }
  const c = estimateRouteCost('llama-local/Qwen2.5-7B-Instruct', usage, plan2)
  assert.ok(Math.abs(c.remoteYuan - 3.14) < 1e-9)
})

test('estimateRouteCost：关闭兜底时未映射本地模型等价远端费用为 0，折算节约为负', () => {
  const plan = { ...PLAN, localFallbackRemoteModel: null }
  const cost = estimateRouteCost('llama-local/Qwen-x', U(0, 1_000_000), plan)
  assert.equal(cost.remoteYuan, 0)
  assert.ok(Math.abs(cost.savedYuan + 2.0) < 1e-9)
})

test('estimateRouteCost：-local 后缀 provider 自动按本地口径计费（新引擎免配置）', () => {
  // strata-local 不在默认 localProviders 显式列表内，但按 -local 后缀归属本地：
  // 电费 = 500000/50 + 1000000/1000 = 11000s = 1.8333kWh × 0.6 = 1.1 元
  // 远端等价 = 未映射兜底 flash：miss 1 + out 2 = 3.0；节约 1.9
  assert.ok(!PLAN.localProviders.includes('strata-local'))
  const cost = estimateRouteCost('strata-local/qwen3.8-flash-next-iq3_s', U(1_000_000, 500_000), PLAN)
  assert.equal(cost.deepseekYuan, 0)
  assert.ok(Math.abs(cost.localYuan - 1.1) < 1e-9)
  assert.ok(Math.abs(cost.remoteYuan - 3.0) < 1e-9)
  assert.ok(Math.abs(cost.savedYuan - 1.9) < 1e-9)
  assert.ok(Math.abs(cost.totalYuan - cost.localYuan) < 1e-9)
})

test('estimateRouteCost：localProviderSuffix=null 时只认显式列表，后缀 provider 零费用', () => {
  const plan = { ...PLAN, localProviderSuffix: null }
  assert.deepEqual(estimateRouteCost('strata-local/qwen3.8-flash-next-iq3_s', U(1, 1), plan), zeroCost())
  // 显式列表仍生效
  assert.ok(estimateRouteCost('llama-local/Qwen-x', U(1, 1), plan).localYuan > 0)
})

test('estimateRouteCost：自定义后缀生效；deepseekProvider 归属优先于后缀', () => {
  const plan = { ...PLAN, localProviderSuffix: '-gpu' }
  assert.ok(estimateRouteCost('my-gpu/Qwen-x', U(1, 1), plan).localYuan > 0)
  assert.deepEqual(estimateRouteCost('strata-local/qwen-x', U(1, 1), plan), zeroCost())
  // 名为 *-local 的 DeepSeek 官方 provider 仍走价目表口径（先判 deepseekProvider）
  const dsPlan = { ...PLAN, deepseekProvider: 'deepseek-local' }
  const cost = estimateRouteCost('deepseek-local/deepseek-v4-flash', U(1_000_000, 500_000), dsPlan)
  assert.ok(Math.abs(cost.deepseekYuan - 3.0) < 1e-9)
  assert.equal(cost.localYuan, 0)
})

test('isLocalProvider：显式列表、后缀、关闭后缀三种归属', () => {
  assert.ok(isLocalProvider(PLAN, 'llama-local'))
  assert.ok(isLocalProvider(PLAN, 'strata-local'))
  assert.ok(!isLocalProvider(PLAN, 'deepseek-official'))
  assert.ok(!isLocalProvider(PLAN, 'other-provider'))
  assert.ok(!isLocalProvider({ ...PLAN, localProviderSuffix: null }, 'strata-local'))
  assert.ok(!isLocalProvider({ ...PLAN, localProviderSuffix: '' }, 'strata-local'))
})

test('defaultCostPlan：默认本地 provider 覆盖常见后端，等价远端默认兜底 flash 价', () => {
  const plan = defaultCostPlan()
  for (const p of ['llama-local', 'sglang-local', 'vllm-local', 'ollama']) {
    assert.ok(plan.localProviders.includes(p), `missing local provider ${p}`)
  }
  assert.equal(plan.localProviderSuffix, '-local')
  assert.equal(plan.localFallbackRemoteModel, 'deepseek-v4-flash')
})

test('addCost：逐项累加，totalYuan = deepseek + local（不重复累加）', () => {
  const a = addCost(
    { deepseekYuan: 1.5, localYuan: 2.5, remoteYuan: 5, savedYuan: 1, totalYuan: 4 },
    { deepseekYuan: 0.5, localYuan: 0.5, remoteYuan: 1, savedYuan: 0, totalYuan: 1 },
  )
  assert.deepEqual(a, { deepseekYuan: 2, localYuan: 3, remoteYuan: 6, savedYuan: 1, totalYuan: 5 })
})

test('buildReport：费用按路由聚合（total 细分 / byRoute / byDay / bySession）', () => {
  const state = emptyState()
  state.sessions['session-ds'] = {
    createdAt: DAY_B,
    requests: 1,
    totals: U(1_000_000, 500_000, { cacheReadTokens: 2_000_000, cacheWriteTokens: 100_000 }),
    lastActivity: DAY_B,
    byDay: {
      '2026-08-21': {
        requests: 1,
        usage: U(1_000_000, 500_000, { cacheReadTokens: 2_000_000, cacheWriteTokens: 100_000 }),
        byRoute: {
          'deepseek-official/deepseek-v4-flash': {
            requests: 1,
            usage: U(1_000_000, 500_000, { cacheReadTokens: 2_000_000, cacheWriteTokens: 100_000 }),
          },
        },
      },
    },
  }
  state.sessions['session-local'] = {
    createdAt: DAY_A,
    requests: 1,
    totals: U(0, 1_000_000),
    lastActivity: DAY_A,
    byDay: {
      '2026-08-20': {
        requests: 1,
        usage: U(0, 1_000_000),
        byRoute: { 'llama-local/Qwen-x': { requests: 1, usage: U(0, 1_000_000) } },
      },
    },
  }
  const report = buildReport(state, { now: NOW, recent: [], costPlan: PLAN })
  // total：deepseek 3.14 + local 2.0（输出 1M ÷ 50 tok/s × 600W × 0.6 元）
  assert.ok(Math.abs(report.total.cost.deepseekYuan - 3.14) < 1e-9)
  assert.ok(Math.abs(report.total.cost.localYuan - 2.0) < 1e-9)
  assert.ok(Math.abs(report.total.cost.totalYuan - 5.14) < 1e-9)
  // remoteYuan：deepseek 路由本身 3.14 + 本地等价（Qwen-x 兜底 flash 价 4.0）
  assert.ok(Math.abs(report.total.cost.remoteYuan - 7.14) < 1e-9)
  // savedYuan：仅本地路由贡献 = 4.0 - 2.0
  assert.ok(Math.abs(report.total.cost.savedYuan - 2.0) < 1e-9)
  // byRoute：两行各带 cost 细分
  const ds = report.byRoute.find(r => r.route === 'deepseek-official/deepseek-v4-flash')
  assert.ok(Math.abs(ds.cost.deepseekYuan - 3.14) < 1e-9)
  assert.equal(ds.cost.localYuan, 0)
  assert.ok(Math.abs(ds.cost.remoteYuan - 3.14) < 1e-9)
  assert.equal(ds.cost.savedYuan, 0) // 远端路由无节约
  const local = report.byRoute.find(r => r.route === 'llama-local/Qwen-x')
  assert.ok(Math.abs(local.cost.localYuan - 2.0) < 1e-9)
  assert.ok(Math.abs(local.cost.remoteYuan - 4.0) < 1e-9) // 兜底 flash 输出价
  assert.ok(Math.abs(local.cost.savedYuan - 2.0) < 1e-9)
  // byDay / bySession 行费用
  assert.ok(Math.abs(report.byDay.find(d => d.day === '2026-08-21').costYuan - 3.14) < 1e-9)
  assert.ok(Math.abs(report.byDay.find(d => d.day === '2026-08-20').costYuan - 2.0) < 1e-9)
  assert.ok(Math.abs(report.bySession.find(s => s.sessionId === 'session-ds').costYuan - 3.14) < 1e-9)
  assert.ok(Math.abs(report.bySession.find(s => s.sessionId === 'session-local').costYuan - 2.0) < 1e-9)
  // days 窗口：只含今日 → 费用只剩 deepseek
  const windowed = buildReport(state, { now: NOW, days: 1, recent: [], costPlan: PLAN })
  assert.ok(Math.abs(windowed.total.cost.totalYuan - 3.14) < 1e-9)
  assert.equal(windowed.byRoute.length, 1)
})

test('buildReport：本地电费不超过窗口满载上限（按比例分摊）', () => {
  const state = emptyState()
  // 本地输出 1 亿 tokens → 折算 200 元；1 天窗口满载上限 = 24h × 600W × 0.6 元 = 8.64 元
  state.sessions['session-heavy'] = {
    createdAt: DAY_B,
    requests: 1,
    totals: U(0, 100_000_000),
    lastActivity: DAY_B,
    byDay: {
      '2026-08-21': {
        requests: 1,
        usage: U(0, 100_000_000),
        byRoute: { 'llama-local/Qwen-x': { requests: 1, usage: U(0, 100_000_000) } },
      },
    },
  }
  state.sessions['session-light'] = {
    createdAt: DAY_B,
    requests: 1,
    totals: U(0, 10_000_000),
    lastActivity: DAY_B,
    byDay: {
      '2026-08-21': {
        requests: 1,
        usage: U(0, 10_000_000),
        byRoute: { 'llama-local/Qwen-y': { requests: 1, usage: U(0, 10_000_000) } },
      },
    },
  }
  const report = buildReport(state, { now: NOW, days: 1, recent: [], costPlan: PLAN })
  // 折算合计 220 元 → clamp 到 8.64 元
  assert.ok(Math.abs(report.total.cost.localYuan - 8.64) < 1e-9)
  assert.equal(report.total.cost.deepseekYuan, 0)
  // 等价远端费用不受上限影响（token 线性）：heavy 400 + light 40 = 440
  assert.ok(Math.abs(report.total.cost.remoteYuan - 440) < 1e-9)
  // 折算节约 = 远端等价 - clamp 后电费
  assert.ok(Math.abs(report.total.cost.savedYuan - 431.36) < 1e-9)
  // 按比例分摊：heavy 占 200/220，light 占 20/220
  const heavy = report.byRoute.find(r => r.route === 'llama-local/Qwen-x')
  const light = report.byRoute.find(r => r.route === 'llama-local/Qwen-y')
  assert.ok(Math.abs(heavy.cost.localYuan - 8.64 * 200 / 220) < 1e-9)
  assert.ok(Math.abs(light.cost.localYuan - 8.64 * 20 / 220) < 1e-9)
  // 分摊后各行折算节约 = 各自远端等价 − 分摊后电费
  assert.ok(Math.abs(heavy.cost.savedYuan - (400 - 8.64 * 200 / 220)) < 1e-9)
  assert.ok(Math.abs(light.cost.savedYuan - (40 - 8.64 * 20 / 220)) < 1e-9)
  // 行级（byDay/bySession）与总量一致
  assert.ok(Math.abs(report.byDay[0].costYuan - 8.64) < 1e-9)
  assert.ok(Math.abs(report.bySession[0].costYuan + report.bySession[1].costYuan - 8.64) < 1e-9)
  // 全部历史窗口不设上限（无窗口天数）
  const full = buildReport(state, { now: NOW, recent: [], costPlan: PLAN })
  assert.ok(Math.abs(full.total.cost.localYuan - 220) < 1e-9)
  assert.ok(Math.abs(full.total.cost.savedYuan - 220) < 1e-9) // 440 - 220
})

test('renderReport：含估算费用行', () => {
  const report = buildReport(twoSessionState(), { now: NOW, recent: [], costPlan: PLAN })
  const text = renderReport(report)
  assert.ok(text.includes('估算费用'))
  assert.ok(text.includes('DeepSeek API'))
  assert.ok(text.includes('本地电费'))
  assert.ok(text.includes('若全部走远端约'))
  assert.ok(text.includes('折算节约'))
})

// ---------- 归档层（archive.jsonl / 合并视图） ----------

/** 构造一条规范会话记录（sanitize 后形状稳定，可深比较） */
function mkEntry(over = {}) {
  return {
    createdAt: 0,
    requests: 0,
    totals: U(0, 0),
    lastActivity: 0,
    byDay: {},
    byHour: {},
    ...over,
  }
}

const ENTRY_A = mkEntry({
  createdAt: DAY_A,
  requests: 2,
  totals: U(10, 5, { cacheReadTokens: 3 }),
  lastActivity: DAY_A,
  byDay: { '2026-08-20': { requests: 2, usage: U(10, 5, { cacheReadTokens: 3 }), byRoute: { 'p1/m1': { requests: 2, usage: U(10, 5, { cacheReadTokens: 3 }) } } } },
  byHour: { '2026-08-20T10': { requests: 2, usage: U(10, 5, { cacheReadTokens: 3 }) } },
  title: '历史会话 A',
  cwd: '/proj/a',
  agentPreset: 'standard',
})

const ENTRY_B = mkEntry({
  createdAt: DAY_B,
  requests: 1,
  totals: U(2, 1),
  lastActivity: DAY_B,
  byDay: { '2026-08-21': { requests: 1, usage: U(2, 1), byRoute: { 'p2/m2': { requests: 1, usage: U(2, 1) } } } },
})

test('encodeArchiveLine/parseArchiveLine：往返一致，非法行返回 null', () => {
  const line = encodeArchiveLine('session-a', ENTRY_A, 111)
  const parsed = parseArchiveLine(line)
  assert.equal(parsed.id, 'session-a')
  assert.equal(parsed.archivedAt, 111)
  assert.deepEqual(parsed.entry, ENTRY_A)
  assert.equal(parseArchiveLine(''), null)
  assert.equal(parseArchiveLine('not json'), null)
  assert.equal(parseArchiveLine('{"v":99,"id":"x","entry":{}}'), null) // 版本不符
  assert.equal(parseArchiveLine('{"v":1,"id":"","entry":null}'), null)
  assert.equal(parseArchiveLine('{"v":1,"id":"x","entry":{"totals":null}}'), null) // 条目非法
})

test('loadArchiveText：同 id 后写胜出（last-wins）', () => {
  const text = `${encodeArchiveLine('session-a', ENTRY_A, 1)}\n${encodeArchiveLine('session-b', ENTRY_B, 2)}\n${encodeArchiveLine('session-a', ENTRY_B, 3)}\n`
  const map = loadArchiveText(text)
  assert.equal(map.size, 2)
  assert.deepEqual(map.get('session-a'), ENTRY_B) // 后写覆盖
  assert.deepEqual(map.get('session-b'), ENTRY_B)
})

test('countArchiveDuplicates：统计总行数与重复行数', () => {
  const text = `${encodeArchiveLine('session-a', ENTRY_A, 1)}\n${encodeArchiveLine('session-a', ENTRY_B, 2)}\nnot-json\n${encodeArchiveLine('session-b', ENTRY_B, 3)}\n`
  const { lines, duplicateLines } = countArchiveDuplicates(text)
  assert.equal(lines, 3)
  assert.equal(duplicateLines, 1)
})

test('serializeArchive/rewriteArchive/readArchiveFile：重写后去重且可读回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-arch-'))
  try {
    const file = archiveFilePath(dir)
    const map = new Map([
      ['session-b', ENTRY_B],
      ['session-a', ENTRY_A],
    ])
    rewriteArchive(file, map, 42)
    const read = readArchiveFile(file)
    assert.equal(read.lines, 2)
    assert.equal(read.duplicateLines, 0)
    assert.deepEqual([...read.map.keys()].sort(), ['session-a', 'session-b'])
    assert.deepEqual(read.map.get('session-a'), ENTRY_A)
    assert.ok(serializeArchive(map, 42).endsWith('\n'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('appendArchiveLine：追加语义 + 重复行可被 readArchiveFile 以 last-wins 收敛', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-arch-'))
  try {
    const file = archiveFilePath(dir)
    appendArchiveLine(file, 'session-a', ENTRY_A, 1)
    appendArchiveLine(file, 'session-b', ENTRY_B, 2)
    appendArchiveLine(file, 'session-a', ENTRY_B, 3) // 同 id 再终态化一次
    const read = readArchiveFile(file)
    assert.equal(read.lines, 3)
    assert.equal(read.duplicateLines, 1)
    assert.equal(read.map.size, 2)
    assert.deepEqual(read.map.get('session-a'), ENTRY_B)
    // 压实收敛为单行
    rewriteArchive(file, read.map, 4)
    const compacted = readArchiveFile(file)
    assert.equal(compacted.lines, 2)
    assert.equal(compacted.duplicateLines, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('mergedSessions：热层优先，归档补齐缺失会话', () => {
  const hot = { 'session-a': ENTRY_A, 'session-hot': mkEntry({ requests: 3 }) }
  const archived = new Map([
    ['session-a', ENTRY_B], // 与热层同 id：应被热层覆盖
    ['session-b', ENTRY_B],
  ])
  const merged = mergedSessions(hot, archived)
  assert.deepEqual(Object.keys(merged).sort(), ['session-a', 'session-b', 'session-hot'])
  assert.deepEqual(merged['session-a'], ENTRY_A) // 热层优先
  assert.deepEqual(merged['session-b'], ENTRY_B)
  assert.equal(Object.keys(merged).length, 3)
  // 热层不被归档污染（引用不变）
  assert.deepEqual(Object.keys(hot), ['session-a', 'session-hot'])
})

test('buildReport：合并视图（热层+归档）下按日/总量与"旧全量状态"一致', () => {
  // 归档与热层分开时，报告应等价于把两者合成一个 sessions 的旧式状态
  const hot = { 'session-hot': ENTRY_A }
  const archived = new Map([['session-b', ENTRY_B]])
  const full = { version: 1, sessions: mergedSessions(hot, archived) }
  const legacy = {
    version: 1,
    sessions: { 'session-hot': ENTRY_A, 'session-b': ENTRY_B },
  }
  const opts = { now: NOW, recent: [], costPlan: PLAN }
  const r1 = buildReport(full, opts)
  const r2 = buildReport(legacy, opts)
  assert.deepEqual(r1.byDay, r2.byDay)
  assert.deepEqual(r1.total, r2.total)
  assert.equal(r1.trackedSessionCount, 2)
  assert.deepEqual(r1.bySession.map(s => s.sessionId).sort(), ['session-b', 'session-hot'])
})

// ---------- 卡顿修复：归档单遍扫描 / 压实阈值 / 标题回填判据 / 异步写盘 ----------

test('scanArchiveText：单遍扫描与 loadArchiveText+countArchiveDuplicates 组合一致（last-wins + 重复行）', () => {
  const text = [
    encodeArchiveLine('session-a', ENTRY_A, 1),
    encodeArchiveLine('session-a', ENTRY_B, 2),
    'not-json',
    encodeArchiveLine('session-b', ENTRY_B, 3),
    encodeArchiveLine('session-b', ENTRY_A, 4),
    '',
  ].join('\n')
  const scan = scanArchiveText(text)
  assert.equal(scan.lines, 4)
  assert.equal(scan.duplicateLines, 2)
  assert.equal(scan.map.size, 2)
  assert.deepEqual(scan.map.get('session-a'), ENTRY_B) // last-wins
  assert.deepEqual(scan.map.get('session-b'), ENTRY_A)
  const manual = countArchiveDuplicates(text)
  assert.deepEqual(
    { lines: manual.lines, duplicateLines: manual.duplicateLines },
    { lines: scan.lines, duplicateLines: scan.duplicateLines },
  )
})

test('readArchiveFile：单遍扫描结果与逐函数组合一致（缺文件按空处理）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-arch-'))
  try {
    const file = archiveFilePath(dir)
    appendArchiveLine(file, 'session-a', ENTRY_A, 1)
    appendArchiveLine(file, 'session-a', ENTRY_B, 2)
    appendArchiveLine(file, 'session-b', ENTRY_B, 3)
    const read = readArchiveFile(file)
    assert.equal(read.lines, 3)
    assert.equal(read.duplicateLines, 1)
    assert.deepEqual(read.map.get('session-a'), ENTRY_B)
    const missing = readArchiveFile(join(dir, 'nope.jsonl'))
    assert.deepEqual({ lines: missing.lines, duplicateLines: missing.duplicateLines }, { lines: 0, duplicateLines: 0 })
    assert.equal(missing.map.size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shouldCompactArchive：重复行 ≥16 或占比 >20% 触发；小归档不误伤', () => {
  assert.equal(shouldCompactArchive(0, 0), false)
  assert.equal(shouldCompactArchive(100, 0), false)
  assert.equal(shouldCompactArchive(100, 15), false) // 15 < 16 且 15% ≤ 20%
  assert.equal(shouldCompactArchive(16, 16), true)
  assert.equal(shouldCompactArchive(100, 21), true) // 21% > 20%
  assert.equal(shouldCompactArchive(10, 3), true) // 30% > 20%
})

test('selectTitleBackfillTargets：跳过有标题/已解析会话；分批取 createdAt 最旧优先', () => {
  const sessions = {
    'session-titled': mkEntry({ createdAt: 1, title: '有标题' }),
    'session-new': mkEntry({ createdAt: 20 }),
    'session-old': mkEntry({ createdAt: 10 }),
    'session-mid': mkEntry({ createdAt: 15 }),
  }
  // limit=0：不限流，保持插入序
  assert.deepEqual(
    selectTitleBackfillTargets(sessions, new Set(), 0),
    ['session-new', 'session-old', 'session-mid'],
  )
  // 已解析（含负哨兵）的 id 不再入选
  assert.deepEqual(
    selectTitleBackfillTargets(sessions, new Set(['session-old']), 0),
    ['session-new', 'session-mid'],
  )
  // 限流：createdAt 升序取前 2（旧会话优先，标题更可能已稳定落盘）
  assert.deepEqual(
    selectTitleBackfillTargets(sessions, new Set(), 2),
    ['session-old', 'session-mid'],
  )
})

test('shouldRunTitleBackfill：轮间最小间隔门槛（首轮不受限）', () => {
  assert.equal(shouldRunTitleBackfill(0, 1_000, 30_000), true)
  assert.equal(shouldRunTitleBackfill(1_000, 2_000, 30_000), false)
  assert.equal(shouldRunTitleBackfill(1_000, 31_000, 30_000), true)
})

test('NO_TITLE_SENTINEL：无标题会话的负结果哨兵为空串', () => {
  assert.equal(NO_TITLE_SENTINEL, '')
})

test('saveStateAsync：异步写与 saveState 形态一致，目录自动创建、无临时文件残留', async () => {
  const nested = join(mkdtempSync(join(tmpdir(), 'ts-state-')), 'sub', 'dir')
  try {
    const file = stateFilePath(nested)
    const state = { version: 1, sessions: { 'session-a': ENTRY_A } }
    await saveStateAsync(file, state)
    assert.deepEqual(loadState(file).sessions['session-a'], ENTRY_A)
    // 与同步写等值（同一 stringify 快照）
    const syncFile = join(nested, 'sync.json')
    saveState(syncFile, state)
    assert.deepEqual(loadState(syncFile), loadState(file))
    // 目录里只留正式文件（tmp 已改名）
    assert.deepEqual(readdirSync(nested).sort(), ['sync.json', 'token-stats.json'])
  } finally {
    rmSync(nested, { recursive: true, force: true })
  }
})
