/**
 * spec → CE 单文件 Lua 脚本（native 版，与 `trainer-factory/generators/lua/generator.py`
 * 逐字节一致）。静态运行时取自 `trainer-factory/generators/lua/templates/runtime.lua`（同一份
 * 文件，避免两份模板漂移），因此本模块只负责数据段。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { plansForSpec } from '../inject.js'
import { hexBytes } from './pyfmt.js'
import { ceNormalizeAddress } from './radix.js'
import { valueForType } from './pyfmt.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORKSPACE = path.resolve(HERE, '..', '..', '..')
export const RUNTIME_TEMPLATE = path.join(
  WORKSPACE, 'trainer-factory', 'generators', 'lua', 'templates', 'runtime.lua')
const TEMPLATE_REL = path.join('trainer-factory', 'generators', 'lua', 'templates', 'runtime.lua')

/** Lua 单引号字符串字面量（与 ct 版同一语义）。 */
export function luaString(text) {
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

function luaValue(value, valueType) {
  const text = valueForType(value, valueType)
  return valueType === 'float' || valueType === 'double' ? text : text
}

export function luaNumber(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : valueForType(value, 'float')
  return luaString(String(value))
}

function injectText(plan, processName) {
  let desc = `[INJ] ${plan.name}`
  if (plan.preserve === 'none') desc = `[UNSAFE] ${desc}`
  const aa = plan.aaText().split('{PROCESS}').join(processName)
  const lines = ['      inject = {']
  lines.push(`        name = ${luaString(desc)},`)
  lines.push(`        autoEnable = ${plan.autoEnable ? 'true' : 'false'},`)
  lines.push(`        patchLen = ${plan.patchLen},`)
  lines.push(`        preserveOriginal = ${luaString(plan.preserve)},`)
  lines.push(`        backupBytes = ${luaString(hexBytes(plan.backupBytes))},`)
  lines.push(`        stubBytes = ${luaString(hexBytes(plan.stubBytes))},`)
  lines.push(`        aa = [[${aa}]],`)
  lines.push('      },')
  return lines.join('\n')
}

function featureText(f, plan, processName) {
  const lines = ['    {']
  lines.push(`      id = ${luaString(f.id)},`)
  lines.push(`      name = ${luaString(f.name)},`)
  lines.push(`      group = ${luaString(f.group)},`)
  const src = f.source
  const srcParts = [`type = ${luaString(src.type)}`]
  if (src.aob !== undefined) {
    srcParts.push(`aob = ${luaString(src.aob)}`)
    srcParts.push(`aobOffset = ${src.aobOffset}`)
    srcParts.push(`aobResult = ${luaString(src.aobResult)}`)
    if (src.aobResult !== 'address') srcParts.push(`ilen = ${src.ilen}`)
  }
  if (src.base !== undefined) srcParts.push(`base = ${luaString(ceNormalizeAddress(src.base))}`)
  if (src.pointer !== undefined) {
    srcParts.push(`pointer = { ${src.pointer.map((x) => String(Math.trunc(Number(x)))).join(', ')} }`)
  }
  if (src.address !== undefined) srcParts.push(`address = ${luaString(ceNormalizeAddress(src.address))}`)
  lines.push(`      source = { ${srcParts.join(', ')} },`)
  lines.push(`      valueType = ${luaString(f.valueType)},`)
  lines.push(`      value = ${luaValue(f.value, f.valueType)},`)
  if (f.hotkeyKeys && f.hotkeyKeys.length > 0) {
    lines.push(`      hotkey = { ${f.hotkeyKeys.join(', ')} },`)
  }
  lines.push(`      hotkeyAction = ${luaString(f.hotkeyAction)},`)
  lines.push(`      lock = ${f.lock ? 'true' : 'false'},`)
  if (f.description !== undefined) lines.push(`      description = ${luaString(f.description)},`)
  if (plan) lines.push(injectText(plan, processName))
  lines.push('    },')
  return lines.join('\n')
}

/** 归一化 spec → `local SPEC = { … }` 数据段。 */
export function specToLuaData(spec) {
  const srcName = spec.sourceFile || '(内存)'
  const lines = []
  lines.push(`-- ${'='.repeat(77)}`)
  lines.push(`-- Trainer Factory 生成的 CE Lua 脚本 | spec: ${srcName}`)
  lines.push(`-- trainer: ${spec.trainerName} | process: ${spec.processName} | specVersion ${spec.specVersion}`)
  lines.push("-- 用法: CE -> Memory View 窗口菜单 'Lua Engine' -> 粘贴执行；")
  lines.push('--       或拷入 <CE>\\autorun\\ 随 CE 启动（用户级操作，需显式确认）。')
  lines.push('-- 幂等: 重复执行会先清理上一轮 [TF] 前缀条目与热键再重建。')
  lines.push(`-- ${'='.repeat(77)}`)
  lines.push('')
  lines.push('local SPEC = {')
  lines.push(`  specVersion = ${luaString(spec.specVersion)},`)
  lines.push(`  trainerName = ${luaString(spec.trainerName)},`)
  lines.push(`  processName = ${luaString(spec.processName)},`)
  if (spec.description !== undefined) lines.push(`  description = ${luaString(spec.description)},`)
  const st = spec.settings
  lines.push(`  settings = { autoAttach = ${st.autoAttach ? 'true' : 'false'}, `
    + `topmost = ${st.topmost ? 'true' : 'false'}, lockPollMs = ${st.lockPollMs} },`)
  lines.push('  groups = {')
  for (const g of spec.groups) {
    lines.push(`    { id = ${luaString(g.id)}, label = ${luaString(g.label)} },`)
  }
  lines.push('  },')
  lines.push('  features = {')
  const plans = new Map(plansForSpec(spec).map((p) => [p.featureId, p]))
  for (const f of spec.features) {
    lines.push(featureText(f, plans.get(f.id), spec.processName))
  }
  lines.push('  },')
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

/** Candidate runtime.lua paths in order: caller-provided engineDir, DSH_HOME, ~/.dsh, legacy workspace. */
function templateCandidates(explicitPath) {
  const list = []
  if (typeof explicitPath === 'string' && explicitPath !== '') list.push(explicitPath)
  const dshHome = process.env.DSH_HOME
  if (typeof dshHome === 'string' && dshHome.trim() !== '') list.push(path.join(dshHome.trim(), TEMPLATE_REL))
  list.push(path.join(os.homedir(), '.dsh', TEMPLATE_REL))
  list.push(RUNTIME_TEMPLATE)
  return list
}

export function loadTemplate(explicitPath) {
  const candidates = templateCandidates(explicitPath)
  for (const candidate of candidates) {
    try {
      return fs.readFileSync(candidate, 'utf8')
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }
  }
  throw new Error(`runtime template not found (tried: ${candidates.join('; ')})`)
}

/** 归一化 spec → 完整单文件 .lua 文本。 */
export function generateLua(spec, options = {}) {
  return specToLuaData(spec) + loadTemplate(options.templatePath)
}
