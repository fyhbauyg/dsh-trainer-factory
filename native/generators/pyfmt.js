/**
 * Python 格式化语义（native 生成器与 python 版逐字节一致的唯一入口）。
 *
 * 浮点 repr 的权威实现在 `radix.js:pyFloatRepr`（PAR-5 已用 200 例与 CPython 对拍，容差 0）；
 * 本模块只做 re-export 与整型/布尔/十六进制字节串的格式化。
 */

import { pyFloatRepr } from './radix.js'

export { pyFloatRepr }
export const pyReprFloat = pyFloatRepr

/** Python repr() 在 spec.value 语境下的等价物（bool/int/float/其它）。 */
export function pyRepr(value) {
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : pyFloatRepr(value)
  }
  if (value === null || value === undefined) return 'None'
  return String(value)
}

/**
 * 按 spec 的 `valueType` 决定浮点/整型排版：JSON 里的 `100.0` 解析成 JS 的 `100`，
 * 单看数值分不出 "python float" 还是 "python int"，但 `valueType` 不会骗人
 * （float/double → 浮点 repr，其余 → 整数）。
 */
export function valueForType(value, valueType) {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (valueType === 'float' || valueType === 'double') return pyFloatRepr(Number(value))
  if (typeof value === 'number') return String(Math.trunc(Number(value)))
  return String(value)
}

/** `tools/spec.py:value_to_string`：写进 CE 的字符串形式。 */
export function valueToString(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : pyFloatRepr(value)
  }
  return String(value)
}

/** `generators/inject/stub.hex_bytes`：`F3 0F 11 41 00`。 */
export function hexBytes(bytes) {
  return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')
}
