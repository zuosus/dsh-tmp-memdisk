/**
 * 最小 XML plist 解析器：只覆盖 `hdiutil info -plist` 的输出形状
 * （dict / array / string / integer / true / false），不引任何第三方库。
 *
 * 为什么不用现成的 plist 包：整个插件只用这一处，为一个只读的 `hdiutil info`
 * 换一个依赖不划算；而这里的失败是安全的（解析不出根 dict 就返回 null，调用方
 * 按"读不到"降级），不需要完整的 XML 合规性。
 *
 * 解析器是手写的游标式递归下降：每个 `parseValue` 从 pos 读一个完整值并返回
 * 结束位置。三条不变量：
 *   * 位置总是"标签的开头"，不要在标签中间传 pos（否则会重读同一个标签）；
 *   * 自闭合标签也要给出结束位置，否则游标变成 undefined 再无限循环；
 *   * 结构不合预期就尽早返回 null / 当前已收集的值，绝不抛。
 */

/** 反转义 XML 实体（plist 里只有这五个）。 */
function unescapeXml(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/**
 * 解析一段 XML plist 成对象。解析不出根 dict 时返回 null，不抛。
 * @param {string | null} text
 * @returns {Record<string, unknown> | null}
 */
export function parsePlist(text) {
  if (typeof text !== 'string' || text === '') return null
  const root = parseValue(text, 0)
  return root && root.kind === 'dict' ? /** @type {Record<string, unknown>} */ (root.value) : null
}

/**
 * 从位置 pos 开始解析一个值，返回 `{ kind, value, end }`。
 * 容错优先：结构不对就尽早返回，调用方按"读不到"处理。
 */
function parseValue(text, pos) {
  pos = skipNoise(text, pos)
  const start = pos
  const open = matchTag(text, pos)
  if (open === null) return null
  const name = open.name
  pos = open.end
  switch (name) {
    case 'plist': {
      const dict = parseValue(text, pos)
      return dict && dict.kind === 'dict' ? dict : null
    }
    case 'dict': {
      const out = {}
      let key = null
      for (;;) {
        pos = skipNoise(text, pos)
        if (text.startsWith('</dict>', pos)) return { kind: 'dict', value: out, end: pos + 7 }
        const tag = matchTag(text, pos)
        if (tag === null) return { kind: 'dict', value: out, end: pos }
        if (tag.name === 'key') {
          const keyNode = parseScalar(text, pos)
          key = keyNode.value
          pos = keyNode.end
        } else if (key !== null) {
          const child = parseValue(text, pos)
          if (child === null) return { kind: 'dict', value: out, end: pos }
          out[String(key)] = child.value
          key = null
          pos = child.end
        }
      }
    }
    case 'array': {
      const items = []
      for (;;) {
        pos = skipNoise(text, pos)
        if (text.startsWith('</array>', pos)) return { kind: 'array', value: items, end: pos + 8 }
        const child = parseValue(text, pos)
        if (child === null) return { kind: 'array', value: items, end: pos }
        items.push(child.value)
        pos = child.end
      }
    }
    case 'string':
    case 'integer':
    case 'true':
    case 'false':
      return parseScalar(text, start)
    default:
      return null
  }
}

/** 跳过空白、`<?xml …?>` 处理指令、`<!DOCTYPE …>` 与注释。 */
function skipNoise(text, pos) {
  for (;;) {
    while (pos < text.length && /\s/.test(text[pos])) pos += 1
    if (text.startsWith('<!--', pos)) {
      const end = text.indexOf('-->', pos + 4)
      if (end < 0) return text.length
      pos = end + 3
    } else if (text.startsWith('<?', pos)) {
      const end = text.indexOf('?>', pos + 2)
      if (end < 0) return text.length
      pos = end + 2
    } else if (text.startsWith('<!', pos)) {
      const end = text.indexOf('>', pos)
      if (end < 0) return text.length
      pos = end + 1
    } else {
      return pos
    }
  }
}

/** 匹配一个开始标签 `<name …>`，返回标签名与闭角标之后的位置。 */
function matchTag(text, pos) {
  const end = text.indexOf('>', pos)
  if (end < 0 || text[pos] !== '<') return null
  const inner = text.slice(pos + 1, end)
  const match = /^([a-zA-Z][\w-]*)/.exec(inner)
  if (match === null) return null
  return { name: match[1], end: end + 1 }
}

/**
 * 解析一个标量标签的内容（含自闭合）。
 * @returns {{ kind: string, value: unknown, end: number }}
 */
function parseScalar(text, pos) {
  const close = text.indexOf('>', pos)
  if (close < 0) return { kind: 'string', value: '', end: text.length }
  const tag = text.slice(pos, close + 1)
  const name = (tag.match(/^<([a-zA-Z][\w-]*)/) ?? [])[1]
  // 自闭合：值为空，但仍要把位置推到标签之后
  if (/\/>$/.test(tag)) return scalarFromName(name, '', close + 1)
  const closeTag = `</${name}>`
  const stop = text.indexOf(closeTag, close + 1)
  const body = stop < 0 ? '' : text.slice(close + 1, stop)
  return scalarFromName(name, body, stop < 0 ? close + 1 : stop + closeTag.length)
}

/** @param {string | undefined} name */
function scalarFromName(name, body, end) {
  switch (name) {
    case 'integer': {
      const n = Number.parseInt(body, 10)
      return { kind: 'integer', value: Number.isFinite(n) ? n : 0, end }
    }
    case 'true':
      return { kind: 'boolean', value: true, end }
    case 'false':
      return { kind: 'boolean', value: false, end }
    default:
      return { kind: 'string', value: unescapeXml(body), end }
  }
}
