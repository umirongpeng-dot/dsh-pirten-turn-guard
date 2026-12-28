// Lifetime depth is for display only. All safety counters travel on the last
// committed relay, not in model-authored text, titles, or a process-wide map.
export const relayKind = 'pirten-handoff'
const windowMs = 120000, burst = 3, maxStalls = 2
const invalid = '接档保护：接续标记或时间异常。请先核对原会话和系统时间，勿重复派发。'
const isTime = n => Number.isSafeInteger(n) && n >= 0
const input = e => e.data?.message ?? e.data

function boundary(events) {
  let index = -1, depth = 0, legacy = 0, source
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    if (e.type !== 'user/message') continue
    const src = input(e)?.source
    if (src?.kind !== relayKind) continue
    index = i
    source = src
    if (src.depth === undefined) { legacy++; continue }
    if (!Number.isSafeInteger(src.depth) || src.depth < 1) return { error: invalid }
    depth = src.depth
  }
  return { index, depth: depth || legacy, source }
}

export function relayDepthOf(session) {
  try { return boundary(session.snapshotEvents()).depth ?? 0 } catch { return 0 }
}

// No output or tool arguments are persisted here. An accepted result is an
// activity signal, not proof the user's objective or a test passed.
function progress(events, index) {
  const calls = new Map(), reads = new Set()
  let work = false
  for (let i = index + 1; i < events.length; ++i) {
    const e = events[i], row = e.data
    if (e.type === 'user/message') {
      const m = input(e)
      if (m?.source?.kind === 'user' && m.source.principal == null && Array.isArray(m.content)
        && m.content.every(b => b?.type === 'text' && typeof b.text === 'string')
        && m.content.some(b => b.text.trim()) && m.content.reduce((n, b) => n + b.text.length, 0) <= 65536) return 'user'
    }
    if (work) continue
    if (e.type === 'tool/call' && typeof row?.callId === 'string') calls.set(row.callId, row)
    if (e.type !== 'tool/result') continue
    const message = row?.message, call = calls.get(message?.toolCallId)
    if (!call) continue
    calls.delete(message.toolCallId)
    if (row.error != null || message.isError !== false) continue
    if (['edit', 'write', 'apply_patch'].includes(call.name)) work = true
    if (['pwsh', 'bash'].includes(call.name)) {
      try {
        const args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments
        if (typeof args?.command === 'string' && args.command.trim() && args.run_in_background !== true) work = true
      } catch { /* malformed calls are not evidence */ }
    }
    if (['read', 'grep', 'glob', 'web_fetch'].includes(call.name) && typeof call.arguments === 'string' && call.arguments.length <= 8192) {
      reads.add(call.name + ':' + call.arguments)
      if (reads.size >= 3) work = true
    }
  }
  return work ? 'work' : 'none'
}

export function nextRelay(events, now) {
  const { index, source, depth, error } = boundary(events)
  if (error || !isTime(now) || depth >= Number.MAX_SAFE_INTEGER) return { error: invalid }
  if (source && (source.principal != null || (source.form != null && source.form !== 'relay'))) return { error: invalid }
  const signal = source ? progress(events, index) : 'none'
  let stalled = 0, recent = []
  // Only committed local user text resets; the new prompt itself is not a tool.
  if (signal === 'user') return { depth: depth + 1, guard: { v: 1, stalled: 0, recent: [now] } }
  if (source) {
    const guard = source.guard
    if (guard !== undefined && !isTime(events[index].time)) return { error: invalid }
    if (depth >= Number.MAX_SAFE_INTEGER) return { error: invalid }
    if (guard === undefined) {
      if (depth > 2 || (source.version != null && !/^1\.9\.[0-5]$/.test(source.version)) || !isTime(events[index].time)) return { error: invalid }
      recent = [events[index].time]
    } else {
      if (guard?.v !== 1 || !Number.isSafeInteger(guard.stalled) || guard.stalled < 0 || guard.stalled >= maxStalls
        || !Array.isArray(guard.recent) || !guard.recent.length || guard.recent.length > Math.min(depth, burst)) return { error: invalid }
      ;({ stalled, recent } = guard)
    }
    if (recent.some((at, i) => !isTime(at) || at > now || (i && at < recent[i - 1]))) return { error: invalid }
    stalled = signal === 'none' ? stalled + 1 : 0
    recent = recent.filter(at => now - at < windowMs)
    if (stalled >= maxStalls) return { error: `接档保护：连续 ${maxStalls} 个续档未见新本机指令或有效工具进展。请核对进度后补充具体要求，或手动新建会话。` }
    if (recent.length >= burst) {
      const seconds = Math.ceil((recent[0] + windowMs - now) / 1000)
      return { error: `接档保护：最近 ${windowMs / 1000} 秒内已接档 ${burst} 次，暂停派发。请至少等 ${seconds} 秒，核对未重复派发后用 /pirten jixu 重试。不会自动重试。` }
    }
  }
  return { depth: depth + 1, guard: { v: 1, stalled, recent: [...recent, now] } }
}
