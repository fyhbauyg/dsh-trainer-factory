# Round 3 评审：`trainer-factory` 侧栏面板（t37 修复复核）

| 项 | 值 |
|----|----|
| 评审人 | reviewer-2（t38，attempt 1） |
| 被评审任务 | **t37**（修复 t36 的 1 high + 1 low） |
| 评审依据 | `dsh-refs/ui-plugin.md`、`dsh-refs/practices.md`（§UI）、`docs/PANEL-REVIEW-R2.md`（上一轮判定）、`docs/PANEL-VERIFY-R2.md` |
| 评审范围 | 新增 `docs/PANEL-REVIEW-R3.md`（本文件）；未修改 `client.js`、`index.js`、`package.json`、`cordis.patch.yml`、`locale/`、`trainer-factory/`（hash 见 §7） |
| **判定** | **PASS** —— TF-36-01（high）与 TF-36-02（low）均已按建议修复并经组件级实测；前两轮 6 项修复**零回归**；host 路由安全面与 HTTP 数字与上一轮逐位一致。live 挂载与渲染仍未验证（交付限制，见 §6，既不计缺陷也不计通过）。 |

---

## 0. 结论速览

| # | 项 | 判定 | 证据 |
|---|---|---|---|
| 1 | TF-36-01（high）`Refresh`/`Retry` 把 click 事件当 `signal` | ✅ **已修复** | 组件级探针：伪 MouseEvent 点击**不再抛错**，`fetch` 收到真实 `AbortSignal`；二次点击会 abort 首个请求 |
| 2 | TF-36-02（low）`incomplete` 文案只解释"更深目录" | ✅ **已修复** | `client.js:46` / `:75` 改为"更深目录**或扫描配额**未覆盖"的中性表述，与 `index.js:1023` 的 `incomplete = depthLimited || scanLimited` 语义一致 |
| 3 | 前轮 TF-32-01 blocker（模块 id） | ✅ 无回归 | `loaderId == name == '@local/dsh-trainer-factory'` == `package.json.name` |
| 4 | TF-32-02 主题 token | ✅ 无回归 | `--dsw-alias-border-l1`×2 / `l2`×2；`line-regular` 0；`rgba(` 0 |
| 5 | TF-32-03 artifacts 深度语义 | ✅ 无回归 | HTTP：`count 12 / depthLimit 4 / incomplete false`，含 `probes/py` 两个 `.ct`，与磁盘差集为空 |
| 6 | TF-32-04 `dsh.client.inject` | ✅ 无回归 | `package.json` 未变（`b11316d1…`），`inject: ["slots","locale"]` 仍在 |
| 7 | TF-32-05 生产面 `__dev` | ✅ 无回归 | prod 导出键仍为 `[apply, inject, name]` |
| 8 | 卸载/刷新中止 | ✅ 新增能力正确 | 探针：新一次 `load` 会 abort 上一个 controller；effect 清理 abort 当前 controller；`AbortError` 被吞不误报 |
| 9 | 静态面 | ✅ | `node --check client.js = 0`；`document./innerHTML/querySelector/appendChild` 合计 0 |

**一句话**：上一轮唯一的高危回归已消除，面板代码侧达到可交付状态；剩下的只有"重启后的真实挂载与渲染"，属操作者复验项。

---

## 1. 复核方法

| 手段 | 对象 | 结果 |
|---|---|---|
| 字节复核 | 最新 `client.js`（421 行 / 18061 B，`b6d5f3ee…`）逐行读新增的 `load`/`useEffect`/按钮接线 | 见 §2 |
| 组件级探针 | 假 React（`useState/useEffect/useCallback/useRef/createElement`）+ 沙箱 `fetch`（对非 AbortSignal 严格抛 TypeError）渲染真实 `__dev.TrainerFactoryPanel`，注入伪事件调用真实 `onClick` | 见 §2.2 |
| 卸载/中断探针 | 捕获 `useEffect` 回调，模拟"再次加载"与"卸载"两条中止路径 | 见 §2.3 |
| vm 探针 | 沙箱跑真实 `client.js`（prod/dev 两态） | id / 导出键 / locale 27·27 / 双 slot 注册 + disposer |
| HTTP 探针 | import 真实 `index.js` → 捕获 `webServer.register` → 挂 `node:http` | GET/POST/HEAD + 与磁盘对账 |
| 零附带改动核对 | 8 个文件的 sha256 与上一轮报告值逐个比对 | 除 `client.js` 外全部相同 |

---

## 2. TF-36-01（high）复核

### 2.1 代码走查（`client.js:240-303`）

```js
var activeRef = React.useRef(null)

var load = React.useCallback(function (signal) {
  setView({ status: 'loading' })
  …
  /* 手动刷新必须取消上一个在途请求；只有真正的 AbortSignal 才能进 fetch：
   * click handler 以前会把事件对象传进来，使 fetch 在任何状态变化前就抛错。 */
  if (activeRef.current && typeof activeRef.current.abort === 'function') {
    try { activeRef.current.abort() } catch (error) { /* 已结算的请求无法 abort */ }
  }
  var controller = typeof AbortController === 'function' ? new AbortController() : null
  activeRef.current = controller
  var usable = typeof AbortSignal === 'function' && signal instanceof AbortSignal
    ? signal : controller ? controller.signal : undefined
  fetch(STATE_ROUTE, { …, signal: usable })
    .then(…) .then(…) .catch(function (error) {
      if (error && error.name === 'AbortError') return
      if (!mounted.current) return
      setView({ status: 'error', message: … })
    })
}, [])

React.useEffect(function () {
  mounted.current = true
  load()
  return function () {
    mounted.current = false
    if (activeRef.current && typeof activeRef.current.abort === 'function') {
      try { activeRef.current.abort() } catch (error) { … }
    }
  }
}, [load])
```

按钮接线（`client.js:317`、`:325`）：`onClick: function () { load() }` —— **不再把事件传进去**，与 `load` 的 `signal` 参数彻底解耦。

### 2.2 组件级实测（与上一轮同一套探针）

| 观测 | 上一轮（有缺陷） | 本轮 |
|---|---|---|
| 点击结果 | `TypeError: Failed to construct Request: signal is not of type AbortSignal.` | **`no-throw`**（两次点击均不抛） |
| `fetch` 收到的 signal | `{hasSignal:true}` 但为事件对象 | **2 次调用全部 `instanceof AbortSignal === true`** |
| 二次点击 | — | 首个 signal `aborted === true`（旧请求被取消） |
| 状态推进 | 卡在 loading（异常跳过 promise 链） | `setView` 正常被调用 |

```
{ "buttonCount": 1, "click1": "no-throw", "click2": "no-throw",
  "fetchCalls": 2, "allRealSignals": true, "firstSignalAbortedAfterSecondClick": true }
```

> 说明：`buttonCount = 1` 是因为初态为 `loading`、`Retry` 只在错误态渲染；重试按钮的 `onClick` 与刷新同样是 `function () { load() }`（`:325`），修复同源。

### 2.3 中止路径（新增能力）

```
再次加载后：第一个 signal aborted=true，第二个 false
清理函数执行后：两个 signal 均为 aborted=true
```

即"刷新取消旧请求"与"卸载取消当前请求"两条路径都成立；`.catch` 对 `AbortError` 直接返回，不会把正常取消误报成错误态 ✅。

### 2.4 未引入新问题的确认

- `activeRef` 在请求结算后不置空，清理阶段可能对已结算 controller 调 `abort()` —— `abort()` 对已结算请求是 no-op，且外层 `try/catch` 兜底，无副作用。
- `setView({status:'loading'})` 先于 abort 执行：旧请求被取消时其 `.then` 已被丢弃，不会用旧数据覆盖新状态（同一 URL 同源数据，即使竞态也无害）。

---

## 3. TF-36-02（low）复核

| 位置 | 上一轮 | 本轮 |
|---|---|---|
| `client.js:46`（en） | "Deeper folders were not scanned, so this count is a lower bound." | **"This count is a lower bound: deeper folders or the scan quota were not fully covered."** |
| `client.js:75`（zh） | "较深目录未扫描，此计数为下限。" | **"结果不完整：更深目录未扫描或扫描配额已用尽，此计数为下限。"** |

与 host 端语义对齐：`index.js:1018` `scanLimited = scanned >= STATE_BOUNDS.scanned`、`:1023` `incomplete: depthLimited || scanLimited` —— 两种成因都被文案覆盖 ✅（t37 未改 host 协议，故 `incomplete` 仍是布尔；文案已中性，无需 `incompleteReason`）。

locale 键数仍为 en 27 / zh 27（vm 实测），新增文案只改值未增删键 ✅。

---

## 4. 前两轮修复的无回归复核

| 项 | 本轮实测 |
|---|---|
| 模块 id == 包名 | `loaderId = name = '@local/dsh-trainer-factory'`，prod 导出键 `[apply, inject, name]`，dev 才多 `__dev` |
| 工厂无副作用 | 沙箱内 `load` 之后无额外调用 |
| `ctx.effect` 清理 | 日志：`effect → locale.register(27/27) → slots.inject×2 → register×2`；disposer 后 `locale.dispose` + `slot.dispose(sidebar.panellist)` + `slot.dispose(main)` |
| slot 声明 | `sidebar.panellist`（id `trainer-factory-panel`，order 60）+ `main`（key 同 id，locale `trainerFactory`） |
| 主题 token | `--dsw-alias-border-l1`×2、`--dsw-alias-border-l2`×2；`line-regular` 0、`rgba(` 0、无 hex/rgb |
| locale | 27/27 键对齐，视图内文案全走 `t()` |
| 无他人 DOM / 无 app 根替换 | `document.` / `innerHTML` / `querySelector` / `appendChild` 合计 **0** |
| 语法 | `node --check client.js` = 0 |

---

## 5. host 路由安全面复验（`index.js` 本轮未改动，数字与上轮逐位相同）

```
GET  /trainer-factory-state → 200  application/json; charset=utf-8  cache-control: no-store  2527 B
POST /trainer-factory-state → 405  allow: GET, HEAD
HEAD /trainer-factory-state → 200  0 B
artifacts: count 12, depthLimit 4, incomplete false, truncated false, items 12
磁盘（深度 ≤4）12 条，missingVsDisk = []
specs: 2（advanced / sample）   check: present, PASS, 19/0/0, 5 sections
```

- 只读（无写入 API）、**无任何请求参数参与路径**（`req.url/query/headers` grep 0 命中）、字段白名单、`STATE_BOUNDS` 有界、`collectState` 全 try/catch 无裸 500、随 `ctx.effect` 释放（dispose 后 `route === null`），全部维持 ✅

---

## 6. 未验证项（交付限制，不计缺陷、也不计通过）

1. **live 挂载与渲染**：运行中的 DSH 仍服务旧模块代次 —— `GET /trainer-factory-state` 404、`Theme.listTokens` / `Slots.listSubTree` 仍 10s 超时、浏览器车道 `WCU_POLICY_DENIED`。**本评审不声称面板已可挂载或渲染正确**；本次结论只覆盖"代码侧已具备挂载条件且交互逻辑正确"。
2. **`docs/panel.png`** 仍未产出。
3. **重启后的人工复核清单**（建议 captain 派给操作者）：① 控制台无 `client-modules: no registered factory for "@local/dsh-trainer-factory"`；② 侧栏出现 `Trainer factory` 条目、点击可打开面板；③ 面板首屏能显示 2 specs / 12 artifacts / PASS 19-0-0；④ **点击 Refresh 能正常刷新**（TF-36-01 的最终判据）；⑤ 明暗两主题下与 Plugin Manager 页并排比对边框与文字；⑥ 补 `docs/panel.png`。

---

## 7. 评审自检（未改动被评审文件）

```
client.js          b6d5f3eec3df068e   18061 B   421 行   ← 本轮唯一改动文件（t37 所改）
index.js           69b57b3c4f4b2c40   41922 B  1226 行   ← 与 round 2 相同
package.json       b11316d1249e89ec     675 B             ← 相同
cordis.patch.yml   e0691790c6043d79      94 B             ← 相同
locale/en.json     c276fa39439d79fc     469 B             ← 相同
locale/zh.json     cfe59ff9807159d4     416 B             ← 相同
docs/DETAIL.md     8488bb795b771c95   17188 B             ← 相同
docs/SPEC.md       5a58c81c54739c6e   25760 B             ← 相同
node --check client.js = 0
新增：docs/PANEL-REVIEW-R3.md（本文件）
```

探针脚本均为 `/tmp/*.mjs` 临时文件，未写入 bundle；`client.js` 之外的 7 个文件 hash 与 round 2 报告值逐一相同，确认 t37 声明"仅改 client.js"属实。

---

## 8. 判定与后续

**PASS**。

- t36 的唯一 high（TF-36-01）与 low（TF-36-02）均已修复，并且**用与上一轮相同的组件级探针**做了反向对照（上轮抛 TypeError → 本轮不抛、signal 为真 AbortSignal、旧请求被取消）。
- 前两轮已关闭的 6 项修复无回归；host 路由安全面与数据数字与上轮逐位一致。
- 剩余工作全部落在**环境侧**（重启 DSH 后的真实挂载与渲染、`docs/panel.png`），已在 §6 列为操作者复核清单；在本环境不具备该能力前，任何"面板已渲染正常"的表述都不成立。

**可选优化（不计缺陷）**：`load` 的 `signal instanceof AbortSignal` 分支目前是防御性死代码（唯一调用点是 `load()` 无参与 effect 内 `load()`），若保留建议注释说明"预留给未来需要外部 signal 的调用方，且此时 `activeRef` 应同步为该 signal 的 controller"；若确认不需要，可直接简化为始终使用内部 controller，使中止不变量只有一条路径。
