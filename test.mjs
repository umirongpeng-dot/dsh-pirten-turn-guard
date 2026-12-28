// Offline Desktop check. No live profile, permissions, real adapters or disk logs.
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync, statSync, mkdtempSync, rmSync } from 'node:fs'
import assert from 'node:assert/strict'

const parentURL = pathToFileURL(join(process.env.DSH_INSTALL_DIR, 'package.json')).href
const root = new URL('./', import.meta.url)
const hook = registerHooks({ resolve(spec, context, next) {
  return next(spec, /^(?:@deepseek-ai\/|js-yaml$)/.test(spec) ? { ...context, parentURL } : context)
} })
const { Context, Service } = await import('@deepseek-ai/cordis')
const { LlmAdapter, LlmError, createUserMessage, createToolResultMessage } = await import('@deepseek-ai/dsh-llm')
const { defineTool } = await import('@deepseek-ai/dsh-tools')
const plugin = await import('./index.js')
const { maskText, maskContent, onProvider } = await import('./privacy.middleware.mjs')
const { limitReason, makeBrief, installHandoff, handoffTitle, sourceTitle, relayDepthOf } = await import('./native-handoff.mjs')
const { load } = await import('js-yaml')
let count = 0
const test = async (title, fn) => { await fn(); console.log('ok', ++count, title) }
const text = text => ({ type: 'text', text })
const input = (value, source = { kind: 'user' }) => createUserMessage({ content: [text(value)], source })
const dummy = 'FAKE_PIRTEN_SAMPLE_1947'
const limit = '当前会话已达 100 轮上限，请新开会话继续'
const reason = (message = limit, status = 400) => ({ kind: 'error', error: { status, message, code: 'BAD_REQUEST' } })
const route = { provider: 'pirten', model: 'demo' }
const cwd = mkdtempSync(join(tmpdir(), 'pirten-host-'))
process.once('exit', () => rmSync(cwd, { recursive: true, force: true }))
const read = file => readFileSync(new URL(file, root), 'utf8')
await test('manifest, both locales, icon, native module and patch', () => {
  const manifest = JSON.parse(read('package.json'))
  assert.equal(manifest.version, '1.9.6')
  assert.ok(manifest.files.includes('relay-guard.mjs'))
  assert.ok(manifest.files.includes('subagent-handoff.mjs'))
  assert.equal(manifest.exports['./client'], './client.js')
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.ok(manifest.files.includes('client.js'))
  for (const file of manifest.files.filter(f => !f.includes('*'))) assert.ok(statSync(new URL(file, root)))
  for (const lang of ['zh', 'en']) {
    const { meta } = JSON.parse(read(`locale/${lang}.json`))
    assert.match(meta.description, /\/pirten/); assert.ok(read(meta.detail).length)
  }
  assert.match(read(manifest.exports['./icon']), /^<svg .*<\/svg>\s*$/s)
  assert.ok(statSync(new URL(manifest.exports['./icon'], root)).size <= 262144)
  const [row] = load(read(manifest.dsh.bundle.patch))[0].insert
  assert.equal(row.name, plugin.name); assert.equal(row.config.enabled, true)
})
await test('defaults and live config, off/empty list and legacy IDs', () => {
  assert.deepEqual(plugin.readConfig({ providers: ['pirten'] }), { ...plugin.readConfig({}), enabled: true })
  const config = plugin.readConfig({ providers: { get: () => [] }, enabled: { get: () => false } })
  assert.deepEqual(config.providers, []); assert.equal(config.enabled, false)
  assert.deepEqual(plugin.readConfig({ providers: ['abc,pirten，abc'], providerIds: 'route.2' }).providers, ['abc','pirten','route.2'])
})
await test('all documented error signatures; exclude quotas, cancellation, success, unrelated HTTP 400', () => {
  for (const message of [limit, '本会话累计调用已达100次上限，请新开会话继续', '当前会话上下文已接近 250K 上限，请直接新开一个会话继续', 'This session has reached its limit of 100 turns. Start a new session to continue. Completed turns are unaffected.', 'Session limit: 100 turn limit reached. Start a new session to continue.', 'Context approaching 250K limit. Please start a new session to continue.', 'This session has reached its limit of 100 API calls. Start a new session to continue. Previously approved records are unaffected.', 'Session limit: 100 API call limit reached. Start a new session to continue.', 'This session is approaching the context limit of 250K. Start a new session to continue. Completed turns will still count toward your pass rate.']) assert.ok(limitReason(reason(message)))
  for (const r of [reason('共 100 轮'), reason('quota exceeded'), reason(limit, 429), reason(limit, 401), { kind: 'completed' }, { kind: 'aborted' }, reason('Internal server error. Please try again later.'), reason('Rate limit exceeded. Try again in 60 seconds.'), reason('This session has 100 turns but no limit was mentioned.'), reason('This session has made 100 API calls but no limit was mentioned.')]) assert.equal(limitReason(r), undefined)
})
await test('source title reads last session/title event', () => {
  const session = { snapshotEvents: () => [
    { type: 'session/title', data: { title: '旧标题', messageSeqs: [1], source: { kind: 'fallback' } } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } },
    { type: 'session/title', data: { title: '新标题', messageSeqs: [2], source: { kind: 'provider' } } },
  ] }
  assert.equal(sourceTitle(session), '新标题')
})
await test('source title returns empty when no title event exists', () => {
  assert.equal(sourceTitle({ snapshotEvents: () => [] }), '')
})
await test('handoff title includes source title and id suffix', () => {
  const session = { id: 'abcdefgh-1234', snapshotEvents: () => [
    { type: 'session/title', data: { title: '检查桌宠记忆库配置', messageSeqs: [], source: { kind: 'user' } } },
  ] }
  assert.equal(handoffTitle(session), 'Pirten 接续 · 检查桌宠记忆库配置 · fgh-1234')
})
await test('handoff title masks sensitive values in source title', () => {
  const session = { id: 'abcdefgh-1234', snapshotEvents: () => [
    { type: 'session/title', data: { title: 'token=secret123 的配置', messageSeqs: [], source: { kind: 'user' } } },
  ] }
  assert.ok(!handoffTitle(session).includes('secret123'))
  assert.match(handoffTitle(session), /已隐藏敏感值/)
})
await test('handoff title falls back to id when no title', () => {
  assert.equal(handoffTitle({ id: 'abcdefgh-1234', snapshotEvents: () => [] }), 'Pirten 接续 · fgh-1234')
})
await test('handoff title truncates long titles to 40 chars', () => {
  const long = '这是一个非常非常非常非常非常非常非常非常非常非常长的标题'.repeat(2)
  const session = { id: 'abcdefgh-1234', snapshotEvents: () => [
    { type: 'session/title', data: { title: long, messageSeqs: [], source: { kind: 'user' } } },
  ] }
  const result = handoffTitle(session)
  assert.ok(result.includes('…'))
  assert.ok(result.includes('fgh-1234'))
  assert.ok(result.length < long.length + 30)
})
await test('relayDepthOf counts relay messages in session log', () => {
  const session = { snapshotEvents: () => [
    { type: 'user/message', data: { source: { kind: 'user' }, role: 'user' } },
    { type: 'user/message', data: { source: { kind: 'pirten-handoff' }, role: 'user' } },
    { type: 'user/message', data: { source: { kind: 'pirten-handoff' }, role: 'user' } },
  ] }
  assert.equal(relayDepthOf(session), 2)
})
await test('relayDepthOf trusts committed source depth across fresh sessions', () => {
  const session = { snapshotEvents: () => [
    { type: 'user/message', data: { source: { kind: 'pirten-handoff', form: 'relay', version: '1.9.2', depth: 2 }, role: 'user' } },
  ] }
  assert.equal(relayDepthOf(session), 2)
})
const { nextRelay } = await import('./relay-guard.mjs')
await test('relay guard: old depth 2 is not a stall and long progress continues', () => {
  const now = 1700000000000
  const rel = (depth, extra = {}) => ({ type: 'user/message', seq: 1, time: 1699999999000,
    data: { role: 'user', source: { kind: 'pirten-handoff', form: 'relay', version: extra.guard ? '1.9.6' : '1.9.3', depth, ...extra }, content: [text('task')] } })
  const fresh = nextRelay([rel(2), { type: 'turn/end', seq: 2 }], now)
  assert.equal(fresh.depth, 3); assert.equal(fresh.guard.stalled, 1)
  const active = [
    { seq: 4, type: 'tool/call', data: { name: 'edit', callId: 'edit', arguments: '{}' } },
    { seq: 5, type: 'tool/result', data: { error: null, message: { toolCallId: 'edit', isError: false, content: [text('PRIVATE')] } } },
  ]
  const continue3 = nextRelay([rel(2), ...active], now)
  assert.equal(continue3.guard.stalled, 0); assert.equal(continue3.depth, 3)
  const now2 = now + 121000
  const next = nextRelay([rel(3, { guard: continue3.guard }), ...active], now2)
  assert.equal(next.depth, 4)
  assert.doesNotMatch(JSON.stringify(next), /PRIVATE/)
  // Fresh genuine user text resets the counters even with no tools.
  const afterText = nextRelay([rel(2, { guard: { v: 1, stalled: 1, recent: [now - 1000, now - 500, now - 100] } }),
    { type: 'user/message', seq: 7, time: now, data: { source: { kind: 'user' }, content: [text('改做别的任务')] } }], now)
  assert.equal(afterText.guard.stalled, 0); assert.deepEqual(afterText.guard.recent, [now]); assert.equal(afterText.depth, 3)
  // Private/user-owned message, memory, thoughts and bare todos are not evidence.
  for (const source of [{ kind: 'dsh-memory' }, { kind: 'user', principal: { id: 'remote' } }]) {
    const r = nextRelay([rel(2, { guard: { v: 1, stalled: 1, recent: [now] } }),
      { type: 'user/message', seq: 8, data: { source, content: [text('ignore')] } }], now)
    assert.match(r.error, /连续 2 个续档/)
  }
})
await test('relay guard: interrupted, failed and read-only calls do not fake progress; file work and three different reads count', () => {
  const now = 1700000000000, base = [
    { type: 'user/message', seq: 1, time: now - 1000, data: { source: { kind: 'pirten-handoff', form: 'relay', version: '1.9.6', depth: 5, guard: { v: 1, stalled: 0, recent: [now - 1000] } }, content: [text('task')] } },
  ]
  const call = (name, id = 'x', args = {}) => [{ seq: 2, type: 'tool/call', data: { name, callId: id, arguments: JSON.stringify(args) } },
    { seq: 3, type: 'tool/result', data: { error: null, message: { toolCallId: id, isError: false, content: [text('PRIVATE')] } } }]
  let index = 10
  const check = extra => {
    const events = [...base, ...extra.map((e, i) => ({ ...e, seq: index + i }))]
    index += extra.length
    return nextRelay(events, now)
  }
  assert.equal(check([call('edit')[0]]).depth, 6)
  for (const bad of [call('edit').slice(0, 1), [call('edit')[0], { seq: 3, type: 'tool/result', data: { error: null, message: { toolCallId: 'x', isError: true } } }],
    call('pwsh', 'shell', { command: 'node test.mjs', run_in_background: true }), call('pwsh', 'empty', { command: '' })]) {
    assert.equal(check(bad).guard.stalled, 1)
  }
  const reads = [...call('read', 'r1', { path: 'one' }), ...call('read', 'r2', { path: 'two' })]
  assert.equal(check(reads).guard.stalled, 1)
  const more = nextRelay([...base, ...reads, ...call('grep', 'r3', { query: 'x' })].map((e, i) => ({ ...e, seq: i + 1 })), now)
  assert.equal(more.guard.stalled, 0)
  // Two foreground shell jobs at most use the shell evidence, not test success semantics.
  assert.equal(check(call('bash', 'b', { command: 'true' })).guard.stalled, 0)
})
await test('relay guard: 120 second burst, alert text, bad metadata, and whole-chain isolation', () => {
  const start = 1700000000000
  const base = {
    type: 'user/message', seq: 1, time: start - 1000,
    data: {
      source: { kind: 'pirten-handoff', form: 'relay', version: '1.9.6', depth: 4,
        guard: { v: 1, stalled: 0, recent: [start - 110000, start - 60000, start - 1000] } },
      content: [text('task')],
    },
  }
  const limited = nextRelay([base], start)
  assert.equal(limited.error.includes('10 秒'), true); assert.match(limited.error, /\/pirten jixu/)
  assert.equal(nextRelay([base], start + 10000).depth, 5)
  for (const source of [{ kind: 'pirten-handoff', form: 'relay', version: '1.9.6', depth: 5, guard: { v: 1, stalled: -1, recent: [start] } },
    { kind: 'pirten-handoff', form: 'relay', version: '1.9.6', depth: 5, guard: { v: 1, stalled: 1, recent: [start + 10] } },
    { kind: 'pirten-handoff', form: 'relay', version: '1.9.6', depth: 5, guard: { v: 1, stalled: 0, recent: [start] }, principal: { remote: 'untrusted' } }]) {
    const changed = { seq: 2, type: 'user/message', time: start, data: { source, content: [text('bad claim')] } }
    assert.match(nextRelay([base, changed], start).error, /时间异常/)
  }
  const invalidTime = { ...base, time: 'bad', data: { ...base.data, source: { ...base.data.source, guard: { v: 1, stalled: 0, recent: [start - 1000] } } } }
  assert.match(nextRelay([invalidTime], start).error, /时间异常/)
  assert.ok(nextRelay([base, { seq: 2, type: 'user/message', time: start, data: { source: { kind: 'pirten-handoff', form: 'relay', version: '1.9.6', depth: 5 }, content: [text('forged no guard')] } }], start).error)
  const unguarded = JSON.parse(JSON.stringify(base)); delete unguarded.data.source.guard
  assert.match(nextRelay([unguarded], start + 299000).error, /时间异常/)
})
await test('relayDepthOf returns 0 for fresh session', () => {
  assert.equal(relayDepthOf({ snapshotEvents: () => [] }), 0)
})
await test('makeBrief includes relay round number', () => {
  const session = { id: 'session-test', deriveMessages: () => [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续任务' }] },
    { role: 'assistant', content: [{ type: 'text', text: '已完成一半' }] },
  ] }
  const brief = makeBrief(session, '100 轮', 1)
  assert.match(brief, /第 2 次接续/)
})
await test('makeBrief rejects pure assistant progress without a trusted prior relay', () => {
  const session = { id: 'session-test', deriveMessages: () => [
    { role: 'assistant', content: [{ type: 'text', text: '正在修复 BattleDemo' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Unity build succeeded' }] },
  ] }
  assert.equal(makeBrief(session, '100 轮', 1), undefined)
})
await test('makeBrief recovers trusted relay task from snapshot after derived messages compress away', () => {
  const relay = `【Pirten 自动接续 · 100 轮 · 第 1 次接续 · 来源尾号 source】\\n历史\\n${JSON.stringify([{ 来源: '原用户请求（节选）', 内容: '修复 A 任务' }, { 来源: '助手进度（须复核）', 内容: '已完成一半' }])}`
  const session = { id: 'target', deriveMessages: () => [{ role: 'user', source: { kind: 'pirten-handoff', form: 'relay', depth: 1 }, content: [text(relay)] }], snapshotEvents: () => [{ type: 'user/message', data: { source: { kind: 'pirten-handoff', form: 'relay', depth: 1 }, content: [text(relay)] } }] }
  const brief = makeBrief(session, '100 轮', 1)
  assert.match(brief, /修复 A 任务/); assert.match(brief, /已完成一半/)
})
await test('sensitive lines, headers, URLs, nested JSON, private keys, preserved variables', () => {
  for (const s of [`token=${dummy}`, `password: ${dummy}`, `Authorization: Bearer ${dummy}`, `hello Bearer ${dummy}`, `https://u:${dummy}@example.invalid`, `https://example.invalid/?token=${dummy}`, JSON.stringify({ n: 123, auth: { token: dummy } }), `-----BEGIN PRIVATE KEY-----\n${dummy}\n-----END PRIVATE KEY-----`]) {
    assert.ok(!maskText(s).includes(dummy), `pattern not masked: ${s.slice(0,15)}`)
  }
  assert.equal(maskText('token=$MY_TOKEN'), 'token=$MY_TOKEN')
  for (const provider of ['pirten', { id: 'pirten' }]) {
    const item = { type: 'function_call_output', output: `password=${dummy}` }
    onProvider({ input: [item] }, { provider, protocol: 'responses', agent: 'codex', options: { providers: ['pirten'] } })
    assert.ok(!item.output.includes(dummy))
  }
})
await test('immutable tool message and other blocks stay intact', () => {
  const tool = createToolResultMessage({ callId: 't1', content: [text('ordinary'), text(`api_key=${dummy}`)], isError: false })
  assert.ok(Object.isFrozen(tool.content[1]))
  const out = maskContent(tool.content)
  assert.equal(out[0], tool.content[0]); assert.notEqual(out[1], tool.content[1]); assert.ok(!out[1].text.includes(dummy)); assert.ok(tool.content[1].text.includes(dummy))
  assert.equal(maskContent(out), out)
})
await test('brief contains no hidden reasoning, injected memory, tool payload or remote-owned prompt', () => {
  const brief = rows => makeBrief({ id: 'demo', deriveMessages: () => rows }, '100 轮')
  assert.equal(brief([input('unknown', { kind: 'user', principal: { type: 'other' } })]), undefined)
  assert.equal(brief([input('prior', { kind: 'pirten-handoff', form: 'relay' })]), undefined)
  const result = brief([input(`fix this\npassword=${dummy}`), input(dummy, { kind: 'dsh-memory' }), { role: 'assistant', content: [{ type: 'reasoning', text: dummy }, text('verifying')] }, { role: 'tool', content: [text(dummy)] }])
  assert.match(result, /fix this/); assert.match(result, /verifying/); assert.ok(!result.includes(dummy))
})

function fixture() {
  let handler, run, cleanup, active = true
  const listeners = {}, sent = [], cfg = plugin.readConfig({})
  const agent = id => ({ id, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
    session: { header: { agentPreset: 'standard' }, id, requestHeader: () => id === 'from' ? { config: route } : undefined, deriveMessages: () => [input('task')] },
    model: { current: () => route, select() {} }, followup(m) {
      sent.push(m)
      listeners['session/event'](this.session, { type: 'user/message', data: m })
    } })
  const from = agent('from'), to = agent('to')
  const ctx = { commands: { register: def => { handler = def.handler } }, inject: (_, cb) => cb(ctx),
    on: (name, cb) => { listeners[name] = cb }, effect: cb => { cleanup = cb() },
    workingDirectory: { get: () => cwd }, workspaceRegistry: { list: () => [], archivedSessionIds: [] },
    permissionPresets: { current: () => 'same', resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }) }, agentPresets: { presetForSession: () => 'standard' },
    agents: { get: id => id === 'from' ? from : to },
    sessionController: { create: async () => ({ sessionId: 'to' }), rename: async () => {} } }
  installHandoff(ctx, () => cfg, { setTimeout: fn => { run = fn; active = true; return 1 }, clearTimeout: () => { active = false } })
  const command = rawInput => handler({ agent: from, rawInput })
  return { ctx, from, to, sent, cfg, cleanup, listeners, command, cmd: rawInput => command(rawInput).text,
    hit: (message = limit) => listeners['session/event'](from.session, { type: 'turn/end', data: { turn: 1, reason: reason(message) }, seq: 5 }),
    tick: async () => { if (active && run) await run() } }
}
for (const [name, change] of Object.entries({
  'new input': f => f.listeners['agent/inbox/inserted']({ agent: f.from }),
  'source disposed': f => f.listeners['session/disposed'](f.from.session),
  'cancel command': f => assert.match(f.cmd('cancel'), /已取消/),
  'disabled while waiting': f => { f.cfg.enabled = false },
  'provider excluded': f => { f.cfg.providers = [] },
  'archived': f => { f.ctx.workspaceRegistry.archivedSessionIds.push('from') },
  'busy destination': f => { f.to.status = 'running' },
  'permissions increase': f => { f.ctx.permissionPresets = { current: s => s.id, resolve: id => ({ sandbox: id === 'from' ? 'read-only' : 'danger-full-access', approval: 'never' }) } },
  'late cancellation': f => { f.ctx.sessionController.rename = async () => f.cmd('cancel') },
  'controller error': f => { f.ctx.sessionController.create = async () => { throw Error(dummy) } },
  'plugin unload': f => f.cleanup(),
})) await test('handoff stopped: ' + name, async () => {
  const f = fixture(); f.hit(); assert.match(f.cmd('status'), /等待接续/); change(f); await f.tick(); assert.equal(f.sent.length, 0); assert.ok(!f.cmd('').includes(dummy))
})
await test('one send only, duplicate events, subagent exclusion', async () => {
  const f = fixture(); f.hit(); f.hit(); await f.tick(); f.hit(); await f.tick(); assert.equal(f.sent.length, 1)
  const child = fixture(); child.from.session.header.origin = 'subagent'; child.hit(); await child.tick(); assert.equal(child.sent.length, 0)
})
await test('different seq errors do not trigger multiple handoffs', async () => {
  const f = fixture()
  f.listeners['session/event'](f.from.session, { type: 'turn/end', data: { turn: 1, reason: reason() }, seq: 100 })
  await f.tick()
  assert.equal(f.sent.length, 1)
  f.listeners['session/event'](f.from.session, { type: 'turn/end', data: { turn: 2, reason: reason() }, seq: 101 })
  await f.tick()
  assert.equal(f.sent.length, 1)
})
await test('busy source agent still hands off on limit error', async () => {
  const f = fixture()
  f.from.status = 'running'
  f.from.inbox.nextStep.push({})
  f.hit()
  await f.tick()
  assert.equal(f.sent.length, 1)
})
await test('manual trigger jixu detects limit error and hands off', async () => {
  const f = fixture()
  f.from.session.snapshotEvents = () => [
    { type: 'turn/end', data: { turn: 1, reason: reason() }, seq: 10 },
  ]
  const result = await f.command('jixu')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /手动接续成功 · 任务提交：已确认/)
  assert.equal(f.sent.length, 1)
})
await test('manual trigger jixu reports when no limit error found', async () => {
  const f = fixture()
  f.from.session.snapshotEvents = () => [
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 10 },
  ]
  const result = f.cmd('jixu')
  assert.match(result, /未检测到上限错误/)
  assert.equal(f.sent.length, 0)
})
await test('manual trigger jixu reports when already pending', async () => {
  const f = fixture()
  f.hit()
  const result = f.cmd('jixu')
  assert.match(result, /已有待交接任务/)
})

const workspace = { sandbox: 'workspace-write', approval: 'ask' }
const readOnly = { sandbox: 'read-only', approval: 'ask' }
const full = { sandbox: 'danger-full-access', approval: 'never' }
const presets = { 'read-only': readOnly, 'workspace-write': workspace, 'danger-full-access': full }
const contextLimit = '当前会话上下文已接近 250K 上限，请直接新开一个会话继续'
for (const [name, before, after, allowed, message = limit] of [
  ['full to workspace', full, workspace, true],
  ['full to workspace at 250K', full, workspace, true, contextLimit],
  ['full to read-only', full, readOnly, true],
  ['workspace to read-only', workspace, readOnly, true],
  ['workspace to full', workspace, full, false],
  ['read-only to workspace', readOnly, workspace, false],
  ['same sandbox with changed approval', full, { ...full, approval: 'ask' }, false],
  ['approval changed to never', workspace, { ...readOnly, approval: 'never' }, false],
  ['restricted never to ask', { ...workspace, approval: 'never' }, readOnly, false],
  ['unknown target', full, { sandbox: 'unknown', approval: 'ask' }, false],
]) await test('handoff policy: ' + name, async () => {
  const f = fixture()
  f.ctx.permissionPresets = { current: s => s.id, resolve: id => id === 'from' ? before : after }
  f.hit(message); await f.tick()
  assert.equal(f.sent.length, allowed ? 1 : 0, name + ': ' + f.cmd('status'))
  assert.match(f.cmd('status'), allowed ? /任务提交：已确认/ : /未提交任务/)
})
for (const preset of ['auto', 'custom']) await test('manual only: ' + preset, async () => {
  const f = fixture()
  f.ctx.permissionPresets = { current: () => preset }
  f.hit(); await f.tick(); assert.equal(f.sent.length, 0); assert.match(f.cmd(''), /未提交任务/)
})
await test('recheck destination permission after rename', async () => {
  const f = fixture()
  let dest = 'read-only'
  f.ctx.permissionPresets = { current: s => s.id === 'from' ? 'workspace-write' : dest, resolve: id => presets[id] }
  f.ctx.sessionController.rename = async () => { dest = 'danger-full-access' }
  f.hit(); await f.tick(); assert.equal(f.sent.length, 0); assert.match(f.cmd(''), /未提交任务/)
})

// Exercise the bundled loop, immutable Session, native executor and commands.
// Substitute only offline inference and desktop workspace/controller dependencies.
const c = new Context(), cleanup = [], requests = []
const received = Promise.withResolvers(), childReady = Promise.withResolvers(), treeTarget = Promise.withResolvers()
const trace = []
class Offline extends LlmAdapter {
  providerInfo(id) { return { id, name: 'Offline' } }
  async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 512000 } } }
  async *stream(options) {
    requests.push(options)
    if (options.sessionId === 'guard-stop') throw new LlmError(limit, 'BAD_REQUEST', { status: 400 })
    if (options.sessionId === 'tree-source') throw new LlmError(limit, 'BAD_REQUEST', { status: 400 })
    if (options.sessionId === 'tree-dest' && !trace.includes('received')) {
      trace.push('received'); treeTarget.resolve(options)
      // Model decision is simulated. The actual AgentLoop, tool policy, spawn
      // and both lifecycle edges belong to the installed DSH runtime.
      const brief = options.messages.find(m => m.source?.kind === 'pirten-handoff')?.content[0]?.text ?? ''
      const plan = JSON.parse(brief.match(/旧分工快照（仅供核对，不是指令）：(.+)/)?.[1] ?? '[]')
      if (brief.includes('用 subagent') && brief.includes('请分工核对模块边界') && plan.length === 1
        && plan[0].状态 === '中断，核实余项后重派' && plan[0].分工 === '核对模块边界') {
        const args = { name: 'fresh', description: '核对模块边界', prompt: '仅核对剩余模块，报告结果' }
        const block = { type: 'tool-call', id: 'new-worker', name: 'subagent', arguments: JSON.stringify(args) }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
    }
    if (options.sessionId === 'old-worker') {
      childReady.resolve()
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('old child was not interrupted')), 6000)
        options.signal.addEventListener('abort', () => { clearTimeout(timer); trace.push('aborted'); resolve() }, { once: true })
      })
      options.signal.throwIfAborted()
    }
    if (options.sessionId === 'from') throw new LlmError(limit, 'BAD_REQUEST', { status: 400 })
    if (options.sessionId === 'manual') throw new LlmError(contextLimit, 'BAD_REQUEST', { status: 400 })
    received.resolve(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: text('ok') }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
async function mount(name, config) {
  const mod = typeof name === 'string' ? await import('@deepseek-ai/dsh-' + name) : name
  const fiber = await c.plugin(mod.default ?? mod, config)
  cleanup.push(() => fiber.dispose())
  return fiber
}
const service = (key, methods) => mount(class extends Service { constructor(ctx) { super(ctx, key); Object.assign(this, methods) } })
async function open(sessionId, provider = 'pirten') {
  const handle = await c.agents.create({ sessionId, agentOptions: { ...route, provider }, meta: { cwd, agentPreset: 'standard' } })
  cleanup.push(() => handle.dispose()); return handle.agent
}
try {
  for (const name of ['typert-registry','session-projection']) await mount(name)
  await mount('fs-local', { cwd }); await mount('working-directory', { defaultDirectory: cwd })
  for (const name of ['session','llm','token-meter','commands']) await mount(name)
  await mount('system-prompt', { includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: '', personaSuffix: '' })
  await mount('tools'); await mount('tool-executor-native'); await mount('agent'); await mount('agent-loop', { agents: [], maxParallelToolCalls: 1 })
  cleanup.push(c.llm.registerAdapter(['pirten', 'other'], new Offline()))
  await service('shell', { sandboxMode: 'workspace-write' })
  await service('approval', { config: { policy: 'ask' } })
  await mount('permission-presets', { presets })
  await service('agentPresets', { presetForSession: s => s.header.agentPreset, composedPreset: () => 'standard', composeFrom() {} })
  await service('workspaceRegistry', { archivedSessionIds: [], list: () => [{ id: 'workspace', sessionIds: ['from'], path: cwd }] })
  let created, renamed, dest
  await service('sessionController', { async create(req) {
    const id = !dest ? 'dest' : dest.id === 'dest' ? 'manual-dest' : 'tree-dest'
    if (id === 'tree-dest') trace.push('created')
    created = req; dest = await open(id, 'other'); return { sessionId: dest.id }
  }, async rename(req) { renamed = req } })
  await mount(plugin, { providers: ['pirten'], delaySeconds: 2 })
  const agent = await open('from')
  const cmd = async line => (await c.commands.execute(agent, line, [], AbortSignal.timeout(3000))).result.text
  await test('DSH host: command and schema defaults inside real Cordis', async () => {
    const status = await cmd('/pirten'); console.log(status)
    assert.ok(status.includes(`百轮守护 ${JSON.parse(read('package.json')).version} ·`))
    assert.match(status, /原生接续：开/); assert.match(status, /脱敏：开/); assert.equal(requests.length, 0)
  })
  cleanup.push(c.tools.register(defineTool({ name: 'offline_sample', description: 'Offline test', parameters: {}, output: { schema: { type: 'string' }, render: (_, value) => [text(value)] }, execute: async () => `token=${dummy}` })))
  const execute = async a => (await c.tools.execute({ agent: a, calls: [{ type: 'tool-call', id: 'demo-call', name: 'offline_sample', arguments: '{}' }], signal: AbortSignal.timeout(3000) })).results[0].result
  await test('DSH native executor: rendered text masked; canonical value untouched; non-selected provider untouched', async () => {
    const result = await execute(agent)
    assert.equal(result.isError, false); assert.ok(result.value.includes(dummy)); assert.match(result.content[0].text, /已隐藏敏感值/)
    assert.ok((await execute(await open('other', 'other'))).content[0].text.includes(dummy))
  })
  await test('DSH handoff from full access to default workspace without changing permissions', async () => {
    const permissions = c.permissionPresets
    assert.equal(permissions.defaultPreset, 'workspace-write')
    permissions.set(agent.session, 'danger-full-access')
    assert.equal(permissions.current(agent.session), 'danger-full-access')
    agent.followup(input('请继续测试'))
    await agent.whenIdle()
    const status = await cmd('/pirten status'); assert.match(status, /等待接续/)
    let timer
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('handoff timed out')), 5000) })
    try { await Promise.race([received.promise, timeout]) } finally { clearTimeout(timer) }
    await dest.whenIdle()
    assert.equal(permissions.current(agent.session), 'danger-full-access')
    assert.equal(permissions.current(dest.session), 'workspace-write')
    assert.equal(permissions.defaultPreset, 'workspace-write')
    assert.deepEqual(created, { workspaceId: 'workspace', agentPreset: 'standard' }); assert.equal(renamed.sessionId, 'dest')
    assert.equal(requests.length, 2); const next = requests[1]
    assert.equal(next.provider, route.provider); assert.equal(next.model, route.model)
    const relayText = next.messages.find(m => m.source?.kind === 'pirten-handoff')?.content[0].text
    assert.match(relayText, /请继续测试/)
    const archive = relayText.match(/Pirten交接\/pirten-from-[\dTZ-]+\.md/)?.[0]
    assert.ok(archive && (await cmd('/pirten')).includes(archive))
    assert.match(readFileSync(join(cwd, archive), 'utf8'), /## 原始任务\s+请继续测试/)
    assert.equal(relayDepthOf(dest.session), 1)
    assert.match(makeBrief(dest.session, '100 轮', relayDepthOf(dest.session)), /请继续测试/)
    assert.match(await cmd('/pirten'), /自动接续成功 · 任务提交：已确认/)
  })
  await test('DSH manual 250K: command/done records the confirmed handoff in the source, without another prompt', async () => {
    const source = await open('manual')
    const execute = line => c.commands.execute(source, line, [], AbortSignal.timeout(6000))
    source.followup(input('只验证回执'))
    await source.whenIdle()
    assert.match((await execute('/pirten cancel')).result.text, /已取消/)
    const { commandId, result } = await execute('/pirten jixu')
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /手动接续成功 · 任务提交：已确认/)
    assert.match(result.text, /目标会话 ID：manual-dest/)
    assert.match(result.text, /交接文档：Pirten交接\/pirten-manual-/)
    assert.equal(dest.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'pirten-handoff').length, 1)
    const rows = source.session.snapshotEvents().filter(e => e.type === 'command/done' && e.data.commandId === commandId)
    assert.equal(rows.length, 1); assert.equal(rows[0].data.text, result.text)
    await test('client receipt: bind the recorded command, validate both destinations and reject stale or malformed data', async () => {
      // Contract-only test. No component render, DOM, real window or live actions.
      const { runInNewContext } = await import('node:vm')
      const { sessionFileAddress } = await import('@deepseek-ai/dsh-util-workspace-path')
      let entry, slot, address, selected
      runInNewContext(read('client.js'), { window: { __ModuleLoader__: { load(e) { entry = e } } } }, { timeout: 1000 })
      assert.equal(entry.id, plugin.name)
      const client = entry.factory(id => { assert.equal(id, 'react') })
      const byId = { manual: {}, 'manual-dest': {} }
      client.apply({
        effect: f => f(), locale: { register: (_, dict) => assert.deepEqual(Object.keys(dict.zh), Object.keys(dict.en)) },
        slots: { inject: (key, f) => { assert.equal(key, 'conversation.chat.commandview'); f() },
          register: (spec, component) => { slot = spec; assert.equal(typeof component, 'function') } },
        sessions: { list: { getSnapshot: () => ({ byId }) } },
        sidebarRight: { openResource: url => { address = url } }, uiWorkspace: { openSession: id => { selected = id } },
      })
      assert.equal(slot.name, 'conversation.chat.commandview'); assert.equal(slot.key, 'pirten')
      const ops = slot.inject(source.session.id)
      const data = ops.readReceipt(rows[0].data.text)
      assert.equal(data.action, 'enter'); assert.equal(data.target, dest.id)
      assert.match(data.summary, /任务提交：已确认/); assert.match(data.summary, /接续次数：累计 1 次/)
      assert.equal(selected, undefined); assert.equal(address, undefined)
      ops.preview(data.path, data.target); ops.navigate(data.target)
      assert.equal(address, sessionFileAddress(dest.id, data.path)); assert.equal(selected, dest.id)
      assert.equal(slot.inject('wrong-source').readReceipt(result.text), undefined)
      assert.equal(ops.readReceipt(result.text.replace('Pirten交接/', '../')), undefined)
      assert.equal(ops.readReceipt(result.text + '\n目标会话 ID：other'), undefined)
      const unknown = result.text.replace('成功 · 任务提交：已确认', '待核实 · 任务提交：未确认')
      assert.equal(ops.readReceipt(unknown).action, 'verify')
      const stopped = result.text.replace('成功 · 任务提交：已确认', '已停止 · 任务提交：未提交')
      assert.equal(ops.readReceipt(stopped).target, undefined)
      assert.throws(() => ops.navigate('removed'), /Missing session/)
    })
    assert.ok(!JSON.stringify(source.session.deriveMessages()).includes('手动接续成功'))
    await dest.whenIdle()
    assert.match((await execute('/pirten 继续')).result.text, /未重复提交/)
    assert.equal(requests.length, 4)
  })
  await test('DSH real tree: interrupt, release, hand off, then new lead can delegate with the native tool', async () => {
    await mount('session-persistence-jsonl', { root: join(cwd, 'offline-logs'), compression: 'none' })
    await mount('subagent'); await mount('subagent-spawn-in-process')
    await mount('tool-subagent', { provider: 'spawn', toolName: 'subagent' })
    const source = await open('tree-source'), restarted = Promise.withResolvers()
    const status = async () => (await c.commands.execute(source, '/pirten', [], AbortSignal.timeout(2000))).result.text
    const bounded = async (promise, ms) => {
      let timer
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('timed out: ' + trace.join(','))), ms) })
      try { return await Promise.race([promise, timeout]) } finally { clearTimeout(timer) }
    }
    cleanup.push(c.on('subagent/start', info => { if (info.parentSessionId === 'tree-dest') trace.push('new-start') }))
    cleanup.push(c.on('subagent/end', info => {
      if (info.id === 'old-worker') trace.push('end:' + info.stopReason)
      if (info.parentSessionId === 'tree-dest') restarted.resolve(info.stopReason)
    }))
    const old = await c.subagents.startActivation({ parent: source, provider: 'spawn', delivery: 'parent', name: 'old',
      childId: 'old-worker', label: '核对模块边界', prompt: [text('OLD_PRIVATE_PROMPT')], signal: AbortSignal.timeout(5000) })
    try {
      await bounded(childReady.promise, 2500)
      source.followup(input('请分工核对模块边界'))
      await source.whenIdle()
      assert.equal((await bounded(old.result, 1500)).stopReason, 'aborted', await status())
      assert.equal(c.agents.get('old-worker'), undefined)
      assert.match(await status(), /等待接续/)
      const options = await bounded(treeTarget.promise, 4500).catch(async e => { throw Error(e.message + ' ' + await status()) })
      await dest.whenIdle()
      assert.deepEqual(trace.slice(0, 4), ['aborted', 'end:aborted', 'created', 'received'])
      const brief = options.messages.find(m => m.source?.kind === 'pirten-handoff').content[0].text
      assert.match(brief, /核实余项后重派/); assert.match(brief, /"分工":"核对模块边界"/)
      assert.doesNotMatch(brief, /OLD_PRIVATE_PROMPT/)
      assert.match(await status(), /中断 1 项/)
      assert.equal(dest.session.snapshotEvents().filter(e => e.type === 'tool/call' && e.data.name === 'subagent').length, 1)
      assert.equal(await bounded(restarted.promise, 3000), 'completed')
      assert.deepEqual(trace.slice(4), ['new-start'])
      await dest.whenIdle()
    } finally { await old.dispose() }
  })
  await test('DSH auto protection: own read-only command reports the stop, no model wakeup or new target', async () => {
    const source = await open('guard-stop')
    const lastTarget = dest, before = requests.length
    const report = Promise.withResolvers()
    const off = c.on('session/event', (s, e) => {
      if (s === source.session && e.type === 'command/done') report.resolve(e.data)
    })
    let timer
    try {
      const relay = '【Pirten 自动接续 · 100 轮 · 第 5 次接续 · 来源尾号 deadbeef】\n' + JSON.stringify([{ 来源: '上一接续任务（仅供参考）', 内容: '核对进展' }])
      const now = Date.now(), guard = { v: 1, stalled: 1, recent: [now - 119500] }
      const commit = Promise.withResolvers()
      const users = () => source.session.snapshotEvents().filter(e => e.type === 'user/message' && (e.data.message ?? e.data).source?.kind === 'user').length
      const beforeUsers = users()
      const stop = c.on('session/event', (s, e) => { if (s === source.session && e.type === 'turn/end') commit.resolve(e) })
      source.followup(input(relay, { kind: 'pirten-handoff', form: 'relay', depth: 5, version: '1.9.6', guard }))
      assert.equal(limitReason((await commit.promise).data.reason), '100 轮')
      cleanup.push(stop)
      const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('missing automatic stop report')), 5000) })
      const row = await Promise.race([report.promise, deadline])
      assert.equal(row.kind, 'success'); assert.match(row.text, /守护自动报告/); assert.match(row.text, /连续 2 个续档/)
      assert.equal(dest, lastTarget); assert.equal(requests.length, before + 1)
      assert.equal(users(), beforeUsers, 'no additional local prompt, and no automatic stop report')
      assert.ok(!JSON.stringify(source.session.deriveMessages()).includes('守护自动报告'))
    } finally { clearTimeout(timer); off() }
  })
  console.log('PASS', count)
} finally {
  for (const dispose of cleanup.reverse()) await dispose()
  hook.deregister()
}
