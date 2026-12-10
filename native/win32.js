'use strict';
/*
 * native/win32.js —— 唯一 koffi 绑定层（NATIVE-SPEC §2.2 / §3 / §4）
 *
 * 契约：
 *  - 这是 native/ 里**唯一** require('koffi') 的地方；其他模块一律通过本模块。
 *  - 所有地址是 BigInt（C-4），所有缓冲区是 Buffer（C-5）。
 *  - 公开函数返回 {ok, code, errors, warnings, data}，不跨模块 throw（C-1）。
 *  - 失败一律带 GetLastError()（DEP-5），不依赖 koffi 的 errno。
 */

import path from 'node:path';
import { createRequire } from 'node:module';

// 包内是 ESM（package.json type=module），koffi 是 CJS 原生模块，走 createRequire
const require = createRequire(import.meta.url);
const __dirname = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

// ---------------------------------------------------------------------------
// 常量（Win32 / ABI，NATIVE-SPEC §4）
// ---------------------------------------------------------------------------
const PROCESS_QUERY_INFORMATION = 0x0400;
const PROCESS_VM_READ = 0x0010;
const PROCESS_VM_WRITE = 0x0020;
const PROCESS_VM_OPERATION = 0x0008;
const THREAD_ALL_ACCESS = 0x1F03FF;
const TH32CS_SNAPPROCESS = 0x00000002;
const TH32CS_SNAPTHREAD = 0x00000004;
const TH32CS_SNAPMODULE = 0x00000008;
const TH32CS_SNAPMODULE32 = 0x00000010;

const MEM_COMMIT = 0x1000;
const MEM_RELEASE = 0x8000;
const PAGE_NOACCESS = 0x01;
const PAGE_GUARD = 0x100;
const PAGE_EXECUTE_READWRITE = 0x40;
const STILL_ACTIVE = 259;
const INVALID_HANDLE_VALUE = -1n;

// ABI 常量（§4）：这些是"踩过的坑"，不符即 E_ABI_MISMATCH
const ABI = Object.freeze({
  moduleEntry32WSize: 1080,
  processEntry32WSize: 568,
  threadEntry32Size: 28,
  moduleInfoSize: 24,
  memoryBasicInfoSize: 48,
  debugEventSize: 176,
  debugEventUnionOffset: 16,
  contextSizeX64: 1232,
  contextFlagsFieldOffset: 48,
  ripOffsetX64: 248,
  dr0OffsetX64: 72,
  dr7OffsetX64: 112,
});

// ABI-3 / D-11：ContextFlags 只允许派生式，字面量只出现一次（见 §6.4 的 grep 守卫）
const CONTEXT_AMD64 = 0x100000;
const CONTEXT_X86 = 0x00010000;
const CTX_CONTROL = 0x1;
const CTX_INTEGER = 0x2;
const CTX_DEBUG_REGISTERS = 0x10;
const ctxFlagsFor = (is64Bit) =>
  (is64Bit ? CONTEXT_AMD64 : CONTEXT_X86) | CTX_CONTROL | CTX_INTEGER | CTX_DEBUG_REGISTERS;

// ---------------------------------------------------------------------------
// 错误码（§5.2）
// ---------------------------------------------------------------------------
const E = Object.freeze({
  KOFFI_UNAVAILABLE: 'E_KOFFI_UNAVAILABLE',
  ABI_MISMATCH: 'E_ABI_MISMATCH',
  NOT_ATTACHED: 'E_NOT_ATTACHED',
  ACCESS_DENIED: 'E_ACCESS_DENIED',
  UNREADABLE: 'E_UNREADABLE',
  WRITE_DENIED: 'E_WRITE_DENIED',
  ALLOC_FAILED: 'E_ALLOC_FAILED',
  WIN32: 'E_WIN32',
  BAD_PARAM: 'E_BAD_PARAM',
});

const ok = (data, warnings = []) => ({ ok: true, code: null, errors: [], warnings, data });
const fail = (code, message, extra = null) => ({
  ok: false,
  code,
  errors: [{ code, message }],
  warnings: [],
  data: extra,
});

// ---------------------------------------------------------------------------
// koffi 加载（DEP-1/DEP-2：vendored 优先，缺则 E_KOFFI_UNAVAILABLE，绝不联网安装）
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// DEP-4：koffi 的"文档化 API 面"单一真源（TF-75-02）
// writer.probeKoffi 与 win32.init() 共用这一份清单，避免两处各写一份而漂移。
// ---------------------------------------------------------------------------
const KOFFI_REQUIRED = ['load', 'struct', 'union', 'array', 'pointer', 'alias',
  'opaque', 'alloc', 'free', 'address', 'decode', 'encode', 'sizeof', 'offsetof'];

/**
 * E_KOFFI_UNAVAILABLE 的统一诊断外壳（TF-75-01）：**两个失败分支逐键相同**——
 * 字段固定为 koffiResolvedFrom / koffiTried / node / requiredApis / missingApis，
 * 「加载失败」时 missingApis 为空数组而不是缺键，避免调用方按分支分支判断。
 */
function koffiDiagnostics(extra) {
  return {
    koffiResolvedFrom: koffiResolvedFrom || '',
    koffiTried: (extra && extra.koffiTried) || [],
    node: { version: process.version, modules: process.versions.modules, arch: process.arch },
    requiredApis: KOFFI_REQUIRED.slice(),
    missingApis: (extra && extra.missing ? extra.missing.slice() : []),
  };
}

let koffi = null;
let koffiLoadError = null;
/** 实际解析到的 koffi（DEP-1 方案②：声明式依赖，运行期只认已装好的包）。 */
let koffiResolvedFrom = null;

/** DEP-1 的候选顺序：先 vendor（若有人真做了物理 vendoring）→ 再按包名解析。 */
function koffiCandidates() {
  return [
    path.join(__dirname, 'vendor', 'koffi', 'index.js'),
    path.join(__dirname, 'vendor', 'koffi'),
    'koffi',
  ];
}

/** 解析某个候选对应的入口文件路径；解析不了返回空串（用于报错时的"尝试路径"）。 */
function resolveCandidate(cand) {
  try {
    return require.resolve(cand);
  } catch {
    return '';
  }
}

function loadKoffi() {
  if (koffi) return koffi;
  if (koffiLoadError) throw koffiLoadError;
  const candidates = koffiCandidates();
  const errs = [];
  for (const cand of candidates) {
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      const loaded = require(cand);
      koffi = loaded;
      // 记录"实际从哪儿来"：优先 require.resolve，回落候选名本身
      koffiResolvedFrom = resolveCandidate(cand) || String(cand);
      return koffi;
    } catch (err) {
      const resolved = resolveCandidate(cand);
      errs.push(`${cand}${resolved ? ` (${resolved})` : ''}: ${err.code || err.message}`);
    }
  }
  koffiLoadError = new Error(
    `E_KOFFI_UNAVAILABLE koffi 3.5.0 未找到（node ${process.versions.modules} / ${process.arch}）；` +
      `DEP-1 是声明式依赖（随包安装 koffi@3.5.0，运行期零联网零编译），` +
      `候选顺序 ${candidates.join(' → ')}。解析失败详情: ${errs.join(' | ')}`
  );
  koffiLoadError.koffiTried = candidates.map((c) => ({ candidate: c, resolved: resolveCandidate(c) }));
  throw koffiLoadError;
}

// ---------------------------------------------------------------------------
// 类型与函数声明（懒初始化，只做一次）
// ---------------------------------------------------------------------------
let T = null; // structs
let F = null; // functions

let declareFailed = null;

function declare() {
  if (T && F) return;
  if (declareFailed) throw declareFailed;
  try {
    declareInner();
  } catch (err) {
    declareFailed = err;
    throw err;
  }
}

function declareInner() {
  const k = loadKoffi();

  const kernel32 = k.load('kernel32.dll');
  const psapi = k.load('psapi.dll');

  const char16 = (n) => k.array('char16_t', n);

  T = {
    MODULEENTRY32W: k.struct('MODULEENTRY32W', {
      dwSize: 'uint32',
      th32ModuleID: 'uint32',
      th32ProcessID: 'uint32',
      GlblcntUsage: 'uint32',
      ProccntUsage: 'uint32',
      _pad0: 'uint32',
      modBaseAddr: 'uint64',
      modBaseSize: 'uint32',
      _pad1: 'uint32',
      hModule: 'uint64',
      szModule: char16(256),
      szExePath: char16(260),
    }),
    PROCESSENTRY32W: k.struct('PROCESSENTRY32W', {
      dwSize: 'uint32',
      cntUsage: 'uint32',
      th32ProcessID: 'uint32',
      _pad0: 'uint32',
      th32DefaultHeapID: 'uint64',
      th32ModuleID: 'uint32',
      cntThreads: 'uint32',
      th32ParentProcessID: 'uint32',
      pcPriClassBase: 'int32',
      dwFlags: 'uint32',
      szExeFile: char16(260),
    }),
    THREADENTRY32: k.struct('THREADENTRY32', {
      dwSize: 'uint32',
      cntUsage: 'uint32',
      th32ThreadID: 'uint32',
      th32OwnerProcessID: 'uint32',
      tpBasePri: 'int32',
      tpDeltaPri: 'int32',
      dwFlags: 'uint32',
    }),
    MEMORY_BASIC_INFORMATION: k.struct('MEMORY_BASIC_INFORMATION', {
      BaseAddress: 'uint64',
      AllocationBase: 'uint64',
      AllocationProtect: 'uint32',
      _pad0: 'uint32',
      RegionSize: 'uint64',
      State: 'uint32',
      Protect: 'uint32',
      Type: 'uint32',
      _pad1: 'uint32',
    }),
    MODULEINFO: k.struct('MODULEINFO', {
      lpBaseOfDll: 'uint64',
      SizeOfImage: 'uint32',
      _pad0: 'uint32',
      EntryPoint: 'uint64',
    }),
    // ABI-2：3×DWORD + 4 字节对齐填充 + union；按 160 字节的 raw 区域声明，
    // 这样 sizeof==176 且 offsetof(u)==16 与 Python/CE 侧完全一致。
    DEBUG_EVENT: k.struct('DEBUG_EVENT', {
      dwDebugEventCode: 'uint32',
      dwProcessId: 'uint32',
      dwThreadId: 'uint32',
      _pad0: 'uint32',
      u: k.array('uint8', 160),
    }),
  };

  F = {
    OpenProcess: kernel32.func('void * __stdcall OpenProcess(uint32, int, uint32)'),
    CloseHandle: kernel32.func('int __stdcall CloseHandle(void *)'),
    ReadProcessMemory: kernel32.func(
      'int __stdcall ReadProcessMemory(void *, uint64_t, void *, size_t, size_t *)'
    ),
    WriteProcessMemory: kernel32.func(
      'int __stdcall WriteProcessMemory(void *, uint64_t, void *, size_t, size_t *)'
    ),
    VirtualQueryEx: kernel32.func(
      'size_t __stdcall VirtualQueryEx(void *, uint64_t, MEMORY_BASIC_INFORMATION *, size_t)'
    ),
    VirtualProtectEx: kernel32.func(
      'int __stdcall VirtualProtectEx(void *, uint64_t, size_t, uint32, uint32 *)'
    ),
    VirtualAllocEx: kernel32.func(
      'uint64_t __stdcall VirtualAllocEx(void *, uint64_t, size_t, uint32, uint32)'
    ),
    VirtualFreeEx: kernel32.func('int __stdcall VirtualFreeEx(void *, uint64_t, size_t, uint32)'),
    FlushInstructionCache: kernel32.func(
      'int __stdcall FlushInstructionCache(void *, uint64_t, size_t)'
    ),
    CreateToolhelp32Snapshot: kernel32.func(
      'void * __stdcall CreateToolhelp32Snapshot(uint32, uint32)'
    ),
    Module32FirstW: kernel32.func('int __stdcall Module32FirstW(void *, MODULEENTRY32W *)'),
    Module32NextW: kernel32.func('int __stdcall Module32NextW(void *, MODULEENTRY32W *)'),
    Process32FirstW: kernel32.func('int __stdcall Process32FirstW(void *, PROCESSENTRY32W *)'),
    Process32NextW: kernel32.func('int __stdcall Process32NextW(void *, PROCESSENTRY32W *)'),
    Thread32First: kernel32.func('int __stdcall Thread32First(void *, THREADENTRY32 *)'),
    Thread32Next: kernel32.func('int __stdcall Thread32Next(void *, THREADENTRY32 *)'),
    IsWow64Process: kernel32.func('int __stdcall IsWow64Process(void *, int *)'),
    QueryFullProcessImageNameW: kernel32.func(
      'int __stdcall QueryFullProcessImageNameW(void *, uint32, void *, uint32 *)'
    ),
    GetExitCodeProcess: kernel32.func('int __stdcall GetExitCodeProcess(void *, uint32 *)'),
    GetLastError: kernel32.func('uint32 __stdcall GetLastError()'),
    EnumProcessModules: psapi.func('int __stdcall EnumProcessModules(void *, void **, uint32, uint32 *)'),
    GetModuleInformation: psapi.func(
      'int __stdcall GetModuleInformation(void *, void *, MODULEINFO *, uint32)'
    ),
  };
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function lastError() {
  try {
    declare();
    const code = Number(F.GetLastError() >>> 0);
    return { win32: code, text: typeof koffi.errno === 'function' ? '' : `Win32 error ${code}` };
  } catch {
    return { win32: 0, text: 'GetLastError unavailable' };
  }
}

function readUtf16(bufOrArray) {
  // koffi 的 char16_t[] 字段 decode 后就是 JS 字符串；Buffer/数组形态也兼容
  if (typeof bufOrArray === 'string') return bufOrArray.split('\u0000')[0];
  if (Buffer.isBuffer(bufOrArray)) return bufOrArray.toString('utf16le').split('\u0000')[0];
  const arr = bufOrArray || [];
  let out = '';
  for (let i = 0; i < arr.length; i += 1) {
    const ch = arr[i];
    if (!ch) break;
    out += String.fromCharCode(ch);
  }
  return out;
}

/** 结构体输出参数：koffi 3.5.0 下必须"Buffer 传入 → decode 取回"（传 {} 不会被回填）。 */
function newStruct(type) {
  const size = koffi.sizeof(type);
  return { buf: Buffer.alloc(size), size, type };
}

function decodeStruct(holder) {
  return koffi.decode(holder.buf, holder.type);
}

function abiReport() {
  declare();
  const k = koffi;
  const got = {
    moduleEntry32WSize: k.sizeof(T.MODULEENTRY32W),
    processEntry32WSize: k.sizeof(T.PROCESSENTRY32W),
    threadEntry32Size: k.sizeof(T.THREADENTRY32),
    moduleInfoSize: k.sizeof(T.MODULEINFO),
    memoryBasicInfoSize: k.sizeof(T.MEMORY_BASIC_INFORMATION),
    debugEventSize: k.sizeof(T.DEBUG_EVENT),
    debugEventUnionOffset: k.offsetof(T.DEBUG_EVENT, 'u'),
    contextSizeX64: ABI.contextSizeX64,
    contextFlagsFieldOffset: ABI.contextFlagsFieldOffset,
    ripOffsetX64: ABI.ripOffsetX64,
    dr0OffsetX64: ABI.dr0OffsetX64,
    dr7OffsetX64: ABI.dr7OffsetX64,
    ctxFlags: ctxFlagsFor(true),
  };
  const problems = [];
  for (const key of Object.keys(ABI)) {
    if (key in got && key !== 'contextFlagsFieldOffset' && got[key] !== ABI[key]) {
      problems.push(`${key}: got ${got[key]} want ${ABI[key]}`);
    }
  }
  if (got.debugEventUnionOffset !== ABI.debugEventUnionOffset) {
    problems.push(
      `debugEventUnionOffset: got ${got.debugEventUnionOffset} want ${ABI.debugEventUnionOffset}`
    );
  }
  return { abi: got, problems };
}

function init() {
  // 两个失败分支必须可区分（TF-75-01）：先只做 load（失败=「加载失败」），
  // 再做 API 面清单校验（失败=「API 缺失」），最后才 declare()（构造结构体）。
  let k;
  try {
    k = loadKoffi();
  } catch (err) {
    return fail(E.KOFFI_UNAVAILABLE, String(err && err.message ? err.message : err),
      koffiDiagnostics({ koffiTried: (err && err.koffiTried) || [] }));
  }
  const missingApis = KOFFI_REQUIRED.filter((name) => typeof k[name] !== 'function');
  if (missingApis.length) {
    return fail(E.KOFFI_UNAVAILABLE, `koffi 缺少文档化 API: ${missingApis.join(',')}`,
      koffiDiagnostics({ missing: missingApis }));
  }
  try {
    declare();
  } catch (err) {
    return fail(E.KOFFI_UNAVAILABLE, `koffi 初始化失败: ${String(err && err.message ? err.message : err)}`,
      koffiDiagnostics());
  }
  // DEP-4：`func` 是 LibraryHandle 的方法（lib.func），不是 koffi 顶层函数 —— 单独断言，
  // 同样走 API 缺失分支的统一诊断外壳。
  let kernel32Lib = null;
  try {
    kernel32Lib = k.load('kernel32.dll');
  } catch {
    kernel32Lib = null;
  }
  if (!kernel32Lib || typeof kernel32Lib.func !== 'function') {
    return fail(E.KOFFI_UNAVAILABLE, 'koffi 缺少文档化 API: LibraryHandle.func',
      koffiDiagnostics({ missing: ['LibraryHandle.func'] }));
  }
  const { abi, problems } = abiReport();
  if (problems.length) {
    return fail(E.ABI_MISMATCH, `结构体布局不符: ${problems.join('; ')}`, { abi });
  }
  return ok({
    koffiVersion: k.version || k.versionString || '3.5.0',
    // DEP-1 方案②：把"实际解析来源"暴露出来，便于面板/日志与缺件诊断对齐同一路径
    koffiResolvedFrom: koffiResolvedFrom || '',
    modules: { kernel32: 'kernel32.dll', psapi: 'psapi.dll' },
    node: { version: process.version, modules: process.versions.modules, arch: process.arch },
    abi,
  });
}

// ---------------------------------------------------------------------------
// Session：一个已打开的目标进程（句柄可 dispose）
// ---------------------------------------------------------------------------
class Session {
  constructor(pid, handle, is64Bit, imagePath, modules, mainModule) {
    this.pid = pid;
    this.handle = handle;
    this.is64Bit = is64Bit;
    this.pointerSize = is64Bit ? 8 : 4;
    this.arch = is64Bit ? 'x64' : 'x86';
    this.imagePath = imagePath;
    this.modules = modules;
    this.mainModule = mainModule;
    this._regions = null;
    this._closed = false;
  }

  get disposed() {
    return this._closed;
  }

  dispose() {
    if (this._closed) return ok({ closed: true });
    try {
      const r = F.CloseHandle(this.handle);
      this._closed = true;
      this.handle = 0n;
      return r ? ok({ closed: true }) : fail(E.WIN32, `CloseHandle 失败: ${lastError().text}`);
    } catch (err) {
      return fail(E.WIN32, `CloseHandle 异常: ${err.message}`);
    }
  }

  read(addr, size) {
    const buf = Buffer.allocUnsafe(size);
    // size_t* 出参必须用 8 字节 Buffer：koffi 3.5.0 下传 [0] 数组不会回填（静默 read=0）
    const readPtr = Buffer.alloc(8);
    const good = F.ReadProcessMemory(
      this.handle,
      BigInt.asUintN(64, BigInt(addr)),
      buf,
      size,
      readPtr
    );
    const got = Number(readPtr.readBigUInt64LE(0));
    if (!good && got === 0) {
      const le = lastError();
      return fail(E.UNREADABLE, `ReadProcessMemory(0x${BigInt(addr).toString(16)}, ${size}) 失败 (${le.win32})`);
    }
    return ok({ buf, read: got });
  }

  write(addr, buf) {
    const written = Buffer.alloc(8);
    const good = F.WriteProcessMemory(
      this.handle,
      BigInt.asUintN(64, BigInt(addr)),
      Buffer.from(buf),
      buf.length,
      written
    );
    if (!good) return fail(E.WRITE_DENIED, `WriteProcessMemory 失败 (${lastError().win32})`);
    return ok({ written: Number(written.readBigUInt64LE(0)) });
  }

  protect(addr, size, prot) {
    const old = Buffer.alloc(4);
    const good = F.VirtualProtectEx(
      this.handle,
      BigInt.asUintN(64, BigInt(addr)),
      size,
      prot,
      old
    );
    if (!good) return fail(E.WRITE_DENIED, `VirtualProtectEx 失败 (${lastError().win32})`);
    return ok({ oldProtect: old.readUInt32LE(0) >>> 0 });
  }

  alloc(size, prot, addr = 0n) {
    const res = F.VirtualAllocEx(
      this.handle,
      BigInt.asUintN(64, BigInt(addr)),
      size,
      0x3000 /* MEM_COMMIT|MEM_RESERVE */,
      prot
    );
    if (!res) return fail(E.ALLOC_FAILED, `VirtualAllocEx 失败 (${lastError().win32})`);
    return ok({ addr: BigInt(res) });
  }

  free(addr) {
    const good = F.VirtualFreeEx(this.handle, BigInt.asUintN(64, BigInt(addr)), 0, MEM_RELEASE);
    if (!good) return fail(E.WIN32, `VirtualFreeEx 失败 (${lastError().win32})`);
    return ok({ freed: true });
  }

  flush(addr, size) {
    const good = F.FlushInstructionCache(this.handle, BigInt.asUintN(64, BigInt(addr)), size);
    if (!good) return fail(E.WIN32, `FlushInstructionCache 失败 (${lastError().win32})`);
    return ok({ flushed: true });
  }

  exitCode() {
    const out = Buffer.alloc(4);
    if (!F.GetExitCodeProcess(this.handle, out)) {
      return fail(E.WIN32, `GetExitCodeProcess 失败 (${lastError().win32})`);
    }
    const code = out.readUInt32LE(0) >>> 0;
    return ok({ exitCode: code, alive: code === STILL_ACTIVE });
  }

  readPointer(addr, pointerSize = 0) {
    const size = pointerSize || this.pointerSize;
    const r = this.read(addr, size);
    if (!r.ok || r.data.read < size) return null;
    return size === 8 ? r.data.buf.readBigUInt64LE(0) : BigInt(r.data.buf.readUInt32LE(0));
  }

  // ---- 模块 -------------------------------------------------------------
  moduleOf(addr) {
    const a = BigInt(addr);
    for (const m of this.modules) {
      if (a >= m.base && a < m.base + BigInt(m.size)) return m;
    }
    return null;
  }

  // ---- 内存区 -----------------------------------------------------------
  listRegions() {
    if (this._regions) return this._regions;
    const out = [];
    const holder = newStruct(T.MEMORY_BASIC_INFORMATION);
    let addr = 0n;
    const limit = this.is64Bit ? 0x7fffffff0000n : 0x7fff0000n;
    while (addr < limit) {
      const got = F.VirtualQueryEx(this.handle, addr, holder.buf, holder.size);
      if (!got) break;
      const mbi = decodeStruct(holder);
      const base = BigInt(mbi.BaseAddress);
      const size = BigInt(mbi.RegionSize);
      if (size <= 0n) break;
      const protect = Number(mbi.Protect) >>> 0;
      const state = Number(mbi.State) >>> 0;
      const type = Number(mbi.Type) >>> 0;
      if (state === MEM_COMMIT && isReadable(protect) && !(protect & PAGE_GUARD)) {
        const mod = this.moduleOf(base);
        out.push({
          base,
          size: Number(size),
          protect,
          state,
          type,
          module: mod ? mod.name : null,
        });
      }
      addr = base + size;
    }
    this._regions = out;
    return out;
  }

  regions(kind = 'data', includeModuleExec = true) {
    const mainName = this.mainModule ? this.mainModule.name : null;
    return this.listRegions().filter((r) => {
      const prot = r.protect & 0xff;
      const isSelf = r.module !== null && r.module === mainName;
      if (kind === 'module') return isSelf;
      if (kind === 'writable') return isWritable(r.protect);
      if (kind === 'all-readable') return true;
      if (isExecutable(r.protect)) {
        return Boolean(includeModuleExec && isSelf && prot === PAGE_EXECUTE_READWRITE);
      }
      return true;
    });
  }

  regionOf(addr) {
    const a = BigInt(addr);
    for (const r of this.listRegions()) {
      if (a >= r.base && a < r.base + BigInt(r.size)) return r;
    }
    return null;
  }

  // ---- 快照枚举 ---------------------------------------------------------
  listThreads() {
    const snap = F.CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
    const invalid = BigInt(snap) === BigInt.asUintN(64, INVALID_HANDLE_VALUE);
    if (!snap || invalid) return fail(E.WIN32, `CreateToolhelp32Snapshot(thread) 失败 (${lastError().win32})`);
    const out = [];
    try {
      const holder = newStruct(T.THREADENTRY32);
      holder.buf.writeUInt32LE(ABI.threadEntry32Size, 0);
      let good = F.Thread32First(snap, holder.buf);
      while (good) {
        const entry = decodeStruct(holder);
        if (Number(entry.th32OwnerProcessID) === this.pid) {
          out.push({ tid: Number(entry.th32ThreadID), basePriority: Number(entry.tpBasePri) });
        }
        holder.buf.writeUInt32LE(ABI.threadEntry32Size, 0);
        good = F.Thread32Next(snap, holder.buf);
      }
    } finally {
      F.CloseHandle(snap);
    }
    return ok(out);
  }
}

function isExecutable(protect) {
  const p = (protect & 0xff) >>> 0;
  return p === 0x10 || p === 0x20 || p === 0x40 || p === 0x80;
}
function isReadable(protect) {
  return !(protect & PAGE_NOACCESS) && !(protect & PAGE_GUARD);
}
function isWritable(protect) {
  const p = (protect & 0xff) >>> 0;
  return p === 0x04 || p === 0x08 || p === 0x40 || p === 0x80;
}

function listModulesOf(pid) {
  const snap = F.CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
  const invalid = BigInt(snap) === BigInt.asUintN(64, INVALID_HANDLE_VALUE);
  if (!snap || invalid) {
    return fail(E.WIN32, `CreateToolhelp32Snapshot(module) 失败 (${lastError().win32})`);
  }
  const out = [];
  try {
    const holder = newStruct(T.MODULEENTRY32W);
    holder.buf.writeUInt32LE(ABI.moduleEntry32WSize, 0);
    let good = F.Module32FirstW(snap, holder.buf);
    while (good) {
      const entry = decodeStruct(holder);
      out.push({
        name: readUtf16(entry.szModule),
        path: readUtf16(entry.szExePath),
        base: BigInt(entry.modBaseAddr),
        size: Number(entry.modBaseSize),
        rvaBase: BigInt(entry.modBaseAddr),
      });
      holder.buf.writeUInt32LE(ABI.moduleEntry32WSize, 0);
      good = F.Module32NextW(snap, holder.buf);
    }
  } finally {
    F.CloseHandle(snap);
  }
  if (!out.length) return fail(E.WIN32, `模块枚举为空 (${lastError().win32})`);
  return ok(out);
}

function pickMainModule(modules, imagePath) {
  if (!modules.length) return null;
  const target = String(imagePath || '').toLowerCase();
  const byPath = modules.find((m) => String(m.path || '').toLowerCase() === target);
  if (byPath) return byPath;
  const exeName = target.split(/[\\/]/).pop();
  const byName = modules.find((m) => String(m.name).toLowerCase() === exeName);
  return byName || modules[0];
}

function openProcess(pid) {
  try {
    declare();
  } catch (err) {
    return fail(E.KOFFI_UNAVAILABLE, String(err.message || err));
  }
  const access =
    PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | PROCESS_VM_WRITE | PROCESS_VM_OPERATION;
  const handle = F.OpenProcess(access, 0, Number(pid));
  if (!handle || BigInt(handle) === 0n) {
    return fail(E.NOT_ATTACHED, `OpenProcess(${pid}) 失败 (${lastError().win32})`);
  }
  const wow = Buffer.alloc(4);
  let is64 = process.arch === 'x64';
  if (F.IsWow64Process(handle, wow)) is64 = wow.readInt32LE(0) === 0;

  // 映像路径
  let imagePath = '';
  try {
    const sizeBuf = [1024];
    const buf = Buffer.alloc(1024 * 2);
    if (F.QueryFullProcessImageNameW(handle, 0, buf, sizeBuf)) {
      const chars = [];
      for (let i = 0; i < Number(sizeBuf[0]); i += 1) chars.push(buf.readUInt16LE(i * 2));
      imagePath = readUtf16(chars);
    }
  } catch {
    imagePath = '';
  }

  const mods = listModulesOf(pid);
  const modules = mods.ok ? mods.data : [];
  const main = pickMainModule(modules, imagePath);
  const session = new Session(Number(pid), BigInt(handle), is64, imagePath, modules, main);
  return ok({
    handle: session.handle,
    pid: session.pid,
    is64Bit: is64,
    pointerSize: session.pointerSize,
    arch: session.arch,
    imagePath,
    mainModule: main,
    modules,
    session,
  });
}

function listProcesses() {
  declare();
  const snap = F.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  const invalid = BigInt(snap) === BigInt.asUintN(64, INVALID_HANDLE_VALUE);
  if (!snap || invalid) return fail(E.WIN32, `CreateToolhelp32Snapshot(process) 失败 (${lastError().win32})`);
  const out = [];
  try {
    const holder = newStruct(T.PROCESSENTRY32W);
    holder.buf.writeUInt32LE(ABI.processEntry32WSize, 0);
    let good = F.Process32FirstW(snap, holder.buf);
    while (good) {
      const entry = decodeStruct(holder);
      out.push({
        pid: Number(entry.th32ProcessID),
        name: readUtf16(entry.szExeFile),
        ppid: Number(entry.th32ParentProcessID),
      });
      holder.buf.writeUInt32LE(ABI.processEntry32WSize, 0);
      good = F.Process32NextW(snap, holder.buf);
    }
  } finally {
    F.CloseHandle(snap);
  }
  return ok(out);
}

export {
  E,
  ABI,
  KOFFI_REQUIRED,
  koffiDiagnostics,
  ctxFlagsFor,
  CTX_CONTROL,
  CTX_INTEGER,
  CTX_DEBUG_REGISTERS,
  PAGE_EXECUTE_READWRITE,
  STILL_ACTIVE,
  init,
  openProcess,
  listProcesses,
  listModulesOf,
  isExecutable,
  isReadable,
  isWritable,
  lastError,
  abiReport,
  ok,
  fail,
  Session,
};

export const types = () => T;
export const funcs = () => F;
