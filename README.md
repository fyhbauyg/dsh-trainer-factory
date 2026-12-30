# dsh-trainer-factory

A **DeepSeek Harness (DSH) plugin** that turns a declarative *Trainer Spec* into Cheat Engine artifacts — a `.ct` table, a CE Lua script, and a standalone Windows trainer host — with every memory operation performed by the plugin's own pure-Node native kernel.

The plugin is the product: it registers one DSH tool (`trainer_factory`) plus a sidebar panel. No game, no prebuilt trainer binary, no bundled cheat ships with it.

```
Trainer Spec JSON ──► trainer_factory ──► <name>.ct   (Cheat Engine table)
                                      ├─► <name>.lua  (CE Lua script)
                                      └─► <name>.exe + <name>.tfcfg
```

Memory access goes through [koffi](https://koffi.dev/) FFI into `kernel32` / `user32` — no Python, no Cheat Engine automation, and no child process on the native path (the test suite asserts `spawn` / `exec` / `fork` are never called).

## Install into DSH

1. Copy this directory into your DSH profile's plugin folder:

   ```
   <profile>/plugins/dsh-trainer-factory/
   ```

2. Install the single dependency (not committed):

   ```
   npm install koffi
   ```

3. Restart DSH (or reload plugins). The tool `trainer_factory` appears in the model tool list and a *Trainer Factory* panel appears in the sidebar.

The Python engine tree (`tools/generate.py`, `tools/check.py`, `generators/`, `specs/`, `build/`) now
lives under the Harness home by default: `~/.dsh/trainer-factory` (`%USERPROFILE%\.dsh\trainer-factory`
on Windows). Override it with the bundle config `engineDir` (relative values resolve against the
workspace; `~` is expanded) or keep the default `DSH_HOME/trainer-factory`. Generated artifacts default
to `<engineDir>/build`; specs are resolved from the workspace and `<engineDir>/specs`.

Verify the install:

```
node --input-type=module -e "const m=await import('file:///<path>/index.js'); m.apply({tools:{register:()=>()=>{}},effect:()=>{}},{})"
node native/test-native-core.mjs
node native/test-native-products.mjs
node native/test-native-lock-hook.mjs
```

The optional standalone EXE artifact needs a one-time build (Windows + .NET Framework 4.x):

```
powershell -NoProfile -ExecutionPolicy Bypass -File native/assets/build-template.ps1
```

That produces `native/assets/trainer-template.exe`. Without it, `generate format=exe` reports the missing template and everything else keeps working.

## Online update

The bundle ships a self-updater for `fyhbauyg/dsh-trainer-factory` (`main` branch by default):

- Agent tool `trainer_factory_update({ mode: 'check' })` compares the installed `package.json` version
  with the remote manifest and downloads nothing else; `mode: 'install'` downloads the branch tarball,
  validates the DSH bundle manifest, backs up every overwritten file under
  `~/.dsh/trainer-factory-updates/backups/<from>-to-<to>-<time>/`, then overlays the plugin tree while
  leaving `node_modules/` and `.git/` untouched. `force: true` reinstalls the same version.
- The sidebar panel has **Check for updates** / **Update now** buttons calling
  `POST /trainer-factory-update`, and a **Clean artifacts** button in the Artifacts card calling
  `POST /trainer-factory-clean` (deletes every `.ct` / `.lua` / `.exe` under `<engineDir>/build`,
  the same set the panel counts; specs, scripts, configs, logs and other files are untouched).
- Bundle config: `updateRepo` (default `fyhbauyg/dsh-trainer-factory`), `updateBranch` (default `main`),
  `autoCheckUpdates` (default `true`, one non-blocking check at plugin start), `updateBackupDir`
  (default `~/.dsh/trainer-factory-updates/backups`).

An installed update takes effect after DSH restarts (the running Host keeps the previous module
generation). Update history is appended to `~/.dsh/trainer-factory-updates/history.json` (last 20 runs).

## Tool actions

| Action | What it does |
|---|---|
| `generate` | Spec → `.ct` / `.lua` / `.exe` + `.tfcfg` |
| `check` | Validate a generated Lua script against the CE environment |
| `template` | Emit a starter Trainer Spec skeleton |
| `scan` | Pointer scan: `exact`, `unknown-initial`, `snapshot-pair`, `chains`, `map`, `writers` |
| `struct-diff` | Compare N live instances and rank discriminating fields |
| `inject` | Build and validate a code-inject fragment |
| `lock` | Chain-following freeze: static root + offsets re-resolved every tick |
| `hook` | Entry detour: conditional stub in a code cave, with a hard `replayed == covered` invariant |
| `reapply` | Watch a process image for a new PID and re-apply patches (CE "auto run script on open") |

### Example — chain-following lock

```js
trainer_factory({
  action: 'lock',
  process: 'SampleGame.exe',
  root: 'SampleGame.exe+0x346CA0',
  offsets: [0, 0x10, 0x18, 0, 0x18],
  value: 5000,
  valueType: '4bytes',
  intervalMs: 5,
  durationMs: 8000,
})
```

The chain is re-walked on every tick, so it survives the target rebuilding its pointer path.

### Example — entry detour with a guard

```js
trainer_factory({
  action: 'hook',
  process: 'SampleGame.exe',
  entry: 'SampleGame.exe+0x4BB70',
  prologue: '554889E5488D6424A048895DC0',
  condition: '{"kind":"dword","offset":20,"equals":1}',
  writes: '[]',          // match → return immediately
})
```

`hook` refuses to patch when the bytes at `entry` differ from `prologue`, and refuses when the replayed length is not exactly the covered length — the two failure modes that silently corrupt a target.

## Trainer Spec

```json
{
  "specVersion": "1.0",
  "trainerName": "Example trainer",
  "processName": "SampleGame.exe",
  "settings": { "autoAttach": true, "topmost": true, "lockPollMs": 50 },
  "groups": [{ "id": "g", "label": "Player" }],
  "features": [{
    "id": "hp",
    "name": "Health",
    "group": "g",
    "source": { "type": "pointer", "base": "SampleGame.exe+0x346C10", "pointer": [0, 0x10], "fieldOffset": 0x800 },
    "valueType": "4bytes",
    "value": 5000,
    "hotkey": "1",
    "lock": true,
    "gateWindow": "Sample Window"
  }]
}
```

| Field | Values |
|---|---|
| `source.type` | `absolute` · `aob` · `pointer` (`aobResult`: `address` / `rip-relative` / `call-target`) |
| `valueType` | `1byte` `2bytes` `4bytes` `8bytes` `float` `double` |
| `hotkey` / `hotkeyAction` | key name · `toggle` / `set` |
| `lock` | freeze the value on every poll |
| `gateWindow` | only write while a window with this title substring exists in the target |
| `patchBytes` / `patchOriginal` | replace code bytes, verified against the original, restored on exit |
| `patchAob` / `patchAobOffset` | locate the patch site by signature when the address moves between runs |

## Native kernel

```
native/win32.js        process/memory primitives over koffi (Session: read/write/protect/alloc)
native/scanner.js      value scans and pointer scanning
native/pointermap.js   chain resolution, forward walks
native/writer.js       find the instruction that writes an address (debug-based)
native/structdiff.js   instance comparison and field ranking
native/inject.js       code-inject fragment validation
native/chainlock.js    re-resolving freeze loop
native/entryhook.js    entry detour: build / apply / verify / revert
native/reapply.js      re-apply on process restart
```

## Tests

| Suite | Assertions |
|---|---|
| `native/test-native-core.mjs` | 37 |
| `native/test-native-products.mjs` | 36 |
| `native/test-native-lock-hook.mjs` | 38 |
| `native/test-native-writer.mjs` | 121 (needs a mock target running) |

## Limitations

- The standalone EXE runtime covers read/write/lock features and static code patches; conditional code injection is expressed in the generated `.ct` / `.lua` (Auto Assemble), not in the EXE.
- `hook` is x64-only, assumes `rcx` as the first-argument register, and requires a `prologue` that ends on an instruction boundary.
- `patchAob` needs a signature that is stable for the target build.
- The EXE template must be built once on Windows with the .NET Framework compiler.

## License

MIT — see [LICENSE](LICENSE).
