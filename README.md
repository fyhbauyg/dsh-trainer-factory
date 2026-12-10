# dsh-trainer-factory

A DeepSeek Harness (DSH) plugin that generates **Cheat Engine trainer artifacts** — `.ct` tables, CE Lua scripts and a standalone Windows trainer `.exe` — from a single declarative **Trainer Spec JSON**.

Everything runs on a pure-Node native kernel: process/memory access goes through [koffi](https://koffi.dev/) FFI calls into `kernel32`/`user32`. There is no Python, no Cheat Engine automation, and no child process anywhere on the native path (the test suite asserts `spawn`/`exec`/`fork` are never called).

```
Trainer Spec JSON ──► trainer_factory ──► <name>.ct   (Cheat Engine table)
                                      ├─► <name>.lua  (CE Lua script)
                                      └─► <name>.exe  + <name>.tfcfg  (standalone trainer)
```

## Status

| Part | State |
|---|---|
| Native kernel (read/write/scan/pointer-map/struct-diff/inject) | ✅ tests green |
| `lock` / `hook` / `reapply` actions | ✅ 38 assertions |
| Standalone EXE runtime (WinForms window) | ✅ runs, verified on a live target |
| CE tutorial levels 2, 3, 4, 6, 8 | ✅ each verified by actually passing the level |
| CE tutorial levels 5, 7, 9 (code-injection style) | ⚠️ see [Limitations](#limitations) |

Test suites: `native/test-native-core.mjs` (37), `native/test-native-products.mjs` (36), `native/test-native-lock-hook.mjs` (38), plus `native/test-native-writer.mjs` (needs a mock target running).

## Install

This is a local DSH plugin. Copy the directory into your DSH profile's plugin folder:

```
<profile>/plugins/dsh-trainer-factory/
```

DSH loads `index.js` (the host half: registers the `trainer_factory` tool and a read-only state route) and `client.js` (the web half: sidebar panel). Dependencies: `koffi` (install with your package manager, `node_modules/` is not committed).

## Tool actions

`trainer_factory` exposes nine actions:

| Action | What it does |
|---|---|
| `generate` | Spec → `.ct` / `.lua` / `.exe` + `.tfcfg` |
| `check` | Validate a generated Lua script against the CE environment |
| `template` | Emit a starter Trainer Spec skeleton |
| `scan` | Pointer scan: `exact`, `unknown-initial`, `snapshot-pair`, `chains`, `map`, `writers` |
| `struct-diff` | Compare N live instances and rank discriminating fields |
| `inject` | Build and validate a code-inject fragment |
| `lock` | Chain-following freeze: static root + offsets re-resolved every tick |
| `hook` | Entry detour: conditional stub in a code cave, with a hard "replayed == covered" invariant |
| `reapply` | Watch a process image for a new PID and re-apply patches (CE "auto run script on open") |

### Example: pass CE tutorial step 8 with a pointer-path lock

```js
trainer_factory({
  action: 'lock',
  process: 'Tutorial-x86_64.exe',
  root: 'Tutorial-x86_64.exe+0x346CA0',
  offsets: [0, 0x10, 0x18, 0, 0x18],
  value: 5000,
  valueType: '4bytes',
  intervalMs: 5,
  durationMs: 8000,
})
```

The chain is re-walked every tick, so it survives the tutorial rebuilding its pointer chain ("change pointer").

## Trainer Spec

```json
{
  "specVersion": "1.0",
  "trainerName": "Example trainer",
  "processName": "Game.exe",
  "settings": { "autoAttach": true, "topmost": true, "lockPollMs": 50 },
  "groups": [{ "id": "g", "label": "Player" }],
  "features": [{
    "id": "hp",
    "name": "Infinite health",
    "group": "g",
    "source": {
      "type": "pointer",
      "base": "Game.exe+0x346C10",
      "pointer": [0, 0x10],
      "fieldOffset": 0x800
    },
    "valueType": "4bytes",
    "value": 5000,
    "hotkey": "1",
    "lock": true,
    "gateWindow": "Step 8"
  }]
}
```

Supported feature options:

- `source.type`: `absolute` | `aob` | `pointer` (with `aobResult: address | rip-relative | call-target`)
- `valueType`: `1byte` `2bytes` `4bytes` `8bytes` `float` `double`
- `hotkey` / `hotkeyAction`: `toggle` | `set`
- `lock`, `gateWindow`, `patchAddress` / `patchBytes` / `patchOriginal` / `patchAob`

### Feature gates and patches (EXE runtime)

- `gateWindow` — only write while a window whose title contains this substring exists in the target process. This is what makes a multi-level trainer safe: features belonging to another level are skipped and logged as `gate-skip`.
- `patchBytes` — replace code bytes (CE's "replace with NOPs"), verified against `patchOriginal` before writing, restored when the trainer window closes.
- `patchAob` + `patchAobOffset` — locate the patch site by AOB scan when the address moves between runs.

## The standalone trainer

`generate` copies a prebuilt WinForms host (`native/assets/trainer-template.exe`, rebuilt with `native/assets/build-template.ps1` and the .NET Framework `csc`) and writes a sibling `<name>.tfcfg`. At runtime the EXE:

- shows a trainer window: `《<game>》 N 项修改器`, a `快捷键 / 功能列表` table, process name and PID, a status line;
- auto-attaches, resolves every feature, locks the ones marked `lock`;
- re-resolves pointer chains each poll and keeps writing through rebuilds;
- **reads before writing** (`SafeWrite`) and requires two consecutive identical resolves before switching to a new address, so a half-built chain is never written to;
- writes a `<name>.log` next to the exe;
- accepts `--pid <n>` (skip process enumeration) and `--headless` (apply once, print JSON, exit).

## Limitations

- The trainer EXE covers **read/write/lock** features and **static code patches**. Conditional code injection (as CE tutorial levels 7 and 9 require) is not implemented in the EXE runtime; use the generated `.ct` / `.lua`, which carry an Auto Assemble script.
- CE tutorial level 5 patches a writer whose instruction bytes differ between runs; `patchAob` needs a pattern that is stable for the target build.
- `hook` is x64-only, uses `rcx` as the first-argument register, and needs the caller to supply a `prologue` that ends on an instruction boundary (no length decoder is bundled).
- The template ships as a compiled binary; `build-template.ps1` requires Windows and the .NET Framework 4.x `csc.exe`.

## Layout

```
index.js                     host half: trainer_factory tool + state route
client.js                    web half: sidebar panel
native/                      native kernel (win32, scanner, pointermap, writer,
                             structdiff, inject, chainlock, entryhook, reapply)
native/generators/           spec normalization + .ct / .lua / .exe generators
native/assets/               trainer EXE template + its C# source
docs/                        design notes, verification logs, gotchas
```

## License

MIT — see [LICENSE](LICENSE).
