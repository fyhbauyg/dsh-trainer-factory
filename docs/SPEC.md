# DSH 插件 `trainer_factory` — 接口与实施规格（v1）

> **文档定位**：本文是「把 Trainer Factory 引擎封装成 DSH agent 工具」的唯一设计依据，供实现（t22/t23）与验证任务逐条对照执行。
> **交付根目录**：workspace 下 `dsh-trainer-factory/`；引擎位于 workspace 下 `trainer-factory/`（本文引用其现有 CLI，不修改它）。
> **v1 原则**：小而全 —— 一个工具、三个 action、无 UI 装饰面（无 Client 插件、无 Slot、无 preview 图）。

---

## 0. 事实来源与置信度

本节每条事实给出来源；**未在本会话实测的项一律标注「未验证」**，由 t22 实测确认后回写本表。

| # | 事实 | 来源 | 状态 |
|---|------|------|------|
| F1 | Bundle = `package.json` 声明 `dsh.bundle.patch`；Host-only bundle 无需依赖/安装脚本/构建工具 | `dsh-refs/host-plugin.md:3,5-27` | 已引用 |
| F2 | `index.js` 导出形态：`export function apply(ctx, config)` + 可选 `export const inject = ['tools']` + 可选 `export const Config`；资源须在 `apply` 内用 `ctx.effect`/`ctx.on` 注册并返回清理 | `dsh-refs/host-plugin.md:60-65` | 已引用 |
| F3 | 显示清单：`meta.title/description/detail` 读自导出的 locale JSON；英文标题 sentence case；图标原创或可再分发且 ≤256 KiB、包内路径；`files` 必须列全 | `dsh-refs/host-plugin.md:31-52` | 已引用 |
| F4 | 安装：`plugin_manager install_bundle` + **绝对包目录** target；`application`/`warnings` 决定是否生效（`applied`/`restart-required`/`failed`/`overridden`）；新行确认用免审批 `cordis_inspect_query`，不用 `list_plugins` | `dsh-refs/plugin-development.md:3-5,20`；`dsh-refs/host-plugin.md:73-75` | 已引用 |
| F5 | 工具设计六条：最小上下文、显式发现、约束前置、有界输出、局部性、总量评估；工具定义五条：删明显约束、描述行为不描述实现、参数规则放参数上、事实只说一次、度量变更 | `dsh-refs/tool-design.md:1-6,10-14` | 已引用 |
| F6 | 文档定位方法（安装版本验证、ASAR 读法） | `dsh-refs/locate-docs.md` | 已引用 |
| F7 | 引擎 CLI：`generate.py --spec（必填）--format {ct,lua,all}（必填）--out（默认 trainer-factory/build）`；退出码 0=成功、2=spec 缺失/校验失败（stderr 按字段路径逐条打印）、1=其它异常；产物 `<stem>.ct`/`<stem>.lua` 原子落盘 | `trainer-factory/tools/generate.py:11,69-73,76-110` | 已验证（t1/t10 线） |
| F8 | `check.py` **无参数**：扫描 `specs/*.json` → 先**清空 `build/` 下 `*.ct`/`*.lua`** → 重新生成 → 跑 Lua 语法/ct 结构/CE API 交叉核对（`TF_CELUA` 可指 celua.txt）→ 打印报告；退出 0=全过、1=有失败 | `trainer-factory/tools/check.py:537-556,588-656` | 已验证（引擎线） |
| F9 | EXE 路线：`generate.ps1 -Spec <s> -Out <cs>`（必填两参）生成 C# 源码，`csc /target:winexe /platform:x64` 编译；本机 `Framework64\v4.0.30319\csc.exe` 可用（t7 构建成功） | `trainer-factory/generators/exe/generate.ps1:24-27`；`generators/exe/README.md:37-44` | 已验证（t7 线） |
| F10 | Host `tools` Service 存在，签名 `register(definition: ToolDefinition, options: ToolRegistrationOptions = {}): () => void`（另有 `restrict/get/definitions/schemas/...`） | 本会话 `cordis_inspect_query`（host/Service/listService 目录） | **已实测（目录级）** |
| F11 | 免审批确认通道：inspect provider `Tool.listTools`（host）返回「当前 Agent 可调用的全部 Tool schema」 | 本会话 `cordis_inspect_list` | **已实测** |
| U1 | **`ToolDefinition` / `ToolRegistrationOptions` 的精确字段契约**（name/description/inputSchema/execute 的确切形态） | 待查：`cordis_inspect_query` Service `service:"tools"` 精确契约（本会话该查询被参数序列化拒绝，未取到）或包源码 | **未验证 → t22 实测确认** |
| U2 | **bundle 内 `inject=['tools']` + `ctx.tools.register(...)` 的实际注册行为**（注册是否需要 Agent scope、生命周期清理是否随 bundle 卸载） | 待安装后实测 | **未验证 → t22 实测确认** |
| U3 | 插件进程内**调用 python/powershell 子进程**的具体 API 与工作目录（`node:child_process`、cwd 解析、超时控制） | 无现成参考，实现自定 | **未验证 → t22/t23 实测** |
| U4 | Plugin Manager 页面**渲染后的**标题/描述/详情/图标显示 | 需浏览器核验；无浏览器控制时只能检查已安装资源并声明渲染未验证 | **未验证（渲染级）** |

---

## 1. 使用场景（面向 agent 的工作流）

用户给出游戏目标（如「给 XX 游戏做个无限金币」）后：

```
1. agent 调 action=template        → 拿到合法 Trainer Spec 骨架（或写入指定 path）
2. agent 按需求与逆向结果填 spec   → 目标进程名、功能条目（AOB/指针链/绝对地址）、
                                      数值类型、读写值、热键、锁定、分组
                                      （格式权威：trainer-factory/docs/requirements.md §3）
3. agent 调 action=generate        → 一次拿到 .ct / .lua / .exe 三产物路径
4. agent 把产物路径交付给用户       → 用户在 Cheat Engine 打开 .ct / 运行 .lua，
                                      或直接双击 .exe 训练器
（可选）agent 调 action=check      → 引擎自检全过（退出 0）后再交付
```

工具的职责边界：**spec 的内容由 agent 负责，工具只负责校验、生成、自检与骨架**。工具不读游戏内存、不附加进程、不写 Cheat Engine 安装目录。

---

## 2. v1 范围

**做**：单工具 `trainer_factory`，三个 action（`generate`/`check`/`template`）；Host-only bundle（`index.js` 注入工具 + locale 显示元数据 + icon + DETAIL）；生成产物全部落在 workspace 内。

**不做（Out of scope）**：Client/UI 插件面（无 Slot、无 preview、无设置页）；spec 可视化编辑器；修改 `trainer-factory/` 引擎；写 Cheat Engine 安装目录；DSH skill 注册；多工具拆分；配置持久化（`Config` 导出，v1 不需要）。

---

## 3. 工具接口

### 3.1 工具名与形态

- **工具名**：`trainer_factory`（snake_case，与 DSH 现有工具命名一致）。
- **形态**：单工具 + `action` 枚举分发（不拆多工具，避免描述重复，符合 tool-design「事实只说一次」）。
- **工具描述（草案，约束前置）**：

> Generate Cheat Engine trainer artifacts from a Trainer Spec JSON, run the engine self-check, or emit a starter spec skeleton. Constraints first: specs must be strict JSON (no 0x numeric literals, no comments); all writes stay inside the workspace output directory; `check` clears `trainer-factory/build/*.ct|*.lua` before running; `format:exe` requires Windows with .NET Framework csc. Returns bounded results with artifact paths.

### 3.2 参数总表

| 参数 | 类型 | 必填 | 默认 | 取值范围 / 规则 | 适用 action |
|------|------|------|------|----------------|-------------|
| `action` | string | 是 | — | 枚举 `generate` \| `check` \| `template` | 全部 |
| `spec` | string | generate 时必填 | — | Trainer Spec 路径：workspace 相对路径，或可解析的裸名（引擎依次尝试 原样 → `trainer-factory/specs/<名>` → `trainer-factory/<名>`，见 `generate.py:29-39`）；长度 ≤512；必须是严格 JSON（requirements §3.2 规则 5） | generate |
| `format` | string | 否 | `"all"` | 枚举 `ct` \| `lua` \| `exe` \| `all`；`all` = ct+lua+exe 三产物 | generate |
| `out` | string | 否 | `"trainer-factory/build"` | workspace 相对输出目录；**必须落在 workspace 内**（越界直接 error，不写盘）；不存在则创建；同名产物**覆盖** | generate |
| `path` | string | 否 | — | `template` 时的落盘路径（workspace 相对）；省略则骨架以文本内联返回；已存在文件需显式覆盖语义：存在即 error，不静默覆盖 | template |
| `trainerName` | string | 否 | `"My Trainer"` | ≤64 字符；写入骨架 `trainerName` | template |
| `processName` | string | 否 | `"Game.exe"` | ≤128 字符，须 `.exe` 结尾（引擎校验规则）；写入骨架 `processName` | template |
| `celuaPath` | string | 否 | — | 传给引擎 `TF_CELUA`（celua.txt 副本路径）；省略则用引擎默认查找 | check |

**参数规则归属**（tool-design「参数规则放参数上」）：各参数的默认值、枚举、越界行为只写在本表，工具 description 不复述。

### 3.3 `action=generate`

**语义**：校验 spec → 按 `format` 调引擎生成产物 → 返回产物路径与 spec 摘要。

**引擎命令行映射（准确形式）**：

| format | 执行命令（在 workspace 根、cwd=workspace） | 引擎退出码语义 |
|--------|--------------------------------------------|----------------|
| `ct` | `python trainer-factory/tools/generate.py --spec <spec> --format ct --out <out>` | 0 成功；2 spec 缺失/校验失败（stderr 逐字段路径）；1 其它异常 |
| `lua` | 同上 `--format lua` | 同上 |
| `all` | `--format all`（产出 ct+lua）**加** exe 流水线（见下） | 同上 + exe 步骤退出码 |
| `exe` | 仅 exe 流水线 | exe 步骤退出码 |

**exe 流水线**（两步，均 cwd=workspace；非 Windows 直接返回 `error: exe_unsupported_platform`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File trainer-factory/generators/exe/generate.ps1 -Spec <spec绝对路径> -Out <out>\<stem>.cs
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe /platform:x64 /out:<out>\<stem>.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll <out>\<stem>.cs
```

（`generate.ps1` 退出 0=成功、1=校验/生成失败，错误按字段路径打印——与 `generate.py` 的 2 同语义；`<stem>` = spec 文件名去扩展，与引擎产物命名一致 `generate.py:90-102`。）

**产物命名**：`<out>/<stem>.ct`、`<out>/<stem>.lua`、`<out>/<stem>.exe`（exe 另含 `<stem>.cs` 中间源码，一并列入 artifacts 供排查）。

### 3.4 `action=check`

**语义**：跑引擎全量自检（spec 校验+生成、Lua 语法、ct 结构、CE API 交叉核对），返回分节结果。

- 命令：`python trainer-factory/tools/check.py`（无位置参数；`celuaPath` 非空时附 `TF_CELUA=<celuaPath>` 环境变量）。
- **前置破坏性约束（必须出现在工具描述与返回值警告里）**：check 会**先删除 `trainer-factory/build/` 下全部 `*.ct`/`*.lua` 再重新生成**（`check.py:549-554`）——这会清掉 generate 的产物；交付前若还要用产物，需重新 generate 或改用 `out` 分离目录。
- 退出码：0=全过；1=有失败项。返回值给出各节 passed/failed/skipped 计数 + 前 ≤10 条失败明细 + 完整报告路径。

### 3.5 `action=template`

**语义**：返回一份**可通过引擎校验的最小 Trainer Spec 骨架**（1 分组、3 功能条目各覆盖一种 `source.type`：aob/pointer/absolute，严格 JSON），供 agent 按用户需求填充。

- 内容基准：requirements §3.3 的最小化裁剪版（占位 RVA 标注「占位示例，实际以 mock --print-rvas 校准为准」的说明放进返回体的 `notes` 字段，不写进 JSON 本体以保持严格 JSON）。
- `path` 省略 → 骨架文本内联在 `template` 字段（≤4 KiB，超出截断并标 `truncated:true`）；`path` 给定 → 写入 workspace（父目录自动创建），返回路径；目标已存在 → `error: path_exists`（不静默覆盖）。

### 3.6 统一输出结构（按 tool-design 六条设计）

所有 action 返回**同一 JSON 结构**（字段按 action 增减）：

```jsonc
{
  "status": "ok | error",
  "action": "generate | check | template",
  "exitCode": 0,                          // 引擎退出码原样透传（error 时也有）
  "spec": {                               // generate/check/template 均返回摘要（局部性）
    "path": "trainer-factory/specs/x.json",
    "trainerName": "...", "processName": "...",
    "groups": 2, "features": 5
  },
  "artifacts": [                          // generate：有界 ≤6 条
    { "format": "ct",   "path": "trainer-factory/build/x.ct",   "bytes": 12345 },
    { "format": "lua",  "path": "trainer-factory/build/x.lua",  "bytes": 8000 },
    { "format": "exe",  "path": "trainer-factory/build/x.exe",  "bytes": 31744 },
    { "format": "src",  "path": "trainer-factory/build/x.cs",   "bytes": 45000 }
  ],
  "check": { "sections": [ {"name":"0 Spec 校验与生成","passed":2,"failed":0,"skipped":0}, ... ],
             "failures": [ {"section":"...","target":"...","detail":"..."} ],  // ≤10 条
             "failuresOmitted": 0, "reportPath": "trainer-factory/build/check-report.txt" },
  "template": "…骨架 JSON 文本…",          // 仅 template 且未给 path
  "engine": {                             // 有界引擎回显
    "command": "python trainer-factory/tools/generate.py --spec …",
    "stdoutTail": "≤2000 字符", "stderrHead": "≤2000 字符"
  },
  "errors": [ {"path":"features[2].value","message":"超出 4bytes 范围 [..]"} ],  // ≤20 条
  "errorsOmitted": 3,                     // 截断必须显式计数
  "warning": "check 已清空 trainer-factory/build 下旧产物",   // 仅 check
  "next": "把 artifacts[].path 交付给用户"                    // 可选一句提示
}
```

**六条逐条落实**：

| tool-design 六条 | 本结构的落实 |
|---|---|
| 1 最小上下文 | 工具 description 先给用途/三 action/硬约束；详细规则（命令映射、退出码）延迟到本文档与返回的 `engine.command` |
| 2 显式发现 | 完整引擎输出落 `reportPath`/产物文件；返回体只给摘要 + 取回路径 |
| 3 约束前置 | description 与参数表前置：workspace 内写入、严格 JSON、check 清 build、exe 需 Windows+csc；越界/违反 → `status:error` 且不写盘 |
| 4 有界输出 | `stdoutTail/stderrHead ≤2000 字符`、`errors ≤20`、`artifacts ≤6`、`failures ≤10`、`template ≤4KiB`，全部带 `*Omitted/truncated` 计数 |
| 5 局部性 | 每次返回自带 `spec` 摘要与 `engine.command`，agent 无需再读 spec 或猜命令即可复述发生了什么 |
| 6 总量评估 | 单次 `generate` 即拿到全部产物路径，无需二次 read/list；`check` 一次给全节计数，不逼 agent 重跑 |

**工具定义五条对照**：删明显约束（不写「文件不存在会报错」）；只描述行为不描述实现（不写内部如何 spawn）；参数规则全在 3.2 表；同一事实只出现一处（命令映射只在 §4，description 不复述）；变更后按 F5 度量首轮 prompt token。

### 3.7 错误模型

| status | 触发 | 返回要点 |
|--------|------|----------|
| `error` | spec 不存在/校验失败（引擎退出 2） | `errors[]` 直接透传引擎 stderr 的字段路径行（≤20 条 + omitted） |
| `error` | `out`/`path` 逃出 workspace | `errors[0].path="<参数名>"`，`message=outside_workspace`，**不写盘** |
| `error` | `format=exe` 且非 Windows / csc 缺失 | `message=exe_unsupported_platform` 或 `csc_not_found` |
| `error` | `template` 目标 `path` 已存在 | `message=path_exists` |
| `error` | 引擎其它异常（退出 1） | `engine.stderrHead` 原样带出 |
| `ok` | 退出 0 | 正常结构；`check` 在 `ok` 但有 skipped 时给 `warning` |

---

## 4. 引擎调用方式汇总（实现对照表）

| 用途 | 命令 | 事实来源 |
|------|------|----------|
| ct/lua 生成 | `python trainer-factory/tools/generate.py --spec <s> --format {ct\|lua\|all} --out <dir>` | `generate.py:69-73` |
| EXE 源码生成 | `powershell -NoProfile -ExecutionPolicy Bypass -File trainer-factory/generators/exe/generate.ps1 -Spec <s> -Out <cs>` | `generate.ps1:24-27` |
| EXE 编译 | `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe /platform:x64 /out:<exe> /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll <cs>` | `generators/exe/README.md:42-44` |
| 全量自检 | `python trainer-factory/tools/check.py`（env: `TF_CELUA` 可选） | `check.py:537-656` |

调用约定（实现注意，U3 待实测）：cwd=workspace 根；stdout/stderr 按 UTF-8 解码（引擎已 `reconfigure(utf-8)`，`generate.py:62-65`）；单次调用超时建议 60 s（exe 编译最慢），超时 kill 子进程并返回 `error: timeout`。

---

## 5. Bundle 实施规格

### 5.1 目录布局（全部在 `dsh-trainer-factory/`）

```
dsh-trainer-factory/
├── package.json          # bundle 清单（见 5.2）
├── cordis.patch.yml      # Loader 插件行（见 5.3）
├── index.js              # apply + inject tools（见 5.4）
├── locale/
│   ├── en.json           # meta.title/description/detail（英文）
│   └── zh.json           # 同上（中文）
├── icon.svg              # 原创图标 ≤256 KiB
└── docs/
    └── DETAIL.md         # meta.detail 指向的详情文档
```

### 5.2 `package.json`

```json
{
  "name": "@local/dsh-trainer-factory",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./index.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg"
  },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "files": ["index.js", "cordis.patch.yml", "locale/*.json", "docs", "icon.svg"]
}
```

要点：无 dependencies、无 install scripts、无构建步骤（F1）；`files` 必须列全 locale、docs 目录、icon、patch 与运行时文件（F3）；Host-only 也有可见 inventory 条目，不豁免显示清单。

### 5.3 `cordis.patch.yml`

```yaml
- insert:
    - id: trainer-factory
      name: '@local/dsh-trainer-factory'
      config: {}
```

（行 id 全局唯一；v1 `config: {}` 且不导出 `Config`。）

### 5.4 `index.js`

```js
export const inject = ['tools']

export function apply(ctx, config) {
  const dispose = ctx.tools.register({ /* ToolDefinition：字段契约见 U1，t22 实测后回填 */ })
  ctx.effect(() => dispose)          // 注册进 effect 生命周期，返回清理（F2）
}
```

- 导出形态二选一：**apply 函数 + inject**（本插件选此形态），不得混用 service class 默认导出（F2）。
- 工具的 `execute` 实现 §3 的 action 分发与子进程调用（U3）。
- **U1/U2 是本节的开放项**：`ToolDefinition` 精确字段与注册行为以 t22 实测为准；实测后回填本节与 §0 表，字段若与本文假设冲突，以实测为准并回改本文。

### 5.5 显示元数据

`locale/en.json`：

```json
{ "meta": {
    "title": "Trainer factory",
    "description": "Generate Cheat Engine trainer artifacts (.ct table, CE Lua script, and standalone EXE) from a Trainer Spec JSON; runs the engine self-check and emits a starter spec skeleton.",
    "detail": "docs/DETAIL.md"
} }
```

`locale/zh.json`：

```json
{ "meta": {
    "title": "训练器工厂",
    "description": "从 Trainer Spec JSON 生成 Cheat Engine 训练器产物（.ct 表、CE Lua 脚本、独立 EXE），支持引擎自检与生成 spec 骨架。",
    "detail": "docs/DETAIL.md"
} }>
```

`docs/DETAIL.md`：只陈述**已实现并验证**的行为（F3）——功能、用法、必要限制（严格 JSON、check 清 build、exe 需 Windows+csc）；不写计划中/未验证的能力；保持 <1 MiB（默认 `pluginManager.detailMaxBytes`）。

`icon.svg`：**原创**绘制（自画几何/字母标即可）或使用许可允许再分发的素材并保留署名；≤256 KiB、包内相对路径、SVG 格式合法（字节须能渲染，文件名合法不等于有效，F3）。

### 5.6 locale 与 exports/files 一致性

`exports` 必须含 `./locale/*.json` 与 `./icon`；`files` 必须含 `index.js`、`cordis.patch.yml`、`locale/*.json`、`docs`、`icon.svg`。二者任一遗漏都会导致 Plugin Manager 读不到 meta 或图标（F3）。

---

## 6. 安装与验证计划（逐条可执行）

| 步骤 | 操作 | 判读 / 通过标准 |
|------|------|----------------|
| S1 | `plugin_manager { action:"install_bundle", target:"<workspace 绝对路径>/dsh-trainer-factory" }` | 不传 `approvedBuilds`（本包无构建脚本）；返回含 `application` 与 `warnings` |
| S2 | **application 状态判读**（F4） | `applied`→继续；`restart-required`→请用户重启 DSH 后从 S3 续；`failed`→按错误诊断，停止并报告；`overridden`→更高优先级层生效，报告实际生效者。只认 `application`/`warnings`，不以日志/进程列表/payload 推断 |
| S3 | `cordis_inspect_query { platform:"host", provider:"Tool", method:"listTools" }` | 结果含 `trainer_factory`，参数 schema 与 §3.2 一致（action 三枚举、spec/format/out 等参数在列）；免审批、不走 `list_plugins`（F4/F11） |
| S4a | 冒烟-生成三产物：调工具 `action=generate, spec="trainer-factory/specs/mock-game.sample.json", format="all"` | `status=ok`、`exitCode=0`；`artifacts` 含 `.ct/.lua/.exe` 三条且 `bytes>0`；文件实际存在于 `out` |
| S4b | 冒烟-自检：调 `action=check` | `exitCode=0`、各节 `failed=0`；返回带 `warning`（清 build）与 `reportPath`；report 文件存在 |
| S4c | 冒烟-骨架：调 `action=template`（不带 path） | `status=ok`；返回骨架可被 `json.loads` 严格解析，且能通过 S4a 同款 `generate`（换成该骨架 spec 再生成一次成功） |
| S4d | 负例：`spec` 指向不存在文件 / `out="../escape"` | 均 `status=error`，errors 带字段路径 / `outside_workspace`，且**无任何文件写出** |
| S5 | **显示元数据核验**（F3） | 免审批 inspect 或读已安装包目录：en/zh 的 `meta.title/description/detail` 齐全、英文标题 sentence case、`docs/DETAIL.md` 存在且 <1 MiB、icon 字节可渲染；Plugin Manager 页核对标题/描述/详情/图标（英文与用户语言各一份）。**无浏览器控制时**：报告「资源已核验、渲染显示未验证」，不宣称视觉成功（F3 末段） |

每步的原始返回（application、listTools 命中、冒烟 JSON）贴进验证报告；S4 是发布门槛，S5 是显示门槛，均过才可宣称「插件可用」。

---

## 7. 显示清单要求（来自 `dsh-refs/host-plugin.md`，安装前完成）

- [ ] `locale/en.json` 有 `meta.title`、`meta.description`：**sentence case 英文标题**（只首词与专有名词大写，如 `Trainer factory`），描述写清能力本身；**不得留模板文案**。
- [ ] `locale/zh.json` 有同名 `meta.title`、`meta.description`（用户语言本地化），`meta.detail` 均指向 `docs/DETAIL.md`。
- [ ] `docs/DETAIL.md` **只陈述已实现并验证的行为**；功能/用法/必要限制齐全；<1 MiB（`pluginManager.detailMaxBytes` 默认值）；`meta.detail` 畸形或文件缺失会显示 Retry 而非回退 README——路径必须准确。
- [ ] `icon.svg` **原创或许可允许再分发**（保留署名），≤256 KiB，包内相对路径，字节确为合法图像。
- [ ] `exports` 含 `./locale/*.json`、`./icon`；`files` 列全 patch、locales、docs 目录、icon 与全部运行时文件；新增模块时同步更新 `files`。
- [ ] 安装后按 §6 S5 在英文与用户语言各核一遍标题/描述/详情/图标，检查元数据诊断与意外回退；每个插件行显示自己的图标（无图标才用通用图，且需在交付报告说明例外原因）。

---

## 8. 未验证项与移交（→ t22）

1. **U1 `ToolDefinition`/`ToolRegistrationOptions` 精确契约**：本会话 `Service.listService(service:"tools")` 精确契约查询被参数序列化拒绝（3 次同样错误，已停止重试），仅拿到目录级签名（F10）。t22 用可用的调用方式取回精确契约（或读 tools 包源码），回填 §5.4。
2. **U2 注册行为实测**：安装后 `Tool.listTools` 是否出现 `trainer_factory`、参数 schema 是否被正确投影、bundle 卸载时清理是否执行。
3. **U3 子进程调用**：`node:child_process` spawn python/powershell 的 cwd、超时、UTF-8 解码在宿主环境的实际表现；Windows 上 `python` 可用性（引擎侧验证用的是 `python`，本机 3.13.9 已在 shell 实测，但宿主 spawn 环境未测）。
4. **U4 渲染级显示核验**：无浏览器控制时只能核验资源文件，渲染效果需 S5 浏览器步骤。
5. 回写义务：t22 实测结论回填 §0 表（U1–U3 状态改「已验证」并附证据）与 §5.4；**与本文冲突时以实测为准并回改本文**（与本文档头约定一致）。

---

## 9. 实现任务对照（验收映射）

| 本文小节 | 覆盖的合同验收点 |
|---|---|
| §3.1–3.6 | 工具名、actions（generate/check/template）、逐参数类型/默认/范围、输出结构（六条：有界输出、返回路径与标识、约束前置） |
| §5.1–5.6 + §4 | bundle 布局（package.json 含 `dsh.bundle.patch`、cordis.patch.yml、apply+inject tools、locale en/zh meta、icon、files）与引擎准确命令行映射 |
| §6 | 安装与验证计划：install_bundle → application 判读 → cordis_inspect_query 确认 → 三产物冒烟 → 显示元数据核验，逐条可执行 |
| §7 | 显示清单：sentence case 英文标题、zh 本地化、原创/可再分发图标、DETAIL 只述已验证行为 |
| §0 + §8 | dsh-refs 事实来源引用与未验证项（工具注册 API 待 t22 实测确认） |
