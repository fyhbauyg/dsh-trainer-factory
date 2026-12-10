# `dsh-trainer-factory` 安装与端到端验证报告（t23）

> **验证对象**：`dsh-trainer-factory/`（bundle `@local/dsh-trainer-factory` 1.0.0，Host-only，单工具 `trainer_factory`）
> **验证依据**：`dsh-trainer-factory/docs/SPEC.md` §6 S1–S5 与 §7 显示清单；`dsh-refs/plugin-development.md:3-5,20`；`dsh-refs/host-plugin.md:29-56,71-75`
> **验证角色**：verifier-2（独立验证，本报告是本次验证的**唯一**改动文件；bundle 源码未改）
> **时间**：2026-12-09 18:48–18:52（Asia/Shanghai）
> **环境**：workspace `C:\Users\congge\Documents\dsh`；DSH profile `desktop`（`DSH_PROFILE_DIR=C:\Users\congge\.dsh\profiles\desktop`）；DSH Web GUI `http://127.0.0.1:16519`；Windows / pnpm 11.28.5

**结论**：安装 `applied`、工具在**本会话内即时生效**（无需重启）、三动作冒烟全通过、产物路径真实非空且输出有界；显示元数据**资源级全部核验通过**，**渲染级未验证**（浏览器车道被策略拒绝访问 DSH host）。发现 2 个非阻断性缺陷，交 t24 前置修复流程处理（见 §7）。

---

## 1. 安装（SPEC §6 S1/S2）

**调用**（`plugin_manager`）：

```json
{ "action": "install_bundle", "target": "C:\\Users\\congge\\Documents\\dsh\\dsh-trainer-factory" }
```

**返回**（节选，原样）：

```json
{
  "stage": "enable",
  "target": "@local/dsh-trainer-factory",
  "enabled": true,
  "changed": true,
  "application": "applied",
  "registries": [null],
  "packageResult": {
    "exitCode": 0,
    "output": "✓ Lockfile passes supply-chain policies (verified 1h ago)\n...\ndependencies:\n+ @local/dsh-trainer-factory 1.0.0 <- ..\\..\\..\\Documents\\dsh\\dsh-trainer-factory\n\nDone in 959ms using pnpm v11.28.5\n",
    "truncated": false,
    "logPath": "C:\\Users\\congge\\.dsh\\profiles\\desktop\\.plugin-manager\\logs\\operation-ybKVZx\\pnpm.log"
  },
  "bundle": "@local/dsh-trainer-factory",
  "version": "1.0.0",
  "warnings": []
}
```

| 判读项 | 结果 |
|---|---|
| `application` | **`applied`**（非 `restart-required` / `failed` / `overridden`） |
| `warnings` | `[]`（空，无待确认构建脚本；未传 `approvedBuilds`，本包无 install script） |
| `packageResult.exitCode` | `0`；pnpm 成功把本目录 `link:` 进 profile |
| 是否需重启 | **不需要**。`plugin-development.md:20`「Installing a new bundle can activate through HMR」；实测见 §2.2 的「本会话内即时可见」证据 |
| 安装形态 | 目录安装 = **symlink 到 workspace 检出**（非拷贝）。`C:\Users\congge\.dsh\profiles\desktop\node_modules\@local\dsh-trainer-factory` → `..\..\..\..\..\Documents\dsh\dsh-trainer-factory`（`os.path.islink=True`，`realpath=C:\Users\congge\Documents\dsh\dsh-trainer-factory`） |

**profile 落地证据**（`~/.dsh/profiles/desktop/package.json`）：`dependencies` 增加 `"@local/dsh-trainer-factory": "link:C:/Users/congge/Documents/dsh/dsh-trainer-factory"`，`dsh.profile.bundles` 末尾含 `"@local/dsh-trainer-factory"`。

---

## 2. 插件行确认（SPEC §6 S3，免审批 `cordis_inspect_query`）

### 2.1 Loader 行标识 —— `Config.listConfigs`

```json
{ "platform": "host", "provider": "Config", "method": "listConfigs",
  "input": { "name": "@local/dsh-trainer-factory" } }
```

```json
{ "entries": [ { "id": "include:trainer-factory", "patchId": "trainer-factory",
                 "name": "@local/dsh-trainer-factory", "status": "absent" } ],
  "total": 1, "nextOffset": null }
```

**确切标识**：Loader entry id **`include:trainer-factory`**，patch id **`trainer-factory`**，包名 **`@local/dsh-trainer-factory`**（与 `cordis.patch.yml` 的 `- insert: id: trainer-factory` 一致）。
`status: "absent"` 表示**该行未导出 `Config` schema**（v1 按 SPEC §5.3 不导出 `Config`，配置走 patch 明文 `config`），不是「行不存在」——行本身已被 Loader 收录。

### 2.2 工具注册 —— `Tool.listTools`

```json
{ "platform": "host", "provider": "Tool", "method": "listTools", "input": {} }
```

返回体 515 665 字节（超出单次显示上限，落盘到 `R:\Temp\dsh-spill-H7mqpE\session-98031ca9c631\80b0118e78fa-cordis_inspect_query.txt`）；在其中定位到：

- 文件第 **7019** 行：`"name": "trainer_factory"`（全库唯一命中，`ops_grep` 结果 `matchedTotal=1`）。
- 紧随其后的 schema 与 SPEC §3.2 逐项对齐：`required: ["action"]`；`action.enum = ["generate","check","template"]`；`format.enum = ["ct","lua","exe","all"]`、`default:"all"`；`out.default:"trainer-factory/build"`；`spec`/`path`/`trainerName`/`processName`/`celuaPath` 均在列；`additionalProperties:false`。

**本会话内即时可见（HMR 生效证据）**：同一轮 install 的下一步，宿主把 `trainer_factory` 注入到本 Agent 的工具集（宿主推送的 tool schema 与上述 8 参数、`required:["action"]` 完全一致），随后本报告 §3 的全部调用均由该注册工具真实执行——即「注册 → 可调用」在同一会话完成，无重启。

---

## 3. 工具冒烟（SPEC §6 S4a–S4d）

所有调用均为**已安装插件注册的工具** `trainer_factory`（非直连 index.js）。

### 3.1 `action=template`（内联，S4c 前半）

调用：`{ "action": "template", "trainerName": "Verify Trainer", "processName": "MockGame.exe" }`

返回要点：

```json
{ "status":"ok", "action":"template", "exitCode":0,
  "spec": { "trainerName":"Verify Trainer", "processName":"MockGame.exe", "groups":1, "features":3 },
  "template":"{ …strict JSON… }", "truncated":false,
  "notes":["Placeholder AOB pattern, module offsets and values: calibrate …","Values must stay inside their valueType range …"],
  "next":"Fill the skeleton, then call action=generate." }
```

- 骨架含 1 组 + 3 功能，三种 `source.type` 齐全：`aob`（`48 8B 05 ?? ?? ?? ?? 48 85 C0`，`aobResult: rip-relative`）、`pointer`（`Game.exe+0x1000`，`[0,16]`）、`absolute`（`Game.exe+0x1010`）。
- 内联长度 ≈2.1 KB，**< 4096 上限**，`truncated:false`。

写入路径版本（同一 action，用于 S4c 后半）：`{ "action":"template", "path":"trainer-factory/build/t23-skeleton.json", … }`

```json
{ "status":"ok", "action":"template", "exitCode":0,
  "spec": { "path":"trainer-factory/build/t23-skeleton.json", … },
  "artifacts":[ { "format":"spec", "path":"trainer-factory/build/t23-skeleton.json", "bytes":1513 } ],
  "notes":[…], "next":"Fill the written spec, then call action=generate." }
```

落盘校验：文件真实存在、1513 字节；**严格 JSON** 解析通过（`object_pairs_hook` 拒重复键、`parse_constant` 拒 `NaN/Infinity`）——`keys=['specVersion','trainerName','processName','description','settings','groups','features']`，`features=3 groups=1`。无 `0x` 字面量、无注释。

### 3.2 `action=check`（S4b）

调用：`{ "action": "check" }`

```json
{ "status":"ok", "action":"check", "exitCode":0,
  "spec": { "path":"trainer-factory/specs" },
  "check": {
    "sections": [
      { "name":"0 Spec 校验与生成",              "passed":2, "failed":0, "skipped":0 },
      { "name":"1 Lua 语法 (luaparser)",          "passed":5, "failed":0, "skipped":0 },
      { "name":"2 ct XML 结构 (tech-notes §2)",   "passed":2, "failed":0, "skipped":0 },
      { "name":"3 CE API 交叉核对 (celua.txt)",   "passed":6, "failed":0, "skipped":0 },
      { "name":"4 进制归一化 (t19 方案 A / X-1-1)","passed":4, "failed":0, "skipped":0 } ],
    "failures": [], "failuresOmitted": 0,
    "reportPath":"trainer-factory/build/check-report.txt" },
  "engine": {
    "command":"python C:\\Users\\congge\\Documents\\dsh\\trainer-factory\\tools\\check.py", … },
  "warning":"check deletes every *.ct and *.lua under trainer-factory/build before regenerating" }
```

- **5 节全部 `failed:0`**，`exitCode:0`；§3 实际加载了本机 `C:/Program Files/Cheat Engine/celua.txt`（4444 行），非跳过。
- **破坏性警告已出现在返回值里**（SPEC §3.4 要求）。
- `reportPath` 真实存在：`trainer-factory/build/check-report.txt`，2273 字节，末行 `结果: PASS — 19 项通过 / 0 项失败 / 0 项跳过`。
- 副作用（如实记录）：该次 check 按引擎设计清空了 `trainer-factory/build/*.ct|*.lua` 并重新生成；清空前后 `mock-game.sample.ct/.lua` 仍为 7901/11879 字节（重新生成结果一致），**未丢失非 ct/lua 文件**（`build.ps1`/`e2e.ps1`/`test-crossgen.ps1`/`E2eWin32.cs` 仍在）。

### 3.3 `action=generate`（S4c 后半 + S4a）

**(a) 用骨架 spec 生成（证明骨架可通过引擎校验）**

调用：`{ "action":"generate", "format":"all", "spec":"trainer-factory/build/t23-skeleton.json", "out":"trainer-factory/build/t23-out" }`

```json
{ "status":"ok", "action":"generate", "exitCode":0,
  "spec": { "path":"trainer-factory/build/t23-skeleton.json", "trainerName":"Verify Trainer",
            "processName":"MockGame.exe", "groups":1, "features":3 },
  "artifacts": [
    { "format":"ct",  "path":"trainer-factory/build/t23-out/t23-skeleton.ct",  "bytes":6250 },
    { "format":"lua", "path":"trainer-factory/build/t23-out/t23-skeleton.lua", "bytes":11069 },
    { "format":"src", "path":"trainer-factory/build/t23-out/t23-skeleton.cs",  "bytes":61221 },
    { "format":"exe", "path":"trainer-factory/build/t23-out/t23-skeleton.exe", "bytes":34304 } ],
  "engine": { "command":"python … generate.py --spec … --format all --out … ; powershell … generate.ps1 … ; csc.exe …", "stdoutTail":"…" },
  "next":"Deliver artifacts[].path to the user." }
```

**(b) 用仓库 sample spec 生成（S4a 指定用例）**

调用：`{ "action":"generate", "format":"all", "spec":"trainer-factory/specs/mock-game.sample.json" }`（`out` 取默认 `trainer-factory/build`）

```json
{ "status":"ok", "action":"generate", "exitCode":0,
  "spec": { "path":"trainer-factory/specs/mock-game.sample.json", "trainerName":"MockGame Trainer",
            "processName":"MockGame.exe", "groups":2, "features":5 },
  "artifacts": [
    { "format":"ct",  "path":"trainer-factory/build/mock-game.sample.ct",  "bytes":7901 },
    { "format":"lua", "path":"trainer-factory/build/mock-game.sample.lua", "bytes":11879 },
    { "format":"src", "path":"trainer-factory/build/mock-game.sample.cs",  "bytes":62923 },
    { "format":"exe", "path":"trainer-factory/build/mock-game.sample.exe", "bytes":34816 } ],
  "engine": { "command":"… --format all --out … ; powershell … ; csc.exe …" } }
```

**产物路径实测存在且非空**（`ls -la` + `stat -c %s`，见下表；全部 >0 字节，`artifacts` 4 条 ≤ 6 上限）：

| format | 路径 | 字节 | 容器实测 |
|---|---|---|---|
| ct | `trainer-factory/build/mock-game.sample.ct` | 7901 | 存在 |
| lua | `trainer-factory/build/mock-game.sample.lua` | 11879 | 存在 |
| src | `trainer-factory/build/mock-game.sample.cs` | 62923 | 存在 |
| exe | `trainer-factory/build/mock-game.sample.exe` | 34816 | 存在 |
| ct | `trainer-factory/build/t23-out/t23-skeleton.ct` | 6250 | 存在 |
| lua | `trainer-factory/build/t23-out/t23-skeleton.lua` | 11069 | 存在 |
| exe | `trainer-factory/build/t23-out/t23-skeleton.exe` | 34304 | 存在 |

EXE 真编译（`csc` → 34 KB `/target:winexe` 产物）在本机 Windows 上**通过**，SPEC §3.3 的 exe 流水线映射与实测命令行逐字一致（`generate.py --format all` → `generate.ps1 -Spec -Out` → `csc /target:winexe /platform:x64`）。

### 3.4 负例（S4d）

| 调用 | 返回 | 写盘 |
|---|---|---|
| `generate` `spec:"trainer-factory/specs/does-not-exist.json"` `format:"ct"` | `{"status":"error","action":"generate","exitCode":-1,"errors":[{"path":"spec","message":"spec_not_found"}]}` | 无 |
| `generate` `out:"../escape-t23"`（spec 合法） | `{"status":"error","action":"generate","exitCode":-1,"errors":[{"path":"out","message":"outside_workspace"}]}` | 无 |
| `template` `path` 指向已存在文件 | `{"status":"error","action":"template","exitCode":-1,"errors":[{"path":"path","message":"path_exists"}]}` | 无（未覆盖；原文件 1513 字节不变） |

越界目录校验：`../escape-t23` 与 `C:/Users/congge/Documents/escape-t23` **均不存在**；负例执行后 `trainer-factory/build/*.ct|*.lua` 大小/时间戳未变（无被清空、无新增写出）。

### 3.5 有界输出度量

| 界 | 规格 | 实测 |
|---|---|---|
| `engine.stdoutTail` / `stderrHead` | ≤2000 字符 | check 的 tail 为报告尾段（≈1.4 KB，止于 `结果: PASS`）；generate 的 tail ≈0.3 KB（引擎两行） |
| `artifacts` | ≤6 | 4（ct/lua/src/exe）；`artifactsOmitted` 字段缺省即 0 |
| `errors` | ≤20 | 1～2；`errorsOmitted` 缺省 |
| `check.failures` | ≤10 | 0（`failures:[]`, `failuresOmitted:0`） |
| `template` | ≤4096 字符 + `truncated` | 内联 ≈2.1 KB，`truncated:false` |
| 日志倾倒 | 不应把整份引擎输出塞进返回体 | 全量报告落 `reportPath`，返回体只给分节计数——符合 SPEC §3.6「显式发现」 |

---

## 4. 显示元数据核验（SPEC §6 S5 / §7）

安装形态是 symlink，因此「已安装资源」与 workspace 检出**逐字节相同**（已对所有相关文件做 `same_bytes` 比对）：

| 资源 | 大小 | sha256(前16) | 已安装 = 检出 | 核验结论 |
|---|---|---|---|---|
| `locale/en.json` | 290 | `aad5e1b339028800` | 是 | `meta.title="Trainer factory"`（sentence case ✔，无多余大写） |
| `locale/zh.json` | 250 | `67eacdf15bfdcedf` | 是 | `meta.title="训练器工厂"`（U+8BAD U+7EC3 U+5668 U+5DE5 U+5382，UTF-8 正确，非模板文案） |
| `docs/DETAIL.md` | 8569 | `669e78e57852e0d4` | 是 | 存在；8569 B ≪ `detailMaxBytes` 1 MiB；`meta.detail` 相对路径解析成功 |
| `icon.svg` | 616 | `b4ee3b8184be3882` | 是 | 0.6 KB ≤ 256 KiB；XML 合法（根 `{http://www.w3.org/2000/svg}svg`，`viewBox="0 0 64 64"`，`width/height=64`，6 个子节点） |
| `index.js` | 30912 | `580686d3ad78579d` | 是 | 运行时入口一致 |
| `cordis.patch.yml` | 306 | `7b42a3702c33af7c` | 是 | Loader 行一致 |
| `package.json` | 499 | `083cb02515dca725` | 是 | `dsh.bundle.patch` / `exports` `./locale/*.json`+`./icon` / `files` 列全 |

- **localized 一致性**：en/zh 两份都提供 `meta.title`/`meta.description`/`meta.detail`，`meta.detail` 同为 `docs/DETAIL.md`；描述分别 184 / 84 字符，均描述真实能力（生成 .ct/.lua/EXE + 自检 + 骨架），无模板残留文案。
- **`exports`/`files` 与 host-plugin.md:36,47-48 要求一致**：`exports` 含 `"."`、`"./locale/*.json"`、`"./icon"`；`files` 含 `index.js`、`cordis.patch.yml`、`locale/*.json`、`docs`、`icon.svg`——无遗漏（目录安装不受 `files` 过滤，已直接核对检出的实际文件）。
- **DETAIL.md 内容**（152 行）：`# Trainer factory` / Actions / Parameters / Result shape / Configuration / Registration / Verification status；行文只陈述已实现行为，且**主动声明**「Not verified here: installation through `plugin_manager`, the tool appearing in the live tool list, and the rendered Plugin Manager row…」——诚实，见 §7 的过期项。
- **渲染级未验证**：本会话尝试用 Windows 浏览器车道打开 `http://127.0.0.1:16519` 核验 Plugin Manager 页的标题/描述/详情/图标与中英切换，被策略直接拒绝：
  `WCU_POLICY_DENIED: this address belongs to the DSH host`。
  因此**「Plugin Manager 插件行实际渲染效果」未验证**，本报告不宣称视觉成功；已核验的只是「安装后的资源文件与其一致性」。此项需人工在 **Plugins** 页面确认（host-plugin.md:54 要求的步骤）。

---

## 5. 未验证项清单

| # | 项 | 原因 / 影响 |
|---|---|---|
| U-A | Plugin Manager 页面**渲染后**的标题、描述、详情页、图标（en + zh 各一份） | 浏览器车道拒绝访问 DSH host（`WCU_POLICY_DENIED`）。资源级已核验，渲染需人工确认 |
| U-B | 卸载/停用时的工具注销（`ctx.effect` 清理是否随 bundle 卸载执行） | 本次未卸载插件（会移除用户刚要求的插件）；SPEC §8 U2 的清理项仍属未测 |
| U-C | 重启 DSH 后是否仍为同一状态 | 本次无需重启即生效，未做重启回归 |
| U-D | `Config` 投影 | 行 `status:"absent"`（v1 无 `Config` 导出）；配置值只在 patch 明文，无法从 `Config.listConfigs` 反查，故未核验运行时设置的实际取值 |
| U-E | 非法 `action` 的 `invalid_action` 分支 | `parameters.properties.action.enum` 在宿主侧先行拦截，工具调用层无法投递非法枚举值（`execute` 内该分支不可达，仅直连 apply 可测） |

---

## 6. 副作用与可复现步骤

**本次验证产生的文件**（均在 `trainer-factory/build/`，属引擎构建产物，非 bundle 源码）：

```
trainer-factory/build/t23-skeleton.json        1513 B   （template 落盘）
trainer-factory/build/t23-out/                          （generate 输出目录：ct/lua/cs/exe）
trainer-factory/build/mock-game.sample.{ct,lua,cs,exe}  （generate 覆盖，7901/11879/62923/34816 B）
trainer-factory/build/mock-game.advanced.{ct,lua}       （check 重新生成，8703/12436 B）
trainer-factory/build/check-report.txt         2273 B   （check 保存的全量报告）
```

如需清理：删除 `trainer-factory/build/t23-out/`、`t23-skeleton.json` 即可；其余为引擎正常产物。

**最小复现（全部免审批）**：

1. `plugin_manager { "action":"install_bundle", "target":"C:\\Users\\congge\\Documents\\dsh\\dsh-trainer-factory" }` → 期待 `application:"applied"`、`warnings:[]`。
2. `cordis_inspect_query { platform:"host", provider:"Config", method:"listConfigs", input:{"name":"@local/dsh-trainer-factory"} }` → 期待 `id:"include:trainer-factory"`、`patchId:"trainer-factory"`。
3. `cordis_inspect_query { platform:"host", provider:"Tool", method:"listTools", input:{} }` → 期待命中 `trainer_factory`（8 参数、`required:["action"]`）。
4. `trainer_factory { "action":"template" }` → `status:"ok"`、`groups:1`、`features:3`、`truncated:false`。
5. `trainer_factory { "action":"check" }` → `exitCode:0`、5 节 `failed:0`、带清空 `build` 的 `warning`。
6. `trainer_factory { "action":"generate", "spec":"trainer-factory/specs/mock-game.sample.json", "format":"all" }` → `exitCode:0`、`artifacts` 4 条且路径存在。

---

## 7. 发现（交 t24 前置修复流程；本报告只记录，未改源码）

| ID | 严重度 | 问题 | 证据 | 建议修复 |
|---|---|---|---|---|
| F-1 | low | **PowerShell 子进程 stdout 解码不一致**：`stdoutTail` 中 PowerShell 输出的非 ASCII 字符被替换成 U+FFFD。`generate.ps1:650` 输出 `generate.ps1: OK — {0} groups…`（em dash `U+2014`），返回体实测为 `generate.ps1: OK �� 2 groups, 5 features -> …`。Python 侧正常（check 的 `stdoutTail` 中文完整），说明只有 `powershell` 路的编码/解码不匹配（控制台码页 936 输出被按 UTF-8 解码）。 | §3.3 两次 `generate` 的 `engine.stdoutTail` | 对 powershell 步骤改用 `-OutputFormat Text` + 显式 `chcp 65001` / `[Console]::OutputEncoding=UTF8`，或按系统码页解码该步 stdout（fallback：非 UTF-8 时用 `cp936`/`mbcs`）；仅影响 `stdoutTail` 可读性，不影响产物 |
| F-2 | low | **`docs/DETAIL.md` §Verification status 已过期**：仍写「Not verified here: installation through `plugin_manager`, the tool appearing in the live tool list, and the rendered Plugin Manager row…」，而前两项已由本报告 §1/§2 验证；详情页会向用户显示过期状态。 | `docs/DETAIL.md:150-152` vs 本报告 §1/§2 | 更新该节：安装 `applied`、`trainer_factory` 已在 live tool list；仅保留「渲染级未验证」并指向本 VERIFY.md |
| F-3 | info | 渲染级显示未验证（策略限制），非实现缺陷 | §4 的 `WCU_POLICY_DENIED` | 由人工在 Plugins 页面确认；或后续在允许访问 DSH host 的车道复验 |

除上述三项外，本次未发现阻断性缺陷：安装状态、插件行、三动作行为、有界输出、错误模型、显示资源均与 `docs/SPEC.md` 一致。
