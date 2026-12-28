// DSH owns admission, pending startups, descendant cancellation and resource release.
// A successful drain permanently closes admission for this exact live root only.
import { clean } from './handoff-document.mjs'

const timeoutMs = 10000
const failure = '旧子代理停机未确认，已停止交接。请先核对原会话的子代理状态。'
const field = (value, max) => {
  if (typeof value !== 'string' || value.length > 65536) return ''
  const text = clean(value).replace(/[\s\u007f]+/gu, ' ').trim()
  return text.length > max ? text.slice(0, max) + '…' : text
}
const own = (session, e) => !session.isOwnSeq || session.isOwnSeq(e.seq)

// A catalog entry names a division of work, not evidence that it is still live.
// Do not forward old prompts, tool arguments/results, messages or model settings.
function assignment(host, run) {
  const task = {}
  try {
    const parent = host.agents.get(run.parentSessionId)?.session
    const entry = parent?.snapshotEvents().findLast(e => e.type === 'subagent/catalog'
      && e.data.childId === run.id && own(parent, e))?.data
    if (entry) task.分工 = field(entry.label, 180)
    const child = host.agents.get(run.id)?.session
    if (child) {
      const events = child.snapshotEvents().filter(e => own(child, e))
      if (!task.分工) task.分工 = field(events.findLast(e => e.type === 'subagent/descriptor')?.data.label, 180)
      if (events.some(e => e.type === 'user/message' && (e.data.source?.principal != null || e.data.content?.some(b => b.type !== 'text')))) return task
      const todos = events.findLast(e => e.type === 'todo/write')?.data.todos
      const remaining = todos?.filter(t => ['in_progress', 'pending'].includes(t.status)).slice(0, 3)
        .map(t => field(t.content, 160)).filter(Boolean)
      if (remaining?.length) task.待办 = remaining
    }
  } catch { /* missing evidence is never a reason to delay cancellation */ }
  return task
}

export function createTreeGuard(host, clock, onLateStart) {
  const active = new Map(), drains = new WeakMap()
  // Cordis may return a new context-bound proxy on each get(). Compare the
  // injection lifetime instead, and fail closed if the binding goes away.
  let bound
  host.inject(['subagents'], scope => {
    if (!scope.subagents) return
    scope.effect(() => {
      bound = scope.subagents
      return () => { bound = undefined }
    })
  })
  const runtime = () => bound
  host.on('subagent/start', ({ id, parentSessionId, runId }) => {
    const parent = host.agents.get(parentSessionId)
    let root = active.get(parentSessionId)?.root
    try { if (parent) root = runtime()?.rootOf(parent) ?? root } catch { /* startup or teardown */ }
    if (!root && parent && parent.session.header.origin !== 'subagent' && !parent.session.header.delegationDepth) root = parent
    if (!root) return
    active.set(id, { id, parentSessionId, root, runId })
    onLateStart(root)
  })
  host.on('subagent/end', ({ id, runId, stopReason }) => {
    const run = active.get(id)
    if (!run || (run.runId != null && run.runId !== runId)) return
    run.stopReason = stopReason
    active.delete(id)
  })

  function members(root, service) {
    const found = new Map()
    for (const [id, run] of active) if (run.root === root) found.set(id, run)
    // The plugin may have mounted after the tree started. Never treat a fork of
    // a normal session or a child from another tree as this root's descendant.
    for (const child of host.agents.list?.() ?? []) {
      if (child === root || found.has(child.id)) continue
      const header = child.session.header
      if (header.origin !== 'subagent' && !header.delegationDepth) continue
      const parentSessionId = header.parentSession
      let belongs = parentSessionId === root.id
      try { if (service?.rootOf) belongs = service.rootOf(child) === root } catch { /* an unpublished direct child */ }
      if (belongs) found.set(child.id, { id: child.id, parentSessionId, root })
    }
    return found
  }

  function begin(job) {
    const root = job.agent
    try {
      if (drains.has(root)) { job.tree = drains.get(root); return }
      const service = runtime()
      const runs = members(root, service)
      if (!runs.size) return
      if (!service?.drainDescendants || service.rootOf(root) !== root) throw Error('No tree owner')
      const tree = { runs, service, seq: job.seq }
      drains.set(root, tree)
      job.tree = tree
      for (const [id, run] of runs) {
        active.set(id, run)
        run.task = assignment(host, run)
      }
      // Issue synchronously, before delaySeconds, document I/O or session creation.
      // A rejection is observed even when the user has already cancelled the relay.
      tree.done = Promise.resolve(service.drainDescendants([root])).then(() => {
        tree.confirmed = runtime() === service && !members(root, service).size
        return tree.confirmed
      }).catch(() => false)
    } catch { job.treeError = failure }
  }

  async function wait(job) {
    const tree = job.tree
    if (job.treeError || !tree) return job.treeError
    if (!tree.done) return failure
    let timer
    const cutoff = new Promise(resolve => {
      job.releaseWait = () => resolve(false)
      timer = clock.setTimeout(job.releaseWait, timeoutMs)
    })
    try {
      if (!await Promise.race([tree.done, cutoff])) return failure
    } finally {
      clock.clearTimeout(timer)
      delete job.releaseWait
    }
  }
  function clear(job) {
    try {
      const service = runtime()
      if (job.tree && (!job.tree.confirmed || job.tree.service !== service)) return false
      return !job.treeError && !members(job.agent, service).size
    } catch { return false }
  }
  return { begin, wait, clear }
}

export function treeSummary({ tree, seq }) {
  if (!tree) return ''
  if (!tree.confirmed) return '已请求停止旧子代理；取消接续不会恢复旧树。'
  if (tree.seq !== seq) return '旧子代理树此前已停止，本次不沿用上次中断分工。'
  const interrupted = [...tree.runs.values()].filter(r => r.stopReason === 'aborted').length
  return `旧子代理树已停止，原主代理实例已关闭派发。中断 ${interrupted} 项；重派须由新主代理核实，非启动回执。`
}

export function treePlan({ tree, seq }, blocked) {
  if (!tree?.confirmed || tree.seq !== seq) return []
  const plan = []
  for (const run of tree.runs.values()) {
    if (run.stopReason === 'completed') continue
    if (plan.length >= 16) {
      plan.push({ 状态: '另有分工未摘录，待核实，勿自动重派' })
      break
    }
    const task = blocked ? {} : run.task
    const interrupted = run.stopReason === 'aborted' && (task.分工 || task.待办?.length)
    plan.push({ 编号: plan.length + 1, 状态: interrupted ? '中断，核实余项后重派' : '待核实，勿自动重派', ...task })
  }
  return plan
}
