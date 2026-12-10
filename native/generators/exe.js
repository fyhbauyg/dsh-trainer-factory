/**
 * EXE 产物（native 版）—— **方案 A**：预编译通用训练器 + 运行期只写配置节。
 *
 * 1. `native/assets/trainer-template.exe` 是**构建期**用 csc 编译一次的运行时配置版模板
 *    （源码 `native/assets/src/TrainerTemplateRuntime.cs`，见 `build-template.ps1`）；
 *    exe 里没有烧任何 spec 字符串，启动时读同目录同名 `<stem>.tfcfg`。
 * 2. 生成期只做两件事：写 `<out>/<stem>.tfcfg`（= `normalizeSpec()` 的 JSON），
 *    把模板**拷贝**成 `<out>/<stem>.exe`。运行期零编译、零外部进程。
 * 3. 与 python 版 exe 不追求字节相同：等价口径是 `.tfcfg` 逐字节 + 行为对齐。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { stringifyPy } from '../structdiff.js'
import { normalizeSpec } from './spec-normalize.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const TEMPLATE_PATH = path.join(HERE, '..', 'assets', 'trainer-template.exe')

export function templatePresent(templatePath = TEMPLATE_PATH) {
  try {
    return fs.statSync(templatePath).isFile()
  } catch {
    return false
  }
}

/** 归一化 spec → `.tfcfg` 文本（JSON，缩进 2，键顺序同 python 版）。 */
export function buildTfcfg(spec) {
  return `${stringifyPy(spec)}\n`
}

/**
 * 生成 EXE 组件（成功路径）。
 *
 * @returns {{ok: boolean, tfcfg: string, exe: string, templateSha256: string}}
 */
export function generateExe(rawSpec, outDir, stem, options = {}) {
  const templatePath = options.templatePath || TEMPLATE_PATH
  if (!templatePresent(templatePath)) {
    // 模板是构建期入库资产；缺了就是仓库不完整，不是“未实现”，所以这里是硬错误。
    throw new Error(`EXE 模板缺失：${templatePath}（先跑 native/assets/build-template.ps1 构建一次）`)
  }
  const spec = options.normalized ? rawSpec : normalizeSpec(rawSpec, rawSpec.sourceFile || '')
  fs.mkdirSync(outDir, { recursive: true })

  const tfcfgText = buildTfcfg(spec)
  const tfcfgPath = path.join(outDir, `${stem}.tfcfg`)
  fs.writeFileSync(tfcfgPath, tfcfgText, 'utf8')

  const exePath = path.join(outDir, `${stem}.exe`)
  fs.copyFileSync(templatePath, exePath)

  return {
    ok: true,
    tfcfg: tfcfgPath,
    exe: exePath,
    templateSha256: options.templateSha256 || '',
    tfcfgBytes: Buffer.byteLength(tfcfgText, 'utf8'),
  }
}
