import z from '@deepseek-ai/schemastery'
import { maskContent } from './privacy.middleware.mjs'
import { installHandoff } from './native-handoff.mjs'

export const name = 'dsh-pirten-turn-guard'
export const inject = ['tools', 'agents', 'sessions', 'commands']

// Each field stays reactive. An explicit false or empty provider list wins.
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  providers: z.array(z.string()).default(['pirten']).volatile(),
  providerIds: z.string().default('').hidden().volatile(),
  protectTools: z.boolean().default(true).volatile(),
  delaySeconds: z.number().min(2).max(30).default(3).volatile(),
  // Accept previously saved CLI-only fields, without launching any CLI.
  tabMode: z.string().default('same').hidden().volatile(),
  askBranch: z.boolean().default(false).hidden().volatile(),
})

function live(value) {
  return typeof value?.get === 'function' ? value.get() : value
}

export function readConfig(raw) {
  const value = live(raw) ?? {}
  const ids = live(value.providers) ?? ['pirten']
  const providers = [ids, live(value.providerIds)].flat().flatMap(id =>
    typeof id === 'string' ? id.split(/[,，\s]+/) : [])
  return {
    enabled: live(value.enabled) ?? true,
    providers: [...new Set(providers.filter(id => /^[a-z0-9][\w.-]*$/i.test(id)))],
    protectTools: live(value.protectTools) ?? true,
    delaySeconds: Math.min(30, Math.max(2, Number(live(value.delaySeconds)) || 3)),
  }
}

export function apply(ctx, rawConfig = {}) {
  const config = () => readConfig(rawConfig)
  // Use automatic Settings generation. No custom page hides the live fields.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const agent = exec.agent
    if (!agent || !decision || !['accept', 'block'].includes(decision.kind)) return decision
    const current = config()
    const provider = agent.session.requestHeader()?.config?.provider ?? agent.model.current()?.provider
    if (!current.protectTools || !current.providers.includes(provider)) return decision
    // The host forbids content + value in an accept decision. Never undo a
    // block or replace a downstream policy's canonical value with raw content.
    if (decision.kind === 'accept' && Object.hasOwn(decision, 'value')) return decision
    const key = decision.kind === 'block' ? 'feedback' : 'content'
    const content = decision[key] ?? result.content
    try {
      const masked = maskContent(content)
      return masked === content ? decision : { ...decision, [key]: masked }
    } catch {
      return { ...decision, [key]: [{ type: 'text', text: '[百轮守护：文本处理失败，已隐藏本次输出]' }] }
    }
  }, { prepend: true })
  installHandoff(ctx, config)
}
