// 客户端交互测试（jsdom + React 19）。依赖已写入 devDependencies：
//   npm install && npm run test:ui
// 如需用外部依赖目录：RT_TEST_DEPS=/path/to/node_modules npm run test:ui
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.resolve(__dirname, '../lib/client.js')
const depsRequire = process.env.RT_TEST_DEPS
  ? createRequire(path.join(process.env.RT_TEST_DEPS, 'package.json'))
  : createRequire(import.meta.url)
const { JSDOM } = depsRequire('jsdom')
const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window: win } = dom
globalThis.window = win
globalThis.document = win.document
try { Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true }) } catch {}
globalThis.HTMLElement = win.HTMLElement
globalThis.Event = win.Event
globalThis.CustomEvent = win.CustomEvent
globalThis.IS_REACT_ACT_ENVIRONMENT = true
win.IS_REACT_ACT_ENVIRONMENT = true
if (!win.URL.createObjectURL) win.URL.createObjectURL = () => 'blob:mock'
if (!win.URL.revokeObjectURL) win.URL.revokeObjectURL = () => {}

const React = depsRequire('react')
const { createRoot } = depsRequire('react-dom/client')
const act = React.act

let captured = null
win.__ModuleLoader__ = { load(mod) { captured = mod } }
new Function(fs.readFileSync(clientPath, 'utf8'))()
const exports = captured.factory((name) => {
  if (name === 'react') return React
  throw new Error('unexpected require ' + name)
})
const internals = exports.__internals

function setValue(el, value) {
  const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
  setter.call(el, value)
  el.dispatchEvent(new win.Event('input', { bubbles: true }))
}
function click(el) {
  el.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
}
async function flush(ms = 20) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)) })
}
async function waitFor(fn, timeout = 5000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    if (fn()) return true
    await flush(20)
  }
  throw new Error('waitFor timeout')
}

const MODELS = [
  { provider: 'p', providerName: 'P', id: 'model-a', name: '模型A', inputModalities: ['text'] },
  { provider: 'p', providerName: 'P', id: 'model-b', name: '模型B', inputModalities: ['text'] },
  { provider: 'p', providerName: 'P', id: 'model-c', name: '模型C', inputModalities: ['text'] },
]

function makeEvidence(by = '模型A') {
  return {
    id: 'S1', kind: 'search', title: '2027 寒假通知', url: 'https://example.edu/news/1',
    path: null, summary: '2027 年寒假从 1 月 18 日开始。', by, at: '2026-12-30T10:00:00.000Z',
  }
}

async function mount({ chatImpl, models = MODELS, savedSettings = null, savedTranscript = null, codePollImpl = null, codeDecideImpl = null }) {
  win.localStorage.clear()
  if (savedSettings) win.localStorage.setItem('dsh-roundtable:v1', JSON.stringify(savedSettings))
  if (savedTranscript) win.localStorage.setItem('dsh-roundtable:transcript:v1', JSON.stringify(savedTranscript))
  document.body.innerHTML = ''
  const container = document.createElement('div')
  document.body.appendChild(container)
  const calls = []
  const codeDecisions = []
  const registrations = {}
  const appCtx = {
    effect(fn) { const cleanup = fn(); return cleanup },
    slots: {
      inject(name, fn) { return fn() },
      register(config, Component) { registrations[config.name] = { config, Component }; return () => {} },
    },
    connection: {
      rpc: {
        async call(prefix, method, payload, signal) {
          if (method === 'roundtable/models') return { ok: true, value: { models } }
          if (method === 'roundtable/workspace/list') return { ok: true, value: { root: '/tmp', entries: [] } }
          if (method === 'roundtable/chat') {
            calls.push({ payload, signal })
            const out = await chatImpl(payload, calls.length - 1, signal)
            return { ok: true, value: out }
          }
          if (method === 'roundtable/code/poll') {
            const out = codePollImpl ? await codePollImpl(payload) : { pending: null }
            return { ok: true, value: out }
          }
          if (method === 'roundtable/code/decide') {
            codeDecisions.push(payload)
            const out = codeDecideImpl ? await codeDecideImpl(payload) : { ok: true, choice: payload.choice }
            return { ok: true, value: out }
          }
          throw new Error('unexpected method ' + method)
        },
      },
    },
  }
  exports.apply(appCtx)
  const reg = registrations.main
  const props = reg.config.inject()
  const root = createRoot(container)
  await act(async () => { root.render(React.createElement(reg.Component, props)) })
  await flush(30)
  return { container, root, calls, codeDecisions, cleanup: async () => { await act(async () => root.unmount()); container.remove() } }
}

// ---------------- 1) 三个模型会议：工具 payload、同 meetingId、证据 UI、总结无工具、导出 ----------------
{
  const calls = []
  const { container, calls: chatCalls, cleanup } = await mount({
    savedSettings: {
      selectedKeys: ['p::model-a', 'p::model-b', 'p::model-c'],
      mode: 'round-robin', rounds: 1, seatTimeoutMs: 5000,
      autoSummary: true, summaryKey: 'p::model-a', toolsEnabled: true, autoAdvance: true, summaryTools: false,
    },
    chatImpl: async (payload) => {
      const isSummary = payload.prompt.includes('请给出这场讨论的总结')
      const isScheduler = payload.prompt.includes('只输出一行 JSON')
      if (isScheduler) return { text: '{"next":1}', usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 }, imagesDropped: false }
      if (isSummary) {
        return { text: '## 共识\n- 寒假 1 月 18 日开始 [S1]\n## 分歧\n- 无明显分歧\n## 尚未核实的说法\n- 无', usage: { inputTokens: 30, outputTokens: 12, totalTokens: 42 }, imagesDropped: false, toolCalls: [] }
      }
      return {
        text: '根据 [S1]，2027 年寒假从 1 月 18 日开始。',
        usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 }, imagesDropped: false,
        toolCalls: [{ id: 'c1', name: 'web_search', argsSummary: 'query="安大 寒假"', status: 'ok', durationMs: 123, evidence: [makeEvidence(payload.seatName)] }],
        evidence: [makeEvidence(payload.seatName)],
        toolsDegraded: false, toolLimitReached: false, toolRoundsUsed: 1, modelCalls: 2, finish: 'stop',
      }
    },
  })
  try {
    assert.ok(container.querySelectorAll('.rt-provider-btn').length >= 1, '应按提供商显示按钮')
    assert.ok(container.querySelectorAll('.rt-selected-chip').length >= 3, '应显示已选模型汇总')
    const textarea = container.querySelector('textarea.rt-input')
    setValue(textarea, '安徽大学 2027 寒假什么时候开始？')
    await act(async () => { click(container.querySelector('.rt-send')) })
    await waitFor(() => container.querySelectorAll('.rt-bubble').length >= 4 && !container.querySelector('.rt-btn-danger'), 5000)

    const participantCalls = chatCalls.filter((c) => !c.payload.prompt.includes('请给出这场讨论的总结') && !c.payload.prompt.includes('只输出一行 JSON'))
    const summaryCalls = chatCalls.filter((c) => c.payload.prompt.includes('请给出这场讨论的总结'))
    assert.equal(participantCalls.length, 3, '三个模型各发言一次')
    assert.equal(summaryCalls.length, 1, '总结一次')
    assert.equal(participantCalls[0].payload.tools.join(','), 'web_search,web_fetch,read_file')
    assert.ok(participantCalls[0].payload.meetingId, '应带 meetingId')
    assert.equal(participantCalls[0].payload.meetingId, participantCalls[1].payload.meetingId, '同一场会议共享 meetingId')
    assert.equal(participantCalls[0].payload.meetingId, participantCalls[2].payload.meetingId)
    assert.deepEqual(participantCalls.map((c) => c.payload.seatName), ['模型A', '模型B', '模型C'])
    assert.equal(participantCalls[1].payload.prompt.includes('共享证据池'), true, '后发言者 prompt 里能看到共享证据池')
    assert.equal(participantCalls[1].payload.prompt.includes('[S1] 2027 寒假通知'), true)
    assert.equal(participantCalls[1].payload.prompt.includes('https://example.edu/news/1'), true, '证据池带链接')
    assert.equal(summaryCalls[0].payload.tools, undefined, '总结默认不带工具')
    assert.equal(summaryCalls[0].payload.prompt.includes('共享证据池'), true, '总结 prompt 带证据池')
    assert.equal(summaryCalls[0].payload.prompt.includes('尚未核实'), true, '总结 prompt 要求区分未核实说法')

    // UI：每个模型气泡都有可折叠「查了什么」，带证据编号和链接
    const toolsEls = container.querySelectorAll('details.rt-tools')
    assert.equal(toolsEls.length, 3)
    assert.match(toolsEls[0].textContent, /查了什么（1 次工具 · 123ms）/)
    assert.match(toolsEls[0].textContent, /搜索网页/)
    assert.match(toolsEls[0].textContent, /\[S1\]/)
    const link = container.querySelector('.rt-tools-ev-link')
    assert.equal(link.getAttribute('href'), 'https://example.edu/news/1')
    assert.match(container.textContent, /根据 \[S1\]/)
    assert.ok(container.querySelector('.rt-bubble-summary'))

    // 持久化：证据只存摘要与链接，不含正文大字段
    const saved = JSON.parse(win.localStorage.getItem('dsh-roundtable:transcript:v1'))
    const modelEntry = saved.find((e) => e.kind === 'model')
    assert.equal(modelEntry.toolCalls[0].evidence[0].url, 'https://example.edu/news/1')
    assert.equal(modelEntry.toolCalls[0].evidence[0].summary.length <= 320, true)
  } finally {
    await cleanup()
  }
}
console.log('PASS client-1: 3-model meeting tools payload / shared evidence / UI / summary no tools')

// ---------------- 2) 席位工具按需配置 + 全局开关 + 降级展示 ----------------
{
  let mode = 'custom'
  const { container, calls: chatCalls, cleanup } = await mount({
    savedSettings: {
      selectedKeys: ['p::model-a'], mode: 'round-robin', rounds: 1, seatTimeoutMs: 5000,
      autoSummary: true, summaryKey: 'p::model-a', toolsEnabled: true, autoAdvance: true,
      seatTools: { 'p::model-a': ['web_fetch', 'read_file'] },
    },
    chatImpl: async () => ({
      text: '工具不可用，这是模型自身知识的回答。', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
      imagesDropped: false, toolCalls: [], evidence: [], toolsDegraded: true,
      toolDegradeReason: '工具服务不可用（ctx.web 未挂载）', toolLimitReached: false, toolRoundsUsed: 0, modelCalls: 1,
    }),
  })
  try {
    const textarea = container.querySelector('textarea.rt-input')
    setValue(textarea, '你好')
    await act(async () => { click(container.querySelector('.rt-send')) })
    await waitFor(() => container.querySelectorAll('.rt-bubble').length >= 1 && !container.querySelector('.rt-btn-danger'), 3000)
    const participant = chatCalls.find((c) => c.payload.seatName === '模型A')
    assert.deepEqual(participant.payload.tools, ['web_fetch', 'read_file'], '按席位配置生效')
    assert.match(container.textContent, /未用工具（降级）/)
    assert.match(container.textContent, /本次未使用工具/)
    const summary = chatCalls.find((c) => c.payload.prompt.includes('请给出这场讨论的总结'))
    assert.equal(summary.payload.tools, undefined, '总结默认无工具')

    // 打开更多设置，取消该席位「读工作区文件」→ 下一次请求只带 web_fetch
    await act(async () => { click(Array.from(container.querySelectorAll('.rt-link')).find((b) => b.textContent.includes('更多设置'))) })
    const seatRow = container.querySelector('.rt-seat-tools-row')
    assert.ok(seatRow, '更多设置里应显示按席位工具配置')
    const chips = Array.from(seatRow.querySelectorAll('.rt-seat-tools-chip'))
    const readChip = chips.find((l) => l.textContent.includes('读工作区文件'))
    assert.ok(readChip)
    await act(async () => { click(readChip.querySelector('input')) })
    // 再取消全局工具开关
    const toggle = Array.from(container.querySelectorAll('.rt-tools-toggle')).find((l) => l.textContent.includes('允许模型使用工具'))
    await act(async () => { click(toggle.querySelector('input')) })
    setValue(container.querySelector('textarea.rt-input'), '第二个问题')
    await act(async () => { await new Promise(r => setTimeout(r, 10)) })
    await act(async () => { click(container.querySelector('.rt-send')) })
    await waitFor(() => chatCalls.filter((c) => c.payload.prompt.includes('第二个问题')).length >= 1 && chatCalls.filter((c) => c.payload.prompt.includes('请给出这场讨论的总结')).length >= 2 && !container.querySelector('.rt-btn-danger'), 3000)
    const sent2 = chatCalls.filter((c) => c.payload.prompt.includes('第二个问题') && !c.payload.prompt.includes('请给出这场讨论的总结') && !c.payload.prompt.includes('只输出一行 JSON'))
    assert.equal(sent2.length, 1)
    assert.equal(sent2[0].payload.tools, undefined, '关闭全局工具开关后不再发送 tools')
  } finally {
    await cleanup()
  }
}
console.log('PASS client-2: per-seat tools / global toggle / degraded display')

// ---------------- 3) 一个模型报错 + 一个模型超时：会议继续、标注缺席、总结继续 ----------------
{
  const { container, cleanup } = await mount({
    savedSettings: {
      selectedKeys: ['p::model-a', 'p::model-b', 'p::model-c'], mode: 'round-robin', rounds: 1,
      seatTimeoutMs: 1000, autoSummary: true, summaryKey: 'p::model-a', toolsEnabled: true, autoAdvance: true,
    },
    chatImpl: async (payload, idx, signal) => {
      if (payload.prompt.includes('请给出这场讨论的总结')) {
        return { text: '## 共识\n- 模型A的回答\n## 分歧\n- 无明显分歧\n## 尚未核实的说法\n- 无', usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 }, imagesDropped: false, toolCalls: [] }
      }
      if (payload.seatName === '模型B') throw new Error('429 rate limited')
      if (payload.seatName === '模型C') {
        return new Promise((resolve, reject) => {
          const onAbort = () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e) }
          if (signal && signal.aborted) onAbort()
          else if (signal) signal.addEventListener('abort', onAbort, { once: true })
        })
      }
      return { text: '模型A：根据我的了解回答。', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, imagesDropped: false, toolCalls: [], evidence: [], toolsDegraded: false }
    },
  })
  try {
    setValue(container.querySelector('textarea.rt-input'), '测试容错')
    const t0 = Date.now()
    await act(async () => { click(container.querySelector('.rt-send')) })
    await waitFor(() => container.querySelector('.rt-bubble-summary') && !container.querySelector('.rt-btn-danger'), 6000)
    const elapsed = Date.now() - t0
    assert.ok(elapsed >= 900, '应经过 1s 超时等待，实际 ' + elapsed)
    const text = container.textContent
    assert.match(text, /模型A：根据我的了解回答。/)
    assert.match(text, /模型B 调用失败（本轮缺席，已跳过）：429 rate limited/)
    assert.match(text, /模型C 本轮发言超时（1s），已跳过本轮（缺席）/)
    assert.ok(container.querySelector('.rt-bubble-summary'), '总结仍然生成')
    // 轮到模型C时状态不崩溃，会议结束
  } finally {
    await cleanup()
  }
}
console.log('PASS client-3: failure/timeout absence marking, meeting continues and summary completes')

// ---------------- 4) 纯函数：导出带来源/证据池但不含全文；localStorage 压缩；证据池格式化 ----------------
{
  const longSecret = 'FULL_RAW_BODY_SECRET_' + 'x'.repeat(500)
  const entries = [
    { kind: 'user', text: '查一下' },
    {
      kind: 'model', name: '模型A', provider: 'p', providerName: 'P', modelId: 'model-a', text: '结论见 [S1]',
      toolCalls: [{
        id: 'c1', name: 'web_search', argsSummary: 'query="测试"', status: 'ok', durationMs: 88,
        evidence: [{ id: 'S1', kind: 'search', title: '测试来源', url: 'https://example.com/a', summary: '摘要：寒假 1 月 18 日开始', rawBody: longSecret, text: longSecret, by: '模型A', at: '2026-12-30T10:00:00Z' }],
      }],
    },
    { kind: 'summary', name: '模型A', text: '## 共识\n- 结论 [S1]\n## 尚未核实的说法\n- 未核实', toolCalls: [] },
  ]
  const md = internals.buildExportMarkdown(entries)
  assert.match(md, /\*\*查了什么（工具调用记录）\*\*/)
  assert.match(md, /web_search/)
  assert.match(md, /\[S1\] 测试来源 — https:\/\/example\.com\/a/)
  assert.match(md, /## 共享证据池/)
  assert.match(md, /https:\/\/example\.com\/a/)
  assert.equal(md.includes('FULL_RAW_BODY_SECRET'), false, '导出不带网页/文件全文')

  const compact = internals.compactTranscriptForStorage(entries)
  const tc = compact[1].toolCalls[0]
  assert.equal(tc.text, undefined)
  assert.equal(tc.evidence[0].url, 'https://example.com/a')
  assert.ok(tc.evidence[0].summary.length <= 320)
  assert.equal(JSON.stringify(compact).includes('FULL_RAW_BODY_SECRET'), false, '压缩存储不带全文')

  const many = Array.from({ length: 35 }, (_, i) => ({ id: 'S' + (i + 1), kind: 'web', title: 'T' + i, url: 'https://e.com/' + i, summary: 'y'.repeat(500), by: '模型A', at: '2026-12-30T10:00:00Z' }))
  const pool = internals.formatEvidencePool(many)
  assert.equal(pool.includes('[S1] T0'), false, '只展示最近 30 条')
  assert.equal(pool.includes('[S5] T4'), false)
  assert.equal(pool.includes('[S35] T34'), true)
  assert.equal(pool.includes('y'.repeat(321)), false, '摘要截断到 320 字')
  assert.match(pool, /不可信材料/)
  assert.match(pool, /未核实/)
  const merged = internals.mergeEvidence([many[0]], [many[0], many[1]])
  assert.equal(merged.length, 2)
  assert.deepEqual(internals.sanitizeSeatToolsMap({ a: ['web_search', 'bash', 'read_file'] }).a, ['web_search', 'read_file'])
}
console.log('PASS client-4: export markdown / storage compaction / evidence pool formatting')

// ---------------- 5) summaryTools=true：总结可带只读工具、证据进入总结、仍要求区分共识/分歧/未核实 ----------------
{
  const { container, calls: chatCalls, cleanup } = await mount({
    savedSettings: {
      selectedKeys: ['p::model-a', 'p::model-b'], mode: 'round-robin', rounds: 1, seatTimeoutMs: 5000,
      autoSummary: true, summaryKey: 'p::model-a', toolsEnabled: true, autoAdvance: true, summaryTools: true,
    },
    chatImpl: async (payload) => {
      const isSummary = payload.prompt.includes('请给出这场讨论的总结')
      if (isSummary) {
        assert.equal(payload.prompt.includes('尚未核实'), true, '总结 prompt 仍要求区分尚未核实')
        return {
          text: '## 共识\n- 依据 [S2]\n## 分歧\n- 无明显分歧\n## 尚未核实的说法\n- 某说法未核实',
          usage: { inputTokens: 33, outputTokens: 14, totalTokens: 47 }, imagesDropped: false,
          toolCalls: [{ id: 's1', name: 'read_file', argsSummary: 'path="notes/summary.md"', status: 'ok', durationMs: 9, evidence: [makeEvidence('模型A（总结）')] }],
          evidence: [makeEvidence('模型A（总结）')],
          toolsDegraded: false, toolLimitReached: false, toolRoundsUsed: 1, modelCalls: 2, finish: 'stop',
        }
      }
      return { text: '参与讨论。', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, imagesDropped: false, toolCalls: [], evidence: [] }
    },
  })
  try {
    setValue(container.querySelector('textarea.rt-input'), '总结工具测试')
    await act(async () => { click(container.querySelector('.rt-send')) })
    await waitFor(() => container.querySelector('.rt-bubble-summary') && !container.querySelector('.rt-btn-danger'), 5000)
    const summaryCall = chatCalls.find((c) => c.payload.prompt.includes('请给出这场讨论的总结'))
    assert.ok(summaryCall, '应发起总结请求')
    assert.deepEqual(summaryCall.payload.tools, ['web_search', 'web_fetch', 'read_file'], 'summaryTools=true 时总结席位带上只读工具')
    assert.equal(summaryCall.payload.seatName, '模型A（总结）')
    assert.ok(summaryCall.payload.meetingId, '总结与会议共享 meetingId')
    const summaryBubble = container.querySelector('.rt-bubble-summary')
    assert.match(summaryBubble.textContent, /查了什么/)
    assert.match(summaryBubble.textContent, /读工作区文件/)
    assert.match(summaryBubble.textContent, /\[S1\]/)
    assert.match(summaryBubble.textContent, /尚未核实的说法/)
  } finally {
    await cleanup()
  }
}
console.log('PASS client-5: summaryTools=true uses read-only tools and keeps consensus/disagreement/unverified structure')


// ---------------- 6) code_exec：开关默认关、确认框出现与同意/拒绝、工具记录展示 ----------------
{
  // 6a) 默认关：更多设置里两个开关都未勾选，payload 不带 code_exec
  const off = await mount({
    savedSettings: { selectedKeys: ['p::model-a'], mode: 'round-robin', rounds: 1, seatTimeoutMs: 5000, autoSummary: false, toolsEnabled: true, autoAdvance: true },
    chatImpl: async () => ({ text: '回答。', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, imagesDropped: false, toolCalls: [], evidence: [] }),
  })
  try {
    const moreBtn = [...off.container.querySelectorAll('button')].find((b) => b.textContent.includes('更多设置'))
    await act(async () => { click(moreBtn) })
    await flush(30)
    const labels = [...off.container.querySelectorAll('label.rt-tools-toggle')]
    const codeLabel = labels.find((l) => l.textContent.includes('允许模型跑代码'))
    const netLabel = labels.find((l) => l.textContent.includes('允许代码联网'))
    assert.ok(codeLabel, '应有跑代码开关')
    assert.ok(netLabel, '应有联网开关')
    assert.equal(codeLabel.querySelector('input').checked, false, '跑代码默认关')
    assert.equal(netLabel.querySelector('input').checked, false, '联网默认关')
    setValue(off.container.querySelector('textarea.rt-input'), '问题')
    await act(async () => { click(off.container.querySelector('.rt-send')) })
    await waitFor(() => off.calls.length >= 1 && !off.container.querySelector('.rt-btn-danger'), 5000)
    assert.equal(off.calls[0].payload.tools.includes('code_exec'), false, '开关关时 payload 不带 code_exec')
  } finally {
    await off.cleanup()
  }

  // 6b) 开关开：确认框出现（联网明示+完整代码），点允许后会议继续，气泡展示运行代码记录
  let decided = null
  let resolveChat = null
  const on = await mount({
    savedSettings: {
      selectedKeys: ['p::model-a'], mode: 'round-robin', rounds: 1, seatTimeoutMs: 10000,
      autoSummary: false, toolsEnabled: true, autoAdvance: true, codeExecutionEnabled: true, codeNetworkEnabled: true,
    },
    codePollImpl: async () => decided
      ? { pending: null }
      : {
          pending: {
            requestId: 'code-test-1', meetingId: 'm-ui-code', seatName: '模型A', language: 'javascript',
            code: "const r = await fetch('https://example.com'); console.log(r.status)",
            purpose: '联网抓取', workdir: '/tmp/ws', timeoutMs: 30000, queuePosition: 0,
            networkDetected: true, networkEnabled: true,
          },
        },
    codeDecideImpl: async (payload) => {
      decided = payload
      if (resolveChat) resolveChat()
      return { ok: true, choice: payload.choice }
    },
    chatImpl: async (payload) => {
      assert.equal(payload.tools.includes('code_exec'), true, '开关开时 payload 带 code_exec')
      assert.equal(payload.codeExecutionEnabled, true)
      assert.equal(payload.codeNetworkEnabled, true)
      await new Promise((r) => { resolveChat = r })
      return {
        text: '抓取完成 [S1]。', usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 }, imagesDropped: false,
        toolCalls: [{
          id: 'cc1', name: 'code_exec', argsSummary: 'javascript 联网抓取 (55 字符)', status: 'ok', durationMs: 42,
          language: 'javascript', networkDetected: true,
          evidence: [{ id: 'S1', kind: 'code', title: '代码执行：联网抓取（javascript）', url: null, path: null, summary: 'exit=0 · 42ms · stdout: 200', by: '模型A', at: '2026-12-30T12:00:00.000Z' }],
        }],
        evidence: [{ id: 'S1', kind: 'code', title: '代码执行：联网抓取（javascript）', url: null, path: null, summary: 'exit=0 · 42ms · stdout: 200', by: '模型A', at: '2026-12-30T12:00:00.000Z' }],
        toolsDegraded: false, toolLimitReached: false, toolRoundsUsed: 1, modelCalls: 2, finish: 'stop',
      }
    },
  })
  try {
    setValue(on.container.querySelector('textarea.rt-input'), '跑代码抓一下')
    await act(async () => { click(on.container.querySelector('.rt-send')) })
    await waitFor(() => on.container.querySelector('.rt-code-approval'), 5000)
    const modal = on.container.querySelector('.rt-code-approval')
    assert.match(modal.textContent, /代码执行确认/)
    assert.match(modal.textContent, /此代码可访问网络/)
    assert.match(modal.textContent, /fetch/)
    await act(async () => { click(on.container.querySelector('.rt-code-allow')) })
    await waitFor(() => on.container.querySelectorAll('.rt-bubble').length >= 2 && !on.container.querySelector('.rt-btn-danger'), 5000)
    assert.equal(on.codeDecisions.length, 1)
    assert.equal(on.codeDecisions[0].choice, 'allow')
    assert.equal(on.codeDecisions[0].requestId, 'code-test-1')
    const toolsEl = on.container.querySelector('details.rt-tools')
    assert.ok(toolsEl, '气泡应有工具记录')
    assert.match(toolsEl.textContent, /运行代码/)
    assert.match(toolsEl.textContent, /\[S1\]/)
    // 导出带代码执行记录与证据
    const md = internals.buildExportMarkdown([{
      kind: 'model', name: '模型A', text: '抓取完成 [S1]。',
      toolCalls: [{
        id: 'cc1', name: 'code_exec', argsSummary: 'javascript 联网抓取', status: 'ok', durationMs: 42,
        evidence: [{ id: 'S1', kind: 'code', title: '代码执行：联网抓取（javascript）', url: null, path: null, summary: 'exit=0', by: '模型A', at: '2026-12-30T12:00:00.000Z' }],
      }],
    }])
    assert.match(md, /code_exec/)
    assert.match(md, /\[S1\] 代码执行/)
  } finally {
    await on.cleanup()
  }
}
console.log('PASS client-6: code_exec switches default off / approval modal allow / tool record + export')


// ---------------- 7) 提供商分组 / 弹窗勾选蓝色选中 / 已选汇总 / 气泡宽度样式 ----------------
{
  const models = [
    { provider: 'pa', providerName: 'ProviderA', id: 'a1', name: 'A-One', inputModalities: ['text'] },
    { provider: 'pa', providerName: 'ProviderA', id: 'a2', name: 'A-Two', inputModalities: ['text'] },
    { provider: 'pb', providerName: 'ProviderB', id: 'b1', name: 'B-One', inputModalities: ['text'] },
    { id: 'orphan', name: 'Orphan', inputModalities: ['text'] },
  ]
  const { container, cleanup } = await mount({
    models,
    savedSettings: { selectedKeys: [], mode: 'round-robin', rounds: 1, autoSummary: false, toolsEnabled: true, autoAdvance: true },
    chatImpl: async () => ({ ok: true, text: 'x', toolCalls: [], evidence: [], usage: null }),
  })
  try {
    const providerBtns = Array.from(container.querySelectorAll('.rt-provider-btn'))
    assert.equal(providerBtns.length, 3, '应按提供商分组（含其他）')
    assert.ok(providerBtns.some((b) => b.textContent.includes('ProviderA')), '应显示 ProviderA')
    assert.ok(providerBtns.some((b) => b.textContent.includes('其他')), '无 provider 归入其他')
    assert.equal(container.querySelectorAll('.rt-model-row').length, 0, '主界面不平铺全部模型')
    // 点提供商开弹窗
    await act(async () => { click(providerBtns.find((b) => b.textContent.includes('ProviderA'))) })
    const rows = Array.from(container.querySelectorAll('.rt-provider-modal .rt-model-row'))
    assert.equal(rows.length, 2, '弹窗只显示该提供商模型')
    assert.equal(container.querySelectorAll('.rt-model-row-selected').length, 0, '初始无选中')
    // 弹窗内勾选 -> 蓝色选中态 + 对勾
    await act(async () => { click(rows[0]) })
    const selectedRow = container.querySelector('.rt-model-row-selected')
    assert.ok(selectedRow, '勾选后应有蓝色选中行')
    assert.ok(selectedRow.textContent.includes('✓'), '选中行应有对勾')
    // 关弹窗后选择保留 + 已选汇总 + 提供商徽标
    await act(async () => { click(container.querySelector('.rt-provider-done')) })
    assert.equal(container.querySelector('.rt-provider-modal'), null, '弹窗应关闭')
    const summary = Array.from(container.querySelectorAll('.rt-selected-chip'))
    assert.equal(summary.length, 1, '已选汇总应有 1 个')
    assert.ok(summary[0].textContent.includes('A-One'))
    const btnA = Array.from(container.querySelectorAll('.rt-provider-btn')).find((b) => b.textContent.includes('ProviderA'))
    assert.ok(btnA.textContent.includes('已选 1'), '提供商按钮应有已选数量徽标')
    // 点 × 移除
    await act(async () => { click(container.querySelector('.rt-selected-remove')) })
    assert.equal(container.querySelectorAll('.rt-selected-chip').length, 0, '点 × 应移除已选')
    // 气泡宽度与选中蓝样式断言（读注入的 style 文本）
    const css = Array.from(document.querySelectorAll('style')).map((el) => el.textContent).join('\n')
    assert.match(css, /\.rt-bubble\{[^}]*flex:1 1 0%!important[^}]*width:100%!important[^}]*max-width:100%!important[^}]*box-sizing:border-box!important/, '气泡应占满可用宽度')
    assert.match(css, /\.rt-chip-selected\{background:#2563eb/, '选中态应为明确蓝色背景')
    assert.doesNotMatch(css, /\.rt-chip-selected\{[^}]*opacity/, '选中态不用 opacity 表示')
    assert.match(css, /\.rt-model-row-selected\{background:#2563eb/, '弹窗选中行应为蓝色')

    assert.match(css, /\.rt-modal\{[^}]*background:#ffffff[^}]*color:#111827/, 'modal solid bg')
    assert.match(css, /\.rt-modal-mask\{[^}]*background:rgba\(15,23,42,\.68\)/, 'mask dark')
    assert.match(css, /\.rt-model-row\{[^}]*background:#ffffff[^}]*color:#111827/, 'model row solid')
    assert.match(css, /\.rt-provider-btn\{[^}]*background:#ffffff[^}]*color:#111827/, 'provider btn solid')
    assert.match(css, /\.rt-page\{[^}]*background:#ffffff[^}]*color:#111827/, 'page solid')
    assert.doesNotMatch(css, /--dsw-/, 'no theme vars')
    assert.doesNotMatch(css, /background:transparent/, 'no transparent bg')
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\)\}/, 'no stray paren invalidating css rules')
    assert.match(css, /\.rt-center\{[^}]*max-width:none!important[^}]*width:100%!important/, 'center full width')
    assert.match(css, /\.rt-page\{[^}]*width:100%!important[^}]*max-width:none!important/, 'page full width')
    assert.match(css, /\.rt-messages\{[^}]*width:100%!important/, 'messages full width')
    assert.match(css, /\.rt-row\{[^}]*width:100%!important/, 'row full width')
  } finally {
    await cleanup()
  }
}
console.log('PASS client-7: provider grouping / modal select blue / selected summary / bubble width css')


// ---------------- 8) manual advance default / continue button / auto advance ----------------
{
  const { container, calls, cleanup } = await mount({
    savedSettings: { selectedKeys: ['p::model-a', 'p::model-b'], mode: 'round-robin', rounds: 1, seatTimeoutMs: 5000, autoSummary: false, toolsEnabled: false },
    chatImpl: async (payload) => ({ text: 'reply from ' + payload.model, toolCalls: [], evidence: [], usage: null }),
  })
  try {
    const autoBox = Array.from(container.querySelectorAll('input[type=checkbox]')).find((el) => el.closest('label') && el.closest('label').textContent.includes('自动推进'))
    assert.ok(autoBox, 'auto advance toggle exists')
    assert.equal(autoBox.checked, false, 'auto advance default off')
    setValue(container.querySelector('textarea.rt-input'), 'question?')
    await act(async () => { click(container.querySelector('.rt-send')) })
    await waitFor(() => container.querySelector('.rt-continue-btn'), 5000)
    assert.equal(calls.length, 1, 'manual: only first seat spoke before continue')
    assert.ok(container.querySelector('.rt-waiting').textContent.includes('已暂停'), 'waiting hint shown')
    await act(async () => { click(container.querySelector('.rt-continue-btn')) })
    await waitFor(() => calls.length === 2 && !container.querySelector('.rt-btn-danger'), 5000)
    assert.equal(calls.length, 2, 'after continue second seat spoke')
  } finally { await cleanup() }
}
{
  const { container, calls, cleanup } = await mount({
    savedSettings: { selectedKeys: ['p::model-a', 'p::model-b'], mode: 'round-robin', rounds: 1, seatTimeoutMs: 5000, autoSummary: false, toolsEnabled: false, autoAdvance: true },
    chatImpl: async (payload) => ({ text: 'reply from ' + payload.model, toolCalls: [], evidence: [], usage: null }),
  })
  try {
    setValue(container.querySelector('textarea.rt-input'), 'question?')
    await act(async () => { click(container.querySelector('.rt-send')) })
    await waitFor(() => calls.length === 2 && !container.querySelector('.rt-btn-danger'), 5000)
    assert.equal(container.querySelector('.rt-continue-btn'), null, 'auto: no continue button')
  } finally { await cleanup() }
}
console.log('PASS client-8: manual advance pause/continue / auto advance toggle')


// 9) bubble full-width double insurance: inline styles + !important css
{
  const src = fs.readFileSync(path.join(process.cwd(), 'lib', 'client.js'), 'utf8')
  assert.match(src, /className: 'rt-bubble', style: \{ flex: '1 1 0%', minWidth: 0, width: '100%'/)
  assert.match(src, /className: 'rt-row', style: \{ display: 'flex', width: '100%'/)
  assert.match(src, /className: 'rt-messages'[^}]*style: \{ width: '100%'/)
  assert.match(src, /\.rt-bubble\{[^}]*width:100%!important/)
  assert.match(src, /\.rt-page\{[^}]*width:100%!important/)
  assert.match(src, /\.rt-markdown>\*\{width:100%!important/)
}
console.log('PASS client-9: bubble inline full width + important css')

console.log('ALL CLIENT TESTS PASSED')
