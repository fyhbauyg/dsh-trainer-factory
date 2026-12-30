# Trainer factory

A Host-only DSH bundle that registers one agent tool, `trainer_factory`. The tool wraps the Trainer
Factory engine in the workspace: it generates Cheat Engine trainer artifacts from a Trainer Spec
JSON, runs the engine self-check, and emits a starter spec skeleton.

The tool does not read game memory, attach to a process, or write into a Cheat Engine installation.
The spec contents are the caller's responsibility; the tool validates, generates, self-checks, and
scaffolds.

## Actions

### `action=generate`

Validates the spec through the engine and produces artifacts.

| `format` | Commands run (cwd = workspace) |
| --- | --- |
| `ct` | `python <engineDir>/tools/generate.py --spec <spec> --format ct --out <out>` |
| `lua` | same with `--format lua` |
| `all` | `--format all` (ct + lua), then the EXE pipeline below |
| `exe` | EXE pipeline only |

EXE pipeline (two steps, Windows only; paths are shown with single backslashes, exactly as this
document stores them):

```
powershell -NoProfile -ExecutionPolicy Bypass -File <engineDir>/generators/exe/generate.ps1 -Spec <spec> -Out <out>\<stem>.cs
<CSC_PATH> /nologo /target:winexe /platform:x64 /out:<out>\<stem>.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll <out>\<stem>.cs
```

Artifacts are reported as `format: ct | lua | src | exe` with their workspace-relative path and byte
size (`src` is the generated C# source). `<stem>` is the spec file name without its extension. When
`format=all` runs on a platform without `csc`, the ct and lua artifacts are still produced and
`notes` records `exe_skipped_platform` (or `exe_skipped_csc_not_found`); `format=exe` alone returns
`exe_unsupported_platform` or `csc_not_found` instead.

### `action=check`

Runs `python <engineDir>/tools/check.py` with no arguments. When `celuaPath` is given it is exported
as `TF_CELUA`.

**Destructive constraint:** the engine deletes every `*.ct` and `*.lua` under
`trainer-factory/build` before regenerating them. Anything previously generated into that directory
is gone afterwards; generate into a separate `out` directory when the artifacts must survive.

The reply carries per-section `passed`/`failed`/`skipped` counters, the first ten failures, the
omitted counts, and the path of the saved full report (`trainer-factory/build/check-report.txt`).
The engine itself prints the report to stdout; the tool saves that text so the full detail stays
retrievable without re-running the check. `check` never reuses the `spec` summary: it reports
`specs: { dir, count }` instead, because the engine walks every `*.json` under `trainer-factory/specs`
and no single spec owns the result. `warning` is set only when at least one section was skipped.

### `action=template`

Returns a minimal spec that passes engine validation: one group and three features covering
`aob`, `pointer`, and `absolute` sources. With `path` the skeleton is written there (parent
directories are created, an existing file is an error and never overwritten, the file is created
exclusively); without `path` it is returned inline in `template`, truncated at 4096 characters with
`truncated: true`. `notes` reminds the caller that the placeholder pattern, module offsets, and
values must be calibrated against the real target.

### `action=scan`

Wraps `python <engineDir>/tools/pointer_scan.py` (SCAN-SPEC §2) and attaches read-only to the target
process. `mode` selects the stage: `exact` (with `value` and `valueType`), `unknown-initial` and
`snapshot-pair` (with `steps`, a JSON array such as `[{"diff":"decreased"}]`), `chains` (with
`targetAddress`), `writers` (write-breakpoint anchored, see below), and `map` (pointer map only).
`process` or `pid` is required, `maxDepth` is 1–4.

The reply keeps the first five chains with `base` (`Module+0xRVA`), `baseRva`, `offsets`, `depth`,
`confidence`, `usable`, and `verifyOk`, plus `chainsOmitted` when more were found. Chains with
`usable: true` also come back in `specSnippets` as ready `{ "type": "pointer", "base", "pointer" }`
sources — the only form that may be written back into a spec, never the absolute address. The full
document is saved to `trainer-factory/build/scan/<process>.<mode>.pointer-scan.json`, with the target
address appended for `writers` (`…writers.<ADDR>.pointer-scan.json`) so a timed-out probe cannot
overwrite a successful capture.

**`mode=writers`** (engine `--mode chains-anchored`, SCAN-SPEC §2.6) is the only path that attaches a
debugger: it plants a hardware write watchpoint on `targetAddress`, waits for a real write, decodes the
writing instruction into `scan.anchor` (`moduleRva`, `fieldOffset`, `baseRegister`,
`baseRegisterIsTarget`, `instruction`), then climbs from `target − fieldOffset`. `targetAddress` is
required — locate it first with `mode=exact`; a `value`-only request is rejected with
`writers_needs_target_address_use_mode_exact_first` instead of guessing. Tuning parameters are
`maxLevels` 1–16 (`maxDepth` is accepted as an alias here), `offsetWindow` 0–256,
`timeoutMs` 1000–600000 (the write wait, not the engine process timeout), `maxHits` 1–100,
`breakpointSize` 0/1/2/4/8, and `anchor` (workspace-relative anchor JSON to skip the live capture).
Engine failures arrive as structured errors, never as thrown exceptions: `E_WRITER_TIMEOUT` when no
write lands inside `timeoutMs`, `E_DEBUGGER_BUSY` when another debugger owns the target.
Writers chains carry `normalization: "appended"` and `fieldOffset`; their `offsets` **already end with
the field offset**, so `scan.fieldOffsetHint` states the offset and tells the caller not to append it
again. Attaching a debugger pauses the target briefly, occupies DR registers, and needs the same
privilege level — use it on local test targets.

Three semantics fields ride along in `scan` (and `relocationVerified` per chain):
`bfsFallback` is always `false` — v1 never falls back to reverse BFS, because on the real target BFS
returned ten chains that all broke after relocation (`no-bfs-fallback`); `relocationVerified` states
whether relocation was actually proven, so a chain can be `usable` (resolves correctly right now) while
`relocationVerified: false` (nobody proved it survives a move); and `preservedLastSuccess` names the
earlier successful document when a failing run was written beside it as `<stem>.failed.json` instead of
overwriting it.

### `action=struct-diff`

Wraps `python <engineDir>/tools/struct_diff.py` (SCAN-SPEC §3). Give two or more instances
(`instances: ["own=0x7FF6…:own", "enemy=0x7FF6…:enemy"]`, or `chains` with pointer-scan documents),
a `size` of 1–4096 bytes, and up to 10 `samples`. The reply carries the first 20 differing fields
(offset, size, type, confidence, differs, padding) and the first 10 discriminators with their score,
reason list, and `compareTemplate`, which fits `feature.inject.condition` without translation.
`baseRegister` is never guessed: instances that came from a chain report `<unknown>` and warn, so a
human reads the register from the disassembly. Full document: `build/scan/<process>.struct-diff.json`.

### `action=inject`

Validates code-inject blocks against the engine's own rules instead of a second copy of them.

- With `spec`, the whole spec file is validated and the reply reports its feature and inject counts.
- With `fragment`, the block is wrapped in a minimal spec and validated the same way; the reply
  returns the normalized `inject` block and a complete `feature` object ready to paste into
  `features[]`.

Errors keep the engine's field paths (`features[0].inject.condition.op: …`), and the required
`originalBytes` (the anchor's original bytes, one per `patchLen`) is reported the same way when it is
missing or has the wrong length. `lock: true` together with `action.kind: "heal"` is rejected as
`E_SPEC_INJECT_LOCK`. A spec that passes here generates into `.ct`, `.lua`, and EXE with the inject
block carried by each artifact.

## Engine: native (default) or python (opt-in)

The tool ships a native Node kernel under `native/` that talks to Win32 through a vendored
koffi 3.5.0 (`native/vendor/koffi` or the package's own `node_modules/koffi`, prebuilt `.node`; the
plugin never runs `npm install`, `npm rebuild` or `node-gyp` at runtime).

`TF_ENGINE` picks the engine (NATIVE-SPEC §2.11):

| `TF_ENGINE` | Behaviour |
| --- | --- |
| unset / empty | **native** — all six actions run in-process, `spawnCount === 0` |
| `native` | same as default, explicit |
| `python` | legacy path: spawns `python trainer-factory/tools/*.py`. Missing python or engine scripts → `engine_unavailable` (the check is a filesystem probe, it does not try to spawn) |
| `off` | refuses every action with `E_ENGINE_MODE_UNSUPPORTED` |
| anything else | `E_BAD_PARAM TF_ENGINE 非法值 …` |

Every reply carries `engine: { kind, module, spawnCount }`. When `kind === 'native'`, `execute()`
asserts `spawnCount` did not move and turns any movement into `E_ENGINE_MODE_UNSUPPORTED`, so a
future native code path that shells out cannot pass silently.

`native` module per action: `generate → generators`, `check → check`, `template → spec+radix`,
`scan → scanner | pointermap | writer`, `struct-diff → structdiff`, `inject → inject`.
Missing native kernel (koffi `.node` absent, ABI mismatch) → `E_KOFFI_UNAVAILABLE` with the expected
path, `process.versions.modules`, `process.arch` and `process.version`, and no network attempt.

**`action=check` differs by engine.** The native check runs three sections — `spec-normalize`,
`native-abi` (ABI-1..ABI-10 sizes) and `writer-self-check` — and returns a top-level `warning`:
`native check covers spec-normalize + native ABI + writer selfCheck; the python tool additionally runs
artifact/dialect assertions`. The python check still runs the 30 assertion groups (ct XML structure,
Lua syntax, CE API cross-check, radix normalisation, inject evidence). Neither claims the other's
coverage.

**EXE route (plan A).** `format=exe` writes `<out>/<stem>.tfcfg` (the `normalizeSpec()` JSON, byte for
byte) and copies the prebuilt `native/assets/trainer-template.exe` (18 432 B, sha256
`20dbfe11…`) to `<out>/<stem>.exe`; nothing is compiled at generation time. The template reads the
`.tfcfg` next to itself at startup and applies the features itself. A missing template is a hard
error pointing at `native/assets/build-template.ps1` — never a runtime `csc`/`powershell` fallback.
The generated `.exe` is therefore **not byte-identical** to the python-built one: the equivalence
contract is `.tfcfg` byte equality plus behavioural parity (same writes, `once`/`resident` modes),
which the native test suite asserts.

### struct-diff: one algorithm, one readability oracle

The two engines share the algorithm **and** the same readability oracle. `struct_diff.py` only accepts a
field as an 8-byte pointer when `v >= 0x10000 && v % 8 == 0 && mem.is_readable(v)` — and `is_readable`
really reads the target (page-cached `read(addr, 8)`). Until t70 the native path passed a
`readable: () => true` stub, which let fake pointer spans through (a `float@0 + float@4` pair, or a
garbage value at offset 13/21 that happens to be 8-aligned), so its field layout drifted from python's.
The plugin now probes readability for real, page-cached, with the same order of checks.

With that fixed, both frozen and live runs agree:

- frozen bytes (same snapshots + the fixture's `readable` oracle): the whole document is byte-identical
  (`stringifyPy`, including `100.0` floats — 12,520 B), `fields[].{offset,size,type}` match one to one,
  and `discriminators[]` sets are equal — the mock's own layout is `0:float, 4:float, 8:int32, 12:bool,
  13:bytes, 16:float, 20:bytes, 24:ptr, 32:int32, 36:bytes` with `teamId` at offset 8 (`int32`, 0.97);
- live side by side: same structure and same discriminator set; only `values` / `sampleValues` / `delta`
  can differ, because the two processes sample at different ticks.

A structural difference now means a real divergence — check the readability path first
(`runStructDiffNative` must pass a probing `isReadable`, never a constant).

## Sidebar panel

The bundle also ships a Client half, `client.js`, which adds one entry to the sidebar and one page
behind it. It answers the everyday question "what is in the workspace right now" without spending a
tool call.

What the page shows, all read from the workspace on every refresh:

- **Specs** — every `*.json` under `trainer-factory/specs`, with the trainer name and the feature and
  group counts parsed from the file (up to 50).
- **Artifacts** — `*.ct`, `*.lua`, and `*.exe` files under `trainer-factory/build`, walking at most
  `depthLimit: 4` directory levels and reporting the newest 30 with workspace-relative path, byte
  size, and modification time. `count` is how many were found within that walk, `truncated` means the
  30-row list is shorter than `count`, and `incomplete` means the answer is a lower bound: a folder
  still existed at the deepest level, or the 400-file scan budget ran out. The panel prints a note
  whenever either flag is set, so a short count never reads as a complete one.
- **Self-check** — the verdict and the passed/failed/skipped totals of the last saved
  `trainer-factory/build/check-report.txt`, plus its section names.
- **Last pointer scan** — the newest `*.pointer-scan.json` under `trainer-factory/build/scan`: its
  capability, stage, `ok` flag, chain count, and the first five chains with base, offsets, depth,
  confidence, and usability. The panel only lists it; running a scan stays an `action=scan` call.

The host half serves that snapshot from a read-only route, `GET /trainer-factory-state`, registered
through the optional `webServer` service; without that service the tool keeps working and only the
panel loses its data source. The route answers `405` for any other method, sends
`application/json; charset=utf-8` with `cache-control: no-store`, and never throws — a failure comes
back as `{ "ok": false, "error": … }`.

The page is read-only by design: a **Refresh** button re-reads the snapshot and nothing else. There is
no polling timer, no write path, and no client-side data of its own. Text goes through the Client
locale service (`trainerFactory` namespace, English and Chinese).

The styles use the host theme tokens `--dsw-alias-label-primary`, `--dsw-alias-bg-module-platform`,
`--dsw-alias-bg-elevated`, `--dsw-alias-border-l1` (buttons and tags), `--dsw-alias-border-l2` (cards
and row separators), and `--ds-font-family-code`. Border colors fall back to `transparent`, so a
renamed token makes a border disappear rather than pin it to a fixed grey; no literal color is used
for a container or a control. The bundle loads no external script or stylesheet.

The Client module registers with `id` and `name` both set to the package's own manifest name
`dsh-trainer-factory` (the `name` field in `package.json`), because the module loader keys
factories by that id and the bundle row asks for exactly it. `@local/dsh-trainer-factory` is only
the profile's dependency alias / install directory name under `node_modules`; it is not the
registration id. A flag guarded test hook remains: when a page sets
`window.__TRAINER_FACTORY_DEV__ = true` before the module loads, the exports also carry `__dev` with
the view pieces a local harness renders; without that flag the module surface is only
`name`/`inject`/`apply`.

Screenshot: the panel screenshot belongs at `docs/panel.png` and is not captured yet. The running page
could not be reached from this session (the browser lane refuses the DSH host address), so the panel
has not been rendered against the live host and the rendering stays unverified; the data path and the
module structure were exercised locally. Capture two images after a restart — the panel in the light
theme and in the dark theme — and link them here.

## Parameters

| Parameter | Type | Default | Used by | Rules |
| --- | --- | --- | --- | --- |
| `action` | string | — | all | Required. `generate`, `check`, `template`, `scan`, `struct-diff`, or `inject`; it decides which other parameters apply. |
| `spec` | string | — | `generate`, `inject` | Required by `generate`; in `inject` it is the spec to validate. Workspace-relative path or bare name; the engine also tries `trainer-factory/specs/<name>` and `trainer-factory/<name>`. Absolute paths and `..` segments fail with `outside_workspace`. Max 512 characters. |
| `format` | string | `all` | `generate` | `ct`, `lua`, `exe`, or `all`. |
| `out` | string | `trainer-factory/build` | `generate` | Workspace-relative output directory, created when missing. Must stay inside the workspace; same-name artifacts are overwritten. |
| `path` | string | — | `template` | Destination (workspace-relative). Must stay inside the workspace; an existing file fails with `path_exists`. |
| `trainerName` | string | `My Trainer` | `template` | Written into the skeleton. Max 64 characters. |
| `processName` | string | `Game.exe` | `template` | Written into the skeleton; must end with `.exe`. Max 128 characters. |
| `celuaPath` | string | — | `check` | `celua.txt` copy exported as `TF_CELUA`. |
| `process` | string | — | `scan`, `struct-diff` | Target process name to attach to read-only, such as `MockGame.exe`; omit it when `pid` is given. |
| `pid` | integer | — | `scan`, `struct-diff` | Target process id, an alternative to `process`. |
| `mode` | string | `exact` | `scan` | `exact`, `unknown-initial`, `snapshot-pair`, `chains`, or `map`. |
| `value` | number | — | `scan` | Value to locate with `mode=exact`. |
| `valueType` | string | `4bytes` | `scan` | `byte`, `2bytes`, `4bytes`, `8bytes`, `float`, or `double`. |
| `targetAddress` | string | — | `scan` | Target address as `0x…` or decimal; required by `mode=chains`. |
| `maxDepth` | integer | — | `scan` | Chain depth, 1–4. |
| `steps` | string | — | `scan` | JSON array of scan steps for `unknown-initial` and `snapshot-pair`. |
| `maxLevels` | integer | — | `scan` | `writers` climb levels, 1–16; `maxDepth` is accepted as an alias in that mode. |
| `offsetWindow` | integer | — | `scan` | `writers` offset window (bytes, 0–256) used when an equal pointer breaks the chain. |
| `timeoutMs` | integer | — | `scan` | `writers` write-breakpoint wait in ms, 1000–600000 (not the engine process timeout). |
| `maxHits` | integer | — | `scan` | `writers` write hits to collect before detaching, 1–100. |
| `breakpointSize` | integer | — | `scan` | `writers` watchpoint size in bytes, one of 0/1/2/4/8; 0 follows the pointer width. |
| `anchor` | string | — | `scan` | Workspace-relative anchor JSON feeding `writers`, skipping the live capture. |
| `size` | integer | — | `struct-diff` | Structure size in bytes, 1–4096. |
| `instances` | string[] | — | `struct-diff` | Instances to compare, each `label=0xADDR[:tag]`. |
| `chains` | string[] | — | `struct-diff` | Pointer-scan documents whose `finalAddress` becomes an instance. |
| `samples` | integer | — | `struct-diff` | Samples per instance, 1–10. |
| `fragment` | object | — | `inject` | Code-inject block to build and validate; a JSON string is accepted too. |

A parameter that belongs to another action is ignored rather than applied, and the reply says so
once in `notes` (`ignored: … — used by another action`), so an inapplicable value never looks
applied. The `Used by` column and the per-parameter descriptions carry the same rule.

Specs must be strict JSON: no `0x` numeric literals, no comments. Field rules live in the engine
documentation under `trainer-factory/docs/requirements.md`.

## Result shape

Every action answers with one JSON object; `engine` carries the exact command line plus a bounded
`stdoutTail` and `stderrHead` (2000 characters each), so a caller can restate what ran without
opening the spec or guessing the command.

```json
{
  "status": "ok | error",
  "action": "generate | check | template | scan | struct-diff | inject",
  "exitCode": 0,
  "spec": { "path": "trainer-factory/specs/x.json", "trainerName": "...", "processName": "...", "groups": 2, "features": 5 },
  "specs": { "dir": "trainer-factory/specs", "count": 2 },
  "artifacts": [{ "format": "ct", "path": "trainer-factory/build/x.ct", "bytes": 7901 }],
  "check": { "sections": [{ "name": "...", "passed": 2, "failed": 0, "skipped": 0 }], "failures": [], "reportPath": "..." },
  "scan": { "capability": "pointer-scan", "stage": "findChains", "ok": true, "chainCount": 64, "truncated": true, "chainsOmitted": 59, "chains": [{ "base": "MockGame.exe+0x1EA98", "baseRva": 125592, "offsets": [4], "depth": 1, "confidence": 0.85, "usable": true, "verifyOk": true }], "path": "trainer-factory/build/scan/MockGame.exe.chains.pointer-scan.json" },
  "scanWriters": { "capability": "pointer-scan", "stage": "findChainsWriteAnchored", "ok": true, "origin": "writer-anchored", "chainCount": 1, "chains": [{ "base": "MockGame.exe+0x28DC0", "baseRva": 167360, "offsets": [0], "depth": 1, "origin": "writer-anchored", "fieldOffset": 0, "normalization": "appended", "confidence": 0.75, "usable": true, "verifyOk": true }], "anchor": { "moduleRva": 163853, "fieldOffset": 0, "baseRegister": "rcx", "baseRegisterIsTarget": true, "instruction": "movss [rcx], xmm0" }, "fieldOffsetHint": "offsets already end with the field offset (0x0); do not append it again" },
  "specSnippets": [{ "type": "pointer", "base": "MockGame.exe+0x1EA98", "pointer": [4] }],
  "structDiff": { "ok": true, "groupMode": false, "fields": [{ "offset": 16, "size": 4, "type": "int32", "confidence": 0.8, "differs": true }], "discriminators": [{ "offset": 16, "score": 0.97, "recommended": true, "compareTemplate": { "kind": "field-compare", "baseRegister": "rbx", "fieldOffset": 16, "fieldType": "4bytes", "op": "eq", "value": 0 } }], "path": "trainer-factory/build/scan/MockGame.exe.struct-diff.json" },
  "inject": { "ok": false, "mode": "fragment", "errors": [{ "path": "features[0].inject.condition.op", "message": "…" }] },
  "engine": { "command": "...", "stdoutTail": "...", "stderrHead": "..." },
  "errors": [{ "path": "features[2].value", "message": "..." }],
  "next": "..."
}
```

`spec` is returned by `generate` and `template` (a single spec). `specs` is returned by `check`, which
covers the whole `trainer-factory/specs` directory instead of one file. `scan`, `structDiff`, and
`inject` belong to their own actions, and `specSnippets` accompanies a `scan` whose chains are
`usable`.

Bounds: `errors` 20 rows, `artifacts` 6 rows, `check.failures` 10 rows, `check.sections` 16 rows,
`scan.chains` 5 rows, `structDiff.fields` 20 rows, `structDiff.discriminators` 10 rows, `template`
4096 characters, `engine.command`/`stdoutTail`/`stderrHead` 2000 characters each. Every truncation
reports its own counter (`errorsOmitted`, `artifactsOmitted`, `failuresOmitted`, `sectionsOmitted`,
`chainsOmitted`, `fieldsOmitted`, `discriminatorsOmitted`, `truncated`).

`exitCode` is the engine exit code, passed through unchanged: `0` success, `2` missing or invalid
spec (stderr lists every failure by field path), `1` another engine error. It is `-1` when no engine
process ran, i.e. for request-level rejections such as `outside_workspace`, `spec_not_found`, or
`path_exists`.

`status: error` never throws: the rejected request is described in `errors`, and nothing is written
for containment failures.

## Configuration

The Loader row in `cordis.patch.yml` ships `config: {}`: a shipped manifest carries no
machine-specific path, and every default lives in `index.js`. The plugin exports no `Config` schema,
so an installation that needs different values edits the row and the fields are read as plain values
with the same defaults.

| Key (optional override) | Default | Meaning |
| --- | --- | --- |
| `workspaceDir` | package parent directory | Root for spec, `out`, and `path` resolution, and the containment boundary. A relative value resolves against the bundle directory. |
| `engineDir` | `<workspaceDir>/trainer-factory` | Directory holding `tools/generate.py`, `tools/check.py`, and `generators/`. A relative value resolves against `workspaceDir`. |
| `python` | `python` | Python executable used for both engine entry points. |
| `powershell` | `powershell` | PowerShell executable used by the EXE pipeline. |
| `cscPath` | `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe` | C# compiler used by the EXE pipeline; the default is one machine's .NET Framework 4 install. |
| `timeoutMs` | `120000` | Per-engine-process timeout, clamped to 1000–600000 ms. A timeout kills the child and returns `error` with a `timeout` message. |

Point `engineDir` at an absolute path when the bundle is installed somewhere other than next to the
engine. `cscPath` is the one machine-dependent default: when it does not exist, nothing is lost
silently. `format=exe` fails with `csc_not_found`, and `format=all` still writes the ct and lua
artifacts while `notes` says `exe_skipped_csc_not_found`, quotes the path it looked for, and gives the
remedy (install the compiler or set `cscPath`, then rerun with `format=exe`).

## Registration

`index.js` exports `inject = ['tools']` and `apply(ctx, config)`. `apply` registers the tool through
`ctx.tools.register(definition)`, which returns the exact disposer, and hands that disposer to
`ctx.effect` so unloading the plugin removes the tool. The definition is built literally
(`name`, `description`, `parameters` JSON Schema, `output.schema`, `output.render`,
`execute(args, exec)`); the bundle imports no package and has no dependencies, install scripts, or
build step.

The same `apply` registers the panel route through `ctx.inject(['webServer'], …)` and keeps its
disposer beside the tool's, so one teardown removes both. `webServer` is optional: a profile without
it still gets the tool.

`package.json` carries both halves: `dsh.bundle.patch` for the Host row in `cordis.patch.yml` (which
is unchanged and still inserts the single `trainer-factory` row) and
`dsh.client = { "platform": "web", "immediately": true }` with a `./client` export for the browser
half. `client.js` registers one lazy factory whose id equals the package name, declares
`inject = ['slots', 'locale']`, and registers its slot entries and dictionaries inside `apply` — the
`slots` entry is required and `locale` is the Client locale service the panel text goes through.

## Verification status

Installation and runtime, verified by the installation pass (`docs/VERIFY.md`):

- `plugin_manager` reported `application: applied` with no warnings; the profile links `@local/dsh-trainer-factory` to this checkout, and a read-only inspect showed the patch row `trainer-factory` with the package name.
- The live tool list contained `trainer_factory` with the eight parameters above, and a live `action=template` call returned a valid skeleton.
- The three actions were exercised end to end (`.ct`, `.lua`, `.cs`, `.exe` artifacts, a self-check with `failed: 0`), the rejection cases were reproduced, and both locale files, the icon, and this document were checked as installed resources.

Reviewed by `docs/REVIEW.md` (verdict PASS, one medium and eight low findings). This repair round addressed them:

- every parameter description names the action it belongs to, and a parameter supplied for another action is echoed once in `notes`;
- the template note names the mock executable (`trainer-factory/build/out/MockGame.exe --print-rvas`), not its C source;
- PowerShell output is decoded as strict UTF-8 with a GBK fallback, so the engine's em dash no longer becomes a replacement character;
- `spec` rejects absolute paths and `..` segments, and `check` reports `specs: { dir, count }` instead of a directory in `spec.path`;
- `check` reports `sectionsOmitted` and sets `warning` only when a section was skipped;
- the Loader row ships `config: {}`, with every default (including the machine-specific `cscPath`) in code and documented above;
- both locale descriptions carry the essential limitations;
- the pipeline paths here are stored with single backslashes, matching the code's default compiler path.

Verified after this repair by loading `index.js` in Node with a stub context: the tool exposes the per-parameter `Used by …` text; `template` returns the corrected note; `spec` as an absolute path and `spec` with `..` both return `outside_workspace`; the EXE pipeline's `stdoutTail` keeps `generate.ps1: OK — 2 groups, 5 features` with no replacement character; and `check` returns `specs { dir, count: 2 }`, no `spec`, and no `warning` when nothing was skipped.

Panel checks done locally (no browser): the factory registers under `id`/`name` `@local/dsh-trainer-factory` (the package name the bundle row asks for), `apply` registers both slot entries (`sidebar.panellist` with id `trainer-factory-panel`, order 60, and `main` keyed by the same id), the locale namespace registers both languages, the view uses only the tokens listed above with no external URL, the artifact walk reports `count`/`truncated`/`incomplete`/`depthLimit` and reaches `trainer-factory/build/out/probes/py` (12 files found where the previous two-level walk stopped at 10), and the three sections render the names, paths, and verdict that the host route returned for this workspace (`2` specs, check `PASS 19/0/0` with 5 sections).

Scan, struct-diff, and inject were exercised against a live `MockGame.exe` from a stub context:
`scan mode=map` returned `stage: buildPointerMap` and `ok: true`; `scan mode=exact value=100 valueType=4bytes`
found six values and saved `trainer-factory/build/scan/MockGame.exe.exact.pointer-scan.json`;
`scan mode=chains` on one of those hits returned 64 chains, reported `truncated: true` with
`chainsOmitted`, and produced `specSnippets` such as `{ "type": "pointer", "base": "MockGame.exe+0x1EA98",
"pointer": [4] }`; `struct-diff` on two of those addresses returned 10 fields and 10 discriminators with
`compareTemplate`; `inject` accepted a fragment with `originalBytes` (`ok: true`) and rejected a bad
`op` with `features[0].inject.condition.op`, and validating `mock-game.sample.json` reported 5 features
with 0 inject blocks. A spec carrying an inject feature then generated `.ct`, `.lua`, `.cs`, and `.exe`
with `exitCode: 0`, and the `.ct`/`.lua` carry the AA block (`aobscanmodule(TF_CI_…)` in the Lua
`aa` field). The state route now also returns a `scan` block.

`mode=writers` was exercised the same way against a live `MockGame.exe`, targeting an enemy unit's
health (`players + 2 × 40`, written through the shared `ApplyDamage` store every tick):
`status: ok, exitCode: 0`, one chain `MockGame.exe+0x28DC0 offsets [0] depth 1 confidence 0.75
usable true verifyOk true`, `scan.anchor = { moduleRva: 163853, fieldOffset: 0, baseRegister: "rcx",
baseRegisterIsTarget: true, instruction: "movss [rcx], xmm0" }`, a `fieldOffsetHint`, and a
`specSnippets` entry `{ "type": "pointer", "base": "MockGame.exe+0x28DC0", "pointer": [0] }`. A second
run on an address nothing writes returned `status: error, exitCode: 2` with
`errors[0] = { path: "E_WRITER_TIMEOUT", message: "在 1500 ms 内没有捕获到 … 的硬件写命中" }` — no
thrown exception. A `value`-only request returned `targetAddress:
writers_needs_target_address_use_mode_exact_first` with `exitCode: -1`. The two runs persisted
separately (`…writers.7FF710A78DC0.pointer-scan.json` vs `…writers.7FF710A77FF0.pointer-scan.json`).

**Restart required:** the running DSH still serves the previous module generation. Measured on this machine (2026-12-10, host on port 3824): the host Cordis `Tool.listTools` snapshot still shows the `mode` enum as `exact, unknown-initial, snapshot-pair, chains, map` — no `writers` — and none of the `maxLevels`/`offsetWindow`/`timeoutMs`/`maxHits`/`breakpointSize`/`anchor` parameters, while `GET /trainer-factory-state` answers (it reads workspace files, so it even shows a `writer-anchored` stage from a saved document). So the tool definitions, the new writers parameters, and the three earlier actions take effect only after DSH restarts and reloads this plugin row. Until then, calls reach the pre-repair code. The sidebar panel needs that restart too: `dsh.client` and `client.js` are new, and the host route only exists once the reloaded `index.js` runs.

Not verified: the rendered Plugin Manager row (title, description, detail page, icon) in English and Chinese, and the rendered sidebar panel itself — including whether the sidebar entry and panel mount after a restart. The browser lane cannot reach the DSH host (`WCU_POLICY_DENIED`) and the Client inspect providers time out (`Service.listService`, `Slots.listSubTree` both timed out twice), and this session cannot restart the host that runs it, so a human has to restart DSH, confirm the console has no `no registered factory for "@local/dsh-trainer-factory"`, open the panel, and capture the light/dark screenshots. The resources themselves are byte-identical to this checkout.

**2026-12-15 — page sync fix (DSH 0.3.0-rc.1):** the page reported
`client-modules: could not load "dsh-trainer-factory": plugins/??dsh-trainer-factory/client.js&rev=…: loaded without registering "dsh-trainer-factory" via __ModuleLoader__.load`.
The running Host derives the row id from `package.json`'s `name` (`dsh-trainer-factory`), while
`client.js` still registered `@local/dsh-trainer-factory`. The registration `id` and `PKG_NAME` were
restored to `dsh-trainer-factory`. Verified live without a restart: the Host served the new bundle
at revision `29b77a71a443` with `id: 'dsh-trainer-factory'`, and the Client `Slots.listSubTree`
showed active occupants `dsh-trainer-factory` → `trainer-factory-panel` in both `sidebar.panellist`
and `main`. The historical notes above that name `@local/dsh-trainer-factory` as the registration id
record an earlier, incorrect reading; the profile alias is not the loader id.

**2026-12-30 — profile link repair, `.dsh` engine home, online update (plugin 1.2.0):**

- **Profile link / package name.** DSH resolves a profile bundle by the dependency key in
  `C:/Users/congge/.dsh/profiles/desktop/package.json`, then loads the bundle patch row by the plugin
  `name` from that profile's `node_modules`. The old `@local/dsh-trainer-factory` alias and the broken
  `node_modules/@local/dsh-trainer-factory` symlink (pointing at the pre-reorg
  `Documents/dsh/dsh-trainer-factory`) made both steps fail with
  `dsh: cannot resolve profile bundle "@local/dsh-trainer-factory" …`. The profile dependency key,
  `dsh.profile.bundles` entry and `pnpm-lock.yaml` importer are now `dsh-trainer-factory`, linked to
  `C:/Users/congge/Documents/dsh/projects/dsh-trainer-factory`, and
  `node_modules/dsh-trainer-factory` is a symlink to that directory. `package.json` `name`,
  `cordis.patch.yml` row `name` and `client.js` registration id are all `dsh-trainer-factory`.
- **Engine home.** The Python engine tree (`tools/generate.py`, `tools/check.py`, `generators/`,
  `specs/`, `build/`) moved from `Documents/dsh/projects/trainer-factory` to
  `~/.dsh/trainer-factory` (`DSH_HOME/trainer-factory` when `DSH_HOME` is set). `engineDir` still
  accepts a bundle config override (`~` expands to the user home; relative values resolve against
  the workspace). `findSpecPath` accepts specs inside either the workspace or the engine tree, and
  the default `out` for `generate` is now `<engineDir>/build` (the resolved output must stay inside
  the workspace or the engine tree).
- **Online update.** New `update.js` module (built-in `zlib` tar.gz extraction, no external `tar`):
  `trainer_factory_update` tool (`mode=check|install`, `force`), `POST /trainer-factory-update`
  route, sidebar panel **Check for updates / Update now** buttons, and a non-blocking
  `autoCheckUpdates` startup check (default on). Remote source is
  `https://raw.githubusercontent.com/fyhbauyg/dsh-trainer-factory/main/package.json` and the branch
  tarball from codeload; the download is validated (package name, DSH bundle patch, required files)
  and every overwritten file is backed up to `~/.dsh/trainer-factory-updates/backups/`. `node_modules`
  and `.git` are never overwritten. Installing an update reports `restartRequired: true`; the running
  Host keeps the previous module generation until DSH restarts.
- **One-click artifact cleanup (1.2.1).** The Artifacts card gains a **Clean artifacts** button backed
  by `POST /trainer-factory-clean` (`cleanArtifacts` in `index.js`). It removes every `.ct`, `.lua`
  and `.exe` under `<engineDir>/build` — exactly the set `listArtifacts` counts in the panel — and
  returns `removed`, `freedBytes`, `removedPaths` (first 50), `failures` and `truncated`; symlinks
  are never followed or removed, the walk is bounded (5000 files / depth 8), and specs, scripts,
  `.tfcfg`, `.cs`, logs and scan data stay in place. The panel disables the button when the artifact
  count is 0 and shows the removed count / freed size after the POST.
