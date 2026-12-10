# NATIVE-VERIFY —— 原生内核第三轮验证（t71 / verification-round-3）

> 验证对象：`dsh-trainer-factory` 原生内核（koffi 直调 Win32）与 `index.js` 六动作接线。
> 全部数字为本轮**重新实跑**所得（2026-12-10，本机 Windows / Node v24.11.0 / ABI 137）。
> 本文档绑定下列字节；改动任一文件后必须重跑并更新 sha256。
>
> **修订：t72（2026-12-10）** —— 更正 §8.1：EXE 方案 A 实测**可用**（t71 那句“模板缺失/blocked”
> 是照抄早轮笔记、本轮未实测，属报告缺陷）。§8.2 保留如实记录并补 install 期 npm 拉包的事实。
> 修订后文档 sha256 = 见 §9 末尾（自指哈希不写入正文）。

---

## 1. 结论

| # | 验收项 | 结果 |
|---|--------|------|
| 1 | 六动作在 `child_process.spawn/exec/execFile/fork` 全抛环境实跑 | **PASS**（8 次调用全 `status=ok`，`spawnCalls=0`） |
| 2 | 与 python 引擎逐项对照 | **PASS**（链 A/B、writers anchor、struct-diff 判别字段、ct/lua sha256、pyFloatRepr 200/200 全一致） |
| 3 | 安全门复跑（native writer） | **PASS**（5 连抓 5/5 存活、超时干净、armed==0 107ms 即 `E_WRITE_DENIED`） |
| 4 | ABI 自检 + 预编译 `.node` 无需编译/联网 | **PASS**（176/16、1080、48、0x100013、CONTEXT 1232 全对；binding 为预编译 `koffi.node`） |
| 5 | NPY-1 精确静态守卫（剥注释）+ 每个 test 自带打桩证明 | **PASS**（13 个内核文件 0 命中；3 个 test 各自有打桩证明且通过） |
| 6 | 本文档 | 已产出，sha256 见 §9 |

**EXE 方案 A：当前可用**（t72 更正，见 §8.1）：模板 `native/assets/trainer-template.exe` 18432 B 在位，
`generate format=exe` 实测 `status=ok`，产出 `.tfcfg 2850 B + .exe 18432 B`，零子进程。

**未验证项与偏离**见 §8（不隐藏）。

---

## 2. 环境

```
Node      v24.11.0        ABI(modules) 137        arch x64
koffi     3.5.0           binding  @koromix/koffi-win32-x64/win32_x64/koffi.node（预编译）
target    trainer-factory/build/out/MockGame.exe（mock v2）
python    3.13.9（仅作对照基准；native 运行路径不使用）
```

---

## 3. 六动作在「child_process 全抛」下实跑

构造方式（与验收要求一致）：打桩前先启动 mock（测试壳自身行为），随后把 CJS 侧
`node:child_process` 的 `spawn/exec/execFile/fork` 换成抛错函数，再 `syncBuiltinESMExports()`
让 ESM 侧同源生效；断言打桩确实生效（`require('node:child_process').spawn === trap`）。

| 动作 | 实参 | status | engine.kind | spawnCount | 耗时 | 关键产物 |
|------|------|--------|-------------|-----------|------|----------|
| generate | `spec=mock-game.sample.json, format=ct` | ok | native | 0 | 42 ms | `ct:8335`（与 python 同字节，见 §4.4） |
| check | — | ok | native | 0 | 5 ms | spec-normalize + native ABI + writer selfCheck 三段 |
| template | `trainerName=T71, processName=MockGame.exe` | ok | native | 0 | 2 ms | skeleton 文件 |
| scan / exact | `value=1000, 4bytes, pid` | ok | native | 0 | 13 ms | — |
| scan / chains | `targetAddress=MockGame.exe+0x28020` | ok | native | 0 | 699 ms | `MockGame.exe+0x28070 [32] 0.95 usable` |
| scan / map | `pid` | ok | native | 0 | 161 ms | 指针图 |
| scan / writers | `targetAddress=MockGame.exe+0x28D70, timeoutMs=8000, maxHits=2` | ok | native | 0 | 356 ms | anchor `movss [rcx], xmm0` / fieldOffset 0 / baseRegister rcx / baseRegisterIsTarget true |
| struct-diff | `size=40, samples=3, 4 instances(own×2+enemy×2)` | ok | native | 0 | 264 ms | discriminator `offset 8 / int32 / 0.97 / recommended` |
| inject | `spec=mock-game.sample.json` | ok | native | 0 | 2 ms | `inject.ok=true` |

**打桩计数：`spawnCalls = 0`；`stubArmed = true`。** 即：默认（native）路径上没有任何子进程。

---

## 4. 与 python 引擎逐项对照

对照方法：同一 mock 实例、同一输入，python 侧调用 `trainer-factory/tools/*.py`，native 侧经
`native/*.js`；逐字段比较。

### 4.1 链 A / 链 B（`pointer_scan.py` vs `native/pointermap.js`）

| 链 | base | offsets | depth | confidence | usable | verify.ok | 一致 |
|----|------|---------|-------|-----------|--------|-----------|------|
| A | `MockGame.exe+0x28020`（rva 163872） | `[16,8,32]` | 3 | 0.80 | true | true | ✔ |
| B | `MockGame.exe+0x28028`（rva 163880） | `[0,24]` | 2 | 0.80 | true | true | ✔ |

python 与 native 的输出对象逐字段相等（`identical: true`）。

### 4.2 writers anchor（`find_writer.py` vs `native/writer.js`）

| 字段 | python | native |
|------|--------|--------|
| mnemonic | movss | movss |
| opStr | `[rcx], xmm0` | `[rcx], xmm0` |
| fieldOffset | 0 | 0 |
| baseRegister | rcx | rcx |
| baseRegisterIsTarget | true | true |
| instructionBytes | `F3 0F 11 41 00` | `F3 0F 11 41 00` |

`identical: true`（native 额外给 `moduleRva=163853`，属附加字段）。

### 4.3 struct-diff 判别字段（`struct_diff.py` vs `native/structdiff.js`）

| 字段 | python | native |
|------|--------|--------|
| offset / size / type | 8 / 4 / int32 | 8 / 4 / int32 |
| score | 0.97 | 0.97 |
| recommended | true | true |

`identical: true`。

### 4.4 产物字节（`generate.py` vs `native/generators/{ct,lua}.js`）

| 产物 | python 字节 | native 字节 | sha256 相同 |
|------|------------|------------|-------------|
| `mock-game.sample.ct` | 8335 | 8335 | ✔ |
| `mock-game.sample.lua` | 14122 | 14122 | ✔ |

> 口径说明（本轮复现到的坑）：`normalizeSpec(raw, sourceFile)` 的第二个参数决定头部回显。
> 传**绝对路径**会让产物多出 52 B（8387 vs 8335）；必须传 `basename` 才与 python 一致——
> 这也是插件 `generate` 路径实际使用的方式。

### 4.5 float repr 对拍（`radix.pyFloatRepr` vs python `repr`）

随机种子 71，200 例（float32 量级 / double 量级 / 小数 / 整数）：

```
cases = 200    mismatches = 0
```

---

## 5. 安全门复跑（native writer，来自 `native/test-native-writer.mjs`，103 项断言全过）

```
[3] 5 连抓写入指令（每次都要 anchor 一致 + 进程存活）
  [PASS] run 1: 目标 STILL_ACTIVE  — code=259
  [PASS] run 1: 已 detach
  [PASS] run 1: 无残留断点  — cleared=1/2
  ... run 2..5 同上（5/5 存活、5/5 已 detach、5/5 无残留断点）
[4] 超时路径（打一个不会被写的地址）
  [PASS] 超时返回 ok=false（E_WRITER_TIMEOUT，清 DR 后 detach）
[5] armed==0 路径
  [PASS] armed==0 → E_WRITE_DENIED（不是 TIMEOUT）  — E_WRITE_DENIED
  [PASS] armed==0 立即返回，不空等 timeout  — 107ms
  [PASS] debug.partialArm={armed,threads,failedTids[]}  — {"armed":1,"threads":2,"failedTids":[424]}
[5] 自检
  [PASS] ctxFlags==0x100013
  [PASS] decoderMode 打标  — minimal
  [PASS] writer.js 代码里不出现 0x100000 字面量（D-11）
```

**结论：** 目标进程 5/5 存活；清理路径（逐线程清 DR + 无条件 detach + STILL_ACTIVE 硬门）成立；
`armed==0` 走 `E_WRITE_DENIED` 立即失败而非空等。

---

## 6. ABI 自检输出（`win32.init().data.abi`）

```json
{"moduleEntry32WSize":1080,"processEntry32WSize":568,"threadEntry32Size":28,
 "moduleInfoSize":24,"memoryBasicInfoSize":48,"debugEventSize":176,
 "debugEventUnionOffset":16,"contextSizeX64":1232,"contextFlagsFieldOffset":48,
 "ripOffsetX64":248,"dr0OffsetX64":72,"dr7OffsetX64":112,"ctxFlags":1048595}
```

`0x100000|0x1|0x2|0x10 = 0x100013 = 1048595` ✔；`DEBUG_EVENT 176 / union@16` ✔；
`MODULEENTRY32W 1080` ✔；`MBI 48` ✔；`CONTEXT(x64) 1232` ✔。

### 预编译 `.node`（无需编译 / 无需联网）

```
package   koffi@3.5.0
binding   dsh-trainer-factory/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node
```

- `require('koffi')` → `index.cjs` → 直接 `dlopen` 上述预编译 `.node`；**没有任何** `node-gyp`/`cnoke`
  调用（`process.moduleLoadList` 中无构建产物，加载即用）。
- 本轮全部验证在**离线**状态下完成，未执行 `npm install`/`npm rebuild`。
- ⚠️ **偏离 DEP-1**：规格要求 vendored 到 `native/vendor/koffi/`；实际随包位置是
  `node_modules/koffi` + `node_modules/@koromix/koffi-win32-x64`。`win32.js` 的加载顺序已兼容
  vendored 路径（先找 `native/vendor/koffi`，再回落包名），但**物理 vendoring 尚未落地**（见 §8）。

---

## 7. NPY-1 静态守卫（精确口径）

口径：`native/` 下内核模块（`win32|scanner|pointermap|writer|structdiff|inject` + `generators/*.js`）
读取源码 → **剥除块注释与行注释** → 匹配 `\bchild_process\b|\bspawn\b|\bexecFile\b|\bexecSync\b|\bfork\b`。

```
文件数 = 13   命中 = 0
（win32.js, scanner.js, pointermap.js, writer.js, structdiff.js, inject.js,
  generators/{pyfmt,radix,spec-normalize,xml,ct,lua,exe}.js）
```

**test 文件允许 spawn（启动 mock 必需），但每个 test 必须自带「内核动作期间 spawn 计数=0」的证明：**

| test 文件 | 打桩方式 | 本轮结果 |
|-----------|----------|----------|
| `test-native-core.mjs` | CJS `child_process` 四个入口换抛错桩 + `syncBuiltinESMExports()`，断言「打桩已生效」且计数 0 | PASS — 37/0，`spawn=0` |
| `test-native-writer.mjs` | 打 `Module._load`：`require('child_process'|'node:child_process')` 直接抛；mock 用 koffi `WinExec` 启动（不经 child_process） | PASS — 103/0，零 child_process 断言在 [7] |
| `test-native-products.mjs` | `child_process` 的 spawn/exec/execFile/fork 换抛错桩 | PASS — 36/0，`Z 全程零 child_process … 0 次调用` |

---

## 8. 未验证项与偏离（必须看）

### 8.1 EXE 方案 A —— **当前可用**（t72 更正 t71 的错误观察）

> **t71 原文（错误）**：称 `native/assets/trainer-template.exe` 缺失、`format=exe` 返回 blocked。
> **t72 实测更正**：模板在位、`format=exe` 直接成功。

**双证（两方独立复跑，数字一致）：**

| 来源 | 命令/入口 | 结果 |
|------|-----------|------|
| captain 实测 | `generate format=exe` | `status ok`、`.tfcfg 2850 B + .exe 18432 B` |
| t72 本人复跑 | 见下方原命令（与 t71 同一 harness 形态、同一 cwd） | `status ok`、`exitCode 0`、`engine{native, spawnCount 0}`、`artifacts: tfcfg 2850 B + exe 18432 B` |

t72 复跑原命令与**原始回包**（未加工）：

```bash
cd C:/Users/congge/Documents/dsh
node --input-type=module -e "
import path from 'node:path'; import { pathToFileURL } from 'node:url';
const REPO='C:/Users/congge/Documents/dsh', PKG=path.join(REPO,'dsh-trainer-factory');
const { apply } = await import(pathToFileURL(path.join(PKG,'index.js')).href);
let def=null; apply({tools:{register:(d)=>{def=d;return()=>{}}},on:()=>()=>{}},
  {workspaceDir:REPO, engineDir:path.join(REPO,'trainer-factory')});
const r = await def.execute({action:'generate', spec:'mock-game.sample.json', format:'exe', out:'trainer-factory/build/t72-exe'});
console.log(JSON.stringify({status:r.status,exitCode:r.exitCode,engine:r.engine,artifacts:r.artifacts,notes:r.notes,errors:r.errors},null,1));"
```

```json
{
 "status": "ok",
 "exitCode": 0,
 "engine": { "kind": "native", "module": "generators", "spawnCount": 0 },
 "artifacts": [
  { "format": "tfcfg", "path": "trainer-factory/build/t72-exe/mock-game.sample.tfcfg", "bytes": 2850 },
  { "format": "exe",   "path": "trainer-factory/build/t72-exe/mock-game.sample.exe",   "bytes": 18432 }
 ]
}
```

**真因（不是内核 bug，是报告缺陷）：** t71 的六动作清单里 `generate` 只跑了 `format=ct`，
**`format=exe` 从未被执行过**；§8.1 那句“模板缺失”是从 t62/t63 早轮次的已知缺口笔记**照抄**过来的，
没有在本轮实测。时间线可佐证：

```
15:50:06  native/assets/ 目录建立
15:53:41  trainer-template.exe 写入（18432 B）        ← 模板已在此刻到位
16:51:59  t71 验证壳 t71-verify.mjs 生成
16:52:01  t71 六动作报告产出（只跑了 format=ct）
```

即：**t71 运行时模板早已存在**（比 t71 早约 58 分钟），blocked 从未在本轮发生。
该缺口在 t62 报告时确属事实（当时 `assets/` 尚未建立），t63 补齐后本应在后续轮次撤销——t71 没撤，属漏改。

**结论：** 无源码改动（`native/`、`index.js`、`exe.js` 一行未动）；EXE 方案 A 口径仍为
“与 python 版 `.exe` 不追求字节相同，等价口径 = `.tfcfg` 与 `normalizeSpec()` 输出逐字节相同 + 行为对齐”。
另注：`TEMPLATE_PATH` 由 `fileURLToPath(import.meta.url)` 派生（`__dirname/../assets/trainer-template.exe`），
**与 cwd 无关**，从任意工作目录调用都能命中模板。

### 8.2 koffi 物理 vendoring 位置（保留，裁决留 t65）

binding 实测位于 `node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node`，**不在**
规格要求的 `native/vendor/koffi/`。功能等价性已证（t71 ④）：运行期直接 `dlopen` 预编译 `.node`，
**无 node-gyp / cnoke 调用、无联网**；差别只在**打包/安装形态**——该 binding 由 install 期的 npm
依赖拉取（`koffi` 的 `optionalDependencies` 平台包），而非仓库内 vendored 目录。是否接受该形态，
由 t65 评审裁决，本轮只如实记录。

### 8.3 其它未验证项

1. **真机 Tutorial 未验证**：本轮全部在 mock 上完成。链有效性的最终判据
   （搬家后链解出的值 == 界面显示值）属 captain 的真机验收项，不在本轮自动门禁内。
2. **`scan/writers` 在 mock 上 `usable=false`**：mock 的 `gPlayers` 在模块 `RWX` 页，K-4 判据
   （根非可执行）会把链降级；这是既有口径，不是回归。
3. **`check` 动作的原生版本范围较窄**：只做 spec-normalize + native ABI + writer selfCheck，
   不覆盖 python `check.py` 的 30 组产物/方言断言；回包里有 `warning` 注明。
4. **`decoderMode = minimal`**：本机未装 `capstone-wasm`，走内置最小 store 解码器（规格允许，
   且 `selfCheck` 已打标）。

---

## 9. 命令与字节绑定

### 复跑命令

```bash
node --check dsh-trainer-factory/index.js
node -e "JSON.parse(require('fs').readFileSync('dsh-trainer-factory/package.json','utf8'));console.log('pkg ok')"
node dsh-trainer-factory/native/test-native-core.mjs      # 37 passed / 0 failed
node dsh-trainer-factory/native/test-native-writer.mjs    # 103 项断言全部通过
node dsh-trainer-factory/native/test-native-products.mjs  # 36 passed / 0 failed
```

### sha256（本轮验证的字节）

```
16740b0832bb2260c5ea71f9d3de57975a3d481f92006edafee6dab99fb021c2  index.js  (111726B)
2f9de262bd0ad97f1de22c15ed36927dc413d5ba61f12b4b35cd05ec60e8afc0  package.json  (815B)
57760d41e601b9412b1f1d1286db826e9741b0c02b013de8fcf7d8ff89e491a4  docs/NATIVE-SPEC.md  (55852B)
6c733eb860643a7378ea1b363bda747d30f471963b37541c0fdd67a275669c41  docs/DETAIL.md  (32904B)
05ba13b7f65439a1a9767fb5387c4c1db6c0b85152e33a5c855dfbf9ac77b2f4  native/win32.js  (23857B)
81a353e4fda49aa56b59b7acc821392f604fc48a5129548eb1cc5523ab6bda48  native/scanner.js  (12178B)
33ebcb39fd502b9da0d2c7031307a44a70f65aeb922c365c7273f06df2971ee0  native/pointermap.js  (30297B)
71cad14fabc706edeff395e8f4f014c01a04953733454633aea4efc4d32e2fe9  native/writer.js  (55949B)
8d595b5f8dcebb188deaeabffe652e0d70e758f7ef5902f050934e19ed7d8010  native/structdiff.js  (17597B)
3bfda36028ecc18e489e805189d20c1a828772e0703e0fff8f09cd3f92218a9f  native/inject.js  (20822B)
68b809b0c05cd4603c65ce6cadd16bd2460090ebfa4131adad027edc3bb2b271  native/test-native-core.mjs  (14274B)
9099bd72c7d0fa8ec9d27b49cd03e7b7c3a97faa7179b10c4a3eed377717239d  native/test-native-writer.mjs  (17038B)
8752e92e7a8d4066358d7a7426c75cc176dfac5de262d721f232e85b841a07c4  native/test-native-products.mjs  (17781B)
20dbfe11be76c423490524068f307b479266e5801c1f846b77a17d6480551abe  native/assets/trainer-template.exe  (18432B)   ← t72 新增：EXE 方案 A 模板实测在位
```

> 自指说明：本文件自身的 sha256 不写入正文（写入即变）。**权威值以 t72 交付回包为准**，
> 或运行 `sha256sum dsh-trainer-factory/docs/NATIVE-VERIFY.md` 复算；正文任何改动都会改变它。

验证壳（一次性，不入库）：`%TEMP%/t71-verify.mjs`（六动作 + ABI + NPY-1 + sha256）、
`%TEMP%/t71-parity.py`（python 对照）。两者均可按上文命令复现。
