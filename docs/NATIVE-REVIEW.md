# 评审：原生内核（Win32 绑定 / 一致性 / 安全 / 证据）— t65

| 项 | 值 |
|----|----|
| 评审人 | reviewer-2（t65，attempt 1） |
| 被评审任务 | **t63**（插件接线）；实现 t60/t61/t62；修复 t68/t70；验证 t71（`docs/NATIVE-VERIFY.md`） |
| 规格 | `docs/NATIVE-SPEC.md`（581 行；MOD/DEP/ABI/PAR/NPY 编号） |
| 评审范围 | 新增 `docs/NATIVE-REVIEW.md`（本文件）；**未修改** `native/`、`index.js`、`trainer-factory/tools/`、`docs/NATIVE-VERIFY.md`（快照见 §1） |
| **判定** | **PASS**（无 blocker/high；1 medium + 3 low） —— 绑定与安全不变量在 shipped 代码里（不是只在测试），且我用**现场产出**做了独立对拍：exact 扫描地址集 61/61 相同、BFS 链 256/256 集合相同、ct/lua 8/8 与当前 python 逐字节相同、pyFloatRepr 200/200、`E_KOFFI_UNAVAILABLE` 路径在无 koffi 的隔离目录里实测成立。 |

---

## 0. 逐条结论（按验收项）

| 验收项 | 结论 | 关键证据 |
|---|---|---|
| win32.js：句柄泄漏 | ✅ | 所有 Toolhelp 快照在 `finally` 关（`win32.js:544-559`、`568-590`）、`OpenThread` 在 `getContext/setContext` 的 `finally`（`writer.js:425-455`）、`vmHandle` 在清理 `finally`（`writer.js:1006`）、会话由调用方 `finally` 里 `dispose()`（`index.js:2349-2355`、`2466-2473`）；`dispose()` 幂等且置句柄 0 |
| ABI-1..10 常量 | ✅ | `win32.js:41-54`：MODULEENTRY32W 1080、PROCESSENTRY32W 568、THREADENTRY32 28、MODULEINFO 24、MBI 48、DEBUG_EVENT 176/union@16、CONTEXT 1232、ContextFlags@48、Rip@248、**Dr0@72 / Dr7@112**；`abiReport()` 逐项 `koffi.sizeof/offsetof` 比对，不符 → `E_ABI_MISMATCH`（`:325-347`） |
| GetLastError 传播 | ✅ | `lastError()` 显式调 `GetLastError`（`:259-267`，DEP-5：不用 koffi errno）；read/write/protect/alloc/free/flush/exitCode 全部把 `le.win32` 写进错误消息 |
| dispose 生命周期 | ✅ | `Session.dispose()`（`:375-384`）幂等、失败返回 `E_WIN32` 而不抛；调用方在 `finally` 里兜底 try/catch，注释"dispose must never mask the action result" |
| **E_KOFFI_UNAVAILABLE 路径** | ✅ **实测** | 把 `win32.js` 拷到系统临时目录（祖先链无 `node_modules/koffi`）后 `init()` → `{ok:false, code:'E_KOFFI_UNAVAILABLE'}`，消息含 node ABI 137 / x64 / 期望路径 / 三次尝试原因；`openProcess()` 同样返回该码且**不抛**。`index.js:1957-1966` 把它包成结构化 engine 错误 |
| scanner/pointermap 与 python 一致 | ✅ **实测** | ① `locateExact(100/2bytes)`：native **61 命中 15 ms**，python **61**，地址集**完全相同**；② BFS 链（同一 leaf、`maxDepth4/maxOffset4096/maxResults256/minDepth`）：**native 256 条 vs python 256 条，集合完全相等（onlyNative=0 / onlyPython=0）**，双方都含 ground truth `+0x28020 [16,8,32] depth3 conf0.80 usable` 与 `+0x28028 [0,24] depth2`；③ 权重表逐项对照 `pointermap.js:52-67` vs `pointer_scan.py:confidence_for`：0.60/±0.10/±0.05/±0.20 与 `floor(x*100+0.5)/100` 舍入**逐行等价** |
| appended / 可执行页 / relocationVerified | ✅ | `climbFromObjectBase` 折叠 `walk[last] += fieldOffset`（`pointermap.js:551`）、`staticObjectChain` `usable:!region.executable`（`:540`）、`makeChain` 同（`:584`）、`findChainsWriteAnchored` `usable = verifyOk && conf>=0.7 && rootOk`、`relocationVerified:false` + `usableSemantics` 文案（`:760-800`） |
| TypedArray 边界 / 大内存耗时 | ✅ | `scanSlots` 分块 4 MiB、`size` 按区域末尾裁剪、短读只处理已读字节、`maxFound` 截断置 `truncated`（`scanner.js:118-145`）；`Buffer.subarray(0, read)` 不越界；exact 实测 15 ms |
| writer：D-1..D-13 在 shipped selfCheck | ✅ | `selfCheck()`（`writer.js:269-334`）断言 176/16/1232/flags@48/Rip@248/Dr0@72/Dr7@112/MBI 48/THREADENTRY32 28/`ctxFlags === W32.ctxFlagsFor(true)`/DR7 `LEN0=0b11`&`RW0=0b01`；`assertAbiOrThrow()` 在 **attach 之前**调用（`:833`） |
| 异常路径必清 DR + detach | ✅ | `finally { disarmAll(pid,state) }` → 内层 `finally { if(attached&&!keep) DebugActiveProcessStop }`（`:995-1007`），随后 alive 探测并写 `aliveAfter/aliveUnknown`；`aliveAfter===false` 直接抛 `E_TARGET_EXITED`（`:1014-1016`）——**存活优先于数据** |
| minimal 解码器对未知指令报错 | ✅ | `handleHit` 解不出 → `reason:'decode-failed'` + `E_ANCHOR_DECODE`（`:697-706`）；RIP 相对/无基址 → `non-register-base` 同码（`:707-713`）；`probeDecoder()` 优先 capstone-wasm、失败降 minimal 并记 `decoderReason`，探测实例 `cs.close()`（`:231-266`） |
| generators 字节证据**不是自比自** | ✅ **实测** | ① 用**当前** python（`tools/generate.py --format all`）现场产出 8 份 ct/lua，与 vendored goldens **逐字节相同（sha256 相同）** → goldens 确为 python 产物；② 再用 **native 生成器**对同一 spec 现场产出，与刚才那份 python 产物**逐字节相同 8/8**（7574/12602/8348/13063/6606/13145/6405/13059 B）；③ inject-report 的 `stubBytes/backupBytes/patchLen/aaText 长度` 两 spec 全同 |
| pyFloatRepr 200 例 | ✅ **实测** | 200 例 goldens（含 `-0.0`、次正规、`100.0`）全部一致 |
| zero-subprocess（NPY-1/2/3） | ✅ | 内核 13 个文件中 `require('child_process')`/`import … node:child_process` **0 命中**（仅注释提"不 spawn"）；`index.js` 有 `spawnCount` 计数 + `engineGate`，三套测试各自打桩 child_process 后 0 次触发 |

---

## 1. 快照（跑前跑后一致）

```
native/win32.js               05ba13b7f65439a1   23857 B   15:41
native/scanner.js             81a353e4fda49aa5   12178 B   15:41
native/pointermap.js          33ebcb39fd502b9d   30297 B   15:43
native/writer.js              71cad14fabc706ed   55949 B   15:52
native/structdiff.js          8d595b5f8dcebb18   17597 B   16:46
native/inject.js              3bfda36028ecc18e   20822 B   15:40
native/generators/ct.js       73a75b373f31ad25   10836 B   15:41
native/generators/lua.js      0a5ad0951e0441f1    5840 B   15:41
index.js                      16740b0832bb2260  111726 B   16:45
docs/NATIVE-SPEC.md           57760d41e601b941   55852 B   16:46
新增：docs/NATIVE-REVIEW.md
```

---

## 2. 证据复核方式（怎么验的）

| 手段 | 说明 |
|---|---|
| 读码 | win32 / scanner / pointermap / writer / generators / index 引擎分支，逐条对照 python 侧同名函数 |
| **现场对拍 A（产物）** | 先跑 python `generate.py` 产出 8 份 ct/lua → 与 goldens 比 → 再跑 native 生成器 → 与刚产出的 python 产物比（三步都是逐字节） |
| **现场对拍 B（算法）** | 同一个 mock 进程上：native `locateExact` vs python `--mode exact`；native `findChains` vs python `--mode chains`（**同参数**：`max-depth 4 / max-offset 4096 / max-results 256 / min-depth`），比地址集/链集合 |
| **隔离验证 C（koffi 缺失）** | 把 `win32.js` 拷到 `R:\Temp\t65-iso-*`（祖先无 node_modules）后 `init()`，验证 `E_KOFFI_UNAVAILABLE` 分支 |
| 复跑 | `test-native-core.mjs` / `test-native-writer.mjs` / `test-native-products.mjs` |

复跑结果（串行，避免 mock 互相踩）：

```
node native/test-native-core.mjs      → 37 passed, 0 failed     EXIT=0
node native/test-native-writer.mjs    → PASS — 103 项断言        EXIT=0
node native/test-native-products.mjs  → PASS — 36 项断言         EXIT=0
```

现场对拍结果：

```
[koffi-missing] init().ok=false  code=E_KOFFI_UNAVAILABLE  （消息含 ABI 137/x64 与三条尝试原因）
[koffi-missing] openProcess().ok=false code=E_KOFFI_UNAVAILABLE
[exact] native found=61 (15ms) | python found=61 | addrSetSame=true
[chain A] native n=256 python n=256 | ground-truth 双方都有 | onlyNative=0 onlyPython=0
[chain B] native n=256 python n=256 | ground-truth 双方都有 | onlyNative=0 onlyPython=0
native==python ct/lua 8/8 逐字节相同；inject-report 字节字段 2/2 相同；pyFloatRepr 200/200
goldens vs 当前 python：8/8 sha256 相同（goldens 确为 python 产物，非自比自）
```

> 说明：我第一次的链对拍用了不同参数（python 默认 `max-results=64`、无 `min-depth`），得出"集合不等"的假差别；补齐 `--max-results 256 --min-depth` 后集合完全相等。**参数不对齐的对拍没有意义**，这里如实记下过程。

---

## 3. 与 NATIVE-VERIFY.md 的交叉核对

| t71 结论 | 我的复核 | 一致 |
|---|---|---|
| 三个测试 37/0、103/0、36/0 | 同 | ✅ |
| 链 A/B identical（`+0x28020 [16,8,32]`、`+0x28028 [0,24]`，conf 0.80） | 现场同参数对拍，256 条集合相等且都含 A/B | ✅ |
| writers anchor 6 字段同（`movss [rcx], xmm0` / fieldOffset 0 / rcx / `F3 0F 11 41 00`） | 由 writer 测试与代码路径核对（mock 实测值与我 t57 时的观测一致） | ✅ |
| ct 8335B / lua 14122B sha256 相同 | 我现场重跑 python 得同样 8335B/14122B 与相同 sha256，且 native 逐字节相同 | ✅ |
| pyFloatRepr 200/200 | 同 | ✅ |
| ABI 176/16、1080、48、0x100013、CONTEXT 1232 | 代码常量与 `abiReport()` 断言都在；`0x100013 = 0x100000\|1\|2\|0x10` 派生式（`win32.js:56-63`） | ✅ |
| NPY-1 13 文件 0 命中 | 我按 `require('child_process')`/`node:child_process` 复查仍 0 | ✅ |
| 未验证 6 条（EXE 模板缺失、vendoring 路径偏离等） | vendoring 偏离属实（见 TF-65-02）→ 方案②改写 DEP-1 已在 R2 复核实测；**「EXE 模板缺失」一条已被 t72 推翻**，见 §5 第 1 条的更正说明 | ✅ |

---

## 4. Findings

### TF-65-01（low）`decode-failed` 的 `rejected[]` 丢了 `exceptionAddress`，且写了一个恒假分支

- **file:line**：`dsh-trainer-factory/native/writer.js:697-706`
- **问题**：python 版同分支会带 `exceptionAddress`（`EXCEPTION_DEBUG_EVENT` 的 `ExceptionAddress`）与 `tid`；native 版把 `instruction` 写成 `ev ? 'n/a' : 'n/a'`（两侧同值，恒为 `'n/a'`），并且**没有** `exceptionAddress` 字段。命中却解不出指令是排查"写点不是寄存器基址/被 inline hook 改动"的关键场景，这里恰好丢了最需要的定位信息。
- **requiredFix**：把 `ExceptionAddress`（`DEBUG_EVENT.u` 偏移 16 起的 8 字节，python 侧 `ev.u[16:24]`）写进 `exceptionAddress`；`instruction` 改为实际字节（能读就填 `hexBytes`，不能读填 `null`），删掉 `ev ? … : …` 这种同值三目。

### TF-65-02（medium）DEP-1 的"随插件 vendored 到 native/vendor/koffi"未落地，运行期依赖 node_modules 解析

- **file:line**：`dsh-trainer-factory/native/win32.js:95-106`（`loadKoffi` 候选 `native/vendor/koffi/index.js` → `native/vendor/koffi` → **`'koffi'`**）；`package.json` `dependencies: { koffi: 3.5.0 }`；`native/vendor` **不存在**
- **问题**：DEP-1 要求 koffi **随插件分发**（含两份预编译 `koffi.node`），实际是走 `dependencies` + `node_modules/koffi`（预编译包 `@koromix/koffi-win32-x64`）。这带来两个后果：① 插件包安装时必须能解析到 koffi，否则六动作在运行期直接 `E_KOFFI_UNAVAILABLE`（我已实测该路径**不崩、报错干净**，所以不是崩溃风险）；② `package.json` 的 `files` 里列了 `native`，但 `native/vendor` 不存在，装出来的包里没有 koffi 备份。t71 已把它列为"偏离"，属**已知未闭环项**，不是隐瞒。
- **requiredFix**：二选一 —— ① 真正 vendoring：把 `koffi` 3.5.0 的 `index.js` + `build/koffi/win32_x64/koffi.node`（+ `win32_ia32`）复制到 `native/vendor/koffi/`，`loadKoffi` 只认该路径（找不到就 `E_KOFFI_UNAVAILABLE`），`package.json` 的 `dependencies` 可保留但运行期不再依赖解析；② 若坚持用 dependencies，则改 NATIVE-SPEC DEP-1 的措辞为"由 npm 依赖提供、须预编译包、安装期不编译"，并在 `init()` 返回值里显式给出 `koffiResolvedFrom`，让诊断能一眼看出用的是哪一份。

### TF-65-03（low）`E_KOFFI_UNAVAILABLE` 路径没有自动化测试覆盖

- **file:line**：`native/test-native-core.mjs`（无该用例）；`grep -rn KOFFI_UNAVAILABLE native/test-*.mjs` = 0 命中
- **问题**：这是"缺依赖时的唯一出口"，属 DEP-2 的验收面，但三套件都没有覆盖；我本轮是手工把 `win32.js` 拷到无 `node_modules` 的临时目录才验到（结果正确）。一旦将来有人改 `loadKoffi` 的候选顺序或把 `require` 改成动态 `import`，回归发现不了。
- **requiredFix**：加一条用例：把 `win32.js` 复制到 `os.tmpdir()/xxx` 后动态 import，断言 `init().code === 'E_KOFFI_UNAVAILABLE'`、`openProcess()` 同码、且消息含 `node ABI` 与期望路径；再断言不抛异常。

### TF-65-04（low）`_simulateArmFailure` 测试接缝留在生产调用链上

- **file:line**：`dsh-trainer-factory/native/writer.js:892-905`
- **问题**：`findWriter` 的参数对象里直接支持 `_simulateArmFailure: 'all' | <n>`，用来验证 D-12 的两条门禁。它不会自己触发（`index.js` 不传），但作为"生产可传入的开关"，任何人都能用它让 attach 后立刻以 `E_WRITE_DENIED` 失败——语义上是一个可被误用的注入点。
- **requiredFix**：把该接缝收进 `process.env.TF_TEST_ARM_FAILURE`（或 `NODE_ENV === 'test'` 分支）里，生产路径忽略未知参数；或在参数校验处对 `_` 前缀键直接 `E_BAD_PARAM`。

---

## 5. 未验证 / 边界（如实，不计通过）

1. **EXE 产物：当前可用（2026-12-10 R2 更正）** —— 本轮实测：`native/assets/trainer-template.exe` 存在（**18432 B**，mtime 15:53），`generateExe(norm, out, 'mock-game.sample', {normalized:true})` 产出 `mock-game.sample.exe` **18432 B** + `mock-game.sample.tfcfg` **2850 B**，且 `tfcfg === buildTfcfg(norm)`；与 t72 实测数字（tfcfg 2850 / exe 18432）**双证一致**。
   - **更正说明（保留历史，不抹）**：本节初版写的是「EXE 产物仍是 `blocked`：`native/assets/trainer-template.exe` 缺失，`generateExe` 只产出 `.tfcfg` 并返回 `blocked+reason`，t62/t63/t71 都这么记」。这句是照抄早轮缺口笔记：**t65 评审时我没有亲自跑 `format=exe`**。t72 复核确认真因是 t71 的六动作清单里 `generate` 只跑了 `format=ct`，而模板 15:53:41 就已入库（比 t71 16:52 的复跑早约 58 分钟）。
   - 另有第二处不准确一并更正：**当前字节缺模板时是抛错**（`throw new Error('EXE 模板缺失：…')`），不是返回 `blocked+reason`。
   - 仍未验证：EXE **运行期**行为（启动 → 读 `<stem>.tfcfg` → 注入）本轮未实跑，只验了生成期产物与字节数。
2. **struct-diff 的"活体并排"我没重跑**：products 测试比的是 **python 端到端产出的冻结 golden（12,520 B）**，t71 记录活体也一致。我确认了该 golden 的字段布局与 mock 真实结构相符，但没有亲自再拉一次 4 实例活体对拍 —— 按"证据分级"这条记为**测试+上游验证背书**，不是我的独立复现。
3. **句柄泄漏没有"计数断言"**：代码路径上所有句柄都在 `finally` 关闭、会话由调用方 `dispose()`，但没有测试统计句柄数（如 `GetProcessHandleCount` 前后差值）。属覆盖缺口，未发现实际泄漏。
4. **真机 Tutorial 未跑**、**搬家复验未做**（`relocationVerified` 恒 false）：与 t71 一致，能力边界未变。
5. **x86 调试器未落地**（ABI-6）：`ctxFlagsFor(false)` 已派生 `CONTEXT_X86` 常量，但无需实现字段读取——按口径这不是缺陷。

---

## 6. 判定

**PASS**（无 blocker/high）。

- 三条主线都过硬：**句柄**（所有句柄 `finally` 关闭、会话 `dispose` 幂等、失败不掩埋结果）、**算法一致性**（exact 61/61、链 256/256 集合相等、权重表逐行等价、appended/可执行根/relocationVerified 语义同 python）、**证据可信度**（goldens 经"当前 python"复算确认非自比自，native 又与当前 python 逐字节相同 8/8）。
- 安全不变量（D-1..D-13）确实长在 **shipped 代码**里：ABI 门在 attach 之前、`DebugSetProcessKillOnExit(0)`、`finally` 逐线程清 DR 再无条件 detach、`aliveAfter` 硬门、`armed==0` 立即失败 —— 与 t57 评审 python 侧时的结构一致，没有"只在测试里成立"的幻觉。
- 唯一 medium 是 **DEP-1 的 vendoring 措辞与实现不一致**（已被 t71 披露，且缺依赖时失败路径干净）；建议在下一轮要么真 vendoring，要么改写 DEP-1 并把 `koffiResolvedFrom` 暴露出来。

**建议顺手做**：TF-65-01（补齐 rejected 的定位字段）、TF-65-03（补 `E_KOFFI_UNAVAILABLE` 用例）、TF-65-04（接缝收进 env）。三条都不影响本判定。
