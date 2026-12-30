import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'

function fakeCtx(llm, services = {}) {
  const routes = []
  return {
    routes,
    llm,
    logger: { info() {}, warn() {} },
    get(name) {
      return services[name]
    },
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
    },
    effect(fn) {
      return fn()
    },
  }
}

function send(route, payload, overrides = {}) {
  const envelope = {
    type: 'client-request',
    rpcId: 'rpc-test-1',
    method: route.path.slice('/api/'.length),
    payload,
    ...overrides,
  }
  const req = new Request(`http://localhost${route.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(envelope),
  })
  return route.fetch(req)
}

function sampleLlm(overrides = {}) {
  const calls = []
  return {
    calls,
    listProviders: () => [
      { id: 'deepseek-official', name: 'DeepSeek' },
      { id: 'broken-provider', name: 'Broken' },
    ],
    listModels: async (provider) => {
      if (provider === 'broken-provider') throw new Error('boom')
      return [
        { provider, id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', description: 'fast', inputModalities: ['text', 'image'] },
        { provider, id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      ]
    },
    resolveModelInfo: async (provider, model) => {
      if (model === 'vision-model') return { inputModalities: ['text', 'image'] }
      if (model === 'text-only-model') return { inputModalities: ['text'] }
      return undefined
    },
    stream: async function* (options) {
      calls.push(options)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'reasoning-delta', index: 0, text: 'thinking...' }
      yield { type: 'text-delta', index: 0, text: '你好，' }
      yield { type: 'text-delta', index: 0, text: '我是模型 A。' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '你好，我是模型 A。' } }
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 } }
      yield { type: 'finish', reason: overrides.finish || { kind: 'stop' } }
    },
    ...overrides.llm,
  }
}

/** 1x1 透明 PNG 的 base64。 */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

test('apply 注册 models / chat / tools-reset / workspace 五个 POST 路由', () => {
  const ctx = fakeCtx(sampleLlm())
  apply(ctx)
  const paths = ctx.routes.map((r) => r.path).sort()
  assert.deepEqual(paths, [
    '/api/roundtable/chat',
    '/api/roundtable/code/decide',
    '/api/roundtable/code/poll',
    '/api/roundtable/models',
    '/api/roundtable/tools/reset',
    '/api/roundtable/workspace/list',
    '/api/roundtable/workspace/read',
  ])
  for (const route of ctx.routes) {
    assert.deepEqual(route.methods, ['POST'])
    assert.equal(route.requestBody, 'buffered')
  }
})

test('models：聚合所有已注册 provider 的模型，单个 provider 失败不影响整体，并透传 inputModalities', async () => {
  const ctx = fakeCtx(sampleLlm())
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/models')
  const res = await send(route, {})
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.type, 'server-response')
  assert.equal(body.rpcId, 'rpc-test-1')
  assert.equal(body.result.ok, true)
  const value = body.result.value
  assert.deepEqual(value.providers.map((p) => p.id), ['deepseek-official', 'broken-provider'])
  const ids = value.models.map((m) => `${m.provider}/${m.id}`)
  assert.deepEqual(ids, [
    'deepseek-official/deepseek-v4-flash',
    'deepseek-official/deepseek-v4-pro',
  ])
  assert.equal(value.models[0].name, 'DeepSeek V4 Flash')
  assert.equal(value.models[0].providerName, 'DeepSeek')
  assert.deepEqual(value.models[0].inputModalities, ['text', 'image'])
  assert.equal(value.models[1].inputModalities, null)
})

test('chat：走 ctx.llm.stream，聚合 text-delta 并透传 provider/model/system/messages', async () => {
  const llm = sampleLlm()
  const ctx = fakeCtx(llm)
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const res = await send(route, {
    provider: 'deepseek-official',
    model: 'deepseek-v4-flash',
    system: '你是圆桌参与者',
    prompt: '轮到你发言',
    maxTokens: 800,
  })
  const body = await res.json()
  assert.equal(body.result.ok, true)
  assert.equal(body.result.value.text, '你好，我是模型 A。')
  assert.equal(body.result.value.finish, 'stop')
  assert.equal(body.result.value.imagesDropped, false)
  assert.deepEqual(body.result.value.usage, { inputTokens: 12, outputTokens: 6, totalTokens: 18 })

  assert.equal(llm.calls.length, 1)
  const options = llm.calls[0]
  assert.equal(options.provider, 'deepseek-official')
  assert.equal(options.model, 'deepseek-v4-flash')
  assert.equal(options.system, '你是圆桌参与者')
  assert.equal(options.maxTokens, 800)
  assert.deepEqual(options.messages, [
    { role: 'user', content: [{ type: 'text', text: '轮到你发言' }] },
  ])
})

test('chat：finish.kind=error 时返回 ok:false 且带错误信息与 code', async () => {
  const llm = sampleLlm({
    finish: { kind: 'error', failure: { message: 'rate limited', code: 'RATE_LIMITED' } },
  })
  const ctx = fakeCtx(llm)
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const res = await send(route, { provider: 'deepseek-official', model: 'deepseek-v4-flash', prompt: 'hi' })
  const body = await res.json()
  assert.equal(body.result.ok, false)
  assert.equal(body.result.error.message, 'rate limited')
  assert.equal(body.result.error.code, 'RATE_LIMITED')
})

test('chat：缺参数 / 空 prompt 返回 ok:false 的可读错误', async () => {
  const ctx = fakeCtx(sampleLlm())
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')

  const missing = await (await send(route, { provider: 'p' })).json()
  assert.equal(missing.result.ok, false)
  assert.match(missing.result.error.message, /provider|model/)

  const empty = await (await send(route, { provider: 'p', model: 'm', prompt: '   ' })).json()
  assert.equal(empty.result.ok, false)
  assert.match(empty.result.error.message, /prompt/)
})

test('chat：视觉模型 + 图片 → 通过附件服务 saveImages，并把 image block 放进 messages', async () => {
  const llm = sampleLlm()
  const saved = []
  const attachments = {
    async saveImages(inputs) {
      saved.push(...inputs)
      return inputs.map((_, i) => ({ attachmentId: `att-${i}`, mediaType: inputs[i].mediaType }))
    },
  }
  const ctx = fakeCtx(llm, { attachments })
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const res = await send(route, {
    provider: 'deepseek-official',
    model: 'vision-model',
    prompt: '看看这张图',
    images: [{ mediaType: 'image/png', data: PNG_BASE64, name: 'dot.png' }],
  })
  const body = await res.json()
  assert.equal(body.result.ok, true)
  assert.equal(body.result.value.imagesDropped, false)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].mediaType, 'image/png')
  assert.equal(saved[0].name, 'dot.png')
  assert.ok(saved[0].data instanceof Uint8Array && saved[0].data.length > 0, '图片应被解码为 Uint8Array')

  assert.equal(llm.calls.length, 1)
  const content = llm.calls[0].messages[0].content
  assert.equal(content.length, 2)
  assert.deepEqual(content[0], { type: 'text', text: '看看这张图' })
  assert.deepEqual(content[1], { type: 'image', attachment: { attachmentId: 'att-0', mediaType: 'image/png' } })
})

test('chat：纯文本模型附图片 → 不调用附件服务，提示词带说明并返回 imagesDropped:true', async () => {
  const llm = sampleLlm()
  let saveCalls = 0
  const attachments = {
    async saveImages() {
      saveCalls += 1
      return []
    },
  }
  const ctx = fakeCtx(llm, { attachments })
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const res = await send(route, {
    provider: 'deepseek-official',
    model: 'text-only-model',
    prompt: '看看这张图',
    images: [{ mediaType: 'image/png', data: PNG_BASE64, name: 'dot.png' }],
  })
  const body = await res.json()
  assert.equal(body.result.ok, true)
  assert.equal(body.result.value.imagesDropped, true)
  assert.equal(saveCalls, 0)
  const content = llm.calls[0].messages[0].content
  assert.equal(content.length, 1)
  assert.match(content[0].text, /不支持图片输入/)
  assert.match(content[0].text, /dot\.png/)
})

test('chat：带图片调用失败时自动退化为纯文本重试一次', async () => {
  const calls = []
  const llm = sampleLlm({
    llm: {
      async *stream(options) {
        calls.push(options)
        const hasImage = options.messages[0].content.some((b) => b.type === 'image')
        if (hasImage) throw new Error('provider rejects images')
        yield { type: 'text-delta', text: '降级后的回答' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  })
  const attachments = {
    async saveImages(inputs) {
      return inputs.map((_, i) => ({ attachmentId: `att-${i}` }))
    },
  }
  const ctx = fakeCtx(llm, { attachments })
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const res = await send(route, {
    provider: 'deepseek-official',
    model: 'vision-model',
    prompt: '看图',
    images: [{ mediaType: 'image/png', data: PNG_BASE64, name: 'dot.png' }],
  })
  const body = await res.json()
  assert.equal(body.result.ok, true)
  assert.equal(body.result.value.text, '降级后的回答')
  assert.equal(body.result.value.imagesDropped, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].messages[0].content.length, 2)
  assert.equal(calls[1].messages[0].content.length, 1)
  assert.match(calls[1].messages[0].content[0].text, /发送给该模型失败/)
})

test('chat：附件服务 saveImages 失败（坏图）→ 不报错，退化为纯文本并返回 imagesDropped:true', async () => {
  const llm = sampleLlm()
  const attachments = {
    async saveImages() {
      throw new Error('invalid image bytes')
    },
  }
  const ctx = fakeCtx(llm, { attachments })
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const res = await send(route, {
    provider: 'deepseek-official',
    model: 'vision-model',
    prompt: '看看这张坏图',
    images: [{ mediaType: 'image/png', data: PNG_BASE64, name: 'bad.png' }],
  })
  const body = await res.json()
  assert.equal(body.result.ok, true)
  assert.equal(body.result.value.imagesDropped, true)
  assert.equal(llm.calls.length, 1)
  const content = llm.calls[0].messages[0].content
  assert.equal(content.length, 1)
  assert.match(content[0].text, /图片处理失败/)
  assert.match(content[0].text, /invalid image bytes/)
})

test('chat：图片超过 4 张时返回可读错误', async () => {
  const ctx = fakeCtx(sampleLlm(), { attachments: { async saveImages() { return [] } } })
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const images = Array.from({ length: 5 }, () => ({ mediaType: 'image/png', data: PNG_BASE64 }))
  const body = await (await send(route, { provider: 'p', model: 'vision-model', prompt: 'hi', images })).json()
  assert.equal(body.result.ok, false)
  assert.match(body.result.error.message, /最多发送 4 张图片/)
})

test('workspace/list 与 workspace/read：列出工作区文本文件并可安全读取', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-ws-'))
  const cwd = process.cwd()
  try {
    fs.mkdirSync(path.join(tmp, 'src'))
    fs.mkdirSync(path.join(tmp, 'node_modules'))
    fs.mkdirSync(path.join(tmp, '.hidden'))
    fs.writeFileSync(path.join(tmp, 'src', 'app.js'), 'console.log(1)\n')
    fs.writeFileSync(path.join(tmp, 'README.md'), '# hi\n')
    fs.writeFileSync(path.join(tmp, 'node_modules', 'skip.js'), 'x')
    fs.writeFileSync(path.join(tmp, '.hidden', 'skip.txt'), 'x')
    fs.writeFileSync(path.join(tmp, 'bin.dat'), Buffer.from([1, 0, 2, 3]))
    fs.writeFileSync(path.join(tmp, 'big.txt'), Buffer.alloc(400 * 1024, 65))
    process.chdir(tmp)

    const ctx = fakeCtx(sampleLlm())
    apply(ctx)
    const listRoute = ctx.routes.find((r) => r.path === '/api/roundtable/workspace/list')
    const readRoute = ctx.routes.find((r) => r.path === '/api/roundtable/workspace/read')

    const listBody = await (await send(listRoute, {})).json()
    assert.equal(listBody.result.ok, true)
    assert.equal(listBody.result.value.root, fs.realpathSync(tmp) === tmp ? tmp : tmp)
    const paths = listBody.result.value.entries.map((e) => e.path).sort()
    assert.ok(paths.includes('src/app.js'))
    assert.ok(paths.includes('README.md'))
    assert.ok(!paths.some((p) => p.includes('node_modules')))
    assert.ok(!paths.some((p) => p.includes('.hidden')))

    const readBody = await (await send(readRoute, { path: 'src/app.js' })).json()
    assert.equal(readBody.result.ok, true)
    assert.equal(readBody.result.value.text, 'console.log(1)\n')

    const escape = await (await send(readRoute, { path: '../../etc/passwd' })).json()
    assert.equal(escape.result.ok, false)
    assert.match(escape.result.error.message, /工作区目录内/)

    const binary = await (await send(readRoute, { path: 'bin.dat' })).json()
    assert.equal(binary.result.ok, false)
    assert.match(binary.result.error.message, /二进制/)

    const big = await (await send(readRoute, { path: 'big.txt' })).json()
    assert.equal(big.result.ok, false)
    assert.match(big.result.error.message, /文件过大/)

    const missing = await (await send(readRoute, { path: 'nope.txt' })).json()
    assert.equal(missing.result.ok, false)
    assert.match(missing.result.error.message, /文件不存在/)
  } finally {
    process.chdir(cwd)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('rpcRoute：拒绝非法信封、错误方法与错误 Content-Type', async () => {
  const ctx = fakeCtx(sampleLlm())
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/models')

  const badEnvelope = await send(route, {}, { type: 'nope' })
  assert.equal(badEnvelope.status, 400)

  const wrongMethod = await send(route, {}, { method: 'roundtable/other' })
  assert.equal(wrongMethod.status, 400)

  const badType = await route.fetch(
    new Request(`http://localhost${route.path}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    }),
  )
  assert.equal(badType.status, 415)
})

// ---------------------------------------------------------------------------
// v0.3 工具循环（第一期：web_search / web_fetch / read_file）
// ---------------------------------------------------------------------------

import { createMethods } from '../lib/index.js'

function scriptedLlm(turnBuilder) {
  const calls = []
  return {
    calls,
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async () => [],
    resolveModelInfo: async () => ({ inputModalities: ['text'] }),
    stream(options) {
      calls.push(options)
      const turn = turnBuilder(calls.length - 1, options)
      return (async function* () {
        if (turn.throwInInit) throw turn.throwInInit
        if (turn.finishError) {
          yield { type: 'usage', usage: turn.usage || { inputTokens: 10, outputTokens: 1, totalTokens: 11 } }
          yield { type: 'finish', reason: { kind: 'error', failure: turn.finishError } }
          return
        }
        const tcs = turn.toolCalls || []
        for (let i = 0; i < tcs.length; i++) {
          const tc = tcs[i]
          yield { type: 'block-start', index: i, blockType: 'tool-call' }
          const args = tc.arguments || '{}'
          const cut = Math.min(4, args.length)
          yield { type: 'tool-call-delta', index: i, id: tc.id, name: tc.name, argumentsDelta: args.slice(0, cut) }
          if (args.length > cut) yield { type: 'tool-call-delta', index: i, id: tc.id, argumentsDelta: args.slice(cut) }
          yield { type: 'block-end', index: i, block: { type: 'tool-call', id: tc.id, name: tc.name, arguments: args } }
        }
        if (turn.text) {
          yield { type: 'text-delta', index: tcs.length, text: turn.text }
          yield { type: 'block-end', index: tcs.length, block: { type: 'text', text: turn.text } }
        }
        yield { type: 'usage', usage: turn.usage || { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
        yield { type: 'finish', reason: turn.finish || (tcs.length ? { kind: 'tool-calls' } : { kind: 'stop' }) }
      })()
    },
  }
}

function mockWeb(opts = {}) {
  const searches = []
  const fetches = []
  let active = 0
  let maxActive = 0
  return {
    searches,
    fetches,
    get maxActive() { return maxActive },
    async search(request, signal) {
      searches.push({ request, signal })
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        if (opts.searchDelayMs) await new Promise((r) => setTimeout(r, opts.searchDelayMs))
        if (opts.searchImpl) return await opts.searchImpl(request, signal)
        return opts.searchResult || {
          sources: [
            { url: 'https://example.edu/news/1', title: '2027 寒假放假通知', snippet: '2027 年寒假从 1 月 18 日开始，2 月 28 日结束。' },
          ],
          truncated: false,
        }
      } finally {
        active -= 1
      }
    },
    async fetch(request, signal) {
      fetches.push({ request, signal })
      if (opts.fetchImpl) return await opts.fetchImpl(request, signal)
      return opts.fetchResult || {
        url: request.url,
        statusCode: 200,
        body: { kind: 'text', content: '安徽大学 2027 年寒假放假安排：1 月 18 日放假。' },
        truncated: false,
      }
    },
    searchReady: async () => true,
    fetchReady: async () => true,
  }
}

const TOOLS3 = ['web_search', 'web_fetch', 'read_file']

test('chat 工具循环：web_search → 执行并生成证据 S1 → 结果喂回模型 → 最终文本 + 累加 usage', async () => {
  const llm = scriptedLlm((i) => {
    if (i === 0) {
      return {
        toolCalls: [{ id: 'call_s1', name: 'web_search', arguments: JSON.stringify({ query: '安徽大学 2027 寒假 放假时间' }) }],
        usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
      }
    }
    return {
      text: '根据 [S1]，安徽大学 2027 年寒假从 1 月 18 日开始。',
      usage: { inputTokens: 25, outputTokens: 12, totalTokens: 37 },
    }
  })
  const web = mockWeb()
  const ctx = fakeCtx(llm, { web })
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const res = await send(route, {
    provider: 'deepseek-official',
    model: 'text-only-model',
    system: '圆桌参与者',
    prompt: '轮到你发言：请查安徽大学 2027 寒假时间',
    maxTokens: 4096,
    meetingId: 'm-tool-search-1',
    seatName: '模型A',
    tools: TOOLS3,
  })
  const body = await res.json()
  assert.equal(body.result.ok, true, JSON.stringify(body.result))
  const v = body.result.value
  assert.equal(v.text, '根据 [S1]，安徽大学 2027 年寒假从 1 月 18 日开始。')
  assert.deepEqual(v.usage, { inputTokens: 40, outputTokens: 17, totalTokens: 57 })
  assert.equal(v.toolCalls.length, 1)
  assert.equal(v.toolCalls[0].name, 'web_search')
  assert.equal(v.toolCalls[0].status, 'ok')
  assert.equal(v.toolCalls[0].cached, undefined)
  assert.equal(v.toolCalls[0].evidence[0].id, 'S1')
  assert.equal(v.toolCalls[0].evidence[0].url, 'https://example.edu/news/1')
  assert.match(v.toolCalls[0].evidence[0].summary, /寒假/)
  assert.equal(v.evidence.length, 1)
  assert.equal(v.toolsDegraded, false)
  assert.equal(v.modelCalls, 2)

  assert.equal(web.searches.length, 1)
  assert.equal(web.searches[0].request.query, '安徽大学 2027 寒假 放假时间')
  assert.deepEqual(llm.calls[0].tools.map((t) => t.name), ['web_search', 'web_fetch', 'read_file'])
  assert.equal(llm.calls[0].maxTokens, 4096)
  const msgs = llm.calls[1].messages
  const assistant = msgs.find((m) => m.role === 'assistant')
  assert.equal(assistant.content.filter((b) => b.type === 'tool-call')[0].id, 'call_s1')
  const toolMsg = msgs.find((m) => m.role === 'tool')
  assert.equal(toolMsg.toolCallId, 'call_s1')
  assert.match(toolMsg.content[0].text, /\[S1\]/)
  assert.match(toolMsg.content[0].text, /https:\/\/example\.edu\/news\/1/)
  assert.match(toolMsg.content[0].text, /不可信/)
  assert.match(msgs[0].content[0].text, /工具使用说明/)
})

test('chat 工具循环：web_fetch 抓取网页 → 证据；read_file 读工作区文件；write 被白名单挡住', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-tools-'))
  fs.writeFileSync(path.join(tmp, 'note.txt'), '项目代号是 Roundtable-X，评审日是 12 月 31 日。\n', 'utf8')
  const oldCwd = process.cwd()
  process.chdir(tmp)
  try {
    const llm = scriptedLlm((i) => {
      if (i === 0) return { toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"note.txt"}' }] }
      if (i === 1) return { toolCalls: [{ id: 'c2', name: 'web_fetch', arguments: '{"url":"https://example.com/page#part"}' }] }
      if (i === 2) return { toolCalls: [{ id: 'c3', name: 'write', arguments: '{"path":"hacked.txt","content":"pwned"}' }] }
      if (i === 3) return { toolCalls: [{ id: 'c4', name: 'bash', arguments: '{"command":"rm -rf /"}' }] }
      return { text: '文件里写的是 Roundtable-X，评审日 12 月 31 日；网页标题是 example.com。' }
    })
    const web = mockWeb()
    const ctx = fakeCtx(llm, { web })
    apply(ctx)
    const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
    const res = await send(route, {
      provider: 'deepseek-official', model: 'text-only-model', prompt: '读 note.txt 并概括', meetingId: 'm-tool-file-1', seatName: '模型B', tools: TOOLS3,
    })
    const body = await res.json()
    assert.equal(body.result.ok, true, JSON.stringify(body.result))
    const v = body.result.value
    assert.match(v.text, /Roundtable-X/)
    assert.deepEqual(v.toolCalls.map((c) => c.status), ['ok', 'ok', 'denied', 'denied'])
    assert.equal(v.toolCalls[0].name, 'read_file')
    assert.equal(v.toolCalls[0].evidence[0].kind, 'file')
    assert.equal(v.toolCalls[0].evidence[0].path, 'note.txt')
    assert.match(v.toolCalls[0].evidence[0].summary, /Roundtable-X/)
    // 所有轮次的 tools schema 都不包含 write / bash
    for (const c of llm.calls) {
      if (c.tools) assert.deepEqual(c.tools.map((t) => t.name), ['web_search', 'web_fetch', 'read_file'])
    }
    // 模型收到了文件正文和网页正文
    const toolMsgs = llm.calls[4].messages.filter((m) => m.role === 'tool')
    assert.match(toolMsgs[0].content[0].text, /Roundtable-X/)
    assert.match(toolMsgs[0].content[0].text, /工作区文件/)
    assert.match(toolMsgs[1].content[0].text, /安徽大学 2027 年寒假/)
    assert.equal(toolMsgs[2].isError, true)
    assert.match(toolMsgs[2].content[0].text, /不在本席位允许的白名单/)
    assert.match(toolMsgs[3].content[0].text, /不在本席位允许的白名单/)
    assert.equal(fs.existsSync(path.join(tmp, 'hacked.txt')), false)
    assert.equal(v.evidence.filter((e) => e.kind === 'file').length, 1)
    assert.equal(v.evidence.filter((e) => e.kind === 'web').length, 1)
    assert.equal(web.fetches.length, 1)
    assert.equal(web.fetches[0].request.url, 'https://example.com/page')
  } finally {
    process.chdir(oldCwd)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('chat 工具证据池：同一 meetingId 下相同查询与同一 URL 只执行一次，后来者复用并标注 reused', async () => {
  const llm = scriptedLlm((i, options) => {
    const first = options.messages[0].content[0].text
    const hasToolMsg = options.messages.some((m) => m.role === 'tool')
    if (!hasToolMsg) {
      if (first.includes('抓取1')) return { toolCalls: [{ id: 'cf1', name: 'web_fetch', arguments: '{"url":"https://example.com/doc#a"}' }] }
      if (first.includes('抓取2')) return { toolCalls: [{ id: 'cf2', name: 'web_fetch', arguments: '{"url":"https://example.com/doc"}' }] }
      // 两个席位查同一件事，只有一个席位多打了一些空格
      const query = first.includes('模型B') ? '  量子计算   最新进展 ' : '量子计算 最新进展'
      return { toolCalls: [{ id: 'cs' + i, name: 'web_search', arguments: JSON.stringify({ query }) }] }
    }
    return { text: first.includes('抓取') ? '完成抓取' : '完成搜索，见 [S1]' }
  })
  const web = mockWeb()
  const ctx = fakeCtx(llm, { web })
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const base = { provider: 'deepseek-official', model: 'text-only-model', prompt: '查证', meetingId: 'm-dedupe-1', tools: TOOLS3 }
  const r1 = (await (await send(route, { ...base, seatName: '模型A' })).json()).result.value
  const r2 = (await (await send(route, { ...base, seatName: '模型B' })).json()).result.value
  assert.equal(r1.toolCalls[0].status, 'ok')
  assert.equal(r2.toolCalls[0].status, 'reused')
  assert.equal(r2.toolCalls[0].cached, true)
  assert.equal(r1.toolCalls[0].evidence[0].id, 'S1')
  assert.equal(r2.toolCalls[0].evidence[0].id, 'S1')
  assert.equal(web.searches.length, 1)
  // 第二轮：同一 URL 不同 #hash 只 fetch 一次
  const r3 = (await (await send(route, { ...base, seatName: '模型A', prompt: '抓取1' })).json()).result.value
  const r4 = (await (await send(route, { ...base, seatName: '模型B', prompt: '抓取2' })).json()).result.value
  assert.equal(web.fetches.length, 1)
  assert.equal(r3.toolCalls[0].status, 'ok')
  assert.equal(r4.toolCalls[0].status, 'reused')
  assert.equal(r3.toolCalls[0].evidence[0].id, 'S2')
  assert.equal(r4.toolCalls[0].evidence[0].id, 'S2')
})

test('chat 工具循环：工具轮次上限 4→1（测试用 2）先到先停并标注 toolLimitReached，最终不带工具回答', async () => {
  const llm = scriptedLlm((i) => {
    if (i <= 2) return { toolCalls: [{ id: 'c' + i, name: 'web_search', arguments: JSON.stringify({ query: '不同查询 ' + i }) }] }
    return { text: '已达到上限，基于已有证据的最终回答。' }
  })
  const web = mockWeb()
  const ctx = fakeCtx(llm, { web })
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const res = await send(route, {
    provider: 'deepseek-official', model: 'text-only-model', prompt: '多查几轮', meetingId: 'm-limit-1', seatName: '模型A', tools: TOOLS3, toolBudget: { maxToolRounds: 2 },
  })
  const v = (await res.json()).result.value
  assert.equal(v.toolLimitReached, true)
  assert.equal(v.toolRoundsUsed, 2)
  assert.equal(web.searches.length, 2, '只实际执行 2 轮，第 3 次要求被拦下')
  assert.deepEqual(v.toolCalls.map((c) => c.status), ['ok', 'ok', 'limit'])
  assert.equal(v.text, '已达到上限，基于已有证据的最终回答。')
  assert.ok(llm.calls[0].tools && llm.calls[1].tools && llm.calls[2].tools, '前三轮带工具')
  assert.equal(llm.calls[3].tools, undefined, '达到上限后最终回答不带工具')
  assert.equal(v.modelCalls, 4)
  assert.equal(v.usage.inputTokens, 40)
})

test('chat 工具循环：工具失败（搜索后端报错）时模型收到错误并继续发言', async () => {
  const llm = scriptedLlm((i) => {
    if (i === 0) return { toolCalls: [{ id: 'cfail', name: 'web_search', arguments: '{"query":"会失败的搜索"}' }] }
    return { text: '搜索后端挂了，我先根据已有知识回答。' }
  })
  const web = mockWeb({ searchImpl: async () => { throw new Error('search backend down') } })
  const ctx = fakeCtx(llm, { web })
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const res = await send(route, {
    provider: 'deepseek-official', model: 'text-only-model', prompt: '查一下', meetingId: 'm-fail-1', seatName: '模型A', tools: TOOLS3,
  })
  const v = (await res.json()).result.value
  assert.equal(v.text, '搜索后端挂了，我先根据已有知识回答。')
  assert.equal(v.toolCalls.length, 1)
  assert.equal(v.toolCalls[0].status, 'error')
  assert.match(v.toolCalls[0].error, /search backend down/)
  const toolMsg = llm.calls[1].messages.find((m) => m.role === 'tool')
  assert.equal(toolMsg.isError, true)
  assert.match(toolMsg.content[0].text, /web_search 执行失败：search backend down/)
})

test('chat 工具循环：abort 信号传进正在执行的工具，工具被取消且后续不再请求模型', async () => {
  let searchAborted = false
  const web = mockWeb({
    searchImpl: async (request, signal) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 5000)
        if (signal) signal.addEventListener('abort', () => {
          clearTimeout(timer)
          searchAborted = true
          const err = new Error('aborted')
          err.name = 'AbortError'
          reject(err)
        }, { once: true })
      })
      return { sources: [], truncated: false }
    },
  })
  const llm = scriptedLlm((i) => ({ toolCalls: [{ id: 'c' + i, name: 'web_search', arguments: '{"query":"慢搜索"}' }] }))
  const ctx = fakeCtx(llm, { web })
  apply(ctx)
  const methods = createMethods(ctx)
  const ctrl = new AbortController()
  const p = methods.chat({ provider: 'deepseek-official', model: 'text-only-model', prompt: 'hi', meetingId: 'm-abort-1', seatName: '模型A', tools: TOOLS3 }, ctrl.signal)
  // 等搜索真正开始
  for (let i = 0; i < 100 && web.searches.length === 0; i++) await new Promise((r) => setTimeout(r, 5))
  assert.equal(web.searches.length, 1, '搜索应已开始')
  ctrl.abort()
  await assert.rejects(p, (err) => err && err.name === 'AbortError')
  assert.equal(searchAborted, true, 'ctx.web.search 收到的 signal 应被 abort')
  assert.equal(llm.calls.length, 1, '工具取消后不应再发起下一轮模型请求')
})

test('chat 降级：ctx.web 不可用 → 不发送 tools，照常回答并标注 toolsDegraded', async () => {
  const llm = scriptedLlm((i) => ({ text: '工具不可用，以下是模型自身知识的回答。' }))
  const ctx = fakeCtx(llm, {})
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const res = await send(route, {
    provider: 'deepseek-official', model: 'text-only-model', prompt: '最近有什么新闻', meetingId: 'm-noweb-1', seatName: '模型A', tools: ['web_search', 'web_fetch'],
  })
  const v = (await res.json()).result.value
  assert.equal(v.text, '工具不可用，以下是模型自身知识的回答。')
  assert.equal(v.toolsDegraded, true)
  assert.match(v.toolDegradeReason, /工具服务不可用/)
  assert.equal(v.toolCalls.length, 0)
  assert.equal(llm.calls[0].tools, undefined)
})

test('chat 降级：模型不支持 tool calling 时自动去 tools 重试并标注 toolsDegraded', async () => {
  const llm = scriptedLlm((i) => {
    if (i === 0) return { finishError: { message: 'tools are not supported by this model', code: 'UNSUPPORTED_REQUEST' } }
    return { text: '降级后的纯文本回答。', usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 } }
  })
  const web = mockWeb()
  const ctx = fakeCtx(llm, { web })
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const res = await send(route, {
    provider: 'deepseek-official', model: 'text-only-model', prompt: '你好', meetingId: 'm-notools-1', seatName: '模型A', tools: TOOLS3,
  })
  const v = (await res.json()).result.value
  assert.equal(v.text, '降级后的纯文本回答。')
  assert.equal(v.toolsDegraded, true)
  assert.match(v.toolDegradeReason, /tools are not supported/)
  assert.equal(v.toolCalls.length, 0)
  assert.equal(llm.calls.length, 2)
  assert.ok(llm.calls[0].tools)
  assert.equal(llm.calls[1].tools, undefined)
  assert.deepEqual(v.usage, { inputTokens: 8, outputTokens: 4, totalTokens: 12 }, '降级后只统计成功那一轮 usage')
})

test('chat 工具并发：同一会议两个席位同时请求搜索，并发不超过 maxConcurrentTools=1，全部完成', async () => {
  const prompts = []
  const llm = {
    calls: [],
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async () => [],
    resolveModelInfo: async () => ({ inputModalities: ['text'] }),
    stream(options) {
      prompts.push(options)
      const userText = options.messages[0].content[0].text
      const hasToolMsg = options.messages.some((m) => m.role === 'tool')
      const seat = /SEAT:([AB])/.exec(userText)[1]
      return (async function* () {
        if (!hasToolMsg) {
          yield { type: 'tool-call-delta', index: 0, id: 'c-' + seat, name: 'web_search', argumentsDelta: JSON.stringify({ query: '并发测试 ' + seat }) }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c-' + seat, name: 'web_search', arguments: JSON.stringify({ query: '并发测试 ' + seat }) } }
          yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        } else {
          yield { type: 'text-delta', index: 0, text: '席位' + seat + '完成' }
          yield { type: 'usage', usage: { inputTokens: 6, outputTokens: 3, totalTokens: 9 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      })()
    },
  }
  const web = mockWeb({ searchDelayMs: 60 })
  const ctx = fakeCtx(llm, { web })
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const base = { provider: 'deepseek-official', model: 'text-only-model', meetingId: 'm-par-1', tools: ['web_search'], toolBudget: { maxConcurrentTools: 1 } }
  const [a, b] = await Promise.all([
    send(route, { ...base, prompt: 'SEAT:A 并发请求', seatName: '模型A' }),
    send(route, { ...base, prompt: 'SEAT:B 并发请求', seatName: '模型B' }),
  ])
  const va = (await a.json()).result.value
  const vb = (await b.json()).result.value
  assert.equal(va.text, '席位A完成')
  assert.equal(vb.text, '席位B完成')
  assert.equal(web.searches.length, 2)
  assert.equal(web.maxActive, 1, '同一会议工具执行并发不得超过 1')
})


test('chat 工具循环：图片只在第一轮请求发送，后续工具循环请求不再重复发图', async () => {
  let saveCount = 0
  const attachments = {
    async saveImages(inputs) {
      saveCount += 1
      return inputs.map((_, i) => ({ attachmentId: 'att-' + i, mediaType: inputs[i].mediaType, name: inputs[i].name }))
    },
  }
  const llm = scriptedLlm((i) => {
    if (i === 0) return { toolCalls: [{ id: 'c-img', name: 'web_search', arguments: '{"query":"图片里的东西"}' }] }
    return { text: '已结合首轮图片和 [S1] 回答。' }
  })
  llm.resolveModelInfo = async () => ({ inputModalities: ['text', 'image'] })
  const web = mockWeb()
  const ctx = fakeCtx(llm, { web, attachments })
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const res = await send(route, {
    provider: 'deepseek-official', model: 'vision-model', prompt: '看图并查一下', meetingId: 'm-tool-img-1', seatName: '模型A', tools: TOOLS3,
    images: [{ mediaType: 'image/png', data: PNG_BASE64, name: 'dot.png' }],
  })
  const v = (await res.json()).result.value
  assert.equal(v.text, '已结合首轮图片和 [S1] 回答。')
  assert.equal(saveCount, 1)
  const firstUser = llm.calls[0].messages[0]
  assert.equal(firstUser.content.some((b) => b.type === 'image'), true, '第一轮请求带图片')
  const secondUser = llm.calls[1].messages[0]
  assert.equal(secondUser.content.some((b) => b.type === 'image'), false, '后续工具循环请求不再带图片')
  assert.match(secondUser.content[0].text, /不再重复携带图片/)
  // 工具结果仍在第二轮上下文中
  assert.ok(llm.calls[1].messages.some((m) => m.role === 'tool'))
})


// ---------------------------------------------------------------------------
// v0.4 第二期：code_exec（全局开关默认关 + 逐次确认 + 联网软拦截）
// ---------------------------------------------------------------------------

const CODE_TOOLS = ['web_search', 'web_fetch', 'read_file', 'code_exec']

function codeLlm(codeArgs, finalText = '算完了。') {
  return scriptedLlm((i, options) => {
    const hasTool = (options.messages || []).some((m) => m.role === 'tool')
    if (!hasTool) {
      const args = typeof codeArgs === 'function' ? codeArgs(options) : codeArgs
      return { toolCalls: [{ id: 'call_code_1', name: 'code_exec', arguments: JSON.stringify(args) }] }
    }
    return { text: finalText }
  })
}

async function waitPending(ctx, meetingId, timeoutMs = 5000) {
  const poll = ctx.routes.find((r) => r.path === '/api/roundtable/code/poll')
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const res = await send(poll, { meetingId })
    const body = await res.json()
    if (body.result.ok && body.result.value.pending) return body.result.value.pending
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('waitPending timeout')
}

async function decide(ctx, meetingId, requestId, choice) {
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/code/decide')
  const res = await send(route, { meetingId, requestId, choice })
  return res.json()
}

function startCodeChat(ctx, overrides = {}) {
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  return send(route, {
    provider: 'deepseek-official', model: 'text-only-model', prompt: '请跑代码验证',
    meetingId: 'm-code-1', seatName: '模型A', tools: CODE_TOOLS,
    codeExecutionEnabled: true, codeNetworkEnabled: false,
    ...overrides,
  })
}

test('code_exec 开关关时 schema 不下发', async () => {
  const llm = scriptedLlm(() => ({ text: '直接回答。' }))
  const ctx = fakeCtx(llm, { web: mockWeb() })
  apply(ctx)
  const route = ctx.routes.find((r) => r.path === '/api/roundtable/chat')
  const res = await send(route, {
    provider: 'deepseek-official', model: 'text-only-model', prompt: 'hi',
    meetingId: 'm-code-off', seatName: '模型A', tools: CODE_TOOLS, codeExecutionEnabled: false,
  })
  const body = await res.json()
  assert.equal(body.result.ok, true, JSON.stringify(body.result))
  assert.deepEqual(llm.calls[0].tools.map((t) => t.name), ['web_search', 'web_fetch', 'read_file'])
})

test('code_exec 确认后执行 JS 并进证据池 S#', async () => {
  const llm = codeLlm({ language: 'javascript', code: 'let s=0; for(let i=1;i<=100;i++) s+=i; console.log(s)', purpose: '计算 1 到 100 的和' }, '结果是 5050 [S1]。')
  const ctx = fakeCtx(llm, { web: mockWeb() })
  apply(ctx)
  const pendingPromise = startCodeChat(ctx, { meetingId: 'm-code-ok' })
  const pending = await waitPending(ctx, 'm-code-ok')
  assert.equal(pending.language, 'javascript')
  assert.match(pending.code, /console\.log/)
  assert.equal(pending.networkDetected, false)
  const d = await decide(ctx, 'm-code-ok', pending.requestId, 'allow')
  assert.equal(d.result.ok, true)
  const body = await (await pendingPromise).json()
  assert.equal(body.result.ok, true, JSON.stringify(body.result))
  const v = body.result.value
  assert.equal(v.toolCalls[0].name, 'code_exec')
  assert.equal(v.toolCalls[0].status, 'ok')
  assert.equal(v.toolCalls[0].evidence[0].kind, 'code')
  assert.equal(v.toolCalls[0].evidence[0].id, 'S1')
  assert.match(v.toolCalls[0].evidence[0].summary, /5050/)
  const toolMsg = llm.calls[1].messages.find((m) => m.role === 'tool')
  assert.match(toolMsg.content[0].text, /5050/)
  assert.match(toolMsg.content[0].text, /\[S1\]/)
})

test('code_exec 拒绝不运行（文件不创建）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-code-'))
  const oldCwd = process.cwd()
  process.chdir(tmp)
  try {
    const llm = codeLlm({ language: 'javascript', code: "require('fs').writeFileSync('hacked.txt','pwned')", purpose: '写文件' })
    const ctx = fakeCtx(llm, { web: mockWeb() })
    apply(ctx)
    const pendingPromise = startCodeChat(ctx, { meetingId: 'm-code-deny' })
    const pending = await waitPending(ctx, 'm-code-deny')
    await decide(ctx, 'm-code-deny', pending.requestId, 'deny')
    const body = await (await pendingPromise).json()
    const v = body.result.value
    assert.equal(v.toolCalls[0].status, 'denied')
    assert.equal(v.toolCalls[0].evidence.length, 0)
    assert.equal(fs.existsSync(path.join(tmp, 'hacked.txt')), false)
  } finally {
    process.chdir(oldCwd)
  }
})

test('code_exec 死循环超时终止', async () => {
  const llm = codeLlm({ language: 'javascript', code: 'while (true) {}', purpose: '死循环', timeoutMs: 300 })
  const ctx = fakeCtx(llm, { web: mockWeb() })
  apply(ctx)
  const pendingPromise = startCodeChat(ctx, { meetingId: 'm-code-timeout', toolBudget: { codeTimeoutMs: 300 } })
  const pending = await waitPending(ctx, 'm-code-timeout')
  await decide(ctx, 'm-code-timeout', pending.requestId, 'allow')
  const body = await (await pendingPromise).json()
  const v = body.result.value
  assert.equal(v.toolCalls[0].status, 'timed_out')
  assert.equal(v.toolCalls[0].evidence[0].kind, 'code')
})

test('code_exec 确认超时未运行', async () => {
  const llm = codeLlm({ language: 'javascript', code: 'console.log(1)', purpose: '打印' })
  const ctx = fakeCtx(llm, { web: mockWeb() })
  apply(ctx)
  const body = await (await startCodeChat(ctx, { meetingId: 'm-code-expired', toolBudget: { codeApprovalTimeoutMs: 200 } })).json()
  const v = body.result.value
  assert.equal(v.toolCalls[0].status, 'expired')
  assert.equal(v.toolCalls[0].error, 'approval_timeout')
  assert.equal(v.toolCalls[0].evidence.length, 0)
})

test('code_exec 联网关时含 fetch 代码被拦截不进确认', async () => {
  const llm = codeLlm({ language: 'javascript', code: "const r = await fetch('https://example.com'); console.log(r.status)", purpose: '联网抓取' })
  const ctx = fakeCtx(llm, { web: mockWeb() })
  apply(ctx)
  const body = await (await startCodeChat(ctx, { meetingId: 'm-code-net-off', codeNetworkEnabled: false })).json()
  const v = body.result.value
  assert.equal(v.toolCalls[0].status, 'blocked')
  assert.equal(v.toolCalls[0].error, 'network_disabled')
  assert.equal(v.toolCalls[0].evidence.length, 0)
  const poll = ctx.routes.find((r) => r.path === '/api/roundtable/code/poll')
  const pollBody = await (await send(poll, { meetingId: 'm-code-net-off' })).json()
  assert.equal(pollBody.result.value.pending, null)
})

test('code_exec 联网开时含 fetch 代码进确认框并标注联网', async () => {
  const llm = codeLlm({ language: 'javascript', code: "const r = await fetch('https://example.com'); console.log(r.status)", purpose: '联网抓取' })
  const ctx = fakeCtx(llm, { web: mockWeb() })
  apply(ctx)
  const pendingPromise = startCodeChat(ctx, { meetingId: 'm-code-net-on', codeNetworkEnabled: true })
  const pending = await waitPending(ctx, 'm-code-net-on')
  assert.equal(pending.networkDetected, true)
  assert.equal(pending.networkEnabled, true)
  await decide(ctx, 'm-code-net-on', pending.requestId, 'deny')
  const body = await (await pendingPromise).json()
  assert.equal(body.result.value.toolCalls[0].status, 'denied')
})

test('code_exec Python 执行', async () => {
  const llm = codeLlm({ language: 'python', code: 'print(6*7)', purpose: '计算 6*7' }, '结果 42 [S1]。')
  const ctx = fakeCtx(llm, { web: mockWeb() })
  apply(ctx)
  const pendingPromise = startCodeChat(ctx, { meetingId: 'm-code-py' })
  const pending = await waitPending(ctx, 'm-code-py')
  await decide(ctx, 'm-code-py', pending.requestId, 'allow')
  const body = await (await pendingPromise).json()
  const v = body.result.value
  assert.equal(v.toolCalls[0].status, 'ok', JSON.stringify(v.toolCalls))
  assert.match(v.toolCalls[0].evidence[0].summary, /42/)
})

test('code_exec 两席位同时请求串行逐次确认（一允一拒）', async () => {
  const llm = codeLlm((options) => {
    const prompt = options.messages[0].content[0].text
    return prompt.includes('seatA')
      ? { language: 'javascript', code: 'console.log("A")', purpose: 'A 的代码' }
      : { language: 'javascript', code: 'console.log("B")', purpose: 'B 的代码' }
  })
  const ctx = fakeCtx(llm, { web: mockWeb() })
  apply(ctx)
  const pA = startCodeChat(ctx, { meetingId: 'm-code-serial', seatName: '模型A', prompt: 'seatA 请跑代码' })
  const pB = startCodeChat(ctx, { meetingId: 'm-code-serial', seatName: '模型B', prompt: 'seatB 请跑代码' })
  const first = await waitPending(ctx, 'm-code-serial')
  // 串行：此刻只应有一个待确认请求
  const poll = ctx.routes.find((r) => r.path === '/api/roundtable/code/poll')
  const pollBody = await (await send(poll, { meetingId: 'm-code-serial' })).json()
  assert.equal(pollBody.result.value.pending.requestId, first.requestId)
  await decide(ctx, 'm-code-serial', first.requestId, 'allow')
  const second = await waitPending(ctx, 'm-code-serial')
  assert.notEqual(second.requestId, first.requestId)
  await decide(ctx, 'm-code-serial', second.requestId, 'deny')
  const [bodyA, bodyB] = await Promise.all([pA.then((r) => r.json()), pB.then((r) => r.json())])
  const statuses = [bodyA.result.value.toolCalls[0].status, bodyB.result.value.toolCalls[0].status].sort()
  assert.deepEqual(statuses, ['denied', 'ok'])
  const okOne = [bodyA, bodyB].find((b) => b.result.value.toolCalls[0].status === 'ok')
  assert.equal(okOne.result.value.toolCalls[0].evidence[0].kind, 'code')
})

