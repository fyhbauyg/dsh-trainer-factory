# lock / hook / reapply —— 原生内核第七阶段（CE 三大能力的原生等价物）

本文件记录 2026-12-10 新增到原生内核的三个动作，以及它们的**真机验收依据**：
CE 官方教程第 8 关（多级指针）、第 9 关（注入++）、`gtutorial-x86_64.exe` 三关全部实测通过。
设计原则不变：纯 Node、零 python、零外部进程（`child_process` 在本模块路径上是硬禁止，测试里会打桩断言）。

| 动作 | 对应 CE 里的东西 | 模块 |
|---|---|---|
| `lock` | 地址列表里的「指针路径 + frozen」 | `native/chainlock.js` |
| `hook` | Auto Assemble 的 `alloc/newmem` + `aobscanmodule` + 条件跳 | `native/entryhook.js` |
| `reapply` | 「Automatically attach + run script on process open」 | `native/reapply.js` |

---

## 1. `lock` —— 链跟随锁

### 为什么不能只锁叶子地址（第 8 关的真实教训）

第 8 关的按键分工是反直觉的：

- 「改变数值」只把叶子上的随机值换掉，**不会**开过关节奏；
- 「改变指针」先调 `FUN_10004aae0` 重建整条指针链（叶子从 `0x153e1b8` 搬到 `0x153e118`），
  然后进入 3×`Sleep(1000)` 的阻塞倒计时，倒计时结束才执行
  `if (*(int*)(p4+0x18) == 5000) 使能(下一步)`。

也就是说：**判定发生在链重建之后**。只锁旧叶子的话，锁的是一个已经没人读的地址，
判定时刻读到的仍是随机值；必须在倒计时窗口内跟随重解析。实测正是靠这条才通过。

### 语义

```
root(静态) → +off0 → (deref) → +off1 → (deref) → … → +offN   // 前向行走，最后一项含字段偏移
```

- 每一 tick 从 `root` 重新解析；叶子搬家记入 `relocations[{from,to,tick}]`；
- 解析到不可读地址（中间某级为 0）→ 记 `failedResolves` 并**跳过这一 tick**，
  绝不拿上一 tick 的叶子去写（`resolveOnce` 会额外做一次可读性探测）；
- 每次写入后回读校验，不一致记 `verifyMismatch`（目标自己在写同一格时会出现）。

### 参数

| 参数 | 说明 |
|---|---|
| `pid` / `process` | 目标进程 |
| `root` | 静态根，`0x100346CA0` 或 `Module+0x346CA0` |
| `offsets` | 前向行走偏移数组，如 `[0x0,0x10,0x18,0x0]`（也接受 `"0x10,0x18"` 文本） |
| `value` / `valueType` | 锁定值与宽度（`1byte/2bytes/4bytes/8bytes/float/double`） |
| `intervalMs` | 写间隔，默认 5 |
| `durationMs` | 持续时长，默认 1000 |
| `maxWrites` | 写满多少条就停 |

返回 `lock: { writes, failedResolves, verifyMismatch, relocations, finalAddress, finalValue, ticks }`。

### 真机复现（第 8 关）

```js
trainer_factory({
  action: 'lock', process: 'Tutorial-x86_64.exe',
  root: '0x100346CA0', offsets: [0x0, 0x10, 0x18, 0x0],   // 末级 +0x18 由 offsets 最后一项给出
  value: 5000, valueType: '4bytes', intervalMs: 5, durationMs: 8000,
})
// 实测：relocations 记录 0x153E1B8 → 0x153E118 一次，finalValue=5000，下一步按钮由灰变亮
```

---

## 2. `hook` —— 函数入口注入（条件桩 + code cave）

### 那个害我崩过一次的字节错位（第 9 关）

`FUN_10004bb70(rcx=player, edx=damage)` 是四个单位共用的扣血例程。入口 13 字节是：

```
55 | 48 89 e5 | 48 8d 64 24 a0 | 48 89 5d c0      // push rbp / mov rbp,rsp / lea rsp,[rsp-0x60] / mov [rbp-0x40],rbx
```

下一条指令 `48 89 75 C8` 从 **+13** 开始。第一次实现时我把"回放段"写成了 **14 字节**
（多抄了 +13 处那个 `48`），跳回点却仍然是 +13，于是实际执行成了 `48 48 B8 …` ——
多出来的 REX 前缀让目标进程直接抛 `Access violation. Press OK to ignore and risk data corruption.`

因此本模块把这条做成**构造期硬断言**：

```js
if (replayed !== covered) throw new HookError(E_HOOK_LENGTH_MISMATCH, ...)
```

并且 `applyHook()` 打补丁前会先回读入口字节，与调用方给的 `prologue` 逐字节比对
（不一致 → `E_HOOK_VERIFY_FAILED`，防止打到别的函数上），打完再 `verifyHook()` 回读核对。

### 生成的机器码结构（x64）

入口（长度 = `prologue` 长度，最少 12，多余位补 `0x90`）：

```
48 B8 <cave:imm64> FF E0  90…      ; mov rax, cave / jmp rax / nop 填充
```

代码洞：

```
81 B9 <off32> <imm32>              ; cmp dword [rcx+off], imm32     （condition.kind=dword）
0F 85 <rel32>                      ; jne → 回放分支（不匹配就走原逻辑）
C7 81 <off32> <imm32>              ; mov dword [rcx+off], imm32     （onMatch.writes，可多条）
C3                                 ; ret                             （命中即返回）
<prologue 原样 N 字节>              ; 回放段：N 必须等于入口覆盖长度
48 B8 <entry+N:imm64> FF E0        ; jmp 回原函数 +N 处
```

约束（全部显式报错，不静默降级）：

- 只支持 x64、只支持 `rcx` 作为"第 1 参数对象"寄存器；
- `prologue` ≥ 12 字节且必须**自己保证**落在整指令边界（本模块不做指令解码）；
- `writes` 支持 `size` ∈ {1,4,8}；`size=8` 的立即数是 int32 符号扩展；
- `hookOp` 支持 `apply` / `verify`（需带 `cave`）/ `revert`。

### 真机复现（第 9 关）

```js
trainer_factory({
  action: 'hook', process: 'Tutorial-x86_64.exe',
  entry: 'Tutorial-x86_64.exe+0x4BB70',
  prologue: '554889E5488D6424A048895DC0',        // 13 字节
  condition: '{"kind":"dword","offset":20,"equals":1}',  // player+0x14 == team 1（我方）
  writes: '[]',                                   // 命中即 ret，不做任何写
})
// 实测：Dave/Eric 攻击自己 100 → 100（免疫）；HAL/KITT 攻击 500 → 499 → 498（原逻辑照常）
// revert 后入口字节回到 554889E5488D6424A048895DC0
```

---

## 3. `reapply` —— 进程换代后自动重打

第 9 关点「重新启动游戏并自动执行」时，教程主进程会退出并拉起**新的** `gtutorial-x86_64.exe`：
打在旧进程 `.text` 上的入口补丁随进程消失。CE 里这件事由 CE 自己做（auto attach + run script on open），
没有 CE 时必须自己盯 PID 换代。

语义：

- `imageName` 大小写不敏感匹配；只对**没见过的 pid** apply（`skipPid` 可排除当前 pid）；
- `apply` 抛错不会终止 watch，错误进 `events[{kind:'apply-error',code,message}]` 与 `warnings`；
- `maxApplies` 控制重放几代；`timeoutMs` 到期返回 `E_REAPPLY_TIMEOUT`；
- 一次调用里可以同时重打 `hook`（给了 `entry`+`prologue`）与重起 `lock`（给了 `root`+`offsets`+`value`）。

```js
trainer_factory({
  action: 'reapply', imageName: 'gtutorial-x86_64.exe',
  entry: 'gtutorial-x86_64.exe+0x4BB70', prologue: '554889E5488D6424A048895DC0',
  condition: '{"kind":"dword","offset":20,"equals":1}',
  timeoutMs: 60000, pollMs: 300, maxApplies: 1,
})
```

---

## 4. 验收

| 套件 | 结果 |
|---|---|
| `native/test-native-lock-hook.mjs`（新增） | **38 passed / 0 failed** |
| `native/test-native-core.mjs` | 37 passed / 0 failed（未回归） |
| `native/test-native-products.mjs` | 36 passed / 0 failed（未回归） |
| `test-native-writer.mjs` | 121 passed / 0 failed（未回归，需 MockGame.exe） |
| `node --check index.js` | OK |
| **真进程** `hook` apply→verify→revert（notepad.exe 的 0xCC 填充区） | PASS，还原字节 `CCCC…` |
| **真进程** `lock`（在 notepad.exe 里造 4 段链后锁 5000） | PASS，writes=20 / finalValue=5000 / 叶子回读 5000 / spawnCount=0 |
| 真进程负向：入口不可读 | `E_HOOK_WRITE_DENIED`（拒绝盲打，未写内存） |
| 真进程负向：`reapply` 等不到进程 | `400ms 内没有等到新的 … 进程` |

新增测试覆盖：链搬家跟随、断链跳 tick（不写空指针）、首 tick 参数错直接抛、
`encodeValue/decodeValue` 往返、钩子长度硬断言、prologue 过短拒绝、代码洞字节结构
（`cmp/jne/writes/ret/回放/jmp back`）、apply→verify→revert 全链路、入口字节不符拒绝盲打、
进程换代只打新 pid、apply 失败可观测、超时语义、以及**全程零 `child_process`**。

## 5. 仍然诚实的缺口

- `hook` 不做指令解码，`prologue` 的整指令边界由调用方负责（用 IG5/反汇编确认后传入）；
- 只支持 x64 + `rcx` 首参对象，未覆盖 x86（CE 教程 i386 版）与 thiscall 以外的约定；
- `reapply` 靠轮询 `Toolhelp32` 发现换代，不是事件驱动（窗口期内若进程秒退会错过）；
- 二者都没有"目标进程反调试/自校验"对抗：第 9 关的 `FUN_10003bc80` 会把任何 `.text` 改动
  标成 `Integrity check error`（不影响功能，但目标自己会知道）。

---

## 6. 训练器 EXE 运行时（2026-12-10 晚，用户反馈后重做）

用户实测反馈两条：**①生成的是黑窗口；②一跑游戏就崩**。两条都成立，根因与修复如下。

### 6.1 黑窗口 → WinForms 修改器窗口

原模板用 `/target:exe` 编译，是控制台程序。现改为 `/target:winexe` + WinForms，布局对齐风灵月影式修改器：

| 区域 | 内容 |
|---|---|
| 标题 | `《<游戏进程名去掉.exe>》 <N> 项修改器` |
| 右上 | `简体 / 繁体 / English / ✕` |
| 表头 | `快捷键 ｜ 功能列表` |
| 行 | `数字键 1  ● 无限生命（锁定 5000）` —— `●` 开 / `○` 关 |
| 底部 | `游戏进程名: X.exe    进程ID: n`、`END 取消全部`、状态行、生成说明 |

- 热键只认 spec 里声明的 `hotkey`（`1`/`2`…），不再自动分配；
- `END` 取消全部；`--pid <n>` 强制指定进程；`--headless` 走无界面 JSON 模式；
- **既没有 `lock` 也没有 `hotkey` 的 spec 会自动走一次性写入后退出**（不常驻，保持旧语义）；
- 诊断写入同目录 `<stem>.log`（窗口程序没有 stdout）。

### 6.2 游戏崩溃 → 写入前确认 + 去抖

原锁循环每 tick 重解析后**直接写**。目标正在重建指针链时（CE 教程第 8 关「改变指针」就是拆链重建），
中间某一级可能还是非零垃圾值 → 把 5000 写到无关结构里 → 目标进程崩溃。

现在的三道闸：

1. `Target.SafeWrite()`：写前先 `ReadProcessMemory` 同宽度读一遍，读不到就跳过；
2. `Engine.Resolve()`：任一跳解出 `0` 直接抛「链中断」，不继续往下走；
3. 去抖：新地址要**连续两次**解出一致才认（`streak >= 2`），链重建的中间态一律跳过。

真机验证（notepad 里造 4 段链，GUI 版训练器 + `--pid`）：

```
leaf before      = 5000
--- 中间级指针 -> 野地址 0x10（模拟链重建中的垃圾值）
leaf during mess = 5000          ← 没有被写坏
--- 恢复
leaf after       = 5000
log: resolve-skip hp: ReadProcessMemory 失败 @0x10  ×N
进程存活 = 1                      ← 不退出、不崩
```

### 6.3 仍然诚实的地方

- `繁体` 按钮目前只是回到简体（没做繁体文案）；
- 功能名/描述仍只显示中文（`English` 只切界面文案与单位）；
- 热键冲突（别的修改器已占用 `数字键 1`）只记日志，界面不提示；
- GUI 版没有在 CE 教程第 8 关做完整过关复测（当时教程停在步骤 2，链为空 → 功能会如实置灰）。

---

## 7. 多关卡训练器：关卡闸门 + 代码补丁（2026-12-10 深夜）

### 7.1 关卡闸门 gateWindow（已实测）

多关卡 spec 里每个 feature 可写 `gateWindow`（窗口标题子串）。运行期每次写入前用
`EnumWindows` 找目标进程里是否有该标题的可见窗口；没有就跳过并记 `gate-skip`。

这解决了「换关后上一关的对象还没释放，训练器继续往里写」的问题。实测（在第 2 关运行五关 spec）：

```
gate-skip step3-health (不在 步骤 3)
gate-skip step4-health (不在 步骤 4)
gate-skip step4-ammo  (不在 步骤 4)
gate-skip step8-health (不在 步骤 8)
debounce step2-health @ 0x1521560      ← 只有本关生效
leaf 0x1521560 value 1000              ← 锁住
```

### 7.2 代码补丁 patchAddress / patchBytes / patchOriginal（已进运行时）

等价 CE 的「替换成空指令」：写前用 `patchOriginal` 校验实际字节，不匹配就拒绝并记
`patch-mismatch`（绝不盲写）；关闭窗口时自动还原。

另提供 `patchAob` + `patchAobOffset`：地址每次进关会变时先扫模式再打。

### 7.3 第 5 关实测与一个重要发现

手工验证过：把 `Tutorial-x86_64.exe+0x495D8` 的 `89 10`（`mov [rax],edx`）改成 `90 90`，
点「改变数值」后「下一步」立刻变亮 —— 第 5 关属于**代码补丁型**，锁值无效。

但该地址**每次进关都会变**：

```
第 A 次进关：0x1000495D8 = 89 10 90 90 45 F0 48 8B   ← 可打
第 B 次进关：0x1000495D8 = 00 00 00 00 45 F0 48 8B   ← 同一 RVA 已不是那条指令
```

结论：第 5/7/9 关必须走 `patchAob`（运行时扫描 + 校验），不能写死 RVA。
当前 spec 先只保留已验证的四关；这三关待 AOB 模式采集完成后再加入。

### 7.4 第 6 关（已进 spec，已用出厂的 EXE 实测）

`root=Tutorial-x86_64.exe+0x346C70` → 解引用 → 值就在 `+0`。点「改变指针」时槽位会指向新对象，
训练器每 tick 重解析即可跟住。实测：连点 3 次「改变指针」，第 3 次「下一步」变亮。

```
debounce step6-value @ 0x1551480
click 1: 下一步=False
click 2: 下一步=False
click 3: 下一步=True
```

### 7.5 第 5/7/9 关的真实障碍（证据）

第 5 关的写入指令**每个进程都不一样**：

| 进程 | 值地址 | 写指令锚点 | 该地址的实际字节 |
|---|---|---|---|
| A | 0x14719D0 | rip 0x1000495DA | `89 10 90 90 45 F0 48 8B` |
| B | 0x140FD0 | rip 0x1000495DA | `89 10 48 8B 45 F0 48 8B` |
| C | — | AOB `8B 55 E8 89 10 …` | 未命中 |

同一 RVA 的指令字节在两个进程里已经不同，用唯一 AOB `8B 55 E8 89 10 48 8B 45 F0 48 8B`
在进程 C 上直接未命中。所以「写死地址」和「写死模式」都不成立，必须按进程实例重新定位。

下一步只有两条路：
1. 以「值地址」为起点实时抓写指令（需要调试器/硬件断点）→ EXE 内要内嵌一个小型调试循环；
2. 直接改判定：找到启用「下一步」的那段比较逻辑并 patch 它（与教程意图不同，但稳定）。
