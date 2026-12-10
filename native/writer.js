/**
 * native/writer.js —— 硬件**写**断点调试器（SCAN-SPEC §2.6.2 R1/R2 的 Node 载体）
 *
 * 与 `trainer-factory/tools/find_writer.py`（Carrier A）语义**逐条对齐**：
 *
 *   - 全走 koffi 直调 kernel32：DebugActiveProcess / WaitForDebugEvent /
 *     ContinueDebugEvent / GetThreadContext / SetThreadContext / DebugActiveProcessStop；
 *   - shipped `selfCheck()` 覆盖 ABI-1..ABI-10：`sizeof(DEBUG_EVENT)==176`、
 *     `offsetof(u)==16`、`sizeof(CONTEXT)==1232`（Rip@248 / Dr7@112 / flags@48）、
 *     `ctxFlags=0x100013`（**常量由 0x100000|0x1|0x2|0x10 单点派生**，本文件只出现一处）；
 *     任一不符 → `E_DEBUG_EVENT_LAYOUT` / `E_CONTEXT_FAILED`，**在 attach 之前**拦截；
 *   - 安全不变量（D-1..D-13）：`DebugSetProcessKillOnExit(0)`、armed==0 → 立即
 *     `E_WRITE_DENIED`（不进等待）、0<armed<threads → `warnings:["partial-arm"]` + `ok:false`、
 *     `finally` 逐线程清 DR0..DR3/DR7 后**无条件** detach、跑完校验 STILL_ACTIVE；
 *   - 指令解码两级（DEP-3）：优先 vendored `capstone-wasm`，缺失/不可用走内置最小
 *     store 解码器（mov r/m,r、mov r/m,imm、movss/movsd/movups 等），结果打
 *     `decoderMode:"capstone-wasm"|"minimal"`；解不出的命中进 `rejected[]`（带
 *     rip/tid/instruction），不产生假 anchor。
 *
 * 输出与 python 版**同构**：`{ ok, anchor:{instruction,moduleRva,mnemonic,opStr,
 * instructionBytes,fieldOffset,baseRegister,baseRegisterIsTarget,registers,...},
 * rejected:[], warnings:[], errors:[], debug:{carrier,contextFlags,detached,
 * dr7ClearedThreads,residualBreakpoints,pidBefore,pidAfter,aliveAfter} }`
 *
 * 依赖（DEP-4）：只用 koffi 的文档化 API；koffi 缺失/特性缺失 → `E_KOFFI_UNAVAILABLE`。
 * 本文件**不 require 任何 child_process**（运行时零外部进程）。
 */

import { createRequire } from 'node:module';
import path from 'node:path';

// 插件包是 ESM（package.json type:module）；用 createRequire 保持对 CJS 依赖（koffi）
// 与可选 ESM 模块（./pointermap.js，Node 22+ 支持 require(ESM)）的同一套加载方式。
const require = createRequire(import.meta.url);

import * as W32 from './win32.js';

const SCAN_SPEC_VERSION = '1.0';

// ---------------------------------------------------------------------------
// 错误码（逐字沿用 SCAN-SPEC §1.3 / find_writer.py）
// ---------------------------------------------------------------------------
const E = {
  BAD_PARAM: 'E_BAD_PARAM',
  WRITER_TIMEOUT: 'E_WRITER_TIMEOUT',
  BP_TIMEOUT: 'E_BP_TIMEOUT',              // 同义别名，输出仍用 E_WRITER_TIMEOUT
  ANCHOR_DECODE: 'E_ANCHOR_DECODE',
  DEBUG_CLEANUP: 'E_DEBUG_CLEANUP',
  DEBUGGER_BUSY: 'E_DEBUGGER_BUSY',
  TARGET_EXITED: 'E_TARGET_EXITED',
  WRITE_DENIED: 'E_WRITE_DENIED',
  DEBUG_EVENT_LAYOUT: 'E_DEBUG_EVENT_LAYOUT',
  CONTEXT_FAILED: 'E_CONTEXT_FAILED',
  KOFFI_UNAVAILABLE: 'E_KOFFI_UNAVAILABLE',
  ABI_MISMATCH: 'E_ABI_MISMATCH',
  NO_RESULT: 'E_NO_RESULT',
};

// ---------------------------------------------------------------------------
// 常量（ABI-1..ABI-10）
// ---------------------------------------------------------------------------
const PAGE_GUARD = 0x100;
const PAGE_NOACCESS = 0x01;
const MEM_COMMIT = 0x1000;
const STILL_ACTIVE = 259;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_VM_READ = 0x0010;
const THREAD_ALL_ACCESS = 0x1F03FF;
const THREAD_GET_CONTEXT = 0x0008;
const THREAD_SET_CONTEXT = 0x0010;
const THREAD_QUERY_INFORMATION = 0x0040;
const ERROR_SEM_TIMEOUT = 121;
const ERROR_ACCESS_DENIED = 5;
const TH32CS_SNAPTHREAD = 0x00000004;

const EXCEPTION_SINGLE_STEP = 0x80000004;
const DBG_CONTINUE = 0x00010002;
const DBG_EXCEPTION_NOT_HANDLED = 0x80010001;

// 数据断点 LEN 编码：1→00b、2→01b、**4→11b**、8→10b；RW=01b（写）
const LEN_CODE = { 1: 0b00, 2: 0b01, 4: 0b11, 8: 0b10 };
const RW_WRITE = 0b01;

// D-11 / MOD-1：ContextFlags 不在本文件派生 —— 统一取自 win32.js 的 ctxFlagsFor()，
// 保证「位宽基址 + 三个位」这份知识全仓只有一处（本文件内不出现 0x100000 字面量）。
const CTX_FLAGS = W32.ctxFlagsFor(true);

const MAX_LEVELS_DEFAULT = 8;
const MAX_LEVELS_HARD = 16;
const WINDOW_MAX_DEFAULT = 0x100;
const WINDOW_MAX_HARD = 0x100;
const MAX_BRANCH_DEFAULT = 32;
const MAX_NODES_DEFAULT = 4096;
const TIMEOUT_MS_DEFAULT = 5000;
const TIMEOUT_MS_HARD = 30000;
const MIN_POINTER_VALUE = 0x10000;
const MAX_POINTER_VALUE = 0x7ffffffe;     // 指针值上界（与 python 版同判据）

const REG64 = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi',
  'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15'];
const REG32 = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi',
  'r8d', 'r9d', 'r10d', 'r11d', 'r12d', 'r13d', 'r14d', 'r15d'];

class WriterError extends Error {
  constructor(code, message, extra) {
    super(`${code} ${message}`);
    this.code = code;
    this.detail = message;
    this.extra = extra || null;
  }
}

// ---------------------------------------------------------------------------
// koffi 引导（DEP-4）
//
// TF-75-02 选择：**与 win32.js 共享同一份 KOFFI_REQUIRED 清单**，而**不**把
// probeKoffi 整体委托给 win32 的 loader。理由：
//   1) probeKoffi 的测试价值在于"可注入 loader"（能构造版本漂移/缺件的假 koffi），
//      委托 loader 会把这个注入口封死，等于用可测性换一致性；
//   2) 漂移的根因是"清单各写一份"，清单同源即消除；错误码/诊断外壳也复用
//      win32.koffiDiagnostics()，两条路径的返回结构因此逐字段一致。
// ---------------------------------------------------------------------------
const KOFFI_REQUIRED = W32.KOFFI_REQUIRED;

let _koffi = null;
let _abi = null;
let _decoderMode = 'minimal';
let _decoderReason = '';

/**
 * 探测 koffi 可用性（**不抛**）——返回 `{ ok, code, error, missing }`。
 *
 * `loader` 可注入（默认 `require('koffi')`），用于在测试里构造「隔离的缺失/残缺依赖」
 * 场景：依赖不在、或 koffi 版本漂移缺 API 时，调用方拿到的是
 * `E_KOFFI_UNAVAILABLE` + `missing[]`，不是崩溃（DEP-4 / MOD-9 的可测面）。
 */
function probeKoffi(loader) {
  let koffi;
  try {
    koffi = (typeof loader === 'function' ? loader : () => require('koffi'))();
  } catch (err) {
    return {
      ok: false,
      code: E.KOFFI_UNAVAILABLE,
      missing: KOFFI_REQUIRED.slice(),
      diagnostics: W32.koffiDiagnostics({ missing: KOFFI_REQUIRED.slice() }),
      error: `koffi 不可用：${err && err.message}（DEP-1 声明式依赖 koffi@3.5.0；ABI node-${process.versions.modules}）`,
    };
  }
  const missing = KOFFI_REQUIRED.filter((k) => typeof koffi[k] !== 'function');
  if (missing.length) {
    return {
      ok: false,
      code: E.KOFFI_UNAVAILABLE,
      missing,
      diagnostics: W32.koffiDiagnostics({ missing }),
      error: `koffi 特性缺失：${missing.join(', ')}`,
    };
  }
  return { ok: true, code: null, missing: [], error: null, koffi };
}

function koffiLoad() {
  if (_koffi) return _koffi;
  const probe = probeKoffi();
  if (!probe.ok) throw new WriterError(probe.code, probe.error, { missing: probe.missing });
  _koffi = probe.koffi;
  return _koffi;
}

function registerType(koffi, name, def) {
  // koffi 的类型是进程级注册：重复注册同名类型会抛 Duplicate。这里幂等化 ——
  // 已注册就复用名字（koffi 的 sizeof/alloc/decode/encode 都接受已注册的类型名）。
  try {
    koffi.struct(name, def);
  } catch (err) {
    if (!/Duplicate type name/i.test(String(err && err.message))) throw err;
  }
  return name;
}

function buildTypes(koffi) {
  // MOD-1 残留（已在 t61 报告里列明）：win32.js 目前只导出 MODULEENTRY32W /
  // PROCESSENTRY32W / THREADENTRY32 / MEMORY_BASIC_INFORMATION / MODULEINFO /
  // DEBUG_EVENT 六个类型，**没有 CONTEXT**，也没有绑定调试 API。
  // 因此本模块只做两件 win32 覆盖不到的事：声明 CONTEXT、绑定 6 个调试调用；
  // 其余（DEBUG_EVENT/THREADENTRY32/MBI/MODULEINFO、ctxFlags、ABI 报告、
  // 内存读写、模块枚举）全部复用 win32.js，不再重复实现。
  const shared = W32.types();
  const DEBUG_EVENT = shared.DEBUG_EVENT;
  const THREADENTRY32 = shared.THREADENTRY32;
  const MBI = shared.MEMORY_BASIC_INFORMATION;
  const MODULEINFO = shared.MODULEINFO;
  const CONTEXT = registerType(koffi, 'TF_CONTEXT64', {
    P1Home: 'uint64', P2Home: 'uint64', P3Home: 'uint64',
    P4Home: 'uint64', P5Home: 'uint64', P6Home: 'uint64',
    ContextFlags: 'uint32', MxCsr: 'uint32',
    SegCs: 'uint16', SegDs: 'uint16', SegEs: 'uint16',
    SegFs: 'uint16', SegGs: 'uint16', SegSs: 'uint16',
    EFlags: 'uint32',
    Dr0: 'uint64', Dr1: 'uint64', Dr2: 'uint64', Dr3: 'uint64',
    Dr6: 'uint64', Dr7: 'uint64',
    Rax: 'uint64', Rcx: 'uint64', Rdx: 'uint64', Rbx: 'uint64',
    Rsp: 'uint64', Rbp: 'uint64', Rsi: 'uint64', Rdi: 'uint64',
    R8: 'uint64', R9: 'uint64', R10: 'uint64', R11: 'uint64',
    R12: 'uint64', R13: 'uint64', R14: 'uint64', R15: 'uint64',
    Rip: 'uint64',
    rest: koffi.array('uint8', 976),
  });
  return { DEBUG_EVENT, CONTEXT, THREADENTRY32, MBI, MODULEINFO };
}

function bind(koffi, T) {
  const k32 = koffi.load('kernel32.dll');
  if (typeof k32.func !== 'function') {
    throw new WriterError(E.KOFFI_UNAVAILABLE, 'koffi 库对象缺少 func()');
  }
  const f = (sig) => k32.func(sig);
  const lib = {
    OpenProcess: f('void *OpenProcess(uint32, int, uint32)'),
    OpenThread: f('void *OpenThread(uint32, int, uint32)'),
    CloseHandle: f('int CloseHandle(void *)'),
    GetExitCodeProcess: f(`int GetExitCodeProcess(void *, _Out_ uint32 *)`),
    GetLastError: f('uint32 GetLastError()'),
    DebugActiveProcess: f('int DebugActiveProcess(uint32)'),
    DebugActiveProcessStop: f('int DebugActiveProcessStop(uint32)'),
    DebugSetProcessKillOnExit: f('int DebugSetProcessKillOnExit(int)'),
    WaitForDebugEvent: f('int WaitForDebugEvent(_Inout_ void *, uint32)'),
    ContinueDebugEvent: f('int ContinueDebugEvent(uint32, uint32, uint32)'),
    GetThreadContext: f('int GetThreadContext(void *, _Inout_ void *)'),
    SetThreadContext: f('int SetThreadContext(void *, _Inout_ void *)'),
    ReadProcessMemory: f('int ReadProcessMemory(void *, uint64, _Out_ uint8 *, size_t, _Out_ size_t *)'),
    VirtualQueryEx: f('size_t VirtualQueryEx(void *, uint64, _Out_ MEMORY_BASIC_INFORMATION *, size_t)'),
    CreateToolhelp32Snapshot: f('void *CreateToolhelp32Snapshot(uint32, uint32)'),
    Thread32First: f('int Thread32First(void *, _Inout_ THREADENTRY32 *)'),
    Thread32Next: f('int Thread32Next(void *, _Inout_ THREADENTRY32 *)'),
    TerminateProcess: f('int TerminateProcess(void *, uint32)'),
    WinExec: f('uint32 WinExec(string, uint32)'),
  };
  return { k32, lib };
}

let _rt = null;
function rt() {
  if (_rt) return _rt;
  // win32.js 的类型表要在 init() 之后才有值（MOD-1：类型由 win32 统一声明）
  try {
    W32.init();
  } catch (_) { /* init 报错由 selfCheck 统一呈现 */ }
  const koffi = koffiLoad();
  const T = buildTypes(koffi);
  const { lib } = bind(koffi, T);
  _rt = { koffi, T, lib };
  return _rt;
}

// ---------------------------------------------------------------------------
// shipped selfCheck（ABI-1..ABI-10 + koffi 特性 + 解码器模式）
// ---------------------------------------------------------------------------
function probeDecoder() {
  // DEP-3：优先随插件分发的 capstone-wasm；不可用则最小解码器（不联网、不 spawn）
  const candidates = ['./vendor/capstone-wasm', 'capstone-wasm'];
  for (const c of candidates) {
    try {
      const mod = require(c);
      const Capstone = mod && (mod.Capstone || mod.default || mod);
      if (typeof WebAssembly !== 'object' || typeof WebAssembly.instantiate !== 'function') {
        _decoderReason = 'WebAssembly 不可用';
        continue;
      }
      if (typeof Capstone !== 'function') {
        _decoderReason = `${c} 导出不是构造函数`;
        continue;
      }
      try {
        const cs = new Capstone(Capstone.ARCH_X86 === undefined ? 3 : Capstone.ARCH_X86, 8);
        if (typeof cs.disasm !== 'function' && typeof cs.disasmSync !== 'function') {
          _decoderReason = `${c} 缺少 disasm/disasmSync`;
          continue;
        }
        cs.close && cs.close();
        _decoderMode = 'capstone-wasm';
        _decoderReason = `loaded ${c}`;
        return _decoderMode;
      } catch (err) {
        _decoderReason = `${c} 初始化失败: ${err && err.message}`;
      }
    } catch (err) {
      _decoderReason = _decoderReason || `${c} 不可解析`;
    }
  }
  _decoderMode = 'minimal';
  _decoderReason = _decoderReason || 'capstone-wasm 未随插件分发';
  return _decoderMode;
}

function selfCheck() {
  const problems = [];
  let abi = {
    debugEventSize: null,
    unionOffset: null,
    contextSize: null,
    memoryBasicInfoSize: null,
    moduleEntry32WSize: 1080,        // ABI-6（MODULEENTRY32W，win32.js 负责枚举，这里只报常量）
    processEntry32WSize: 568,        // ABI-7
    moduleInfoSize: 24,              // ABI-8（MODULEINFO）
    threadEntry32Size: null,
    ctxFlags: CTX_FLAGS,
    ctxFlagsFieldOffset: null,
    ripOffset: null,
    dr0: null,
    dr7: null,
    decoderMode: null,
    decoderReason: null,
    koffiVersion: null,
  };
  let w32abi = null;
  try {
    const inited = W32.init();
    if (!inited || !inited.ok) problems.push(`win32.init() 失败: ${inited && inited.error}`);
    w32abi = W32.abiReport();
    abi.win32Abi = w32abi && w32abi.ok !== false ? w32abi.data || w32abi : w32abi;
  } catch (err) {
    problems.push(`win32.abiReport() 失败: ${err && err.message}`);
  }
  try {
    const { koffi, T } = rt();
    abi.koffiVersion = typeof koffi.version === 'string' ? koffi.version : 'unknown';
    abi.debugEventSize = koffi.sizeof(T.DEBUG_EVENT);
    abi.unionOffset = koffi.offsetof(T.DEBUG_EVENT, 'u');
    abi.contextSize = koffi.sizeof(T.CONTEXT);
    abi.memoryBasicInfoSize = koffi.sizeof(T.MBI);
    abi.threadEntry32Size = koffi.sizeof(T.THREADENTRY32);
    abi.ctxFlagsFieldOffset = koffi.offsetof(T.CONTEXT, 'ContextFlags');
    abi.ripOffset = koffi.offsetof(T.CONTEXT, 'Rip');
    abi.dr0 = koffi.offsetof(T.CONTEXT, 'Dr0');
    abi.dr7 = koffi.offsetof(T.CONTEXT, 'Dr7');
  } catch (err) {
    problems.push(`koffi 引导失败: ${err && err.message}`);
  }
  abi.decoderMode = probeDecoder();
  abi.decoderReason = _decoderReason;

  if (abi.debugEventSize !== null && abi.debugEventSize !== 176) {
    problems.push(`sizeof(DEBUG_EVENT) != 176（实际 ${abi.debugEventSize}）`);
  }
  if (abi.unionOffset !== null && abi.unionOffset !== 16) {
    problems.push(`offsetof(DEBUG_EVENT,u) != 16（实际 ${abi.unionOffset}）`);
  }
  if (abi.contextSize !== null && abi.contextSize !== 1232) {
    problems.push(`sizeof(CONTEXT) != 1232（实际 ${abi.contextSize}）`);
  }
  if (abi.ctxFlagsFieldOffset !== null && abi.ctxFlagsFieldOffset !== 48) {
    problems.push(`ContextFlags 偏移 != 48（实际 ${abi.ctxFlagsFieldOffset}）`);
  }
  if (abi.ripOffset !== null && abi.ripOffset !== 248) {
    problems.push(`Rip 偏移 != 248（实际 ${abi.ripOffset}）`);
  }
  if (abi.dr7 !== null && abi.dr7 !== 112) {
    problems.push(`Dr7 偏移 != 112（实际 ${abi.dr7}）`);
  }
  if (abi.dr0 !== null && abi.dr0 !== 72) {
    problems.push(`Dr0 偏移 != 72（实际 ${abi.dr0}）`);
  }
  if (abi.memoryBasicInfoSize !== null && abi.memoryBasicInfoSize !== 48) {
    problems.push(`sizeof(MEMORY_BASIC_INFORMATION) != 48（实际 ${abi.memoryBasicInfoSize}）`);
  }
  if (abi.threadEntry32Size !== null && abi.threadEntry32Size !== 28) {
    problems.push(`sizeof(THREADENTRY32) != 28（实际 ${abi.threadEntry32Size}）`);
  }
  if (abi.ctxFlags !== W32.ctxFlagsFor(true)) {
    problems.push(`ctxFlags != CONTROL|INTEGER|DEBUG_REGISTERS（实际 0x${abi.ctxFlags.toString(16)}）`);
  }
  const denials = { LEN_CODE, RW_WRITE };
  if (denials.LEN_CODE[4] !== 0b11) problems.push('DR7 LEN0(4 字节) != 11b');
  if (denials.RW_WRITE !== 0b01) problems.push('DR7 RW0 != 01b（写断点）');

  abi.ok = problems.length === 0;
  abi.problems = problems;
  return abi;
}

function assertAbiOrThrow() {
  const abi = selfCheck();
  if (!abi.ok) {
    const layout = abi.problems.filter((p) => /DEBUG_EVENT|THREADENTRY32|MBI/.test(p));
    throw new WriterError(layout.length ? E.DEBUG_EVENT_LAYOUT : E.CONTEXT_FAILED,
      `调试器 ABI 自检失败，拒绝 attach：${abi.problems.join('; ')}`, { abi });
  }
  return abi;
}

// ---------------------------------------------------------------------------
// 进程 / 线程 / 上下文
// ---------------------------------------------------------------------------
function openProcess(pid, access) {
  const { lib } = rt();
  const h = lib.OpenProcess(access, 0, pid);
  if (!h) return null;
  return h;
}

function closeHandle(h) {
  if (!h) return;
  try { rt().lib.CloseHandle(h); } catch (_) { /* 已关闭 */ }
}

function processProbe(pid) {
  const { lib, koffi } = rt();
  const h = lib.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!h) {
    const err = lib.GetLastError();
    if (err === ERROR_ACCESS_DENIED) {
      return { alive: null, code: null, error: err, accessDenied: true,
        message: 'PROCESS_QUERY_LIMITED_INFORMATION 被拒绝（权限不足，不能据此判定进程已退出）' };
    }
    return { alive: false, code: null, error: err, accessDenied: false,
      message: `OpenProcess(${pid}) 失败 err=${err}（PID 不存在或无此权限）` };
  }
  try {
    const out = koffi.alloc('uint32', 1);
    if (!lib.GetExitCodeProcess(h, out)) {
      return { alive: null, code: null, error: lib.GetLastError(), accessDenied: false,
        message: 'GetExitCodeProcess 失败' };
    }
    const code = koffi.decode(out, 'uint32');
    return { alive: code === STILL_ACTIVE, code, error: 0, accessDenied: false, message: '' };
  } finally {
    closeHandle(h);
  }
}

function threadIds(pid) {
  const { lib, T, koffi } = rt();
  const snap = lib.CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
  if (!snap) return [];
  const out = [];
  try {
    let e = koffi.alloc(T.THREADENTRY32, 1);
    koffi.encode(e, T.THREADENTRY32, { dwSize: koffi.sizeof(T.THREADENTRY32) });
    let ok = lib.Thread32First(snap, e);
    while (ok) {
      const rec = koffi.decode(e, T.THREADENTRY32);
      if (rec.th32OwnerProcessID === pid) out.push(rec.th32ThreadID);
      koffi.encode(e, T.THREADENTRY32, { dwSize: koffi.sizeof(T.THREADENTRY32) });
      ok = lib.Thread32Next(snap, e);
    }
  } finally {
    closeHandle(snap);
  }
  return out;
}

function getContext(tid) {
  const { lib, T, koffi } = rt();
  const th = lib.OpenThread(THREAD_ALL_ACCESS, 0, tid);
  if (!th) return { ok: false, error: lib.GetLastError() };
  try {
    const ctx = koffi.alloc(T.CONTEXT, 1);
    koffi.encode(ctx, T.CONTEXT, { ContextFlags: CTX_FLAGS });
    if (!lib.GetThreadContext(th, ctx)) {
      return { ok: false, error: lib.GetLastError() };
    }
    const rec = koffi.decode(ctx, T.CONTEXT);
    if ((rec.ContextFlags >>> 0) !== (CTX_FLAGS >>> 0)) {
      return { ok: false, error: -1, flags: rec.ContextFlags };
    }
    return { ok: true, ctx: rec, raw: ctx };
  } finally {
    closeHandle(th);
  }
}

function setContext(tid, ctx) {
  const { lib, T, koffi } = rt();
  const th = lib.OpenThread(THREAD_ALL_ACCESS, 0, tid);
  if (!th) return { ok: false, error: lib.GetLastError() };
  try {
    const buf = koffi.alloc(T.CONTEXT, 1);
    koffi.encode(buf, T.CONTEXT, Object.assign({}, ctx, { ContextFlags: CTX_FLAGS }));
    if (!lib.SetThreadContext(th, buf)) return { ok: false, error: lib.GetLastError() };
    return { ok: true };
  } finally {
    closeHandle(th);
  }
}

function dr7For(size) {
  if (!(size in LEN_CODE)) {
    throw new WriterError(E.BAD_PARAM, `breakpointSize=${size} 必须是 1/2/4/8`);
  }
  return (1 << 0) | (RW_WRITE << 16) | (LEN_CODE[size] << 18);
}

function armThread(tid, target, size) {
  const got = getContext(tid);
  if (!got.ok) return { ok: false, error: got.error };
  const ctx = Object.assign({}, got.ctx, {
    Dr0: target, Dr1: 0, Dr2: 0, Dr3: 0, Dr6: 0, Dr7: dr7For(size),
  });
  const set = setContext(tid, ctx);
  return set.ok ? { ok: true, error: 0 } : { ok: false, error: set.error };
}

function clearThreadDr(tid) {
  const got = getContext(tid);
  if (!got.ok) return { ok: false, error: got.error };
  const ctx = Object.assign({}, got.ctx, {
    Dr0: 0, Dr1: 0, Dr2: 0, Dr3: 0, Dr6: 0, Dr7: 0,
  });
  const set = setContext(tid, ctx);
  return set.ok ? { ok: true, error: 0 } : { ok: false, error: set.error };
}

function disarmAll(pid, state) {
  // D-2/D-13：逐线程清 DR0..DR3/DR7，再复查；两轮之后仍有残留 → 记 cleanupError。
  const initial = threadIds(pid);
  const initialCount = initial.length;
  for (let pass = 0; pass < 2; pass += 1) {
    for (const tid of threadIds(pid)) clearThreadDr(tid);
  }
  const live = threadIds(pid);
  let cleared = 0;
  let residual = 0;
  const unverifiable = [];
  for (const tid of live) {
    const got = getContext(tid);
    if (!got.ok) {
      unverifiable.push(tid);
      continue;
    }
    if (Number(got.ctx.Dr7) !== 0 || Number(got.ctx.Dr0) !== 0) residual += 1;
    else cleared += 1;
  }
  // 清理期间已退出的线程不再持有 DR 状态，按「已清」计（否则 cleared/threads 会假性漂移）
  const vanished = Math.max(0, initialCount - live.length);
  state.dr7ClearedThreads = cleared + vanished;
  state.dr7VanishedThreads = vanished;
  state.dr7UnverifiableTids = unverifiable;
  state.residualBreakpoints = residual;
  if (residual > 0) {
    state.cleanupError = E.DEBUG_CLEANUP;
    state.cleanupMessage = `清理后仍有 ${residual} 个线程 DR7/DR0 非 0（禁止带断点 detach）`;
  }
}

function readProcessMemory(h, addr, size) {
  const { lib } = rt();
  // t60 实测坑：`size_t *` / `uint32 *` 出参必须传 Buffer，koffi 才会回填；
  // 传 koffi.alloc 的指针读回来恒为 0（Buffer 却已填好）→ 会静默「读到 0 字节」。
  const out = Buffer.alloc(Math.max(1, size));
  const got = Buffer.alloc(8);
  const ok = lib.ReadProcessMemory(h, addr, out, size, got);
  if (!ok) return null;
  const n = Number(got.readBigUInt64LE(0));
  if (n !== size) return null;
  return Buffer.from(out);
}

// ---------------------------------------------------------------------------
// x64 最小 store 解码器（DEP-3 的 fallback；与 find_writer.py decode_one 对齐）
// ---------------------------------------------------------------------------
function sx(value, bits) {
  const sign = 1 << (bits - 1);
  return (value ^ sign) - sign;
}

function decodeOne(buf, pos) {
  const n = buf.length;
  let i = pos;
  let rex = 0;
  let p66 = false, pF2 = false, pF3 = false;
  while (i < n) {
    const b = buf[i];
    if (b === 0x66) { p66 = true; i += 1; }
    else if (b === 0xF2) { pF2 = true; i += 1; }
    else if (b === 0xF3) { pF3 = true; i += 1; }
    else if (b === 0x2E || b === 0x36 || b === 0x3E || b === 0x26 || b === 0x64 || b === 0x65) i += 1;
    else if (b >= 0x40 && b <= 0x4F) { rex = b; i += 1; }
    else break;
  }
  if (i >= n) return null;
  const op = buf[i]; i += 1;
  let two = null;
  let isTwoByte = false;
  if (op === 0x0F) {
    if (i >= n) return null;
    two = buf[i]; i += 1; isTwoByte = true;
  }
  const rexW = !!(rex & 0x8);
  const rexR = !!(rex & 0x4);
  const rexX = !!(rex & 0x2);
  const rexB = !!(rex & 0x1);

  let mnem = null;
  let imm = 0;
  if (!isTwoByte) {
    if (op === 0x89) { mnem = 'mov'; imm = 0; }
    else if (op === 0x88) { mnem = 'mov'; imm = 0; }
    else if (op === 0x01) { mnem = 'add'; imm = 0; }
    else if (op === 0x29) { mnem = 'sub'; imm = 0; }
    else if (op === 0x09) { mnem = 'or'; imm = 0; }
    else if (op === 0x21) { mnem = 'and'; imm = 0; }
    else if (op === 0x31) { mnem = 'xor'; imm = 0; }
    else if (op === 0xC7) { mnem = 'mov'; imm = p66 ? 2 : 4; }
    else return null;
  } else {
    if (two === 0x11) {
      mnem = pF3 ? 'movss' : (pF2 ? 'movsd' : (p66 ? 'movupd' : 'movups'));
      imm = 0;
    } else if (two === 0x29) {
      mnem = p66 ? 'movapd' : 'movaps'; imm = 0;
    } else if (two === 0x2B) {
      mnem = p66 ? 'movntpd' : 'movntps'; imm = 0;
    } else if (two === 0xB6 || two === 0xBE) {
      mnem = 'movzx'; imm = 0;
    } else return null;
  }

  if (i >= n) return null;
  const modrm = buf[i]; i += 1;
  const mod = (modrm >> 6) & 0x3;
  const reg = ((modrm >> 3) & 0x7) + (rexR ? 8 : 0);
  const rmLow = modrm & 0x7;
  const rm = rmLow + (rexB ? 8 : 0);

  if (mod === 3) {
    return { length: i - pos, mnemonic: mnem, isMemoryWrite: false, regOperand: reg,
      base: null, index: null, scale: 0, disp: 0, ripRelative: false, form: '[reg]' };
  }

  let base = null;
  let index = null;
  let scale = 0;
  let disp = 0;
  let ripRelative = false;

  if (rmLow === 0x4) {
    if (i >= n) return null;
    const sib = buf[i]; i += 1;
    scale = 1 << ((sib >> 6) & 0x3);
    const idx = ((sib >> 3) & 0x7) + (rexX ? 8 : 0);
    const bse = (sib & 0x7) + (rexB ? 8 : 0);
    index = (((sib >> 3) & 0x7) === 4 && !rexX) ? null : idx;
    base = ((sib & 0x7) === 0x5 && mod === 0) ? null : bse;
  } else if (rmLow === 0x5 && mod === 0) {
    ripRelative = true;
  } else {
    base = rm;
  }

  if (mod === 1) {
    if (i >= n) return null;
    disp = sx(buf[i], 8); i += 1;
  } else if (mod === 2) {
    if (i + 4 > n) return null;
    disp = sx(buf.readInt32LE(i), 32); i += 4;
  }
  if (ripRelative) {
    if (i + 4 > n) return null;
    disp = sx(buf.readInt32LE(i), 32); i += 4;
  }
  if (imm) {
    if (i + imm > n) return null;
    i += imm;
  }

  let form = '';
  if (ripRelative) form = '[rip+disp]';
  else if (index !== null) form = disp ? '[reg+reg*scale+disp]' : '[reg+reg*scale]';
  else if (base !== null) form = disp ? '[reg+disp]' : '[reg]';

  const dispText = disp === 0 ? '' : (disp > 0 ? `+${disp.toString(16)}` : `-${(-disp).toString(16)}`);
  let opText;
  if (ripRelative) opText = `[rip${dispText}]`;
  else if (index !== null && base !== null) opText = `[${REG64[base]}+${REG64[index]}*${scale}${dispText}]`;
  else if (index !== null) opText = `[${REG64[index]}*${scale}${dispText}]`;
  else if (base !== null) opText = `[${REG64[base]}${dispText}]`;
  else opText = '[?]';

  let srcText;
  if (op === 0xC7) srcText = 'imm';
  else if (isTwoByte) srcText = `xmm${reg}`;
  else srcText = rexW ? REG64[reg] : REG32[reg];

  return { length: i - pos, mnemonic: mnem, isMemoryWrite: true,
    regOperand: reg, base, index, scale, disp, ripRelative, form, opText, srcText };
}

function findInstructionBefore(readFn, rip, lookBack) {
  const lb = lookBack || 15;
  let start = rip - lb;
  let buf = readFn(start, lb);
  if (!buf || buf.length !== lb) {
    start = rip - (lb + 1);
    buf = readFn(start, lb + 1);
    if (!buf) return null;
  }
  const span = buf.length;
  let best = null;
  for (let p = 0; p < span; p += 1) {
    const d = decodeOne(buf, p);
    if (!d || p + d.length !== span) continue;
    if (!d.isMemoryWrite) continue;
    const cand = Object.assign({}, d, { start: start + p, bytes: buf.subarray(p, p + d.length) });
    if (!best || cand.start < best.start) best = cand;
  }
  return best;
}

// ---------------------------------------------------------------------------
// findWriter（与 find_writer.py 同构）
// ---------------------------------------------------------------------------
function num(v) {
  if (typeof v === 'bigint') return Number(v);
  return Number(v || 0);
}

function registerSnapshot(ctx, baseIdx, indexIdx) {
  const names = [];
  if (baseIdx !== null && baseIdx !== undefined) names.push(REG64[baseIdx]);
  if (indexIdx !== null && indexIdx !== undefined) names.push(REG64[indexIdx]);
  names.push('rip');
  const out = {};
  for (const n of names) {
    if (n === 'rip') out.rip = num(ctx.Rip);
    else out[n] = num(ctx[n.charAt(0).toUpperCase() + n.slice(1)]);
  }
  return out;
}

function exceptionAddress(ev) {
  // EXCEPTION_RECORD.ExceptionAddress 在 DEBUG_EVENT.u 的偏移 16（u 前是 4 个 DWORD 的
  // ExceptionCode/Flags/Record/Address：16 是 Address 相对 u 的偏移）。
  try {
    const u = Buffer.from((ev && ev.u) || []);
    if (u.length < 24) return null;
    const addr = u.readBigUInt64LE(16);
    return `0x${addr.toString(16).toUpperCase()}`;
  } catch (_) {
    return null;
  }
}

function handleHit(pid, tid, ev, target, size, readFn) {
  const exAddr = exceptionAddress(ev);
  const got = getContext(tid);
  if (!got.ok) {
    return { ok: false, rejected: {
      reason: 'get-context-failed', tid, exceptionAddress: exAddr,
      message: `GetThreadContext(线程 ${tid}) 失败 err=${got.error}`,
    } };
  }
  const rip = num(got.ctx.Rip);
  const instr = findInstructionBefore(readFn, rip);
  if (!instr) {
    // 解不出指令时也要能事后解释：给出「尝试解码的原始字节窗口」与异常地址。
    const windowStart = rip - 15;
    const raw = readFn(windowStart, 15);
    const bytesHex = raw && raw.length
      ? raw.toString('hex').toUpperCase().replace(/..(?!$)/g, '$& ')
      : null;
    return { ok: false, rejected: {
      reason: 'decode-failed', rip: `0x${rip.toString(16).toUpperCase()}`, tid,
      exceptionAddress: exAddr,
      decodeWindow: `0x${windowStart.toString(16).toUpperCase()}..0x${rip.toString(16).toUpperCase()}`,
      registerValue: null, objectBase: null, expectedTarget: null,
      instruction: bytesHex
        ? `<undecoded ${raw.length}B @0x${windowStart.toString(16).toUpperCase()}: ${bytesHex}>`
        : `<undecoded: read failed @0x${windowStart.toString(16).toUpperCase()}>`,
      message: '命中断点但向前 15 字节内没有解出写内存指令（E_ANCHOR_DECODE）',
    } };
  }
  const regs = registerSnapshot(got.ctx, instr.base, instr.index);
  if (instr.ripRelative || instr.base === null) {
    return { ok: false, rejected: {
      reason: 'non-register-base', rip: `0x${rip.toString(16).toUpperCase()}`, tid,
      exceptionAddress: exAddr,
      instruction: instr.bytes.toString('hex').toUpperCase().replace(/..(?!$)/g, '$& '),
      registerValue: null, objectBase: null, expectedTarget: null,
      message: 'RIP 相对/无基址写法不在 R2 白名单（E_ANCHOR_DECODE）',
    } };
  }
  const baseValue = regs[REG64[instr.base]];
  let objectBase = baseValue;
  if (instr.index !== null && regs[REG64[instr.index]] !== undefined) {
    objectBase += regs[REG64[instr.index]] * instr.scale;
  }
  const fieldOffset = instr.disp;
  const expected = objectBase + fieldOffset;
  if (expected !== target) {
    return { ok: false, rejected: {
      reason: 'self-check-mismatch', tid, exceptionAddress: exAddr,
      instruction: `${instr.mnemonic} ${instr.opText}, ${instr.srcText}`,
      registerValue: `0x${baseValue.toString(16).toUpperCase()}`,
      objectBase: `0x${objectBase.toString(16).toUpperCase()}`,
      fieldOffset,
      expectedTarget: `0x${expected.toString(16).toUpperCase()}`,
      actualTarget: `0x${target.toString(16).toUpperCase()}`,
      rip: `0x${rip.toString(16).toUpperCase()}`,
      message: 'objectBase + fieldOffset != target（写的是别的字段/寄存器已被改写）',
    } };
  }
  const anchor = {
    instruction: `${instr.mnemonic} ${instr.opText}, ${instr.srcText}`,
    instructionBytes: instr.bytes.toString('hex').toUpperCase().replace(/..(?!$)/g, '$& '),
    mnemonic: instr.mnemonic,
    opStr: `${instr.opText}, ${instr.srcText}`,
    fieldOffset,
    baseRegister: REG64[instr.base],
    baseRegisterIsTarget: baseValue === target,
    registerValue: `0x${baseValue.toString(16).toUpperCase()}`,
    registers: Object.fromEntries(Object.entries(regs).map(([k, v]) => [k, `0x${v.toString(16).toUpperCase()}`])),
    writeSize: size,
    hitCount: 1,
    decodeForm: instr.form,
    rip: `0x${rip.toString(16).toUpperCase()}`,
    tid,
    moduleRva: null,
  };
  return { ok: true, anchor };
}

function fillModuleRva(anchor, pid) {
  // 写入指令自身的模块 RVA（供 AOB 重新定位）；枚举失败不致命
  try {
    const h = openProcess(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ);
    if (!h) return;
    closeHandle(h);
    const rip = parseInt(String(anchor.rip), 16);
    const mods = enumerateModules(pid);
    const hit = mods.find((m) => rip >= m.base && rip < m.base + m.size);
    if (hit) {
      anchor.moduleRva = rip - hit.base;
      anchor.module = hit.name;
    }
  } catch (_) { /* 诊断字段，失败不影响主结果 */ }
}

function moduleName(pid, hModule) {
  // 尽力取模块名（psapi 不可用/签名不匹配时退化为 "module"）
  const { lib, koffi } = rt();
  try {
    const psapi = koffi.load('psapi.dll');
    const GetModuleBaseNameW = psapi.func('uint32 GetModuleBaseNameW(void *, uint64, _Out_ char16_t *, uint32)');
    const h = lib.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid);
    if (!h) return 'module';
    try {
      const buf = koffi.alloc('char16_t', 260);
      const n = Number(GetModuleBaseNameW(h, hModule, buf, 520));
      if (!n) return 'module';
      let name = '';
      try {
        name = String(koffi.decode(buf, 'char16_t', n) || '');
      } catch (_) {
        name = '';
      }
      return name.replace(/\u0000[\s\S]*$/, '') || 'module';
    } finally {
      closeHandle(h);
    }
  } catch (_) {
    return 'module';
  }
}

/**
 * 主模块范围。用 `VirtualQueryEx` 里的 `MEM_IMAGE` 区推导：
 * 主模块 = 地址最小的 image AllocationBase，范围 = 该镜像所有区的首尾。
 * （完整模块枚举属于 win32.js 的职责；writer 只需要「主模块 base/size」两件事。）
 */
function enumerateModules(pid) {
  const regions = enumerateRegions(pid);
  const imgs = regions.filter((r) => r.type === 0x1000000);   // MEM_IMAGE
  if (!imgs.length) return [];
  const base = Math.min(...imgs.map((r) => r.allocationBase || r.base));
  const end = Math.max(...imgs.map((r) => r.base + r.size));
  const name = moduleName(pid, base);
  return [{ base, size: end - base, name }];
}

const TEST_SEAM_ENV = 'TF_WRITER_TEST_SEAM';

/** 测试接缝守卫：生产路径（无 TF_WRITER_TEST_SEAM=1）下 `_` 前缀键一律 E_BAD_PARAM。 */
function assertNoTestSeamKeys(o) {
  const underscore = Object.keys(o).filter((k) => k.startsWith('_'));
  if (!underscore.length) return;
  if (process.env[TEST_SEAM_ENV] === '1') return;
  throw new WriterError(E.BAD_PARAM,
    `未知参数 ${underscore.join(', ')}（'_' 前缀为测试接缝，仅 ${TEST_SEAM_ENV}=1 时可用）`);
}

function findWriter(opts) {
  const o = opts || {};
  assertNoTestSeamKeys(o);
  const pid = Number(o.pid);
  const target = Number(o.target);
  if (!Number.isFinite(pid) || pid <= 0) {
    throw new WriterError(E.BAD_PARAM, 'pid 必须是正整数');
  }
  if (!Number.isFinite(target) || target <= 0) {
    throw new WriterError(E.BAD_PARAM, 'target 必须是正地址');
  }
  const breakpointSize = Number(o.breakpointSize || 4);
  if (!(breakpointSize in LEN_CODE)) {
    throw new WriterError(E.BAD_PARAM, `breakpointSize=${o.breakpointSize} 必须是 1/2/4/8`);
  }
  const timeoutMs = Number(o.timeoutMs === undefined ? TIMEOUT_MS_DEFAULT : o.timeoutMs);
  if (!(timeoutMs >= 1000 && timeoutMs <= TIMEOUT_MS_HARD)) {
    throw new WriterError(E.BAD_PARAM, `timeoutMs 必须在 1000..${TIMEOUT_MS_HARD}（收到 ${timeoutMs}）`);
  }
  const maxHits = Math.max(1, Math.min(Number(o.maxHits || 3), 10));
  const keepDebugger = !!o.keepDebuggerAttached;

  // ABI 自检必须在 attach 之前（不符即拦下）
  assertAbiOrThrow();

  const { lib, koffi } = rt();
  const warnings = [];
  const errors = [];
  const rejected = [];
  let anchor = null;

  const probe = processProbe(pid);
  if (probe.alive === false) {
    throw new WriterError(E.TARGET_EXITED, `目标进程 ${pid} 已不在运行（err=${probe.error}）`);
  }
  if (probe.alive === null) {
    errors.push({ code: E.WRITE_DENIED, error: probe.error,
      message: `存活探测权限不足（${probe.message}），继续尝试挂断点` });
  }

  const vmHandle = lib.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid);
  if (!vmHandle) {
    throw new WriterError(E.WRITE_DENIED, `OpenProcess(${pid}) 失败 err=${lib.GetLastError()}`);
  }

  const state = {
    carrier: 'windows-debug-api',
    contextFlags: `0x${CTX_FLAGS.toString(16).padStart(8, '0')}`,
    contextFlagsFieldOffset: koffi.offsetof(rt().T.CONTEXT, 'ContextFlags'),
    decoderMode: _decoderMode,
    attached: false,
    detached: false,
    dr7ClearedThreads: 0,
    residualBreakpoints: 0,
    threads: 0,
    armed: 0,
    failedTids: [],
    partialArm: null,
    hits: 0,
    continues: 0,
    pidBefore: pid,
    pidAfter: pid,
  };

  const readFn = (addr, size) => readProcessMemory(vmHandle, addr, size);
  let attached = false;

  try {
    if (!lib.DebugActiveProcess(pid)) {
      const err = lib.GetLastError();
      throw new WriterError(err === ERROR_ACCESS_DENIED ? E.WRITE_DENIED : E.DEBUGGER_BUSY,
        `DebugActiveProcess(${pid}) 失败 err=${err}`);
    }
    attached = true;
    state.attached = true;
    // D-4 关键：调试器退出时不要连带杀掉被调试进程
    lib.DebugSetProcessKillOnExit(0);

    const tids = threadIds(pid);
    state.threads = tids.length;
    const armedTids = [];
    const failedTids = [];
    // D-12 门禁的两条分支（armed==0 / partial-arm）需要「人为让部分线程挂断失败」才能覆盖。
    // 该接缝因此**只在测试进程**可达：必须同时满足 `TF_WRITER_TEST_SEAM=1` 且键名以 `_` 开头，
    // 生产调用（无该环境变量）下任何 `_` 前缀键都按未知参数报 E_BAD_PARAM。
    const simFail = o._simulateArmFailure;
    let simIndex = 0;
    for (const tid of tids) {
      let arm;
      if (simFail === 'all') {
        arm = { ok: false, error: 5 };
      } else if (typeof simFail === 'number' && simIndex >= simFail) {
        arm = { ok: false, error: 5 };
      } else {
        arm = armThread(tid, target, breakpointSize);
      }
      simIndex += 1;
      if (arm.ok) armedTids.push(tid);
      else {
        failedTids.push(tid);
        errors.push({ code: E.WRITE_DENIED, tid, error: arm.error,
          message: `线程 ${tid} 设置 DR0/DR7 失败（GetThreadContext/SetThreadContext err=${arm.error}）` });
      }
    }
    state.armed = armedTids.length;
    state.failedTids = failedTids;
    if (tids.length && armedTids.length < tids.length) {
      state.partialArm = { armed: armedTids.length, threads: tids.length, failedTids };
    }
    // D-12 / TF-55-02：一个线程都没挂上 → 立即失败，不进等待循环
    if (!armedTids.length) {
      throw new WriterError(E.WRITE_DENIED,
        `所有线程挂断点均失败（threads=${tids.length}, failedTids=[${failedTids.join(',')}]）—— 立即中止，不进入等待循环`);
    }
    if (armedTids.length < tids.length) warnings.push('partial-arm');

    const deadline = Date.now() + timeoutMs;
    const ev = koffi.alloc(rt().T.DEBUG_EVENT, 1);
    let hitCount = 0;
    let firstSeen = false;

    for (;;) {
      const remain = deadline - Date.now();
      if (remain <= 0) break;
      koffi.encode(ev, rt().T.DEBUG_EVENT, { dwDebugEventCode: 0, dwProcessId: 0, dwThreadId: 0 });
      const ok = lib.WaitForDebugEvent(ev, remain);
      if (!ok) {
        const err = lib.GetLastError();
        if (err === ERROR_SEM_TIMEOUT || err === 0) break;
        throw new WriterError(E.TARGET_EXITED, `WaitForDebugEvent 失败 err=${err}`);
      }
      const rec = koffi.decode(ev, rt().T.DEBUG_EVENT);
      const code = rec.dwDebugEventCode;
      const tid = rec.dwThreadId;
      if (process.env.TF_W_DEBUG) {
        const uu = Buffer.from(rec.u || []);
        console.error('[w-dbg] event', code, 'tid', tid, 'pid', rec.dwProcessId,
          'exc', uu.length >= 4 ? '0x' + uu.readUInt32LE(0).toString(16) : 'n/a');
      }
      let continueStatus = DBG_CONTINUE;
      try {
        if (code === 1) {                      // EXCEPTION_DEBUG_EVENT
          const u = Buffer.from(rec.u);
          const excCode = u.readUInt32LE(0) >>> 0;
          if (excCode === EXCEPTION_SINGLE_STEP) {
            state.hits += 1;
            const hit = handleHit(pid, tid, rec, target, breakpointSize, readFn);
            if (hit.ok) {
              hitCount += 1;
              state.hitCount = hitCount;
              anchor = hit.anchor;
              if (!firstSeen) {
                firstSeen = true;
                disarmAll(pid, state);         // 首次有效命中后立刻 disarm，避免 DR6 串味
              }
            } else {
              rejected.push(hit.rejected);
            }
          } else if ((excCode & 0xFFFFFFFF) === 0x80000003) {
            // attach 时系统注入的初始断点（EXCEPTION_BREAKPOINT）：必须以 DBG_CONTINUE
            // 继续，交给默认处理器；用 NOT_HANDLED 会直接把目标进程带走（D-4 违规）。
            continueStatus = DBG_CONTINUE;
          } else {
            // 首轮异常交回目标自己的处理器；二次异常（firstChance=0）才放行给系统。
            const firstChance = u.length >= 156 ? u.readUInt32LE(152) : 1;
            continueStatus = firstChance ? DBG_CONTINUE : DBG_EXCEPTION_NOT_HANDLED;
          }
        } else if (code === 2 || code === 3) {  // CREATE_THREAD / CREATE_PROCESS
          const arm = armThread(tid, target, breakpointSize);
          if (!arm.ok) {
            errors.push({ code: E.WRITE_DENIED, tid, error: arm.error,
              message: `新线程 ${tid} 挂断点失败 err=${arm.error}` });
          }
        } else if (code === 5) {                // EXIT_PROCESS
          throw new WriterError(E.TARGET_EXITED, '目标进程在捕获写入前退出');
        }
      } finally {
        // ContinueDebugEvent(dwProcessId, dwThreadId, dwContinueStatus) —— 三个参数，
        // 多传一个会把实参错位，调试对象会一直停在事件里（表现为"只有 CREATE_PROCESS 一个事件"）。
        lib.ContinueDebugEvent(rec.dwProcessId || pid, tid, continueStatus);
        state.continues += 1;
      }
      if (anchor) break;
      if (hitCount >= maxHits) break;
    }
  } finally {
    // D-2 / D-13：逐线程清 DR，然后无条件 detach（keep 时只跳过 detach）
    try {
      disarmAll(pid, state);
    } finally {
      if (attached && !keepDebugger) {
        lib.DebugActiveProcessStop(pid);
        state.detached = true;
      } else if (attached) {
        state.detached = false;
      }
      const probeAfter = processProbe(pid);
      state.pidAfter = pid;
      state.aliveProbeAfter = probeAfter;
      state.aliveAfter = probeAfter.alive === null ? true : !!probeAfter.alive;
      state.aliveUnknown = probeAfter.alive === null;
      closeHandle(vmHandle);
    }
  }

  if (!state.aliveAfter) {
    throw new WriterError(E.TARGET_EXITED, '清理后目标进程不在了（D-4 禁止的失败模式）');
  }
  if (state.detached === false && !keepDebugger) {
    throw new WriterError(E.DEBUG_CLEANUP, 'detach 未完成');
  }
  if (state.cleanupError) {
    throw new WriterError(state.cleanupError, state.cleanupMessage || '调试器清理失败');
  }
  if (anchor) fillModuleRva(anchor, pid);

  const ok = !!anchor && warnings.indexOf('partial-arm') < 0;
  const result = {
    scanSpecVersion: SCAN_SPEC_VERSION,
    capability: 'find-writer',
    stage: 'findWriter',
    ok,
    target: `0x${target.toString(16).toUpperCase()}`,
    params: { breakpointSize, timeoutMs, maxHits, keepDebuggerAttached: keepDebugger },
    debug: state,
    anchor,
    rejected,
    warnings,
    errors,
  };
  if (!anchor) {
    result.errors = result.errors.concat([{
      code: E.WRITER_TIMEOUT,
      message: `在 ${timeoutMs} ms 内没有捕获到对 0x${target.toString(16).toUpperCase()} 的硬件写命中`,
    }]);
    result.warnings = result.warnings.concat(['E_BP_TIMEOUT-alias']);
  }
  return result;
}

// ---------------------------------------------------------------------------
// climb（复用 pointermap.js；缺失时内置等价实现）
// ---------------------------------------------------------------------------
function loadPointerMap() {
  try {
    const mod = require('./pointermap.js');
    if (mod && typeof mod.climbFromObjectBase === 'function') return mod;
  } catch (_) { /* 尚未落地或不可用 */ }
  return null;
}

function isExecutable(protect) {
  const p = protect & 0xFF;
  return p === 0x10 || p === 0x20 || p === 0x40 || p === 0x80;
}

function enumerateRegions(pid) {
  const { lib, T, koffi } = rt();
  const h = lib.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid);
  if (!h) return [];
  const out = [];
  try {
    let addr = 0;
    const limit = 0x7FFFFFFF0000;
    for (let guard = 0; guard < 20000 && addr < limit; guard += 1) {
      const mbi = koffi.alloc(T.MBI, 1);
      const got = Number(lib.VirtualQueryEx(h, addr, mbi, koffi.sizeof(T.MBI)));
      if (!got) break;
      const rec = koffi.decode(mbi, T.MBI);
      const base = num(rec.BaseAddress);
      const size = num(rec.RegionSize);
      if (!size) break;
      if (rec.State === MEM_COMMIT && !(rec.Protect & PAGE_GUARD) && !(rec.Protect & PAGE_NOACCESS)) {
        out.push({ base, size, protect: rec.Protect, executable: isExecutable(rec.Protect),
          allocationBase: num(rec.AllocationBase), type: rec.Type });
      }
      addr = base + size;
      if (addr <= base) break;
    }
  } finally {
    closeHandle(h);
  }
  return out;
}

function moduleRange(pid) {
  try {
    const mods = enumerateModules(pid);
    if (!mods.length) return null;
    return mods[0];
  } catch (_) {
    return null;
  }
}

function buildSlotMap(pid) {
  const { lib } = rt();
  const h = lib.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid);
  if (!h) return { slots: new Map(), regions: [] };
  const regions = enumerateRegions(pid);
  const mod = moduleRange(pid);
  const slots = new Map();      // value -> [storage]
  try {
    for (const r of regions) {
      // 代码页不进指针图（第一道防线）；本模块 RWX 数据页例外（链接器常见）
      const selfModuleRwx = !!(mod && r.base >= mod.base && r.base < mod.base + mod.size && (r.protect & 0xFF) === 0x40);
      if (r.executable && !selfModuleRwx) continue;
      const chunk = 1 << 20;
      for (let off = 0; off < r.size; off += chunk) {
        const want = Math.min(chunk, r.size - off);
        const buf = readProcessMemory(h, r.base + off, want);
        if (!buf) continue;
        for (let i = 0; i + 8 <= buf.length; i += 8) {
          const v = buf.readBigUInt64LE(i);
          if (v < BigInt(MIN_POINTER_VALUE) || v > BigInt(0x7FFFFFFEFFFF)) continue;
          const key = v.toString();
          const arr = slots.get(key);
          if (arr) arr.push(r.base + off + i);
          else slots.set(key, [r.base + off + i]);
        }
      }
    }
  } finally {
    closeHandle(h);
  }
  return { slots, regions, module: mod };
}

function builtinClimb(pid, objectBase, fieldOffset, opts) {
  const o = opts || {};
  const maxLevels = Number(o.maxLevels || MAX_LEVELS_DEFAULT);
  const windowMax = Number(o.windowMax === undefined ? WINDOW_MAX_DEFAULT : o.windowMax);
  const maxBranch = Number(o.maxBranchPerLevel || MAX_BRANCH_DEFAULT);
  const maxNodes = Number(o.maxClimbNodes || MAX_NODES_DEFAULT);
  if (!(maxLevels >= 1 && maxLevels <= MAX_LEVELS_HARD)) {
    throw new WriterError(E.BAD_PARAM, `maxLevels 必须在 1..${MAX_LEVELS_HARD}（收到 ${maxLevels}）`);
  }
  if (!(windowMax >= 0 && windowMax <= WINDOW_MAX_HARD)) {
    throw new WriterError(E.BAD_PARAM, `windowMax 必须在 0..${WINDOW_MAX_HARD}（收到 ${windowMax}）`);
  }
  const { slots, regions, module } = buildSlotMap(pid);
  const inModule = (a) => !!(module && a >= module.base && a < module.base + module.size);
  const regionOf = (a) => regions.find((r) => a >= r.base && a < r.base + r.size) || null;
  const rootExec = (a) => {
    const r = regionOf(a);
    return !!(r && r.executable);
  };

  const warnings = [];
  const rejected = [];
  const chains = [];
  const visited = new Set([objectBase]);
  let nodes = 1;
  let budgetHit = false;
  const results = [];

  const candidates = (node, kind) => {
    const out = [];
    if (kind === 'exact') {
      const arr = slots.get(String(node)) || [];
      for (const slot of arr) out.push({ storage: slot, offset: 0, matchKind: 'exact' });
    } else {
      const lo = Math.max(0, node - windowMax);
      const hi = node + windowMax;
      for (const [key, arr] of slots) {
        const v = Number(key);
        if (v < lo || v > hi) continue;
        const off = node - v;
        if (off === 0 || Math.abs(off) > windowMax) continue;
        for (const slot of arr) out.push({ storage: slot, offset: off, matchKind: 'window' });
      }
    }
    const keep = [];
    for (const c of out) {
      const rr = regionOf(c.storage);
      if (!rr) {
        rejected.push({ level: null, storage: `0x${c.storage.toString(16).toUpperCase()}`,
          reason: 'unreadable', target: `0x${node.toString(16).toUpperCase()}`,
          offset: c.offset, matchKind: c.matchKind });
        continue;
      }
      if (rr.executable && !inModule(c.storage)) {
        rejected.push({ level: null, storage: `0x${c.storage.toString(16).toUpperCase()}`,
          reason: 'executable', target: `0x${node.toString(16).toUpperCase()}`,
          offset: c.offset, matchKind: c.matchKind });
        continue;
      }
      keep.push(c);
    }
    keep.sort((a, b) => (Math.abs(a.offset) - Math.abs(b.offset)) || (a.storage - b.storage));
    return keep;
  };

  if (inModule(objectBase)) {
    const exec = rootExec(objectBase);
    const chain = {
      base: `${module.name || 'module'}+0x${(objectBase - (module ? module.base : 0)).toString(16).toUpperCase()}`,
      baseRva: objectBase - (module ? module.base : 0),
      baseAbsolute: `0x${objectBase.toString(16).toUpperCase()}`,
      baseRegion: { protect: `0x${((regionOf(objectBase) || {}).protect || 0).toString(16).padStart(2, '0')}`,
        executable: exec, module: module ? module.name : null },
      offsets: [Number(fieldOffset || 0)],
      fieldOffset: Number(fieldOffset || 0),
      depth: 1,
      normalization: 'appended',
      resolveMode: 'static-object',
      staticObject: true,
      confidence: 0.75,
      usable: !exec,
      baseExecutable: exec,
      relocationVerified: false,
      levels: [],
      warnings: exec ? ['base-in-executable-page'] : ['static-object'],
    };
    return {
      ok: true,
      source: 'builtin',
      chains: [chain],
      climb: { visited: 1, nodes: 1, maxLevels, windowMax, maxBranchPerLevel: maxBranch,
        maxClimbNodes: maxNodes, rootPolicy: 'module-non-exec', budgetHit: false },
      rejected: [],
      warnings: chain.warnings.slice(),
      errors: [],
    };
  }

  const queue = [{ node: objectBase, levels: [] }];
  while (queue.length) {
    const cur = queue.shift();
    const lvl = cur.levels.length + 1;
    if (lvl > maxLevels) { budgetHit = true; break; }
    if (cur.levels.length && inModule(cur.node)) {
      results.push({ base: cur.node, levels: cur.levels });
      if (results.length >= 4) break;
      continue;
    }
    let cands = candidates(cur.node, 'exact');
    if (!cands.length && windowMax > 0) {
      cands = candidates(cur.node, 'window');
      if (cands.length) warnings.push(`window-match@level${lvl}`);
    }
    if (!cands.length) {
      rejected.push({ level: lvl, reason: 'dead-end', target: `0x${cur.node.toString(16).toUpperCase()}` });
      continue;
    }
    let taken = 0;
    for (const c of cands) {
      if (taken >= Math.max(1, maxBranch)) { warnings.push(`branch-truncated@level${lvl}`); break; }
      if (visited.has(c.storage)) continue;
      if (nodes >= maxNodes) { budgetHit = true; break; }
      visited.add(c.storage);
      nodes += 1;
      taken += 1;
      queue.push({ node: c.storage, levels: cur.levels.concat([{
        level: lvl, storage: c.storage, target: cur.node, offset: c.offset,
        matchKind: c.matchKind, readable: true,
      }]) });
    }
    if (budgetHit) break;
  }
  if (budgetHit) warnings.push('E_BUDGET');

  for (const r of results) {
    const walk = r.levels.slice().reverse().map((l) => l.offset);
    if (!walk.length) walk.push(0);
    walk[walk.length - 1] += Number(fieldOffset || 0);       // appended：并入 fieldOffset
    const exec = rootExec(r.base);
    const conf = Math.max(0, Math.min(1, Math.round((0.60 + 0.10 + 0.05
      - 0.05 * Math.min(3, r.levels.filter((l) => l.matchKind === 'window').length)) * 100) / 100));
    chains.push({
      base: `${module ? module.name : 'module'}+0x${(r.base - (module ? module.base : 0)).toString(16).toUpperCase()}`,
      baseRva: r.base - (module ? module.base : 0),
      baseAbsolute: `0x${r.base.toString(16).toUpperCase()}`,
      baseRegion: { protect: `0x${((regionOf(r.base) || {}).protect || 0).toString(16).padStart(2, '0')}`,
        executable: exec, module: module ? module.name : null },
      offsets: walk,
      fieldOffset: Number(fieldOffset || 0),
      depth: walk.length,
      normalization: 'appended',
      confidence: conf,
      usable: !exec,
      baseExecutable: exec,
      relocationVerified: false,
      levels: r.levels,
      warnings: exec ? ['base-in-executable-page'] : [],
    });
  }
  chains.sort((a, b) => (a.depth - b.depth) || (b.confidence - a.confidence));
  return {
    ok: chains.length > 0,
    source: 'builtin',
    chains,
    climb: { visited: visited.size, nodes, maxLevels, windowMax, maxBranchPerLevel: maxBranch,
      maxClimbNodes: maxNodes, rootPolicy: 'module-non-exec', budgetHit },
    rejected,
    warnings,
    errors: chains.length ? [] : [{ code: E.NO_RESULT,
      message: `从 0x${objectBase.toString(16).toUpperCase()} 起没有任何候选能爬到模块静态根` }],
  };
}

function resolveChain(pid, base, offsets, anchor) {
  const { lib } = rt();
  const h = lib.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid);
  if (!h) return null;
  try {
    const anchorMode = !!(anchor && (anchor.resolveMode === 'static-object' || anchor._resolveMode === 'static-object'));
    if (anchorMode) return base + Number((offsets && offsets[offsets.length - 1]) || 0);
    const first = readProcessMemory(h, base, 8);
    if (!first) return null;
    let cur = Number(first.readBigUInt64LE(0));
    for (let i = 0; i < offsets.length; i += 1) {
      cur += Number(offsets[i]);
      if (i < offsets.length - 1) {
        const nxt = readProcessMemory(h, cur, 8);
        if (!nxt) return null;
        cur = Number(nxt.readBigUInt64LE(0));
      }
    }
    return cur;
  } finally {
    closeHandle(h);
  }
}

function climbFromObjectBase(pid, objectBase, fieldOffset, opts) {
  // 复用 t60 的 pointermap.js（MOD-1 意义上的「不重复实现」）：它吃 win32 Session、
  // 返回 ok({...}) 包装。成果为空时（例如对象本身就在模块镜像里、没有槽位持有它），
  // 退回本模块内置实现（含 static-object 捷径），保证 writer-anchored 路径不空转。
  const pm = loadPointerMap();
  if (pm && typeof pm.climbFromObjectBase === 'function') {
    let session = null;
    try {
      const opened = W32.openProcess(pid);
      if (opened && opened.ok !== false) {
        session = opened.data || opened;
        const res = pm.climbFromObjectBase(session, objectBase, fieldOffset, opts || {});
        const data = (res && res.ok && (res.data || res.chains)) ? (res.data || res) : null;
        if (data && Array.isArray(data.chains) && data.chains.length) {
          return Object.assign({ source: 'pointermap.js' }, data);
        }
      }
    } catch (_) {
      /* 落到内置实现 */
    } finally {
      if (session && typeof session.close === 'function') session.close();
    }
  }
  return builtinClimb(pid, objectBase, fieldOffset, opts);
}

/** writer-anchored 的完整链路：先抓 anchor，再从对象基址爬升。 */
function findChainsWriteAnchored(opts) {
  const o = opts || {};
  const pid = Number(o.pid);
  const target = Number(o.target);
  const found = o.anchor ? { ok: true, anchor: o.anchor, rejected: [], warnings: [], debug: o.debug || null, errors: [] }
    : findWriter({ pid, target, breakpointSize: o.breakpointSize,
      timeoutMs: o.timeoutMs, maxHits: o.maxHits });
  if (!found.anchor) {
    return {
      scanSpecVersion: SCAN_SPEC_VERSION,
      capability: 'pointer-scan',
      stage: 'findChainsWriteAnchored',
      ok: false,
      origin: 'writer-anchored',
      target: `0x${target.toString(16).toUpperCase()}`,
      anchor: null,
      debug: found.debug,
      rejected: found.rejected || [],
      chainCount: 0,
      chains: [],
      warnings: (found.warnings || []).concat(['no-bfs-fallback']),
      bfsFallback: false,
      errors: (found.errors || []).concat([{
        code: E.WRITER_TIMEOUT, message: '未捕获到写入指令',
      }]),
    };
  }
  const anchor = found.anchor;
  const fieldOffset = Number(anchor.fieldOffset || 0);
  const objectBase = target - fieldOffset;
  const climbed = climbFromObjectBase(pid, objectBase, fieldOffset, o);
  const chains = (climbed.chains || []).map((c, i) => {
    let finalAddr = null;
    try {
      if (c.baseExecutable === undefined) c.baseExecutable = !!(c.baseRegion || {}).executable;
      finalAddr = resolveChain(pid, parseInt(c.baseAbsolute, 16), c.offsets || [],
        c.resolveMode ? { resolveMode: c.resolveMode } : anchor);
    } catch (_) { finalAddr = null; }
    const usable = (finalAddr === target) && (c.usable !== false) && !c.baseExecutable;
    return Object.assign({}, c, {
      id: `chain-${i + 1}`,
      origin: 'writer-anchored',
      anchor,
      finalAddress: finalAddr === null ? null : `0x${finalAddr.toString(16).toUpperCase()}`,
      usable,
      relocationVerified: false,
    });
  });
  return {
    scanSpecVersion: SCAN_SPEC_VERSION,
    capability: 'pointer-scan',
    stage: 'findChainsWriteAnchored',
    ok: chains.length > 0,
    origin: 'writer-anchored',
    target: `0x${target.toString(16).toUpperCase()}`,
    anchor,
    debug: found.debug,
    climb: Object.assign({}, climbed.climb, { source: climbed.source }),
    chainCount: chains.length,
    chains,
    rejected: (found.rejected || []).concat(climbed.rejected || []),
    warnings: (found.warnings || []).concat(climbed.warnings || []),
    bfsFallback: false,
    relocationVerified: false,
    usableSemantics: 'usable = 当前解析正确 + 置信度达标 + 根非可执行；不代表已验证可搬家（relocationVerified=false）',
    errors: chains.length ? [] : [{ code: E.NO_RESULT, message: '爬升没有产出链' }],
  };
}

export {
  E,
  CTX_FLAGS,
  LEN_CODE,
  RW_WRITE,
  selfCheck,
  probeKoffi,
  KOFFI_REQUIRED,
  probeDecoder,
  findWriter,
  findChainsWriteAnchored,
  climbFromObjectBase,
  processProbe,
  threadIds,
  decodeOne,
  findInstructionBefore,
  WriterError,
};

export const _internal = {
  getContext, setContext, armThread, clearThreadDr, dr7For, exceptionAddress,
  enumerateModules, enumerateRegions, buildSlotMap, readProcessMemory,
};

export default {
  selfCheck, findWriter, findChainsWriteAnchored, climbFromObjectBase, E,
};
