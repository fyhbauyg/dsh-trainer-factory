/**
 * struct-diff 内核（native 版；算法与 `trainer-factory/tools/struct_diff.py` 同源，
 * 输出 JSON 与该脚本逐字节一致）。
 *
 * 边界：本模块**只做计算**。读内存由调用方给 `snapshots`（`{label: [Buffer, …]}`，
 * 每个实例按采样顺序一份）+ `isReadable(addr)`；这样既能接 win32 直读（t63），
 * 也能在测试里喂固定字节做逐字节对拍 —— 模块内没有计时器、没有 IO、没有子进程。
 */

import { pyFloatRepr } from './generators/pyfmt.js'

export const SCAN_SPEC_VERSION = '1.0'
export const MAX_SIZE = 4096
export const DEFAULT_SAMPLES = 3
export const TAGS = ['own', 'enemy', 'unknown']

export const TYPE_PRIOR = {
  bool: 1.0, '2bytes': 0.9, int32: 0.7, float: 0.3, double: 0.3, ptr: 0.2, bytes: 0.1,
}
export const TYPE_CONF_CAP = {
  ptr: 0.90, double: 0.80, float: 0.85, int32: 0.75, bool: 0.70, '2bytes': 0.65, bytes: 0.30,
}
export const TYPE_RANK = {
  ptr: 6.0, double: 5.0, float: 4.5, bool: 4.0, int32: 3.0, '2bytes': 2.0, bytes: 1.0,
}
export const TYPE_TO_FIELD = {
  int32: '4bytes', float: 'float', bool: 'byte', double: 'double', ptr: '8bytes',
  '2bytes': '2bytes', bytes: 'byte',
}

/**
 * 带类型的浮点（t70）：JS 的 Number 无法区分 `100` 与 `100.0`，而 python 的 `_f32/_f64`
 * 返回 float，`json.dumps` 会写成 `100.0`。悬着 PyFloat 让 `stringifyPy` 用 `pyFloatRepr`
 * 输出，数值参与运算时用 `Number(x)` 取下界 —— 这样“同输入同输出”才能逐字节成立。
 */
export class PyFloat {
  constructor(value) {
    this.value = Number(value)
  }

  valueOf() { return this.value }

  toString() { return String(this.value) }

  toJSON() { return this.value }
}

const asNumber = (v) => (v instanceof PyFloat ? v.value : Number(v))
const asKey = (v) => (v instanceof PyFloat ? v.value.toString() : String(v))

/** Python `round(x, 2)`（十进制四舍六入五取偶，JS 的 toFixed 足够覆盖本域）。 */
export function round2(value) {
  return Number(Number(value).toFixed(2))
}

function s32(u) {
  return u >= 0x80000000 ? u - 0x100000000 : u
}

const f32 = (buf, off = 0) => buf.readFloatLE(off)
const f64 = (buf, off = 0) => buf.readDoubleLE(off)
const u64 = (buf, off = 0) => buf.readBigUInt64LE(off)
const u32 = (buf, off = 0) => buf.readUInt32LE(off)

function doublePlausible(v) {
  if (!Number.isFinite(v)) return false
  if (Math.abs(v) < 1e-30 || Math.abs(v) >= 1e7) return false
  const scaled = v * 1000.0
  return Math.abs(scaled - Math.round(scaled)) < 1e-3
}

function floatPlausible(v, limit = 1e7) {
  if (!Number.isFinite(v)) return false
  if (Math.abs(v) >= limit) return false
  const scaled = v * 1000.0
  return Math.abs(scaled - Math.round(scaled)) < 1e-3
}

const int32Plausible = (v) => Math.abs(v) <= 1000000

/** 一组同宽样本 → (type, typePrior)。`samples` 为跨实例展平。 */
export function classify(width, samples, notes, isReadable) {
  if (width === 1) {
    const vals = samples.map((b) => b[0])
    if (vals.every((v) => v === 0 || v === 1) && new Set(vals).size === 1) {
      return ['bool', TYPE_PRIOR.bool]
    }
    return ['bytes', TYPE_PRIOR.bytes]
  }

  if (width === 8) {
    const vals = samples.map((b) => u64(b))
    const ptrOk = vals.every((v) => v >= 0x10000n && v % 8n === 0n && isReadable(Number(v)))
    if (ptrOk) return ['ptr', TYPE_PRIOR.ptr]
    const halvesNotInt = (b) => {
      const lo = s32(b.readUInt32LE(0))
      const hi = s32(b.readUInt32LE(4))
      return !(int32Plausible(lo) && int32Plausible(hi))
    }
    const dblOk = samples.every((b) => doublePlausible(f64(b)))
      && samples.every((b) => halvesNotInt(b))
    if (dblOk) return ['double', TYPE_PRIOR.double]
    return ['bytes', TYPE_PRIOR.bytes]
  }

  if (width === 4) {
    const uvals = samples.map((b) => b.readUInt32LE(0))
    const ivals = uvals.map((u) => s32(u))
    const intOk = ivals.every((v) => int32Plausible(v))
    const fltOk = samples.every((b) => floatPlausible(f32(b)))
    if (intOk && fltOk) {
      notes.push('M-1: 4 字节位型同时可解释为 int 与 float，取 int32')
      return ['int32', TYPE_PRIOR.int32]
    }
    if (fltOk) return ['float', TYPE_PRIOR.float]
    if (intOk) return ['int32', TYPE_PRIOR.int32]
    return ['bytes', TYPE_PRIOR.bytes]
  }

  if (width === 2) {
    const vals = samples.map((b) => b.readUInt16LE(0))
    if (vals.every((v) => v <= 0xffff)) return ['2bytes', TYPE_PRIOR['2bytes']]
    return ['bytes', TYPE_PRIOR.bytes]
  }

  return ['bytes', TYPE_PRIOR.bytes]
}

function widths(pointerSize) {
  const ws = [1, 4, 8]
  if (!ws.includes(pointerSize)) ws.push(pointerSize)
  return [...new Set(ws.filter((w) => w >= 1))].sort((a, b) => a - b)
}

/** 贪心无重叠切分：每个 offset 选 (宽度, 类型) 里 rank 最高者。 */
export function segment(snaps, size, pointerSize, labels, typeNotes, samples, isReadable) {
  const fields = []
  let off = 0
  /* 字段剪裁语义（t68 校对 python）：cursor 只前进、永不回退 —— 每个 offset 选完
   * (宽度, 类型) 后 `off += w`，因此**已分类区间不会被更宽的 8 字节指针跨度覆盖**。
   * 注意：python 的 classify 只要求「指针值」8 字节对齐（v % 8 == 0），**不要求槽位 offset
   * 对齐** —— 冻结字节上 python 自己就给出 (13,8,ptr)/(21,8,ptr)。为实现与 python
   * 同输入同输出，这里不额外加槽位对齐；详见 docs/NATIVE-SPEC.md 的 PAR 映射表。 */
  while (off < size) {
    let best = null
    for (const w of widths(pointerSize)) {
      if (off + w > size) continue
      const slice = []
      for (const lb of labels) {
        for (let s = 0; s < snaps[lb].length; s += 1) slice.push(snaps[lb][s].subarray(off, off + w))
      }
      if (slice.length === 0) continue
      const localNotes = []
      const [ftype, prior] = classify(w, slice, localNotes, isReadable)
      const rank = TYPE_RANK[ftype] === undefined ? 0 : TYPE_RANK[ftype]
      if (best === null || rank > best.rank || (rank === best.rank && w < best.w)) {
        best = { ftype, w, rank, localNotes, prior }
      }
    }
    if (best === null) break
    let { ftype, w, rank, prior } = best
    const { localNotes } = best
    const zero = labels.every((lb) => snaps[lb].every((raw) => raw.subarray(off, off + w).every((b) => b === 0)))
    if (zero) {
      const nxt = Math.min(Math.floor(off / 4) * 4 + 4, size)
      const zeroTo = labels.every((lb) => snaps[lb].every((raw) => raw.subarray(off, nxt).every((b) => b === 0)))
      if (nxt > off + w && zeroTo) {
        w = nxt - off
        const onlyBool = w === 1 && labels.every((lb) => snaps[lb].every((raw) => raw[off] === 0 || raw[off] === 1))
        ftype = onlyBool ? 'bool' : 'bytes'
        rank = TYPE_RANK[ftype] === undefined ? 0 : TYPE_RANK[ftype]
        prior = TYPE_PRIOR[ftype] === undefined ? 0.1 : TYPE_PRIOR[ftype]
      }
    }
    const start = typeNotes.length
    for (const n of localNotes) typeNotes.push(n)
    const truncated = off + w > size
    const perInstance = {}
    for (const lb of labels) {
      perInstance[lb] = snaps[lb].map((raw) => raw.subarray(off, off + w))
    }
    const field = {
      offset: off,
      size: w,
      type: ftype,
      confidence: round2(Math.min(TYPE_CONF_CAP[ftype] === undefined ? 0.30 : TYPE_CONF_CAP[ftype],
        samples === 1 ? 0.50 : 1.0)),
      typePrior: prior,
      perInstance,
      typeNotes: typeNotes.slice(start),
    }
    if (truncated) {
      field.truncatedField = true
      typeNotes.push(`truncated: offset 0x${off.toString(16).toUpperCase()} 处字段跨出 size=${size} 边界`)
    }
    fields.push(field)
    off += w
    if (off > size) break
    void rank
  }
  return fields
}

function fieldValues(field, label) {
  const ftype = field.type
  const out = []
  for (const raw of field.perInstance[label]) {
    if (ftype === 'float') out.push(new PyFloat(f32(raw)))
    else if (ftype === 'double') out.push(new PyFloat(f64(raw)))
    else if (raw.length > 6) out.push(u64(raw))
    else out.push(BigInt(u32(raw.length >= 4 ? raw : Buffer.concat([raw, Buffer.alloc(4 - raw.length)]))))
  }
  return out
}

const key = (v) => (typeof v === 'bigint' ? v.toString() : asKey(v))
const isStable = (vals) => new Set(vals.map(key)).size <= 1

function isMonotonic(vals) {
  if (vals.length < 2) return false
  let inc = true
  let dec = true
  for (let i = 1; i < vals.length; i += 1) {
    if (!(asNumber(vals[i]) >= asNumber(vals[i - 1]))) inc = false
    if (!(asNumber(vals[i]) <= asNumber(vals[i - 1]))) dec = false
  }
  return (inc || dec) && new Set(vals.map(key)).size > 1
}

/** 判别字段打分（0.40 stable / 0.30 const-in-tag / 0.20 cross-diff / 0.10 prior）。 */
export function scoreDiscriminators(fields, instances, stableRequired, samples, warnings) {
  const tagOf = new Map(instances.map((i) => [i.label, i.tag]))
  const labels = instances.map((i) => i.label)
  const own = labels.filter((lb) => tagOf.get(lb) === 'own')
  const enemy = labels.filter((lb) => tagOf.get(lb) === 'enemy')
  const groupMode = instances.length >= 3 && own.length > 0 && enemy.length > 0

  const out = []
  for (const f of fields) {
    const per = {}
    let stable = true
    for (const lb of labels) {
      const vals = fieldValues(f, lb)
      per[lb] = vals
      if (!isStable(vals)) stable = false
    }

    const groups = {}
    for (const tag of TAGS) {
      const members = labels.filter((lb) => tagOf.get(lb) === tag)
      if (members.length === 0) continue
      const allVals = []
      let ok = true
      for (const lb of members) {
        if (!isStable(per[lb])) { ok = false; break }
        allVals.push(per[lb][0])
      }
      if (!ok) continue
      groups[tag] = [new Set(allVals.map(key)).size === 1, allVals[0]]
    }
    const groupVals = Object.values(groups)
    const constInTag = groupVals.length >= 2
      ? groupVals.every((v) => v[0])
      : (groupVals.length > 0 && groupVals.every((v) => v[0]))

    let crossDiff
    if (groupVals.length >= 2) {
      crossDiff = new Set(groupVals.map((v) => key(v[1]))).size > 1
    } else {
      const firsts = labels.filter((lb) => per[lb].length > 0).map((lb) => per[lb][0])
      crossDiff = new Set(firsts.map(key)).size > 1
    }

    const prior = TYPE_PRIOR[f.type] === undefined ? 0.1 : TYPE_PRIOR[f.type]
    let score = 0.40 * (stable ? 1.0 : 0.0) + 0.30 * (constInTag ? 1.0 : 0.0)
      + 0.20 * (crossDiff ? 1.0 : 0.0) + 0.10 * prior
    const why = []
    if (stable) why.push('stable')
    if (constInTag) why.push(own.length > 0 ? 'const-in-own' : 'const-in-tag')
    if (crossDiff) why.push('differs-between-groups')

    const monotone = labels.some((lb) => isMonotonic(per[lb]))
    if (monotone) {
      score -= 0.15
      why.push('monotonic(M-5)')
    }
    if (f.likelyPadding) {
      score -= 0.10
      why.push('likely-padding(M-4)')
    }
    score = round2(score)

    if (!stable && stableRequired) {
      f.differs = crossDiff
      continue
    }

    let confidence = round2(Math.min(score, TYPE_CONF_CAP[f.type] === undefined ? 0.30 : TYPE_CONF_CAP[f.type]))
    if (samples === 1) confidence = round2(Math.min(confidence, 0.50))

    const risks = []
    if (f.type === 'bool') risks.push('M-2: 值域 {0,1} 也可能是 bool/枚举')
    if (f.type === 'int32') risks.push('M-2: 小整数也可能是 bool/枚举')
    if (f.type === 'ptr') risks.push('M-3: 指针也可能被切成 2×int32')
    if (monotone) risks.push('M-5: 采样值单调变化，疑似计数器而非判别字段')
    if (!groupMode) risks.push('两实例无法区分团队编号与个体编号（需要 own×2 + enemy×2）')

    const firstVals = labels.filter((lb) => per[lb].length > 0).map((lb) => per[lb][0])
    let templateValue = firstVals.length > 0 ? firstVals[0] : 0
    if (own.length > 0) templateValue = per[own[0]][0]
    if (f.type === 'float' || f.type === 'double') {
      templateValue = new PyFloat(asNumber(templateValue))
    }

    const tpl = {
      kind: 'field-compare',
      baseRegister: '<unknown>',
      fieldOffset: f.offset,
      fieldType: TYPE_TO_FIELD[f.type],
      op: 'eq',
      value: templateValue,
    }

    const sampleValues = {}
    for (const lb of labels) sampleValues[lb] = per[lb]

    out.push({
      offset: f.offset,
      size: f.size,
      type: f.type,
      confidence,
      score,
      recommended: score >= 0.75 && crossDiff,
      why,
      sampleValues,
      compareTemplate: tpl,
      misjudgeRisk: risks,
    })
  }

  if (samples === 1) warnings.push('single-sample')
  out.sort((a, b) => (b.score - a.score) || (a.offset - b.offset))
  return [out, { groupMode }]
}

/** Python `json.dumps(..., indent=2, ensure_ascii=False)` 的数字/字符串排版。 */
export function jsonNumber(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : pyFloatRepr(value)
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value === null) return 'null'
  return JSON.stringify(String(value))
}

/**
 * 主入口：给定采样快照跑完整流程，返回与 python 版同形的文档。
 *
 * `instances`: `[{label, tag, address, addressText}]`
 * `snapshots`: `{label: [Buffer, …]}`（每实例按采样顺序）
 */
export function analyzeStructDiff(options) {
  const {
    instances,
    snapshots,
    size,
    samples = DEFAULT_SAMPLES,
    pointerSize = 8,
    base = 0,
    process = {},
    isReadable = () => true,
    noStableRequired = false,
  } = options

  const typeNotes = []
  const warnings = []
  const labels = instances.map((i) => i.label)

  const fields = segment(snapshots, size, pointerSize, labels, typeNotes, samples, isReadable)
  for (const f of fields) {
    const vals = {}
    for (const lb of labels) vals[lb] = fieldValues(f, lb)
    const firsts = labels.map((lb) => vals[lb][0])
    const values = {}
    for (const lb of labels) values[lb] = vals[lb][0]
    f.values = values
    f.differs = new Set(firsts.map(key)).size > 1
    if (f.differs) {
      const anyFloat = f.type === 'float' || f.type === 'double'
        || firsts.some((x) => x instanceof PyFloat)
      if (anyFloat) {
        // python 的 max-min 直接作用在 float 上：不能先截断成整数
        const nums = firsts.map(asNumber)
        f.delta = new PyFloat(Math.max(...nums) - Math.min(...nums))
      } else {
        const nums = firsts.map((x) => (typeof x === 'bigint' ? x : BigInt(Math.trunc(x))))
        const max = nums.reduce((a, b) => (b > a ? b : a))
        const min = nums.reduce((a, b) => (b < a ? b : a))
        const diff = max - min
        f.delta = diff <= 9007199254740991n ? Number(diff) : diff
      }
    } else {
      f.delta = 0
    }
    const rawAll = []
    for (const lb of labels) for (const raw of f.perInstance[lb]) rawAll.push(...raw)
    f.likelyPadding = rawAll.every((byte) => byte === 0) && (f.size < 4 || f.offset % 4 !== 0)
  }

  const [discriminators, meta] = scoreDiscriminators(
    fields, instances, !noStableRequired, samples, warnings)
  if (!meta.groupMode) {
    warnings.push('两实例模式：无法区分团队编号与个体编号（建议 own×2 + enemy×2）')
  }

  const resultFields = fields.map((f) => {
    const copy = {}
    for (const [k, v] of Object.entries(f)) {
      if (k === 'perInstance' || k === 'typePrior') continue
      copy[k] = v
    }
    return copy
  })

  const tags = new Set(instances.map((i) => i.tag))
  const groupInputMode = instances.length >= 3 && tags.has('own') && tags.has('enemy')
  return {
    scanSpecVersion: SCAN_SPEC_VERSION,
    capability: 'struct-diff',
    ok: true,
    process,
    input: {
      mode: groupInputMode ? 'groups' : 'addresses',
      size,
      instances: instances.map((i) => ({
        label: i.label,
        tag: i.tag,
        address: `0x${Number(i.address).toString(16).toUpperCase()}`,
        addressText: i.addressText,
        rva: base ? Number(i.address) - base : null,
      })),
    },
    groupMode: meta.groupMode,
    sampling: { samples, intervalMs: options.intervalMs === undefined ? 500 : options.intervalMs },
    fields: resultFields,
    discriminators,
    typeNotes,
    warnings,
    errors: [],
  }
}

/**
 * `json.dumps(obj, ensure_ascii=False, indent=2)` 的逐字节等价物。
 *
 * 两个 Python 特有之处：64 位无符号整数（这里用 BigInt 承载）必须原样写出十进制位，
 * 浮点必须走 `pyFloatRepr`（`0.97` / `100.0`），而不是 JS 的 `String(number)`。
 */
export function stringifyPy(value, level = 0) {
  const pad = (n) => '  '.repeat(n)
  if (value instanceof PyFloat) return pyFloatRepr(value.value)
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : pyFloatRepr(value)
  }
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    const inner = value.map((v) => pad(level + 1) + stringifyPy(v, level + 1))
    return `[\n${inner.join(',\n')}\n${pad(level)}]`
  }
  const entries = Object.entries(value).filter(([, v]) => v !== undefined)
  if (entries.length === 0) return '{}'
  const inner = entries.map(([k, v]) => `${pad(level + 1)}${JSON.stringify(k)}: ${stringifyPy(v, level + 1)}`)
  return `{\n${inner.join(',\n')}\n${pad(level)}}`
}
