# NATIVE-SPEC —— 插件原生 Node 内核（koffi 直调 Win32，运行时零外部进程）

> **文档地位**：本文是「把 python 引擎完整迁进插件、运行时零外部进程」的**唯一实现依据**。
> 实现任务不得自行改动本文的模块边界、函数签名、返回结构、错误码字符串、结构体尺寸常量与验收编号；
> 规格不可行时**先改本文并追加修订行**，再改代码。
>
> **与既有文档的关系**（只追加，不改写）：
> - `docs/SPEC.md`：插件对外的工具接口（六 action、统一返回结构 §3.6、错误模型 §3.7）**保持不变**。本文只替换"引擎在内核里怎么实现"，不改对外契约。
> - `trainer-factory/docs/SCAN-SPEC.md`：三能力（pointer-scan / struct-diff / code-inject）的**语义**唯一依据；本文是它的**原生实现载体**，字段名与算法规则一律沿用，不新增语义。
> - `trainer-factory/docs/requirements.md`：三种产物（`.ct`/`.lua`/`.exe`）的规格与 `[A-1-*]/[B-1-*]/[C-1-*]/[X-1-*]` 验收不变。
> - 现有 python 引擎（`trainer-factory/tools/*.py`、`generators/**`）：迁移的**行为基准**。迁移期它仍是"黄金实现"，逐项对齐通过后才允许删除。

目录

1. [目标与硬性口径](#1-目标与硬性口径)
2. [目录布局与模块边界](#2-目录布局与模块边界)
3. [koffi 绑定清单](#3-koffi-绑定清单)
4. [结构体尺寸与对齐常量（真实坑位）](#4-结构体尺寸与对齐常量真实坑位)
5. [错误码对照](#5-错误码对照)
6. [一致性验收与「无 python 六动作全通」](#6-一致性验收与无-python-六动作全通)
7. [风险与已知坑位](#7-风险与已知坑位)
8. [非目标](#8-非目标)
9. [追溯矩阵](#9-追溯矩阵)
10. [修订记录](#10-修订记录)

---

## 1. 目标与硬性口径

### 1.1 目标

把下列 python 能力**逐项等价**地搬进插件进程内（Node ESM，无子进程）：

| python（现引擎） | 能力 | 迁移后位置 |
|------------------|------|-----------|
| `tools/spec.py`（43 KB） | spec 加载/校验/归一化（含 `0x` 预处理、字段路径错误、热键 VK） | `native/spec.js` |
| `tools/radix.py` | 进制归一化（spec 十进制 ↔ CE 十六进制文本） | `native/radix.js` |
| `tools/generate.py` + `generators/ct`、`generators/lua`、`generators/inject` | 三产物生成（`.ct`/`.lua`/AA 注入块） | `native/generators/{ct,lua,inject}.js` |
| `generators/exe/generate.ps1` + `csc.exe` | EXE 产物 | `native/generators/exe.js`（**模板打补丁**，见 §2.9） |
| `tools/check.py`（56 KB） | 全量自检（9 节报告） | `native/check.js` |
| `tools/pointer_scan.py`（83 KB） | 值定位 + 指针图 + 反向 BFS | `native/scanner.js` + `native/pointermap.js` |
| `tools/climb_chain.py` | writer-anchored climb（§2.6.2 R3） | `native/pointermap.js`（`climbFromObjectBase`） |
| `tools/find_writer.py`（40 KB） | 硬件写断点调试器（§2.6.2 R1/R2，Carrier A） | `native/writer.js` |
| `tools/struct_diff.py`（34 KB） | 结构对比 + 判别字段 | `native/structdiff.js` |

### 1.2 零外部进程（硬性）

| 编号 | 规则 |
|------|------|
| **N-1** | `TF_ENGINE=native`（**默认**）时，插件运行期**不得**创建任何子进程：不 spawn `python`/`powershell`/`cmd`/`csc`/`node`，不 `execFile`/`execSync`/`fork`/`Worker`+子进程。判据见 §6.4 的静态守卫 + 运行期 `spawnCount==0` 断言。 |
| **N-2** | 需要"外部程序"的能力必须自给：EXE 产物走**预置模板打补丁**（§2.9），不走 `csc`；x86 反汇编走 `capstone-wasm`（纯 wasm）或内置最小解码器（§3.2），不走 `objdump`/`ndisasm`。 |
| **N-3** | `TF_ENGINE=python` 是**临时对照**通道，仅用于迁移期逐项对齐；`TF_ENGINE=off` 时 python 通道**彻底关闭**（连 `index.js` 的 spawn 分支都不进入；对 `TF_ENGINE=off` 且某项只能由 python 完成的情形，返回 `E_ENGINE_MODE_UNSUPPORTED`）。 |
| **N-4** | 迁移完成的门槛是"**无 python 环境六动作全通**"（§6.5）。任何一项仍需 python，则迁移**未完成**。 |
| **N-5** | native 内核只做**用户态** Win32 调用（`kernel32`/`psapi`/`user32`），不加载驱动、不用 `ntdll` 未文档化调试接口、不做内核态读写。 |

### 1.3 与既有对外契约的关系

- 六个 action 名不变：`generate` / `check` / `template` / `scan` / `struct-diff` / `inject`。
- `scan` 的 mode 不变：`exact` / `unknown-initial` / `snapshot-pair` / `chains` / `writers`。
- 返回结构沿用 `docs/SPEC.md` §3.6，**只增不改**：新增两个字段
  - `engine.kind`: `"native" | "python"`（默认 `"native"`）；
  - `engine.module`: 处理该 action 的 native 模块名（如 `"pointermap"`），python 通道时为 `null`。
  - `engine.command` 仍保留：native 时为 `"native:<action> (koffi)"`，**不得**出现 `python`/`powershell` 字样（机器可断言）。
- `docs/SPEC.md` §3.7 的 error `message` 词表（`outside_workspace`/`path_exists`/`exe_unsupported_platform`/`csc_not_found`/`timeout`）保持不变；native 新增失败一律用 §5 的词表，且**不得**复用 `csc_not_found` 表达"模板缺失"（改用 `exe_template_missing`，见 §5.3）。

---

## 2. 目录布局与模块边界

### 2.0 布局

```
dsh-trainer-factory/
  native/
    engine.js          # 编排：六 action dispatch、workspace 边界、返回结构聚合
    win32.js           # 唯一的 Win32 绑定层（进程/模块/内存区/读写/保护/分配/刷缓存/调试）
    scanner.js         # 值定位（exact / unknown-initial / snapshot-pair）
    pointermap.js      # 指针图 + 反向 BFS + 正向解析 + climb
    writer.js          # 硬件写断点调试器（Carrier A）
    structdiff.js      # 结构对比 + 判别字段
    inject.js          # AA/桩文本校验与构建（spec.inject 段的引擎侧校验）
    spec.js            # spec 解析/校验/归一化（tools/spec.py 的等价物）
    radix.js           # 进制归一化（tools/radix.py 的等价物）
    check.js           # 全量自检（tools/check.py 的等价物，9 节报告）
    generators/
      ct.js  lua.js  inject.js  exe.js
    assets/
      trainer-template.exe   # EXE 产物模板（§2.9），随包 vendored
    vendor/
      koffi/           # koffi 3.5.0，含预编译 build/koffi/win32_x64/koffi.node
      capstone-wasm/   # 可选：纯 wasm 反汇编
    selfcheck.js       # "无 python 六动作全通"的判据入口（§6.5）
```

### 2.1 通用模块契约（所有 `native/*.js` 必须遵守）

| 规则 | 内容 |
|------|------|
| C-1 | 每个公开函数返回**纯数据对象**，不 `throw` 跨模块：`{ ok: boolean, code: string \| null, errors: Err[], warnings: string[], data?: any }`；`Err = { path?: string, code: string, message: string }` |
| C-2 | 模块**不得**自己决定退出码；退出码由 `engine.js` 按 §5 映射 |
| C-3 | 除 `engine.js`/`check.js` 外，其余模块**不碰磁盘**（`fs` 只允许出现在 `engine.js`、`check.js`、`generators/exe.js` 的模板读取、`win32.js` 的 koffi 加载） |
| C-4 | 所有地址一律 `BigInt`（64 位）；对外 JSON 输出转十进制字符串或 `"0x…"` 字符串，**禁止**用 Number 承载地址（>2^53 会静默截断） |
| C-5 | 所有缓冲区为 `Buffer`（`Uint8Array` 视图），统一小端读写；浮点一律 `readFloatLE/readDoubleLE`，不做文本中转 |
| C-6 | 幂等：`scan`/`struct-diff`/`writers` 对同一进程同一参数重跑结果一致（采样类字段如 `ts` 除外，须放在 `data.meta` 下） |

### 2.2 `native/win32.js` —— 唯一绑定层

**职责**：进程/线程/模块/内存区枚举、读写、保护、分配、刷缓存、调试器原语。**其他模块不许直接 `koffi.load`。**

| 函数 | 输入 | 输出（`data`） | 错误码 |
|------|------|----------------|--------|
| `init()` | — | `{ koffiVersion, modules: {kernel32, psapi}, abi: §4 }` | `E_KOFFI_UNAVAILABLE`、`E_ABI_MISMATCH` |
| `openProcess(pid)` | `pid:number` | `{ handle:BigInt, is64Bit:boolean, imagePath:string, arch:"x64"\|"x86" }` | `E_NOT_ATTACHED`、`E_ACCESS_DENIED` |
| `close()` | — | `{ closed:true }` | — |
| `listProcesses()` | — | `[{ pid, name, ppid }]`（`Process32FirstW/NextW`） | `E_WIN32` |
| `listThreads(pid)` | `pid` | `[{ tid, basePriority }]`（`Thread32FirstW/NextW`） | `E_WIN32` |
| `listModules(pid)` | `pid` | `[{ name, base:BigInt, size:number, rvaBase:BigInt }]`（`Module32FirstW/NextW`，**`MODULEENTRY32W`，见 §4**） | `E_WIN32` |
| `listRegions(pid)` | `pid` | `[{ base, size, state, protect, type, module? }]`（`VirtualQueryEx` 循环） | `E_WIN32` |
| `read(addr,size)` | `addr:BigInt,size:number` | `{ buf:Buffer, read:number }`；短读不算错（`read<size` 由调用方判 `E_UNREADABLE`） | `E_UNREADABLE`、`E_WIN32` |
| `write(addr,buf)` | — | `{ written:number }` | `E_WRITE_DENIED`、`E_WIN32` |
| `protect(addr,size,prot)` | `prot:DWORD` | `{ oldProtect:number }` | `E_WRITE_DENIED` |
| `alloc(size,prot,addr?)` | — | `{ addr:BigInt }`（`VirtualAllocEx`） | `E_ALLOC_FAILED` |
| `free(addr)` | — | `{ freed:true }`（`VirtualFreeEx MEM_RELEASE`） | `E_WIN32` |
| `flush(addr,size)` | — | `{ flushed:true }`（`FlushInstructionCache`） | `E_WIN32` |
| `exitCode(pid)` | — | `{ exitCode:number, alive:boolean }` | `E_WIN32` |
| `lastError()` | — | `{ win32:number, text:string }`（显式 `GetLastError()`，**不依赖 koffi 的 errno**） | — |

**判据**：`win32.js` 是唯一 `import ... from './vendor/koffi/index.js'` 的文件；`grep -c "koffi" native/*.js` 只允许在这一处命中（除 `selfcheck.js` 的版本断言）。

### 2.3 `native/scanner.js` —— 值定位

| 函数 | 输入 | 输出（`data`） | 错误码 |
|------|------|----------------|--------|
| `locateExact({pid,valueType,value,region,alignment,maxFound,maxResults})` | 同 SCAN-SPEC §2.1 | `{ scanSpecVersion:"1.0", stage:"locateValue", foundCount, truncated, results:[{address,absolute,module,rva,readable}] }` | `E_BAD_PARAM`、`E_NOT_ATTACHED`、`E_TOO_MANY_RESULTS`、`E_NO_RESULT` |
| `locateUnknownInitial(ctx)` | `ctx` 由 `beginScan()` 返回（保存首扫结果快照） | `{ foundCount, steps:[{diff,foundCount}] }` | `E_BUDGET`、`E_NO_RESULT` |
| `beginScan({pid,valueType,region,alignment})` | — | `{ ctxId:string, initialFoundCount }` | 同上 |
| `snapshotDiff({ctxId,samples})` | — | `{ results:[...] }`（两次快照比对） | `E_NO_RESULT` |

**实现要点**（与 `pointer_scan.py` 的 `locate_value` 等价）：
1. `region="module"` → 扫 `[module.base, module.base+size)`；`"writable"` → `protect & 0xFF ∈ {0x04,0x08,0x80}` 且非 `PAGE_GUARD`；`"all"` → 全部已提交可读区。
2. `alignment`：`"aligned"` 时按 `valueType` 宽度步进；`"notaligned"` 逐字节。
3. `unknown-initial` 的每步 diff 用**保存的首扫值**与当前值比较（避免重扫），步数上限 8，每步后 `foundCount` 必须单调下降，否则 `E_BUDGET`。
4. 结果排序固定：升序地址；`maxResults` 默认 64、上限 `maxFound`（默认 200000）。

### 2.4 `native/pointermap.js` —— 指针图 / BFS / 正向解析 / climb

| 函数 | 输入 | 输出（`data`） | 错误码 |
|------|------|----------------|--------|
| `buildPointerMap({pid,pointerSize,align,regionFilter,maxSlots,maxEdges})` | 同 SCAN-SPEC §2.2 | `{ pointerSize, align, regions:[...], slotCount, edgeCount, slots:[{address,value}]（截断 2000）, budget:{slotsUsed,edgesUsed,hitLimit} }` | `E_BAD_PARAM`、`E_POINTER_SIZE_MISMATCH`、`E_BUDGET`、`E_NOT_ATTACHED` |
| `findChains({pid,target,maxDepth,maxOffset,allowNegativeOffsets,maxResults,map?})` | 同 §2.3 | `{ target:{...}, params:{...}, chainCount, truncated, chains:[chain] }` | `E_BAD_PARAM`（`maxDepth>4`）、`E_BUDGET`、`E_NO_RESULT` |
| `resolveChain({pid,chain})` | — | `{ address:BigInt, readable:boolean, value?:any }` | `E_UNREADABLE` |
| `climbFromObjectBase({pid,objectBase,fieldOffset,maxLevels,exactFirst,windowMax,maxBranchPerLevel,maxClimbNodes,requireModuleRoot})` | SCAN-SPEC §2.6.1 | `{ chain:chain, climbSteps:[...], omittedLevels }` | `E_BAD_PARAM`（`maxLevels>16`）、`E_BUDGET`、`E_NO_RESULT` |
| `findChainsWriteAnchored({pid,target,opts,anchor})` | `anchor` 来自 `writer.js` | 完整 `chains` 文档（`stage:"findChainsWriteAnchored"`，`origin:"writer-anchored"`） | 同上 + `E_UNREADABLE` |

**算法硬约束**（照搬 SCAN-SPEC，不允许"优化"掉）：
- BFS：`maxDepth ≤ 4`（硬）、`|offset| ≤ 4096`、终点必须 `inModule && 非可执行`（§S-6）；`offsets` 为**前向行走顺序**。
- `confidence` 按 SCAN-SPEC §2.4 权重表**确定性**计算（含 writer-anchored 追加项），保留 2 位。
- climb：K-1 等值优先 / K-2 窗口 ≤ `windowMax`（≤0x100）/ K-3 每级可读 / K-4 终止模块镜像；`visited` 以**目标地址**为键；层数 ≤ `maxLevels`（默认 8、硬 16）。
- **`offsets` 的最后一个元素已含 `fieldOffset`**（`normalization:"appended"`），下游**禁止**再追加（SCAN-SPEC §2.5/§2.6.3）。

### 2.5 `native/writer.js` —— 硬件写断点调试器（Carrier A）

| 函数 | 输入 | 输出（`data`） | 错误码 |
|------|------|----------------|--------|
| `selfCheck()` | — | `abi`（§4 全部常量）+ `problems:[]` | `E_ABI_MISMATCH` |
| `findWriter({pid,target,breakpointSize,maxHits,timeoutMs})` | SCAN-SPEC §2.6.1 | 同 `find_writer.py` 的 `data`：`{ anchor:{instruction,moduleRva,mnemonic,opStr,instructionBytes,fieldOffset,baseRegister,baseRegisterIsTarget,registers,...}, rejected:[], debug:{carrier:"windows-debug-api",contextFlags:"0x00100013",detached,dr7ClearedThreads,residualBreakpoints,pidBefore,pidAfter} }` | `E_WRITER_TIMEOUT`、`E_ANCHOR_DECODE`、`E_DEBUG_CLEANUP`、`E_DEBUGGER_BUSY`、`E_TARGET_EXITED`、`E_WRITE_DENIED`、`E_BAD_PARAM` |

**调试器不变量（shipped `selfCheck()` 必须覆盖，不是只在 e2e 里断言）**：D-1..D-13（见 SCAN-SPEC §2.6.5），落地要求：
1. `ContextFlags = 0x100000 | 0x1 | 0x2 | 0x10`，**由位宽基址派生且唯一字面量**（`grep -c "0x00100013\|0x100013"` 在 `native/` 内必须为 1，即只有派生式）。
2. `DebugSetProcessKillOnExit(false)` 必须在 `DebugActiveProcess` 之后立刻调用（D-4：进程被杀禁止）。
3. 清理在 `finally`：逐线程清 `DR0..DR3=0`、`DR7=0`；随后**无条件** `DebugActiveProcessStop`。
4. 任何 `Get/SetThreadContext` 失败 → 报错并走清理，**不得**跳过该线程继续（D-12）。
5. `WaitForDebugEvent` 超时（`timeoutMs`）→ `E_WRITER_TIMEOUT`，仍走清理。
6. 结束后断言：`exitCode == 259 (STILL_ACTIVE)`、PID 不变、`debug_getBreakpointList` 等价物为空（`residualBreakpoints===0`）。

### 2.6 `native/structdiff.js`

| 函数 | 输入 | 输出（`data`） | 错误码 |
|------|------|----------------|--------|
| `diff({pid,mode,instances,size,samples,intervalMs,stableRequired})` | SCAN-SPEC §3.1 三形态（`address` / `chain` / `group`） | SCAN-SPEC §3.4 完整结构：`{ input, groupMode, sampling, fields[], discriminators[], typeNotes[], warnings }` | `E_BAD_PARAM`（`size>4096`）、`E_UNREADABLE`、`E_NO_RESULT` |

约束：类型判定顺序 ptr → double → float → int32 → bool → bytes（§3.3）；打分按 §3.5；`compareTemplate` 直出、`baseRegister` 记 `"<unknown>"`；单采样 → `confidence ≤ 0.50` + `warnings:["single-sample"]`。

### 2.7 `native/inject.js`

| 函数 | 输入 | 输出（`data`） | 错误码 |
|------|------|----------------|--------|
| `validateSpec({spec})` | `feature.inject` 段或整 spec | `{ normalized, errors[] }` | `E_BAD_PARAM`、`E_SPEC_INJECT_LOCK`、`E_ANCHOR_DECODE`、`E_UNSUPPORTED_TYPE` |
| `validateFragment({fragment,specVersion})` | `action=inject` 的裸 fragment | 同上 | 同上 |
| `buildStub({feature,anchor})` | — | `{ aaText, stubBytes, backupBytes, patchLen, assumptions:[] }`（供 ct/lua/exe 三个生成器复用） | `E_ANCHOR_TOO_SHORT`、`E_PATCH_CROSS_PAGE`、`E_ANCHOR_DECODE` |

`inject.js` **不注入**（无写目标内存的职责）；它只做"校验 + 生成文本/字节"。真正的注入发生在 `.ct`（AA 脚本）、`.lua`（`autoAssemble`）、EXE（`VirtualProtectEx` + 桩页，见 §2.9 的产物规格与 SCAN-SPEC §4.5）。

### 2.8 `native/generators/{ct,lua,inject}.js`

| 函数 | 输出 |
|------|------|
| `ct.generate(spec)` | `.ct` XML 文本（UTF-8、`\n`、末尾单个换行） |
| `lua.generate(spec)` | `.lua` 文本（含 `local SPEC = {...}` 数据段 + 运行时模板） |
| `inject.aaText(feature, anchor)` | AA 脚本正文（`.ct` 的 `<AssemblerScript>` 与 `.lua` 的 `[==[…]==]` **同一字符串**） |

**字节级一致性要求**（对 python 输出）：
1. 浮点文本必须复刻 Python `repr(float)` 的**最短往返**表示（如 `2.5`、`0.1`、`1e-07`、`9999.5`）——实现一个 `pyFloatRepr()` 并在单测里对 200 个样例比对 Python 输出。
2. 键/条目顺序、缩进、`\r\n` 一律不得出现（生成器只写 `\n`）。
3. `<Offset>` 用裸十六进制、`<Address>` 用 `Module+0x…`（radix 归一化，§2.10）。

### 2.9 `native/generators/exe.js` —— **模板打补丁**（零外部进程的 EXE 路线）

**问题**：现路线 `generate.ps1` + `csc.exe` 是两次外部进程调用，违反 N-1。
**方案**：随包 vendored 一个**已编译好的通用训练器** `native/assets/trainer-template.exe`，运行期只做"写配置 + 改校验"：

```
1. 读入模板（fs，唯一允许的磁盘读；模板只读，不落盘修改）
2. 序列化配置：TFCFG\0 (6B) | version u32 (LE) | length u32 (LE) | JSON UTF-8 | 0x00 填充到 8 字节对齐
3. 写入模板中保留的 .tfcfg 节（偏移与大小来自模板头部的固定契约，见下）
4. 若新字节数 > 保留区 → E_EXE_TEMPLATE_OVERFLOW（不得截断 JSON）
5. 输出 <out>.exe（原子写：先写 .tmp 再 rename）
6. 不计算 PE 校验和（保持 0）：Windows 对用户态 EXE 允许 0 校验和；此点在 README 写明
```

**模板契约**（`assets/trainer-template.exe` 必须满足，`selfCheck` 断言）：
- PE32+、`/target:winexe`、`/platform:x64`、`/MT`（无 VC++ 运行时依赖）；
- 含名为 `.tfcfg` 的节，`VirtualSize ≥ 0x10000`（64 KiB，容纳 ~40 features 的 JSON）；
- 节开头 16 字节为魔数 `TFCFG\0` + `u32 version=1` + `u32 length`；
- 启动时读自身 `GetModuleFileName` → 解析 `.tfcfg` → 反序列化 JSON → 按 `groups/features` 渲染置顶小窗（行为对齐 `[C-1-*]`）；
- 缺模板 → `E_EXE_TEMPLATE_MISSING`（**不得**回退到 `csc`，也不得静默产出空文件）。

> **待 captain 决策（阻塞，二选一）**：
> - **A（本文默认）**：模板打补丁，零外部进程成立；代价是模板的通用训练器运行时是一份新 C# 程序（一次性用 csc 编译后随包），`.exe` 与 python 版**不字节相同**（见 §6.3 的等价口径）。
> - **B**：保留 `csc` 编译，承认 `.exe` 是唯一例外（`EXE_COMPILE_EXTERNAL=1`），"零外部进程"缩到 ct/lua/scan/struct-diff/inject 五项。
> 选定 A 时，`template` 与 `generate --format exe` 的验收按本文；选定 B 时须在 §1.2 增加例外行并同步 `docs/SPEC.md`。

### 2.10 支撑模块

| 模块 | 职责 | 关键点 |
|------|------|--------|
| `native/spec.js` | `loadSpec(path)` / `validateSpec(obj)` / `normalizeSpec(obj)` | 与 `tools/spec.py` 等价的**字段路径式**错误（`features[2].value: 超出 4bytes 范围 [...]`）；`SPEC_VERSION="1.0"`；热键 VK 表同源；非法 spec **不产出任何文件** |
| `native/radix.js` | `ceNormalizeAddress(s)` / `ceOffsetText(n)` / `pyFloatRepr(x)` | spec 十进制 ↔ CE 十六进制文本（`<Offset>` 裸十六进制、`<Address>` `Module+0x…`） |
| `native/check.js` | `run()` → 9 节报告 | 与 `check.py` 的节名、`PASS/FAIL/SKIP` 计数、`failures≤10`、`reportPath` 对齐 |

### 2.11 `native/engine.js` —— 编排与守卫

| 函数 | 输入 | 输出 | 错误码 |
|------|------|------|--------|
| `dispatch({action, input, settings})` | 六 action + 参数 | `docs/SPEC.md` §3.6 的完整返回体（`status/action/exitCode/artifacts/errors/errorsOmitted/engine/...`） | 透传各模块 `code`；自身只产生 `E_BAD_PARAM`（未知 action）、`E_ENGINE_MODE_UNSUPPORTED` |
| `resolveEngineMode()` | env `TF_ENGINE` | `"native"`（默认）/ `"python"` / `"off"` | `E_BAD_PARAM`（非法值） |
| `stats()` | — | `{ spawnCount, engineMode, modulesLoaded:[] }` | — |

**职责边界**：
- 唯一的 action→模块映射表（`generate→generators`、`check→check`、`template→spec+radix`、`scan→scanner|pointermap|writer`、`struct-diff→structdiff`、`inject→inject`）。
- workspace 边界校验（`out`/`path` 必须在 workspace 内，违者 `outside_workspace`，**不写盘**）。
- `TF_ENGINE` 解析与回退：`native` 走本内核；`python` 走既有 `spawnCommand` 通道（迁移期对照）；`off` 时**拒绝**任何需要外部进程的路径。
- `spawnCount` 计数器：本模块内**任何**子进程调用点必须自增（当前实现下应为 0）；`dispatch` 返回前断言 `engineMode!=="native" || spawnCount===0`，违反 → `E_ENGINE_MODE_UNSUPPORTED`。
- 返回体字段只增不改（见 §1.3），`engine.kind/module` 在此填。

---

## 3. koffi 绑定清单

### 3.1 依赖策略（写死）

| 编号 | 规则 |
|------|------|
| **DEP-1**（方案②，t74 改写） | `koffi` 为**声明式依赖**：`package.json` 声明 `koffi@3.5.0`（安装期由包管理器拉取，其平台 prebuilt 包提供 `koffi.node`，本条**不要求**物理 vendoring 到 `native/vendor/koffi/`）。**运行期硬约束**：① **零联网**——不得在运行期下载/安装依赖；② **零编译**——不得调用 `node-gyp`/`cnoke`/`prebuild-install` 或任何构建步骤，只 `dlopen` 已存在的预编译 `.node`；③ 缺件/不可解析时**必须**报 `E_KOFFI_UNAVAILABLE`，错误体里带**实际解析来源**（`koffiResolvedFrom`，成功时也在 `init()` 回包中暴露）与**尝试路径清单**（`koffiTried[]`，逐候选含 `candidate`/`resolved`）以及 `process.versions.modules`/`process.arch`，**不得**静默回退或尝试自愈安装。> 解析顺序：`native/vendor/koffi/index.js` → `native/vendor/koffi` → 包名 `koffi`（若将来真的做了物理 vendoring，零代码改动即可命中）。 |
| **DEP-2** | 运行期**禁止** `npm install`/`npm rebuild`/`node-gyp`/`prebuild-install`；缺 `koffi.node` → `E_KOFFI_UNAVAILABLE`（带期望路径与 ABI 版本），**不得**尝试联网安装。 |
| **DEP-3** | `capstone-wasm` 为**可选**依赖：存在且 `WebAssembly` 可用 → 用其做 x86/x64 反汇编与指令长度；缺失 → 走 §3.2 的最小 store 解码器，行为必须在 `selfCheck()` 里打标 `decoderMode: "capstone-wasm" \| "minimal"`。 |
| **DEP-4** | 只用 `koffi` 的**文档化 API 面**：`load`、`func`、`struct`、`union`、`array`、`pointer`、`alias`、`opaque`、`alloc`、`free`、`address`、`decode`、`encode`、`errno?`（不依赖 `errno`，见下）。`selfCheck()` 逐项断言这些函数存在（`typeof === 'function'`），任一缺失 → `E_KOFFI_UNAVAILABLE`。 |
| **DEP-5** | 错误来源只认 `lastError()`（显式 `GetLastError()`）：koffi 的 errno 行为跨版本有差异，**不参与**判定。 |

### 3.2 x86 长度解码策略

| 优先级 | 方案 | 触发 | 要求 |
|--------|------|------|------|
| 1 | `capstone-wasm`（纯 wasm，无子进程） | 存在即可用 | 用 `cs_open(CS_ARCH_X86, CS_MODE_64/32)` → 对 `rip-15..rip` 的每个候选起点反汇编，取"解码后恰好落在 `rip`"且是**存储形态**的那条 |
| 2 | **最小 store 解码器**（内置，无依赖） | capstone 不可用 | 见下 |

最小解码器**必须支持**（其余一律 `E_ANCHOR_DECODE`）：
- 前缀：`0x66`（operand-size）、`0xF2`/`0xF3`（SSE 强制前缀）、REX `0x40..0x4F`；
- 单字节 opcode：`88/89`(MOV r/m←r)、`C6/C7`(MOV r/m←imm)、`00/01`(ADD)、`28/29`(SUB)、`10/11`(ADC)、`18/19`(SBB)、`20/21`(AND)、`30/31`(XOR)、`FE/FF`（`INC/DEC`/`FF /2` call 除外）；
- 双字节 opcode（`0x0F`）：`11`(MOVSS/MOVSD store；`0xF3`→MOVSS、`0xF2`→MOVSD)、`29`(MOVAPS store)、`2B/2C/2D/2E/2F`(CVT*)、`C7`（CMPXCHG8B，仅用于长度）；
- ModRM/SIB 解析：`mod=00/01/10`，`r/m=100` 走 SIB（`base/index/scale`），`mod=01` 收 `disp8`、`mod=10` 收 `disp32`，`mod=00` 无 disp（`rm=101` 为 RIP 相对 `disp32`）；
- 长度 = 前缀 + opcode + ModRM + SIB + disp + imm（按表），**上限 15 字节**；
- 输出：`{ length, mnemonic, opStr, baseRegister, indexRegister, scale, disp, isStore, isRipRelative }`。

**验收判据**：最小解码器对 `tools/test_writer_anchor.py` 里全部样例的 `(bytes → length/mnemonic/baseRegister/disp)` 与 capstone 结果逐项一致；不一致 → 修解码器，**不得**改夹具。

#### 3.2.1 minimal 解码器的覆盖边界（t68 实测口径）

`capstone-wasm` 未随插件分发（`dsh-trainer-factory/node_modules` 里没有该包，`probeDecoder()` 会回落），
因此 shipped 路径是**内置 minimal 解码器**，`selfCheck()` 的 `decoderMode` 报 `"minimal"`、
`decoderReason` 报 `"capstone-wasm 未随插件分发"`。它的**明确边界**：

- **支持**（`decodeOne()` 能返回 `{length, mnemonic, isMemoryWrite, base/index/disp/form/opText}`）：
  前缀 `66`/`F2`/`F3`/段前缀/REX `40..4F`；单字节 store `88/89/C6/C7/00/01/28/29/10/11/18/19/20/21/30/31/FE/FF`；
  双字节 `0F 11`（movss/movsd/movups，按 F3/F2/66 区分）、`0F 29`（movaps）、`0F 2B`（movntps）、`0F B6/BE`（movzx）；
  ModRM 的 `mod=00/01/10`、SIB（含 index=4 的“无 index”特例）、`[rip+disp32]`、`disp8/disp32` 符号扩展。
- **不支持**（返回 `null` → 命中进 `rejected[]`，错误码 `E_ANCHOR_DECODE`）：VEX/EVEX 编码（`C4/C5/62` 开头）、
  `mov r64, imm64`（`B8+rd` 带 8 字节立即数）、`call rel32`/`jmp rel32`（非 store 形态）、字符串指令（`A4/A5/AA/AB`）、
  `xchg`/`cmpxchg` 之外的三操作数形式，以及任何 `mod=11`（寄存器目标，不是内存写）。
- **判定口径**：`rejected[]` 里每条都带 `reason:"decode-failed"` + `message`（含 `E_ANCHOR_DECODE`），
  **不会**把“解不出”当成“没有写入”；`armed==0` 走 `E_WRITE_DENIED`，不等超时。
- **复杂指令用例**（`native/test-native-writer.mjs` 的 decoder 段，纯离线）：`F3 0F 11 41 00`、
  `F2 0F 11 41 08`、`66 0F 11 41 10`、`4C 89 41 20`（REX.W store）、`C7 41 08 00 00 00 00`（imm32）、
  `0F 29 41 30`（movaps）、`44 0F 11 44 24 08`（REX.R + SIB）、`0F 11 05 ?? ?? ?? ??`（rip 相对）；
  反例 `E8 11 22 33 44`、`B8 + 8 字节立即数`、`C5 F8 11 01`（VEX）必须 `null`。

### 3.3 函数签名表（`native/win32.js` 内声明，逐条 C 原型）

> 约定：`koffi.func` 声明里 `_Out_`/`_In_` 前缀用于方向标注；`HANDLE`/`LPVOID`/`SIZE_T` 用 `koffi.alias` 归一。

**kernel32**

| C 原型 | 用途 |
|--------|------|
| `HANDLE OpenProcess(DWORD, BOOL, DWORD)` | 打开目标（`0x0400\|0x0010\|0x0020\|0x0008`） |
| `BOOL CloseHandle(HANDLE)` | 关句柄 |
| `BOOL ReadProcessMemory(HANDLE, LPCVOID, LPVOID, SIZE_T, SIZE_T*)` | 读 |
| `BOOL WriteProcessMemory(HANDLE, LPVOID, LPCVOID, SIZE_T, SIZE_T*)` | 写 |
| `SIZE_T VirtualQueryEx(HANDLE, LPCVOID, PMEMORY_BASIC_INFORMATION, SIZE_T)` | 内存区（§4.4） |
| `BOOL VirtualProtectEx(HANDLE, LPVOID, SIZE_T, DWORD, PDWORD)` | 改保护 |
| `LPVOID VirtualAllocEx(HANDLE, LPVOID, SIZE_T, DWORD, DWORD)` | 桩页 |
| `BOOL VirtualFreeEx(HANDLE, LPVOID, SIZE_T, DWORD)` | 释放桩页 |
| `BOOL FlushInstructionCache(HANDLE, LPCVOID, SIZE_T)` | 刷指令缓存 |
| `HANDLE CreateToolhelp32Snapshot(DWORD, DWORD)` | 枚举快照 |
| `BOOL Module32FirstW(HANDLE, PMODULEENTRY32W)` / `Module32NextW` | 模块（§4.1） |
| `BOOL Process32FirstW(HANDLE, PPROCESSENTRY32W)` / `Process32NextW` | 进程 |
| `BOOL Thread32FirstW(HANDLE, PTHREADENTRY32)` / `Thread32NextW` | 线程（DR 清理要逐线程） |
| `HANDLE OpenThread(DWORD, BOOL, DWORD)` | 打开线程 |
| `BOOL GetThreadContext(HANDLE, PCONTEXT)` / `SetThreadContext(HANDLE, const PCONTEXT)` | CONTEXT（§4.2） |
| `BOOL DebugActiveProcess(DWORD)` / `BOOL DebugActiveProcessStop(DWORD)` | 调试会话 |
| `BOOL DebugSetProcessKillOnExit(BOOL)` | **D-4 必需**：`FALSE` |
| `BOOL WaitForDebugEvent(LPDEBUG_EVENT, DWORD)` | 等事件（超时=毫秒） |
| `BOOL ContinueDebugEvent(DWORD, DWORD, DWORD)` | 配对继续 |
| `BOOL IsWow64Process(HANDLE, PBOOL)` | 位宽判定 |
| `BOOL QueryFullProcessImageNameW(HANDLE, DWORD, LPWSTR, PDWORD)` | 映像路径 |
| `BOOL GetExitCodeProcess(HANDLE, PDWORD)` | `STILL_ACTIVE=259` |
| `DWORD GetLastError(void)` | 唯一错误来源（DEP-5） |

**psapi**

| C 原型 | 用途 |
|--------|------|
| `BOOL EnumProcessModules(HANDLE, HMODULE*, DWORD, PDWORD)` | 模块句柄列表 |
| `BOOL GetModuleInformation(HANDLE, HMODULE, LPMODULEINFO, DWORD)` | 模块基址/大小（§4.5） |

**user32**（仅当面板需要热键时；引擎侧不依赖）：`RegisterHotKey`/`UnregisterHotKey`/`GetMessageW` 不进入 native 内核。

### 3.4 结构体/联合/数组声明清单

必须用 koffi 声明的类型（名字与 §4 一致）：
`MEMORY_BASIC_INFORMATION`、`MODULEENTRY32W`、`PROCESSENTRY32W`、`THREADENTRY32`、`MODULEINFO`、`DEBUG_EVENT`（+ `DEBUG_EVENT.u` 联合：`EXCEPTION_DEBUG_INFO` / `CREATE_THREAD_DEBUG_INFO` / `CREATE_PROCESS_DEBUG_INFO` / `EXIT_THREAD_DEBUG_INFO` / `EXIT_PROCESS_DEBUG_INFO` / `LOAD_DLL_DEBUG_INFO` / `UNLOAD_DLL_DEBUG_INFO` / `OUTPUT_DEBUG_STRING_INFO` / `RIP_INFO`）、`CONTEXT`（x64：1232 字节；x86：716 字节；用 `opaque` + 显式偏移读关键字段即可）。

`char16_t[256]`/`char16_t[260]` 用 `koffi.array('char16_t', 256|260)`；解码后按首个 `\0` 截断。

---

## 4. 结构体尺寸与对齐常量（真实坑位）

> 这一节是**踩过的坑**，不是理论推导。数值写进 `writer.selfCheck()` / `win32.init().abi`，**任一不符 → `E_ABI_MISMATCH`，立即中止**（不是告警）。

| 编号 | 类型 | 正确尺寸/偏移 | 判据来源 |
|------|------|---------------|----------|
| **ABI-1** | `MODULEENTRY32W` | **1080 字节**（x64）——**不是 568**（568 是 32 位/ANSI 版本的直觉值，用它会让 `Module32NextW` 直接失败或读错 `szModule`） | 5×DWORD(20)+pad(4)+ptr(8)+DWORD(4)+pad(4)+HMODULE(8)+WCHAR[256](512)+WCHAR[260](520) = **1080** |
| **ABI-2** | `DEBUG_EVENT` | `sizeof == 176`，**`offsetof(u) == 16`**（3 个 DWORD 之后因 8 字节指针对齐而 pad 4 字节） | `find_writer.py:100-101` 的同款断言 |
| **ABI-3** | `ContextFlags` | **`0x100000 \| 0x1 \| 0x2 \| 0x10` = `0x00100013`**（`CONTEXT_AMD64 \| CONTROL \| INTEGER \| DEBUG_REGISTERS`）；x86 为 `0x00010013` | D-1 / D-11 |
| **ABI-4** | `MEMORY_BASIC_INFORMATION` | **48 字节**（x64：`BaseAddress@0`、`AllocationBase@8`、`AllocationProtect@16`、pad、`RegionSize@24`、`State@32`、`Protect@36`、`Type@40`、pad 到 48） | `pointer_scan.py:139-149` 同款布局 |
| **ABI-5** | `CONTEXT`（x64） | **1232 字节**；字段偏移：`ContextFlags@48`、`Dr0@72`、`Dr7@112`、`Rax@120`、`Rsi@168`、`Rbx@144`、`Rip@248`（`P1Home..P6Home` 占 0..47） | `find_writer.py:112-142` 同款布局（`self_check` 断言 `Rip@248`、`Dr7@112`） |
| **ABI-6** | `CONTEXT`（x86） | **716 字节**；`Eip@184`、`Dr0@4`、`Dr7@20` | 同上（WOW64 分支） |
| **ABI-7** | `MODULEINFO` | **24 字节**（`lpBaseOfDll@0`、`SizeOfImage@8`、`EntryPoint@16`） | psapi |
| **ABI-8** | `THREADENTRY32` | **28 字节**（6×DWORD + LONG） | toolhelp |
| **ABI-9** | `PROCESSENTRY32W` | **568 字节**（**注意**：`PROCESSENTRY32W` 才是 568，别再和 `MODULEENTRY32W` 的 1080 混） | toolhelp |
| **ABI-10** | `DR7` 编码 | `L0=bit0`、`G0=bit1`、`RW0=bits16-17`（`01`=写）、`LEN0=bits18-19`（`00`=1B、`01`=2B、`11`=4B、`10`=8B） | 硬件断点语义 |

`writer.selfCheck()` 的输出必须含：`{ debugEventSize:176, unionOffset:16, contextSize:1232|716, memoryBasicInfoSize:48, moduleEntry32WSize:1080, processEntry32WSize:568, moduleInfoSize:24, threadEntry32Size:28, ctxFlags:0x100013, ctxFlagsFieldOffset:48, ripOffset:248, dr0:72, dr7:112 }`。

> 注意区分两个"偏移"：`ctxFlagsFieldOffset:48` 是 `CONTEXT` 结构里 `ContextFlags` **字段**的位置；`ctxFlags:0x100013` 是写进该字段**值**。两者都不是 16/176（那是 `DEBUG_EVENT` 的事）。

---

## 5. 错误码对照

### 5.1 三层映射

| SCAN-SPEC 码（语义层） | python 退出码 | native `code` | DSH `status` | DSH `exitCode` |
|------------------------|---------------|---------------|--------------|----------------|
| （成功） | 0 | `null` | `ok` | 0 |
| `E_BAD_PARAM` | 2 | `E_BAD_PARAM` | `error` | 2 |
| `E_SPEC_INJECT_LOCK` | 2 | `E_SPEC_INJECT_LOCK` | `error` | 2 |
| `E_NOT_ATTACHED` | 3 | `E_NOT_ATTACHED` | `error` | 3 |
| `E_UNREADABLE` | 3 | `E_UNREADABLE` | `error` | 3 |
| `E_ACCESS_DENIED` | 3 | `E_ACCESS_DENIED` | `error` | 3 |
| `E_TOO_MANY_RESULTS` | 1 | `E_TOO_MANY_RESULTS` | `error` | 1 |
| `E_NO_RESULT` | 1 | `E_NO_RESULT` | `error` | 1 |
| `E_BUDGET` / `E_EDGE_BUDGET` / `E_SEARCH_BUDGET` | 1 | 同名 | `error` | 1 |
| `OK_STATIC` | 0 | `OK_STATIC` | `ok`（`warnings:["OK_STATIC"]`） | 0 |
| `E_WRITER_TIMEOUT`（= `E_BP_TIMEOUT` 别名） | 1 | `E_WRITER_TIMEOUT` | `error` | 1 |
| `E_ANCHOR_DECODE` | 1 | `E_ANCHOR_DECODE` | `error` | 1 |
| `E_ANCHOR_TOO_SHORT` | 1 | `E_ANCHOR_TOO_SHORT` | `error` | 1 |
| `E_DEBUG_CLEANUP` | 1 | `E_DEBUG_CLEANUP` | `error` | 1 |
| `E_DEBUGGER_BUSY` | 1 | `E_DEBUGGER_BUSY` | `error` | 1 |
| `E_TARGET_EXITED` | 1 | `E_TARGET_EXITED` | `error` | 1 |
| `E_WRITE_DENIED` | 1 | `E_WRITE_DENIED` | `error` | 1 |
| `E_INJECT_CONFLICT` | 2 | `E_INJECT_CONFLICT` | `error` | 2 |

**规则**：`code` 字符串**逐字沿用** SCAN-SPEC §1.3 与 `find_writer.py` 已用的名字（`E_WRITER_TIMEOUT` 与 `E_BP_TIMEOUT` 视为同一码的两个别名，native 输出 `E_WRITER_TIMEOUT` 并在 `warnings` 里记别名）。**不允许**新增同义异名。

### 5.2 native 专属码（新增，需同步 SCAN-SPEC §1.3）

| 码 | 触发 | 备注 |
|----|------|------|
| `E_KOFFI_UNAVAILABLE` | vendored koffi 缺失/ABI 不匹配/`selfCheck` 特性缺失 | 附带期望路径与 `koffi.node` ABI（如 `node-v127`） |
| `E_ABI_MISMATCH` | §4 任一常量不符 | **立即中止**，不得继续调调试 API |
| `E_ALLOC_FAILED` | `VirtualAllocEx` 返回 0 | — |
| `E_WIN32` | 其余 Win32 失败（带 `lastError()`） | 兜底，`message` 含 `code=0x…` |
| `E_ENGINE_MODE_UNSUPPORTED` | `TF_ENGINE=off` 且该动作只能由 python 完成 | 迁移完成后应永不出现 |
| `E_EXE_TEMPLATE_MISSING` | `assets/trainer-template.exe` 缺失/无 `.tfcfg` 节 | **不得**回退 `csc` |
| `E_EXE_TEMPLATE_OVERFLOW` | 配置 JSON 超出 `.tfcfg` 保留区 | — |
| `E_PARITY_DRIFT` | native 与 python 对同一输入产物不一致（仅 `TF_ENGINE=python` 对照模式产出） | 迁移期定位用 |

### 5.3 DSH 层 `message` 词表（`docs/SPEC.md` §3.7 兼容）

| 场景 | `errors[0].message` |
|------|---------------------|
| spec 校验失败 | 字段路径行（`features[2].value: 超出 4bytes 范围 [...]`），≤20 条 + `errorsOmitted` |
| 路径逃出 workspace | `outside_workspace` |
| `template` 目标已存在 | `path_exists` |
| koffi 不可用 | `engine_unavailable`（`detail` 带 `E_KOFFI_UNAVAILABLE`） |
| ABI 不符 | `engine_abi_mismatch` |
| EXE 模板缺失 | `exe_template_missing` |
| 超时 | `timeout`（native 内部超时一律走各模块自己的 `E_*`，只有 `engine` 层兜底才用 `timeout`） |

> **不得**用 `csc_not_found`/`exe_unsupported_platform` 表达 native 路线的失败（这两个词属于 python 路线，保留给 `TF_ENGINE=python`）。

---

## 6. 一致性验收与「无 python 六动作全通」

### 6.1 夹具

| 夹具 | 路径 | 用途 |
|------|------|------|
| mock 游戏 v2 | `trainer-factory/mock/mock.c` → `build/out/MockGame.exe` | 链 A（`[16,8,32]`）/ 链 B（`[0,24]`）/ `gPlayers[4]`（`teamId@+8`）/ `ApplyDamage` 共用写点 / `playersWon` |
| mock 观测面 | `build/out/run-*/mock-state.json` | 真值通道（`rva{health,rootA,rootB,players,applyDamage}`、`players[]`、`playersWon`） |
| spec 样例 | `trainer-factory/specs/mock-game.sample.json`、`mock-game.advanced.json` | 三产物生成 |
| 真机靶子 | `TARGET.exe` | writer-anchored 首靶（`root=+0xRVA`、`offsets=[…]`、`field=+0xOFF`、搬家前后值 `V0`） |

### 6.2 与 python 逐项对齐（`[PAR-*]`）

| # | 断言 | 判定方式 | 自动/人工 |
|---|------|----------|-----------|
| **PAR-1** | **链 A**：`scan --mode chains --target <&stamina>` 的 native 输出与 `pointer_scan.py` 输出在这些字段上**逐项相等**：`baseRva`、`offsets`、`depth`、`confidence`、`usable`、`verify.ok` | 两个 JSON 用 `parity.js` 按字段白名单比对（无浮点容差，`confidence` 精确到 2 位） | **自动** |
| **PAR-2** | **链 B**：同上，`offsets=[0,24]`、`base` = `gRootB` 的模块 RVA | 同上 | **自动** |
| **PAR-3** | **writers anchor**：`scan --mode writers --target <&gHealth>` 的 native 输出与 `find_writer.py` 在 `anchor.{baseRegister,fieldOffset,baseRegisterIsTarget,instructionBytes,mnemonic}`、`debug.{contextFlags,detached,residualBreakpoints}` 上相等；`selfCheck` 的 `abi{}` 全字段相等 | 字段比对 + `abi` 精确比对 | **半自动**（需 mock 运行中；`abi` 部分纯自动） |
| **PAR-4** | **struct-diff 同输入同输出**：把**同一批字节**喂给两边（冻结快照 / 同一时刻采样），native 与 `struct_diff.py` 的输出在① 整份 JSON 逐字节（`stringifyPy`）相同；② `fields[].{offset,size,type}` 完全一致；③ `discriminators[]` **集合相等**（offset:type 一一对应，含 `score`/`recommended` 与顺序）—— 三条都成立才算过。**live 运行有明确差异白名单**（见下表） | 冻结字节：整份 JSON 比对 + 判别集合比对；live：只比对结构视图（`fields[].{offset,size,type}`）与 `discriminators[0]` | **自动（冻结）／人工（live）** |
| **PAR-5** | **三产物字节级一致**：同一 spec 下 `.ct`、`.lua` 的文件 **sha256 相同**（native vs python）；AA 正文在 `.ct` 与 `.lua` 中逐字节相同 | `sha256sum` 比对 | **自动** |

**PAR-1..PAR-6 的字段映射与回显口径（t68 定稿，实现以此为准）**：

| 项 | 规则 |
|----|------|
| **头部 spec 回显** | `.ct`/`.lua` 头注释里的 `spec:` 一律是 **文件名 basename**（`path.basename(specPath)`），与 python `load_spec(..., source_file=os.path.basename(path))` 同口径；回包里的 `spec.path` 一律是 **workspace-relative POSIX**（`displayPath`）。native 的 containment 规则不变：先 `resolveFrom(workspace)`、`isInside()` 校验、再写盘，越界仍 `outside_workspace`。**PAR-5 复跑**：同一 spec 经插件 `generate` 产出的 `.ct`/`.lua` 与 `native/generators/__fixtures__/*.golden` 逐字节相同（t68 实测 8/8） |
| **`verifyOk` ↔ `verify.ok`** | python 结果里是 `chain.verify.ok`（对象）；native 回包在 `summarizeChain()` 里把它压成布尔 `verifyOk`，两者**恒等**：`verifyOk === chain.verify.ok === (finalAddress === target && resolve-twice 一致)`。逐项比对时按 `verify.ok ↔ verifyOk` 映射，不要求键名相同；`usable` 的判据两边都是 `verify 通过 && confidence ≥ 0.70 && 根在模块内且非可执行` |
| **链计数** | 回包同时给 `chainCount`（总数）、`totalFound`（同 `chainCount`，供“全量 vs 截断”判断）、`chainsOmitted`（因 `BOUNDS.chains` 上限没回传的条数）与 `truncated` 布尔；`chainsOmitted > 0 ⇒ truncated === true`，反之不成立（doc 自身可能已截断） |
| **字段剪裁** | struct-diff 的 `segment()` 与 python 同为「贪心无重叠」：每个 offset 选 rank 最高的 `(宽度, 类型)`，随后 `off += w`，**已分类区间不会被更宽的指针跨度覆盖**；宽度 8 的 `ptr` 还要求值满足 `v ≥ 0x10000 && v % 8 == 0`（指针值 8 字节对齐）。冻结字节回归断言见 `native/test-native-products.mjs` 的 D 段 |

**PAR-4 的判据与实现要点（t70 定稿；根因已定位并修复）**

**根因（不是剪裁/对齐规则）**：`tools/struct_diff.py:254` 的 `ptr_ok` 三条件是

```python
ptr_ok = all(v >= 0x10000 and v % 8 == 0 and mem.is_readable(v) for v in vals)
```

其中 `mem.is_readable(v)`（`:136-142`）**真读目标进程**：按 4 KiB 页缓存，探针是 `read(addr, 8)` 必须整读成功。
t63 接线时 `runStructDiffNative` 传的是 `isReadable: () => true`（恒真桩），于是

- `float@0 + float@4` 拼出来的假 `ptr8`、
- 偏移 13/21 处那种“值恰好 8 字节对齐”的垃圾跨度

全被判成合法字段 → native 结构视图发散。**修复**：`index.js` 的 `runStructDiffNative` 改为页级缓存 +
`session.read(addr, 8)` 真探针（与 :136-142 同义），并把 `v >= 0x10000 && v % 8 == 0` 放在 isReadable **之前**
（顺序与 :254 一致）；`native/structdiff.js:classify` 的 `ptrOk` 三条件同序调用 `isReadable`。

**据此撤销 t68 的“槽位对齐”争议**：那是恒真桩造出来的假象，不是 python 的规则。冻结基准 `structdiff-4inst`
已用 **python 端到端 `main()` + 真可读性 oracle** 重建（fixture 里带 `readable{value→bool}` 表，40 个候选值里只有 4 个可读）。

| 场景 | 要求 | 判定 |
|------|------|------|
| **同一批字节**（冻结快照 + 同一张可读性 oracle） | 整份 JSON 逐字节相同（`stringifyPy`，含 float 的 `100.0`）+ `fields[].{offset,size,type}` 一一对应 + `discriminators[]` 集合相等（`score` 容差 0） | **必须全过**；实测 **12,520 B 逐字节相同**，10 字段/10 判别（`0:float,4:float,8:int32,12:bool,13:bytes,16:float,20:bytes,24:ptr,32:int32,36:bytes`） |
| **live 并排**（两个进程各自采样） | 结构视图与判别集合**也必须一致**（实测已一致：两边 `8:int32,16:float,24:ptr,12:bool,4:float,20:bytes,36:bytes,13:bytes`）。只允许 `values`/`sampleValues`/`delta` 这类**值**因采样 tick 不同而不同 | 结构/判别不一致 = 缺陷 |
| **teamId 域** | `offset 8 / int32 / score 0.97 / recommended` | 冻结与 live 都必须在，不允许因修复而丢 |

> 参考实现是 python（`trainer-factory/tools/struct_diff.py`，本迁移的 outOfScope）。若将来 python 改了剪裁/对齐语义，native 必须跟着改并在本节同步白名单，**不允许**只改实现不改规格。
| **PAR-6** | **EXE 等价口径**：`.exe` **不要求**字节相同；判定改为 ①`.tfcfg` 配置 blob 的 JSON 与 python 版 `normalizeSpec()` 输出的**规范化 JSON 逐字节相同**（键序排序、`\n`、UTF-8）；②EXE 在 mock 上行为对齐 `[C-1-1..C-1-10]`（由 `mock/e2e` 跑通） | blob 提取比对 + e2e 行为 | **自动**（blob）/ **半自动**（e2e） |

**对齐失败处理**：任一 `PAR-*` 不通过 → 记 `E_PARITY_DRIFT`（带 `expected/actual` 摘要，≤2 KB），**禁止**改夹具或放宽容差蒙过去；确属 python 侧 bug 时先改 python 并重跑基线。

### 6.3 基线固化（迁移期必做）

```bash
# 1) 用 python 引擎产出黄金基线（一次性，入 git）
python trainer-factory/tools/pointer_scan.py --pid <PID> --mode chains --target-address <T> \
    --out trainer-factory/build/parity/chains.python.json
python trainer-factory/tools/find_writer.py --pid <PID> --target <T> --out trainer-factory/build/parity/writer.python.json
python trainer-factory/tools/struct_diff.py --size 40 --instance a=<A>:own --instance b=<B>:enemy \
    --out trainer-factory/build/parity/structdiff.python.json
python trainer-factory/tools/generate.py --spec mock-game.advanced.json --format all \
    --out trainer-factory/build/parity/python-artifacts
# 2) native 跑同一批，比对
node dsh-trainer-factory/native/selfcheck.js --parity trainer-factory/build/parity
```

**动态字段排除清单**（只允许这些不参与比对）：`meta.ts`、`meta.durationMs`、`process.pid`、`target.valueAtScan`（值随 tick 变）、`verify.intervalMs`、`climbSteps[].storage` 的绝对地址（比对 `offset`/`matchKind` 而非绝对地址）。

### 6.4 零外部进程的静态守卫（`[NPY-1]`）

```bash
# native 目录内不得出现任何子进程 API（期望 0 命中）
grep -RnE "child_process|execFile|\bspawn\b|execSync|fork\(" \
    dsh-trainer-factory/native --include=*.js | grep -v "node:child_process" ; echo "hits=$?"
# ContextFlags 只允许派生式，字面量只出现 1 次（D-11）
grep -Rc "0x100000" dsh-trainer-factory/native/writer.js        # 期望 1
grep -Rc "0x00100013\|0x100013" dsh-trainer-factory/native --include=*.js   # 期望 ≤1
# 返回结构里不得出现外部命令字样
grep -Rn "python\|powershell\|csc" dsh-trainer-factory/native --include=*.js | \
    grep -v "python 引擎\|TF_ENGINE\|parity\|注释"              # 期望 0 命中（诊断注释除外）
```

运行期断言：`engine.kind === 'native'` 时，`engine.js` 内置计数器 `spawnCount` 必须为 0（任何 future 的 spawn 调用点都要经过它）。

### 6.5 「无 python 环境六动作全通」（`[NPY-2]`、`[NPY-3]`）

**准备（Windows）**：把 PATH 收缩到只剩 Node 与系统目录，并确认 `python` 已不可达：

```powershell
$env:PATH = "$env:ProgramFiles\nodejs;C:\Windows\System32;C:\Windows"
where.exe python.exe      # 期望：非零退出（找不到）；若有命中则本项判定不成立
where.exe py.exe          # 期望：非零退出
```

**执行（六个动作全跑一遍，逐项断言 `status=ok`）**：

```powershell
$env:TF_ENGINE = "native"
$T = "dsh-trainer-factory/native/selfcheck.js"
node $T --action generate --spec trainer-factory/specs/mock-game.advanced.json --format all  # NPY-2a
node $T --action check    --out trainer-factory/build                                      # NPY-2b
node $T --action template --trainerName "T" --processName "MockGame.exe"                    # NPY-2c
node $T --action scan     --mode exact --process MockGame.exe --value 1000 --value-type float # NPY-2d
node $T --action scan     --mode chains --process MockGame.exe --target-rva 0x2A4B0          # NPY-2e
node $T --action scan     --mode writers --process MockGame.exe --target-rva 0x27000         # NPY-2f
node $T --action struct-diff --process MockGame.exe --size 40 `
     --instance own-1=MockGame.exe+0x2A100:own --instance enemy-1=MockGame.exe+0x2A150:enemy  # NPY-2g
node $T --action inject   --mode spec --spec trainer-factory/specs/mock-game.inject.json      # NPY-2h
```

**判定**：全部 `exitCode==0` 且 `engine.kind=="native"`、`engine.command` 不含 `python|powershell|csc`、`spawnCount==0`；任一失败 → 打印 `code` 与 `lastError()`，判定"迁移未完成"。
**反例（必须能红）**：把 `TF_ENGINE=python` 且 PATH 里删掉 python → 期望 `status=error`、`errors[0].message=="engine_unavailable"`，以此证明"全通"不是因为悄悄回退到 python。

### 6.6 验收编号汇总

| # | 断言 | 判定 | 自动/人工 |
|---|------|------|-----------|
| **MOD-1** | 七个模块文件存在且**只**通过 `win32.js` 触达 koffi（`grep koffi native/*.js` 命中只在 `win32.js` 与 `selfcheck.js`） | 静态 grep | 自动 |
| **MOD-2** | 每个模块的公开函数返回 `{ok,code,errors,warnings,data}`，且**不跨模块 throw**（单测对每个函数喂非法入参，断言返回对象而非异常） | 单测 | 自动 |
| **MOD-3** | `engine.js` 的六 action dispatch 与 `docs/SPEC.md` §3.6 返回结构字段**只增不改**（`status/action/exitCode/artifacts/errors/errorsOmitted/engine` 全部在场） | 结构快照比对 | 自动 |
| **MOD-4** | 地址一律 `BigInt`：单测用 `0x7FF6AABB2A4B0` 与大值 `0xFFFFFFFFFFFFFFFF` 往返，断言不经 Number 截断 | 单测 | 自动 |
| **MOD-5** | 非 `engine/check/exe` 模块不 `import fs`（静态 grep） | 静态 grep | 自动 |
| **MOD-6** | `inject.js` 不写目标内存（只产出文本/字节）：`grep "write(" native/inject.js` 为 0 | 静态 grep | 自动 |
| **MOD-7** | `scanner.js` 的三模式与 `pointer_scan.py` 的 `locate_value` 在 mock 上结果集地址集合相等（同 `valueType`/`region`） | JSON 集合比对 | 自动 |
| **MOD-8** | `pointermap.js` 的 `resolveChain` 与 CE 括号表达式语义一致（`[[[base]+o1]+o2]+o3`），`offsets` 末元素含 `fieldOffset` 且**不再追加** | 单测 | 自动 |
| **MOD-9** | `writer.js` 的 `selfCheck()` 输出 §4 全部字段且与 `find_writer.py` 的 `abi{}` 相等 | 字段比对 | 自动 |
| **DEP-1..DEP-5** | §3.1 的依赖策略（声明式 3.5.0 + 运行期零联网零编译 + `koffiResolvedFrom`/`koffiTried` 诊断、禁运行时安装、capstone 可选、koffi API 面自检、只认 `GetLastError`） | `selfcheck --deps` 逐项断言 | 自动 |
| **ABI-1..ABI-10** | §4 十个常量 | `writer.selfCheck()` + `win32.init().abi` | 自动 |
| **PAR-1..PAR-6** | §6.2 与 python 逐项对齐 | 见各行 | 自动/半自动 |
| **NPY-1** | §6.4 静态守卫 0 命中 | grep | 自动 |
| **NPY-2** | §6.5 无 python 环境六动作全通 | 脚本 `selfcheck.js --six-actions` | 自动 |
| **NPY-3** | §6.5 反例必须红（`TF_ENGINE=python` + 无 python → `engine_unavailable`） | 脚本 | 自动 |

---

## 7. 风险与已知坑位

| # | 坑位 | 后果 | 处置 |
|---|------|------|------|
| 1 | **`MODULEENTRY32W` 用 568 字节**（把 ANSI/32 位尺寸套到 W/x64） | `Module32NextW` 返回 FALSE/`ERROR_BAD_LENGTH`，模块枚举为空 → 链终点判定全崩 | ABI-1 写死 **1080**；`init()` 里 `sizeof` 断言不符即 `E_ABI_MISMATCH` |
| 2 | **`DEBUG_EVENT` 当 24 字节或 union 当偏移 12** | `WaitForDebugEvent` 写越界，字段读到垃圾 → 崩目标或永远等不到命中 | ABI-2：`sizeof==176`、`offsetof(u)==16` |
| 3 | **`ContextFlags` 只给 `CONTROL`**（漏 `DEBUG_REGISTERS`） | 读不到 `Dr0/Dr7`，清理时"以为清了"其实没清 → detach 后目标进程单步异常被杀 | ABI-3 + D-2/D-3；`finally` 逐线程清 |
| 4 | **`MEMORY_BASIC_INFORMATION` 按 32 字节声明** | `VirtualQueryEx` 失败或 `RegionSize` 错位 → 指针图扫到越界/漏区 | ABI-4：**48 字节** |
| 5 | **koffi 传 BigInt 给 `SIZE_T`** 时按 Number 截断 | 读地址错、静默读到别人内存 | C-4：全程 BigInt；`init()` 用 `0xFFFFFFFFFFFFFFFF` 做往返自检 |
| 6 | **Node 版本 ABI 与已装 `koffi.node` 不匹配**（如 node 24 vs 用 node 20 编译的 .node） | `require` 直接抛 `NODE_MODULE_VERSION` 错 → 整个插件不可用 | DEP-1/2：依赖声明为 `koffi@3.5.0` 的 prebuilt 平台包，运行期不编译；`E_KOFFI_UNAVAILABLE` 里带 `process.versions.modules`/`arch` 与 `koffiTried[]` 解析详情 |
| 7 | **capstone-wasm 缺失时静默降级** | 解码结果与 python 不一致却无人知 | DEP-3：`decoderMode` 必须出现在 `selfCheck` 输出与 `engine` 回显里；`PAR-3` 在 `minimal` 模式下必须**仍然通过** |
| 8 | **写断点在写后触发**（寄存器已是写后状态） | `objectBase + fieldOffset != target` → 脏链 | SCAN-SPEC D-9 自洽校验；不成立弃用该命中 |
| 9 | **`WaitForDebugEvent` 无超时/死等** | 插件挂死，DSH 侧只能杀会话 | `timeoutMs` 必填下限 1000；超时走 `finally` 清理并 `E_WRITER_TIMEOUT` |
| 10 | **`DebugSetProcessKillOnExit` 默认 TRUE** | 插件进程退出时调试器把目标一起杀掉（"进程被杀"禁止失败模式） | D-4：`DebugActiveProcess` 之后立刻 `DebugSetProcessKillOnExit(false)` |
| 11 | **模板 `.tfcfg` 溢出** | EXE 启动读半截 JSON → 崩溃 | `E_EXE_TEMPLATE_OVERFLOW`；模板预留 64 KiB 并在 `selfCheck` 断言 |
| 12 | **Python `repr(float)` 与 JS `String(x)` 不同**（`1e-07` vs `1e-7`、`2.5` vs `2.5`） | `.ct`/`.lua` 字节不一致，`PAR-5` 红 | `radix.pyFloatRepr()` + 200 例单测（§2.8） |
| 13 | **结构体字段名大小写漂移**（`modBaseAddr` vs `modBaseAddress`） | koffi 声明与读取处不一致，读到错值 | 类型声明集中在 `win32.js`，其他模块只拿"已解码对象" |
| 14 | **`ContinueDebugEvent` 漏配对**（异常分支直接 return） | 目标进程卡在调试事件里不动，用户以为卡死 | D-5：命中数 == 继续数，`selfCheck` 断言 |

---

## 8. 非目标

1. **不改 `docs/SPEC.md` 的对外契约**（六 action、参数名、返回结构 §3.6、错误词表 §3.7）；native 只做"加两个 `engine.*` 字段"。
2. **不改 `index.js` / `client.js`**（t59 范围外）。`index.js` 需要的最小改动（`TF_ENGINE` 分支 + `spawnCount` 守卫）由实现任务单独提出，本文只描述**要求**，不假设已改。
3. **不做内核态/驱动/DBVM 调试**；只用 Win32 用户态调试 API。
4. **不实现 CE 的指针扫描器 `.ptr` 兼容**，也不做跨会话扫描结果缓存。
5. **不在 native 里重写 CE 的表达式解析器**（`Module+0xRVA`/纯数字/括号指针三种形态够用）。
6. **不做多目标并发调试**：同一时刻只允许一个调试会话（`E_DEBUGGER_BUSY`）。
7. **不追求 `.exe` 与 python 版字节相同**（§6.2 PAR-6 的等价口径）。
8. **不做 WASM 之外的第三方反汇编**（不用 `capstone` 原生 .node，避免第二套 native 依赖）。
9. **不自动下载任何依赖**（DEP-2）。

---

## 9. 追溯矩阵

| 能力 | python 现状 | native 模块 | 对外 action / mode | 验收 |
|------|-------------|-------------|--------------------|------|
| spec 校验/归一化 | `tools/spec.py` | `spec.js` + `radix.js` | `generate`/`check`/`template`/`inject` | MOD-3、PAR-5、NPY-2a |
| 值定位 | `pointer_scan.py::locate_value` | `scanner.js` | `scan --mode exact\|unknown-initial\|snapshot-pair` | MOD-7、PAR-1/2 前置、NPY-2d |
| 指针图 + BFS | `pointer_scan.py::build_pointer_map/find_chains` | `pointermap.js` | `scan --mode chains` | PAR-1、PAR-2、NPY-2e |
| writer-anchored climb | `climb_chain.py` | `pointermap.js::climbFromObjectBase` | `scan --mode chains-anchored`（先 `writers` 取 anchor） | PAR-1（真机第 8 关 + mock） |
| 硬件写断点调试器 | `find_writer.py` | `writer.js` | `scan --mode writers` | PAR-3、MOD-9、ABI-1..10、NPY-2f |
| 结构对比 | `struct_diff.py` | `structdiff.js` | `struct-diff` | PAR-4、NPY-2g |
| 注入校验/桩构建 | `generators/inject/*` + `spec.py` 校验 | `inject.js` | `inject` | MOD-6、NPY-2h |
| `.ct`/`.lua` 生成 | `generators/{ct,lua}` | `generators/{ct,lua}.js` | `generate --format ct\|lua\|all` | PAR-5、NPY-2a |
| `.exe` 生成 | `generate.ps1` + `csc` | `generators/exe.js`（模板补丁） | `generate --format exe` | PAR-6、ABI/模板自检 |
| 全量自检 | `check.py` | `check.js` | `check` | MOD-3、NPY-2b |
| 零外部进程 | — | `engine.js`（`spawnCount`）+ 静态守卫 | 全部 | NPY-1、NPY-2、NPY-3 |

---

## 10. 修订记录

| 版本 | 日期 | 改动 | 依据 |
|------|------|------|------|
| v1.0 | 2026-12-10 | 初版：迁移范围与模块边界（win32/scanner/pointermap/writer/structdiff/inject/generators + spec/radix/check）、koffi 3.5.0 vendored 依赖策略与绑定清单、结构体尺寸常量（ABI-1..10）、三层错误码对照、PAR-1..6 与 NPY-1..3 验收、14 条坑位、非目标 9 条、追溯矩阵 | 任务 t59；`dsh-trainer-factory/docs/SPEC.md`（§3.6/§3.7）；`trainer-factory/docs/SCAN-SPEC.md`；`tools/{pointer_scan,find_writer,climb_chain,struct_diff,spec,check}.py`；`generators/{ct,lua,inject,exe}`；`mock/mock.c`（v2 `gPlayers`/`ApplyDamage`/`playersWon`）；本机 node v24.11.0 / koffi 3.5.0 预编译约束 |
