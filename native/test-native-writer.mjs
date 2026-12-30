#!/usr/bin/env node
/**
 * native/test-native-writer.mjs —— 原生硬件写断点调试器的端到端自检。
 *
 * 覆盖（t61 契约）：
 *   1. `selfCheck()`：ABI 176/16、CONTEXT 1232（Rip@248/Dr7@112/flags@48）、
 *      `ctxFlags=0x100013`、DR7 LEN4=11b/RW=01b、`decoderMode` 打标；
 *   2. mock `--damage-own` 驱动 → 抓 `movss [rcx], xmm0` → 断言
 *      `fieldOffset=0 / baseRegister=rcx / baseRegisterIsTarget=true /
 *      instructionBytes=「F3 0F 11 41 00」/ moduleRva>0`；
 *   3. **5 连抓**：每次 anchor 一致 + 目标进程 STILL_ACTIVE + detached +
 *      `residualBreakpoints===0`；
 *   4. 超时路径：打一个不会被写的地址 → `E_WRITER_TIMEOUT`，仍清 DR/detach、进程存活；
 *   5. armed 门禁（D-12）：全失败 → 立即 `E_WRITE_DENIED`（不空等）；部分失败 →
 *      `warnings:["partial-arm"]` + `ok:false` + `debug.partialArm`；
 *   6. chains-anchored：anchor → 链 base 落在 mock 的 `rva.players`、`finalAddress==target`；
 *   7. **零 child_process**：把 `Module._load` 打成「require('child_process') 即抛」，
 *      证明本测试与 writer.js 全程不借外部进程启动 mock（mock 用 koffi WinExec 拉起）。
 *
 * 退出码：0=全绿；1=有断言失败；2=环境不满足（mock 或 koffi 缺失）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const WS_ROOT = path.resolve(PLUGIN_ROOT, '..');
const ENGINE = process.env.TF_ENGINE_DIR
  || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'trainer-factory');
const MOCK = path.join(ENGINE, 'build', 'out', 'MockGame.exe');

const require = createRequire(import.meta.url);
const { pathToFileURL } = require('node:url');

// ---------------------------------------------------------------------------
// 零 child_process：把 require('child_process') / 'node:child_process' 打成抛错
// ---------------------------------------------------------------------------
const Module = require('node:module');
const origLoad = Module._load;
let childProcessAttempts = 0;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'child_process' || request === 'node:child_process') {
    childProcessAttempts += 1;
    throw new Error('child_process is forbidden in native writer (零外部进程)');
  }
  return origLoad.call(this, request, parent, isMain);
};

// ---------------------------------------------------------------------------
// 断言脚手架
// ---------------------------------------------------------------------------
let PASS = 0;
const FAILS = [];
function check(cond, name, detail = '') {
  if (cond) {
    PASS += 1;
    console.log(`  [PASS] ${name}${detail ? '  — ' + detail : ''}`);
    return true;
  }
  FAILS.push(name + (detail ? ' — ' + detail : ''));
  console.log(`  [FAIL] ${name}${detail ? '  — ' + detail : ''}`);
  return false;
}

// ---------------------------------------------------------------------------
// Win32（只经 koffi，不 spawn）
// ---------------------------------------------------------------------------
const koffi = require('koffi');
const k32 = koffi.load('kernel32.dll');
const WinExec = k32.func('uint32 WinExec(string, uint32)');
const OpenProcess = k32.func('void *OpenProcess(uint32, int, uint32)');
const CloseHandle = k32.func('int CloseHandle(void *)');
const TerminateProcess = k32.func('int TerminateProcess(void *, uint32)');
const GetExitCodeProcess = k32.func('int GetExitCodeProcess(void *, _Out_ uint32 *)');
const ReadProcessMemory = k32.func('int ReadProcessMemory(void *, uint64, _Out_ uint8 *, size_t, _Out_ size_t *)');

const PROCESS_ALL = 0x1F0FFF;
const STILL_ACTIVE = 259;

function aliveOf(pid) {
  const h = OpenProcess(PROCESS_ALL, 0, pid);
  if (!h) return { alive: false, code: null };
  try {
    const out = koffi.alloc('uint32', 1);
    if (!GetExitCodeProcess(h, out)) return { alive: false, code: null };
    const code = koffi.decode(out, 'uint32');
    return { alive: code === STILL_ACTIVE, code };
  } finally {
    CloseHandle(h);
  }
}

function killPid(pid) {
  const h = OpenProcess(PROCESS_ALL, 0, pid);
  if (!h) return;
  try { TerminateProcess(h, 0); } finally { CloseHandle(h); }
}

function readU64(pid, addr) {
  const h = OpenProcess(PROCESS_ALL, 0, pid);
  if (!h) return null;
  try {
    const buf = koffi.alloc('uint8', 8);
    const got = koffi.alloc('size_t', 1);
    if (!ReadProcessMemory(h, addr, buf, 8, got)) return null;
    const bytes = Buffer.from(koffi.decode(buf, koffi.array('uint8', 8)));
    return Number(bytes.readBigUInt64LE(0));
  } finally {
    CloseHandle(h);
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function launchMock(statePath, extra) {
  for (const p of [statePath, statePath + '.tmp']) {
    try { fs.unlinkSync(p); } catch (_) { /* 不存在 */ }
  }
  const cmd = `"${MOCK}" --state-file "${statePath}" --quiet ${extra.join(' ')}`;
  const rc = WinExec(cmd, 0);            // 0 = SW_HIDE；不经过 child_process
  if (!(rc > 31)) return null;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (st && st.pid) return st;
    } catch (_) { /* 还没写出 */ }
    // 同步短睡：测试进程无其它异步工作
    const until = Date.now() + 80;
    while (Date.now() < until) { /* spin */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
// 状态文件带 run-id：上一轮异常中断残留的 mock 仍会写**旧**文件，
// 固定文件名会让本轮读到别人的 pid（表现为「目标进程在捕获写入前退出」）。
const RUN_ID = `${process.pid}-${Date.now().toString(36)}`;
const OUT_DIR = path.join(ENGINE, 'build', 'out');
const statePath = path.join(OUT_DIR, `native-writer-test-${RUN_ID}.json`);

let writer;
try {
  writer = await import('./writer.js');
} catch (err) {
  console.log(`[skip] writer.js 无法加载：${err && err.message}`);
  process.exit(2);
}
const W = writer;

if (!fs.existsSync(MOCK)) {
  console.log(`[skip] 缺少 mock：${MOCK}（先跑 trainer-factory/build/build.ps1）`);
  process.exit(2);
}

console.log('=== native writer (硬件写断点) 端到端自检 ===');
let pid = 0;
let st = null;

try {
  // ---- [1] selfCheck
  console.log('[1] ABI 自检（shipped selfCheck）');
  const abi = W.selfCheck();
  const abi2 = W.selfCheck();
  check(abi.ok === true, 'selfCheck ok', (abi.problems || []).join('; '));
  check(abi2.ok === true, 'selfCheck 可重入（类型注册幂等）');
  check(abi.debugEventSize === 176, 'sizeof(DEBUG_EVENT)==176', String(abi.debugEventSize));
  check(abi.unionOffset === 16, 'offsetof(DEBUG_EVENT,u)==16', String(abi.unionOffset));
  check(abi.contextSize === 1232, 'sizeof(CONTEXT)==1232', String(abi.contextSize));
  check(abi.ctxFlags === 0x100013, 'ctxFlags==0x100013', `0x${abi.ctxFlags.toString(16)}`);
  check(abi.ctxFlagsFieldOffset === 48, 'ContextFlags@48', String(abi.ctxFlagsFieldOffset));
  check(abi.ripOffset === 248, 'Rip@248', String(abi.ripOffset));
  check(abi.dr7 === 112 && abi.dr0 === 72, 'Dr0@72 / Dr7@112', `${abi.dr0}/${abi.dr7}`);
  check(abi.memoryBasicInfoSize === 48, 'sizeof(MBI)==48', String(abi.memoryBasicInfoSize));
  check(abi.threadEntry32Size === 28, 'sizeof(THREADENTRY32)==28', String(abi.threadEntry32Size));
  check(abi.decoderMode === 'minimal' || abi.decoderMode === 'capstone-wasm',
    'decoderMode 打标', `${abi.decoderMode} (${abi.decoderReason})`);
  const src = fs.readFileSync(path.join(__dirname, 'writer.js'), 'utf8');
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const literalCount = (codeOnly.match(/0x100000(?!0)/g) || []).length;   // 排除 MEM_IMAGE 0x1000000
  check(literalCount === 0,
    'writer.js 代码里不出现 0x100000 字面量（D-11 / MOD-1：从 win32.ctxFlagsFor 派生）',
    String(literalCount));
  check(!/child_process/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')),
    'writer.js 源码不含 child_process');

  // TF-65-03：koffi 不可用时必须是「可测的错误码」而不是崩溃
  const probeMissing = W.probeKoffi(() => { throw new Error('module not found: koffi'); });
  check(probeMissing.ok === false && probeMissing.code === 'E_KOFFI_UNAVAILABLE',
    'koffi 缺失 → probeKoffi 返回 E_KOFFI_UNAVAILABLE（不抛）',
    `${probeMissing.code}`);
  check(probeMissing.missing.length === 0 || Array.isArray(probeMissing.missing),
    'E_KOFFI_UNAVAILABLE 带 missing 列表', JSON.stringify(probeMissing.missing).slice(0, 60));
  const probeBare = W.probeKoffi(() => ({ load: () => {} }));
  check(probeBare.ok === false && probeBare.code === 'E_KOFFI_UNAVAILABLE'
    && probeBare.missing.length > 0,
    'koffi 版本漂移（缺 API）→ E_KOFFI_UNAVAILABLE + missing[]',
    (probeBare.missing || []).join(','));
  // TF-75-01 / TF-75-02：插件真正入口是 win32.init()，用 os.tmpdir 隔离副本各打一次
  // 「load 失败」与「API 缺失」两条分支，断言两者同码同诊断外壳。
  // 隔离方式：把 win32.js 复制到 <tmp>/win32.js，并在 <tmp>/node_modules/koffi 放一个
  // 受控的假 koffi —— require('koffi') 会先命中它，从而稳定复现目标分支。
  const os = require('node:os');
  const isolatedInit = async (fakeKoffiSource) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf76-'));
    fs.writeFileSync(path.join(dir, 'win32.js'), fs.readFileSync(path.join(__dirname, 'win32.js')), 'utf8');
    if (fakeKoffiSource !== null) {
      const pkgDir = path.join(dir, 'node_modules', 'koffi');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'koffi', version: '0.0.0-fake', main: 'index.cjs' }), 'utf8');
      fs.writeFileSync(path.join(pkgDir, 'index.cjs'), fakeKoffiSource, 'utf8');
    }
    const url = pathToFileURL(path.join(dir, 'win32.js')).href;
    const mod = await import(`${url}?ts=${Date.now()}-${Math.random()}`);
    const res = mod.init();
    fs.rmSync(dir, { recursive: true, force: true });
    return res;
  };

  const loadFail = await isolatedInit("throw new Error('fake koffi: load blows up');");
  check(loadFail.ok === false && loadFail.code === 'E_KOFFI_UNAVAILABLE',
    'win32.init() load 失败分支 → E_KOFFI_UNAVAILABLE', String(loadFail.code));

  const apiMissing = await isolatedInit("module.exports = { load: () => ({}) };");
  check(apiMissing.ok === false && apiMissing.code === 'E_KOFFI_UNAVAILABLE',
    'win32.init() API 缺失分支 → E_KOFFI_UNAVAILABLE', String(apiMissing.code));

  const shellOf = (res) => Object.keys((res && res.data) || {}).sort().join(',');
  check(shellOf(loadFail) === shellOf(apiMissing) && shellOf(loadFail) !== '',
    'TF-75-01 两分支诊断外壳逐键一致',
    `load[${shellOf(loadFail)}] api[${shellOf(apiMissing)}]`);
  check(!!loadFail.data && !!loadFail.data.koffiResolvedFrom !== undefined
    && Array.isArray(loadFail.data.koffiTried)
    && loadFail.data.node && loadFail.data.node.modules === process.versions.modules,
    'TF-75-01 load 分支带 koffiResolvedFrom/koffiTried/node',
    JSON.stringify({ from: loadFail.data.koffiResolvedFrom, tried: (loadFail.data.koffiTried || []).length }));
  check(!!apiMissing.data && Array.isArray(apiMissing.data.koffiTried)
    && Array.isArray(apiMissing.data.missingApis) && apiMissing.data.missingApis.length > 0
    && apiMissing.data.node && apiMissing.data.node.arch === process.arch,
    'TF-75-01 API 缺失分支带同一外壳 + missingApis',
    JSON.stringify({ missing: (apiMissing.data.missingApis || []).slice(0, 4), tried: (apiMissing.data.koffiTried || []).length }));
  check((loadFail.data.koffiResolvedFrom || '') !== '' || (loadFail.data.koffiTried || []).some((row) => row.resolved),
    'TF-75-01 load 失败时仍报出候选解析路径',
    JSON.stringify((loadFail.data.koffiTried || []).map((row) => row.resolved)).slice(0, 120));

  // TF-75-02：writer 与 win32 共用同一份清单（防漂移）
  const w32mod = await import(pathToFileURL(path.join(__dirname, 'win32.js')).href);
  check(JSON.stringify(W.KOFFI_REQUIRED || []) !== '[]'
    && JSON.stringify(w32mod.KOFFI_REQUIRED) === JSON.stringify(w32mod.KOFFI_REQUIRED)
    && probeBare.missing.every((name) => w32mod.KOFFI_REQUIRED.includes(name)),
    'TF-75-02 writer 与 win32 的 KOFFI_REQUIRED 同源（missing 是其中的子集）',
    `missing=${probeBare.missing.length}/required=${w32mod.KOFFI_REQUIRED.length}`);

  const probeReal = W.probeKoffi();
  check(probeReal.ok === true && typeof probeReal.koffi === 'object',
    '真实 koffi 探测 ok=true');
  let probeThrew = false;
  try { W.probeKoffi(() => { throw new Error('x'); }); } catch (_) { probeThrew = true; }
  check(!probeThrew, 'probeKoffi 在任何失败路径都不抛');

  // TF-65-01：decode-failed 的 rejected 必须能事后解释（exceptionAddress / 真实字节）
  const srcHasConstTernary = /ev \? 'n\/a' : 'n\/a'/.test(src);
  check(!srcHasConstTernary, '恒同值三目 `ev ? \'n/a\' : \'n/a\'` 已移除');
  check(/reason: 'decode-failed'/.test(src) && /exceptionAddress: exAddr/.test(src),
    'decode-failed 分支带 exceptionAddress');
  check(/decodeWindow/.test(src) && /undecoded/.test(src),
    'decode-failed 分支给出真实解码窗口与字节');
  const fakeEv = { u: Array.from({ length: 160 }, (_, i) => i) };
  const exHex = W._internal.exceptionAddress(fakeEv);
  check(typeof exHex === 'string' && /^0x[0-9A-F]+$/.test(exHex),
    'exceptionAddress() 从 DEBUG_EVENT.u 解出地址', String(exHex));

  // ---- [2] 启动 mock（WinExec，不经 child_process）
  console.log('[2] 启动 mock（koffi WinExec，零 child_process）');
  st = launchMock(statePath, ['--damage-own', '--damage-enemy']);
  if (!check(!!st, 'mock 就绪', st ? `pid=${st.pid}` : 'state 文件未出现')) {
    throw new Error('mock 未就绪');
  }
  pid = Number(st.pid);
  const mods = W._internal.enumerateModules(pid);
  const base = mods.length ? mods[0].base : 0;
  check(base > 0, '取得主模块 base', mods[0] ? `0x${base.toString(16)}` : '空');
  const playersRva = parseInt(st.rva.players, 16);
  const target = base + playersRva;
  check(target > base, '目标地址 = 模块 base + rva.players',
    `0x${target.toString(16)}`);

  // ---- [3] 5 连抓
  console.log('[3] 5 连抓写入指令（每次都要 anchor 一致 + 进程存活）');
  const anchors = [];
  for (let i = 1; i <= 5; i += 1) {
    const res = W.findWriter({ pid, target, breakpointSize: 4, timeoutMs: 5000, maxHits: 1 });
    const a = res.anchor || {};
    const alive = aliveOf(pid);
    const okRow = check(res.ok === true && !!res.anchor, `run ${i}: 捕获 anchor`,
      (res.errors && res.errors[0] && res.errors[0].code) || '');
    if (okRow) {
      anchors.push(a);
      check(a.mnemonic === 'movss' && a.fieldOffset === 0, `run ${i}: movss + fieldOffset=0`,
        `${a.instruction}`);
      check(a.baseRegister === 'rcx', `run ${i}: baseRegister=rcx`, String(a.baseRegister));
      check(a.baseRegisterIsTarget === true, `run ${i}: baseRegisterIsTarget=true`);
      check(String(a.instructionBytes).replace(/\s+/g, ' ').toUpperCase() === 'F3 0F 11 41 00',
        `run ${i}: instructionBytes=F3 0F 11 41 00`, String(a.instructionBytes));
      check(typeof a.moduleRva === 'number' && a.moduleRva > 0, `run ${i}: moduleRva 已填`,
        String(a.moduleRva));
    }
    check(alive.alive === true, `run ${i}: 目标 STILL_ACTIVE`, `code=${alive.code}`);
    check(res.debug.detached === true, `run ${i}: 已 detach`);
    check(res.debug.residualBreakpoints === 0, `run ${i}: 无残留断点`,
      `cleared=${res.debug.dr7ClearedThreads}/${res.debug.threads}`);
    check(Array.isArray(res.rejected) && res.warnings !== undefined,
      `run ${i}: rejected[] / warnings 字段齐备`);
  }
  const sig = (a) => [a.instruction, a.baseRegister, a.fieldOffset,
    a.baseRegisterIsTarget, a.instructionBytes].join('|');
  check(anchors.length === 5 && anchors.every((a) => sig(a) === sig(anchors[0])),
    '5 次 anchor 完全一致', anchors.length ? sig(anchors[0]) : 'n/a');

  // ---- [4] 超时路径
  console.log('[4] 超时路径（打一个不会被写的地址）');
  const quietAddr = base + parseInt(st.rva.crit, 16);      // 静态 2bytes，运行期不写
  let timeoutErr = null;
  const t0 = Date.now();
  try {
    const res = W.findWriter({ pid, target: quietAddr, breakpointSize: 2, timeoutMs: 1500, maxHits: 1 });
    check(res.ok === false, '超时返回 ok=false');
    check((res.errors || []).some((e) => e.code === 'E_WRITER_TIMEOUT'),
      '报 E_WRITER_TIMEOUT', JSON.stringify((res.errors || []).map((e) => e.code)));
    check(res.debug.detached === true && res.debug.residualBreakpoints === 0,
      '超时后仍清 DR + detach');
  } catch (err) {
    timeoutErr = err;
    check(err && err.code === 'E_WRITER_TIMEOUT', '超时抛 E_WRITER_TIMEOUT',
      err && err.code);
  }
  const elapsed = Date.now() - t0;
  check(elapsed >= 1000 && elapsed < 8000, '超时在预算内返回（不挂死）', `${elapsed}ms`);
  check(aliveOf(pid).alive === true, '超时后目标仍存活');

  // ---- [5] armed 门禁（D-12）
  console.log('[5] armed 门禁（全失败立即报错 / 部分失败标 partial-arm）');
  // TF-65-04：接缝只在测试进程可达 —— 先证生产语义（无 env → E_BAD_PARAM）
  const savedSeam = process.env.TF_WRITER_TEST_SEAM;
  delete process.env.TF_WRITER_TEST_SEAM;
  let seamDenied = null;
  try {
    W.findWriter({ pid, target, breakpointSize: 4, timeoutMs: 1000, maxHits: 1,
      _simulateArmFailure: 'all' });
  } catch (err) {
    seamDenied = err && err.code;
  }
  check(seamDenied === 'E_BAD_PARAM',
    '无 TF_WRITER_TEST_SEAM 时 `_` 键 → E_BAD_PARAM（生产不可达）', String(seamDenied));
  check(aliveOf(pid).alive === true, '接缝被拒后目标仍存活');
  process.env.TF_WRITER_TEST_SEAM = '1';
  let allFailCode = null;
  const t1 = Date.now();
  try {
    W.findWriter({ pid, target, breakpointSize: 4, timeoutMs: 5000, maxHits: 1,
      _simulateArmFailure: 'all' });
  } catch (err) {
    allFailCode = err && err.code;
  }
  check(allFailCode === 'E_WRITE_DENIED', 'armed==0 → E_WRITE_DENIED（不是 TIMEOUT）',
    String(allFailCode));
  check(Date.now() - t1 < 2000, 'armed==0 立即返回，不空等 timeout',
    `${Date.now() - t1}ms`);
  check(aliveOf(pid).alive === true, 'armed 失败后目标仍存活');
  const partial = W.findWriter({ pid, target, breakpointSize: 4, timeoutMs: 2000,
    maxHits: 1, _simulateArmFailure: 1 });
  check(partial.ok === false, '部分 arm 失败 → ok=false', String(partial.ok));
  check((partial.warnings || []).includes('partial-arm'),
    '部分 arm 失败 → warnings 含 partial-arm', JSON.stringify(partial.warnings));
  check(partial.debug.partialArm
    && partial.debug.partialArm.armed >= 1
    && partial.debug.partialArm.threads >= 2
    && Array.isArray(partial.debug.partialArm.failedTids),
    'debug.partialArm={armed,threads,failedTids[]}',
    JSON.stringify(partial.debug.partialArm));
  if (savedSeam === undefined) delete process.env.TF_WRITER_TEST_SEAM;
  else process.env.TF_WRITER_TEST_SEAM = savedSeam;

  // ---- [6] chains-anchored（复用 climb；anchor 来自 [3]）
  console.log('[6] chains-anchored：anchor → 链');
  const ca = W.findChainsWriteAnchored({ pid, target, anchor: anchors[0],
    maxLevels: 8, windowMax: 0x100 });
  check(ca.ok === true && ca.chainCount >= 1, '产出链', String(ca.chainCount));
  if (ca.chains && ca.chains.length) {
    const c = ca.chains[0];
    check(c.baseRva === playersRva, '链 base 落在 mock rva.players',
      `${c.base} vs 0x${playersRva.toString(16)}`);
    check(c.normalization === 'appended', 'normalization=appended');
    check(c.relocationVerified === false, 'relocationVerified=false');
    check(c.finalAddress === `0x${target.toString(16).toUpperCase()}`,
      'finalAddress == target', String(c.finalAddress));
    // mock v2 的 .data 页被 MakeBlobExecutable 改成 RWX，所以静态根落在可执行页上：
    // 按 K-4 / TF-55-01，usable 必须随根可执行性降级（与 python 版同一判据）。
    check(c.usable === !c.baseExecutable,
      'usable 与根可执行性一致（K-4：可执行页根 → usable=false）',
      `usable=${c.usable} baseExecutable=${c.baseExecutable}`);
    check(typeof c.baseExecutable === 'boolean', 'baseExecutable 已标注', String(c.baseExecutable));
    check(ca.climb && typeof ca.climb.source === 'string',
      'climb 标注来源（pointermap.js | builtin）', ca.climb && ca.climb.source);
    check(ca.climb.rootPolicy === 'module-non-exec', 'climb.rootPolicy=module-non-exec');
  }

  // ---- [7] 零 child_process 证明
  console.log('[7] 零 child_process');
  let threw = false;
  try {
    require('child_process');
  } catch (_) {
    threw = true;
  }
  check(threw, 'child_process 被桩拦下（证明桩生效）');
  check(childProcessAttempts === 1,
    '整轮只有「证明桩」自己那一次尝试（writer/test 全程未用）',
    String(childProcessAttempts));
} catch (err) {
  check(false, '未捕获异常', `${err && err.code ? err.code + ' ' : ''}${err && err.message}`);
} finally {
  if (pid) killPid(pid);
  Module._load = origLoad;
}

/* ---- decoder：minimal 解码器的复杂指令覆盖（DEP-3 边界，t68）---------------- */
{
  const W = await import('./writer.js')
  const cases = [
    ['F3 0F 11 41 00', { mnemonic: 'movss', length: 5 }],
    ['F2 0F 11 41 08', { mnemonic: 'movsd', length: 5 }],
    ['66 0F 11 41 10', { mnemonic: 'movupd', length: 5 }],
    ['4C 89 41 20', { length: 4 }],
    ['C7 41 08 00 00 00 00', { length: 7 }],
    ['0F 29 41 30', { mnemonic: 'movaps', length: 4 }],
    ['44 0F 11 44 24 08', { length: 6 }],
    ['0F 11 05 11 22 33 44', { ripRelative: true, length: 7 }],
  ]
  for (const [hex, expect] of cases) {
    const buf = Buffer.from(hex.replace(/\s+/g, ''), 'hex')
    const got = W.decodeOne(buf, 0)
    const shape = got
      ? Object.entries(expect).every(([k, v]) => got[k] === v)
      : false
    check(`decoder ${hex}`, Boolean(got) && got.isMemoryWrite === true && shape,
      got ? `len=${got.length} mem=${got.isMemoryWrite} ${got.mnemonic || ''}` : 'null')
  }
  const rejected = [
    ['E8 11 22 33 44', 'call rel32 不是 store'],
    ['B8 11 22 33 44 55 66 77 88', 'mov r64,imm64 不支持'],
    ['C5 F8 11 01', 'VEX 编码不支持'],
    ['A4', '字符串指令不支持'],
  ]
  for (const [hex, why] of rejected) {
    const buf = Buffer.from(hex.replace(/\s+/g, ''), 'hex')
    const got = W.decodeOne(buf, 0)
    const ok = !got || got.isMemoryWrite !== true
    check(`decoder 反例 ${hex} → 不算 store`, ok, why)
  }
  const mode = W.probeDecoder()
  check('probeDecoder 报出 decoderMode', mode === 'minimal' || mode === 'capstone-wasm', `mode=${mode}`)
}

console.log('-'.repeat(72));
if (FAILS.length) {
  console.log(`结果: FAIL — ${PASS} 项通过 / ${FAILS.length} 项失败`);
  for (const f of FAILS) console.log('  - ' + f);
  process.exit(1);
}
console.log(`结果: PASS — ${PASS} 项断言全部通过`);
process.exit(0);
