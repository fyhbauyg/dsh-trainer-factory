# `trainer-factory` 侧栏面板 — t33 代码侧修复复核报告（t35）

> **复核对象**：`dsh-trainer-factory` 当前字节（`client.js` 17 184 B / `index.js` 41 922 B / `package.json` 675 B）中 t33 的 5 项代码侧修复（对应 `docs/PANEL-REVIEW.md` 的 TF-32-01…TF-32-06）
> **复核方式**：**不重启宿主**——静态字节审计 + vm 沙箱执行真实 `client.js` + 真实 `index.js` 挂 `node:http` 打真实 HTTP
> **复核角色**：verifier-2（独立复核；本报告是本次唯一改动文件，未改 `client.js` / `index.js` / `package.json` / `locale/` / `trainer-factory/`）
> **时间**：2026-12-09 19:34–19:42（Asia/Shanghai）；Node v24.11.0；profile `desktop`

## 结论

**t33 的 5 项代码侧修复在当前字节上全部成立**（1 blocker + 1 medium + 3 low + 2 info 中可代码自证的部分），并且用两条独立通道复现：

- **vm 通道**：真实 `client.js` 登记 id = `@local/dsh-trainer-factory`（= 包名），生产面仅 `name/inject/apply`（`__dev` 默认不存在），`apply` 产出 `sidebar.panellist` + `main` 两条注册，locale en/zh 各 27 键且键集一致。
- **HTTP 通道**：真实 `index.js` 的 `/trainer-factory-state` → **200**，`artifacts.count = 12`、`depthLimit = 4`、`incomplete = false`，列表**包含** `build/out/probes/py/` 下两个 `.ct`；`POST` → **405**。

**两项交付限制（不作已生效声明）**：① 宿主重启前的 **live 挂载与明暗（light/dark）渲染**；② `docs/panel.png` 仍缺。二者交由操作者在重启 DSH 后复核。当前运行中的 DSH 仍是旧代次（`GET /trainer-factory-state` → **404**），故本报告**只证明字节与代码路径正确，不声称面板已在页面上生效**。

---

## 1. 被复核字节的指纹

| 文件 | 字节 | sha256（前 24） |
|---|---|---|
| `client.js` | 17 184 | `b0a47c8a9a479c59d71afb1c` |
| `index.js` | 41 922 | `69b57b3c4f4b2c40fe884ada` |
| `package.json` | 675 | `b11316d1249e89ecd2ccb150` |
| `cordis.patch.yml` | 94 | `e0691790c6043d793317b10e`（未参与本次修复） |
| `locale/en.json` | 469 | `c276fa39439d79fcd9bea2fb` |
| `locale/zh.json` | 416 | `cfe59ff9807159d4bfaeb38c` |
| `docs/DETAIL.md` | 17 188 | `8488bb795b771c95a0c041c5` |

## 2. 5 项修复逐条（对应 t32 的 TF-32-01…06）

| # | t32 finding | 要求 | 当前字节 | 判定 |
|---|---|---|---|---|
| 1 | **TF-32-01（blocker）**模块 id ≠ 包名 | 懒工厂 `id` 必须等于包名 | `client.js:15` `id: '@local/dsh-trainer-factory'`；`client.js:21` `PKG_NAME = '@local/dsh-trainer-factory'`（同时用于 `api.name`，`client.js:382`） | ✅ 成立 |
| 2 | **TF-32-02（medium）**不存在的 token `--dsw-alias-line-regular` 使边框退化 | 边框改真实主题 token | `client.js:117,133` `--dsw-alias-border-l1`、`:121,127` `--dsw-alias-border-l2`；全文 `--dsw-alias-line-regular` 命中 **0** 次；`rgba(` 命中 **0** 次（不再有字面量颜色兜底） | ✅ 成立 |
| 3 | **TF-32-03（medium）**artifacts 深度静默截断 | 深度上限/不完整标记 + 覆盖 `build/out/probes/py` | `index.js:35` `STATE_BOUNDS = { …, depth: 4 }`；`:976` `depthLimited`；`:989-992` 触限置位；`:1021` 返回 `depthLimit`；`:1023` `incomplete = depthLimited \|\| scanLimited` | ✅ 成立（HTTP 实测 count=12，见 §4） |
| 4 | **TF-32-04（low）**`dsh.client` 缺 `inject` | manifest 声明客户端注入 | `package.json` `dsh.client = { platform:"web", immediately:true, inject:["slots","locale"] }`；`client.js:24` `inject = ['slots','locale']`，两者字符串完全一致 | ✅ 成立 |
| 5a | **TF-32-05（low）**生产面暴露 `__test` | 测试钩子不得出现在生产模块面 | `client.js:381-385` `api = { name, inject, apply }`；`:390` 仅当 `window.__TRAINER_FACTORY_DEV__ === true` 才挂 `api.__dev`（`:391-400`） | ✅ 成立 |
| 5b | **TF-32-06（low）**`fetch` 无 `AbortController`，卸载后请求继续 | 卸载时中止请求 | `client.js:273` `new AbortController()`（能力探测）；`:275` 传入 `signal`；`:276-285` 的 effect 清理函数里 `mounted.current=false` + `controller.abort()`；`:266` 捕获 `AbortError` 时静默返回 | ✅ 成立 |

补充：`client.js` 现共 404 行（t31 时 379 行）。locale 字典 26 → **27** 键（en/zh 同步，见 §3）。

## 3. vm 通道：真实 `client.js` 执行结果

方式：`vm.createContext({ window: { __ModuleLoader__: { load(spec) {...} } }, fetch, AbortController, … })` → `vm.runInContext(client.js)` → `spec.factory(require('react'))` → 拿到模块对象后 `apply(stubCtx)`（`slots`/`locale`/`effect` 均为桩，只记录调用参数）。

```text
LOADER_ID @local/dsh-trainer-factory
PKG_NAME  @local/dsh-trainer-factory
ID_MATCHES_PKG true
PROD_API_KEYS apply,inject,name
PROD_HAS___DEV false
INJECT ["slots","locale"] | pkg dsh.client.inject ["slots","locale"] | MATCH true
DEV_HAS___DEV true | DEV_KEYS TrainerFactoryPanel,SpecRows,ArtifactRows,CheckBody,DICT,formatBytes,fill
SLOT_INJECT sidebar.panellist
SLOT_REGISTER {"name":"sidebar.panellist","id":"trainer-factory-panel","order":60,"label":"panel.title","component":"function"}
SLOT_INJECT main
SLOT_REGISTER {"name":"main","key":"trainer-factory-panel","locale":"trainerFactory","component":"function"}
LOCALE {"ns":"trainerFactory","langs":["en","zh"],"en":27,"zh":27,"parity":true}
EFFECTS ["trainer-factory: panel dictionaries"]
```

说明：`label` 显示为 `"panel.title"` 是因为桩 `ctx.locale.bind()` 直接回显键名（t31 用真实字典时返回 `"Trainer factory"`）；这不影响 id/order/组件的判定。`__dev` 的两态对照（默认无、置 `window.__TRAINER_FACTORY_DEV__ = true` 后有）证明测试钩子确实被守卫隔离。

**对照验收**：模块登记 id == 包名 ✔；`apply` 产出 `sidebar.panellist` 与 `main` ✔；locale en/zh 键集一致（27=27，排序后逐键相同）✔。

## 4. HTTP 通道：真实 `index.js` + 真实 `node:http`

方式：`import('…/index.js')` → `apply(ctx,{})`（ctx 提供 `tools.register`、`effect`、`inject(['webServer'], …)`）→ 捕获 `webServer.register({kind:'exact',path:'/trainer-factory-state',handler})` → 把 handler 挂到 `http.createServer` → `fetch` 打真实端口。

```text
ROUTE exact /trainer-factory-state
GET_STATUS 200 CT application/json; charset=utf-8 LEN 2527
ART_COUNT 12 | truncated false | depthLimit 4 | incomplete false | items 12
PROBES_ROWS [{"format":"ct","path":"trainer-factory/build/out/probes/py/valid-decimal-address.ct","bytes":4962,…},
             {"format":"ct","path":"trainer-factory/build/out/probes/py/mock.spec.ct","bytes":8501,…}]
SPECS {"count":2,"names":["mock-game.advanced.json","mock-game.sample.json"]}
CHECK {"verdict":"PASS","passed":19,"failed":0,"skipped":0,"sections":5}
POST_STATUS 405 ALLOW GET, HEAD
HEAD_STATUS 200
DISK_TOTAL 12 | ROUTE_COUNT 12
ROUTE_SET_MINUS_DISK []
DISK_MINUS_ROUTE []
```

磁盘枚举（`fs.readdirSync` 递归，扩展名 `.ct/.lua/.exe`）得到 12 个文件，与路由返回的 12 条**双向差集均为空**；其中两条正是 t31 报告 P-1 指出的 `build/out/probes/py/*.ct`（4962 B、8501 B），说明 `depth: 4` 已覆盖到该层（旧实现 `depth > 2` 时丢这两条）。`depthLimit:4` 与 `incomplete:false` 字段存在且语义正确（本工作区深度未触限、扫描未触 400 上限，故 `false`）。

**对照验收**：200 ✔；`count=12` ✔；含 `build/out/probes/py` 两个 `.ct` ✔；`depthLimit`/`incomplete` 存在 ✔；POST 405 ✔（`allow: GET, HEAD`）。

## 5. 语法与安装形态

```bash
node --check dsh-trainer-factory/client.js   # exit 0
node --check dsh-trainer-factory/index.js    # exit 0
```

安装视图 = 检出（`C:\Users\congge\.dsh\profiles\desktop\node_modules\@local\dsh-trainer-factory` 为 symlink，`realpath` = 检出目录）：

| 文件 | 安装视图 == 检出 | sha256（前 16） |
|---|---|---|
| `client.js` | ✅ `same_bytes=True` | `b0a47c8a9a479c59` |
| `index.js` | ✅ | `69b57b3c4f4b2c40` |
| `package.json` | ✅ | `b11316d1249e89ec` |
| `locale/en.json` | ✅ | `c276fa39439d79fc` |
| `locale/zh.json` | ✅ | `cfe59ff9807159d4` |

## 6. 交付限制（如实记录，不作已生效声明）

| # | 限制 | 现状证据 | 交由谁复核 |
|---|---|---|---|
| L-1 | **宿主重启前的 live 挂载与明暗渲染**：侧栏入口是否出现、面板三种卡片在 light/dark 下的实际观感、token 解析结果 | 运行中 DSH 仍是旧模块代次：`fetch http://127.0.0.1:16519/trainer-factory-state` → **404**（LEN 0）；Client inspect 通道在本会话多次 10 s 超时，无法读取 live slot 树；浏览器车道访问 DSH host 被策略拒绝（`WCU_POLICY_DENIED: this address belongs to the DSH host`） | 操作者重启 DSH 后目视复核 |
| L-2 | **`docs/panel.png`**：面板截图尚未产出 | `ls dsh-trainer-factory/docs/panel.png` → `No such file or directory`；`DETAIL.md:105` 已声明「not captured yet」 | 操作者重启并确认渲染后补图 |

**因此本报告不认定「面板已生效」**：可自证的是字节、注册参数、数据通路；不可自证的是挂载与视觉。

## 7. 未验证项

| # | 项 | 原因 |
|---|---|---|
| U-1 | live `GET /trainer-factory-state` 的 200 响应 | 需重启（L-1） |
| U-2 | `Slots.listSubTree` 中出现 `trainer-factory-panel` 实体 | Client inspect 超时（≥2 次 10 s） |
| U-3 | light/dark 主题下边框/背景 token 的实际解析色 | 无渲染面；`Theme.listTokens`（client provider）同样不可达 |
| U-4 | `--dsw-alias-bg-elevated` 是否存在于宿主主题 | 见 §8 O-1 |
| U-5 | 卸载时 slot/locale/route 清理是否执行 | 未卸载插件 |

## 8. 观察（不属本轮 5 项修复范围，供下一轮参考）

- **O-1（info）**`client.js` 用到的 5 个 token 中，`--dsw-alias-border-l1`、`--dsw-alias-border-l2`、`--dsw-alias-label-primary`、`--dsw-alias-bg-module-platform` 均能在已安装的其它插件 bundle 中检索到（`dshmarket/client/client.js`、`dsh-session-manager/lib/client.js`、`dsh-prompt-edit/lib/client.js` 等），可视为真实 token；`--dsw-alias-bg-elevated` 在 profile 的 `node_modules` 中未检索到（`grep -rl` 全量扫描 120 s 未命中，随即停止）。它带 `transparent` 兜底，最坏结果是卡片背景透明，不影响可读性。宿主主题定义在 `app.asar` 内，本会话无法读取，故**不做结论**，留待渲染复核时一并确认。
- **O-2（info）**`docs/DETAIL.md:74-76,233` 已按本轮事实更新（记录 `depthLimit:4`、`incomplete` 语义、以及「12 files found where the previous two-level walk stopped at 10」），与实测一致。

## 9. 复现步骤

```bash
# 1) 语法 + 指纹
node --check dsh-trainer-factory/client.js && node --check dsh-trainer-factory/index.js
python -c "import hashlib;print(hashlib.sha256(open('dsh-trainer-factory/client.js','rb').read()).hexdigest()[:24])"   # b0a47c8a9a479c59d71afb1c

# 2) vm 通道（脚本：%TEMP%\t35-client-harness.mjs）
#    vm.runInContext(client.js) → __ModuleLoader__.load → factory(require) → apply(stubCtx)
#    期望：LOADER_ID @local/dsh-trainer-factory / PROD_HAS___DEV false / 两条 SLOT_REGISTER / locale 27=27 parity true

# 3) HTTP 通道（脚本：%TEMP%\t35-host-harness.mjs）
#    import(index.js) → apply(ctx) → routeSpec.handler 挂 http.createServer → fetch
#    期望：GET 200 / ART_COUNT 12 / depthLimit 4 / incomplete false / PROBES_ROWS 2 条 / POST 405 / HEAD 200

# 4) 安装视图
python -c "import os;print(os.path.islink(os.path.expanduser('~/.dsh/profiles/desktop/node_modules/@local/dsh-trainer-factory')))"   # True

# 5) 重启 DSH 后（操作者）应复核 L-1 / L-2：
#    - 侧栏出现 “Trainer factory”，面板显示 2 specs / 12 artifacts / PASS 19-0-0
#    - GET /trainer-factory-state → 200
#    - light 与 dark 两套主题下目视边框/背景
#    - 补 docs/panel.png
```

## 附：本次未改动的文件（复核前后一致）

```
b0a47c8a9a479c59…  17184  client.js
69b57b3c4f4b2c40…  41922  index.js
b11316d1249e89ec…    675  package.json
e0691790c6043d79…     94  cordis.patch.yml
c276fa39439d79fc…    469  locale/en.json
cfe59ff9807159d4…    416  locale/zh.json
8488bb795b771c95…  17188  docs/DETAIL.md
```
