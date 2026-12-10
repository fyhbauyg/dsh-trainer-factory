/**
 * code-inject 内核（native 版，与 `trainer-factory/generators/inject/stub.py` 逐字节一致）。
 *
 * 三产物（.ct 的 `<AssemblerScript>`、.lua 的 `aa = [[…]]`、EXE 的 cave 桩）共用这里的同一份
 * 数据，所以「三处一致」是结构性保证：
 *   - `stubBytes`    写进 cave 的机器码（回跳 rel32 留空，运行期/ASM 标签回填）
 *   - `aaText`        CE AutoAssembler 正文
 *   - `backupBytes`  锚点原字节（strict 重放 / DISABLE 还原）
 *   - `report()`     inject-report.json 的单条 feature
 *
 * 纯 JS：不读进程、不 spawn、不碰 koffi。
 */

import { hexBytes, pyReprFloat } from './generators/pyfmt.js'

export const SD_FIELD_TYPE = {
  int32: '4bytes',
  float: 'float',
  bool: 'byte',
  ptr: '8bytes',
  double: 'double',
  bytes: 'byte',
  '2bytes': '2bytes',
  int8: 'byte',
}

const REGISTERS = {
  rax: 0, rcx: 1, rdx: 2, rbx: 3, rsp: 4, rbp: 5, rsi: 6, rdi: 7,
  r8: 8, r9: 9, r10: 10, r11: 11, r12: 12, r13: 13, r14: 14, r15: 15,
}

const FIELD_WIDTH = { byte: 1, '2bytes': 2, '4bytes': 4, '8bytes': 8, float: 4, double: 8 }

const ACTION_REGISTER = {
  float: 'xmm0', double: 'xmm0', '4bytes': 'eax', '8bytes': 'rax', byte: 'al', '2bytes': 'ax',
}

/** v1 只实现 strict（原指令逐字节重放）。 */
export const PRESERVE_MODES = ['strict']

export class StubError extends Error {
  constructor(code, message) {
    super(`${code} ${message}`)
    this.code = code
    this.detail = message
  }
}

/** `"F3 0F 11 41 00"` → Uint8Array（`??` 直接报错）。 */
export function parseHexBytes(text) {
  const out = []
  for (const tok of String(text || '').trim().split(/\s+/).filter((t) => t !== '')) {
    if (tok === '?' || tok === '??') {
      throw new StubError('E_BAD_PARAM', `原字节不允许通配符: ${JSON.stringify(tok)}`)
    }
    if (tok.length !== 2) throw new StubError('E_BAD_PARAM', `非法字节 ${JSON.stringify(tok)}`)
    const v = Number.parseInt(tok, 16)
    if (!Number.isFinite(v)) throw new StubError('E_BAD_PARAM', `非法字节 ${JSON.stringify(tok)}`)
    out.push(v & 0xff)
  }
  return Uint8Array.from(out)
}

function immBytes(value, width, signed = true) {
  const ival = Math.trunc(Number(value))
  const bits = width * 8
  const lo = signed ? -(2 ** (bits - 1)) : -(2 ** (bits - 1))
  const hi = signed ? 2 ** (bits - 1) - 1 : 2 ** bits - 1
  if (!(ival >= lo && ival <= hi)) {
    throw new StubError('E_UNSUPPORTED_TYPE', `条件值 ${JSON.stringify(value)} 超出 ${width} 字节立即数范围`)
  }
  const masked = ival < 0 ? ival + 2 ** bits : ival
  const out = new Uint8Array(width)
  let rest = masked
  for (let i = 0; i < width; i += 1) {
    out[i] = rest & 0xff
    rest = Math.floor(rest / 256)
  }
  return out
}

/** `<f` / `<d` 小端浮点位模式（与 struct.pack 一致，float32 走 JS 的舍入）。 */
export function floatBits(value, width) {
  const buf = new ArrayBuffer(width === 4 ? 4 : 8)
  const view = new DataView(buf)
  if (width === 4) view.setFloat32(0, Number(value), true)
  else view.setFloat64(0, Number(value), true)
  return new Uint8Array(buf)
}

function disp8(offset) {
  if (!(offset >= -128 && offset <= 127)) {
    throw new StubError('E_BAD_PARAM', `fieldOffset ${offset} 超出 disp8 范围（-128..127）`)
  }
  return offset & 0xff
}

function push(arr, bytes) {
  for (const b of bytes) arr.push(b & 0xff)
}

function emitCompare(code, cond, constPatch) {
  const base = REGISTERS[cond.baseRegister]
  if (base === undefined) throw new StubError('E_BAD_PARAM', `未知寄存器 ${cond.baseRegister}`)
  const off = disp8(Math.trunc(Number(cond.fieldOffset)))
  const ftype = cond.fieldType
  const width = FIELD_WIDTH[ftype]
  if (width === undefined) throw new StubError('E_BAD_PARAM', `未知 fieldType ${ftype}`)
  const rexB = base >= 8 ? [0x41] : []
  const modrm = (regField) => 0x40 | ((regField & 7) << 3) | (base & 7)

  if (cond.op === 'mask') {
    if (ftype === 'float' || ftype === 'double') {
      throw new StubError('E_UNSUPPORTED_TYPE', 'mask 不支持浮点字段类型')
    }
    const mask = immBytes(cond.value, width)
    if (width === 1) {
      push(code, [...rexB, 0xf6, modrm(0), off, mask[0]])
    } else if (width === 2) {
      push(code, [...rexB, 0x66, 0xf7, modrm(0), off, mask[0], mask[1]])
    } else if (width === 4) {
      push(code, [...rexB, 0xf7, modrm(0), off, ...mask])
    } else {
      throw new StubError('E_UNSUPPORTED_TYPE', 'mask 不支持 8bytes 字段')
    }
    return
  }

  if (ftype === 'float' || ftype === 'double') {
    const prefix = ftype === 'float' ? 0xf3 : 0xf2
    push(code, [0x48, 0x8d, 0x64, 0x24, 0xf0])              // lea rsp,[rsp-0x10]
    push(code, [0x0f, 0x11, 0x0c, 0x24])                    // movups [rsp],xmm1
    push(code, [prefix, ...rexB, 0x0f, 0x10, modrm(1), off]) // movss/sd xmm1,[base+off]
    const cmpOp = ftype === 'float' ? [0x0f, 0x2f] : [0x66, 0x0f, 0x2f]
    push(code, [...cmpOp, 0x0d, 0x00, 0x00, 0x00, 0x00])     // comiss/sd xmm1,[rip+const]
    constPatch.push([code.length - 4, 4])
    push(code, [0x0f, 0x10, 0x0c, 0x24])                    // movups xmm1,[rsp]
    push(code, [0x48, 0x8d, 0x64, 0x24, 0x10])              // lea rsp,[rsp+0x10]
    return
  }

  if (width === 8) {
    throw new StubError('E_UNSUPPORTED_TYPE', '8bytes 条件比较需要 rax 暂存；请改用 4bytes 字段')
  }
  if (width === 4) {
    const imm = Math.trunc(Number(cond.value))
    if (imm >= -128 && imm <= 127) {
      push(code, [...rexB, 0x83, modrm(7), off, imm & 0xff])
    } else {
      push(code, [...rexB, 0x81, modrm(7), off, ...immBytes(imm, 4)])
    }
    return
  }
  if (width === 2) {
    push(code, [...rexB, 0x66, 0x81, modrm(7), off, ...immBytes(cond.value, 2)])
    return
  }
  push(code, [...rexB, 0x80, modrm(7), off, ...immBytes(cond.value, 1)])
}

function skipJcc(cond) {
  const op = cond.op
  const ftype = cond.fieldType
  const table = (ftype === 'float' || ftype === 'double')
    ? { eq: 0x75, ne: 0x74, lt: 0x73, gt: 0x76, le: 0x77, ge: 0x72 }
    : { eq: 0x75, ne: 0x74, lt: 0x7d, gt: 0x7e, le: 0x7f, ge: 0x7c }
  if (op === 'mask') return 0x74
  if (table[op] === undefined) throw new StubError('E_BAD_PARAM', `未知 condition.op ${JSON.stringify(op)}`)
  return table[op]
}

function emitAction(code, action, constPatch) {
  const kind = action.kind
  const vtype = action.valueType || 'float'
  const width = FIELD_WIDTH[vtype]
  if (width === undefined) throw new StubError('E_UNSUPPORTED_TYPE', `action.valueType ${JSON.stringify(vtype)} 不支持`)

  if (vtype === 'float' || vtype === 'double') {
    const prefix = vtype === 'float' ? 0xf3 : 0xf2
    if (kind === 'custom-add') push(code, [prefix, 0x0f, 0x58, 0x05, 0, 0, 0, 0])
    else push(code, [prefix, 0x0f, 0x10, 0x05, 0, 0, 0, 0])
    constPatch.push([code.length - 4, 4])
    if (kind === 'heal' && action.clampMax !== undefined && action.clampMax !== null) {
      push(code, [prefix, 0x0f, 0x5d, 0x05, 0, 0, 0, 0])
      constPatch.push([code.length - 4, 8])
    }
    return width
  }

  if (vtype === '4bytes') {
    if (kind === 'custom-add') {
      push(code, [0x05, ...immBytes(action.delta || 0, 4)])
      return 0
    }
    push(code, [0xb8, ...immBytes(action.value || 0, 4)])
    return 0
  }
  if (vtype === 'byte' || vtype === '2bytes') {
    if (kind === 'custom-add') {
      if (vtype === 'byte') push(code, [0x04, ...immBytes(action.delta || 0, 1)])
      else push(code, [0x66, 0x05, ...immBytes(action.delta || 0, 2)])
      return 0
    }
    if (vtype === 'byte') push(code, [0xb0, ...immBytes(action.value || 0, 1)])
    else push(code, [0x66, 0xb8, ...immBytes(action.value || 0, 2)])
    return 0
  }
  throw new StubError('E_UNSUPPORTED_TYPE', `action.valueType ${JSON.stringify(vtype)} 不支持（8bytes 请用 custom-add）`)
}

function pyJoinSep(items, sep) {
  return items.join(sep)
}

export class StubPlan {
  constructor(fields) {
    Object.assign(this, fields)
  }

  /** EXE 运行期：回填 `jmp anchor+patchLen` 的 rel32。 */
  relocatedStub(caveAddr, anchorAddr) {
    const buf = Uint8Array.from(this.stubBytes)
    const patchAt = this.backJmpOff + 1
    const rel = (anchorAddr + this.patchLen) - (caveAddr + this.backJmpOff + 5)
    if (!(rel >= -(2 ** 31) && rel < 2 ** 31)) {
      throw new StubError('E_BAD_PARAM', `回跳 rel32 超出 int32（rel=${rel}）`)
    }
    new DataView(buf.buffer, buf.byteOffset + patchAt, 4).setInt32(0, rel, true)
    return buf
  }

  /** EXE 运行期：锚点替换字节 `E9 rel32` + `90` 补齐。 */
  anchorPatch(anchorAddr, caveAddr) {
    const rel = caveAddr - (anchorAddr + 5)
    if (!(rel >= -(2 ** 31) && rel < 2 ** 31)) {
      throw new StubError('E_BAD_PARAM', `前跳 rel32 超出 int32（rel=${rel}）`)
    }
    if (this.patchLen < 5) throw new StubError('E_BAD_PARAM', `patchLen ${this.patchLen} < 5`)
    const out = new Uint8Array(this.patchLen)
    out[0] = 0xe9
    new DataView(out.buffer).setInt32(1, rel, true)
    out.fill(0x90, 5)
    return out
  }

  report() {
    return {
      id: this.featureId,
      name: this.name,
      symbol: this.symbol,
      anchor: { ...this.anchor },
      patchLen: this.patchLen,
      backupBytes: hexBytes(this.backupBytes),
      stubBytes: hexBytes(this.stubBytes),
      condition: { ...this.condition },
      action: { ...this.action },
      preserveOriginal: this.preserve,
      autoEnable: this.autoEnable,
      rewrites: [...this.rewrites],
      assumptions: [...this.assumptions],
      warnings: [...this.warnings],
    }
  }

  aaText() {
    return buildAaText(this)
  }
}

export function buildStub(feature, symbol) {
  const inj = feature.inject
  const cond = inj.condition
  const act = inj.action
  const preserve = inj.preserveOriginal || 'strict'
  const patchLen = Math.trunc(Number(inj.patchLen || 5))
  const backup = parseHexBytes(inj.originalBytes || '')
  if (backup.length !== patchLen) {
    throw new StubError('E_BAD_PARAM', `originalBytes 长度 ${backup.length} != patchLen ${patchLen}`)
  }
  if (patchLen < 5) throw new StubError('E_BAD_PARAM', `patchLen ${patchLen} 必须 >= 5`)

  const assumptions = [
    `${cond.baseRegister} 在锚点处持有实例指针（反汇编人工确认；struct-diff 不猜寄存器）`,
    `action 会重写 ${ACTION_REGISTER[String(act.valueType || 'float')] || 'xmm0'}`
      + '（按 action.valueType 取 eax/xmm0/rax/al），锚点指令必须消费该寄存器'
      + '（通常是一条 store，如 movss [reg+off], xmm0）；不消费则写入值被丢弃',
    '条件比较只用易失 xmm1 并在桩内保存/恢复；xmm6–xmm15 不被触碰',
  ]
  const warnings = []
  const rewrites = []

  if (cond.kind === 'self-address') {
    throw new StubError('E_UNSUPPORTED_TYPE',
      'self-address 条件由 CE 侧符号解析承载，桩字节无法预生成；请改用 field-compare（mock/教程第 9 关推荐路线）')
  }

  const code = []
  const constPatch = []

  code.push(0x9c)                                   // pushfq
  emitCompare(code, cond, constPatch)
  const jccAt = code.length
  push(code, [skipJcc(cond), 0x00])                 // jcc rel8 -> merge
  const constWidth = emitAction(code, act, constPatch)
  const mergeAt = code.length
  code.push(0x9d)                                   // popfq
  push(code, backup)                                // 原指令逐字节重放
  const backJmpOff = code.length
  push(code, [0xe9, 0x00, 0x00, 0x00, 0x00])        // jmp rel32 -> anchor+patchLen
  const constOff = code.length

  if (constWidth) {
    const ival = act.kind === 'custom-add' ? act.delta : act.value
    push(code, floatBits(Number(ival), constWidth === 4 ? 4 : 8))
  }
  if (act.kind === 'heal' && act.clampMax !== undefined && act.clampMax !== null) {
    push(code, floatBits(Number(act.clampMax), 4))
  }

  const rel8 = mergeAt - (jccAt + 2)
  if (!(rel8 >= -128 && rel8 <= 127)) {
    throw new StubError('E_BAD_PARAM', `action 区过大，jcc rel8 越界（${rel8}）`)
  }
  code[jccAt + 1] = rel8 & 0xff

  for (const [fieldOff, order] of constPatch) {
    const instrEnd = fieldOff + 4
    const target = constOff + (order === 4 ? 0 : 4)
    const disp = target - instrEnd
    code[fieldOff] = disp & 0xff
    code[fieldOff + 1] = (disp >>> 8) & 0xff
    code[fieldOff + 2] = (disp >>> 16) & 0xff
    code[fieldOff + 3] = (disp >>> 24) & 0xff
  }

  if (!PRESERVE_MODES.includes(preserve)) {
    throw new StubError('E_UNSUPPORTED',
      `preserveOriginal=${JSON.stringify(preserve)} 在 v1 未实现：当前只支持 `
      + `${pyJoinSep(PRESERVE_MODES, '/')}（原指令逐字节重放；none/fallback 需要等价改写重放，未实现）`)
  }

  const anchor = { ...inj.anchor, resolved: null, resolvedAt: 'runtime' }

  return new StubPlan({
    featureId: feature.id,
    name: feature.name,
    symbol,
    anchor,
    patchLen,
    backupBytes: backup,
    condition: { ...cond },
    action: { ...act },
    preserve,
    autoEnable: Boolean(inj.autoEnable === true),
    note: inj.note || feature.description || '',
    stubBytes: Uint8Array.from(code),
    backJmpOff,
    constOff,
    constWidth,
    assumptions,
    warnings,
    rewrites,
  })
}

/** spec 十进制 → CE 十六进制文本（裸文本按 hex 解析）。 */
export function ceHex(value) {
  const v = Math.trunc(Number(value))
  return v < 0 ? `-${(-v).toString(16).toUpperCase()}` : v.toString(16).toUpperCase()
}

function aaCompare(cond, sym) {
  const base = cond.baseRegister
  const off = ceHex(cond.fieldOffset)
  const ftype = cond.fieldType
  if (cond.op === 'mask') {
    const size = { byte: 'byte', '2bytes': 'word', '4bytes': 'dword', '8bytes': 'qword' }[ftype]
    if (!size) throw new StubError('E_UNSUPPORTED_TYPE', `mask 不支持 ${ftype}`)
    return [`  test ${size} ptr [${base}+${off}], ${ceHex(cond.value)}`]
  }
  if (ftype === 'float' || ftype === 'double') {
    const mov = ftype === 'float' ? 'movss' : 'movsd'
    const cmpIns = ftype === 'float' ? 'comiss' : 'comisd'
    const size = ftype === 'float' ? 'dword' : 'qword'
    return [
      '  lea rsp,[rsp-10]',
      '  movups [rsp],xmm1',
      `  ${mov} xmm1, [${base}+${off}]`,
      `  ${cmpIns} xmm1, ${size} ptr [${sym}_cmp]`,
      '  movups xmm1,[rsp]',
      '  lea rsp,[rsp+10]',
    ]
  }
  const size = { byte: 'byte', '2bytes': 'word', '4bytes': 'dword', '8bytes': 'qword' }[ftype]
  return [`  cmp ${size} ptr [${base}+${off}], ${ceHex(cond.value)}`]
}

function aaJcc(cond) {
  const op = cond.op
  if (op === 'mask') return 'jz'
  const table = (cond.fieldType === 'float' || cond.fieldType === 'double')
    ? { eq: 'jne', ne: 'je', lt: 'jae', gt: 'jbe', le: 'ja', ge: 'jb' }
    : { eq: 'jne', ne: 'je', lt: 'jge', gt: 'jle', le: 'jg', ge: 'jl' }
  return table[op]
}

function aaAction(act, sym) {
  const kind = act.kind
  const vtype = act.valueType || 'float'
  const value = kind === 'custom-add' ? act.delta : act.value
  if (vtype === 'float' || vtype === 'double') {
    const mov = vtype === 'float' ? 'movss' : 'movsd'
    const add = vtype === 'float' ? 'addss' : 'addsd'
    const minop = vtype === 'float' ? 'minss' : 'minsd'
    const size = vtype === 'float' ? 'dword' : 'qword'
    const out = []
    if (kind === 'custom-add') out.push(`  ${add} xmm0, ${size} ptr [${sym}_val]`)
    else {
      out.push(`  ${mov} xmm0, ${size} ptr [${sym}_val]`)
      if (act.clampMax !== undefined && act.clampMax !== null) {
        out.push(`  ${minop} xmm0, ${size} ptr [${sym}_clamp]`)
      }
    }
    return out
  }
  if (vtype === '4bytes') {
    return [kind === 'custom-add' ? `  add eax, ${ceHex(value || 0)}` : `  mov eax, ${ceHex(value || 0)}`]
  }
  if (vtype === 'byte') {
    return [kind === 'custom-add' ? `  add al, ${ceHex(value || 0)}` : `  mov al, ${ceHex(value || 0)}`]
  }
  if (vtype === '2bytes') {
    return [kind === 'custom-add' ? `  add ax, ${ceHex(value || 0)}` : `  mov ax, ${ceHex(value || 0)}`]
  }
  throw new StubError('E_UNSUPPORTED_TYPE', `action.valueType ${JSON.stringify(vtype)} 不支持`)
}

function aaConst(act, cond, sym) {
  const out = []
  const kind = act.kind
  const vtype = act.valueType || 'float'
  if (vtype === 'float' || vtype === 'double') {
    const directive = vtype === 'float' ? 'dd' : 'dq'
    const cast = vtype === 'float' ? '(float)' : '(double)'
    const value = kind === 'custom-add' ? act.delta : act.value
    out.push(`${sym}_val:`)
    out.push(`  ${directive} ${cast}${pyReprFloat(Number(value))}`)
    if (kind === 'heal' && act.clampMax !== undefined && act.clampMax !== null) {
      out.push(`${sym}_clamp:`)
      out.push(`  ${directive} ${cast}${pyReprFloat(Number(act.clampMax))}`)
    }
  }
  if (cond.fieldType === 'float' || cond.fieldType === 'double') {
    const directive = cond.fieldType === 'float' ? 'dd' : 'dq'
    const cast = cond.fieldType === 'float' ? '(float)' : '(double)'
    out.push(`${sym}_cmp:`)
    out.push(`  ${directive} ${cast}${pyReprFloat(Number(cond.value))}`)
  }
  return out
}

/** CE AutoAssembler 正文（`{PROCESS}` 留待载体定稿）。 */
export function buildAaText(plan) {
  const sym = plan.symbol
  const cond = plan.condition
  const act = plan.action
  const anchor = plan.anchor
  const nops = plan.patchLen - 5
  const lines = []
  lines.push(`// [TF-INJECT] ${plan.name}  id=${plan.featureId}`)
  if (plan.note) lines.push(`// ${String(plan.note).replace(/\n/g, ' ')}`)
  if (plan.preserve === 'none') lines.push('// [UNSAFE] preserveOriginal=none：无条件覆盖，会波及全部实例')
  lines.push('[ENABLE]')
  let anchorSymbol
  if (anchor.type === 'aob') {
    const pattern = String(anchor.aob || '').trim().split(/\s+/).join(' ')
    if (Math.trunc(Number(anchor.aobOffset || 0)) !== 0) {
      throw new StubError('E_BAD_PARAM',
        `aobOffset=${anchor.aobOffset}：AA 注入必须把被改写的指令放在模式开头（CE 的 aobscanmodule 符号即落点）`)
    }
    lines.push(`aobscanmodule(${sym}_base, {PROCESS}, ${pattern})`)
    lines.push(`assert(${sym}_base, ${hexBytes(plan.backupBytes)})`)
    anchorSymbol = `${sym}_base`
  } else {
    const addr = anchor.address || '0'
    lines.push(`// absolute 锚点（仅调试，usable=false）：${addr}`)
    anchorSymbol = String(addr)
  }

  lines.push(`alloc(${sym}_mem, 0x400)`)
  lines.push(`label(${sym}_origin)`)
  lines.push(`label(${sym}_ret)`)
  lines.push(`label(${sym}_merge)`)
  lines.push(`// ---- 命中处：跳到桩（patchLen=${plan.patchLen}，${nops} 个 nop 补齐）----`)
  lines.push(`${anchorSymbol}:`)
  lines.push(`  jmp ${sym}_mem`)
  for (let i = 0; i < nops; i += 1) lines.push('  nop')
  lines.push('// ---- 桩：条件判定 + action 覆盖 + 原指令逐字节重放 ----')
  lines.push(`${sym}_mem:`)
  lines.push('  pushfq')
  for (const ln of aaCompare(cond, sym)) lines.push(ln)
  lines.push(`  ${aaJcc(cond)} ${sym}_merge      // 条件不满足 -> 原样执行`)
  for (const ln of aaAction(act, sym)) lines.push(ln)
  lines.push(`${sym}_merge:`)
  lines.push('  popfq')
  lines.push(`${sym}_origin:`)
  lines.push(`  db ${hexBytes(plan.backupBytes)}        // 原指令逐字节（== inject-report.json backupBytes）`)
  lines.push(`  jmp ${sym}_ret`)
  for (const ln of aaConst(act, cond, sym)) lines.push(ln)
  lines.push(`${sym}_ret:`)
  lines.push(`registersymbol(${anchorSymbol})`)
  lines.push('[DISABLE]')
  lines.push(`${anchorSymbol}:`)
  lines.push(`  db ${hexBytes(plan.backupBytes)}        // 逐字节还原 == backupBytes`)
  lines.push(`unregistersymbol(${anchorSymbol})`)
  lines.push(`dealloc(${sym}_mem)`)
  return `${lines.join('\n')}\n`
}

const CARRIER_MODES = { ct: 'aa-entry', lua: 'autoAssemble', exe: 'vprotect-stub' }

/** 生成期证据（inject-report.json 的正文）。 */
export function buildReport(spec, plans, carriers = ['ct', 'lua', 'exe']) {
  const features = plans.map((p) => p.report())
  const carrierBlock = {}
  for (const name of carriers) {
    carrierBlock[name] = { mode: CARRIER_MODES[name] || name, count: features.length }
  }
  return {
    scanSpecVersion: '1.0',
    capability: 'code-inject',
    ok: true,
    process: { name: spec.processName },
    features,
    carriers: carrierBlock,
    errors: [],
  }
}

/** 归一化 spec → 每条带 inject 的 feature 的桩计划（顺序同 spec）。 */
export function plansForSpec(spec) {
  const plans = []
  const used = new Set()
  for (const f of spec.features) {
    if (!f.inject) continue
    const sym = `TF_CI_${Array.from(String(f.id), (ch) => (/[0-9A-Za-z]/.test(ch) ? ch : '_')).join('')}`
    if (used.has(sym)) throw new StubError('E_BAD_PARAM', `桩符号重复: ${sym}`)
    used.add(sym)
    plans.push(buildStub(f, sym))
  }
  return plans
}
