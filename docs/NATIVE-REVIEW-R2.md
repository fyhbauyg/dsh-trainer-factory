# Round 2 复核：t65 四条 findings 修复 + EXE 条目更正（t75）

| 项 | 值 |
|----|----|
| 评审人 | reviewer-2（t75，attempt 1） |
| 被评审任务 | **t73**（TF-65-01/03/04 修复）、**t74**（TF-65-02 方案②）、**t72**（EXE 观察更正） |
| 上游 | `docs/NATIVE-REVIEW.md`（t65 判定 PASS + 4 findings）、`docs/NATIVE-SPEC.md` DEP-1、`docs/NATIVE-VERIFY.md`（t71/t72） |
| 评审范围 | 新增 `docs/NATIVE-REVIEW-R2.md`（本文件）+ **更正** `docs/NATIVE-REVIEW.md` 的 EXE 条目；**未修改** `native/`、`index.js`、`NATIVE-SPEC.md`、`NATIVE-VERIFY.md` |
| **判定** | **PASS**（无 blocker/high；0 medium + 2 low） —— 四条 finding **全部在当前字节上复现为已修**，且每条都有我自己跑出来的证据：`exceptionAddress` 从 `DEBUG_EVENT.u@16` 解出真值、`koffiResolvedFrom` 实测为 `…\node_modules\koffi\index.cjs` 且文件真实存在、隔离目录缺件回包带 `koffiTried[]`、接缝在无 `TF_WRITER_TEST_SEAM=1` 时被 `E_BAD_PARAM` 拒绝。EXE 条目已按 t72 证据更正并保留历史。 |

---

## 0. 逐条复核

| Finding | 修复点 | 我的独立证据 | 结论 |
|---|---|---|---|
| **TF-65-01**（`decode-failed` 丢 `exceptionAddress` + 恒同值三目） | `native/writer.js:725-737` 新增 `exceptionAddress(ev)`（`Buffer.from(ev.u)` 长度 ≥24 时 `readBigUInt64LE(16)`）；`:743/758/771/786` 四类 rejected 统一带 `exceptionAddress`；`:757-763` 增 `decodeWindow` 与真实字节 `<undecoded 15B @0x…: XX XX>`；`ev ? 'n/a' : 'n/a'` **已删除** | 代码走查（偏移 16 == EXCEPTION_RECORD.ExceptionAddress，与 python `ev.u[16:24]` 一致）；测试日志 `[PASS] exceptionAddress() 从 DEBUG_EVENT.u 解出地址 — 0x1716151413121110`、`[PASS] decode-failed 分支带 exceptionAddress`；`grep "ev ? 'n/a'"` = 0 命中 | ✅ 已修 |
| **TF-65-02**（DEP-1 vendoring 与实现不一致） | `NATIVE-SPEC.md:264` DEP-1 整条改写为**方案②**：声明式依赖 `koffi@3.5.0`、**运行期零联网零编译**（禁 node-gyp/cnoke/prebuild-install，只 `dlopen`）、缺件必报 `E_KOFFI_UNAVAILABLE` 且带 `koffiResolvedFrom`/`koffiTried[]`/`process.versions.modules`+`arch`；解析顺序 vendor→包名。`win32.js:95/126/138` 记录解析来源，`:354` 成功回包暴露、`:355` 失败回包带 `koffiTried` | **实跑**：`init()` → `ok=true`、`koffiVersion=3.5.0`、`koffiResolvedFrom=C:\…\dsh-trainer-factory\node_modules\koffi\index.cjs`（`fs.existsSync` **true**）、ABI 176/16/flags `0x100013`。**隔离目录**（祖先无 node_modules）→ `ok=false, code=E_KOFFI_UNAVAILABLE`、`koffiResolvedFrom:""`、`koffiTried=[{vendor/index.js,""},{vendor,""},{"koffi",""}]`、`node={v24.11.0, modules 137, x64}` | ✅ 已修（按方案②） |
| **TF-65-03**（`E_KOFFI_UNAVAILABLE` 无用例） | `writer.js:131-152` 新增 `probeKoffi(loader)`（不抛，返回 `{ok,code,error,missing}`），`:158` `koffiLoad()` 复用；`:1513` 导出；测试新增 4 条（缺失/版本漂移/真实可用/任何路径不抛） | 日志：`[PASS] koffi 缺失 → probeKoffi 返回 E_KOFFI_UNAVAILABLE（不抛）`、`[PASS] koffi 版本漂移（缺 API）→ … + missing[]`（missing 列出 `struct,union,array,pointer,alias,opaque,…`）、`[PASS] 真实 koffi 探测 ok=true`；writer 断言数 103 → **114** | ✅ 已修（覆盖范围见 TF-75-02） |
| **TF-65-04**（`_simulateArmFailure` 接缝在生产链上） | `writer.js:875-886` `assertNoTestSeamKeys()`：无 `TF_WRITER_TEST_SEAM=1` 时任何 `_` 前缀键 → `E_BAD_PARAM`；`:888` 在 `findWriter` **入口第一行**调用 | 代码走查（调用先于任何参数处理）；日志 `[PASS] 接缝被拒后目标仍存活` + 随后 env 门禁下 `[PASS] armed==0 → E_WRITE_DENIED`（**186 ms**，非 timeout）、`[PASS] 部分 arm 失败 → warnings 含 partial-arm`、`partialArm={"armed":1,"threads":2,"failedTids":[17792]}` | ✅ 已修 |
| **EXE 条目更正**（t72） | —— | **我自己复现**：`native/assets/trainer-template.exe` **18432 B**（mtime 15:53）存在；`generateExe(norm,out,'mock-game.sample',{normalized:true})` → `mock-game.sample.exe` **18432 B** + `mock-game.sample.tfcfg` **2850 B**，且 `tfcfg === buildTfcfg(norm)`；与 t72 的 2850/18432 **双证一致**。另发现当前字节缺模板是**抛错**（`throw new Error('EXE 模板缺失：…')`）而非 `blocked+reason` | ✅ 已更正（见 §3） |

---

## 1. 快照（跑前跑后一致）

```
native/win32.js               89bb212555e30c30   25248 B   17:02   ← t74
native/writer.js              e254b00e898af1c9   59516 B   17:03   ← t73
native/test-native-writer.mjs efcfc7af4e21734d   19916 B   17:03   ← t73
native/test-native-core.mjs   68b809b0c05cd460   14274 B   15:43
native/test-native-products.mjs 8752e92e7a8d4066 17781 B   16:45
native/generators/exe.js      8356040171389c9f    2450 B   15:50
docs/NATIVE-SPEC.md           ec3da02ce9d75863   56687 B   17:02   ← t74
docs/NATIVE-VERIFY.md         fc3f867fcaef9b8c   16479 B   17:00   ← t72
docs/NATIVE-REVIEW.md         本文件同目录（本轮更正 EXE 条目）
新增：docs/NATIVE-REVIEW-R2.md
```

---

## 2. 复跑与实测命令

```
node --check native/win32.js     → 0
node --check native/writer.js    → 0
node native/test-native-core.mjs     → 37 passed, 0 failed      EXIT=0
node native/test-native-writer.mjs   → PASS — 114 项断言        EXIT=0   （t65 时 103）
node native/test-native-products.mjs → PASS — 36 项断言          EXIT=0

[init] ok = true | koffiVersion = 3.5.0
[init] koffiResolvedFrom = C:\Users\congge\Documents\dsh\dsh-trainer-factory\node_modules\koffi\index.cjs
[init] resolved 真实存在 = true | abi.debugEventSize = 176 | unionOffset = 16 | ctxFlags = 0x100013
[iso]  ok = false | code = E_KOFFI_UNAVAILABLE | koffiTried = 三候选均 resolved:"" | node = {v24.11.0, 137, x64}
[exe]  ok = true | mock-game.sample.exe 18432 B + mock-game.sample.tfcfg 2850 B | tfcfg == buildTfcfg(norm) = true
[exe]  missing-template → throws: EXE 模板缺失：…（先跑 build-template.ps1）
```

---

## 3. `NATIVE-REVIEW.md` 的 EXE 条目更正（已落盘，保留历史）

改动两处，均在原文件里以"更正说明"形式保留原错误表述：

1. §3 表格末行：把"EXE 模板缺失"标注为**已被 t72 推翻**，并指向 §5 的更正说明。
2. §5 第 1 条：由「EXE 产物仍是 `blocked`…返回 `blocked+reason`」改为「**当前可用**（exe 18432 + tfcfg 2850，我的独立复现 + t72 双证）」，并写明：
   - 原表述的真因（t65 时我没有亲自跑 `format=exe`，照抄早轮缺口笔记；模板 15:53:41 早已入库，早于 t71 16:52 复跑约 58 分钟）；
   - **第二处不准确一并更正**：当前字节缺模板是**抛错**，不是返回 `blocked+reason`；
   - 仍未验证：EXE **运行期**行为（启动→读 tfcfg→注入）本轮没实跑，只验了生成期产物。

---

## 4. Findings

### TF-75-01（low）`init()` 的"koffi API 缺失"分支没带 `koffiResolvedFrom` / `koffiTried`

- **file:line**：`dsh-trainer-factory/native/win32.js:365-366`（`if (missing.length) { return fail(E.KOFFI_UNAVAILABLE, …) }`）对照 `:352-357`（load 失败分支带 `koffiResolvedFrom`/`koffiTried`/`node`）
- **问题**：DEP-1 要求"缺件/不可解析时**必须**报 `E_KOFFI_UNAVAILABLE`，错误体里带实际解析来源与尝试路径清单"。**版本漂移**（包能加载但缺 `struct/union/…`）是同码的另一条出口，却没带这套诊断外壳 —— 而这恰恰是最需要"你解析到的到底是哪一份 koffi"的场景（装了错版本时，路径就是唯一线索）。`writer.probeKoffi` 对同一场景是返回 `missing[]` 的，两侧诊断不一致。
- **requiredFix**：把 `:352-357` 的 `data` 复制到 `:365-366` 这条 fail（至少 `koffiResolvedFrom` + `node`），并在 `missing` 之外补 `koffiVersion`（若可读）。

### TF-75-02（low）`E_KOFFI_UNAVAILABLE` 的自动化用例覆盖的是 `writer.probeKoffi`，不是 `win32.init()`

- **file:line**：`native/test-native-writer.mjs:190-206`（`W.probeKoffi(...)`，`W = writer`）对照 `native/writer.js:131-152`（writer 自建 `require('koffi')` + 自建 `KOFFI_REQUIRED` 清单）
- **问题**：插件真正的入口是 `win32.init()`（`index.js:1953` 调它决定能不能加载原生内核）。测试打的是 writer 里**另一条**探测实现：它可以一直绿，而 `win32.init()` 的分支（含 TF-75-01 那条）无人看管。两条实现（`KOFFI_REQUIRED` 清单 vs win32 的 `missing` 列表）也确实不同，说明它们会各自漂移。
- **requiredFix**：用例改成直接对 `win32.init()` 断言（用 `os.tmpdir()` 隔离副本，像我本轮做的那样），或让 `probeKoffi` 委托 `win32` 的 loader，二者只留一份。

---

## 5. 未验证 / 边界

1. **EXE 运行期**：只验生成期（18432/2850 + `tfcfg == buildTfcfg`）。启动、读 `.tfcfg`、注入行为未实跑。
2. **`disarmAll` 的"两轮清理+残留复查"**（t73 顺带加固：`residual>0 → E_DEBUG_CLEANUP`、已退出线程计为已清）本轮只做了代码走查 + writer 114/0 的既有断言背书，**没有**构造"线程在清理期间退出"的活体重现。
3. **无句柄计数断言**（延续 t65 的观察）：仍未统计 `GetProcessHandleCount` 前后差。
4. **真机 Tutorial / 搬家复验**：与 t65 同，能力边界未变。
5. `writer.mjs` 的状态文件改名 run-unique 属测试卫生改动，我确认它不改变断言内容（测试通过且计数从 103→114 全部为新增项）。

---

## 6. 判定

**PASS**。

- 四条 finding 全部在当前字节上闭环，且**不是空口**：`exceptionAddress` 有单测解出 `0x1716151413121110`；`koffiResolvedFrom` 我实跑得到真实路径且文件存在；隔离目录缺件回包带三条候选；接缝在无 env 时被 `E_BAD_PARAM` 拒、开后 186 ms 报 `E_WRITE_DENIED` 且目标存活。
- DEP-1 的改写是"承认现实并把硬约束写清"的方案②：仍然禁止运行期联网/编译，并把诊断字段变成规格的一部分 —— 比强推物理 vendoring 更务实。
- EXE 条目已按 t72 证据更正，两处不准确（blocked 结论、blocked+reason 行为描述）都在文中留痕，没有抹掉原错误。
- writer 断言数 103 → 114，新增项正好覆盖本轮三个修复面；三套件与 `node --check` 全绿。

**建议顺手做**：TF-75-01（同码同诊断外壳）、TF-75-02（用例指向 `win32.init()` 或合并两份探测）。两条都不影响本判定。
