# trainer-factory 侧栏面板验证报告（t31）

> **验证对象**：`dsh-trainer-factory` 1.1.0 的 Client 半（`client.js`，侧栏面板 + `main` 页）与 Host 半新增的只读路由 `GET /trainer-factory-state`（t30 产出）
> **验证角色**：verifier-2（独立验证；本报告是本次验证**唯一**改动文件，未改 `client.js` / `index.js` / `package.json` / `cordis.patch.yml` / `locale/` / `trainer-factory/`）
> **时间**：2026-12-09 19:19–19:26（Asia/Shanghai）
> **环境**：workspace `C:\Users\congge\Documents\dsh`；DSH profile `desktop`；Node v24.11.0；DSH Web GUI `http://127.0.0.1:16519`（PID 11996）；安装形态 symlink → 检出目录（`islink=True`，`realpath=C:\Users\congge\Documents\dsh\dsh-trainer-factory`）

## 结论

**实现层（静态 + 进程内 harness）全部通过**：两半语法 0 错、清单字段齐全、Client 注册出明确的 slot（`sidebar.panellist` id `trainer-factory-panel` order 60 与 `main` key 同 id）、路由以真实 HTTP 200 返回工作区真实数据、面板数据与磁盘逐项一致、既有工具无回归。

**运行态未加载新模块代次**：正在运行的 DSH 仍服务旧代次 —— live `GET /trainer-factory-state` = **404**、live 工具 schema 仍是修复前描述、Client 半未注册（`Slots.listSubTree` 两次 10s 超时）。因此**用户当前在侧栏看不到该面板，需重启 DSH**（依赖结果 t30 与 `DETAIL.md:214` 已如实声明，本报告独立复现）。渲染层未验证（浏览器车道被策略拒绝）。

---

## 1. 语法与清单（验收 1）

```bash
node --check dsh-trainer-factory/client.js   # exit 0
node --check dsh-trainer-factory/index.js    # exit 0
```

`package.json`（638 B，sha256 `0d3a01ad63994b17…`）：

```json
{ "name":"@local/dsh-trainer-factory", "version":"1.1.0", "type":"module",
  "exports": { ".":"./index.js", "./client":"./client.js",
               "./locale/*.json":"./locale/*.json", "./icon":"./icon.svg" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" },
           "client": { "platform": "web", "immediately": true } },
  "files": ["index.js","client.js","cordis.patch.yml","locale/*.json","docs","icon.svg"] }
```

| 检查项 | 结果 |
|---|---|
| `dsh.client.platform="web"` + `immediately:true` | 存在（Host-only → 双半 bundle 的必要声明） |
| `exports["./client"]` | `./client.js` ✔ |
| `files` 含 `client.js` | ✔（另含 patch、locale、docs、icon、index.js） |
| 无 `dependencies` / `scripts` | ✔（仍是无构建步骤的 bundle） |
| `cordis.patch.yml` | 94 B，sha256 `e0691790c6043d79…`，`config: {}`（未因面板改动而变） |

---

## 2. 插槽注册（验收 2）

**Client inspect 通道不可用（如实记录）**：

```
cordis_inspect_query { platform:"client", provider:"Slots", method:"listSubTree", input:{root:"sidebar.panellist"} }
→ Error: Slots.listSubTree: Client inspect query timed out after 10000ms. Open or reconnect the Harness page, then retry.
cordis_inspect_query { platform:"client", provider:"Slots", method:"listSubTree", input:{} }
→ 同上（第二次，10 000 ms 超时）
```

两次超时即停止（不反复重试）。改用**等价取证**：在 vm 沙箱里真实执行 `client.js`（它调用 `window.__ModuleLoader__.load({id, factory})`），用 stub `require('react')` 取回模块对象，再以 stub `ctx`（`slots` / `locale` / `effect`）执行 `apply`，捕获真实注册参数：

```text
MODULE id = dsh-trainer-factory | factory = function
EXPORTS __test,apply,inject,name | inject ["slots","locale"] | name dsh-trainer-factory
EFFECTS ["trainer-factory: panel dictionaries"]
LOCALE_REGISTRATIONS [{"ns":"trainerFactory","langs":["en","zh"],"keys":26}]
SLOT_INJECT sidebar.panellist
SLOT_REGISTER {"name":"sidebar.panellist","id":"trainer-factory-panel","order":60,
               "label":"Trainer factory","component":"function"}
SLOT_INJECT main
SLOT_REGISTER {"name":"main","key":"trainer-factory-panel","locale":"trainerFactory",
               "component":"function"}
DICT_LANGS en,zh | en keys 26 | zh keys 26
DICT_KEY_PARITY true
formatBytes 0 B 1023 B 1.0 KB 34.0 KB 159.5 KB
```

对应源码位置：`client.js:348-353`（`sidebar.panellist`，`ctx.slots.inject` + `ctx.slots.register({id, order:60, label})` + 图标组件）、`client.js:355-360`（`main`，`key` 与面板 id 相同、`locale:NS`）、`client.js:339-342`（locale 双语言经 `ctx.effect` 注册，可随卸载清理）、`client.js:23`（`inject = ['slots','locale']`）。

**判定**：注册**代码真实存在且参数可复现**（slot id、order、label、key、locale、组件类型均记录在案）。但**运行中的页面是否真的挂载**未验证——Client 半与 slot 只有在 DSH 重启并加载新代次后才会出现（见 §5）。

---

## 3. Host 数据接口（验收 4）

### 3.1 实现路径

`index.js:1083-1119` `registerStateRoute`：`ctx.inject(['webServer'], scope => …)` → `server.register({ kind:'exact', path:'/trainer-factory-state', handler })`，返回 disposer 并挂到 `ctx.effect`。`index.js:1062-1080` `handleStateRequest`：非 GET/HEAD → `405` + `allow: GET, HEAD`；正常 → `200` + `application/json; charset=utf-8` + `cache-control: no-store`；异常吞掉并回 `{ok:false,error}`。

### 3.2 实测（真实 HTTP 往返）

用 harness 载入**真实 `index.js`**（`apply(ctx,{})`，ctx 提供 `webServer.register` 桩），把捕获到的 handler 挂到一个真实的 `node:http` server，再用 `fetch` 打它：

```text
ROUTE exact /trainer-factory-state function
GET_STATUS 200 CT application/json; charset=utf-8 CC no-store LEN 2227 MS 29
TOP_KEYS ok,generatedAt,workspace,engineDir,enginePresent,specs,artifacts,check
POST_STATUS 405 ALLOW GET, HEAD
HEAD_STATUS 200 BODY_LEN 0
```

响应结构（截断）：

```json
{ "ok": true,
  "generatedAt": "2026-12-09T11:20:10.907Z",
  "workspace": "C:\\Users\\congge\\Documents\\dsh",
  "engineDir": "C:\\Users\\congge\\Documents\\dsh\\trainer-factory",
  "enginePresent": true,
  "specs": { "dir": "trainer-factory/specs", "count": 2, "truncated": false, "items": [ … ] },
  "artifacts": { "count": 10, "truncated": false, "items": [ { "format":"exe",
      "path":"trainer-factory/build/out/MockGameTrainer.exe", "bytes":33280,
      "modifiedAt":"2026-12-09T11:12:56.427Z" }, … ] },
  "check": { "path":"trainer-factory/build/check-report.txt", "present":true, "bytes":2273,
             "verdict":"PASS", "passed":19, "failed":0, "skipped":0,
             "sections":[ "0 Spec 校验与生成", "1 Lua 语法 (luaparser)", "2 ct XML 结构 (tech-notes §2)",
                          "3 CE API 交叉核对 (celua.txt)", "4 进制归一化 (t19 方案 A / X-1-1)" ] } }
```

### 3.3 运行中 DSH 的同一路径：404（必须如实记录）

```bash
node -e "fetch('http://127.0.0.1:16519/trainer-factory-state')…"
→ LIVE_STATUS 404   LIVE_BODY_LEN 0
```

`16519` 的监听者为 DSH 主进程（`netstat` → PID 11996，`DeepSeek Harness.exe`），即当前 GUI 用的就是这台 server；路由不存在是因为**运行中的进程仍是旧模块代次**（见 §5 的独立证据）。这不属于实现缺陷，但用户重启前拿不到数据。

---

## 4. 面板数据与磁盘一致（验收 3）

### 4.1 specs（路由 vs 磁盘）

| spec | 路由 groups/features/trainerName | 磁盘（解析 JSON） | 一致 |
|---|---|---|---|
| `mock-game.advanced.json` | 3 / 6 / `MockGame Advanced Trainer` | 3 / 6 / 同 | ✔ |
| `mock-game.sample.json` | 2 / 5 / `MockGame Trainer` | 2 / 5 / 同 | ✔ |

目录名集合比对：`route specs == sorted(os.listdir('trainer-factory/specs'))` → `True`；`count=2` = 磁盘 2 个 `.json`。

### 4.2 artifacts（路由 bytes/modifiedAt vs `os.stat`）

| # | 路径 | 路由 bytes | 磁盘 bytes | mtime |
|---|---|---|---|---|
| 1 | `trainer-factory/build/out/MockGameTrainer.exe` | 33280 | 33280 | ✔（±1 s） |
| 2 | `trainer-factory/build/out/MockGame.exe` | 163328 | 163328 | ✔ |
| 3 | `trainer-factory/build/mock-game.sample.lua` | 11879 | 11879 | ✔ |
| 4 | `trainer-factory/build/mock-game.sample.ct` | 7901 | 7901 | ✔ |
| 5 | `trainer-factory/build/mock-game.advanced.lua` | 12436 | 12436 | ✔ |
| 6 | `trainer-factory/build/mock-game.advanced.ct` | 8703 | 8703 | ✔ |
| 7 | `trainer-factory/build/mock-game.sample.exe` | 34816 | 34816 | ✔ |
| 8 | `trainer-factory/build/t23-out/t23-skeleton.exe` | 34304 | 34304 | ✔ |
| 9 | `trainer-factory/build/t23-out/t23-skeleton.lua` | 11069 | 11069 | ✔ |
| 10 | `trainer-factory/build/t23-out/t23-skeleton.ct` | 6250 | 6250 | ✔ |

10/10 行 `bytes` 与 `mtime` 全对；但**磁盘实有 12 个 `.ct/.lua/.exe`**，缺的 2 个是：

```
OUT 8501  trainer-factory/build/out/probes/py/mock.spec.ct
OUT 4962  trainer-factory/build/out/probes/py/valid-decimal-address.ct
```

原因在 `index.js:976-1008`：`walk(dir, depth)` 在 `depth > 2` 时直接返回（`build`=0 → `build/out`=1 → `build/out/probes`=2 → `build/out/probes/py`=3 被丢弃），而 `truncated` 只反映 `STATE_BOUNDS.artifacts`(30) 的截断，不含「深度遗漏」。见 §7 P-1。

### 4.3 check 摘要（路由 vs 报告文件）

| 字段 | 路由 | `trainer-factory/build/check-report.txt`（正则解析） |
|---|---|---|
| bytes | 2273 | 2273（`os.path.getsize`） |
| verdict | `PASS` | `结果: PASS — 19 项通过 / 0 项失败 / 0 项跳过` |
| passed/failed/skipped | 19 / 0 / 0 | 19 / 0 / 0 |
| sections | 5 项（`0 Spec 校验与生成` … `4 进制归一化`） | `^\[…\]` 命中同一 5 项 |

**结论**：面板三块数据**逐字段来自磁盘/报告**，`client.js` 自身不造数据（`client.js:243` 唯一的 `fetch(STATE_ROUTE)`；无 `setInterval`/`localStorage`/写请求，仅一个 `React.useEffect` 首次加载 + Refresh 按钮重取）。

---

## 5. 运行态：HMR 与重启（验收 5）

| 证据 | 观测 | 含义 |
|---|---|---|
| `fetch http://127.0.0.1:16519/trainer-factory-state` | **404** | 运行中进程没有该路由（新 `index.js` 未加载） |
| `cordis_inspect_query{host,Tool.listTools}` 落盘 515 665 B，`grep trainer_factory` 命中；其参数描述**没有** `Used by …`，`"Used by"` 全文出现 0 次 | 旧代次 schema | 运行中仍是 t28 修复前的定义 |
| live `trainer_factory{action:template}` 的 `notes[0]` 仍为 `python trainer-factory/mock/mock.c --print-rvas` | 旧代次行为（t28 已改为 `build/out/MockGame.exe --print-rvas`） | 同上 |
| `cordis_inspect_query{client,Slots.listSubTree}` | 两次 10 s 超时 | Client 半未挂载/页面未连 |

**判定**：`dsh.client` 与 `client.js` 是新增文件、`index.js` 也新增了路由，属于「替换已安装包的模块代次」，按 `host-plugin.md:75` 必须**重启 DSH** 才会加载；本次**未**通过 HMR 即时生效。重启后需要重新复验的项列在 §6。

---

## 6. 工具无回归（验收 6）

live 调用（经已注册工具，非直连）：

```json
trainer_factory { "action":"template", "trainerName":"Regression Check", "processName":"MockGame.exe" }
→ { "status":"ok", "action":"template", "exitCode":0,
    "spec": { "trainerName":"Regression Check", "processName":"MockGame.exe", "groups":1, "features":3 },
    "template":"{ … }", "truncated":false, "notes":[…], "next":"Fill the skeleton, then call action=generate." }
```

`status:"ok"`、`exitCode:0`、1 组 3 功能、骨架可解析 → **无回归**。注意该结果来自**旧代次**代码（见 §5），所以它证明的是「工具仍可用」，不证明 t28 修复已生效；重启后应再跑一次 `template` 与 `check` 复核新 schema/新 notes。

---

## 7. 未验证项

| # | 项 | 原因 |
|---|---|---|
| U-1 | 侧栏入口与面板**渲染后**的实际视觉（图标、标题、三块卡片、中英切换、主题跟随） | 浏览器车道打开 `http://127.0.0.1:16519` 被策略拒绝（`WCU_POLICY_DENIED: this address belongs to the DSH host`，t23/t30 同结论）；且页面尚未加载新代次 |
| U-2 | 重启后 slot 的真实挂载与 `main` 页导航 | 需重启 DSH（会中断当前会话），本次不做 |
| U-3 | 重启后 `GET /trainer-factory-state` 在 live server 上的 200 响应 | 同上 |
| U-4 | 卸载/停用时 slot、locale、route 的清理是否执行 | 未卸载插件 |
| U-5 | `sections` 超过 16 条时的截断（`STATE_BOUNDS.sections`） | 现网只有 5 节，无该场景 |
| U-6 | 面板在 Client inspect 可用时的 slot 树（`Slots.listSubTree`） | 查询两次超时 |

---

## 8. 发现（交评审/修复流程；本报告只记录，未改源码）

| ID | 严重度 | 问题 | 证据 | 建议 |
|---|---|---|---|---|
| P-1 | low | **artifacts 深度上限静默丢失**：`walk` 在 `depth > 2` 时返回，`build/out/probes/py/*.ct` 两文件不在结果里；`count=10` 而磁盘 12，`truncated:false` 不反映深度遗漏。DETAIL 只写「under `trainer-factory/build`」，读者会当成全部 | §4.2；`index.js:976-1008`；`DETAIL.md:71-74` | 要么去掉深度上限（已有 `scanned` 400 上限兜底），要么把深度遗漏计入响应（如 `depthSkipped`/`omitted` 计数）并在 DETAIL 写明遍历范围 |
| P-2 | info | **运行态未加载新代次**：live 路由 404、live 工具 schema/notes 为旧代、Client 半未注册 —— 用户重启前看不到面板 | §3.3、§5 | 非实现缺陷；`DETAIL.md:214` 已声明。交付说明里应明确「需重启 DSH 一次」 |
| P-3 | info | 渲染层未验证（浏览器车道被 policy 拒绝 + Client inspect 超时） | U-1/U-6 | 重启后人工在侧栏确认；`docs/panel.png` 仍未捕获（`DETAIL.md:90` 已如实说明，文件确实不存在） |

数据侧另有两点**符合预期、无问题**：`specs.count=2` 与磁盘一致；check 摘要的 2273 B / PASS / 19-0-0 / 5 节与报告文件逐项相同。

---

## 9. 可复现步骤

```bash
# 1) 语法
node --check dsh-trainer-factory/client.js && node --check dsh-trainer-factory/index.js

# 2) 清单
node -e "const p=require('./dsh-trainer-factory/package.json');console.log(p.exports['./client'],p.dsh.client, p.files)"

# 3) Host 路由（真实 HTTP，需 harness：载入 index.js → apply(ctx) → 捕获 webServer.register → 挂到 node:http）
#    harness 脚本：%TEMP%\t31-host-harness.mjs（结果：GET 200 / POST 405 / HEAD 200，8 个顶层键见 §3.2）

# 4) Client 注册（vm 沙箱执行 client.js → __ModuleLoader__.load → factory(require) → apply(stubCtx)）
#    harness 脚本：%TEMP%\t31-client-harness.mjs（结果见 §2）

# 5) 运行中 DSH 的现状（重启前）
node -e "fetch('http://127.0.0.1:16519/trainer-factory-state').then(r=>console.log(r.status))"   # → 404

# 6) 重启 DSH 后应复验
#    - 侧栏出现 “Trainer factory”，面板三块数据与本文件 §4 表一致
#    - GET /trainer-factory-state → 200
#    - trainer_factory{action=template} 的 notes 变为 build/out/MockGame.exe --print-rvas，schema 含 “Used by …”
#    - cordis_inspect_query{client,Slots.listSubTree,root:"sidebar.panellist"} 出现 trainer-factory-panel
```

## 附：本次未改动的源码哈希（评审/回溯用）

```
a8bb355d75065d399a670308…  16176  client.js
02b22c9968f62927b349dcb1…  41488  index.js
0d3a01ad63994b1744a5b868…    638  package.json
e0691790c6043d793317b10e…     94  cordis.patch.yml
c276fa39439d79fcd9bea2fb…    469  locale/en.json
cfe59ff9807159d4bfaeb38c…    416  locale/zh.json
7d9800e8909b0807229c22a0…  15348  docs/DETAIL.md
```
