# Round 2 评审：`trainer-factory` 侧栏面板（t33 六项修复复核）

| 项 | 值 |
|----|----|
| 评审人 | reviewer-2（t36，attempt 1；替代已死评审链 t34） |
| 被评审任务 | **t33**（修复 t32 的 1 blocker + 2 medium + 3 low）；验证证据 t35 `docs/PANEL-VERIFY-R2.md` |
| 评审依据 | `dsh-refs/ui-plugin.md`、`dsh-refs/practices.md`（§UI）、`dsh-refs/host-plugin.md`、`docs/DETAIL.md`、上一轮 `docs/PANEL-REVIEW.md` |
| 评审范围 | 本文件 `docs/PANEL-REVIEW-R2.md` 是**唯一新增文件**；未修改 `client.js`、`index.js`、`package.json`、`cordis.patch.yml`、`locale/`、`trainer-factory/`（hash 见 §8） |
| **判定** | **needs_revision** —— 原 blocker（模块 id）**已消除**、6 项修复在最新字节上全部成立；但 t33 的 AbortController 改动引入了**一处新的高严重度功能回归**：`Refresh`/`Retry` 按钮把 click 事件当作 `signal` 传给 `fetch`，点击即抛 `TypeError`，面板永久停在 loading（TF-36-01）。 |

---

## 0. 结论速览

| # | t32 finding | t33 修复 | 复核判定 |
|---|---|---|---|
| 1 | **TF-32-01 blocker** 模块 id ≠ 包名 | `client.js:15` `id: '@local/dsh-trainer-factory'`，`:21` `PKG_NAME`，`:382` `name: PKG_NAME` | ✅ **已消除**（vm 实测 `loaderId == name == '@local/dsh-trainer-factory'` == `package.json.name`） |
| 2 | TF-32-02 medium 假 token `--dsw-alias-line-regular` | 4 处改 `--dsw-alias-border-l1/l2`，去字面量色 | ✅ 旧 token 0 命中、`rgba(` 0 命中、无 hex/rgb/命名色 |
| 3 | TF-32-03 medium artifacts 深度静默截断 | `depth: 4` + `depthLimit` + `incomplete`，UI 显示下限提示 | ✅ HTTP 实测 `count=12 / depthLimit=4 / incomplete=false`，含 `build/out/probes/py` 两个 `.ct`，与磁盘双向差集为空 |
| 4 | TF-32-04 low `dsh.client` 缺 `inject` | `package.json` 加 `"inject": ["slots","locale"]` | ✅ 与 `client.js:24` 运行时 `inject` 一致 |
| 5 | TF-32-05 low 生产面暴露 `__test` | 改为 `window.__TRAINER_FACTORY_DEV__ === true` 才挂 `__dev` | ✅ prod 导出键 `[apply, inject, name]`；dev 才多 `__dev` |
| 6 | TF-32-06 low fetch 无 AbortController | 新增 controller + 卸载 abort | ⚠️ 机制正确，但**接线错误**：`onClick: load` 把事件当 signal → **TF-36-01（high，新回归）** |
| 7 | （新） | — | ❌ `incomplete` 文案只解释"目录未扫描"，而该标志也覆盖"扫描配额用尽"（TF-36-02，low） |

**一句话**：blocker 确实修掉了，面板终于具备挂载条件；但当前版本**点一下刷新就崩**，必须再修一轮。

---

## 1. 复核方法（不依赖 t35 自述）

| 手段 | 说明 |
|---|---|
| 字节复核 | 直接读最新 `client.js`(404 行/17184 B)、`index.js`(1226 行/41922 B)、`package.json`、`DETAIL.md`，逐项定位修复点 |
| 自建 vm 探针 | 沙箱执行**真实** `client.js`，prod / dev 两态各跑一次，比较导出键、id、locale 键数、slot 注册与 disposer |
| 自建 HTTP 探针 | import **真实** `index.js` → `apply()` 捕获 `webServer.register` 的 handler → 挂 `node:http` → GET/POST/HEAD + 与磁盘 12 个产物双向对账 |
| 组件级探针 | 用假 React（useState/useEffect/useCallback/useRef/createElement）渲染 `__dev.TrainerFactoryPanel`，取出真实 `onClick` 并注入伪事件后调用，观察行为（§6.1） |
| asar 取证 | 在 `app.asar` 全量字节中核对 `--dsw-alias-border-l1/l2`、`--dsw-alias-bg-elevated` 是否为宿主真实 token（同时回答 t35 的 O-1） |
| 交叉核对 | 与 `PANEL-VERIFY-R2.md` 的 LOADER_ID / PROD_API_KEYS / HTTP 数字逐项比对 |

---

## 2. 六项修复逐条复核

### 2.1 TF-32-01（blocker）模块 id —— 已消除 ✅

```js
// client.js:15
window.__ModuleLoader__.load({
  id: '@local/dsh-trainer-factory',
// client.js:21 / :382
var PKG_NAME = '@local/dsh-trainer-factory'
      name: PKG_NAME,
```

vm 探针（prod 态）：

```json
{ "loaderId": "@local/dsh-trainer-factory", "name": "@local/dsh-trainer-factory",
  "keys": ["apply","inject","name"], "inject": ["slots","locale"], "applyRet": "undefined" }
```

`loaderId === name === package.json.name === '@local/dsh-trainer-factory'` ⇒ 满足 `ui-plugin.md:9`；模块系统 `factories.set(id)` 与图行 id 现在同键，上一轮预测的 `no registered factory for "@local/dsh-trainer-factory"` 不再可能发生。**blocker 关闭。**

### 2.2 TF-32-02 主题 token —— 已修复 ✅

| 检查 | 结果 |
|---|---|
| `--dsw-alias-line-regular` 残留 | 0 处 |
| 边框 token | `--dsw-alias-border-l1`（按钮/tag，2 处）、`--dsw-alias-border-l2`（卡片/行分隔，2 处） |
| 字面量颜色 | `rgba(` 0 处、`#hex` 0 处、`rgb(`/`hsl(` 0 处、命名色 0 处（`transparent` 作为 `background` 兜底不算色彩） |
| 宿主真实性 | `app.asar` 中 `--dsw-alias-border-l1/l2` 被 DSH 自身组件使用（markdown 代码块边框、设置行分隔、卡片边框）⇒ 真实 token |

**顺带关闭 t35 的 O-1**：`--dsw-alias-bg-elevated` 在 `app.asar` 出现 2 次，均为 DSH 自身 tooltip 的 `background:var(--dsw-alias-bg-elevated,#fff)` ⇒ 是宿主真实 token，`client.js` 的 `transparent` 兜底不会触发为"未知 token 退化"。

### 2.3 TF-32-03 artifacts 深度语义 —— 已修复 ✅

`index.js` 现状：`STATE_BOUNDS = { …, depth: 4 }`（:35）；`walk` 在"目录已处于最深可走层"时置 `depthLimited = true` 并继续（:989-992）；返回 `{ count, depthLimit: 4, truncated, incomplete: depthLimited || scanLimited, items }`（:1018-1024）。

自建 HTTP 探针（真实 `index.js` + 真实 `node:http`）：

```
GET  /trainer-factory-state → 200, content-type: application/json; charset=utf-8, cache-control: no-store, 2527 B
POST /trainer-factory-state → 405, allow: GET, HEAD
HEAD /trainer-factory-state → 200, 0 B
artifacts: { count: 12, depthLimit: 4, incomplete: false, truncated: false, items: 12 }
磁盘（深度 ≤4、同名扩展名）: 12 条；对账 missingVsDisk = []
含 build/out/probes/py/valid-decimal-address.ct、mock.spec.ct（上一轮被静默丢弃的两个）
specs: { count: 2, items: [mock-game.advanced.json, mock-game.sample.json] }
check: { present: true, verdict: PASS, passed: 19, failed: 0, sections: 5 }
```

`count` 与磁盘真值一致、`incomplete=false` 有据（`incomplete` 只在"存在未下钻的目录"或"命中扫描配额"时为 true）⇒ 上一轮的"计数 10 vs 磁盘 12 且 truncated:false"缺陷关闭。UI 侧也已接上：`client.js:203` 渲染 `panel.artifactsIncomplete`，en/zh 双语文案齐备。

### 2.4 TF-32-04 `dsh.client.inject` —— 已修复 ✅

```json
"client": { "platform": "web", "immediately": true, "inject": ["slots", "locale"] }
```

与 `client.js:24` 的运行时 `inject = ['slots','locale']` 完全一致，也与 `@modusensus/dsh-mneme` 的写法同构。

### 2.5 TF-32-05 生产面 `__dev` —— 已修复 ✅

vm 探针 prod/dev 对照：

| 态 | 导出键 |
|---|---|
| prod（无全局开关） | `["apply","inject","name"]` |
| dev（`window.__TRAINER_FACTORY_DEV__ === true`） | `["__dev","apply","inject","name"]` |

上一轮暴露的 `__test` 已消失；`window` 读取有 `typeof window !== 'undefined'` 保护（:390）。生产面不再对外提供内部组件与字典。

### 2.6 TF-32-06 AbortController —— 机制对、接线错（见 §6.1）

代码本身正确（:273-285）：

```js
var controller = typeof AbortController === 'function' ? new AbortController() : null
mounted.current = true
load(controller ? controller.signal : undefined)
return function () { mounted.current = false; try { controller.abort() } catch { … } }
```

`catch` 里对 `AbortError` 有豁免（:270-271），卸载后不再 setState。**但** 两个按钮用 `onClick: load` 直接接了回调（:300 刷新、:308 重试），React 会把 click 事件作为第一个实参传入 → 事件对象被当作 `signal` → 见 TF-36-01。

---

## 3. `ui-plugin.md` 其余条目复验（本轮未受影响，逐条留证）

| 条目 | 判定 | 证据 |
|---|---|---|
| 工厂无副作用 | ✅ | vm 沙箱：`load` 之后除登记对象外无任何调用；`require` 只取 `react` |
| 资源走 `ctx.effect` 且有清理 | ✅ | 探针日志：`effect → locale.register → slots.inject×2 → register×2`；调用 disposer 后依次 `locale.dispose / slot.dispose(sidebar.panellist) / slot.dispose(main)` |
| 主题用宿主 token | ✅ | 见 2.2 |
| 文案走 Client locale | ✅ | `locale.register` 收到 en 27 / zh 27（新增 `panel.artifactsIncomplete` 后仍完全对齐） |
| 不读他人 DOM / 不替换 app 根 / 无 iframe / 不引 primitives | ✅ | `document.`/`innerHTML`/`querySelector`/`body.appendChild` 合计 **0**；无 iframe；仅 `require('react')` |
| 打包与清单 | ✅ | `exports["./client"]`、`files` 含 `client.js`、`dsh.client{platform,immediately,inject}`；已装 symlink 内 `client.js` = 检出（`b0a47c8a9a479c59`） |

---

## 4. host 路由安全面复验

| 关注点 | 结论 | 证据（最新字节） |
|---|---|---|
| 只读 | ✅ | 全段无 write/rm/rename；仅 `readdir/stat/readFile` |
| 无参数参与路径 | ✅ | `grep req.url/req.headers/req.query/searchParams` → **0 命中**；三条路径全由 `settings.engineDir` 派生 |
| 方法限制 | ✅ | POST → 405 + `allow: GET, HEAD`（实测） |
| 有界 | ✅ | `STATE_BOUNDS{specs50,artifacts30,scanned400,sections16,depth4}` |
| 无敏感泄漏 | ✅ | 字段白名单（计数/名称/路径/字节数/时间戳），无文件内容、无 env、无凭据 |
| 错误完备 | ✅ | `collectState` 全 try/catch → `{ok:false,error}`；handler 外层 `.catch()` 兜底 `res.end()`；无裸 500 |
| 随 effect 释放 | ✅ | 探针：`apply` 后 route 已注册（`kind:'exact'`, `path:'/trainer-factory-state'`）；调用 `ctx.effect` 的 disposer 后 `route === null` 且工具 disposer 也被调用 |
| 缓存头 | ✅ | `cache-control: no-store`（实测） |

---

## 5. 与 `PANEL-VERIFY-R2.md` 的交叉核对

| 指标 | t35 报告 | 本次独立复算 | 一致 |
|---|---|---|---|
| loader id / name / 包名 | 三者相等 | 三者相等 | ✅ |
| prod 导出键 | `apply,inject,name` | 同 | ✅ |
| dev 导出键 | 多 `__dev` | 同 | ✅ |
| locale 键数 | en 27 / zh 27 | 27 / 27（parity 无缺无多） | ✅ |
| slot 注册 | `sidebar.panellist id=trainer-factory-panel order 60` + `main key=同 id` | 同（探针日志逐字段相同） | ✅ |
| GET 字节数 | 2527 | 2527 | ✅ |
| artifacts | count 12 / depthLimit 4 / incomplete false | 同；且 `missingVsDisk = []` | ✅ |
| POST / HEAD | 405 + `allow` / 200 空体 | 同 | ✅ |
| 安装视图 | symlink 指向检出、字节相同 | `client.js` 两侧 `b0a47c8a…` | ✅ |

t35 的结论与我的独立取证**逐项吻合**，其"不重启宿主、只做代码侧验证"的边界声明也符合事实。

---

## 6. 新发现

### TF-36-01（high，t33 引入的回归）Refresh / Retry 按钮把 click 事件当作 `signal`，点击即抛 TypeError

- **file:line**：`dsh-trainer-factory/client.js:300`、`:308`（`onClick: load`）配合 `:241`（`load(signal)`）、`:251`（`signal: signal`）
- **问题**：React 调用事件处理器时会把事件对象作为第一个实参传入，`onClick: load` 于是把 **MouseEvent** 当成 `signal`：

  ```js
  var load = React.useCallback(function (signal) { … fetch(STATE_ROUTE, { …, signal: signal }) … }, [])
  // 按钮：onClick: load        →  load(event)  →  fetch(..., { signal: MouseEvent })
  ```

  `fetch` 的 `signal` 必须是 `AbortSignal`，否则构造 Request 时同步抛 `TypeError`。而 `setView({status:'loading'})` 在 `fetch` **之前**执行，异常又把整个 promise 链跳过 ⇒ 面板**永久停在 “Reading workspace state…”**；`Refresh` 是面板唯一的交互控件，等于失效。此外异常从 React 事件处理器逃逸，按 `practices.md:35` 的告诫（「a throwing component blanks your slot entry」）有把整个 slot entry 打空的风险。
- **证据（组件级实测）**：用假 React 渲染真实 `__dev.TrainerFactoryPanel`，取出真实按钮节点并注入伪事件调用：

  ```
  buttons: [ 'panel.loading' ]
  click outcome: TypeError: Failed to construct Request: signal is not of type AbortSignal.
  fetch calls so far: [ { hasSignal: true } ]        ← 事件对象确实进了 init.signal
  ```

  以及 Node/undici 侧同语义验证：`fetch(url, { signal: { addEventListener(){}, removeEventListener(){} } })` → `TypeError: RequestInit: Expected signal (...) to be an instance of AbortSignal`；同一 URL 传真实 `AbortSignal` 才进入网络阶段。
- **影响面**：刷新、错误态重试两条路径；首次自动加载不受影响（`useEffect` 传的是真 controller.signal）。
- **requiredFix**：让 `load` 只接受真正的 AbortSignal，并让按钮显式不传参，例如

  ```js
  var load = React.useCallback(function (signal) {
    var s = (typeof AbortSignal === 'function' && signal instanceof AbortSignal) ? signal : undefined
    … fetch(STATE_ROUTE, { …, signal: s }) …
  }, [])
  // 两个按钮
  onClick: function () { load() }
  ```

  若希望手动刷新也在卸载时中止，把 controller 存进 `activeRef`（`useRef(null)`），在 `load` 内部创建并赋值、在 `useEffect` 清理里 `activeRef.current?.abort()`。修完请用组件级探针（或重启后真实点击）确认：点击不再抛错、`status` 从 loading 走到 ok/error。

### TF-36-02（low）`incomplete` 的文案只解释了"目录未扫描"，但该标志也覆盖"扫描配额用尽"

- **file:line**：`dsh-trainer-factory/client.js:46`、`:75`（`panel.artifactsIncomplete`）对照 `index.js:1018,1023`（`scanLimited = scanned >= STATE_BOUNDS.scanned`；`incomplete: depthLimited || scanLimited`）
- **问题**：文案断言 "Deeper folders were not scanned, so this count is a lower bound."／"较深目录未扫描，此计数为下限。"，但 `incomplete` 在**文件数超过 400（scanned 上限）**时同样为 true——那种情况下原因不是目录深度，而是扫描配额；用户会得到错误解释。另外 `depthLimit` 字段目前只给 API 消费者，UI 未使用（可接受，仅记录）。
- **requiredFix**：二选一 ① 把文案改成中性表述（"结果不完整：更深目录未扫描或扫描配额已用尽，此计数为下限。"）；② 让 host 返回 `incompleteReason: 'depth' | 'scanned'`，UI 按原因取两条文案之一。

### info-1（info）live 挂载与渲染仍未验证（交付限制，不计缺陷、也不计通过）

- `GET /trainer-factory-state` 在运行中的 DSH 仍 404，`Theme.listTokens` / `Slots.listSubTree` 客户端 inspect 仍 10s 超时，浏览器车道仍 `WCU_POLICY_DENIED`（t31/t35 与本次一致）。
- 因此**本轮不声称**"面板已可挂载/渲染正确"：id 修复只消除了**代码级**阻断，真实挂载还需重启 DSH。重启后必须复核：控制台无 `no registered factory`、侧栏出现 `Trainer factory`、点击打开面板、**点击 Refresh 正常刷新**（TF-36-01 的最终判据）、明暗两主题下与 Plugin Manager 页并排比对。
- `docs/panel.png` 仍未产出。

---

## 7. 代码质量观察（非阻塞）

- `__dev` 用全局开关控制而非构建期剥离：生产包内仍保留组件与字典代码（体积与暴露面都很小），可接受；若后续引入打包步骤，建议改为构建期替换。
- `depthLimit` 恒为 `STATE_BOUNDS.depth`（4），语义清晰；`depthLimited` 采用"最深可走层存在目录即标记"的保守判定（即使该目录没有匹配文件也会置 true）——偏安全，可接受。
- `listArtifacts` 先收集后排序再截断（`count` 为排序前的总数），语义正确。

---

## 8. 评审自检（未改动被评审文件）

```
client.js         b0a47c8a9a479c59   17184 B   404 行      （复核前后一致）
index.js          69b57b3c4f4b2c40   41922 B  1226 行      （复核前后一致）
package.json      b11316d1249e89ec     675 B
cordis.patch.yml  e0691790c6043d79      94 B                （未动，与 t28 后一致）
docs/DETAIL.md    8488bb795b771c95   17188 B
node --check client.js = 0 ; node --check index.js = 0
新增：docs/PANEL-REVIEW-R2.md（本文件）
```

探针均为 `/tmp/*.mjs` 临时脚本，未写入 bundle 目录。

---

## 9. 判定与下一步

**needs_revision**。

- ✅ **原 blocker 已消除**（id == 包名，vm 实测三者相等），TF-32-02/03/04/05 四项也已按建议修复，host 路由安全面与上一轮同样干净。
- ❌ **新增一处高严重度回归**：`onClick: load` 把 click 事件当 `signal` → `Refresh`/`Retry` 抛 `TypeError`、面板卡在 loading（TF-36-01）。这是 t33 修 AbortController 时接线错误造成的，属于"必须修"而非"可遗留"。
- 附带 1 条 low（TF-36-02，文案与标志语义不符），可在同一轮顺手改。

**建议下一轮（修复任务）最小改动**：`client.js` 两处 `onClick` 改为 `function () { load() }` ＋ `load` 内 `signal instanceof AbortSignal` 守卫（约 6 行）；`panel.artifactsIncomplete` 文案改中性（2 行）。修完我按同一套探针复验：组件级点击不再抛错 + HTTP 数字不变 + 其余 6 项无回归。
