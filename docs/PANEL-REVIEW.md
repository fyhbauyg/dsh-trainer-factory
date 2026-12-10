# `trainer-factory` 侧栏面板评审报告（t32）

| 项 | 值 |
|----|----|
| 评审人 | reviewer-2（t32，attempt 1） |
| 被评审任务 | **t30**（client 半 + host 数据接口）；验证证据 t31 `docs/PANEL-VERIFY.md` |
| 评审依据 | `dsh-refs/ui-plugin.md`（13 行）、`dsh-refs/practices.md`（§UI）、`dsh-refs/host-plugin.md`（manifest/显示清单）、DSH 自带 bundle 与三份已装 scoped 客户端插件的实测惯例 |
| 评审范围 | 本文件 `dsh-trainer-factory/docs/PANEL-REVIEW.md` 是**唯一新增文件**；未修改 `client.js`、`index.js`、`package.json`、`cordis.patch.yml`、`locale/`、`trainer-factory/`（评审前后 sha256 见 §8） |
| **判定** | **needs_revision（不通过，1 blocker）** —— 面板当前**不可能挂载**：客户端模块注册 id 与包名不一致。其余 1 medium + 4 low 为阻塞解除后的质量项。 |

---

## 0. 结论速览

| # | 检查面 | 判定 | 一句话证据 |
|---|--------|------|-----------|
| 1 | 懒工厂 id == 包名（ui-plugin:9） | ❌ **blocker** | `client.js:15` `id: 'dsh-trainer-factory'` vs 包名 `@local/dsh-trainer-factory`（TF-32-01） |
| 2 | 工厂无副作用 | ✅ | vm 沙箱加载后除 `__ModuleLoader__.load` 登记外无任何调用（§2.1） |
| 3 | 资源走 `ctx.effect` 且有清理 | ✅ | 桩 ctx 实测：locale.register + 2×slots.inject/register；调用 disposer 后三者全部释放（§2.2） |
| 4 | 主题继承宿主 CSS 变量 | ⚠️ | 4/5 个 `--dsw-alias-*` 真实存在；`--dsw-alias-line-regular` **不存在** → 全部边框退化为字面量 rgba（TF-32-02） |
| 5 | 文案走 Client locale | ✅ | 26/26 键 en/zh 完全对齐；视图内无硬编码可见文案（§2.4） |
| 6 | 不读他人 DOM / 不替换 app 根 / 不用 iframe / 不引 primitives | ✅ | 全文 0 处 `document.*`、0 处 `innerHTML`、0 处 iframe、仅 `require('react')` |
| 7 | host 数据接口只读、路径收敛、无敏感泄漏、错误完备 | ✅（1 处数据准确性另计） | 仅 GET/HEAD，405 带 `allow`；无任何请求参数参与路径；`collectState` 写路径全为配置固定值；异常转 `{ok:false,error}` 不裸崩 |
| 8 | manifest / patch / files 一致性 | ⚠️ | `exports["./client"]`、`files` 含 `client.js` ✅；但 `dsh.client` 缺 `inject`（TF-32-04） |
| 9 | DETAIL 与实现一致（只写已实现行为） | ⚠️ | 面板节自述"仅用主题 token 故随主题"与实现不符（TF-32-02）；未写 depth 上限（TF-32-03） |
| 10 | 安装态可见性 | ❌ 运行态 | 已装 symlink 含 client.js 且字节相同，但 live 路由 404、live 工具仍旧代次（t31 P-2）；重启后仍需 TF-32-01 修复 |

---

## 1. 评审方法（独立取证）

| 手段 | 说明 |
|------|------|
| 静态逐行读 | `client.js`(379 行)、`index.js` 面板段(936-1215)、`package.json`、`cordis.patch.yml`、`docs/DETAIL.md` 面板节、`docs/PANEL-VERIFY.md` |
| vm 沙箱执行真实 `client.js` | 自建 stub 的 `window.__ModuleLoader__` + `ctx`，记录 id/注册/清理（不依赖 t31 结论） |
| 宿主 asar 取证 | 从 `resources/app.asar` 提取模块系统源码（`register()` / `materialize()` / `bootInjections()`）与全部 `--dsw-alias-*` token 名 |
| 横向对照 | 本机 3 个 scoped 客户端插件（`@modusensus/dsh-mneme`、`@nanmicoder/dsh-agent-teams`、`@perrylink/dsh-github`）+ DSH 自带 `@deepseek-ai/*` bundle + 官方模板 `templates/decoration` 的 id 与 `dsh.client` 形状 |
| 磁盘对账 | `trainer-factory/build` 下 `.ct/.lua/.exe` 按深度计数（10 vs 12），复核 t31 P-1 |
| 客户端 inspect | `Theme.listTokens` 本次同样 10s 超时（与 t31 记录一致），改由 asar token 表核对 |

---

## 2. `ui-plugin.md` / `practices.md` 逐条审查

### 2.1 懒工厂与 id（**blocker**）

`ui-plugin.md:9`：「The browser artifact registers a lazy factory **whose id equals the package name**.」

```js
window.__ModuleLoader__.load({
  id: 'dsh-trainer-factory',        // ← client.js:15
  factory(require) { … }
})
```

包名是 `@local/dsh-trainer-factory`（`package.json:2`）。本机所有可用的客户端 bundle 都用**完整包名**：

| 来源 | id |
|---|---|
| `@modusensus/dsh-mneme/lib/client.js` | `"@modusensus/dsh-mneme"` |
| `@nanmicoder/dsh-agent-teams/lib/client.js` | `"@nanmicoder/dsh-agent-teams"` |
| `@perrylink/dsh-github/lib/client.js` | `"@perrylink/dsh-github"` |
| DSH 自带（asar，如 api-gateway / client-hmr） | `` `@deepseek-ai/dsh-api-gateway` `` 等 |
| 官方模板 `templates/decoration/client.js` | `'@local/my-decoration'` |

模块系统的行为（asar `client-modules` 源码）：

```js
private register(registration) {
  const ownerId = stripClientSuffix(registration.id)   // 'dsh-trainer-factory'
  this.factories.set(id, { factory: registration.factory, … })   // 以 id 为键
}
private materialize(id) {
  const registered = this.factories.get(id)            // 以 graph row id（包名）查
  if (registered === undefined) throw new Error(`client-modules: no registered factory for "${id}"`)
}
```

⇒ 工厂被登记在 `dsh-trainer-factory` 下，而图行 id 是 `@local/dsh-trainer-factory`；物化时查不到工厂 → 抛错，`apply` 永不执行 → **两个 slot 都不会注册，面板永远不出现**（重启也无效）。这也解释了 t31「重启后仍不可见」的一个可能更深原因——那一轮把原因归给"旧模块代次"，但 id 不匹配是**代码级**缺陷。

副作用观察：工厂体本身确实无副作用（vm 沙箱内 `load` 之后没有其它调用，`require('react')` 只取浏览器模块表）✅；`apply` 的注册与清理也正确（见 2.2）——问题只在 id。

### 2.2 资源注册与清理（✅ 通过）

vm 桩实测（`apply(ctx)`）：

```
effect("trainer-factory: panel dictionaries")
locale.register("trainerFactory", en+zh)
slots.inject("sidebar.panellist") → slots.register(name=sidebar.panellist, id=trainer-factory-panel)
slots.inject("main")              → slots.register(name=main, key=trainer-factory-panel)
apply() 返回 undefined
—— 调用 disposer 后 ——
locale.dispose(trainerFactory)
slot.dispose(sidebar.panellist)
slot.dispose(main)
```

- 与 `practices.md:36`「`ctx.slots.inject(ownerKey, () => ctx.slots.register(...))`」写法一致；与已装插件 `@perrylink/dsh-github` 的用法逐字同构 ✅
- `inject = ['slots','locale']` 用可选服务声明，符合 `practices.md:20` ✅
- 样式以 `<style>` React 元素随组件挂载/卸载（`practices.md:33` 允许「Component-local styles can render as React elements so unmounting removes them」）✅
- 无定时器、无全局监听、无 `window.addEventListener` ✅

### 2.3 主题继承（⚠️ TF-32-02）

`client.js` 使用 5 个 CSS 变量，逐一在 `app.asar` 全量字节中核对：

| token | asar 中出现次数 | 结论 |
|---|---|---|
| `--dsw-alias-label-primary` | 967 | ✅ 存在 |
| `--dsw-alias-bg-module-platform` | 95 | ✅ 存在 |
| `--ds-font-family-code` | 158 | ✅ 存在 |
| `--dsw-alias-bg-elevated` | 2 | ✅ 存在 |
| **`--dsw-alias-line-regular`** | **0** | ❌ **不存在** |

真实的边框 token 是 `--dsw-alias-border-l1/l2/l3/l4`（已装插件里共出现 226/471/119/60 次）。由于变量不存在，`var(--dsw-alias-line-regular, rgba(127,127,127,.35))` 一律取**字面量兜底**，且 `.tf-btn` 的 `rgba(127,127,127,.35)`、`.tf-card` 的 `rgba(127,127,127,.25)`、`.tf-row+.tf-row` 的 `rgba(127,127,127,.16)`、`.tf-tag` 的 `rgba(127,127,127,.3)` 全部是**与主题无关的固定灰**——深/浅色主题下边框不跟随宿主，违反 `practices.md:34`「literal colors are for artwork only」，也与 DSH 自带的页面面板验收要求「styles use only theme tokens」相悖。

### 2.4 文案与 locale（✅ 通过）

- `ctx.locale.register(NS, { en, zh })` 在 effect 内注册、可清理（2.2）✅
- `DICT` 键集：en 26 / zh 26，**完全对齐，无缺无多**（脚本核对）✅
- 视图内全部人类可读文字均经 `t(...)`：标题/副标题/刷新/加载/错误前缀/重试/工作区/引擎/更新时间/各卡片标题/空态/截断提示/通过·失败·跳过/报告/页脚 ✅（仅 `'!'`、`'—'`、格式符号为字面量，可接受）
- `formatBytes`/`formatTime` 为纯函数，无 locale 依赖错误 ✅

### 2.5 不读他人 DOM / 不替换 app 根 / 无 iframe（✅ 通过）

`client.js` 全文检索：`document` 0 处、`innerHTML` 0 处、`querySelector` 0 处、`createElement('iframe')`/iframe 0 处、`document.body` 0 处；仅 `React.createElement` 与 `fetch`。`practices.md:33` 的「不要 Host 出 HTML 再 iframe 嵌入」、`practices.md:36` 的「不要在组件外写 DOM」均满足 ✅。

---

## 3. Host 数据接口安全性与完备性（✅ 通过，1 项数据准确性单列）

`index.js:936-1110`（`readSpecSummary` / `listSpecs` / `listArtifacts` / `readCheckSummary` / `collectState` / `handleStateRequest` / `registerStateRoute`）。

| 关注点 | 结论 | 证据 |
|---|---|---|
| 只读 | ✅ 仅 `readdir`/`stat`/`readFile`，无 write/rename/unlink | 检索全段无 `fsp.write*`、`fsp.rm`、`createWriteStream` |
| 路径收敛 | ✅ **不接受任何请求参数**；三条路径全由配置推导：`engineDir/specs`、`engineDir/build`、`engineDir/build/check-report.txt` | `collectState(settings)` 无 req 入参；`path.join(settings.engineDir, …)` |
| 方法限制 | ✅ 非 GET/HEAD → 405 + `allow: GET, HEAD` | `index.js:1063-1066`（t31 实测 POST 405） |
| 敏感信息 | ✅ 不返回文件内容（spec 只回 trainerName/processName/groups/features 计数；check 只回 verdict/计数/节名）；无环境变量、无凭据、无 `process.env` | 各 reader 的字段白名单 |
| 错误处理 | ✅ 无裸 500/裸崩：`collectState` 全体 try/catch → `{ok:false, error}`；handler 外层 `.catch()` 再兜底 `res.end()` | `index.js:1063-1080`（405 在 :1063-1066、兜底在 :1078-1079）、`:1094-1100` |
| 有界 | ✅ `STATE_BOUNDS = {specs:50, artifacts:30, scanned:400, sections:16}`；spec 单项错误截断 200 字符 | `index.js:35` |
| 认证面 | ✅ 路由挂在 DSH Web 服务上，未授权请求先被 401 拦截（本次 `curl` 实测 `HTTP/1.1 401 dsh web authentication required`） | §5 |
| 释放 | ✅ `ctx.inject(['webServer'], …)` 返回的 disposeInjection 与 `tools.register` 一起进入 `ctx.effect(() => disposeAll)` | `index.js:1083-1112`（inject+register+返回 disposer）、`:1200-1216`（`disposers.push` → `ctx.effect`） |
| **数据准确性** | ⚠️ 见 TF-32-03 | `walk(dir, depth)` 在 `depth > 2` 直接 return，且不置 `truncated` |

`collectState` 返回 `workspace` / `engineDir` 绝对路径并显示在面板上：这是本机 UI 展示自身工作区，且路由有认证，**不作为问题**（如需收敛可在 DETAIL 说明，非阻塞）。

---

## 4. manifest / patch / files / DETAIL 一致性

| 项 | 结论 | 证据 |
|---|---|---|
| `exports["./client"]` 与 `dsh.client` | ✅ | `package.json:7-20`：`"./client": "./client.js"`、`dsh.client = {platform:'web', immediately:true}` |
| `files` 含 `client.js` | ✅ | `package.json:22-29`；已装 symlink 目录内 `client.js` 字节等同（`a8bb355d…`） |
| patch 未因面板而变 | ✅ | `cordis.patch.yml` 仍 `id: trainer-factory` + `config: {}`（t28 修复后形状） |
| `dsh.client.inject` | ⚠️ 缺失 | 模板与 3 个已装 scoped 插件都声明了：mneme `["slots","locale"]`、github/agent-teams 用 `@deepseek-ai/dsh-client-*` 包名 → TF-32-04 |
| DETAIL 面板节是否只写已实现行为 | ⚠️ 两处 | ①「styles use host theme tokens … so the panel follows the active theme」与实际不符（TF-32-02）；②「newest 30」未提 depth 上限（TF-32-03） |
| DETAIL 是否如实声明未验证项 | ✅ | 「Screenshot … not captured yet … rendering remains unverified」；「Restart required」写清 |

---

## 5. 运行态复核（结合 t31）

| 项 | t31 | 本次复核 |
|---|---|---|
| live 路由 | `GET /trainer-factory-state` → 404 | ✅ 一致：`curl` 首页即 `401`（需 token），路由未随旧代次存在；无法用未认证请求判 404，故采信 t31 |
| live 工具 schema | 仍是旧参数描述（无 "Used by"） | ✅ 同源证据：本会话注入的 `trainer_factory` schema 仍为 t24 之前的版本，`action` 描述只有 "Operation to run." |
| symlink 安装 | 已装 = 检出 | ✅ `client.js` sha256 前16 `a8bb355d75065d39` 两侧相同 |
| 客户端 inspect | `Slots.listSubTree` 超时 ×2 | ✅ 本次 `Theme.listTokens` 同样 10s 超时 → 渲染/主题运行时核验不可用 |
| 渲染 | 未验证（`WCU_POLICY_DENIED`） | ✅ 维持未验证；**不得**据安装或本地 harness 推断视觉成功 |

---

## 6. Findings

### TF-32-01（blocker）客户端模块 id 与包名不一致 → 面板无法挂载

- **file:line**：`dsh-trainer-factory/client.js:14-15`
- **问题**：`window.__ModuleLoader__.load({ id: 'dsh-trainer-factory', … })`，而包名是 `@local/dsh-trainer-factory`（`package.json:2`）。`ui-plugin.md:9` 明确要求 "id equals the package name"。模块系统以该 id 为键存工厂（`register()` → `factories.set(id, …)`），再以图行 id（包名）取用（`materialize(id)`），取不到即 `THROW "client-modules: no registered factory for \"@local/dsh-trainer-factory\""`；`apply` 因此永不执行，`sidebar.panellist`/`main` 两个 slot 条目都不会注册。
- **证据**：本机 4 个可用 bundle 的 id 均为完整包名（`@modusensus/dsh-mneme`、`@nanmicoder/dsh-agent-teams`、`@perrylink/dsh-github`、DSH 自带 `@deepseek-ai/*`），官方模板 `templates/decoration` 也是 `@local/my-decoration`；vm 沙箱实测本文件登记的 id 确为 `dsh-trainer-factory`。
- **requiredFix**：把 `client.js:15` 改为 `id: '@local/dsh-trainer-factory'`（`return { name: … }` 可同步为包名或删除）。改完后重启 DSH 一次，检查浏览器控制台不再出现 `no registered factory for "@local/dsh-trainer-factory"`，且侧边栏出现 `Trainer factory` 条目、点击可打开面板。

### TF-32-02（medium）不存在的主题 token：全部边框退化为字面量颜色

- **file:line**：`dsh-trainer-factory/client.js:114,118,124,130`（`--dsw-alias-line-regular` 共 4 处）；`docs/DETAIL.md:86-89`
- **问题**：`--dsw-alias-line-regular` 在 `app.asar` 全量字节中出现 **0 次**（真实边框 token 为 `--dsw-alias-border-l1..l4`），因此 `var(--dsw-alias-line-regular, rgba(127,127,127,.35))` 恒取兜底字面量；按钮/卡片/行分隔/标签四类边框在深色与浅色主题下都不跟随宿主，违反 `practices.md:34`「literal colors are for artwork only」以及 DSH 面板验收要求「styles use only theme tokens」。DETAIL 同时宣称"仅用主题 token，故随主题"——与实现不符。
- **证据**：asar token 表 155 个 `--dsw-alias-*` 中无该名；已装插件用 `--dsw-alias-border-l1..l4` 共 876 次。
- **requiredFix**：把 4 处 `--dsw-alias-line-regular` 替换为 `--dsw-alias-border-l2`（卡片/分隔）与 `--dsw-alias-border-l1`（按钮，或按宿主同类控件），并去掉字面量兜底（缺失时宁可透明，也不要固定灰）；同步修正 `DETAIL.md:86-89` 的措辞与 token 清单。

### TF-32-03（medium）artifacts 深度静默截断：计数与 `truncated` 都不反映磁盘真实情况

- **file:line**：`dsh-trainer-factory/index.js:976-1010`（`walk` 的 `depth > 2` 提前 return）；`docs/DETAIL.md:72-74`
- **问题**：`walk(dir, 0)` 只下钻 2 层，`build/out/probes/py/`（深度 3）下的 2 个 `.ct` 被直接丢弃，既不计数也不置 `truncated`。面板因此显示 `Artifacts: 10`，磁盘实际 12；`truncated:false` 让读者以为"这就是全部"。DETAIL 只写"newest 30"，未提深度上限。
- **证据**：`find build -maxdepth 2 \( -name '*.ct' -o -name '*.lua' -o -name '*.exe' \) | wc -l` → **10**；不加 maxdepth → **12**（`build/out/probes/py` 2 个）。t31 P-1 同结论。
- **requiredFix**：三选一 ① 递归到固定深度（如 4）并在 `truncated` 之外增加 `incomplete`/`depthLimited: true` 标志；② 保持 2 层但在返回体写 `depthLimit: 2` 并在 DETAIL 说明"仅统计 2 层内产物"；③ 只统计 `build/` 顶层的正式产物（`specs` 同名 stem），把 `out/`、`t23-out/` 等中间目录排除，并在 DETAIL 明确范围。无论哪种，`count` 与 `truncated` 必须能自证完整性。

### TF-32-04（low）`dsh.client` 缺 `inject`，与模板和 3 个已装客户端插件的形状不同

- **file:line**：`dsh-trainer-factory/package.json:18-21`
- **问题**：`dsh.client = { "platform": "web", "immediately": true }`；`ui-plugin.md:3` 说明模板的 `dsh.client` 含 `inject`，本机 3 个可用客户端插件也都声明（`@modusensus/dsh-mneme`: `["slots","locale"]`；`@perrylink/dsh-github`/`@nanmicoder/dsh-agent-teams`: `@deepseek-ai/dsh-client-*` 包名）。缺声明时激活顺序不由声明约束，`slots`/`locale` 是否就绪取决于框架默认等待，属"能跑但不受控"。
- **requiredFix**：补 `"inject": ["slots", "locale"]`（与 mneme 同一写法，语义直白），或在 DETAIL 说明为何不需要（若确认框架会按运行时 `inject` 等待服务）。

### TF-32-05（low）生产模块面暴露 `__test` 测试钩子

- **file:line**：`dsh-trainer-factory/client.js:364-376`
- **问题**：`return { name, inject, apply, __test: { TrainerFactoryPanel, SpecRows, ArtifactRows, CheckBody, DICT, formatBytes, fill } }`。测试脚手架随生产 bundle 一起交付，`DICT` 也对外暴露；`name: 'dsh-trainer-factory'` 与 id 重复表达同一身份（且与包名不同，见 TF-32-01 一并处理）。
- **requiredFix**：删除 `__test` 导出（本地 harness 可通过 `require` 单测文件或临时分支验证）；确需保留时改名 `__dev` 并在 DETAIL 说明仅测试用。

### TF-32-06（low）`fetch` 无 `AbortController`，卸载后请求继续

- **file:line**：`dsh-trainer-factory/client.js:243-262`
- **问题**：仅用 `mounted.current` 守卫 setState，请求本身不取消；面板关闭/切换时仍会读完整个响应（响应体 ≤ 数十 KB，影响可忽略），但不符合"卸载即停"的整洁度，且 `React.useEffect` 的清理函数未返回 abort。
- **requiredFix**：`useEffect` 内建 `const ctl = new AbortController()`，`fetch(..., { signal: ctl.signal })`，清理函数 `ctl.abort()`；`catch` 分支忽略 `AbortError`。

### info-1（info）渲染与主题运行态未验证

`WCU_POLICY_DENIED: this address belongs to the DSH host`（浏览器车道）与 `Theme.listTokens`/`Slots.listSubTree` 10s 超时（本次与 t31 各一次），使"面板实际呈现""浅色/深色并排比对"无法在本环境核验。DSH 自带指引要求面板必须核对「styles use only theme tokens、无 slot entry crash、明暗两套主题下与同类宿主页面并排可读」——这三项须在重启后由人工完成，**不得**以本地 harness 通过推断视觉成功。

### info-2（info）`docs/panel.png` 仍未产出

DETAIL 已声明截图缺失；本评审不将其计为缺陷，但重启并修好 TF-32-01 后应补图（面板 + 明暗两态）。

---

## 7. 通过项汇总（供 t30 修复时保留）

- 工厂无副作用、`apply` 用 `ctx.effect`+`ctx.slots.inject` 且 disposer 可把 locale 与两个 slot 注册全部释放（vm 实测）。
- `inject = ['slots','locale']` 用可选服务声明；未引入任何 Harness Client 包（无 `@deepseek-ai/dsh-client-ui-primitives`），React 仅从浏览器模块表 `require('react')`。
- 无 DOM 越界、无 iframe、无 `document.body` 追加、无全局监听/定时器。
- locale 26/26 键对齐，全部可见文案走 `t()`。
- Host 路由：仅 GET/HEAD、无参数参与路径、字段白名单、全 try/catch、有界、随 `ctx.effect` 释放、`cache-control: no-store`。
- manifest：`exports["./client"]` + `files` 含 `client.js` + `dsh.client.platform=web`；patch 未受污染。

---

## 8. 评审自检（未改动被评审文件）

```
client.js          sha256(前16) a8bb355d75065d39   (379 行, 16176 B)
index.js           评审前后一致（仅读取）
package.json / cordis.patch.yml / locale/*.json / icon.svg   仅读取
trainer-factory/   仅只读（build 计数、README 引用）
新增：docs/PANEL-REVIEW.md（本文件）
```

vm 探针与 asar 解析均在临时脚本中进行（`/tmp/*.mjs`、内存字节流），未写入 bundle 目录。

---

## 9. 判定与下一步

**needs_revision**。TF-32-01 是唯一的阻塞项：一行 id 修改即可让面板具备挂载条件；TF-32-02/03 影响主题一致性与数据准确性，建议同批修复（都只动 `client.js` 的 CSS 段与 `index.js` 的 `walk`，DETAIL 同步改一句）；TF-32-04/05/06 可随手带上。

修复后的验收顺序（建议）：① 改 id → 重启 DSH；② 控制台无 `no registered factory`、侧栏出现条目、点击开面板；③ 明暗两主题下与 Plugin Manager 页并排比对边框/文字；④ 补 `docs/panel.png`；⑤ 复核 artifacts 计数与 `truncated/incomplete` 语义。
