// Session-scoped renderer for this plugin's slash-command records only. The
// complete result stays readable in the generic DSH command view without it.
window.__ModuleLoader__.load({
  id: 'dsh-pirten-turn-guard',
  factory(require) {
    const React = require('react')
    const slot = 'conversation.chat.commandview', ns = 'pirten-receipt'
    const labels = {
      zh: { running: '接续中，派发后最多等待 4 秒确认，请勿重复提交。', checking: '正在处理…', done: '命令已结束', failed: '命令失败',
        open: '打开交接文档', enter: '进入新会话', verify: '核对目标会话', details: '查看路径和标识',
        unavailable: '未能打开，请展开下方信息，按路径或会话 ID 手动查找。' },
      en: { running: 'Handing off… Allow up to 4 seconds for confirmation after dispatch. Do not resubmit.', checking: 'Working…', done: 'Command finished', failed: 'Command failed',
        open: 'Open handoff document', enter: 'Go to new session', verify: 'Check target session', details: 'Show path and identifiers',
        unavailable: 'Could not open. Expand the details below to find the file or session manually.' },
    }
    const buttonStyle = {
      border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8, background: 'transparent',
      font: 'inherit', color: 'inherit', padding: '5px 12px', minHeight: 32, cursor: 'pointer',
    }

    // Never turn arbitrary command text, old titles or paths into actions.
    function receipt(text, origin) {
      const docs = [...text.matchAll(/^交接文档：(Pirten交接\/pirten-([\w.-]{1,128})-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z(?:-\d{1,2})?\.md)$/gm)]
      const targets = [...text.matchAll(/^目标会话 ID：([\w-][\w.-]{0,127})$/gm)]
      if (docs.length !== 1 || docs[0][2] !== origin || targets.length > 1) return
      const target = targets[0]?.[1]
      if (target === origin) return
      const state = /^(?:手动|自动)接续(成功 · 任务提交：已确认|待核实 · 任务提交：未确认|已停止 · 任务提交：未提交)$/m.exec(text)?.[1]
      if (!state) return
      const stopped = state.startsWith('已停止')
      const lines = [targets[0]?.[0], docs[0][0]].filter(Boolean)
      const summary = text.split('\n').filter(line => !lines.includes(line)).join('\n')
      return { path: docs[0][1], target: stopped ? undefined : target, summary, details: lines.join('\n'),
        stopped, action: state.startsWith('成功') ? 'enter' : 'verify' }
    }

    function PirtenCommand({ node, t, readReceipt, preview, navigate }) {
      const h = React.createElement
      const [failed, setFailed] = React.useState(false)
      const manual = /^(jixu|继续)$/i.test(node.args?.trim() ?? '')
      const error = node.outcome?.kind === 'error'
      const text = node.outcome?.text ?? t(!node.outcome ? (manual ? 'running' : 'checking') : error ? 'failed' : 'done')
      const data = readReceipt(text)
      const raw = data?.summary ?? text
      const [headline, ...body] = raw.split('\n')
      const automatic = node.args?.trim() === 'auto-report' && !error && /^守护自动报告 ·/.test(raw)
      const protectedStop = /接档保护：/.test(raw)
      const autoPrefix = automatic && !raw.startsWith('守护自动报告') ? '守护自动报告 · ' : ''
      const action = (key, run) => h('button', { type: 'button', style: buttonStyle, onClick: () => {
        setFailed(false)
        try { run() } catch { setFailed(true) }
      } }, t(key))
      return h('div', { style: { minWidth: 0, overflowWrap: 'anywhere', fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
        lineHeight: 1.65, color: 'var(--dsw-alias-label-primary)' } },
        h('div', { role: 'status', 'aria-live': 'polite', style: { whiteSpace: 'pre-wrap' } },
          h('strong', { style: { color: data?.stopped || protectedStop || (error && !data) ? 'var(--dsw-alias-state-error-primary)' : 'inherit' } }, automatic ? '守护自动报告 · ' : '/pirten · ', headline),
          body.length ? '\n' + body.join('\n') : null),
        data && h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, margin: '8px 0' } },
          action('open', () => preview(data.path, data.target)),
          data.target && action(data.action, () => navigate(data.target))),
        failed && h('div', { role: 'alert' }, t('unavailable')),
        data && h('details', null, h('summary', { style: { cursor: 'pointer' } }, t('details')),
          h('div', { style: { whiteSpace: 'pre-wrap', userSelect: 'text' } }, data.details)))
    }
    return {
      inject: ['slots', 'locale', 'uiWorkspace', 'sidebarRight', 'sessions'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, labels))
        ctx.slots.inject(slot, () => ctx.slots.register({
          name: slot, key: 'pirten', locale: ns,
          inject: origin => ({
            readReceipt: text => receipt(text, origin),
            navigate(id) {
              if (!Object.hasOwn(ctx.sessions.list.getSnapshot().byId, id)) throw Error('Missing session')
              ctx.uiWorkspace.openSession(id)
            },
            preview(path, target) {
              // A new session is rooted at the directory used for the archive,
              // even when the source changed directories after it was created.
              const sessions = ctx.sessions.list.getSnapshot().byId
              const scope = target && Object.hasOwn(sessions, target) ? target : origin
              const encoded = [scope, ...path.split('/')].map(encodeURIComponent).join('/')
              ctx.sidebarRight.openResource('dsh-resource://file/session/' + encoded)
            },
          }),
        }, PirtenCommand))
      },
    }
  },
})
