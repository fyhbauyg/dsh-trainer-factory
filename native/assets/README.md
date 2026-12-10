# native/assets — EXE 模板（方案 A）

这个目录放**构建期**产物：一个通用的、运行时读配置的训练器模板。生成 `.exe` 时只做两件事——
把模板**拷贝**成 `<stem>.exe`、把 spec 归一化结果写成同名 `<stem>.tfcfg`。运行期既不编译，
也不 spawn 任何外部进程（`test-native-products.mjs` 的 Z 项用打桩证明了这一点）。

## 文件

| 文件 | 作用 |
|------|------|
| `src/TrainerTemplateRuntime.cs` | 模板源码（C# 5，只用 kernel32/user32；**不含任何 spec 字符串**） |
| `build-template.ps1` | **仅构建期**：一次 csc 编译，打印 sha256 与编译器版本（ASCII-only，避免 PS 5.1 按 ANSI 读文件） |
| `trainer-template.exe` | 编译产物，入库 |
| `../generators/exe.js` | 生成期：写 `<out>/<stem>.tfcfg` + 拷贝模板 → `<out>/<stem>.exe` |

## 当前产物

```
size    = 34304 bytes
sha256  = 671606acd62ab9eea513e56bc65b5ab9055b8301ef03ffe9bd9c8479a61dfab5
csc     = Microsoft (R) C# Compiler version 14.8.10001.0  (.NET Framework 4.x)
built   = 2026-12-10
```

改了 `src/*.cs` 之后必须重跑 `build-template.ps1` 并更新上面的 sha256。

## 模板做了什么

启动 → 读同目录同名 `.tfcfg`（就是 `normalizeSpec()` 的 JSON）→ 按 `features[]` 执行：

- `source.type=pointer`：`base`（`Module.exe+0x…` 或 `0x…`）+ `pointer[]` 逐级解引用；
- `source.type=aob`：在目标进程内存里扫 `??` 通配模式，按 `aobResult` 做 rip-relative /
  call-target 换算（统一公式：`instrLen = 首个 ?? 下标 + 4`）；
- 按 `valueType` 写入（byte/2bytes/4bytes/8bytes/float/double），写前 `VirtualProtectEx`
  改成 RW，写完恢复原保护；
- 有 `lock=true` 的 feature → 常驻并按 `settings.lockPollMs` 反复写；
- 有 `hotkeyKeys` 的 feature → `RegisterHotKey`（Ctrl/Shift/Alt + 末键），`toggle` 翻启用状态、
  `set` 重写值；`WM_HOTKEY` 用 `PeekMessageW` 在常驻循环里处理。

一次性模式（无 lock、无热键）写完即退出，stdout 打一行 `{"ok":true,"mode":"once","applied":[…]}`，
e2e 就是靠这行 + 读回内存确认落写的。

## 已知边界

- 热键路径只做过**编译 + 注册调用**，没有交互式 e2e（自动化里没法按真键）；`lock` 的常驻循环同理由
  e2e 之外的场景覆盖。
- 与 python 版（`trainer-factory/generators/exe/`）**不追求 exe 字节相同**：等价口径是
  `.tfcfg` 与 `normalizeSpec()` 逐字节一致 + 行为对齐（写值落盘、模式一致）。
- 模板按 `Assembly.Location` 找配置：改 exe 文件名时 `.tfcfg` 必须同步改名。
