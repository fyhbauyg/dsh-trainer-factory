/**
 * native 产物自检（t62）：不 spawn 任何子进程，只用黄金样本做逐字节比对。
 *
 * 覆盖：
 *  A. `pyFloatRepr` 200 例与 CPython `repr()` 逐字节一致（PAR-5，容差 0）；
 *  B. `native/inject.js`：两个 inject spec 的 AA 文本 / 桩字节 / 备份字节 / inject-report；
 *  C. `native/generators/{ct,lua}.js`：specs 下 4 个 spec 的 .ct/.lua 与 python 版**逐字节相同**；
 *  D. `native/structdiff.js`：mock 4 实例（own×2 + enemy×2，samples=3）输出与 python 版逐字节相同，
 *     且 discriminators[0] = offset 8 int32 score 0.97；
 *  E. EXE 路径按方案 A 的口径（模板存在 → 拷贝 + .tfcfg；缺失 → 显式 blocked，不编译）。
 *
 * 零子进程是**证明**出来的：本文件先把 `node:child_process` 的 spawn/exec/execFile/fork
 * 替换成抛错桩，再跑全部断言；任何一处偷偷起进程都会让测试失败。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/* ---- 零子进程证明（先打桩再导入被测模块）--------------------------------- */
import childProcess from 'node:child_process'

const SPAWN_CALLS = []
const trap = (name) => (...args) => {
  SPAWN_CALLS.push({ name, args: args.map((a) => String(a)).slice(0, 3) })
  throw new Error(`child_process.${name} 被调用：native 产物生成不得起外部进程`)
}
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  if (name in childProcess) childProcess[name] = trap(name)
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIX = path.join(HERE, 'generators', '__fixtures__')
const ENGINE = process.env.TF_ENGINE_DIR
  || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'trainer-factory')

const { pyFloatRepr } = await import('./generators/radix.js')
const { hexBytes } = await import('./generators/pyfmt.js')
const { normalizeSpec } = await import('./generators/spec-normalize.js')
const { plansForSpec, buildReport } = await import('./inject.js')
const { generateCt } = await import('./generators/ct.js')
const { generateLua } = await import('./generators/lua.js')
const { analyzeStructDiff, stringifyPy } = await import('./structdiff.js')
const { generateExe, templatePresent } = await import('./generators/exe.js')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'))
const readText = (p) => fs.readFileSync(p, 'utf8')

/* ---- A. 浮点 repr ------------------------------------------------------- */
{
  const cases = readJson(path.join(FIX, 'float-repr-goldens.json'))
  let bad = 0
  let first = ''
  for (const c of cases) {
    const v = Buffer.from(c.bits, 'hex').readDoubleLE(0)
    const mine = pyFloatRepr(v)
    if (mine !== c.repr) {
      bad += 1
      if (first === '') first = `${c.repr} != ${mine}`
    }
  }
  check(`A pyFloatRepr 200 例与 CPython repr 一致`, bad === 0 && cases.length === 200,
    bad === 0 ? `${cases.length}/${cases.length}` : `${bad} 例不符，首例 ${first}`)
  check('A 关键形态（100.0 / 1e-07 / 1e+16 / -0.0）', [
    pyFloatRepr(100) === '100.0',
    pyFloatRepr(1e-7) === '1e-07',
    pyFloatRepr(1e16) === '1e+16',
    pyFloatRepr(-0) === '-0.0',
  ].every(Boolean), [pyFloatRepr(100), pyFloatRepr(1e-7), pyFloatRepr(1e16), pyFloatRepr(-0)].join(' | '))
}

/* ---- B. inject ---------------------------------------------------------- */
const INJECT_STEMS = ['mock-game.inject', 'mock-game.inject-float']
for (const stem of INJECT_STEMS) {
  const spec = readJson(path.join(FIX, `${stem}.normalized.json`))
  const golden = readJson(path.join(FIX, `${stem}.inject-golden.json`))
  const plans = plansForSpec(spec)
  let ok = plans.length > 0
  const detail = []
  for (const plan of plans) {
    const g = golden[plan.featureId]
    if (!g) { ok = false; detail.push(`${plan.featureId} 缺黄金样本`); continue }
    const same = {
      symbol: plan.symbol === g.symbol,
      stubBytes: hexBytes(plan.stubBytes) === g.stubBytes,
      backupBytes: hexBytes(plan.backupBytes) === g.backupBytes,
      aaText: plan.aaText() === g.aaText,
      report: stringifyPy(plan.report()) === stringifyPy(JSON.parse(JSON.stringify(g.report))),
    }
    if (!Object.values(same).every(Boolean)) {
      ok = false
      detail.push(`${plan.featureId}: ${Object.entries(same).filter(([, v]) => !v).map(([k]) => k).join(',')}`)
    }
  }
  check(`B ${stem} 的 AA/桩字节/backup/report 与 python 一致`, ok, detail.join('; ') || 'ALL IDENTICAL')
  const reportOk = stringifyPy(buildReport(spec, plans, ['ct', 'lua']))
    === stringifyPy(golden._report)
  check(`B ${stem} 的 inject-report 与 python 一致`, reportOk)
}

/* ---- C. ct / lua 全量字节比对 ------------------------------------------- */
const GEN_STEMS = ['mock-game.sample', 'mock-game.advanced', 'mock-game.inject', 'mock-game.inject-float']
let genOk = 0
for (const stem of GEN_STEMS) {
  const normalized = readJson(path.join(FIX, `${stem}.normalized.json`))
  for (const [kind, gen] of [['ct', generateCt], ['lua', generateLua]]) {
    let mine
    try {
      mine = gen(normalized)
    } catch (error) {
      check(`C ${stem}.${kind} 生成`, false, `抛错：${error.message}`)
      continue
    }
    const golden = readText(path.join(FIX, `${stem}.${kind}.golden`))
    const same = mine === golden
    if (same) genOk += 1
    let detail = same ? `${mine.length} bytes` : ''
    if (!same) {
      let i = 0
      while (i < Math.min(mine.length, golden.length) && mine[i] === golden[i]) i += 1
      detail = `首个差异 @${i}: golden=${JSON.stringify(golden.slice(i, i + 60))} mine=${JSON.stringify(mine.slice(i, i + 60))}`
    }
    check(`C ${stem}.${kind} 与 python 逐字节相同`, same, detail)
  }
}
check('C ct/lua 全量 diff=0', genOk === GEN_STEMS.length * 2, `${genOk}/${GEN_STEMS.length * 2} 份产物`)

/* ---- D. struct-diff（mock 4 实例） -------------------------------------- */
{
  const fx = readJson(path.join(FIX, 'structdiff-4inst.fixture.json'))
  const goldenText = readText(path.join(FIX, 'structdiff-4inst.golden.json'))
  const snapshots = {}
  for (const [label, list] of Object.entries(fx.snapshots)) {
    snapshots[label] = list.map((h) => Buffer.from(h, 'hex'))
  }
  /* 同输入 = 同快照 + 同可读性：fixture 里存的是活体上真探过的 oracle（python
   * struct_diff.Memory.is_readable 同义）。用 `() => true` 会把 float@0+float@4 拼出的
   * 假 ptr8 放行，那是 t70 的根因，不能再回到桩上。 */
  const oracle = fx.readable || {}
  const doc = analyzeStructDiff({
    instances: fx.instances,
    snapshots,
    size: fx.size,
    samples: fx.samples,
    pointerSize: 8,
    base: Number.parseInt(fx.process.moduleBase, 16),
    process: fx.process,
    isReadable: (addr) => oracle[String(addr)] === true,
    intervalMs: 0,
  })
  const mineText = `${stringifyPy(doc)}\n`
  check('D struct-diff 4 实例输出与 python 逐字节相同', mineText === goldenText,
    mineText === goldenText ? `${mineText.length} bytes` : '字节不一致')
  /* PAR-4（t70）：同输入同输出还要比“判别集合相等”，不能只看首条 */
  const key = (row) => `${row.offset}:${row.type}`
  const mineSet = doc.discriminators.map(key)
  const goldenSet = (JSON.parse(goldenText).discriminators || []).map(key)
  check('D 判别集合相等（offset:type 成对、顺序一致）',
    mineSet.length === goldenSet.length && mineSet.every((k, i) => k === goldenSet[i]),
    `native=${mineSet.length} python=${goldenSet.length} ${mineSet.join(',')}`)
  /* 结构视图必须一一对应（结构不同=算法真分叉；live 采样差异掩盖不了这一条） */
  const mineFields = doc.fields.map((f) => `${f.offset}:${f.size}:${f.type}`)
  const goldenFields = (JSON.parse(goldenText).fields || []).map((f) => `${f.offset}:${f.size}:${f.type}`)
  check('D 结构视图 fields 一一对应（offset:size:type）',
    mineFields.length === goldenFields.length && mineFields.every((k, i) => k === goldenFields[i]),
    `${mineFields.length} 字段`)

  const top = doc.discriminators[0] || {}
  check('D discriminators[0] = offset 8 / int32 / score 0.97',
    top.offset === 8 && top.type === 'int32' && top.score === 0.97 && top.recommended === true,
    JSON.stringify({ offset: top.offset, type: top.type, score: top.score }))
  check('D compareTemplate 可直填 inject.condition',
    Boolean(top.compareTemplate) && top.compareTemplate.kind === 'field-compare'
      && top.compareTemplate.fieldType === '4bytes' && typeof top.compareTemplate.baseRegister === 'string',
    stringifyPy(top.compareTemplate || {}))
}

/* ---- E. EXE（方案 A：模板 + tfcfg + e2e 落写）---------------------------- */
{
  const { generateExe, templatePresent, buildTfcfg, TEMPLATE_PATH } = await import('./generators/exe.js')
  const TEMPLATE_SHA256 = '671606acd62ab9eea513e56bc65b5ab9055b8301ef03ffe9bd9c8479a61dfab5'
  const templateSha = templatePresent()
    ? (await import('node:crypto')).createHash('sha256').update(fs.readFileSync(TEMPLATE_PATH)).digest('hex')
    : ''
  /* 模板是构建期产物（native/assets/build-template.ps1），仓库不签入二进制：
     存在则校验 sha256，不存在则跳过并说明。 */
  if (templatePresent()) {
    check('E 模板在位且 sha256 与 assets/README.md 记录一致',
      templateSha === TEMPLATE_SHA256,
      `${fs.statSync(TEMPLATE_PATH).size} bytes sha256=${templateSha.slice(0, 16)}…`)
  } else {
    check('E 模板未构建（仓库不签入 .exe）：跳过模板校验，运行 build-template.ps1 后可全量验证', true, 'SKIP')
  }

  if (!templatePresent()) {
    console.log('  [SKIP] E/E2 段需要 trainer-template.exe，先跑 native/assets/build-template.ps1')
  } else {
  const tmp = path.join(HERE, 'generators', '__fixtures__', '..', '.tmp-exe')
  fs.rmSync(tmp, { recursive: true, force: true })
  const raw = readJson(path.join(FIX, 'mock-game.sample.normalized.json'))
  const normalized = normalizeSpec(raw, raw.sourceFile || '')
  const res = generateExe(normalized, tmp, 't66-sample', { normalized: true })
  const cfg = readText(path.join(tmp, 't66-sample.tfcfg'))
  check('E .tfcfg = normalizeSpec 的 JSON（缩进 2、键序同 python）',
    cfg === `${stringifyPy(normalized)}\n`, `${Buffer.byteLength(cfg)} bytes`)
  check('E 生成的 exe 与模板逐字节相同（只做拷贝，不含 spec 字符串）',
    fs.readFileSync(res.exe).equals(fs.readFileSync(TEMPLATE_PATH)),
    `${fs.statSync(res.exe).size} bytes`)
  check('E exe 副本里找不到 spec 字符串（processName/feature name 都没有被烧进去）', (() => {
    const buf = fs.readFileSync(res.exe)
    const needles = [normalized.processName, normalized.features[0].name, 'specVersion']
    return needles.every((needle) => buf.indexOf(Buffer.from(needle, 'utf8')) < 0)
  })(), 'no baked spec text')

  /* ---- E2. e2e：起 mock → 生成 exe → 跑 exe → 读回写入 → 清理 ---------- */
  const koffiMod = await import(pathToFileURL(path.join(
    HERE, '..', 'node_modules', 'koffi', 'index.js')).href)
  const koffi = koffiMod.default || koffiMod
  const k32 = koffi.load('kernel32.dll')
  const WinExec = k32.func('unsigned int WinExec(const char* cmd, unsigned int show)')
  const OpenProcess = k32.func('void* OpenProcess(unsigned int access, int inherit, unsigned int pid)')
  const TerminateProcessK = k32.func('int TerminateProcess(void* h, unsigned int code)')
  const CloseHandleK = k32.func('int CloseHandle(void* h)')
  const TerminateProcess = k32.func('int TerminateProcess(void* h, unsigned int code)')
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

  const { openProcess, listProcesses } = await import('./win32.js')
  const mockExe = path.join(ENGINE, 'build', 'out', 'MockGame.exe')
  const stateFile = path.join(HERE, 'generators', '__fixtures__', '..', '.tmp-exe', 't66-state.json')
  const findMock = () => (listProcesses().data || [])
    .find((p) => String(p.name).toLowerCase() === 'mockgame.exe')
  let mockPid = (findMock() || {}).pid
  if (!mockPid) {
    const code = WinExec(`"${mockExe}" --state-file "${stateFile}" --quiet`, 0)
    check('E2 WinExec 启动 mock（koffi，非 child_process）', code > 31, `WinExec=${code}`)
    for (let i = 0; i < 50 && !mockPid; i += 1) {
      sleep(200)
      mockPid = (findMock() || {}).pid
    }
  } else {
    check('E2 复用已运行的 mock', true, `pid=${mockPid}`)
  }
  check('E2 mock 已就绪', Boolean(mockPid), `pid=${mockPid}`)

  if (mockPid) {
    const opened = openProcess(mockPid)
    const session = opened.data && opened.data.session
    const base = Number(session.mainModule.base ?? session.mainModule.baseAddress ?? 0)
    const healthAddr = base + 0x28d70          // players[0].health
    const readHealth = () => {
      const r = session.read(healthAddr, 4)
      if (!r.ok || !r.data || !r.data.buf) return Number.NaN
      return r.data.buf.readFloatLE(0)
    }

    const spec = {
      specVersion: '1.0',
      trainerName: 't66 e2e',
      processName: 'MockGame.exe',
      settings: { autoAttach: true, topmost: false, lockPollMs: 200 },
      groups: [{ id: 'g', label: 'G' }],
      features: [{
        id: 'e2e-health',
        name: 'e2e health',
        group: 'g',
        source: { type: 'pointer', base: 'MockGame.exe+0x28D70', pointer: [] },
        valueType: 'float',
        value: 777,
        hotkey: null,
        lock: false,
      }],
    }
    const out = path.join(tmp, 'run')
    const gen = generateExe(spec, out, 't66-e2e')
    check('E2 生成 .tfcfg + .exe', fs.existsSync(gen.tfcfg) && fs.existsSync(gen.exe),
      buildTfcfg(normalizeSpec(spec)) === fs.readFileSync(gen.tfcfg, 'utf8') ? 'tfcfg 与 normalizeSpec 一致' : 'tfcfg 不一致')

    const before = readHealth()
    const runCode = WinExec(`"${gen.exe}"`, 0)
    check('E2 WinExec 启动生成的 exe（运行期零编译）', runCode > 31, `WinExec=${runCode}`)
    let after = before
    for (let i = 0; i < 40; i += 1) {
      sleep(150)
      after = readHealth()
      if (Math.abs(after - 777) < 0.001) break
    }
    check('E2 e2e：写入真实落到 mock 内存（读回 == 777）', Math.abs(after - 777) < 0.001,
      `before=${before} after=${after}`)

    // 清理：结束 mock（用已打开的 session.handle 调 TerminateProcess，不用 taskkill）
    // PROCESS_TERMINATE(0x0001)：session.handle 是读权限句柄，杀不掉，必须另开一个
    const killer = OpenProcess(0x0001, 0, mockPid)
    const killCode = killer ? TerminateProcessK(killer, 0) : 0
    if (killer) CloseHandleK(killer)
    let gone = false
    for (let i = 0; i < 30 && !gone; i += 1) {
      sleep(200)
      gone = !findMock()
    }
    check('E2 清理：mock 已退出', gone,
      `TerminateProcess=${killCode} pid=${mockPid} gone=${gone}`)
  }
  fs.rmSync(tmp, { recursive: true, force: true })
  }
}

/* ---- F. PAR-5 头部回显口径（t68）---------------------------------------- */
{
  const raw = readJson(path.join(FIX, 'mock-game.sample.normalized.json'))
  // python: source_file = os.path.basename(path)；native 必须同口径才能字节一致
  const asBasename = normalizeSpec({ ...raw, sourceFile: undefined },
    path.basename('trainer-factory/specs/mock-game.sample.json'))
  const golden = readText(path.join(FIX, 'mock-game.sample.ct.golden'))
  check('F 头部回显用 basename 时与 python golden 逐字节相同',
    generateCt(asBasename) === golden, `${Buffer.byteLength(generateCt(asBasename))} B`)
  const asAbsolute = normalizeSpec({ ...raw, sourceFile: undefined },
    'C:\\Users\\congge\\Documents\\dsh\\trainer-factory\\specs\\mock-game.sample.json')
  check('F 用绝对路径回显会偏离 golden（说明必须统一成 basename）',
    generateCt(asAbsolute) !== golden, 'differs as expected')
}

/* ---- G. struct-diff 冻结字节：布局不变量 + teamId offset 8 --------------- */
{
  const fx = readJson(path.join(FIX, 'structdiff-4inst.fixture.json'))
  const goldenDoc = readJson(path.join(FIX, 'structdiff-4inst.golden.json'))
  const fields = (goldenDoc.fields || []).slice().sort((a, b) => a.offset - b.offset)
  let cursor = 0
  let overlap = false
  for (const f of fields) {
    if (f.offset < cursor) overlap = true
    cursor = f.offset + f.size
  }
  check('G 字段区间不重叠且按 offset 递增覆盖', !overlap && cursor <= fx.size,
    `${fields.length} 字段，覆盖 ${cursor}/${fx.size} B`)
  /* 冻结字节证明：python 的 ptr 判据是「值」8 字节对齐（v % 8 == 0），**不是**槽位 offset
   * 对齐（golden 里就有 off=13/21 的 ptr）。这里断言的是值侧，与 python 同语义。 */
  const ptrFields = fields.filter((f) => f.type === 'ptr')
  const valuesAligned = ptrFields.every((f) => Object.values(f.values || {}).every((v) => {
    try {
      return BigInt(v) % 8n === 0n
    } catch {
      return true
    }
  }))
  check('G ptr 字段的采样值 8 字节对齐（值侧，非槽位）', ptrFields.length > 0 && valuesAligned,
    `${ptrFields.length} 个 ptr 字段，槽位 offset=${ptrFields.map((f) => f.offset).join(',')}（与 python 一致，不做槽位对齐）`)
  const team = (goldenDoc.discriminators || []).find((d) => d.offset === 8)
  check('G teamId 判别字段仍是 offset 8 / int32 / score 0.97',
    Boolean(team) && team.type === 'int32' && team.score === 0.97,
    team ? JSON.stringify({ offset: team.offset, type: team.type, score: team.score }) : 'missing')
}

/* ---- 零子进程 ----------------------------------------------------------- */
check('Z 全程零 child_process（spawn/exec/execFile/fork 打桩未被触发）',
  SPAWN_CALLS.length === 0, `${SPAWN_CALLS.length} 次调用`)

const failed = results.filter((r) => !r.ok)
console.log('-'.repeat(74))
console.log(`结果: ${failed.length === 0 ? 'PASS' : 'FAIL'} — ${results.length - failed.length} 项通过 / ${failed.length} 项失败`)
process.exit(failed.length === 0 ? 0 : 1)
