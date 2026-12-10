# `dsh-trainer-factory` 评审报告（t24）

| 项 | 值 |
|----|----|
| 评审人 | reviewer-2（t24，attempt 2） |
| 被评审任务 | **t22**（bundle 实现）；上游规格 t21 `docs/SPEC.md`；安装证据 t23 `docs/VERIFY.md` |
| 评审依据 | `dsh-refs/tool-design.md`（六条 + 工具定义五条）、`dsh-refs/host-plugin.md`（manifest / 显示清单 / 导出形态 / 安装观察）、`docs/SPEC.md` |
| 评审范围 | 本文件 `dsh-trainer-factory/docs/REVIEW.md` 是**唯一新增文件**；未修改 `index.js`、`package.json`、`cordis.patch.yml`、`locale/`、`icon.svg`、`docs/DETAIL.md`、`trainer-factory/` |
| 评审时间 | 2026-12-09 19:0x（与 t20/t22 等并行成员同机） |
| **判定** | **PASS**（无 blocker / high；1 medium + 8 low + 2 info） |

---

## 0. 结论速览

| # | 检查面 | 判定 | 一句话证据 |
|---|--------|------|-----------|
| 1 | 导出形态：apply + inject（不混用 service class） | ✅ | 独立 import 实测 `exports = ["apply","inject"]`，`inject = ["tools"]`，无 `default`（index.js:907,914） |
| 2 | 资源注册有清理 | ✅ | `tools.register()` 返回 disposer → `ctx.effect(() => dispose)`（index.js:921-922）；桩测试实测 `effect` 收到函数且返回 disposer |
| 3 | 工具定义与 SPEC §3.2/§3.6 一致 | ✅ | 8 参数名/类型/默认/必填逐项一致；live schema（宿主注入本会话的工具集）与 index.js:54-106 逐字相同 |
| 4 | 三 action 行为与 SPEC §3.3–3.5 一致 | ✅ | 命令映射、负例码、exitCode 语义、`format=all` 的两段管线均与规格吻合 |
| 5 | tool-design 六条 | ⚠️ 6/6 覆盖，1 处口径缺口 | 约束前置/有界/局部性均落实；**参数缺"适用 action"**（TF-24-01） |
| 6 | host-plugin 显示清单 | ⚠️ 7/8 项 | locale en/zh、sentence case、icon 616 B 合法 SVG、files/exports 齐全；`meta.description` 未含 essential limitations（TF-24-09） |
| 7 | DETAIL 只陈述已验证行为 | ⚠️ | 无夸大；但 §Verification status **过期保守**（TF-24-03），另有 2 处转义瑕疵（TF-24-04） |
| 8 | 安装与冒烟证据（VERIFY.md） | ✅ | 独立复验：安装为 symlink、7 文件字节等同、`Config.listConfigs` 行存在、live 工具可调用 |
| 9 | 代码质量（路径containment/spawn/超时/有界） | ✅ | `shell:false`、`isInside` 前置、exit-0 前 mkdir、超时 kill 并出 error；2 处低危（TF-24-02/06） |

**核心结论**：bundle 与 SPEC 高度吻合，导出形态、注册生命周期、显示清单与安全边界都正确；`trainer_factory` 在**已安装状态**下真实可用（本次评审直接调用它取回模板骨架）。不通过项只有可读性/口径类问题，无阻塞。

---

## 1. 评审方法（独立取证，不依赖 t22/t23 自述）

| 手段 | 对象 | 结果 |
|------|------|------|
| 静态阅读 | `index.js`（926 行全读）、`package.json`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`docs/DETAIL.md`(152 行)、`docs/SPEC.md`、`docs/VERIFY.md` | 见 §2–§5 |
| 桩上下文 import | `import('…/index.js')` + stub `ctx.tools/ctx.effect` | `exports=["apply","inject"]`、注册 1 个工具、8 参数、`required:["action"]`、`effect` 收到函数且其返回值为 disposer、`apply` 返回 `undefined` |
| live 工具调用 | 本会话工具集里的 `trainer_factory`（宿主注入的已安装插件） | `action=template` → `status:"ok"`、`groups:1/features:3`、`truncated:false`、模板 1513 B 可 `JSON.parse`（§5.2） |
| 宿主 inspect | `cordis_inspect_query{platform:"host",provider:"Config",method:"listConfigs",name:"@local/dsh-trainer-factory"}` | 命中 `id:"include:trainer-factory"`、`patchId:"trainer-factory"`、`status:"absent"`（未导出 Config，与 DETAIL §Configuration 自述一致） |
| 安装形态 | `os.path.islink` / `realpath` / 逐文件 sha256(前16) | 已安装目录 = symlink → 检出目录；7 个文件逐字节相同（`index.js` = `580686d3ad78579d`，与 t23 记录一致） |
| 图形/清单 | XML 解析 icon、exports/files 对账 | icon 616 B 格式良构；`exports` 含 `./locale/*.json`+`./icon`；`files` 含 `index.js/cordis.patch.yml/locale/*.json/docs/icon.svg` |
| 复现 t23 的 F-1 | 自建 node spawn 探针比较 PowerShell vs Python 的 stdout 字节 | PowerShell 输出 `4f4b20a1aa…`（`—` 为 GBK `A1 AA`）→ UTF-8 解码成 `U+FFFD`；Python 路径正常（§7 TF-24-05） |

---

## 2. 与 `docs/SPEC.md` 的一致性

### 2.1 参数表（SPEC §3.2 ↔ index.js:54-106 ↔ live schema）

| 参数 | SPEC 规则 | 实现 | 判定 |
|------|-----------|------|------|
| `action` | 枚举 3 值，必填 | `enum` + `required:['action']`；execute 内二次校验 `invalid_action` | ✅ |
| `spec` | workspace 相对路径或裸名；≤512 | 同（+**额外接受绝对路径**，未在规格/描述中声明，见 TF-24-06） | ⚠️ |
| `format` | 枚举 4 值，默认 `all` | `enum` + `default:'all'`，缺省即 all | ✅ |
| `out` | 默认 `trainer-factory/build`，必须在 workspace 内 | 同；`outside_workspace` 前置且不写盘 | ✅ |
| `path` | template 落盘；存在即 error | `existsSync` → `path_exists`；`writeFile{flag:'wx'}` 双重保护 | ✅ |
| `trainerName` | ≤64 | `length>64` → `too_long` | ✅ |
| `processName` | ≤128，`.exe` 结尾 | 同 + `must_end_with_exe` | ✅ |
| `celuaPath` | 传给 `TF_CELUA` | `childEnv` 仅在非空时设置 | ✅ |
| 参数规则归属 | SPEC 单列"仅写在参数表" | schema 里逐参数写了默认值/枚举/上限（在参数上 ✅），但**缺"适用 action"**（SPEC 表有该列） | ❌ TF-24-01 |

### 2.2 输出结构（SPEC §3.6 ↔ index.js:108-206 与各 builder）

| 字段 | 规格 | 实现 | 判定 |
|------|------|------|------|
| `status/action/exitCode` | 统一；error 时 exitCode 也有；无引擎进程为 -1 | ✅ `failure()` 给 `exitCode:-1`；超时给 `-1` + `timeout after N ms` | ✅ |
| `spec` 摘要 | "generate/check/template 均返回摘要" | generate/template ✅；**check 返回的是 `specs/` 目录路径**（index.js:706），无 trainerName/groups/features | ⚠️ TF-24-06 |
| `artifacts` ≤6 + omitted | 有界 + 计数 | ✅ `bound(…,6)` + `artifactsOmitted` | ✅ |
| `check.sections` | （规格未定上限） | `bound(…,16)` **未记 omitted**（index.js:712），与"截断必须显式计数"不一致 | ❌ TF-24-07 |
| `check.failures` ≤10 + omitted | ✅ | ✅ | ✅ |
| `errors` ≤20 + omitted | ✅ | ✅ | ✅ |
| `template` ≤4096 + `truncated` | ✅ | ✅ | ✅ |
| `engine.command/stdoutTail/stderrHead` | ≤2000 | ✅ `BOUNDS.command/stdout/stderr` | ✅ |
| `warning` | 仅 check | 仅 check 设置（但恒定设置，非规格所述"仅在有 skipped 时"） | ✅（口径小差异，并入 TF-24-07 备注） |
| `next` | 可选一句 | generate/template 有；check 无（合理） | ✅ |

### 2.3 命令映射（SPEC §4 ↔ index.js:546-580）

| 用途 | SPEC | 实现 |
|---|---|---|
| ct/lua | `python generate.py --spec <s> --format {ct\|lua\|all} --out <dir>` | 逐字一致（`format=all` 只把 all 交给引擎，EXE 另走两段） |
| EXE 源码 | `powershell -NoProfile -ExecutionPolicy Bypass -File generate.ps1 -Spec <s> -Out <cs>` | 逐字一致 |
| EXE 编译 | `csc /nologo /target:winexe /platform:x64 /out:<exe> /r:… <cs>` | 逐字一致（三引用顺序相同） |
| 自检 | `python check.py`（`TF_CELUA` 可选） | 一致 |
| cwd / 超时 | cwd=workspace 根；建议 60 s | cwd ✅；**默认 120 s**（`timeoutMs` 夹取 1–600 s），与"建议 60 s"不同（低，见 TF-24-08 备注） |

### 2.4 bundle 清单（SPEC §5 ↔ 实际字节）

| 项 | SPEC §5.2/§5.3/§5.5/§5.6 | 实际 | 判定 |
|---|---|---|---|
| package.json 键 | name/version/private/type/exports/dsh.bundle.patch/files | 全同；无 dependencies、无 scripts | ✅ |
| exports | `.`/`./locale/*.json`/`./icon` | 全同 | ✅ |
| files | index.js/cordis.patch.yml/locale/*.json/docs/icon.svg | 全同；`docs` 覆盖 DETAIL+SPEC+VERIFY(+本次 REVIEW) | ✅ |
| patch 行 | `id: trainer-factory`、`config: {}`、不导出 Config | id ✅、不导出 Config ✅（`Config.listConfigs` 实测 `absent`）；**config 实际 6 键**（patch:4-10） | ❌ TF-24-08 |
| locale | en/zh 双份 meta.title/description/detail | ✅ | ✅ |
| icon | ≤256 KiB、包内、SVG 合法 | 616 B、包内、XML 良构 | ✅ |

---

## 3. `tool-design.md` 审查

### 3.1 六条（line 1–6）

| # | 规则 | 判断 | 证据 |
|---|------|------|------|
| 1 | 最小上下文：先给用途/actions/约束 | ✅ | `TOOL_DESCRIPTION`（index.js:47-52）三句：用途 → "Constraints first: …" 四条硬约束；细节延迟到 DETAIL/引擎文档 |
| 2 | 显式发现：延迟资源要有清晰描述与可靠取回 | ✅（含 1 处弱项） | 骨架即发现路径（`action=template`）；完整报告落 `check.reportPath`；`engine.command` 可复述。**弱项**：工具面未指出字段规则在 `trainer-factory/docs/requirements.md`（仅 DETAIL 提及） |
| 3 | 关键约束前置：权限/破坏性/校验先于相关动作 | ✅ | "every write stays inside the workspace"、"check deletes every *.ct and *.lua under trainer-factory/build"、"strict JSON" 都在描述开头；check 结果再带 `warning` |
| 4 | 有界输出 | ✅（1 处缺口） | 列表全部 `bound()`；文本 `headOf/tailOf`；`BOUNDS`（index.js:33-42）；缺口＝`sections` 无计数（TF-24-07） |
| 5 | 局部性：带邻近上下文 + 显式标注省略 | ✅ | 每次返回内嵌 `spec` 摘要 + `engine.command`；`*Omitted/truncated` 显式；完整报告有路径 |
| 6 | 总量评估：不为省 context 反而增加搜索 | ✅ | 一次 `generate` 拿到全部产物路径；`check` 一次给全节计数 + 报告路径，无需重跑 |

### 3.2 工具定义五条（line 10–14）

| # | 规则 | 判断 | 证据 |
|---|------|------|------|
| 1 | 删明显约束（模型能从结果学到的） | ✅ | 不写"文件不存在会报错"；`path_exists` 属模型无法从失败中预知的破坏性边界，保留合理 |
| 2 | 描述行为不描述实现 | ✅ | 描述只说"做什么/返回什么"；不写 spawn、markers、`ctx.effect`（后者只在 DETAIL §Registration 讲实现，面向维护者） |
| 3 | 参数规则放参数上（默认/范围/配对/何时设置） | ❌ **部分** | 默认值与上限都在参数上；但**"何时该设"（适用 action）缺失** → TF-24-01 |
| 4 | 同一事实只说一次 | ⚠️ | 描述与参数无重复；唯一重复是 check 的破坏性约束同时出现在 description 与每次结果的 `warning`（合理冗余，列为 nit） |
| 5 | 度量变更（首轮 prompt token） | ❓ 无证据 | SPEC §3.6 写了"按 F5 度量"，VERIFY.md 未见度量记录 → info |

---

## 4. `host-plugin.md` 显示清单

| 清单项（host-plugin line 31–38, 52–56） | 判断 | 证据 |
|---|---|---|
| `meta.title` 可识别 + `meta.description` 述能力 | ✅ | en: `Trainer factory` / zh: `训练器工厂`；描述为能力句 |
| 同字段补齐用户语言（zh） | ✅ | `locale/zh.json` 完整，非模板文案 |
| 英文 sentence case（仅首词与专有名词大写） | ✅ | `Trainer factory`；描述首词大写、其余小写（`Generate Cheat Engine trainer artifacts…`） |
| `meta.description` 含功能/用法/**essential limitations** | ⚠️ | 有功能+用法；**缺限制**（严格 JSON、check 清 build、exe 需 Windows+csc）→ TF-24-09 |
| `meta.detail` 指向文档且存在、<1 MiB | ✅ | `docs/DETAIL.md`，8569 B |
| DETAIL 只陈述已实现并验证的行为 | ⚠️ | 无夸大；§Verification status 自述"未验证安装/live tool list"已过时（TF-24-03） |
| DETAIL 无裸 HTML、相对链接按纯文本 | ✅ | 代码块/反引号外 0 处 HTML 尖括号；无 markdown 链接 |
| icon 原创/许可、格式合法且字节可渲染 | ✅ | 自绘 `<path>` 折线标 + `role="img"`/`aria-label`；616 B；XML 良构 |
| icon 路径/大小限制（≤256 KiB、包内、无绝对路径/URL/外链 symlink） | ✅ | `./icon` → `icon.svg`，包根内 |
| `exports` 含 `./locale/*.json` 与 `./icon` | ✅ | 见 §2.4 |
| `files` 含 patch/locale/detail 目录/icon/全部运行时文件 | ✅ | 5 项全在；`docs` 目录覆盖 DETAIL |
| 安装后核验标题/描述/详情/图标（en+zh），无诊断与意外回退 | ⚠️ | 资源级 ✅（t23 + 本次字节复验）；**渲染级未验证**（浏览器车道 `WCU_POLICY_DENIED`，info） |
| 无浏览器控制时必须声明"渲染未验证"，不得据安装推断视觉成功 | ✅ | DETAIL §Verification status 与本报告 §8 均如实声明 |

---

## 5. 安装与冒烟证据复核（结合 VERIFY.md，含本次独立复验）

### 5.1 安装状态

| 项 | t23 记录 | 本次复验 | 结论 |
|---|---|---|---|
| `application` | `applied` | 无法重跑 `plugin_manager`（本会话审批关闭，`install_bundle` 会被自动拒绝）；改由**live 工具存在性**间接确认 | 采信 t23 + 独立旁证 |
| `warnings` | `[]` | 包无 `scripts`/`dependencies`（package.json 实测），不会产生 pending build | 采信 |
| 安装形态 | symlink 到检出 | `os.path.islink=True`，`realpath=C:\Users\congge\Documents\dsh\dsh-trainer-factory`，7 文件 sha256 前16 全等 | ✅ 独立确认 |
| Loader 行 | `include:trainer-factory` / patchId `trainer-factory` / `@local/dsh-trainer-factory` | `cordis_inspect_query` 实测完全一致，`status:"absent"`（无 Config schema） | ✅ 独立确认 |

### 5.2 工具可用性

- 宿主已把 `trainer_factory` 注入本会话工具集（8 参数、`required:["action"]`、描述文本与 index.js:47-52 逐字相同）→ **注册即生效、无重启**（HMR）得到独立确认。
- 本次直接调用：`trainer_factory{action:"template", trainerName:"Review Probe", processName:"ProbeGame.exe"}` → `status:"ok"`、`exitCode:0`、`spec.groups=1/features=3`、`template` 1513 字符、`truncated:false`、`notes` 2 条、`next` 1 条（§0 与 §7 TF-24-02 的证据来源）。
- 未复跑 `generate`/`check`：两者会写 `trainer-factory/build`（`check` 还会删除该目录下全部 `*.ct`/`*.lua`），而当前有并行任务在用该目录（t25 产物 18:55 刚被重生成）——避免破坏他人状态；t23 的 §3.2/§3.3 记录（exitCode 0、产物字节数、reportPath 2273 B）与本次代码审读一致，采信。

### 5.3 负例（t23 §3.4）与代码对照

| 负例 | t23 返回 | 代码位置 | 一致 |
|---|---|---|---|
| 未知 spec | `spec_not_found` | `findSpecPath` → `''`（index.js:510） | ✅ |
| `out:"../escape"` | `outside_workspace`，零写盘 | `isInside` 早于 `mkdir`（index.js:503-506, 571） | ✅ |
| `path` 已存在 | `path_exists`，原文件不变 | `existsSync` + `wx`（index.js:846,850） | ✅ |
| 非法 action | `invalid_action` | index.js:884-889 | ✅ |

---

## 6. 代码质量抽查（非阻塞观察）

| 面 | 结论 |
|---|---|
| 进程调用 | `spawn(cmd, args, {shell:false, windowsHide:true})` —— 无 shell 注入面；spec/out 作为独立 argv 传递 ✅ |
| 超时与取消 | `setTimeout` → `SIGKILL`；`exec.signal` abort 同样 kill；`timedOut` 转成 `errors:[{path:'engine',message:'timeout after N ms'}]` 且 `exitCode:-1` ✅ |
| 输出捕获 | 手动累积 + 256 KiB 硬上限 + `outTruncated/errTruncated`，不依赖 `maxBuffer` ✅ |
| 路径 containment | `isInside` 以 `path.relative` 判定；`out`（:503-506）与 `path`（:845）均前置校验；`spec` 的绝对路径分支（:275）**未**做 containment（TF-24-06） |
| 写入原子性 | `template` 用 `flag:'wx'`；`check` 报告先 mkdir 再写；两者失败都转 error 不抛 ✅ |
| 错误兜底 | `execute` 外层 try/catch → `status:error`、`errors[0].path='internal'`，工具不抛 ✅ |
| 幂等性 | `out` 同名产物覆盖（规格声明）；`template` 拒绝覆盖；重复 apply 会各注册一次（Cordis 每行独立作用域，非缺陷） |
| 死代码/风格 | 无未用导出；常量集中；无 TODO/FIXME |

---

## 7. Findings

### TF-24-01（medium）参数缺少"适用 action"规则，非适用参数被静默忽略

- **file:line**：`dsh-trainer-factory/index.js:54-106`（`PARAMETERS`）；对照 `docs/SPEC.md:70-84`（§3.2 有"适用 action"列）与 `dsh-refs/tool-design.md:12`（"Defaults, ranges, pairing, and **when-to-set** rules belong in that parameter's description"）
- **问题**：schema 里 `spec`/`format`/`out` 三个参数的描述都没有说明"仅 generate 使用"，`celuaPath` 仅隐含提到 self-check、`path`/`trainerName`/`processName` 仅隐含提到 skeleton。而 `execute` 对非适用参数一律**静默忽略**（如 `action=check, format:"exe"` 或 `action=generate, path:"x"` 都不报错、不提示）。调用方（模型）因此可能以为参数已生效。
- **证据**：live schema（宿主注入本会话）与 index.js 一致——`spec` 描述仅"Trainer Spec JSON: workspace-relative path, or a bare name… Max 512 characters."；SPEC §3.2 的"适用 action"列在 schema 中不存在。
- **requiredFix**：给每个参数描述补一个从句即可，例如 `spec: "… Used by generate."`、`format: "… Used by generate."`、`out: "… Used by generate."`、`path/trainerName/processName: "… Used by template."`、`celuaPath: "… Used by check."`；若要更严格，可在 `execute` 里对"给了但 action 不适用"的参数返回 `status:error, errors:[{path:'<param>', message:'not_applicable'}]`（二选一，前者改动最小）。

### TF-24-02（low）template 的 `notes` 给出错误的 mock 校准命令

- **file:line**：`dsh-trainer-factory/index.js:824-826`
- **问题**：`notes[0]` 建议"…for example with the engine mock: `python trainer-factory/mock/mock.c --print-rvas`"。`mock/mock.c` 是 **C 源码**（`mock/mock.c:2` "native, MSVC, /MT"），`--print-rvas` 是**编译产物** `build/out/MockGame.exe` 的运行时开关；用 `python` 去跑 `.c` 必然失败。引擎自己的文档写的是 `build/out/MockGame.exe --print-rvas`（`trainer-factory/README.md:110`、`build/build.ps1:81`）。
- **证据**：本次 live 调用 `action=template` 的返回里原样带出该 note。
- **requiredFix**：改为 "…（build the mock first: `build/build.ps1`，然后 `trainer-factory/build/out/MockGame.exe --print-rvas`）"，或改为不依赖具体命令的中性表述，例如 "calibrate them with the engine's mock fixture (`trainer-factory/docs/requirements.md` §3.3)"。

### TF-24-03（low）`docs/DETAIL.md` §Verification status 过期（承接 t23 F-2）

- **file:line**：`dsh-trainer-factory/docs/DETAIL.md:150-152`
- **问题**：仍写 "Not verified here: installation through `plugin_manager`, the tool appearing in the live tool list, and the rendered Plugin Manager row…"。前两项已由 t23 验证（`application:"applied"`、`Tool.listTools` 命中、HMR 同会话生效），本次又以 live 调用与 `Config.listConfigs` 复核。详情页因此向用户展示"安装未验证"的过时状态。
- **requiredFix**：改写该节为三分：已由 t23 验证（安装 `applied`、warnings 空、live tool list 命中、资源级显示元数据字节一致）→ 引用 `docs/VERIFY.md`；本次评审复核（live 调用、config 行、symlink 字节等同）；仍**未**验证（渲染级：标题/描述/详情/图标在 Plugin Manager 页面的实际呈现，因 `WCU_POLICY_DENIED`）。

### TF-24-04（low）`DETAIL.md` 两处命令/路径出现双反斜杠

- **file:line**：`dsh-trainer-factory/docs/DETAIL.md:27-28`、`:118`
- **问题**：原始字节为 `… -Out <out>\\<stem>.cs`、`/out:<out>\\<stem>.exe`、`C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`（`repr` 实测双反斜杠）。Markdown 代码块/行内代码按字面渲染，详情页会显示成 `\\`，与 `index.js:44-45` 的 `DEFAULT_CSC`（单反斜杠）不一致。
- **requiredFix**：把这三处改成单反斜杠（`\`）；若担心转义，用正斜杠写法或把路径放进代码块并加"Windows 路径"说明。

### TF-24-05（low）PowerShell 步骤的 stdout 按 UTF-8 解码导致非 ASCII 乱码（承接 t23 F-1，已独立复现）

- **file:line**：`dsh-trainer-factory/index.js:377-378`（`Buffer.concat(out).toString('utf8')`）+ `:416`（`childEnv` 只设 Python 的 UTF-8 变量）
- **问题**：PowerShell 5.1 把输出按控制台码页（zh-CN = cp936）写出，Node 固定按 UTF-8 解码 → 非 ASCII 字符变 `U+FFFD`。`generate.ps1` 的成功行含 em dash（`—`），于是 `engine.stdoutTail` 显示 `generate.ps1: OK �� 2 groups…`。Python 路径因 `PYTHONIOENCODING/PYTHONUTF8` 正常。
- **证据（本次自建探针）**：`spawn('powershell',['-NoProfile','-Command',"Write-Output ('OK — 2 groups')"])` → 原始字节 `4f4b20a1aa…`，UTF-8 解码得 `"OK \uFFFD\uFFFD 2 groups"`；同内容经 python 输出则完整。
- **requiredFix**：对 `settings.powershell` 步骤加 `-Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; & '<script>' …"` 或用 `-OutputFormat Text` + `chcp 65001`；或按系统码页解码该步 stdout（Node 无内置 cp936，可用 `TextDecoder('gbk')`）。仅影响 `stdoutTail` 可读性，不影响产物。

### TF-24-06（low）`spec` 接受绝对路径（规格未声明）且绕过 workspace containment；`check` 的 `spec.path` 语义错位

- **file:line**：`dsh-trainer-factory/index.js:274-281`（`if (path.isAbsolute(specArg)) { candidates.push(...) }`）、`:706`（`spec:{path: <engineDir>/specs}`）
- **问题**：
  1. SPEC §3.2 与参数描述都只承诺"workspace 相对路径或裸名"，实现额外接受任意绝对路径且**不做** `isInside` 校验 → 可读取 workspace 外的任意 JSON（只读、无写入，风险有限，但契约不符）。
  2. `check` 返回的 `spec.path` 指向 `trainer-factory/specs` **目录**，而字段语义（schema `spec.path`、DETAIL §Result shape 示例）是"spec 文件路径"；`check` 实际上会遍历该目录下所有 `*.json`。
- **requiredFix**：① `spec` 的绝对路径分支加 `isInside(settings.workspaceDir, …)`（越界返回 `outside_workspace`），或在描述/SPEC 中显式声明"也接受 workspace 内的绝对路径"；② `check` 不要复用 `spec`：改为 `specs: { dir: "trainer-factory/specs", count: N }`，或干脆不返回 `spec` 字段（同步更新 `OUTPUT_SCHEMA`、DETAIL、SPEC §3.6）。

### TF-24-07（low）`check.sections` 截断无计数；`warning` 恒定设置

- **file:line**：`dsh-trainer-factory/index.js:712-713`、`:710`
- **问题**：`bound(parsed.sections, 16)` 丢弃 `omitted`，与 SPEC §3.6"全部带 `*Omitted/truncated` 计数"、DETAIL §Result shape "Every truncation reports its own counter" 不符（当前引擎 5 节，暂不触发）。另外 `warning` 无条件设置，而 SPEC §3.7 写的是"ok 但有 skipped 时给 warning"。
- **requiredFix**：`if (boundedSections.omitted) result.check.sectionsOmitted = boundedSections.omitted` 并在 `OUTPUT_SCHEMA.check` 里声明；`warning` 改成"恒定提示破坏性约束"就把 SPEC §3.7 措辞对齐，或改为仅在 `skipped>0` 时附加（二者择一，文档同步）。

### TF-24-08（low）`cordis.patch.yml` 与 SPEC §5.3 不一致；机器相关路径硬编码；未导出 `Config`

- **file:line**：`dsh-trainer-factory/cordis.patch.yml:4-10`；对照 `docs/SPEC.md:235-244`
- **问题**：SPEC 写 "v1 `config: {}` 且不导出 `Config`"，实际 patch 注入 6 个键（`workspaceDir: ..`、`engineDir`、`python`、`powershell`、`cscPath: 'C:\Windows\…\csc.exe'`、`timeoutMs: 120000`）。`cscPath` 是**本机绝对路径**，换机/换 .NET 安装即失效（`format=all` 会静默降级为 `exe_skipped_csc_not_found`，`format=exe` 报 `csc_not_found`）。且因不导出 `Config`，`Config.listConfigs` 显示 `status:"absent"`，这些值不做 schema 校验（`normalizeSettings` 只做兜底），配置错误无法在激活时报出。
- **requiredFix**：① 更新 SPEC §5.3 为实际的 6 键默认值表（或在 patch 里退回 `config: {}` 并把默认值留在代码）；② 把 `cscPath` 从 patch 里去掉（代码已有 `DEFAULT_CSC` 兜底），或在 DETAIL 注明"换机需改此值"；③ 若要强校验，导出 `Config`（`timeoutMs` 范围、路径类型），让激活期就报错。

### TF-24-09（low）`meta.description` 未包含 essential limitations

- **file:line**：`dsh-trainer-factory/locale/en.json:3`、`locale/zh.json:3`
- **问题**：`host-plugin.md:34` 要求"keep functionality, usage, and **essential limitations** in `meta.description`"。当前描述只覆盖能力（生成三类产物 + 自检 + 骨架），未点出三条关键限制：spec 必须是严格 JSON、`check` 会清空 `trainer-factory/build` 下的 `*.ct`/`*.lua`、EXE 产物需 Windows + .NET csc。用户只读插件行（不看详情页）时会漏掉破坏性副作用。
- **requiredFix**：en 加一句 "Specs must be strict JSON; the self-check clears `trainer-factory/build`; EXE output needs Windows with the .NET Framework compiler."；zh 对应 "spec 须为严格 JSON；自检会清空 build 目录；EXE 产物需 Windows 与 .NET 编译器。"（保持 sentence case，长度仍在一两句内）。

### info-1（info）渲染级显示未验证

Plugin Manager 页面上的标题/描述/详情/图标实际呈现未验证：浏览器车道拒绝访问 DSH host（`WCU_POLICY_DENIED: this address belongs to the DSH host`）。资源级已双重核验（t23 + 本次字节复核）。**不得据安装成功推断视觉成功**，需人工在 Plugins 页面确认（en + zh 各一次）。

### info-2（info）"首轮 prompt token 度量"无证据

`SPEC.md:170`（§3.6 五条对照末行）承诺"变更后按 F5 度量首轮 prompt token"，`VERIFY.md` 与本次评审均未见度量记录。属流程自检项，不影响功能。

---

## 8. 未验证 / 局限（如实声明）

1. **未重跑 `install_bundle`**：本会话审批关闭（`approval prompts are disabled`），`plugin_manager` 需 danger-full-access 审批 → 会被自动拒绝。安装状态采信 t23 的 `application:"applied"`，并以 symlink、字节等同、`Config.listConfigs` 行、live 工具可调用四项独立旁证。
2. **未重跑 `action=generate` / `action=check`**：两者会写 `trainer-factory/build`，`check` 还会**删除**该目录下所有 `*.ct`/`*.lua`；当前有并行任务正在使用该目录（`build/*.ct` 于 18:55 被其他成员重生成），为避免破坏他人状态，本次仅做 live `template`（无写盘）与代码审读；t23 的 generate/check 记录与代码逐行对照一致，予以采信。
3. **渲染级显示**（同 info-1）。
4. **未评审**：`trainer-factory/` 引擎本身（t26 已在另一任务覆盖其进制语义修复）；本报告只评审 bundle 侧。

---

## 9. 附录：本次评审执行过的命令与关键输出

```text
# 1) 语法与导出形态（独立 import，非直连插件的 self-report）
node --check dsh-trainer-factory/index.js                        → exit 0
node /tmp/tf-stub.mjs（stub ctx）→
  { exports:["apply","inject"], inject:["tools"], registered:1, toolName:"trainer_factory",
    params:[action,spec,format,out,path,trainerName,processName,celuaPath],
    required:["action"], hasOutput:true, effectIsFunction:true,
    effectReturnsDisposer:true, applyReturn:"undefined" }

# 2) live 工具（宿主注入的已安装插件）
trainer_factory{action:"template", trainerName:"Review Probe", processName:"ProbeGame.exe"} →
  status:"ok", exitCode:0, spec:{groups:1, features:3}, template 1513 字符, truncated:false,
  notes[0] 含 "python trainer-factory/mock/mock.c --print-rvas"（TF-24-02 证据）

# 3) 宿主 inspect（免审批）
cordis_inspect_query{host, Config, listConfigs, name:"@local/dsh-trainer-factory"} →
  {id:"include:trainer-factory", patchId:"trainer-factory", name:"@local/dsh-trainer-factory", status:"absent"}

# 4) 安装形态与资源一致性
python: islink=True; realpath=C:\Users\congge\Documents\dsh\dsh-trainer-factory
        index.js 580686d3ad78579d == 已安装 580686d3ad78579d（另 6 文件同）
icon.svg 616 B，XML 良构；package.json exports/files 齐全；无 scripts/dependencies

# 5) 复现 t23 F-1（PowerShell 编码）
node /tmp/enc-probe.mjs →
  powershell raw bytes 4f4b20a1aa20322067726f7570730d0a → UTF-8 解码 "OK \uFFFD\uFFFD 2 groups"
  python 同内容 → "OK — 2 groups"（无 U+FFFD）
```

**评审自检**：全部判定基于 2026-12-09 19:0x 的最新字节；除本文件外未写入 `dsh-trainer-factory/` 任何文件；`/tmp` 下的两个 node 探针为临时文件，不进入工作区。
