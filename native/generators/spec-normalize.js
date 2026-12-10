/**
 * 归一化 spec（native 版，与 `trainer-factory/tools/spec.py:normalize_spec` 对齐）。
 *
 * 只做**生成需要的**归一化：默认值、strip、寄存器小写、aob 空格归一、ilen 预算、
 * 热键 VK 表、inject 默认值。校验不在本模块：调用方传进来的 spec 视为已通过
 * （native 侧的 validate 由 t63 的 spec-check 模块覆盖）。
 */

const KEY_VK = {
  ctrl: 17, control: 17, shift: 16, alt: 18, menu: 18,
  space: 32, esc: 27, escape: 27, tab: 9,
  enter: 13, return: 13, backspace: 8,
  insert: 45, delete: 46, home: 36, end: 35,
  pageup: 33, pgup: 33, pagedown: 34, pgdn: 34,
  up: 38, down: 40, left: 37, right: 39,
  pause: 19, capslock: 20, numlock: 144, scrolllock: 145,
  printscreen: 44,
}
for (let i = 1; i <= 12; i += 1) KEY_VK[`f${i}`] = 111 + i
for (let i = 0; i < 10; i += 1) KEY_VK[`numpad${i}`] = 96 + i
Object.assign(KEY_VK, {
  numpadadd: 107, numpadsubtract: 109, numpadmultiply: 106, numpaddivide: 111, numpaddecimal: 110,
})

export function parseHotkey(text) {
  const parts = String(text).split('+').map((p) => p.trim())
  if (parts.length === 0 || parts.some((p) => p === '')) {
    throw new Error('热键不能为空段（如 \'Ctrl++\' 写法不支持）')
  }
  const keys = []
  for (const p of parts) {
    const low = p.toLowerCase()
    if (KEY_VK[low] !== undefined) keys.push(KEY_VK[low])
    else if (p.length === 1 && /[A-Za-z]/.test(p)) keys.push(p.toUpperCase().charCodeAt(0))
    else if (p.length === 1 && /[0-9]/.test(p)) keys.push(p.charCodeAt(0))
    else throw new Error(`未知按键 ${JSON.stringify(p)}`)
  }
  if (keys.length > 5) throw new Error(`CE 热键最多 5 个键，当前 ${keys.length} 个`)
  return keys
}

/** `AobInstrLen = 首个 ?? 下标 + 4`。 */
export function aobInstrLen(pattern) {
  const tokens = String(pattern).trim().split(/\s+/)
  const k = tokens.findIndex((t) => t.includes('?'))
  if (k < 0) throw new Error('模式不含 ?? 通配')
  if (k === 0) throw new Error('首个 ?? 不能在第 0 字节（须有固定指令前缀）')
  if (k + 4 > tokens.length) throw new Error('首个 ?? 之后的 4 字节 disp32 须都在模式内')
  return k + 4
}

const squash = (text) => String(text).trim().split(/\s+/).join(' ')

function normalizeSource(src) {
  const out = { type: src.type }
  if (src.type === 'aob' || (src.type === 'pointer' && src.aob)) {
    out.aob = squash(src.aob)
    out.aobOffset = Number(src.aobOffset || 0)
    out.aobResult = src.aobResult || 'address'
    if (out.aobResult !== 'address') out.ilen = aobInstrLen(out.aob)
  }
  if (src.type === 'pointer') {
    out.pointer = (src.pointer || []).map((x) => Math.trunc(Number(x)))
    if (typeof src.base === 'string' && src.base.trim() !== '') out.base = src.base.trim()
    /* 指针路径末级的字段偏移（CE 里最后一项 offsets 携带的那个 +0xNN）：
       runtime 在逐级解引用**之后**再加它，等价 CETable 的 [base+off,…]+fieldOffset。 */
    if (src.fieldOffset !== undefined && src.fieldOffset !== null) {
      out.fieldOffset = Math.trunc(Number(src.fieldOffset))
    }
  }
  if (src.type === 'absolute') out.address = String(src.address).trim()
  return out
}

function normalizeInject(inj) {
  const anchorIn = inj.anchor || {}
  const anchor = { type: anchorIn.type, resolved: null, resolvedAt: 'runtime' }
  if (anchor.type === 'aob') {
    anchor.aob = squash(anchorIn.aob || '')
    anchor.aobOffset = 0
  } else {
    anchor.address = String(anchorIn.address).trim()
  }

  const condIn = inj.condition || {}
  const cond = { kind: condIn.kind }
  if (cond.kind === 'field-compare') {
    Object.assign(cond, {
      baseRegister: String(condIn.baseRegister).trim().toLowerCase(),
      fieldOffset: Math.trunc(Number(condIn.fieldOffset)),
      fieldType: condIn.fieldType,
      op: condIn.op,
      value: condIn.value,
    })
  } else {
    cond.selfChain = (condIn.selfChain || []).map((c) => ({
      base: String(c.base).trim(),
      pointer: (c.pointer || []).map((x) => Math.trunc(Number(x))),
    }))
  }

  const actIn = inj.action || {}
  const act = { kind: actIn.kind }
  if (act.kind === 'heal' || act.kind === 'one-hit-kill') {
    act.valueType = actIn.valueType
    act.value = actIn.value
    if (actIn.clampMax !== undefined && actIn.clampMax !== null) act.clampMax = actIn.clampMax
  } else {
    act.valueType = actIn.valueType || 'float'
    act.delta = actIn.delta
  }

  const out = {
    anchor,
    patchLen: Math.trunc(Number(inj.patchLen === undefined ? 5 : inj.patchLen)),
    originalBytes: squash(inj.originalBytes).toUpperCase(),
    condition: cond,
    action: act,
    preserveOriginal: inj.preserveOriginal === undefined ? 'strict' : inj.preserveOriginal,
    autoEnable: Boolean(inj.autoEnable === true),
  }
  if (inj.note !== undefined && inj.note !== null) out.note = String(inj.note).trim()
  return out
}

/** 已校验的 spec → 生成器使用的归一化 spec。 */
export function normalizeSpec(data, sourceFile = '') {
  const stIn = data.settings || {}
  const settings = {
    autoAttach: stIn.autoAttach === undefined ? true : stIn.autoAttach,
    topmost: stIn.topmost === undefined ? true : stIn.topmost,
    lockPollMs: stIn.lockPollMs === undefined ? 200 : stIn.lockPollMs,
  }
  const groups = (data.groups || []).map((g) => ({ id: g.id, label: String(g.label).trim() }))
  const features = (data.features || []).map((f) => {
    const item = {
      id: f.id,
      name: String(f.name).trim(),
      group: f.group,
      source: normalizeSource(f.source),
      valueType: f.valueType,
      value: f.value,
      hotkeyAction: f.hotkeyAction || 'toggle',
      lock: Boolean(f.lock === true),
    }
    const hk = f.hotkey
    if (typeof hk === 'string' && hk.trim() !== '') {
      item.hotkey = hk.trim()
      item.hotkeyKeys = parseHotkey(hk)
    } else {
      item.hotkey = null
      item.hotkeyKeys = null
    }
    if (f.description !== undefined && f.description !== null) item.description = String(f.description).trim()
    /* 关卡闸门：只有该标题的窗口存在时才写（多关卡训练器必备，避免写进上一关的旧对象） */
    if (typeof f.gateWindow === 'string' && f.gateWindow.trim() !== '') {
      item.gateWindow = f.gateWindow.trim()
    }
    /* 代码补丁（CE 的"替换成空指令"）：address 支持 "Module+0x…" */
    if (f.patchBytes && (f.patchAddress || f.patchAob)) {
      if (typeof f.patchAddress === 'string' && f.patchAddress.trim() !== '') {
        item.patchAddress = f.patchAddress.trim()
      }
      item.patchBytes = String(f.patchBytes).replace(/\s+/g, '').toUpperCase()
      if (f.patchOriginal) item.patchOriginal = String(f.patchOriginal).replace(/\s+/g, '').toUpperCase()
      if (f.patchAob) {
        item.patchAob = String(f.patchAob).trim().split(/\s+/).join(' ').toUpperCase()
        item.patchAobOffset = Math.trunc(Number(f.patchAobOffset || 0))
      }
    }
    if (f.inject !== undefined && f.inject !== null) item.inject = normalizeInject(f.inject)
    return item
  })
  const spec = {
    specVersion: data.specVersion,
    trainerName: String(data.trainerName).trim(),
    processName: String(data.processName).trim(),
    settings,
    groups,
    features,
    sourceFile,
  }
  if (data.description !== undefined && data.description !== null) {
    spec.description = String(data.description).trim()
  }
  return spec
}
