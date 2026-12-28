// Magpie calls this after native masking, once for each upstream attempt.
// Never store values or try to undo native placeholders.
const hidden = '[已隐藏敏感值]'
// Match Magpie's lowercase base32 suffix, not arbitrary template variables.
const nativeMarker = /\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/g
const variable = /^(?:\$\{[\w.:-]+\}|\$(?:env:)?[A-Z_][A-Z0-9_]*|%\w+%|[*•]+)$/
const assignment = /^([ \t]*(?:[-*+|>][ \t]+)?(?:export[ \t]+|set[ \t]+)?["']?(?:[a-z0-9_.-]+[_.-])?(?:secret|passphrase|passwd|password|pwd|token|api[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?key(?:[_-]?(?:id|secret))?|connection[_-]?string|database[_-]?url|db[_-]?(?:host|user|username|url)|ssh[_-]?(?:host|user)|redis[_-]?(?:host|url)|authorization|cookie|x-api-key|x-auth-token|登录口令|登录密码|数据库密码|数据库用户|服务器账号|运维账号|访问密钥|管理后台地址|服务器地址|内网地址|堡垒机地址|生产环境地址|测试环境地址)["']?[ \t]*(?:[:=：]|\|)[ \t]*)([^\r\n]+)/gim
const sshTarget = /(\b(?:ssh|scp|sftp|rsync)[ \t]+[^\r\n|;&]{0,240}?\b)([a-z0-9_.-]+@[a-z0-9_.-]+)(?=[:\s'"]|$)/gi
const remote = /^([ \t]*[\w.-]+[ \t]+)(\S+)([ \t]+\((?:fetch|push)\)[ \t]*\r?$)/gim
const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g

// Only Magpie has the mapping for these markers. Keep each occurrence in order.
function maskValue(value) {
  const markers = value.match(nativeMarker)
  return markers ? markers.join(' ') : hidden
}

function maskAssignment(line, prefix, value) {
  // A comparison at the start of a source line also looks like an assignment.
  if (/\bauthorization\s*=$/i.test(prefix) && /^[=>]/.test(value)) return line
  const jsonString = /^\s*"[^"]+"\s*:\s*$/.test(prefix) && /^("(?:[^"\\]|\\.)*")(\s*,?\s*)$/.exec(value)
  const trimmed = jsonString ? jsonString[1] : value.trim()
  const plain = trimmed.replace(/^[\x60"']|[\x60"']$/g, '')
  if (!plain || variable.test(plain) || plain === hidden) return line
  // Keep source references and declarations usable, including common env lookups.
  if (/^(?:(?:process\.env|import\.meta\.env|os\.environ)(?:\.\w+|\[["']\w+["']\])|(?:os\.getenv|System\.getenv)\(["']\w+["']\)|string|boolean|number|null|undefined|true|false)[,;]?$/i.test(plain)) return line
  const masked = maskValue(plain)
  if (masked === plain) return line
  return prefix + (jsonString ? JSON.stringify(masked) + jsonString[2] : masked)
}

// Tool text can contain a verbatim copy of a different thread's JSONL.
// These are plain text copies, not the active reasoning.encrypted_content.
// Keep the reference prefix out of the replacement as well.
const copiedReference = /pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g
// Drop the complete header definition. Keeping the key and trying to parse
// just the secret leaves parts of interpolations and multiline expressions.
const headerKey = /^(?:proxy-)?authorization$/i
const headerAssignment = /\b(?:proxy-)?authorization\b(?:\\?["'\x60])?(?:\s*\])?\s*(?:[:：]|=(?![=>]))(?![ \t]*(?:string|boolean|number|true|false|null|undefined)[ \t]*(?:[,;}]|$))/i
const headerSetter = /\b(?:(?:set|add|append)(?:request)?(?:header)?|header)\s*\(\s*(?:\\?["'\x60]|HttpHeaders\.)(?:proxy-)?authorization(?:\\?["'\x60])?\s*,/i

function maskHeaders(text) {
  if (!/authorization/i.test(text)) return text
  const result = maskHeaderJson(text)
  if (result !== undefined) return result

  let continued = false
  return text.replace(/[^\r\n]+/g, line => {
    if (!line.trim()) return line
    if (!continued && line !== text && /authorization/i.test(line)) {
      const row = maskHeaderJson(line)
      if (row !== undefined) return row
    }
    const field = headerAssignment.exec(line) || headerSetter.exec(line)
    if (!continued && !field) return line
    const value = field ? line.slice(field.index + field[0].length) : line
    continued = !value.trim() || /[+\\(]\s*$/.test(value)
    return maskValue(line)
  })
}

// Remove the header name too. Keep markers on their original record, even
// when the record already has a field named like the redaction label.
function maskHeaderFields(record) {
  const keys = Object.keys(record)
  const sensitive = key => headerKey.test(key) && record[key] !== null && typeof record[key] !== 'boolean'
  if (!keys.some(sensitive)) return record

  const cleaned = Object.create(null)
  let index = 0
  for (const key of keys) {
    const value = record[key]
    if (!sensitive(key)) {
      cleaned[key] = value
      continue
    }
    const masked = maskValue(typeof value === 'string' ? value : JSON.stringify(value))
    if (masked === hidden) continue
    let label
    do {
      index++
      label = hidden + index
    } while (Object.prototype.hasOwnProperty.call(record, label))
    cleaned[label] = masked
  }
  return cleaned
}

// Only a complete JSON result can be handled separately from surrounding log lines.
function maskHeaderJson(text) {
  if (!/^\s*[\[{]/.test(text)) return
  let changed = false
  try {
    const result = JSON.parse(text, (key, value, context) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const masked = maskHeaderFields(value)
        if (masked !== value) changed = true
        return masked
      }
      // Preserve IDs and decimal amounts verbatim across the JSON round trip.
      if (typeof value === 'number' && context?.source && typeof JSON.rawJSON === 'function') {
        return JSON.rawJSON(context.source)
      }
      if (typeof value !== 'string' || headerKey.test(key)) return value
      // Compacting JSON must not hide a sibling credential from the assignment rule below.
      if (key && (key + '=' + value).search(assignment) === 0) {
        const masked = maskAssignment(value, '', value)
        if (masked !== value) {
          changed = true
          return masked
        }
      }
      const masked = maskHeaders(value)
      if (masked !== value) changed = true
      return masked
    })
    return changed ? JSON.stringify(result) : text
  } catch { /* A partial result stays in the multiline header scan. */ }
}

function protect(text, maskSecrets) {
  if (typeof text !== 'string' || !text) return text
  if (text.includes('pirten_ref:')) text = text.replace(copiedReference, '[已移除历史引用]')
  if (!maskSecrets) return text
  let out = text.includes('PRIVATE KEY') ? text.replace(privateKey, maskValue) : text
  out = maskHeaders(out)
  out = out.replace(assignment, maskAssignment)
  if (out.includes('@')) out = out.replace(sshTarget, '$1' + hidden)
  if (out.includes('(fetch)') || out.includes('(push)')) {
    out = out.replace(remote, (_, prefix, url, suffix) => prefix + maskValue(url) + suffix)
  }
  return out
}

// DSH also returns single-line JSON objects without an Authorization field.
// Decode those as data, so keys such as token are treated like assignments.
export function maskText(text) {
  if (typeof text !== 'string' || !text) return text
  if (/^\s*[\[{]/.test(text)) text = maskHeaderJson(text) ?? text
  return protect(text, true)
    .replace(/\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 ' + hidden)
    .replace(/([?&](?:token|access_token|api[_-]?key|password)=)[^&#\s"']+/gi, '$1' + hidden)
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1' + hidden + '@')
}

// Preserve block identity unless something really changed. Native tool results
// can be shared with the executor; do not mutate or re-stream a frozen request.
export function maskContent(content) {
  if (!Array.isArray(content)) return content
  let copy
  for (const [i, block] of content.entries()) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    const text = maskText(block.text)
    if (text !== block.text) {
      copy ??= content.slice()
      copy[i] = { ...block, text }
    }
  }
  return copy ?? content
}

export function onProvider(body, ctx) {
  const options = ctx.options || {}
  if (ctx.protocol !== 'responses' || ctx.agent !== 'codex') return
  const maskSecrets = options.protectTools !== false
  if (!maskSecrets && options.enabled === false) return
  const ids = Array.isArray(options.providers) ? options.providers : [options.provider]
  const id = typeof ctx.provider === 'string' ? ctx.provider : ctx.provider?.id
  if (!id || !ids.includes(id) || !body || !Array.isArray(body.input)) return
  let changed = false
  for (const item of body.input) {
    if (!item || (item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output')) continue
    if (typeof item.output === 'string') {
      const next = protect(item.output, maskSecrets)
      if (next !== item.output) {
        item.output = next
        changed = true
      }
    } else if (Array.isArray(item.output)) {
      for (const part of item.output) {
        if (!part || (part.type !== 'input_text' && part.type !== 'text' && part.type !== 'output_text')) continue
        const next = protect(part.text, maskSecrets)
        if (next !== part.text) {
          part.text = next
          changed = true
        }
      }
    }
  }
  if (changed) return body
}
