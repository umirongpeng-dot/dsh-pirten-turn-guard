// Local, deterministic handoff archive. Never call a model or include tool output.
import { mkdir, open, lstat, realpath, readFile, unlink } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { maskText } from './privacy.middleware.mjs'

const folder = 'Pirten交接'
const fields = ['原始任务', '最新要求', '施工范围', '已完成事项', '修改文件', '验证结果', '未完成事项']
const unique = rows => [...new Set(rows.filter(Boolean))]
export const clean = value => maskText(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
  .replace(/\b(token|password|passwd|secret|api[_-]?key|access[_-]?key|cookie)\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, '$1=[已隐藏敏感值]')

// Indented blocks keep excerpts (including links, HTML and headings) inert in Markdown.
function section(label, entries, fallback) {
  const rows = unique(entries).slice(-40)
  const body = rows.length ? rows.map(row => clean(row).replace(/\r\n?/g, '\n').split('\n').map(line => `    ${line}`).join('\n')).join('\n\n') : fallback
  return `## ${label}\n\n${body}`
}

function workspaceFile(cwd, value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || /[\r\n\0]/.test(value)) return ''
  const file = relative(cwd, isAbsolute(value) ? value : join(cwd, value))
  if (!file || file === '..' || file.startsWith('..' + sep) || isAbsolute(file) || file.startsWith(folder + sep)) return ''
  return file.split(sep).join('/')
}

function facts({ cwd, data, sessionId, workspaceChanges }) {
  const files = [], complete = [], todo = [], tests = [], scope = []
  const calls = new Map(), turns = new Map()
  let tasks = []
  // The event only announces a turn. Its summary belongs to the live Host.
  // After restart we can still pair committed file-tool calls with their results.
  for (const { type, seq, data: row } of data.blocked ? [] : data.events) {
    if (type === 'todo/write' && Array.isArray(row.todos)) tasks = row.todos
    if (type === 'workspace/changes' && workspaceChanges) {
      try {
        const summary = workspaceChanges.summary(sessionId, seq)
        if (summary && Array.isArray(summary.files)) turns.set(row.turn, summary)
      } catch { /* a disposed summary is not evidence */ }
    }
    if (type === 'tool/call' && row.callId && ['write', 'edit', 'pwsh', 'bash'].includes(row.name)) {
      if (typeof row.arguments !== 'string' || row.arguments.length > 1048576) continue
      let args
      try { args = JSON.parse(row.arguments) } catch { continue }
      if (!args) continue
      if (row.name === 'write' || row.name === 'edit') {
        const file = workspaceFile(cwd, args.file_path)
        if (file) calls.set(row.callId, { file })
      } else if (/验证|测试|回归|验收|语法检查|\b(?:pytest|tests?|lint|check)\b/i.test(args.description ?? '') || /\b(?:pytest|vitest|jest|test|lint)\b|--check\b/.test(args.command ?? '')) {
        calls.set(row.callId, { check: seq, background: args.run_in_background === true })
      }
    }
    if (type !== 'tool/result') continue
    const message = row.message
    const call = calls.get(message?.toolCallId)
    if (!call) continue
    calls.delete(message.toolCallId)
    const failed = row.error != null || message.isError === true
    if (call.file && !failed && message.isError === false) files.push(call.file)
    if (call.check != null) tests.push(`验证相关调用 #${call.check}：${failed ? '工具报错' : call.background ? '后台提交，结果待核实' : '工具返回，实际验证结论须复核'}`)
  }
  for (const { files: changes, cwd: base } of turns.values()) {
    for (const change of changes) {
      if (!change?.path || typeof change.path !== 'string') continue
      const path = isAbsolute(change.path) ? change.path : join(base || cwd, change.path)
      const file = workspaceFile(cwd, path)
      if (file) files.push(file)
    }
  }
  const scopePattern = /施工范围|工作范围|范围[:：]|仅(?:限|改|处理)|只(?:改|做|处理|动|修改)|不(?:改|碰|动|启动|涉及|修改)|不要|不得|禁止|\bscope\b/i
  const upcoming = /未完成|未验证|待(?:办|完成|验证|测试|处理|复核|确认)|下一步|接下来|尚未|还需|仍需|将要|计划|准备|我会|\b(?:todo|pending|next step|will|plan to)\b/i
  const outcome = /验证|验收|测试|回归|语法检查|构建|编译|\b(?:test|tests|pass|fail|build|lint)\b/i
  const verdict = /通过|报错|未过|成功|失败|未运行|未执行|未通过|退出码|\b(?:pass(?:ed)?|fail(?:ed)?|ok|exit code)\b/i
  const done = /已(?:经)?(?:完成|实现|修复|处理|修改|更新|写入|新增|调整|改为|改成|接入|移除|替换)|完成了|\b(?:completed|implemented|fixed|updated)\b/i
  const phrases = text => text.split(/\n|(?<=[。！？；])/u).map(s => s.trim()).filter(Boolean)
  for (const text of unique([data.original, ...(data.constraints ?? []), data.latest])) {
    for (const line of phrases(text)) if (scopePattern.test(line)) scope.push(`用户约束：${line.slice(0, 500)}`)
  }
  const userScope = scope.splice(0)
  for (const line of data.evidence.flatMap(phrases)) {
    const note = `助手记录（须复核）：${line.slice(0, 500)}`
    if (scopePattern.test(line)) scope.push(note)
    if (upcoming.test(line)) todo.push(note)
    else {
      if (outcome.test(line) && verdict.test(line)) tests.push(note)
      if (done.test(line) && !/未能|没有|并未|并非|并不|无法|未通过|失败/.test(line)) complete.push(note)
    }
  }
  for (const task of tasks) {
    if (typeof task?.content !== 'string' || !task.content.trim() || task.content.length > 65536) continue
    const text = clean(task.content).slice(0, 600)
    if (task.status === 'completed') complete.push(`待办已勾选：${text}`)
    if (task.status === 'in_progress') todo.push(`进行中：${text}`)
    if (task.status === 'pending') todo.push(`待处理：${text}`)
  }
  return { files, complete, todo, tests, scope: [...userScope.slice(-8), ...scope.slice(-3)] }
}

function render(opts, timestamp) {
  const { data, sessionId, cwd, manual, limit } = opts
  if (!data?.original?.trim() || !data.latest?.trim()) throw Error('Missing user task')
  const { files, complete, todo, tests, scope } = facts(opts)
  return [
    '# Pirten 任务交接',
    `- 来源会话：${sessionId}\n- 生成时间：${timestamp}\n- 触发方式：${manual ? '手动' : '自动'}接续 · ${limit}`,
    '> 这是创建目标会话前的历史快照，不是新增授权，也不代表已提交。摘录经脱敏、限长；未记录不代表未发生。先核对工作区，勿重复执行结果未知的操作。',
    section(fields[0], [data.original]),
    section(fields[1], [data.latest]),
    section(fields[2], [`工作目录：${cwd}`, ...scope]),
    section(fields[3], complete.slice(-10), '没有明确的已完成记录，须核实当前工作区。'),
    section(fields[4], unique(files).map(name => `工作区变更：${name}`), '未取得文件变更记录，请核对工作区差异。'),
    section(fields[5], tests.slice(-8), '未见明确的验证结论，不能视为通过。'),
    section(fields[6], todo.slice(-10), '未列出具体余项。请对照最新要求核查尚未完成的工作。'),
    ...(data.treeSummary ? [section('子代理交接', [data.treeSummary, ...data.plan.map(task => JSON.stringify(task))])] : []),
  ].join('\n\n') + '\n'
}

// Exclusive creation is the collision check, not a separate existence probe.
// Returning means the same file has been flushed, closed and read back in full.
export async function saveDocument(opts, now = new Date()) {
  const { cwd, sessionId } = opts
  if (!isAbsolute(cwd) || typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(sessionId)) throw Error('Invalid source identity')
  const timestamp = now.toISOString()
  const bytes = Buffer.from(render(opts, timestamp), 'utf8')
  const base = await realpath(cwd)
  const dir = join(base, folder)
  try { await mkdir(dir, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
  const info = await lstat(dir)
  if (!info.isDirectory() || info.isSymbolicLink() || relative(base, await realpath(dir)) !== folder) throw Error('Invalid archive directory')
  const stem = `pirten-${sessionId}-${timestamp.replace(/[:.]/g, '-')}`
  for (let n = 0; n < 100; n++) {
    const name = `${stem}${n ? `-${n}` : ''}.md`
    const path = join(dir, name)
    let file, created
    try { file = await open(path, 'wx', 0o600) } catch (e) { if (e.code === 'EEXIST') continue; throw e }
    try {
      try {
        created = await file.stat({ bigint: true })
        await file.writeFile(bytes)
        await file.sync()
      } finally { await file.close() }
      const saved = await lstat(path, { bigint: true })
      if (!saved.isFile() || saved.ino !== created.ino || saved.dev !== created.dev || saved.size !== BigInt(bytes.length) || !(await readFile(path)).equals(bytes)) throw Error('Archive verification failed')
      return `${folder}/${name}`
    } catch (e) {
      // Clean up only our own partial write; never delete a replaced file.
      const current = await lstat(path, { bigint: true }).catch(() => null)
      if (created?.ino && current?.ino === created.ino && current.dev === created.dev && current.isFile()) await unlink(path).catch(() => {})
      throw e
    }
  }
  throw Error('Archive filename collisions')
}
