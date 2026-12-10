/**
 * spec → CE Cheat Table XML（native 版，与 `trainer-factory/generators/ct/generator.py`
 * 逐字节一致）。依赖：spec-normalize / radix / inject / xml。
 */

import { plansForSpec } from '../inject.js'
import { ceNormalizeAddress, ceOffsetText } from './radix.js'
import { valueForType } from './pyfmt.js'
import { element, subelement, tostring } from './xml.js'

const INJECT_VAR_TYPE = 'Auto Assembler Script'
const CT_TABLE_VERSION = '45'
const HOTKEY_ACTION_TEXT = { toggle: 'Toggle Activation', set: 'Set Value' }

export const VALUE_TYPE_CT = {
  byte: 'Byte',
  '2bytes': '2 Bytes',
  '4bytes': '4 Bytes',
  '8bytes': '8 Bytes',
  float: 'Float',
  double: 'Double',
}

export function isAobSource(src) {
  return src.type === 'aob' || (src.type === 'pointer' && Boolean(src.aob))
}

/** Lua 单引号字符串字面量。 */
export function luaQuote(text) {
  let out = ''
  for (const ch of String(text)) {
    if (ch === '\\') out += '\\\\'
    else if (ch === "'") out += "\\'"
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else out += ch
  }
  return `'${out}'`
}

function injectDesc(plan) {
  const text = `[INJ] ${plan.name}`
  return plan.preserve === 'none' ? `[UNSAFE] ${text}` : text
}

export function injectAaText(plan, processName) {
  return plan.aaText().split('{PROCESS}').join(processName)
}

function scriptHeader(spec) {
  const srcName = spec.sourceFile || '(内存)'
  return [
    `-- ${'='.repeat(77)}`,
    `-- Trainer Factory 表级脚本 | spec: ${srcName} | trainer: ${spec.trainerName}`,
    `-- 作用: ① 附加 ${spec.processName} ② AOB 扫描并回填条目 <Address> ③ 写默认值`
      + ' ④ lock=true 默认锁定',
    '-- 依据: docs/tech-notes.md §2.7/§2.8/§2.9；CE 打开本表会询问是否运行'
      + '（LuaScriptAction，允许一次即可）。',
    `-- ${'='.repeat(77)}`,
  ]
}

function entryLine(feature, ctId) {
  const src = feature.source
  const kind = isAobSource(src) ? 'aob' : 'native'
  const parts = [
    `id = ${ctId}`,
    `name = ${luaQuote(feature.name)}`,
    `kind = '${kind}'`,
  ]
  if (kind === 'aob') {
    parts.push(`aob = ${luaQuote(src.aob)}`)
    parts.push(`off = ${src.aobOffset}`)
    parts.push(`result = ${luaQuote(src.aobResult)}`)
    if (src.aobResult !== 'address') parts.push(`ilen = ${src.ilen}`)
  }
  parts.push(`value = ${luaQuote(valueForType(feature.value, feature.valueType))}`)
  parts.push(`lock = ${feature.lock ? 'true' : 'false'}`)
  return `  { ${parts.join(', ')} },`
}

const SCRIPT_TAIL = String.raw`local function tf_arm_inject()
  for _, e in ipairs(TF_INJECT) do
    if e.auto then
      local mr = tf_get(e.id, e.name)
      if mr ~= nil then mr.Active = true end   -- 勾选 = autoAssemble
    end
  end
end

-- 运行令牌：重复打开/运行本表时，旧的等待定时链自动失效
local TF_RUN = (_TF_CT_RUN or 0) + 1
_TF_CT_RUN = TF_RUN

local function tf_get(id, name)
  local ok, mr = pcall(function() return AddressList.getMemoryRecordByID(id) end)
  if ok and mr ~= nil then return mr end
  ok, mr = pcall(function() return AddressList.getMemoryRecordByDescription(name) end)
  if ok and mr ~= nil then return mr end
  return nil
end

-- AOB 解析：三产出物统一公式（generators/exe/README.md §AOB 解析规则）
--   instrLen = 首个 ?? 下标 + 4；disp32 读取位置 = instr + instrLen - 4；
--   target = instr + instrLen + sext32(disp32)；多命中取地址最小者。
local function tf_aob(pattern, off, kind, ilen)
  local list = AOBScan(pattern)
  if list == nil then return nil, 'aob-not-found' end
  local count = list.Count
  if count == 0 then list.destroy() return nil, 'aob-not-found' end
  local best = nil
  for i = 0, count - 1 do
    local v = tonumber(list.getString(i), 16)
    if v ~= nil and (best == nil or v < best) then best = v end
  end
  list.destroy()
  if best == nil then return nil, 'aob-parse-failed' end
  if count > 1 then
    print(string.format('[TF] aob 命中 %d 处，取最小地址 0x%X: %s',
                        count, best, pattern))
  end
  local instr = best + off
  if kind == 'rip-relative' or kind == 'call-target' then
    if ilen == nil then return nil, 'missing-instr-len' end
    local disp = signExtend(readInteger(instr + ilen - 4), 31)
    return instr + ilen + disp
  end
  return instr
end

local function tf_attach()
  local pid = getProcessIDFromProcessName(TF_PROCESS)
  if pid == nil or pid == 0 then return false end
  if getOpenedProcessID() ~= pid then openProcess(pid) end
  return getOpenedProcessID() == pid
end

local function tf_apply(e, need_aob)
  local mr = tf_get(e.id, e.name)
  if mr == nil then return 'record-not-found' end
  if need_aob then
    local addr, aerr = tf_aob(e.aob, e.off, e.result, e.ilen)
    if addr == nil then return aerr or 'aob-not-found' end
    mr.Address = string.format('0x%X', math.floor(addr))
  end
  mr.Value = e.value
  if e.lock then mr.Active = true end
  return nil
end

local function tf_apply_all()
  local failed = {}
  for _, e in ipairs(TF_ENTRIES) do
    local ok, err = pcall(tf_apply, e, e.kind == 'aob')
    if not ok then
      failed[#failed + 1] = e.id .. '(' .. e.name .. '):' .. tostring(err)
    elseif err ~= nil then
      failed[#failed + 1] = e.id .. '(' .. e.name .. '):' .. err
    end
  end
  if #failed > 0 then
    showMessage('[TF] 以下条目未就绪: ' .. table.concat(failed, ', '))
  end
  tf_arm_inject()
end

local function tf_wait(retries)
  if retries <= 0 then
    showMessage('[TF] 等待进程超时: ' .. TF_PROCESS .. '（启动进程后重新打开本表）')
    return
  end
  createTimer(2000, function()
    if TF_RUN ~= _TF_CT_RUN then return end
    if tf_attach() then
      tf_apply_all()   -- 晚附加：补写全部条目（原生 + AOB）的默认值与锁定
    else
      tf_wait(retries - 1)
    end
  end)
end

-- main: 附加成功后统一应用全部条目（原生 + AOB）。附加前不写任何内存，
-- 避免向错误进程写值/锁定（requirements 语义规则 4）；进程晚启动由
-- tf_wait 等待链在附加成功后补写默认值与锁定（与 .lua 路线先附加后构建一致）。
if tf_attach() then
  tf_apply_all()
else
  if TF_AUTO_ATTACH then
    pcall(function() getAutoAttachList().add(TF_PROCESS) end)
  end
  showMessage('[TF] 未找到进程 ' .. TF_PROCESS .. '，2 秒后自动重试（最多 '
              .. TF_WAIT_MAX .. ' 次）…')
  tf_wait(TF_WAIT_MAX)
end`

function buildLuaScript(spec, idMap, plans) {
  const lines = []
  lines.push(...scriptHeader(spec))
  lines.push(`local TF_PROCESS = ${luaQuote(spec.processName)}`)
  lines.push(`local TF_AUTO_ATTACH = ${spec.settings.autoAttach ? 'true' : 'false'}`)
  lines.push('local TF_WAIT_MAX = 60')
  lines.push('local TF_ENTRIES = {')
  for (const f of spec.features) {
    if (plans.has(f.id)) continue
    lines.push(entryLine(f, idMap.get(f.id)))
  }
  lines.push('}')
  lines.push('')
  lines.push('-- code-inject 条目：AA 脚本承载，只做「加载后按 autoEnable 勾选」，')
  lines.push('-- 绝不在表级脚本里执行 autoAssemble（双重注入风险，SCAN-SPEC §4.5.1）')
  lines.push('local TF_INJECT = {')
  for (const f of spec.features) {
    const plan = plans.get(f.id)
    if (!plan) continue
    lines.push(`  { id = ${idMap.get(f.id)}, name = ${luaQuote(injectDesc(plan))}, `
      + `auto = ${plan.autoEnable ? 'true' : 'false'} },`)
  }
  lines.push('}')
  lines.push('')
  lines.push(SCRIPT_TAIL)
  return `${lines.join('\n')}\n`
}

export function ceQuoteDesc(text) {
  return `"${text}"`
}

/** 归一化 spec → .ct 文本（UTF-8，含 XML 声明）。 */
export function generateCt(spec) {
  let next = 1
  const takeId = () => next++

  const plans = new Map(plansForSpec(spec).map((p) => [p.featureId, p]))
  const root = element('CheatTable', { CheatEngineTableVersion: CT_TABLE_VERSION })
  const topEntries = subelement(root, 'CheatEntries')
  const idMap = new Map()

  for (const g of spec.groups) {
    const ge = subelement(topEntries, 'CheatEntry')
    subelement(ge, 'ID', {}, String(takeId()))
    subelement(ge, 'Description', {}, ceQuoteDesc(g.label))
    subelement(ge, 'Options', { moHideChildren: '1' })
    subelement(ge, 'GroupHeader', {}, '1')
    const children = subelement(ge, 'CheatEntries')
    for (const f of spec.features) {
      if (f.group !== g.id) continue
      const plan = plans.get(f.id)
      if (plan) {
        const fe = subelement(children, 'CheatEntry')
        const ctId = takeId()
        idMap.set(f.id, ctId)
        subelement(fe, 'ID', {}, String(ctId))
        subelement(fe, 'Description', {}, ceQuoteDesc(injectDesc(plan)))
        subelement(fe, 'VariableType', {}, INJECT_VAR_TYPE)
        subelement(fe, 'AssemblerScript', {}, injectAaText(plan, spec.processName))
        if (f.hotkeyKeys && f.hotkeyKeys.length > 0) {
          const hkWrap = subelement(fe, 'Hotkeys')
          const hk = subelement(hkWrap, 'Hotkey')
          subelement(hk, 'Action', {}, 'Toggle Activation')
          const keysEl = subelement(hk, 'Keys')
          for (const vk of f.hotkeyKeys) subelement(keysEl, 'Key', {}, String(vk))
          subelement(hk, 'Description', {}, injectDesc(plan))
        }
        continue
      }
      const src = f.source
      const fe = subelement(children, 'CheatEntry')
      const ctId = takeId()
      idMap.set(f.id, ctId)
      subelement(fe, 'ID', {}, String(ctId))
      subelement(fe, 'Description', {}, ceQuoteDesc(f.name))
      subelement(fe, 'VariableType', {}, VALUE_TYPE_CT[f.valueType])
      let address
      if (src.type === 'absolute') address = ceNormalizeAddress(src.address)
      else if (src.type === 'pointer' && !isAobSource(src)) address = ceNormalizeAddress(src.base)
      else address = '0'
      subelement(fe, 'Address', {}, address)
      if (src.type === 'pointer') {
        const offsets = subelement(fe, 'Offsets')
        for (const off of [...src.pointer].reverse()) {
          subelement(offsets, 'Offset', {}, ceOffsetText(off))
        }
      }
      if (f.hotkeyKeys && f.hotkeyKeys.length > 0) {
        const hkWrap = subelement(fe, 'Hotkeys')
        const hk = subelement(hkWrap, 'Hotkey')
        subelement(hk, 'Action', {}, HOTKEY_ACTION_TEXT[f.hotkeyAction])
        const keysEl = subelement(hk, 'Keys')
        for (const vk of f.hotkeyKeys) subelement(keysEl, 'Key', {}, String(vk))
        if (f.hotkeyAction === 'set') subelement(hk, 'Value', {}, valueForType(f.value, f.valueType))
        subelement(hk, 'Description', {}, f.name)
      }
    }
  }

  subelement(root, 'LuaScript', {}, buildLuaScript(spec, idMap, plans))
  const body = tostring(root)
  return `<?xml version="1.0" encoding="utf-8"?>\n${body}\n`
}
