/**
 * 进制归一化（native 版，与 `trainer-factory/tools/radix.py` 一致）。
 *
 * CE 对**裸数字**一律按十六进制解析；spec 语义是十进制。生成期统一转成无歧义字面量。
 */

function specInt(text) {
  const s = String(text).trim()
  return s.toLowerCase().startsWith('0x') ? Number.parseInt(s, 16) : Number.parseInt(s, 10)
}

/** spec 地址 → CE 无歧义字面量：`0x…` 原样、十进制 → `0x%X`、模块形式 → `Mod+0x%X`。 */
export function ceNormalizeAddress(text) {
  const t = String(text).trim()
  const plus = t.lastIndexOf('+')
  if (plus > 0) {
    const mod = t.slice(0, plus)
    const off = t.slice(plus + 1).trim()
    if (off.toLowerCase().startsWith('0x')) return `${mod}+${off}`
    return `${mod}+0x${Number.parseInt(off, 10).toString(16).toUpperCase()}`
  }
  if (t.toLowerCase().startsWith('0x')) return `0x${t.slice(2)}`
  return `0x${Number.parseInt(t, 10).toString(16).toUpperCase()}`
}

/** spec 十进制偏移 → ct `<Offset>` 裸十六进制文本（16 → "10"、-16 → "-10"）。 */
export function ceOffsetText(value) {
  const v = Math.trunc(Number(value))
  return v < 0 ? `-${(-v).toString(16).toUpperCase()}` : v.toString(16).toUpperCase()
}

/**
 * `repr(float)` 的逐字节等价物（PAR-5，容差为 0）。
 *
 * CPython 用 David Gay 的最短往返表示，定点/科学计数法的切换点是
 * `-4 < 十进制点位置 <= 17`：`repr(1e16)` 是 `'1e+16'`，`repr(1e-5)` 是 `'1e-05'`，
 * 而 `repr(100.0)` 是 `'100.0'`。JS 的 `String(1e16)` 给的是 `'10000000000000000'`，
 * 指数又不补零（`1e-7`），所以必须自己按 CPython 规则排版。
 */
export function pyFloatRepr(value) {
  const v = Number(value)
  if (Number.isNaN(v)) return 'nan'
  if (!Number.isFinite(v)) return v > 0 ? 'inf' : '-inf'
  if (v === 0) return Object.is(v, -0) ? '-0.0' : '0.0'

  const negative = v < 0
  const abs = Math.abs(v)
  // JS 的 toExponential() 无参数时给出的就是最短往返尾数（与 Python 同源算法的同一位数）。
  const [mantissa, expText] = abs.toExponential().split('e')
  const mantissaDigits = mantissa.replace('.', '')
  const exp = Number.parseInt(expText, 10)
  const pointPos = exp + 1                       // 十进制点位于第几位（1 基）

  let body
  // CPython：定点当且仅当 -4 < 十进制点位置 <= 16（repr(1e15)='1000000000000000.0'、
  // repr(1e16)='1e+16'）。
  if (pointPos > -4 && pointPos <= 16) {
    if (pointPos <= 0) {
      body = `0.${'0'.repeat(-pointPos)}${mantissaDigits}`
    } else if (pointPos >= mantissaDigits.length) {
      body = `${mantissaDigits}${'0'.repeat(pointPos - mantissaDigits.length)}.0`
    } else {
      body = `${mantissaDigits.slice(0, pointPos)}.${mantissaDigits.slice(pointPos)}`
    }
  } else {
    const head = mantissaDigits[0]
    const rest = mantissaDigits.slice(1)
    const frac = rest.length > 0 ? `.${rest}` : ''
    const sign = exp < 0 ? '-' : '+'
    body = `${head}${frac}e${sign}${Math.abs(exp).toString().padStart(2, '0')}`
  }
  return negative ? `-${body}` : body
}

export { specInt }
