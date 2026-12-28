import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const temp = mkdtempSync(join(tmpdir(), 'pirten-chain-'))
process.once('exit', () => rmSync(temp, { recursive: true, force: true }))
const { installHandoff } = await import('./native-handoff.mjs')

const limit = '当前会话已达 100 轮上限，请新开会话继续'
const route = { provider: 'pirten', model: 'demo', reasoningEffort: undefined }
const reason = () => ({ kind: 'error', error: { status: 400, message: limit, code: 'BAD_REQUEST' } })
const text = value => ({ type: 'text', text: value })
const user = (value, source = { kind: 'user' }) => ({ role: 'user', content: [text(value)], source })
const assistant = value => ({ role: 'assistant', content: [text(value)] })

function fixture(subagents) {
  const listeners = {}, timers = new Set(), sent = [], sessions = new Map()
  let nextId = 0, handler
  const cfg = { enabled: true, providers: ['pirten'], delaySeconds: 0 }
  const makeAgent = (id, messages = []) => {
    const session = {
      id, header: { agentPreset: 'standard' }, messages, active: id === 'A',
      snapshotEvents: () => session.messages.map((m, i) => ({ type: m.role === 'user' ? 'user/message' : 'message', seq: i + 1, time: (clock.now?.() ?? Date.now()) + i, data: m })),
      deriveMessages: () => session.messages,
      requestHeader: () => session.active ? { config: route } : undefined,
    }
    const agent = { id, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session,
      model: { current: () => route, select() {} },
      followup(message) {
        sent.push({ id, message }); session.messages.push(message); session.active = true
        listeners['session/event'](session, { type: 'user/message', data: message })
      },
    }
    sessions.set(id, agent); return agent
  }
  makeAgent('A', [user('原始任务：修复交接'), assistant('助手已完成阶段 A')])
  const cwd = mkdtempSync(join(temp, 'case-'))
  const documents = () => join(cwd, 'Pirten交接')
  const ctx = {
    subagents,
    commands: { register: def => { handler = def.handler } },
    inject: (_, cb) => cb(ctx), effect: cb => cb(),
    on: (name, cb) => { listeners[name] = cb },
    workingDirectory: { get: () => cwd },
    workspaceRegistry: { list: () => [], archivedSessionIds: [] },
    permissionPresets: { current: () => 'workspace-write', resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }) },
    agentPresets: { presetForSession: () => 'standard' },
    agents: { get: id => sessions.get(id) },
    sessionController: {
      create: async () => { const id = String.fromCharCode(66 + nextId++); makeAgent(id, []); return { sessionId: id } },
      rename: async () => {},
    },
    logger: { warn() {} },
  }
  let now = 1800000000000
  const clock = {
    now: () => now,
    advance: ms => { now += ms },
    setTimeout(fn) { const timer = { fn, cancelled: false }; timers.add(timer); return timer },
    clearTimeout(timer) { if (timer) timer.cancelled = true },
  }
  installHandoff(ctx, () => cfg, clock)
  const emit = (id, seq) => listeners['session/event'](sessions.get(id).session, { type: 'turn/end', seq, data: { reason: reason() } })
  const tick = async () => { const work = [...timers]; timers.clear(); for (const t of work) if (!t.cancelled) await t.fn() }
  const command = (rawInput, signal) => handler({ agent: sessions.get('A'), rawInput, signal })
  const notify = (id, message) => listeners['session/event'](sessions.get(id).session, { type: 'user/message', data: message })
  const dispose = id => listeners['session/disposed'](sessions.get(id).session)
  return { ctx, clock, listeners, cfg, cwd, documents, sessions, sent, emit, tick, command, notify, dispose, cancel: () => command('cancel').text, count: () => sessions.size, cmd: (raw, id = 'A') => handler({ agent: sessions.get(id), rawInput: raw }).text }
}

// A long task keeps working beyond the former two-handoff ceiling.
{
  const f = fixture()
  f.emit('A', 1); f.emit('A', 1); await f.tick()
  assert.equal(f.sent.length, 1, 'duplicate notification for one failure event')
  const b = f.sessions.get('B'); b.session.messages.push(assistant('B 新进度：继续处理'))
  f.emit('B', 2); await f.tick()
  assert.equal(f.sent.length, 2, 'B should relay actual work')
  assert.match(f.cmd('status', 'B'), /接续次数：累计 2 次/)
  const c = f.sessions.get('C')
  const latest = f.sent[1].message.content[0].text
  assert.match(latest, /B 新进度/, 'C should receive the newest B progress')
  const progress = [
    { type: 'tool/call', seq: 4, data: { name: 'pwsh', callId: 'c1', arguments: JSON.stringify({ command: '离线测试' }) } },
    { type: 'tool/result', seq: 5, data: { message: { isError: false, toolCallId: 'c1', content: [text('DO_NOT_COPY')] }, error: null } },
    { type: 'turn/end', seq: 6, data: { reason: reason() } },
  ]
  const snapshot = c.session.snapshotEvents
  c.session.snapshotEvents = () => [...snapshot(), ...progress]
  f.emit('C', 6); await f.tick()
  assert.equal(f.sent.length, 3, 'a productive handoff can continue automatically after the old ceiling')
  assert.ok(f.sessions.get('D').session.deriveMessages().some(m => m.source?.kind === 'pirten-handoff'))
  assert.equal(f.sent[2].message.source.depth, 3)
  assert.match(f.cmd('status', 'C'), /接续次数：累计 3 次/)
  assert.doesNotMatch(f.sent[2].message.content[0].text, /DO_NOT_COPY/)
}

// Cancellation suppresses the original event, but a fresh sequence may continue.
{
  const f = fixture()
  f.emit('A', 10)
  assert.match(f.cancel(), /已取消/)
  await f.tick(); assert.equal(f.sent.length, 0, 'cancelled event retried')
  f.emit('A', 10); await f.tick(); assert.equal(f.sent.length, 0, 'same cancelled sequence retried')
  f.emit('A', 11); await f.tick(); assert.equal(f.sent.length, 1, 'new sequence should be eligible')
}

// Old-version regression: cancellation also suppresses a later event with the same seq.
{
  const f = fixture()
  f.emit('A', 20); assert.match(f.cancel(), /已取消/)
  f.emit('A', 20); await f.tick()
  assert.equal(f.sent.length, 0, 'old version retries the cancelled original event')
}

const { saveDocument } = await import('./handoff-document.mjs')
const load = (f, name) => readFileSync(join(f.documents(), name), 'utf8')
function sourceWithError(f, extra = []) {
  const s = f.sessions.get('A').session
  const snapshot = s.snapshotEvents
  s.snapshotEvents = () => [...snapshot(), ...extra, { type: 'turn/end', seq: 99, data: { reason: reason() } }]
  return s
}
async function runTrigger(f, manual) {
  if (!manual) { f.emit('A', 99); await f.tick(); return f.cmd('status') }
  return (await f.command('jixu')).text
}
{
  const f = fixture(); sourceWithError(f)
  const result = await f.command('继续')
  assert.match(result.text, /手动接续成功/)
  assert.equal(result.kind, 'success')
  assert.match(result.text, /任务提交：已确认/)
  assert.match(result.text, /接续次数：累计 1 次/)
  assert.match(result.text, /目标会话：Pirten 接续 · A/)
  assert.match(result.text, /目标会话 ID：B/)
  assert.ok(result.text.includes('Pirten交接/' + readdirSync(f.documents())[0]))
  assert.ok(f.cmd('status').includes(result.text))
  assert.match((await f.command('jixu')).text, /未重复提交/)
  assert.equal(f.sent.length, 1)
}
// No promise from followup: only an exact commit in the intended session counts.
for (const mode of ['received', 'timeout', 'throw']) {
  const f = fixture(); sourceWithError(f)
  const called = Promise.withResolvers()
  f.ctx.sessionController.rename = async () => {
    f.sessions.get('B').followup = message => {
      f.sent.push({ message }); called.resolve(message)
      if (mode === 'throw') throw Error('DO_NOT_COPY')
    }
  }
  const command = f.command('jixu')
  const message = await called.promise
  f.notify('A', message)
  f.notify('B', { ...message, id: 'other' })
  f.notify('B', { ...message, source: { kind: 'user' } })
  assert.match(f.cmd('status'), /任务提交：未确认/)
  assert.match(f.cancel(), /没有待交接/)
  assert.match((await f.command('jixu')).text, /未重复提交/)
  if (mode === 'received') f.notify('B', message)
  if (mode === 'timeout') await f.tick()
  const result = await command
  assert.match(result.text, /目标会话 ID：B/)
  assert.doesNotMatch(result.text, /DO_NOT_COPY/)
  if (mode !== 'received') {
    assert.equal(result.kind, 'error')
    assert.match(result.text, /任务提交：未确认/)
    assert.doesNotMatch(result.text, /接续成功/)
    f.emit('A', 101); await f.tick()
    f.notify('B', message)
  } else assert.match(result.text, /任务提交：已确认/)
  assert.match(f.cmd('status'), /任务提交：已确认/)
  assert.equal(f.sent.length, 1); assert.equal(f.count(), 2)
}
{
  const f = fixture(); sourceWithError(f)
  const sent = Promise.withResolvers()
  f.ctx.sessionController.rename = async () => { f.sessions.get('B').followup = sent.resolve }
  const pending = f.command('jixu')
  const message = await sent.promise
  f.dispose('B')
  assert.match((await pending).text, /任务提交：未确认/)
  f.notify('B', message); await f.tick()
  assert.match(f.cmd('status'), /任务提交：未确认/)
}
{
  const f = fixture(); sourceWithError(f)
  const stop = new AbortController()
  f.ctx.sessionController.rename = async () => stop.abort()
  const result = await f.command('继续', stop.signal)
  assert.equal(result.kind, 'error'); assert.match(result.text, /命令已取消，未提交任务/)
  assert.match(result.text, /目标会话 ID：B/); assert.match(result.text, /交接文档：Pirten交接\//)
  assert.equal(f.sent.length, 0)
}
for (const manual of [false, true]) {
  const f = fixture()
  const s = sourceWithError(f, [
    { type: 'todo/write', data: { todos: [{ status: 'pending', content: '过期快照' }] } },
    { type: 'todo/write', data: { todos: [{ status: 'completed', content: '整理输入' }, { status: 'in_progress', content: '等待回执' }, { status: 'pending', content: '检查回滚' }] } },
    { type: 'tool/call', data: { name: 'edit', callId: 'ok', arguments: JSON.stringify({ file_path: join(f.cwd, 'src', 'good.js'), new_string: 'DO_NOT_COPY' }) } },
    { type: 'tool/result', data: { message: { toolCallId: 'ok', isError: false, content: [text('DO_NOT_COPY')] } } },
    { type: 'tool/call', data: { name: 'write', callId: 'fail', arguments: JSON.stringify({ file_path: 'bad.js' }) } },
    { type: 'tool/result', data: { message: { toolCallId: 'fail', isError: true } } },
  ])
  s.messages.push(user('中间步骤：不得启动生产环境'), user('最新要求：只改文档 [a]'), user('DO_NOT_COPY', { kind: 'dsh-memory' }),
    assistant('已完成资料核对。测试通过 12 项。下一步验证写入。\ntoken=DO_NOT_COPY'))
  const create = f.ctx.sessionController.create
  let atCreation
  f.ctx.sessionController.create = async (...args) => {
    const files = readdirSync(f.documents())
    assert.equal(files.length, 1)
    atCreation = load(f, files[0])
    return create(...args)
  }
  await runTrigger(f, manual)
  assert.equal(f.sent.length, 1, f.cmd('status'))
  const [name] = readdirSync(f.documents())
  assert.match(name, /^pirten-A-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.md$/)
  assert.equal(atCreation, load(f, name))
  assert.match(atCreation, manual ? /手动接续/ : /自动接续/)
  assert.deepEqual([...atCreation.matchAll(/^## (.+)$/gm)].map(m => m[1]), ['原始任务', '最新要求', '施工范围', '已完成事项', '修改文件', '验证结果', '未完成事项'])
  for (const value of ['原始任务：修复交接', '最新要求：只改文档', '用户约束：', '整理输入', 'src/good.js', '测试通过 12 项', '等待回执', '检查回滚']) assert.ok(atCreation.includes(value), value)
  assert.match(atCreation, /不得启动生产环境/)
  assert.doesNotMatch(atCreation, /DO_NOT_COPY|bad\.js|过期快照/)
  assert.ok(f.sent[0].message.content[0].text.includes('Pirten交接/' + name))
  f.emit('B', 100); await f.tick()
  const second = load(f, readdirSync(f.documents()).find(file => file.startsWith('pirten-B-')))
  assert.match(second, /原始任务：修复交接/); assert.match(second, /最新要求：只改文档 \[a\]/)

  const invalid = fixture(); sourceWithError(invalid)
  writeFileSync(invalid.documents(), 'sentinel', { flag: 'wx' })
  const failure = await runTrigger(invalid, manual)
  assert.match(failure, /写入或校验失败/); assert.doesNotMatch(failure, /接续成功|已确认/)
  assert.equal(invalid.count(), 1); assert.equal(invalid.sent.length, 0)
  assert.match(invalid.cmd('status'), /写入或校验失败/)
  assert.equal(readFileSync(invalid.documents(), 'utf8'), 'sentinel')

  // Isolated Node process: corrupt only this test archive's read-back, not the write.
  const damaged = fixture(); sourceWithError(damaged)
  const { default: fs } = await import('node:fs/promises')
  const { syncBuiltinESMExports } = await import('node:module')
  const readBack = fs.readFile
  let corrupted = 0
  try {
    fs.readFile = async (path, ...args) => {
      const bytes = await readBack(path, ...args)
      if (typeof path === 'string' && path.startsWith(damaged.documents())) {
        bytes[0] ^= 1
        corrupted++
      }
      return bytes
    }
    syncBuiltinESMExports()
    await runTrigger(damaged, manual)
  } finally { fs.readFile = readBack; syncBuiltinESMExports() }
  assert.equal(corrupted, 1)
  assert.equal(damaged.count(), 1); assert.equal(damaged.sent.length, 0)
  assert.match(damaged.cmd('status'), /校验失败/)
  assert.deepEqual(readdirSync(damaged.documents()), [])
}
{
  const f = fixture(), now = new Date('2026-12-28T16:00:00.001Z')
  const opts = { cwd: f.cwd, sessionId: 'session-12345678-0000-4000-9000-123456789abc', limit: '250K', data: {
    original: '核对样例', latest: '仅改展示', evidence: ['接下来准备测试。'], events: [{ type: 'workspace/changes', seq: 7, data: { turn: 1 } }],
  }, workspaceChanges: { summary: (_, seq) => seq === 7 ? { cwd: f.cwd, files: [{ path: 'example.js' }, { path: '../outside.js' }] } : undefined } }
  const first = await saveDocument(opts, now)
  const original = readFileSync(join(f.cwd, first), 'utf8')
  assert.ok(first.includes(opts.sessionId)); assert.match(original, /example\.js/); assert.doesNotMatch(original, /outside\.js/)
  assert.match(original, /未见明确的验证结论/)
  const more = await Promise.all([saveDocument({ ...opts, manual: true }, now), saveDocument(opts, now)])
  assert.equal(new Set([first, ...more]).size, 3)
  assert.equal(readFileSync(join(f.cwd, first), 'utf8'), original)
  await assert.rejects(saveDocument({ ...opts, sessionId: '../escape' }))
}
{
  const f = fixture(); sourceWithError(f)
  f.ctx.sessionController.create = async () => { throw Error('controller not available') }
  await runTrigger(f, false)
  assert.equal(f.sent.length, 0); assert.equal(readdirSync(f.documents()).length, 1)
}
{
  const f = fixture(); sourceWithError(f)
  f.emit('A', 99); const work = f.tick(); f.cancel(); await work
  assert.equal(f.count(), 1); assert.equal(f.sent.length, 0)
}
// Hold the DSH teardown boundary open independently of session creation.
function treeFixture({ present = true, observed = true } = {}) {
  const barrier = Promise.withResolvers(), calls = [], workers = new Map(), catalog = []
  const service = {
    rootOf: a => a.root ?? a,
    drainDescendants(roots) { calls.push(roots); return barrier.promise },
  }
  const f = fixture(present ? service : undefined)
  const root = f.sessions.get('A'), other = { id: 'other', session: { id: 'other', header: {} } }
  const source = sourceWithError(f, catalog)
  f.ctx.agents.get = id => id === other.id ? other : f.sessions.get(id) ?? workers.get(id)
  f.ctx.agents.list = () => [...f.sessions.values(), other, ...workers.values()]
  const start = (id, label, parent = root, local = true) => {
    const child = { id, root: parent.root ?? parent, status: 'running', session: {
      id, header: { origin: 'subagent', parentSession: parent.id }, snapshotEvents: () => [
        { type: 'todo/write', data: { todos: [{ status: 'completed', content: 'DONE_PRIVATE' },
          { status: 'pending', content: '检查边界 token=PRIVATE' }] } },
        { type: 'tool/result', data: { content: 'PRIVATE' } },
      ],
    } }
    if (local) workers.set(id, child)
    if (parent === root) catalog.push({ type: 'subagent/catalog', data: { childId: id, label } })
    if (observed) f.listeners['subagent/start']({ id, parentSessionId: parent.id, local, runId: id + '-run' })
    return child
  }
  const end = (id, stopReason = 'aborted') => {
    workers.delete(id)
    f.listeners['subagent/end']({ id, runId: id + '-run', stopReason, lastAssistantMessage: [text('PRIVATE')] })
  }
  const child = start('one', '测试模块 token=PRIVATE')
  return { ...f, source, root, other, child, workers, service, calls, end, start, barrier }
}
for (const manual of [false, true]) {
  const f = treeFixture()
  f.start('done', 'DONE_PRIVATE', f.root, false)
  f.start('other-worker', 'FOREIGN_PRIVATE', f.other)
  f.start('nested', 'nested', f.child)
  f.start('old-external', '检查分支', f.root, false)
  if (!manual) { f.emit('A', 99); f.emit('A', 99) }
  const work = manual ? f.command('jixu') : f.tick()
  assert.deepEqual(f.calls, [[f.root]], 'stop selected root synchronously, once')
  assert.equal(f.count(), 1)
  assert.match((await f.command('jixu')).text, /已有待交接/)
  const notice = user('PRIVATE', { kind: 'subagent-settled', senderSessionId: 'one' })
  f.listeners['agent/inbox/inserted']({ agent: f.root, message: notice }); f.notify('A', notice)
  f.end('done', 'completed'); f.end('one'); f.end('nested'); f.end('old-external', 'error')
  await Promise.resolve(); assert.equal(f.count(), 1, 'end events do not replace drain confirmation')
  f.barrier.resolve(); await work
  assert.equal(f.sent.length, 1, f.cmd('status')); assert.ok(f.workers.has('other-worker'))
  const brief = f.sent[0].message.content[0].text
  const md = load(f, readdirSync(f.documents())[0])
  for (const body of [brief, md]) {
    assert.match(body, /测试模块/); assert.match(body, /检查边界/); assert.match(body, /中断，核实余项后重派/)
    assert.match(body, /待核实，勿自动重派/); assert.doesNotMatch(body, /PRIVATE/)
  }
  assert.match(brief, /subagent_fork/); assert.match(md, /## 子代理交接/)
  assert.match(f.cmd('status'), /中断 2 项/)
  f.emit('A', 100); await f.tick(); assert.equal(f.sent.length, 1)
  f.emit('B', 101); await f.tick()
  assert.equal(f.sent.length, 2); assert.doesNotMatch(f.sent[1].message.content[0].text, /旧分工快照/)
  assert.equal(f.calls.length, 1, 'do not close admission on a fresh source without active children')
}
for (const mode of ['timeout', 'reject', 'still-live', 'cancel', 'new-input', 'foreign-notice', 'missing', 'stale-run']) {
  const f = treeFixture({ present: mode !== 'missing' })
  f.emit('A', 99); const work = f.tick()
  if (mode === 'timeout') await f.tick()
  if (mode === 'reject') f.barrier.reject(Error('PRIVATE'))
  if (mode === 'still-live') f.barrier.resolve()
  if (mode === 'cancel') assert.match(f.cancel(), /不会撤回/)
  if (mode === 'new-input') f.listeners['agent/inbox/inserted']({ agent: f.root, message: user('new') })
  if (mode === 'foreign-notice') f.notify('A', user('unrelated', { kind: 'subagent-settled', senderSessionId: 'unrelated' }))
  if (mode === 'stale-run') {
    f.workers.delete('one'); f.listeners['subagent/end']({ id: 'one', runId: 'other', stopReason: 'completed' })
    f.barrier.resolve()
  }
  await work
  f.end('one'); f.barrier.resolve(); await f.tick()
  assert.equal(f.count(), 1, mode); assert.equal(f.sent.length, 0, mode)
  assert.match(f.cmd('status'), /未提交/); assert.doesNotMatch(f.cmd('status'), /PRIVATE/)
}
{
  const f = treeFixture({ observed: false })
  f.emit('A', 99); assert.equal(f.calls.length, 1, 'discover a child active before plugin registration')
  f.cancel(); const retry = f.command('jixu'); assert.equal(f.calls.length, 1)
  f.end('one'); f.barrier.resolve(); assert.equal((await retry).kind, 'success')
  assert.match(f.sent[0].message.content[0].text, /测试模块/)
}
{
  const f = treeFixture()
  f.emit('A', 99); f.cancel(); f.end('one'); f.barrier.resolve()
  f.root.session.messages.push(user('改做别的工作'))
  f.emit('A', 100); await f.tick()
  assert.equal(f.sent.length, 1); assert.doesNotMatch(f.sent[0].message.content[0].text, /测试模块|旧分工快照/)
}
{
  const f = treeFixture()
  f.end('one', 'completed')
  f.ctx.sessionController.rename = async () => { f.start('late', '新分工'); f.end('late'); f.barrier.resolve() }
  f.emit('A', 99); await f.tick()
  assert.equal(f.calls.length, 1); assert.equal(f.sent.length, 0)
  assert.match(f.cmd('status'), /交接时发现新子代理/)
}
for (const mode of ['disabled', 'child', 'archived', 'unmonitored', 'stale', 'aborted']) {
  const f = treeFixture()
  if (mode === 'disabled') f.cfg.enabled = false
  if (mode === 'child') f.source.header.origin = 'subagent'
  if (mode === 'archived') f.ctx.workspaceRegistry.archivedSessionIds.push('A')
  if (mode === 'unmonitored') f.cfg.providers = []
  if (mode === 'stale') {
    const snapshot = f.source.snapshotEvents
    f.source.snapshotEvents = () => [...snapshot(), { type: 'turn/end', data: { reason: { kind: 'completed' } } }]
  } else if (mode !== 'aborted') f.emit('A', 99)
  await f.command('jixu', mode === 'aborted' ? AbortSignal.abort() : undefined); await f.tick()
  assert.equal(f.calls.length, 0, mode); assert.equal(f.sent.length, 0, mode)
}
console.log('PASS chain + auto/manual documents, ordering, redaction, no-clobber, failures, cancellation and subagent isolation')
