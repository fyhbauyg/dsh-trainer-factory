/**
 * 极简 XML 构造器，输出与 `xml.etree.ElementTree`（Python 3.13，`ET.indent(space="  ")`
 * + `ET.tostring(..., encoding="unicode")`）逐字节一致 —— ct 产物要靠这一点做字节比对。
 *
 * 覆盖的子集：元素、按插入顺序的属性、纯文本、2 空格缩进、自闭合空元素、文本/属性转义。
 */

function escapeText(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;')
}

function escapeAttr(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#09;')
}

export function element(tag, attrs = {}, text = null) {
  return {
    tag,
    attrs: Object.entries(attrs).map(([k, v]) => [k, String(v)]),
    children: [],
    text,
  }
}

export function subelement(parent, tag, attrs = {}, text = null) {
  const child = element(tag, attrs, text)
  parent.children.push(child)
  return child
}

function writeNode(node, level, space, out) {
  const indent = space.repeat(level)
  const attrs = node.attrs.map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('')
  if (node.children.length > 0) {
    out.push(`${indent}<${node.tag}${attrs}>`)
    if (node.text !== null && String(node.text).trim() !== '') {
      out.push(escapeText(node.text))
    }
    out.push('\n')
    for (const child of node.children) {
      writeNode(child, level + 1, space, out)
      out.push('\n')
    }
    out.push(`${indent}</${node.tag}>`)
    return
  }
  if (node.text !== null) {
    out.push(`${indent}<${node.tag}${attrs}>${escapeText(node.text)}</${node.tag}>`)
    return
  }
  out.push(`${indent}<${node.tag}${attrs} />`)
}

/** 序列化（含缩进），不带 XML 声明。 */
export function tostring(root, space = '  ') {
  const out = []
  writeNode(root, 0, space, out)
  return out.join('')
}
