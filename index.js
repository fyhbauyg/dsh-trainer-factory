/**
 * Trainer factory — Host-only DSH bundle.
 *
 * Registers one agent tool, `trainer_factory`, that wraps the Trainer Factory
 * engine in the workspace: it generates Cheat Engine trainer artifacts
 * (`.ct` table, CE Lua script, standalone EXE) from a Trainer Spec JSON, runs
 * the engine self-check, and emits a starter spec skeleton.
 *
 * Registration contract (verified against the running DSH install):
 * `ctx.tools.register(definition, options?)` takes a `ToolDefinition`
 * (`name`, `description`, `parameters` JSON Schema, `output: { schema, render }`,
 * `execute(args, exec)`) and returns the exact disposer. The definition is
 * built literally here, so the bundle needs no dependency on `dsh-tools`.
 *
 * @module dsh-trainer-factory
 */

// default 导入（不是 namespace）：测试要能把 spawn/exec 打成抛错桩证明零子进程
import childProcess from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  DEFAULT_UPDATE_BRANCH,
  DEFAULT_UPDATE_REPO,
  checkUpdate,
  installUpdate,
  readManifest,
} from './update.js'

/** Package directory of this bundle: config paths resolve relative to it. */
const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url))

/** Actions accepted by the single tool. */
const ACTIONS = ['generate', 'check', 'template', 'scan', 'struct-diff', 'inject', 'lock', 'hook', 'reapply']
/** Formats accepted by `generate`. */
const FORMATS = ['ct', 'lua', 'exe', 'all']
/** Pointer-scan modes from SCAN-SPEC §2.1/§2.2/§2.3, mapped to the engine CLI names. */
const SCAN_MODES = {
  'exact': 'exact',
  'unknown-initial': 'unknown',
  'snapshot-pair': 'snapshot',
  'chains': 'chains',
  'map': 'map',
  'writers': 'chains-anchored',
}
/** Value types shared by scan and struct-diff (SCAN-SPEC §2.1). */
const VALUE_TYPES = ['byte', '2bytes', '4bytes', '8bytes', 'float', 'double']

/** Read-only route the Client panel polls for workspace state. */
const STATE_ROUTE = '/trainer-factory-state'
/** POST route the Client panel uses to check for or install a plugin update. */
const UPDATE_ROUTE = '/trainer-factory-update'
/** POST route the Client panel uses to clean generated artifacts under <engineDir>/build. */
const CLEAN_ROUTE = '/trainer-factory-clean'
/** Bounds for the panel snapshot: one answer stays small enough to render. */
const STATE_BOUNDS = { specs: 50, artifacts: 30, scanned: 400, sections: 16, depth: 4, chains: 5 }

/** Output bounds. Every truncation is reported with its own counter. */
const BOUNDS = {
  command: 2000,
  stdout: 2000,
  stderr: 2000,
  errors: 20,
  artifacts: 6,
  failures: 10,
  template: 4096,
  capture: 262144,
  chains: 5,
  fields: 20,
  discriminators: 10,
}

const DEFAULT_CSC =
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'

const TOOL_DESCRIPTION =
  'Generate Cheat Engine trainer artifacts from a Trainer Spec JSON, run the engine self-check, emit '
  + 'a starter spec skeleton, scan pointer chains, compare two instances field by field, or validate '
  + 'a code-inject fragment. Constraints first: the spec must be strict JSON (no 0x numeric literals, '
  + 'no comments); every write stays inside the workspace or the engine tree; check deletes every '
  + '*.ct and *.lua under <engineDir>/build before regenerating; exe output needs Windows and the .NET Framework csc '
  + 'compiler; scan and struct-diff attach read-only to a running process. Returns bounded status, '
  + 'artifact paths, and field-path errors.'

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ACTIONS,
      description: 'Operation to run; it decides which of the other parameters apply.',
    },
    spec: {
      type: 'string',
      description:
        'Trainer Spec JSON: workspace-relative path or bare name the engine resolves under '
        + '<engineDir>/specs/ (engineDir defaults to ~/.dsh/trainer-factory); absolute paths and '
        + '".." segments are rejected. Max 512 '
        + 'characters. Required, used by generate.',
    },
    format: {
      type: 'string',
      enum: FORMATS,
      default: 'all',
      description: 'Artifacts to produce; all = ct + lua + exe. Used by generate.',
    },
    out: {
      type: 'string',
      description:
        'Output directory, created when missing; relative paths resolve against the workspace, the '
        + 'default is <engineDir>/build, and the resolved path must stay inside the workspace or the '
        + 'engine tree. Same-name artifacts are overwritten. Used by generate.',
    },
    path: {
      type: 'string',
      description:
        'Workspace-relative destination for the emitted skeleton; when omitted the skeleton is '
        + 'returned inline. An existing file is an error, never overwritten. Used by template.',
    },
    trainerName: {
      type: 'string',
      default: 'My Trainer',
      description: 'Trainer display name written into the skeleton. Max 64 characters. Used by template.',
    },
    processName: {
      type: 'string',
      default: 'Game.exe',
      description:
        'Target process name written into the skeleton; must end with .exe. Max 128 characters. '
        + 'Used by template.',
    },
    celuaPath: {
      type: 'string',
      description:
        'celua.txt copy exported as TF_CELUA for the self-check; omitted uses the engine default '
        + 'lookup. Used by check.',
    },
    process: {
      type: 'string',
      description:
        'Target process name to attach to read-only, such as MockGame.exe; omit it when pid is given. '
        + 'Used by scan and struct-diff.',
    },
    pid: {
      type: 'integer',
      description: 'Target process id, an alternative to process. Used by scan and struct-diff.',
    },
    mode: {
      type: 'string',
      enum: Object.keys(SCAN_MODES),
      default: 'exact',
      description:
        'Pointer-scan stage: exact / unknown-initial / snapshot-pair locate a value, chains resolves a '
        + 'target address, map only builds the pointer map. Used by scan.',
    },
    value: {
      type: 'number',
      description: 'Value to locate with mode=exact. Used by scan.',
    },
    valueType: {
      type: 'string',
      enum: VALUE_TYPES,
      default: '4bytes',
      description: 'Width of the scanned value. Used by scan.',
    },
    targetAddress: {
      type: 'string',
      description:
        'Target address as 0x… or a decimal string; required by mode=chains. Used by scan.',
    },
    maxDepth: {
      type: 'integer',
      description: 'Maximum chain depth, 1 to 4. Used by scan.',
    },
    steps: {
      type: 'string',
      description:
        'JSON array of scan steps for unknown-initial and snapshot-pair, such as '
        + '[{"diff":"decreased"}]. Used by scan.',
    },
    maxLevels: {
      type: 'integer',
      description:
        'writers climb levels, 1 to 16 (maxDepth is accepted as an alias there). Used by scan.',
    },
    offsetWindow: {
      type: 'integer',
      description:
        'writers offset window when an equal pointer breaks the chain, 0 to 256 bytes. Used by scan.',
    },
    timeoutMs: {
      type: 'integer',
      description:
        'writers write-breakpoint wait in ms, 1000 to 600000; it is not the engine process '
        + 'timeout. Used by scan.',
    },
    maxHits: {
      type: 'integer',
      description: 'writers write hits to collect before detaching, 1 to 100. Used by scan.',
    },
    breakpointSize: {
      type: 'integer',
      enum: [0, 1, 2, 4, 8],
      description:
        'writers hardware watchpoint size in bytes; 0 picks the pointer width. Used by scan.',
    },
    anchor: {
      type: 'string',
      description:
        'Existing anchor JSON (workspace-relative) to skip the live write capture. Used by scan.',
    },
    size: {
      type: 'integer',
      description: 'Structure size in bytes, 1 to 4096. Used by struct-diff.',
    },
    instances: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Instances to compare, each "label=0xADDR[:tag]" or a pointer-scan chain JSON file. Used by '
        + 'struct-diff.',
    },
    chains: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Pointer-scan chain documents (JSON text or a path) whose finalAddress becomes an instance. '
        + 'Used by struct-diff.',
    },
    samples: {
      type: 'integer',
      description: 'Samples per instance, 1 to 10. Used by struct-diff.',
    },
    fragment: {
      type: 'object',
      additionalProperties: true,
      description:
        'Code-inject block to build and validate against the engine rules (anchor, condition, action, '
        + 'preserveOriginal); a JSON string is accepted too. Used by inject.',
    },
    root: {
      type: 'string',
      description:
        'Static root of a pointer path: "0x100346CA0" or "Module+0x346CA0". Re-resolved every tick. '
        + 'Used by lock and reapply.',
    },
    offsets: {
      type: 'array',
      items: { type: 'integer' },
      description:
        'Forward-walk offsets for root (last element contains the field offset), e.g. [16,24,0,24]. '
        + 'A "0x10,0x18,0x0,0x18" string or JSON array text is accepted too. Used by lock and reapply.',
    },
    intervalMs: {
      type: 'integer',
      description: 'Write interval in milliseconds (default 5). Used by lock and reapply.',
    },
    durationMs: {
      type: 'integer',
      description: 'How long to keep writing, in milliseconds (default 1000). Used by lock and reapply.',
    },
    maxWrites: {
      type: 'integer',
      description: 'Stop after this many successful writes. Used by lock.',
    },
    entry: {
      type: 'string',
      description:
        'Function entry VA ("Module+0x4BB70") whose first bytes get the jump stub. Used by hook and reapply.',
    },
    prologue: {
      type: 'string',
      description:
        'Hex of the exact bytes the stub will overwrite (>=12, must end on an instruction boundary). '
        + 'The replayed length must equal this length. Used by hook and reapply.',
    },
    condition: {
      type: 'string',
      description:
        'JSON of the guard evaluated in the cave, e.g. {"kind":"dword","offset":20,"equals":1} '
        + '(kind: byte|dword|always; register is rcx). Used by hook and reapply.',
    },
    writes: {
      type: 'string',
      description:
        'JSON array of field writes executed when the guard matches, e.g. '
        + '[{"offset":168,"size":4,"value":1}]; when empty the stub just returns. Used by hook and reapply.',
    },
    register: {
      type: 'string',
      description: 'Object register holding the first argument at entry (default "rcx"; x64 only).',
    },
    hookOp: {
      type: 'string',
      enum: ['apply', 'verify', 'revert'],
      description: 'Hook operation (default apply). Used by hook.',
    },
    cave: {
      type: 'string',
      description: 'Code-cave address returned by a previous apply, required by hookOp=verify.',
    },
    imageName: {
      type: 'string',
      description:
        'Process image name to watch for a new pid, e.g. "SampleGame.exe". Used by reapply.',
    },
    pollMs: {
      type: 'integer',
      description: 'Poll interval in milliseconds for the restart watch (default 300). Used by reapply.',
    },
    maxApplies: {
      type: 'integer',
      description: 'How many new-process generations to patch (default 1). Used by reapply.',
    },
  },
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    status: { type: 'string', enum: ['ok', 'error'] },
    action: { type: 'string', enum: ACTIONS },
    exitCode: {
      type: 'integer',
      description: 'Engine exit code passed through; -1 when no engine process ran.',
    },
    spec: {
      type: 'object',
      additionalProperties: true,
      properties: {
        path: { type: 'string' },
        trainerName: { type: 'string' },
        processName: { type: 'string' },
        groups: { type: 'integer' },
        features: { type: 'integer' },
      },
    },
    artifacts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          format: { type: 'string' },
          path: { type: 'string' },
          bytes: { type: 'integer' },
        },
      },
    },
    artifactsOmitted: { type: 'integer' },
    check: {
      type: 'object',
      additionalProperties: true,
      properties: {
        sections: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              name: { type: 'string' },
              passed: { type: 'integer' },
              failed: { type: 'integer' },
              skipped: { type: 'integer' },
            },
          },
        },
        failures: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              section: { type: 'string' },
              target: { type: 'string' },
              detail: { type: 'string' },
            },
          },
        },
        failuresOmitted: { type: 'integer' },
        sectionsOmitted: { type: 'integer' },
        reportPath: { type: 'string' },
      },
    },
    specs: {
      type: 'object',
      additionalProperties: true,
      properties: {
        dir: { type: 'string' },
        count: { type: 'integer' },
      },
    },
    template: { type: 'string' },
    scan: {
      type: 'object',
      additionalProperties: true,
      properties: {
        capability: { type: 'string' },
        stage: { type: 'string' },
        ok: { type: 'boolean' },
        chainCount: { type: 'integer' },
        truncated: { type: 'boolean' },
        chainsOmitted: { type: 'integer' },
        results: { type: 'integer' },
        chains: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              id: { type: 'string' },
              base: { type: 'string' },
              baseRva: { type: 'integer' },
              offsets: { type: 'array', items: { type: 'integer' } },
              depth: { type: 'integer' },
              origin: { type: 'string' },
              fieldOffset: { type: 'integer' },
              normalization: { type: 'string' },
              relocationVerified: { type: 'boolean' },
              confidence: { type: 'number' },
              usable: { type: 'boolean' },
              verifyOk: { type: 'boolean' },
              warnings: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        origin: { type: 'string' },
        fieldOffsetHint: { type: 'string' },
        bfsFallback: { type: 'boolean' },
        relocationVerified: { type: 'boolean' },
        preservedLastSuccess: { type: 'string' },
        anchor: {
          type: 'object',
          additionalProperties: true,
          properties: {
            moduleRva: { type: 'integer' },
            fieldOffset: { type: 'integer' },
            baseRegister: { type: 'string' },
            baseRegisterIsTarget: { type: 'boolean' },
            instruction: { type: 'string' },
          },
        },
        warnings: { type: 'array', items: { type: 'string' } },
        path: { type: 'string' },
      },
    },
    specSnippets: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          type: { type: 'string' },
          base: { type: 'string' },
          pointer: { type: 'array', items: { type: 'integer' } },
        },
      },
    },
    structDiff: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        groupMode: { type: 'boolean' },
        fields: { type: 'array', items: { type: 'object', additionalProperties: true } },
        discriminators: { type: 'array', items: { type: 'object', additionalProperties: true } },
        fieldsOmitted: { type: 'integer' },
        discriminatorsOmitted: { type: 'integer' },
        typeNotes: { type: 'array', items: { type: 'string' } },
        warnings: { type: 'array', items: { type: 'string' } },
        path: { type: 'string' },
      },
    },
    inject: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        mode: { type: 'string' },
        errors: { type: 'array', items: { type: 'object', additionalProperties: true } },
        inject: { type: 'object', additionalProperties: true },
        feature: { type: 'object', additionalProperties: true },
        path: { type: 'string' },
      },
    },
    truncated: { type: 'boolean' },
    engine: {
      type: 'object',
      additionalProperties: true,
      properties: {
        command: { type: 'string' },
        stdoutTail: { type: 'string' },
        stderrHead: { type: 'string' },
      },
    },
    errors: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          path: { type: 'string' },
          message: { type: 'string' },
        },
      },
    },
    errorsOmitted: { type: 'integer' },
    warning: { type: 'string' },
    notes: { type: 'array', items: { type: 'string' } },
    next: { type: 'string' },
  },
}

// ---------------------------------------------------------------------------
// Bounded text helpers
// ---------------------------------------------------------------------------

/** Keep the first `limit` characters. */
function headOf(text, limit) {
  return text.length > limit ? text.slice(0, limit) : text
}

/** Keep the last `limit` characters. */
function tailOf(text, limit) {
  return text.length > limit ? text.slice(text.length - limit) : text
}

/** Bound a list, returning the kept items and how many were dropped. */
function bound(list, limit) {
  const values = Array.isArray(list) ? list : []
  if (values.length <= limit) return { values: [...values], omitted: 0 }
  return { values: values.slice(0, limit), omitted: values.length - limit }
}

/** Render a command line for the `engine.command` echo. */
function renderCommand(command, args) {
  const quote = (value) => {
    const text = String(value)
    return /\s/.test(text) ? `"${text}"` : text
  }
  return [quote(command), ...args.map(quote)].join(' ')
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/** True when `target` is the workspace root or below it. */
function isInside(workspaceDir, target) {
  const rel = path.relative(workspaceDir, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** True when `target` is inside at least one of the roots. */
function isInsideAny(roots, target) {
  return roots.some((root) => isInside(root, target))
}

/** Workspace-relative POSIX path when inside the workspace, else absolute. */
function displayPath(workspaceDir, target) {
  const rel = path.relative(workspaceDir, target)
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join('/')
  }
  return target
}

/** Resolve a user-supplied path against the workspace. */
function resolveFrom(workspaceDir, value) {
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(workspaceDir, value)
}

/** The Harness home: DSH_HOME when set, otherwise ~/.dsh. */
function dshHomeDir() {
  const raw = process.env.DSH_HOME
  return typeof raw === 'string' && raw.trim() !== '' ? path.resolve(raw.trim()) : path.join(os.homedir(), '.dsh')
}

/** Expand a leading `~` path segment against the user home. */
function expandHomeValue(value) {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2))
  return value
}

/** Resolve a configured path: relative values resolve against `baseDir`. */
function resolveConfigPath(baseDir, value, fallback) {
  if (typeof value !== 'string' || value.trim() === '') return fallback
  const expanded = expandHomeValue(value.trim())
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(baseDir, expanded)
}

async function statFile(target) {
  try {
    const st = await fsp.stat(target)
    return st.isFile() ? st : null
  } catch {
    return null
  }
}

/**
 * Resolve a spec name inside the workspace and the engine tree.
 * Absolute paths and `..` segments never reach here: `runGenerate` rejects them
 * first, so the spec cannot point outside the workspace.
 */
async function findSpecPath(settings, specArg) {
  const candidates = [
    path.resolve(settings.workspaceDir, specArg),
    path.join(settings.engineDir, 'specs', specArg),
    path.join(settings.engineDir, specArg),
  ]
  for (const candidate of candidates) {
    if (!isInsideAny([settings.workspaceDir, settings.engineDir], candidate)) continue
    if (await statFile(candidate)) return candidate
  }
  return ''
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function normalizeSettings(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const dshHome = dshHomeDir()
  const workspaceDir = resolveConfigPath(PACKAGE_DIR, raw.workspaceDir, path.resolve(PACKAGE_DIR, '..'))
  const engineDir = resolveConfigPath(workspaceDir, raw.engineDir, path.join(dshHome, 'trainer-factory'))
  const timeoutRaw = Number(raw.timeoutMs)
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0
    ? Math.min(Math.max(Math.trunc(timeoutRaw), 1000), 600000)
    : 120000
  return {
    dshHome,
    workspaceDir,
    engineDir,
    python: typeof raw.python === 'string' && raw.python.trim() !== '' ? raw.python.trim() : 'python',
    powershell:
      typeof raw.powershell === 'string' && raw.powershell.trim() !== ''
        ? raw.powershell.trim()
        : 'powershell',
    cscPath:
      typeof raw.cscPath === 'string' && raw.cscPath.trim() !== '' ? raw.cscPath.trim() : DEFAULT_CSC,
    timeoutMs,
    updateRepo:
      typeof raw.updateRepo === 'string' && raw.updateRepo.trim() !== ''
        ? raw.updateRepo.trim()
        : DEFAULT_UPDATE_REPO,
    updateBranch:
      typeof raw.updateBranch === 'string' && raw.updateBranch.trim() !== ''
        ? raw.updateBranch.trim()
        : DEFAULT_UPDATE_BRANCH,
    autoCheckUpdates: raw.autoCheckUpdates !== false,
    updateBackupDir: resolveConfigPath(
      dshHome,
      raw.updateBackupDir,
      path.join(dshHome, 'trainer-factory-updates', 'backups'),
    ),
  }
}

// ---------------------------------------------------------------------------
// Child processes
// ---------------------------------------------------------------------------

/**
 * Decode child output without guessing wrong.
 *
 * The Python entry points emit UTF-8, but Windows PowerShell 5.1 writes the
 * console code page (cp936 on zh-CN, where the engine's success line uses an em
 * dash). Decode as strict UTF-8 first and fall back to GBK, so a code-page byte
 * cannot turn the whole tail into U+FFFD replacement characters.
 */
function decodeOutput(buffer) {
  if (buffer.length === 0) return ''
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    try {
      return new TextDecoder('gbk').decode(buffer)
    } catch {
      return buffer.toString('utf8')
    }
  }
}

/**
 * Run one child process with a bounded capture and a hard timeout.
 * Resolves with the outcome instead of throwing, so the tool always answers.
 */
function spawnCommand({ command, args, cwd, env, timeoutMs, signal, stdinText }) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { cwd, env, windowsHide: true, shell: false })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      resolve({ code: -1, stdout: '', stderr: message, timedOut: false, spawned: false })
      return
    }

    /* Feed stdin once, then close it so a reader never waits for EOF that never comes. */
    if (child.stdin) {
      try {
        child.stdin.end(typeof stdinText === 'string' ? stdinText : undefined)
      } catch {
        /* the child already exited */
      }
    }

    const out = []
    const err = []
    let outBytes = 0
    let errBytes = 0
    let outTruncated = false
    let errTruncated = false
    let timedOut = false
    let settled = false

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        /* the process may already be gone */
      }
    }, timeoutMs)

    const onAbort = () => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* the process may already be gone */
      }
    }

    const cleanup = () => {
      clearTimeout(timer)
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
    }

    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    const finish = (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        code: typeof code === 'number' ? code : -1,
        stdout: decodeOutput(Buffer.concat(out)),
        stderr: decodeOutput(Buffer.concat(err)),
        timedOut,
        outTruncated,
        errTruncated,
        spawned: true,
      })
    }

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        if (outBytes >= BOUNDS.capture) {
          outTruncated = true
          return
        }
        out.push(chunk)
        outBytes += chunk.length
      })
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (errBytes >= BOUNDS.capture) {
          errTruncated = true
          return
        }
        err.push(chunk)
        errBytes += chunk.length
      })
    }
    child.on('error', (error) => {
      err.push(Buffer.from(String(error instanceof Error ? error.message : error), 'utf8'))
      finish(-1)
    })
    child.on('close', (code) => finish(code))
  })
}

/** Environment for engine children: UTF-8 IO plus the optional celua override. */
function childEnv(settings, celuaPath) {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
  if (celuaPath) env.TF_CELUA = celuaPath
  return env
}

/** Run the planned steps in order, stopping at the first failure. */
async function runSteps(steps, settings, exec, celuaPath) {
  const results = []
  for (const step of steps) {
    const result = await spawnCommand({
      command: step.command,
      args: step.args,
      cwd: settings.workspaceDir,
      env: childEnv(settings, celuaPath),
      timeoutMs: settings.timeoutMs,
      signal: exec ? exec.signal : undefined,
      stdinText: step.stdinText,
    })
    results.push({ ...result, commandLine: renderCommand(step.command, step.args) })
    if (result.code !== 0) break
  }
  return results
}

/** Bounded engine echo shared by every action. */
function engineBlock(results) {
  if (results.length === 0) return {}
  const command = results.map((r) => r.commandLine).join(' ; ')
  const stdout = results.map((r) => r.stdout).join('\n').trim()
  const stderr = results.map((r) => r.stderr).join('\n').trim()
  const block = { command: headOf(command, BOUNDS.command) }
  if (stdout !== '') block.stdoutTail = tailOf(stdout, BOUNDS.stdout)
  if (stderr !== '') block.stderrHead = headOf(stderr, BOUNDS.stderr)
  return block
}

/** Parse the engine error rows (`  - <field path>: <message>`). */
function parseEngineErrors(results) {
  const errors = []
  for (const result of results) {
    for (const line of result.stderr.split(/\r?\n/)) {
      const row = /^\s*-\s+(.*)$/.exec(line)
      if (row && row[1]) {
        const text = row[1].trim()
        const sep = text.indexOf(':')
        if (sep > 0) {
          errors.push({ path: text.slice(0, sep).trim(), message: text.slice(sep + 1).trim() })
        } else {
          errors.push({ path: 'engine', message: text })
        }
        continue
      }
      const head = /^\[error\]\s*(.*)$/.exec(line)
      if (head && head[1]) errors.push({ path: 'engine', message: head[1].trim() })
    }
  }
  return errors
}

// ---------------------------------------------------------------------------
// Result builders
// ---------------------------------------------------------------------------

/** A pre-engine failure: nothing was written and no engine process ran. */
function failure(action, path, message, extra) {
  return { status: 'error', action, exitCode: -1, errors: [{ path, message }], ...extra }
}

/** Turn a raw error into a bounded error row. */
function describeError(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

// ---------------------------------------------------------------------------
// action=generate
// ---------------------------------------------------------------------------

async function runGenerate(settings, input, exec) {
  const specArg = typeof input.spec === 'string' ? input.spec.trim() : ''
  if (specArg === '') return failure('generate', 'spec', 'spec_required')
  if (specArg.length > 512) return failure('generate', 'spec', 'spec_too_long')
  if (path.isAbsolute(specArg) || specArg.split(/[\\/]+/).includes('..')) {
    return failure('generate', 'spec', 'outside_workspace')
  }

  const format = typeof input.format === 'string' && input.format !== '' ? input.format : 'all'
  if (!FORMATS.includes(format)) return failure('generate', 'format', 'invalid_format')

  const outArg = typeof input.out === 'string' && input.out.trim() !== ''
    ? input.out.trim()
    : path.join(settings.engineDir, 'build')
  const outDir = resolveFrom(settings.workspaceDir, outArg)
  if (!isInsideAny([settings.workspaceDir, settings.engineDir], outDir)) {
    return failure('generate', 'out', 'outside_workspace')
  }

  const specPath = await findSpecPath(settings, specArg)
  if (specPath === '') return failure('generate', 'spec', 'spec_not_found')

  const generateScript = path.join(settings.engineDir, 'tools', 'generate.py')
  if (!(await statFile(generateScript))) return failure('generate', 'engineDir', 'engine_missing')

  const wantsExe = format === 'exe' || format === 'all'
  const notes = []
  let exeEnabled = false
  if (wantsExe) {
    if (process.platform !== 'win32') {
      if (format === 'exe') return failure('generate', 'format', 'exe_unsupported_platform')
      notes.push(
        `exe_skipped_platform: this host reports "${process.platform}"; the ct and lua artifacts were still produced. Build the trainer EXE on Windows, where the csc compiler runs.`,
      )
    } else if (!fs.existsSync(settings.cscPath)) {
      if (format === 'exe') return failure('generate', 'cscPath', 'csc_not_found')
      notes.push(
        `exe_skipped_csc_not_found: no C# compiler at "${settings.cscPath}"; the ct and lua artifacts were still produced. Install the .NET Framework compiler, or point the plugin row's cscPath at one, then rerun with format=exe.`,
      )
    } else {
      exeEnabled = true
    }
  }

  const stem = path.basename(specPath, path.extname(specPath))
  const steps = []
  if (format !== 'exe') {
    steps.push({
      command: settings.python,
      args: [generateScript, '--spec', specPath, '--format', format, '--out', outDir],
    })
  }
  if (exeEnabled) {
    const csPath = path.join(outDir, `${stem}.cs`)
    const exePath = path.join(outDir, `${stem}.exe`)
    steps.push({
      command: settings.powershell,
      args: [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(settings.engineDir, 'generators', 'exe', 'generate.ps1'),
        '-Spec',
        specPath,
        '-Out',
        csPath,
      ],
    })
    steps.push({
      command: settings.cscPath,
      args: [
        '/nologo',
        '/target:winexe',
        '/platform:x64',
        `/out:${exePath}`,
        '/r:System.Windows.Forms.dll',
        '/r:System.Drawing.dll',
        '/r:System.Web.Extensions.dll',
        csPath,
      ],
    })
  }

  try {
    await fsp.mkdir(outDir, { recursive: true })
  } catch (error) {
    return failure('generate', 'out', `mkdir_failed: ${describeError(error)}`)
  }

  const results = await runSteps(steps, settings, exec, '')
  const failed = results.find((r) => r.code !== 0)
  const exitCode = failed ? failed.code : 0

  const artifacts = []
  const expected = []
  if (format !== 'exe') {
    expected.push({ format: 'ct', file: path.join(outDir, `${stem}.ct`) })
    expected.push({ format: 'lua', file: path.join(outDir, `${stem}.lua`) })
  }
  if (exeEnabled) {
    expected.push({ format: 'src', file: path.join(outDir, `${stem}.cs`) })
    expected.push({ format: 'exe', file: path.join(outDir, `${stem}.exe`) })
  }
  for (const item of expected) {
    const st = await statFile(item.file)
    if (st) {
      artifacts.push({
        format: item.format,
        path: displayPath(settings.workspaceDir, item.file),
        bytes: st.size,
      })
    }
  }
  const boundedArtifacts = bound(artifacts, BOUNDS.artifacts)

  const summary = await specSummary(specPath, settings)
  const result = {
    status: failed ? 'error' : 'ok',
    action: 'generate',
    exitCode: failed && failed.timedOut ? -1 : exitCode,
    spec: summary,
    artifacts: boundedArtifacts.values,
    engine: engineBlock(results),
  }
  if (boundedArtifacts.omitted > 0) result.artifactsOmitted = boundedArtifacts.omitted
  if (failed && failed.timedOut) {
    result.errors = [{ path: 'engine', message: `timeout after ${settings.timeoutMs} ms` }]
  } else if (failed) {
    const parsed = parseEngineErrors(results)
    const bounded = bound(
      parsed.length > 0 ? parsed : [{ path: 'engine', message: `engine_exit_${failed.code}` }],
      BOUNDS.errors,
    )
    result.errors = bounded.values
    if (bounded.omitted > 0) result.errorsOmitted = bounded.omitted
  }
  if (notes.length > 0) result.notes = notes
  if (result.status === 'ok') result.next = 'Deliver artifacts[].path to the user.'
  return result
}

/** Read a bounded spec summary so the caller need not reopen the file. */
async function specSummary(specPath, settings) {
  const summary = { path: displayPath(settings.workspaceDir, specPath) }
  try {
    const text = await fsp.readFile(specPath, 'utf8')
    const data = JSON.parse(text)
    if (typeof data.trainerName === 'string') summary.trainerName = data.trainerName
    if (typeof data.processName === 'string') summary.processName = data.processName
    if (Array.isArray(data.groups)) summary.groups = data.groups.length
    if (Array.isArray(data.features)) summary.features = data.features.length
  } catch {
    /* the engine reports malformed specs; the summary stays path-only */
  }
  return summary
}

// ---------------------------------------------------------------------------
// action=check
// ---------------------------------------------------------------------------

/** Parse the self-check report text into per-section counters and failures. */
function parseCheckReport(text) {
  const sections = new Map()
  const failures = []
  let current = ''
  const sectionFor = (name) => {
    if (!sections.has(name)) {
      sections.set(name, { name, passed: 0, failed: 0, skipped: 0 })
    }
    return sections.get(name)
  }
  for (const line of text.split(/\r?\n/)) {
    const header = /^\[(.+)\]\s*$/.exec(line.trim())
    if (header) {
      current = header[1].trim()
      sectionFor(current)
      continue
    }
    const row = /^\s{2}(PASS|FAIL|SKIP)\s+(.*)$/.exec(line)
    if (!row) continue
    const entry = sectionFor(current)
    const rest = row[2]
    const sep = rest.indexOf('  — ')
    const target = sep >= 0 ? rest.slice(0, sep).trim() : rest.trim()
    const detail = sep >= 0 ? rest.slice(sep + 4).trim() : ''
    if (row[1] === 'PASS') entry.passed += 1
    else if (row[1] === 'SKIP') entry.skipped += 1
    else {
      entry.failed += 1
      failures.push({ section: current, target, detail })
    }
  }
  return { sections: [...sections.values()], failures }
}

async function runCheck(settings, input, exec) {
  const checkScript = path.join(settings.engineDir, 'tools', 'check.py')
  if (!(await statFile(checkScript))) return failure('check', 'engineDir', 'engine_missing')

  let celuaPath = ''
  if (typeof input.celuaPath === 'string' && input.celuaPath.trim() !== '') {
    celuaPath = resolveFrom(settings.workspaceDir, input.celuaPath.trim())
  }

  const results = await runSteps(
    [{ command: settings.python, args: [checkScript] }],
    settings,
    exec,
    celuaPath,
  )
  const last = results[results.length - 1]
  const reportText = last ? last.stdout : ''
  const parsed = parseCheckReport(reportText)

  const specsDir = path.join(settings.engineDir, 'specs')
  let specCount = 0
  try {
    const entries = await fsp.readdir(specsDir)
    specCount = entries.filter((name) => name.toLowerCase().endsWith('.json')).length
  } catch {
    specCount = 0
  }

  const result = {
    status: last && last.code === 0 ? 'ok' : 'error',
    action: 'check',
    exitCode: last ? (last.timedOut ? -1 : last.code) : -1,
    specs: { dir: displayPath(settings.workspaceDir, specsDir), count: specCount },
    check: {},
    engine: engineBlock(results),
  }

  const boundedSections = bound(parsed.sections, 16)
  result.check.sections = boundedSections.values
  if (boundedSections.omitted > 0) result.check.sectionsOmitted = boundedSections.omitted
  const boundedFailures = bound(parsed.failures, BOUNDS.failures)
  result.check.failures = boundedFailures.values
  if (boundedFailures.omitted > 0) result.check.failuresOmitted = boundedFailures.omitted
  const skippedTotal = parsed.sections.reduce((sum, section) => sum + section.skipped, 0)
  if (skippedTotal > 0) {
    result.warning = `check skipped ${skippedTotal} assertion group(s); see check.sections and check.reportPath`
  }

  if (reportText.trim() !== '') {
    const reportPath = path.join(settings.engineDir, 'build', 'check-report.txt')
    try {
      await fsp.mkdir(path.dirname(reportPath), { recursive: true })
      await fsp.writeFile(reportPath, reportText, 'utf8')
      result.check.reportPath = displayPath(settings.workspaceDir, reportPath)
    } catch {
      /* the bounded report stays inline through engine.stdoutTail */
    }
  }

  if (last && last.timedOut) {
    result.errors = [{ path: 'engine', message: `timeout after ${settings.timeoutMs} ms` }]
  } else if (!last || last.code !== 0) {
    const parsedErrors = parseEngineErrors(results)
    const bounded = bound(
      parsedErrors.length > 0
        ? parsedErrors
        : [{ path: 'engine', message: `engine_exit_${last ? last.code : -1}` }],
      BOUNDS.errors,
    )
    result.errors = bounded.values
    if (bounded.omitted > 0) result.errorsOmitted = bounded.omitted
  }
  return result
}

// ---------------------------------------------------------------------------
// action=template
// ---------------------------------------------------------------------------

/** A minimal spec that passes engine validation: one group, one feature per source type. */
function buildSkeleton(trainerName, processName) {
  return {
    specVersion: '1.0',
    trainerName,
    processName,
    description:
      'Starter Trainer Spec: replace the placeholder AOB pattern, module offsets, value types and '
      + 'values with the ones you measured, then run action=generate.',
    settings: { autoAttach: true, topmost: true, lockPollMs: 200 },
    groups: [{ id: 'main', label: 'Main' }],
    features: [
      {
        id: 'aob-feature',
        name: 'AOB feature',
        group: 'main',
        source: {
          type: 'aob',
          aob: '48 8B 05 ?? ?? ?? ?? 48 85 C0',
          aobOffset: 0,
          aobResult: 'rip-relative',
        },
        valueType: '4bytes',
        value: 100,
        hotkey: 'F1',
        lock: true,
        description: 'Placeholder: aobOffset 0 and aobResult rip-relative read the disp32 of the pattern.',
      },
      {
        id: 'pointer-feature',
        name: 'Pointer feature',
        group: 'main',
        source: { type: 'pointer', base: 'Game.exe+0x1000', pointer: [0, 16] },
        valueType: 'float',
        value: 100.0,
        hotkey: 'F2',
        lock: false,
      },
      {
        id: 'absolute-feature',
        name: 'Absolute feature',
        group: 'main',
        source: { type: 'absolute', address: 'Game.exe+0x1010' },
        valueType: 'byte',
        value: 1,
        hotkey: null,
        lock: false,
      },
    ],
  }
}

async function runTemplate(settings, input) {
  const trainerName = typeof input.trainerName === 'string' && input.trainerName.trim() !== ''
    ? input.trainerName.trim()
    : 'My Trainer'
  if (trainerName.length > 64) return failure('template', 'trainerName', 'too_long')

  const processName = typeof input.processName === 'string' && input.processName.trim() !== ''
    ? input.processName.trim()
    : 'Game.exe'
  if (processName.length > 128) return failure('template', 'processName', 'too_long')
  if (!processName.toLowerCase().endsWith('.exe')) {
    return failure('template', 'processName', 'must_end_with_exe')
  }

  const skeleton = buildSkeleton(trainerName, processName)
  const text = `${JSON.stringify(skeleton, null, 2)}\n`
  const summary = {
    trainerName,
    processName,
    groups: skeleton.groups.length,
    features: skeleton.features.length,
  }
  const notes = [
    'Placeholder AOB pattern, module offsets and values: calibrate them against the real target. '
    + 'The engine mock reports the RVAs its sample spec expects through '
    + '`trainer-factory/build/out/MockGame.exe --print-rvas` after it is built with '
    + '`trainer-factory/build/build.ps1`.',
    'Values must stay inside their valueType range; the skeleton uses 4bytes/float/byte defaults.',
  ]

  const target = typeof input.path === 'string' && input.path.trim() !== '' ? input.path.trim() : ''
  if (target === '') {
    const clipped = text.length > BOUNDS.template
    return {
      status: 'ok',
      action: 'template',
      exitCode: 0,
      spec: summary,
      template: clipped ? text.slice(0, BOUNDS.template) : text,
      truncated: clipped,
      notes,
      next: 'Fill the skeleton, then call action=generate.',
    }
  }

  const dest = resolveFrom(settings.workspaceDir, target)
  if (!isInside(settings.workspaceDir, dest)) return failure('template', 'path', 'outside_workspace')
  if (fs.existsSync(dest)) return failure('template', 'path', 'path_exists')

  try {
    await fsp.mkdir(path.dirname(dest), { recursive: true })
    await fsp.writeFile(dest, text, { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    return failure('template', 'path', `write_failed: ${describeError(error)}`)
  }
  const st = await statFile(dest)
  return {
    status: 'ok',
    action: 'template',
    exitCode: 0,
    spec: { path: displayPath(settings.workspaceDir, dest), ...summary },
    artifacts: [
      { format: 'spec', path: displayPath(settings.workspaceDir, dest), bytes: st ? st.size : text.length },
    ],
    notes,
    next: 'Fill the written spec, then call action=generate.',
  }
}

// ---------------------------------------------------------------------------
// Tool definition and registration
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Read-only panel state (the Client half renders it)
// ---------------------------------------------------------------------------

/** One spec file: name, path, and the counts the panel shows. */
async function readSpecSummary(file, settings) {
  const summary = { name: path.basename(file), path: displayPath(settings.workspaceDir, file) }
  try {
    const data = JSON.parse(await fsp.readFile(file, 'utf8'))
    if (typeof data.trainerName === 'string') summary.trainerName = data.trainerName
    if (typeof data.processName === 'string') summary.processName = data.processName
    if (Array.isArray(data.groups)) summary.groups = data.groups.length
    if (Array.isArray(data.features)) summary.features = data.features.length
  } catch (error) {
    summary.error = describeError(error).slice(0, 200)
  }
  return summary
}

/** Every spec under `<engineDir>/specs`, bounded. */
async function listSpecs(settings) {
  const dir = path.join(settings.engineDir, 'specs')
  const result = { dir: displayPath(settings.workspaceDir, dir), count: 0, truncated: false, items: [] }
  let names = []
  try {
    names = (await fsp.readdir(dir)).filter((name) => name.toLowerCase().endsWith('.json')).sort()
  } catch {
    return result
  }
  result.count = names.length
  const kept = names.slice(0, STATE_BOUNDS.specs)
  result.truncated = kept.length < names.length
  for (const name of kept) result.items.push(await readSpecSummary(path.join(dir, name), settings))
  return result
}

/** Generated artifacts under `<engineDir>/build`, newest first, bounded. */
async function listArtifacts(settings) {
  const extensions = new Set(['.ct', '.lua', '.exe'])
  const found = []
  let scanned = 0
  let depthLimited = false
  const walk = async (dir, depth) => {
    if (scanned >= STATE_BOUNDS.scanned) return
    let entries = []
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (scanned >= STATE_BOUNDS.scanned) return
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth + 1 >= STATE_BOUNDS.depth) {
          /* a directory sits at the deepest level we walk: entries below it are
           * not counted, so the answer says so instead of looking complete */
          depthLimited = true
          continue
        }
        await walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      const extension = path.extname(entry.name).toLowerCase()
      if (!extensions.has(extension)) continue
      scanned += 1
      try {
        const st = await fsp.stat(full)
        found.push({
          format: extension.slice(1),
          path: displayPath(settings.workspaceDir, full),
          bytes: st.size,
          modifiedAt: new Date(st.mtimeMs).toISOString(),
        })
      } catch {
        /* a file that vanished mid-scan is simply absent */
      }
    }
  }
  await walk(path.join(settings.engineDir, 'build'), 0)
  found.sort((left, right) => (left.modifiedAt < right.modifiedAt ? 1 : left.modifiedAt > right.modifiedAt ? -1 : 0))
  const kept = found.slice(0, STATE_BOUNDS.artifacts)
  const scanLimited = scanned >= STATE_BOUNDS.scanned
  return {
    count: found.length,
    depthLimit: STATE_BOUNDS.depth,
    truncated: kept.length < found.length,
    incomplete: depthLimited || scanLimited,
    items: kept,
  }
}

/** The last saved self-check report: verdict, counts, and its section names. */
async function readCheckSummary(settings) {
  const file = path.join(settings.engineDir, 'build', 'check-report.txt')
  const summary = { path: displayPath(settings.workspaceDir, file), present: false }
  const st = await statFile(file)
  if (!st) return summary
  summary.present = true
  summary.bytes = st.size
  summary.modifiedAt = new Date(st.mtimeMs).toISOString()
  try {
    const text = await fsp.readFile(file, 'utf8')
    const verdict = /结果:\s*(PASS|FAIL)\s*—\s*(\d+)\s*项通过\s*\/\s*(\d+)\s*项失败\s*\/\s*(\d+)\s*项跳过/.exec(text)
    if (verdict) {
      summary.verdict = verdict[1]
      summary.passed = Number(verdict[2])
      summary.failed = Number(verdict[3])
      summary.skipped = Number(verdict[4])
    }
    const sections = []
    for (const match of text.matchAll(/^\[(.+?)\]\s*$/gm)) {
      sections.push(match[1].trim())
      if (sections.length >= STATE_BOUNDS.sections) break
    }
    if (sections.length > 0) summary.sections = sections
  } catch (error) {
    summary.error = describeError(error).slice(0, 200)
  }
  return summary
}

/** The newest saved pointer-scan result under build/scan, bounded for the panel. */
async function readLatestScan(settings) {
  const dir = path.join(settings.engineDir, 'build', 'scan')
  const summary = { dir: displayPath(settings.workspaceDir, dir), present: false }
  let names = []
  try {
    names = (await fsp.readdir(dir)).filter((name) => name.toLowerCase().endsWith('.pointer-scan.json'))
  } catch {
    return summary
  }
  let newest = null
  let newestAt = 0
  for (const name of names.slice(0, STATE_BOUNDS.scanned)) {
    const st = await statFile(path.join(dir, name))
    if (!st) continue
    if (st.mtimeMs > newestAt) {
      newestAt = st.mtimeMs
      newest = name
    }
  }
  if (!newest) return summary
  const file = path.join(dir, newest)
  summary.present = true
  summary.path = displayPath(settings.workspaceDir, file)
  summary.modifiedAt = new Date(newestAt).toISOString()
  try {
    const doc = JSON.parse(await fsp.readFile(file, 'utf8'))
    if (typeof doc.capability === 'string') summary.capability = doc.capability
    if (typeof doc.stage === 'string') summary.stage = doc.stage
    if (typeof doc.ok === 'boolean') summary.ok = doc.ok
    const chains = Array.isArray(doc.chains) ? doc.chains : []
    if (Number.isInteger(doc.chainCount)) summary.chainCount = doc.chainCount
    else if (chains.length > 0) summary.chainCount = chains.length
    summary.chains = chains.slice(0, STATE_BOUNDS.chains).map(summarizeChain)
    if (chains.length > summary.chains.length) summary.chainsOmitted = chains.length - summary.chains.length
  } catch (error) {
    summary.error = describeError(error).slice(0, 200)
  }
  return summary
}

/** Version of the installed package, read fresh so an online update is reflected immediately. */
function currentPackageVersion() {
  const manifest = readManifest(PACKAGE_DIR)
  return manifest && typeof manifest.version === 'string' ? manifest.version : '0.0.0'
}

/** Shared update state and the single-flight runner behind the tool, route and panel. */
function createUpdateManager(settings) {
  const state = {
    status: 'idle',
    currentVersion: currentPackageVersion(),
    latestVersion: null,
    updateAvailable: false,
    localNewer: false,
    checkedAt: null,
    error: null,
  }
  const options = {
    packageDir: PACKAGE_DIR,
    repo: settings.updateRepo,
    branch: settings.updateBranch,
    backupRoot: settings.updateBackupDir,
    timeoutMs: Math.min(settings.timeoutMs, 30000),
  }
  let queue = Promise.resolve()
  const remember = (result) => {
    state.currentVersion = currentPackageVersion()
    if (result && result.status === 'ok') {
      state.latestVersion = typeof result.latestVersion === 'string' ? result.latestVersion : state.latestVersion
      state.updateAvailable = result.updateAvailable === true
      state.localNewer = result.localNewer === true
      state.checkedAt = typeof result.checkedAt === 'string' ? result.checkedAt : new Date().toISOString()
      state.error = null
      state.status = result.updated === true
        ? 'updated'
        : result.updateAvailable === true
          ? 'available'
          : result.localNewer === true
            ? 'local-newer'
            : 'up-to-date'
    } else {
      state.status = 'error'
      state.error = result && Array.isArray(result.errors) && result.errors[0]
        ? String(result.errors[0].message)
        : 'update_failed'
    }
    return result
  }
  const run = (args) => {
    const input = args !== null && typeof args === 'object' ? args : {}
    const mode = input.mode === 'install' ? 'install' : 'check'
    const force = input.force === true
    /* Serialize update work: a manual check/install waits for the startup check
     * instead of failing with a busy error, and an install never overlaps a check. */
    const task = queue.then(async () => {
      try {
        if (mode === 'install') return remember(await installUpdate({ ...options, force }))
        const result = await checkUpdate(options)
        return remember({ status: 'ok', mode: 'check', ...result })
      } catch (error) {
        return remember({ status: 'error', mode, errors: [{ path: 'update', message: describeError(error) }] })
      }
    })
    queue = task.catch(() => {})
    return task
  }
  return {
    run,
    check: () => run({ mode: 'check' }),
    snapshot: () => ({ ...state, currentVersion: currentPackageVersion() }),
  }
}

/** One snapshot of the real workspace state for the sidebar panel. */
async function collectState(settings, updateManager) {
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    version: currentPackageVersion(),
    workspace: settings.workspaceDir,
    engineDir: settings.engineDir,
    enginePresent: (await statFile(path.join(settings.engineDir, 'tools', 'generate.py'))) !== null,
    specs: await listSpecs(settings),
    artifacts: await listArtifacts(settings),
    check: await readCheckSummary(settings),
    scan: await readLatestScan(settings),
    update: updateManager ? updateManager.snapshot() : null,
  }
}

/** Answer the panel's GET request; read-only, never throws. */
async function handleStateRequest(req, res, settings, updateManager) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' })
    res.end()
    return
  }
  let body
  try {
    body = JSON.stringify(await collectState(settings, updateManager))
  } catch (error) {
    body = JSON.stringify({
      ok: false,
      generatedAt: new Date().toISOString(),
      error: describeError(error).slice(0, 300),
    })
  }
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(req.method === 'HEAD' ? undefined : body)
}

/** Answer the panel's POST update request (`mode=check|install`). */
async function handleUpdateRequest(req, res, updateManager) {
  const respond = (code, payload) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(payload))
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST' })
    res.end()
    return
  }
  let raw = ''
  try {
    for await (const chunk of req) {
      raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      if (raw.length > 8192) throw new Error('body_too_large')
    }
  } catch (error) {
    respond(400, { status: 'error', errors: [{ path: 'request', message: describeError(error) }] })
    return
  }
  let input = {}
  if (raw.trim() !== '') {
    try {
      const parsed = JSON.parse(raw)
      input = parsed !== null && typeof parsed === 'object' ? parsed : {}
    } catch {
      respond(400, { status: 'error', errors: [{ path: 'request', message: 'invalid_json' }] })
      return
    }
  }
  if (!updateManager) {
    respond(503, { status: 'error', errors: [{ path: 'update', message: 'updater_unavailable' }] })
    return
  }
  const result = await updateManager.run(input)
  const busy = result && Array.isArray(result.errors) && result.errors[0]
    && result.errors[0].message === 'update_in_progress'
  respond(busy ? 409 : 200, result)
}

/** Artifact extensions the panel lists; a clean removes exactly these files under <engineDir>/build. */
const CLEAN_EXTENSIONS = new Set(['.ct', '.lua', '.exe'])
const CLEAN_BOUNDS = { files: 5000, depth: 8 }

/**
 * Delete generated .ct/.lua/.exe files under <engineDir>/build, matching the
 * panel's artifact definition. Specs, scripts, configs, logs and every file
 * outside that list stay in place; symlinks are never followed or removed.
 */
async function cleanArtifacts(settings) {
  const root = path.join(settings.engineDir, 'build')
  const removed = []
  const failures = []
  let freedBytes = 0
  let truncated = false
  const walk = async (dir, depth) => {
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error && error.code === 'ENOENT') return
      failures.push({ path: displayPath(settings.workspaceDir, dir), message: describeError(error) })
      return
    }
    for (const entry of entries) {
      if (removed.length >= CLEAN_BOUNDS.files) {
        truncated = true
        return
      }
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (depth + 1 > CLEAN_BOUNDS.depth) {
          truncated = true
          continue
        }
        await walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      if (!CLEAN_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue
      let size = 0
      try {
        size = (await fsp.stat(full)).size
      } catch {
        /* an unreadable size does not block the removal */
      }
      try {
        await fsp.unlink(full)
        removed.push(displayPath(settings.workspaceDir, full))
        freedBytes += size
      } catch (error) {
        failures.push({ path: displayPath(settings.workspaceDir, full), message: describeError(error) })
      }
    }
  }
  await walk(root, 0)
  return {
    status: failures.length === 0 ? 'ok' : 'error',
    action: 'clean',
    dir: displayPath(settings.workspaceDir, root),
    removed: removed.length,
    freedBytes,
    removedPaths: removed.slice(0, 50),
    failures: failures.slice(0, 20),
    truncated,
    ...(failures.length > 20 ? { failuresOmitted: failures.length - 20 } : {}),
    ...(failures.length > 0 ? { errors: [{ path: 'clean', message: 'clean_failed_' + failures.length }] } : {}),
    ...(removed.length > 0 ? { warning: 'clean deletes generated artifacts permanently; regenerate with trainer_factory action=generate' } : {}),
  }
}

/** Answer the panel's POST clean request. */
async function handleCleanRequest(req, res, settings) {
  const respond = (code, payload) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(payload))
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST' })
    res.end()
    return
  }
  if (typeof req.resume === 'function') req.resume()
  try {
    respond(200, await cleanArtifacts(settings))
  } catch (error) {
    respond(500, { status: 'error', action: 'clean', errors: [{ path: 'clean', message: describeError(error) }] })
  }
}

/** Register the state route for the lifetime of this plugin row. */
function registerStateRoute(ctx, settings, updateManager) {
  if (!ctx || typeof ctx.inject !== 'function') return undefined
  const disposeInjection = ctx.inject(['webServer'], (scope) => {
    const server = scope && typeof scope.get === 'function'
      ? (scope.webServer ?? scope.get('webServer'))
      : scope && scope.webServer
    if (!server || typeof server.register !== 'function') return undefined
    const disposeStateRoute = server.register({
      kind: 'exact',
      path: STATE_ROUTE,
      handler: (req, res) => {
        handleStateRequest(req, res, settings, updateManager).catch(() => {
          try {
            res.end()
          } catch {
            /* the response is already gone */
          }
        })
      },
    })
    const disposeUpdateRoute = server.register({
      kind: 'exact',
      path: UPDATE_ROUTE,
      handler: (req, res) => {
        handleUpdateRequest(req, res, updateManager).catch(() => {
          try {
            res.end()
          } catch {
            /* the response is already gone */
          }
        })
      },
    })
    const disposeCleanRoute = server.register({
      kind: 'exact',
      path: CLEAN_ROUTE,
      handler: (req, res) => {
        handleCleanRequest(req, res, settings).catch(() => {
          try {
            res.end()
          } catch {
            /* the response is already gone */
          }
        })
      },
    })
    return () => {
      try {
        disposeStateRoute()
      } catch {
        /* the route is already gone */
      }
      try {
        disposeUpdateRoute()
      } catch {
        /* the route is already gone */
      }
      try {
        disposeCleanRoute()
      } catch {
        /* the route is already gone */
      }
    }
  })
  if (typeof disposeInjection !== 'function') return undefined
  return () => {
    try {
      disposeInjection()
    } catch {
      /* the injection is already gone */
    }
  }
}

// ---------------------------------------------------------------------------
// action=scan / action=struct-diff / action=inject  (SCAN-SPEC.md)
// ---------------------------------------------------------------------------

/** Python one-liner that validates a spec or a wrapped inject fragment with the engine's rules. */
const INJECT_VALIDATOR = [
  'import json, sys',
  'sys.path.insert(0, sys.argv[1])',
  'from tools.spec import validate_spec',
  'try:',
  '    data = json.loads(sys.stdin.read() or "{}")',
  'except Exception as exc:',
  '    print(json.dumps({"ok": False, "errors": ["<root>: invalid JSON (%s)" % exc]}))',
  '    raise SystemExit(0)',
  'errors = validate_spec(data)',
  'print(json.dumps({"ok": not errors, "errors": errors}, ensure_ascii=False))',
].join('\n')

/** Attach-target arguments shared by scan and struct-diff. */
function targetArgs(input) {
  const args = []
  const processName = typeof input.process === 'string' ? input.process.trim() : ''
  if (processName !== '') args.push('--process', processName)
  else if (Number.isInteger(input.pid) && input.pid > 0) args.push('--pid', String(input.pid))
  return args
}

/** Pull one JSON object out of engine stdout (the tools print progress lines too). */
function parseEngineJson(text) {
  const trimmed = String(text || '').trim()
  if (trimmed === '') return null
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(trimmed.slice(start, end + 1))
  } catch {
    return null
  }
}

/** SCAN-SPEC §1.3 error rows, bounded. Engine errors arrive as {code, message} objects
 * (scan/struct-diff) or as "field.path: message" strings (spec validation). */
function scanErrors(doc) {
  const rows = []
  for (const error of doc && Array.isArray(doc.errors) ? doc.errors : []) {
    if (rows.length >= BOUNDS.errors) break
    if (typeof error === 'string') {
      const text = error.trim()
      const separator = text.indexOf(':')
      if (separator > 0) {
        rows.push({ path: text.slice(0, separator).trim(), message: text.slice(separator + 1).trim().slice(0, 300) })
      } else {
        rows.push({ path: 'engine', message: text.slice(0, 300) })
      }
      continue
    }
    if (error === null || typeof error !== 'object') continue
    const code = typeof error.code === 'string' ? error.code : 'engine'
    const message = error.message === undefined ? JSON.stringify(error) : String(error.message)
    rows.push({ path: code, message: message.slice(0, 300) })
  }
  return rows
}

/** One chain, bounded to the fields a caller needs (SCAN-SPEC §2.4). */
function summarizeChain(chain) {
  const summary = {}
  if (typeof chain.id === 'string') summary.id = chain.id
  if (typeof chain.base === 'string') summary.base = chain.base
  if (Number.isInteger(chain.baseRva)) summary.baseRva = chain.baseRva
  if (Array.isArray(chain.offsets)) {
    summary.offsets = chain.offsets.filter((value) => Number.isInteger(value)).slice(0, 8)
  }
  if (Number.isInteger(chain.depth)) summary.depth = chain.depth
  if (typeof chain.origin === 'string' && chain.origin !== '') summary.origin = chain.origin
  if (Number.isInteger(chain.fieldOffset)) summary.fieldOffset = chain.fieldOffset
  if (typeof chain.normalization === 'string') summary.normalization = chain.normalization
  if (typeof chain.relocationVerified === 'boolean') summary.relocationVerified = chain.relocationVerified
  if (typeof chain.confidence === 'number') summary.confidence = chain.confidence
  if (typeof chain.usable === 'boolean') summary.usable = chain.usable
  if (chain.verify && typeof chain.verify.ok === 'boolean') summary.verifyOk = chain.verify.ok
  if (Array.isArray(chain.warnings) && chain.warnings.length > 0) {
    summary.warnings = chain.warnings.slice(0, 5).map(String)
  }
  return summary
}

/** SCAN-SPEC §2.5: a chain only becomes a spec source when it is usable. */
function chainSnippet(chain) {
  if (!chain || chain.usable !== true) return null
  if (typeof chain.base !== 'string' || !Array.isArray(chain.offsets) || chain.offsets.length === 0) return null
  const pointer = chain.offsets.filter((value) => Number.isInteger(value))
  if (pointer.length === 0) return null
  return { type: 'pointer', base: chain.base, pointer }
}

/** Persist a scan document under build/scan so the panel and later runs can read it. */
async function persistScanDocument(settings, fileName, doc) {
  const dir = path.join(settings.engineDir, 'build', 'scan')
  const target = path.join(dir, fileName)
  /* 失败运行不许覆盖上一次的成功文档（引擎侧同款口径：preservedLastSuccess）。
   * 判据只看磁盘上那份的 ok 字段，不看文件名。 */
  let writeTo = target
  let preserved = ''
  if (doc && doc.ok === false) {
    try {
      const previous = JSON.parse(await fsp.readFile(target, 'utf8'))
      if (previous && previous.ok === true) {
        preserved = target
        writeTo = `${target.replace(/\.json$/i, '')}.failed.json`
      }
    } catch {
      /* 没有旧文件或旧文件损坏 → 直接写目标路径 */
    }
  }
  try {
    await fsp.mkdir(dir, { recursive: true })
    await fsp.writeFile(writeTo, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  } catch {
    return { path: '', preservedLastSuccess: '' }
  }
  return {
    path: displayPath(settings.workspaceDir, writeTo),
    preservedLastSuccess: preserved === '' ? '' : displayPath(settings.workspaceDir, preserved),
  }
}

/** Turn a label into a safe file stem. */
function scanFileStem(settings, input, capability) {
  const label = typeof input.process === 'string' && input.process.trim() !== ''
    ? input.process.trim()
    : `pid-${input.pid}`
  const mode = capability === 'pointer-scan' && typeof input.mode === 'string' ? `.${input.mode}` : ''
  /* writers 按目标地址分开存：一次超时的负例不该把上一次成功的 anchor/链覆盖掉 */
  let target = ''
  if (capability === 'pointer-scan' && input.mode === 'writers'
      && typeof input.targetAddress === 'string' && input.targetAddress.trim() !== '') {
    target = `.${input.targetAddress.trim().replace(/^0x/i, '').toUpperCase()}`
  }
  return `${label}${mode}${target}.${capability}.json`.replace(/[^A-Za-z0-9._-]/g, '-')
}

async function runScan(settings, input, exec) {
  const mode = typeof input.mode === 'string' && input.mode !== '' ? input.mode : 'exact'
  if (!Object.prototype.hasOwnProperty.call(SCAN_MODES, mode)) {
    return failure('scan', 'mode', 'invalid_mode')
  }
  const script = path.join(settings.engineDir, 'tools', 'pointer_scan.py')
  if (!(await statFile(script))) return failure('scan', 'engineDir', 'engine_missing')

  const args = [script, '--mode', SCAN_MODES[mode]]
  const target = targetArgs(input)
  if (target.length === 0) return failure('scan', 'process', 'target_required')
  args.push(...target)

  if (typeof input.valueType === 'string' && input.valueType !== '') {
    if (!VALUE_TYPES.includes(input.valueType)) return failure('scan', 'valueType', 'invalid_value_type')
    args.push('--value-type', input.valueType)
  }
  if (mode === 'exact') {
    if (typeof input.value !== 'number' || !Number.isFinite(input.value)) {
      return failure('scan', 'value', 'value_required')
    }
    args.push('--value', String(input.value))
  }
  if (mode === 'unknown-initial' || mode === 'snapshot-pair') {
    const steps = typeof input.steps === 'string' ? input.steps.trim() : ''
    if (steps === '') return failure('scan', 'steps', 'steps_required')
    args.push('--steps', steps)
  }
  if (mode === 'chains') {
    const address = typeof input.targetAddress === 'string' ? input.targetAddress.trim() : ''
    if (address === '') return failure('scan', 'targetAddress', 'target_address_required')
    args.push('--target-address', address)
  }
  if (mode === 'writers') {
    /* writer-anchored（SCAN-SPEC §2.6）：没有 targetAddress 就没有断点落点。
     * 只给 value 时不要瞎猜——提示先跑 mode=exact 拿到地址再来。 */
    const address = typeof input.targetAddress === 'string' ? input.targetAddress.trim() : ''
    if (address === '') {
      return failure('scan', 'targetAddress',
        typeof input.value === 'number' ? 'writers_needs_target_address_use_mode_exact_first'
          : 'target_address_required')
    }
    args.push('--target-address', address)
    const levels = input.maxLevels !== undefined ? input.maxLevels : input.maxDepth
    if (levels !== undefined) {
      if (!Number.isInteger(levels) || levels < 1 || levels > 16) {
        return failure('scan', 'maxLevels', 'invalid_max_levels')
      }
      args.push('--max-levels', String(levels))
    }
    if (input.offsetWindow !== undefined) {
      if (!Number.isInteger(input.offsetWindow) || input.offsetWindow < 0 || input.offsetWindow > 256) {
        return failure('scan', 'offsetWindow', 'invalid_offset_window')
      }
      args.push('--max-offset-window', String(input.offsetWindow))
    }
    if (input.timeoutMs !== undefined) {
      if (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 1000 || input.timeoutMs > 600000) {
        return failure('scan', 'timeoutMs', 'invalid_timeout_ms')
      }
      args.push('--timeout-ms', String(input.timeoutMs))
    }
    if (input.maxHits !== undefined) {
      if (!Number.isInteger(input.maxHits) || input.maxHits < 1 || input.maxHits > 100) {
        return failure('scan', 'maxHits', 'invalid_max_hits')
      }
      args.push('--max-hits', String(input.maxHits))
    }
    if (input.breakpointSize !== undefined) {
      if (![0, 1, 2, 4, 8].includes(input.breakpointSize)) {
        return failure('scan', 'breakpointSize', 'invalid_breakpoint_size')
      }
      args.push('--breakpoint-size', String(input.breakpointSize))
    }
    const anchorArg = typeof input.anchor === 'string' ? input.anchor.trim() : ''
    if (anchorArg !== '') {
      if (path.isAbsolute(anchorArg) || anchorArg.split(/[\\/]+/).includes('..')) {
        return failure('scan', 'anchor', 'outside_workspace')
      }
      const anchorPath = path.resolve(settings.workspaceDir, anchorArg)
      if (!isInside(settings.workspaceDir, anchorPath) || !(await statFile(anchorPath))) {
        return failure('scan', 'anchor', 'anchor_not_found')
      }
      args.push('--anchor', anchorPath)
    }
  }
  if (mode !== 'writers' && input.maxDepth !== undefined) {
    if (!Number.isInteger(input.maxDepth) || input.maxDepth < 1 || input.maxDepth > 4) {
      return failure('scan', 'maxDepth', 'invalid_max_depth')
    }
    args.push('--max-depth', String(input.maxDepth))
  }

  const results = await runSteps([{ command: settings.python, args }], settings, exec, '')
  const last = results[results.length - 1]
  const doc = last ? parseEngineJson(last.stdout) : null
  const result = {
    status: last && last.code === 0 && doc && doc.ok === true ? 'ok' : 'error',
    action: 'scan',
    exitCode: last ? (last.timedOut ? -1 : last.code) : -1,
    engine: engineBlock(results),
  }
  if (!doc) {
    result.errors = [{ path: 'engine', message: 'scan_output_unreadable' }]
    return result
  }

  const chains = Array.isArray(doc.chains) ? doc.chains : []
  const kept = chains.slice(0, BOUNDS.chains)
  result.scan = {
    capability: typeof doc.capability === 'string' ? doc.capability : 'pointer-scan',
    stage: typeof doc.stage === 'string' ? doc.stage : '',
    ok: doc.ok === true,
    chainCount: Number.isInteger(doc.chainCount) ? doc.chainCount : chains.length,
    truncated: doc.truncated === true || kept.length < chains.length,
    chains: kept.map(summarizeChain),
  }
  if (Array.isArray(doc.results)) result.scan.results = doc.results.length
  else if (Number.isInteger(doc.foundCount)) result.scan.results = doc.foundCount
  if (typeof doc.origin === 'string' && doc.origin !== '') result.scan.origin = doc.origin
  if (Array.isArray(doc.warnings) && doc.warnings.length > 0) {
    result.scan.warnings = doc.warnings.slice(0, 5).map(String)
  }
  if (kept.length < chains.length) result.scan.chainsOmitted = chains.length - kept.length

  /* writer-anchored（SCAN-SPEC §2.6）：anchor 是"哪条指令写了这个地址"，
   * fieldOffset 是结构内偏移；offsets 末元素已含 fieldOffset（normalization=appended），
   * 所以调用方**不要**再追加一次，否则偏移翻倍。 */
  if (mode === 'writers') {
    const anchor = doc.anchor
    if (anchor && typeof anchor === 'object') {
      const summary = {}
      if (anchor.moduleRva !== undefined && anchor.moduleRva !== null) summary.moduleRva = anchor.moduleRva
      if (Number.isInteger(anchor.fieldOffset)) summary.fieldOffset = anchor.fieldOffset
      if (typeof anchor.baseRegister === 'string') summary.baseRegister = anchor.baseRegister
      if (typeof anchor.baseRegisterIsTarget === 'boolean') {
        summary.baseRegisterIsTarget = anchor.baseRegisterIsTarget
      }
      if (typeof anchor.instruction === 'string') summary.instruction = anchor.instruction
      result.scan.anchor = summary
      const printable = Number.isInteger(anchor.fieldOffset)
        ? `0x${anchor.fieldOffset.toString(16).toUpperCase()}`
        : '0x0'
      result.scan.fieldOffsetHint = `offsets already end with the field offset (${printable}); `
        + 'do not append it again'
    } else {
      result.scan.anchor = null
    }
  }

  const snippets = kept.map(chainSnippet).filter((snippet) => snippet !== null)
  if (snippets.length > 0) result.specSnippets = snippets

  /* §2.6 口径三字段（TF-57-02）：bfsFallback 恒 false（v1 不回退 BFS）、
   * relocationVerified 表示"搬家后仍可解且值对得上"，preservedLastSuccess 是失败运行
   * 没覆盖掉的那份旧成功文档。 */
  if (typeof doc.bfsFallback === 'boolean') result.scan.bfsFallback = doc.bfsFallback
  if (typeof doc.relocationVerified === 'boolean') {
    result.scan.relocationVerified = doc.relocationVerified
  }
  if (typeof doc.preservedLastSuccess === 'string' && doc.preservedLastSuccess !== '') {
    result.scan.preservedLastSuccess = doc.preservedLastSuccess
  }

  const stored = await persistScanDocument(settings, scanFileStem(settings, input, 'pointer-scan'), doc)
  if (stored.path !== '') result.scan.path = stored.path
  if (stored.preservedLastSuccess !== '') {
    result.scan.preservedLastSuccess = stored.preservedLastSuccess
  }

  const errors = scanErrors(doc)
  if (errors.length > 0) result.errors = errors
  return result
}

async function runStructDiff(settings, input, exec) {
  const script = path.join(settings.engineDir, 'tools', 'struct_diff.py')
  if (!(await statFile(script))) return failure('struct-diff', 'engineDir', 'engine_missing')

  const args = [script]
  const target = targetArgs(input)
  if (target.length > 0) args.push(...target)
  if (input.size !== undefined) {
    if (!Number.isInteger(input.size) || input.size < 1 || input.size > 4096) {
      return failure('struct-diff', 'size', 'invalid_size')
    }
    args.push('--size', String(input.size))
  }
  if (input.samples !== undefined) {
    if (!Number.isInteger(input.samples) || input.samples < 1 || input.samples > 10) {
      return failure('struct-diff', 'samples', 'invalid_samples')
    }
    args.push('--samples', String(input.samples))
  }
  const instances = Array.isArray(input.instances) ? input.instances : []
  const chains = Array.isArray(input.chains) ? input.chains : []
  for (const instance of instances) {
    if (typeof instance === 'string' && instance.trim() !== '') args.push('--instance', instance.trim())
  }
  for (const chain of chains) {
    if (typeof chain === 'string' && chain.trim() !== '') args.push('--chain', chain.trim())
  }
  if (instances.length === 0 && chains.length === 0) {
    return failure('struct-diff', 'instances', 'instances_required')
  }

  const results = await runSteps([{ command: settings.python, args }], settings, exec, '')
  const last = results[results.length - 1]
  const doc = last ? parseEngineJson(last.stdout) : null
  const result = {
    status: last && last.code === 0 && doc && doc.ok === true ? 'ok' : 'error',
    action: 'struct-diff',
    exitCode: last ? (last.timedOut ? -1 : last.code) : -1,
    engine: engineBlock(results),
  }
  if (!doc) {
    result.errors = [{ path: 'engine', message: 'struct_diff_output_unreadable' }]
    return result
  }

  const fields = Array.isArray(doc.fields) ? doc.fields : []
  const discriminators = Array.isArray(doc.discriminators) ? doc.discriminators : []
  const keptFields = fields.slice(0, BOUNDS.fields)
  const keptDiscriminators = discriminators.slice(0, BOUNDS.discriminators)
  result.structDiff = {
    ok: doc.ok === true,
    groupMode: doc.groupMode === true,
    fields: keptFields.map((field) => ({
      offset: field.offset,
      size: field.size,
      type: field.type,
      confidence: field.confidence,
      differs: field.differs === true,
      likelyPadding: field.likelyPadding === true,
    })),
    discriminators: keptDiscriminators.map((entry) => ({
      offset: entry.offset,
      size: entry.size,
      type: entry.type,
      score: entry.score,
      recommended: entry.recommended === true,
      why: Array.isArray(entry.why) ? entry.why.slice(0, 6).map(String) : [],
      compareTemplate: entry.compareTemplate === undefined ? undefined : entry.compareTemplate,
    })),
  }
  if (keptFields.length < fields.length) {
    result.structDiff.fieldsOmitted = fields.length - keptFields.length
  }
  if (keptDiscriminators.length < discriminators.length) {
    result.structDiff.discriminatorsOmitted = discriminators.length - keptDiscriminators.length
  }
  if (Array.isArray(doc.typeNotes) && doc.typeNotes.length > 0) {
    result.structDiff.typeNotes = doc.typeNotes.slice(0, 5).map(String)
  }
  if (Array.isArray(doc.warnings) && doc.warnings.length > 0) {
    result.structDiff.warnings = doc.warnings.slice(0, 5).map(String)
  }

  const stored = await persistScanDocument(settings, scanFileStem(settings, input, 'struct-diff'), doc)
  if (stored.path !== '') result.structDiff.path = stored.path

  const errors = scanErrors(doc)
  if (errors.length > 0) result.errors = errors
  return result
}

/** A throwaway spec the engine can validate a lone inject fragment against. */
function wrapInjectFragment(fragment) {
  return {
    specVersion: '1.0',
    trainerName: 'Inject fragment probe',
    processName: 'Game.exe',
    groups: [{ id: 'main', label: 'Main' }],
    features: [
      {
        id: 'inject-fragment-probe',
        name: 'Inject fragment probe',
        group: 'main',
        source: { type: 'absolute', address: 'Game.exe+0x1000' },
        valueType: 'byte',
        value: 1,
        lock: false,
        inject: fragment,
      },
    ],
  }
}

async function runInject(settings, input, exec) {
  let payload = null
  let mode = ''
  let specPath = ''

  if (input.fragment !== undefined) {
    let fragment = input.fragment
    if (typeof fragment === 'string') {
      try {
        fragment = JSON.parse(fragment)
      } catch (error) {
        return failure('inject', 'fragment', `invalid_json: ${describeError(error)}`)
      }
    }
    if (fragment === null || typeof fragment !== 'object' || Array.isArray(fragment)) {
      return failure('inject', 'fragment', 'invalid_fragment')
    }
    payload = wrapInjectFragment(fragment)
    mode = 'fragment'
  } else {
    const specArg = typeof input.spec === 'string' ? input.spec.trim() : ''
    if (specArg === '') return failure('inject', 'fragment', 'fragment_or_spec_required')
    if (path.isAbsolute(specArg) || specArg.split(/[\\/]+/).includes('..')) {
      return failure('inject', 'spec', 'outside_workspace')
    }
    const found = await findSpecPath(settings, specArg)
    if (found === '') return failure('inject', 'spec', 'spec_not_found')
    try {
      payload = JSON.parse(await fsp.readFile(found, 'utf8'))
    } catch (error) {
      return failure('inject', 'spec', `invalid_json: ${describeError(error)}`)
    }
    mode = 'spec'
    specPath = found
  }

  const results = await runSteps(
    [{ command: settings.python, args: ['-c', INJECT_VALIDATOR, settings.engineDir], stdinText: JSON.stringify(payload) }],
    settings,
    exec,
    '',
  )
  const last = results[results.length - 1]
  const doc = last ? parseEngineJson(last.stdout) : null
  const errors = doc ? scanErrors(doc) : [{ path: 'engine', message: 'inject_output_unreadable' }]
  const result = {
    status: last && last.code === 0 && doc && doc.ok === true ? 'ok' : 'error',
    action: 'inject',
    exitCode: last ? (last.timedOut ? -1 : last.code) : -1,
    engine: engineBlock(results),
    inject: {
      ok: doc ? doc.ok === true : false,
      mode,
      errors,
    },
  }
  if (mode === 'spec') {
    result.inject.path = displayPath(settings.workspaceDir, specPath)
    const features = Array.isArray(payload.features) ? payload.features : []
    result.inject.features = features.length
    result.inject.injectFeatures = features.filter((feature) => feature && feature.inject !== undefined).length
  } else {
    result.inject.inject = payload.features[0].inject
    result.inject.feature = payload.features[0]
  }
  if (errors.length > 0) result.errors = errors
  return result
}

/** NATIVE-SPEC §2.11: counter for every child process; must stay 0 in native mode. */
let spawnCount = 0

/** Counted spawn: spawnCommand 直接调用 `spawn(...)`，这里从 childProcess 派生并计数（native 模式必须为 0）。 */
const spawn = (...args) => {
  spawnCount += 1
  return childProcess.spawn(...args)
}

// ---------------------------------------------------------------------------
// Native engine (t63): default path, zero external processes
// ---------------------------------------------------------------------------

/** Engine modes accepted through `TF_ENGINE` (NATIVE-SPEC §2.11). */
const ENGINE_MODES = ['native', 'python', 'off']
const E_ENGINE_MODE_UNSUPPORTED = 'E_ENGINE_MODE_UNSUPPORTED'
const E_KOFFI_UNAVAILABLE = 'E_KOFFI_UNAVAILABLE'

/** Every child process must go through spawnChild() so the counter stays honest. */
function resolveEngineMode(env = process.env) {
  const raw = env && env.TF_ENGINE !== undefined ? env.TF_ENGINE : ''
  const text = String(raw).trim().toLowerCase()
  if (text === '') return { mode: 'native', source: 'default' }
  if (ENGINE_MODES.includes(text)) return { mode: text, source: 'env' }
  return {
    mode: 'native',
    source: 'env',
    error: { path: 'engine', message: `E_BAD_PARAM TF_ENGINE 非法值 ${JSON.stringify(String(raw))}（允许 native|python|off）` },
  }
}

let nativeModules = null
let nativeLoadError = null

/** Load the native kernel once; never installs or rebuilds anything (DEP-2). */
async function loadNative() {
  if (nativeModules) return { ok: true, modules: nativeModules }
  if (nativeLoadError) return { ok: false, ...nativeLoadError }
  try {
    const dir = path.join(PACKAGE_DIR, 'native')
    const asUrl = (rel) => pathToFileURL(path.join(dir, rel)).href
    const [win32, scanner, pointermap, writer, structdiff, inject, chainlock, entryhook, reapply,
      specNormalize, radix, ct, lua, exeGen] =
      await Promise.all([
        import(asUrl('win32.js')),
        import(asUrl('scanner.js')),
        import(asUrl('pointermap.js')),
        import(asUrl('writer.js')),
        import(asUrl('structdiff.js')),
        import(asUrl('inject.js')),
        import(asUrl('chainlock.js')),
        import(asUrl('entryhook.js')),
        import(asUrl('reapply.js')),
        import(asUrl('generators/spec-normalize.js')),
        import(asUrl('generators/radix.js')),
        import(asUrl('generators/ct.js')),
        import(asUrl('generators/lua.js')),
        import(asUrl('generators/exe.js')),
      ])
    const inited = win32.init()
    if (!inited || inited.ok !== true) {
      const detail = inited && inited.errors && inited.errors[0] ? inited.errors[0].message : 'init() failed'
      throw new Error(detail)
    }
    nativeModules = { win32, scanner, pointermap, writer, structdiff, inject, chainlock, entryhook, reapply, specNormalize, radix, ct, lua, exeGen, abi: inited.data }
    return { ok: true, modules: nativeModules }
  } catch (error) {
    nativeLoadError = {
      code: E_KOFFI_UNAVAILABLE,
      message:
        `koffi 3.5.0 / 原生内核不可用：${describeError(error)}；`
        + `期望 ${path.join(PACKAGE_DIR, 'native', 'vendor', 'koffi')}（node ABI=${process.versions.modules}，`
        + `arch=${process.arch}，node=${process.version}）。运行期不会尝试 npm install/node-gyp。`,
    }
    return { ok: false, ...nativeLoadError }
  }
}

/** Open a session for one action; the caller must dispose it. */
function nativeSession(modules, input) {
  const desiredPid = Number.isInteger(input.pid) ? input.pid : 0
  if (desiredPid > 0) {
    const opened = modules.win32.openProcess(desiredPid)
    if (!opened.ok) return { ok: false, code: opened.code, message: opened.errors[0].message }
    return { ok: true, session: opened.data.session, pid: desiredPid }
  }
  const name = typeof input.process === 'string' ? input.process.trim() : ''
  if (name === '') return { ok: false, code: 'E_BAD_PARAM', message: 'requires pid or process' }
  const listed = modules.win32.listProcesses()
  if (!listed.ok) return { ok: false, code: listed.code, message: listed.errors[0].message }
  const lowered = name.toLowerCase()
  const matches = listed.data.filter((row) => String(row.name).toLowerCase() === lowered)
  if (matches.length === 0) return { ok: false, code: 'E_NOT_ATTACHED', message: `process not found: ${name}` }
  const pid = matches[0].pid
  const opened = modules.win32.openProcess(pid)
  if (!opened.ok) return { ok: false, code: opened.code, message: opened.errors[0].message }
  return { ok: true, session: opened.data.session, pid }
}

/** Parse "0x1234" / "Module+0x10" / "0x1234:tag" style instance strings. */
function nativeParseAddress(modules, session, text) {
  const raw = String(text).trim()
  if (raw === '') return null
  const hash = raw.indexOf('#')
  const body = hash >= 0 ? raw.slice(0, hash).trim() : raw
  const plus = body.indexOf('+')
  if (plus > 0) {
    const moduleName = body.slice(0, plus).trim().toLowerCase()
    const rvaText = body.slice(plus + 1).trim()
    const rva = Number.parseInt(rvaText, rvaText.toLowerCase().startsWith('0x') ? 16 : 10)
    if (!Number.isFinite(rva)) return null
    const module = (session.modules || []).find((m) => String(m.name).toLowerCase() === moduleName)
    if (!module) return null
    return BigInt(module.base) + BigInt(rva)
  }
  const value = Number.parseInt(body, body.toLowerCase().startsWith('0x') ? 16 : 10)
  return Number.isFinite(value) ? BigInt(value) : null
}

function nativeEngineBlock(kind, moduleName, extra) {
  return { kind, module: moduleName, spawnCount, ...(extra || {}) }
}

function nativeFailure(action, moduleName, message, extra) {
  return {
    status: 'error',
    action,
    exitCode: -1,
    errors: [{ path: 'engine', message }],
    engine: nativeEngineBlock('native', moduleName),
    ...(extra || {}),
  }
}

// ---- action=generate ------------------------------------------------------
async function runGenerateNative(settings, input, modules) {
  const specArg = typeof input.spec === 'string' ? input.spec.trim() : ''
  if (specArg === '') return failure('generate', 'spec', 'spec_required')
  if (path.isAbsolute(specArg) || specArg.split(/[\\/]+/).includes('..')) {
    return failure('generate', 'spec', 'outside_workspace')
  }
  const specPath = await findSpecPath(settings, specArg)
  if (specPath === '') return failure('generate', 'spec', 'spec_not_found')

  const format = typeof input.format === 'string' && input.format !== '' ? input.format : 'all'
  if (!FORMATS.includes(format)) return failure('generate', 'format', 'invalid_format')
  const outArg = typeof input.out === 'string' && input.out.trim() !== ''
    ? input.out.trim()
    : path.join(settings.engineDir, 'build')
  const outDir = resolveFrom(settings.workspaceDir, outArg)
  if (!isInsideAny([settings.workspaceDir, settings.engineDir], outDir)) {
    return failure('generate', 'out', 'outside_workspace')
  }

  let raw
  try {
    raw = JSON.parse(await fsp.readFile(specPath, 'utf8'))
  } catch (error) {
    return failure('generate', 'spec', `invalid_json: ${describeError(error)}`)
  }
  let spec
  try {
    /* 头部回显口径（PAR-5）：python 的 load_spec 用 os.path.basename(path) 填 source_file，
     * native 必须同口径，否则 ct/lua 头注释会带上绝对路径、与 python 版不再逐字节相同。
     * 回包里的 spec.path 仍是 workspace-relative（两边一致），containment 校验不变。 */
    spec = modules.specNormalize.normalizeSpec(raw, path.basename(specPath))
  } catch (error) {
    return failure('generate', 'spec', `spec_validation_failed: ${describeError(error)}`)
  }

  try {
    await fsp.mkdir(outDir, { recursive: true })
  } catch (error) {
    return failure('generate', 'out', `mkdir_failed: ${describeError(error)}`)
  }

  const stem = path.basename(specPath, path.extname(specPath))
  const notes = []
  const artifacts = []
  try {
    if (format !== 'exe') {
      const ctText = modules.ct.generateCt(spec)
      const ctPath = path.join(outDir, `${stem}.ct`)
      await fsp.writeFile(ctPath, ctText, 'utf8')
      artifacts.push({ format: 'ct', path: displayPath(settings.workspaceDir, ctPath), bytes: Buffer.byteLength(ctText) })
      const luaText = modules.lua.generateLua(spec, {
        templatePath: path.join(settings.engineDir, 'generators', 'lua', 'templates', 'runtime.lua'),
      })
      const luaPath = path.join(outDir, `${stem}.lua`)
      await fsp.writeFile(luaPath, luaText, 'utf8')
      artifacts.push({ format: 'lua', path: displayPath(settings.workspaceDir, luaPath), bytes: Buffer.byteLength(luaText) })
    }
  } catch (error) {
    return failure('generate', 'spec', `native_generate_failed: ${describeError(error)}`)
  }

  if (format === 'exe' || format === 'all') {
    try {
      if (!modules.exeGen.templatePresent()) {
        const reason = `assets/trainer-template.exe 缺失（${modules.exeGen.TEMPLATE_PATH}）：EXE 走方案 A，需要构建期模板；ct/lua 已产出`
        if (format === 'exe') {
          return nativeFailure('generate', 'generators/exe', 'exe_template_missing', { notes: [reason] })
        }
        notes.push(`exe_blocked_template_missing: ${reason}`)
      } else {
        const built = modules.exeGen.generateExe(spec, outDir, stem, { normalized: true })
        artifacts.push({ format: 'tfcfg', path: displayPath(settings.workspaceDir, built.tfcfg), bytes: (await statFile(built.tfcfg)).size })
        artifacts.push({ format: 'exe', path: displayPath(settings.workspaceDir, built.exe), bytes: (await statFile(built.exe)).size })
      }
    } catch (error) {
      if (format === 'exe') return nativeFailure('generate', 'generators/exe', `exe_failed: ${describeError(error)}`)
      notes.push(`exe_blocked: ${describeError(error)}`)
    }
  }

  const boundedArtifacts = bound(artifacts, BOUNDS.artifacts)
  const result = {
    status: 'ok',
    action: 'generate',
    exitCode: 0,
    spec: await specSummary(specPath, settings),
    artifacts: boundedArtifacts.values,
    engine: nativeEngineBlock('native', 'generators'),
  }
  if (boundedArtifacts.omitted > 0) result.artifactsOmitted = boundedArtifacts.omitted
  if (notes.length > 0) result.notes = notes
  result.next = 'Deliver artifacts[].path to the user.'
  return result
}

// ---- action=check ---------------------------------------------------------
async function runCheckNative(settings, input, modules) {
  const specsDir = path.join(settings.engineDir, 'specs')
  const sections = []
  const failures = []
  let specFiles = []
  try {
    const entries = await fsp.readdir(specsDir)
    specFiles = entries.filter((name) => name.toLowerCase().endsWith('.json')).sort()
  } catch {
    specFiles = []
  }
  let okSpecs = 0
  for (const name of specFiles) {
    const file = path.join(specsDir, name)
    try {
      const raw = JSON.parse(await fsp.readFile(file, 'utf8'))
      modules.specNormalize.normalizeSpec(raw, file)
      okSpecs += 1
    } catch (error) {
      failures.push({ path: `specs/${name}`, message: describeError(error) })
    }
  }
  sections.push({ name: 'spec-normalize', passed: okSpecs, failed: failures.length, skipped: 0 })

  const abi = modules.win32.abiReport()
  const abiProblems = abi.problems || []
  sections.push({ name: 'native-abi', passed: abiProblems.length === 0 ? 1 : 0, failed: abiProblems.length, skipped: 0 })
  for (const problem of abiProblems) failures.push({ path: 'native-abi', message: problem })

  const selfCheck = modules.writer.selfCheck ? modules.writer.selfCheck() : null
  const writerProblems = selfCheck && Array.isArray(selfCheck.problems) ? selfCheck.problems : []
  sections.push({ name: 'writer-self-check', passed: writerProblems.length === 0 ? 1 : 0, failed: writerProblems.length, skipped: 0 })
  for (const problem of writerProblems) failures.push({ path: 'writer-self-check', message: String(problem) })

  const failed = failures.length
  const result = {
    status: failed === 0 ? 'ok' : 'error',
    action: 'check',
    exitCode: failed === 0 ? 0 : 1,
    specs: { dir: displayPath(settings.workspaceDir, specsDir), count: specFiles.length },
    check: { sections, failures: failures.slice(0, BOUNDS.failures) },
    engine: nativeEngineBlock('native', 'check'),
  }
  if (failures.length > BOUNDS.failures) result.check.failuresOmitted = failures.length - BOUNDS.failures
  if (failures.length > 0) result.errors = [{ path: 'engine', message: `native_check_failed_${failed}` }]
  result.warning = 'native check covers spec-normalize + native ABI + writer selfCheck; the python tool additionally runs artifact/dialect assertions'
  return result
}

// ---- action=template ------------------------------------------------------
async function runTemplateNative(settings, input, modules) {
  const base = await runTemplate(settings, input)
  return { ...base, engine: nativeEngineBlock('native', 'spec+radix') }
}

// ---- action=scan ----------------------------------------------------------
async function runScanNative(settings, input, modules) {
  const mode = typeof input.mode === 'string' ? input.mode : 'exact'
  const opened = nativeSession(modules, input)
  if (!opened.ok) return nativeFailure('scan', 'scanner', opened.message)
  const session = opened.session
  try {
    const valueType = typeof input.valueType === 'string' ? input.valueType : '4bytes'
    let doc = null
    let moduleName = 'scanner'
    if (mode === 'exact') {
      if (typeof input.value !== 'number') return nativeFailure('scan', 'scanner', 'value_required')
      doc = modules.scanner.locateExact(session, { value: input.value, valueType, region: 'module' })
    } else if (mode === 'unknown-initial') {
      let steps
      try {
        steps = typeof input.steps === 'string' ? JSON.parse(input.steps) : input.steps
      } catch (error) {
        return nativeFailure('scan', 'scanner', `invalid_steps: ${describeError(error)}`)
      }
      if (!Array.isArray(steps) || steps.length === 0) return nativeFailure('scan', 'scanner', 'steps_required')
      doc = await modules.scanner.locateUnknownInitial(session, { steps, valueType, region: 'module' })
    } else if (mode === 'snapshot-pair') {
      doc = await modules.scanner.locateSnapshotPair(session, { valueType, region: 'module' })
    } else if (mode === 'map') {
      moduleName = 'pointermap'
      const built = modules.pointermap.buildPointerMap(session, {})
      doc = built.ok ? { ok: true, ...built.data } : built
    } else if (mode === 'chains') {
      moduleName = 'pointermap'
      const address = typeof input.targetAddress === 'string' ? input.targetAddress.trim() : ''
      if (address === '') return nativeFailure('scan', 'pointermap', 'target_address_required')
      const parsed = nativeParseAddress(modules, session, address)
      if (parsed === null) return nativeFailure('scan', 'pointermap', 'invalid_target_address')
      const maxDepth = Number.isInteger(input.maxDepth) ? input.maxDepth : 4
      const chained = await modules.pointermap.findChains(session, parsed, { maxDepth, maxResults: 64 })
      doc = chained.ok ? { ok: true, ...chained.data } : chained
    } else if (mode === 'writers') {
      moduleName = 'writer'
      const address = typeof input.targetAddress === 'string' ? input.targetAddress.trim() : ''
      if (address === '') return nativeFailure('scan', 'writer', 'target_address_required')
      const parsed = nativeParseAddress(modules, session, address)
      if (parsed === null) return nativeFailure('scan', 'writer', 'invalid_target_address')
      let found
      try {
        found = await modules.writer.findWriter({
          pid: opened.pid,
          target: parsed,
          breakpointSize: input.breakpointSize,
          maxHits: input.maxHits,
          timeoutMs: input.timeoutMs,
        })
      } catch (error) {
        /* writer.js 失败一律 throw WriterError（E_WRITER_TIMEOUT / E_WRITE_DENIED / E_ANCHOR_DECODE…） */
        const code = error && error.code ? error.code : 'E_WRITER_TIMEOUT'
        const message = error && error.message ? String(error.message) : describeError(error)
        /* 失败运行也要落盘：旧成功文档存在时写 <stem>.failed.json 并回填 preservedLastSuccess */
        try {
          const failDoc = {
            scanSpecVersion: '1.0', capability: 'pointer-scan', stage: 'findChainsWriteAnchored',
            ok: false, origin: 'writer-anchored', chainCount: 0, chains: [], anchor: null,
            bfsFallback: false, relocationVerified: false,
            errors: [{ code, message }],
          }
          const kept = await persistScanDocument(
            settings, scanFileStem(settings, input, 'pointer-scan'), failDoc)
          if (kept.path !== '' || kept.preservedLastSuccess !== '') {
            return nativeFailure('scan', 'writer', `${code}: ${message}`, {
              scan: {
                capability: 'pointer-scan', stage: 'findChainsWriteAnchored', ok: false,
                origin: 'writer-anchored', chainCount: 0, chains: [], anchor: null,
                bfsFallback: false, relocationVerified: false,
                ...(kept.path !== '' ? { path: kept.path } : {}),
                ...(kept.preservedLastSuccess !== '' ? { preservedLastSuccess: kept.preservedLastSuccess } : {}),
              },
              errors: [{ path: code, message }],
            })
          }
        } catch {
          /* 落盘失败不影响返回的错误码 */
        }
        return nativeFailure('scan', 'writer', `${code}: ${message}`, {
          scan: {
            capability: 'pointer-scan',
            stage: 'findChainsWriteAnchored',
            ok: false,
            origin: 'writer-anchored',
            chainCount: 0,
            chains: [],
            anchor: null,
            bfsFallback: false,
            relocationVerified: false,
          },
          errors: [{ path: code, message }],
        })
      }
      if (!found || found.ok !== true) {
        const code = (found && found.errors && found.errors[0] && found.errors[0].code) || 'E_WRITER_TIMEOUT'
        const message = (found && found.errors && found.errors[0] && found.errors[0].message) || 'writer produced no anchor'
        return nativeFailure('scan', 'writer', `${code}: ${message}`, {
          scan: {
            capability: 'pointer-scan', stage: 'findChainsWriteAnchored', ok: false,
            origin: 'writer-anchored', chainCount: 0, chains: [], anchor: null,
            bfsFallback: false, relocationVerified: false,
          },
          errors: [{ path: code, message }],
        })
      }
      const anchor = found.anchor
      const anchored = modules.pointermap.findChainsWriteAnchored(session, parsed, {
        anchor,
        maxLevels: Number.isInteger(input.maxLevels) ? input.maxLevels : (Number.isInteger(input.maxDepth) ? input.maxDepth : 8),
        windowMax: Number.isInteger(input.offsetWindow) ? input.offsetWindow : 0x100,
      })
      doc = anchored.ok ? { ok: true, ...anchored.data } : anchored
      if (doc && doc.ok) {
        doc.anchor = anchor
        doc.debug = found.debug
      }
    } else {
      return failure('scan', 'mode', 'invalid_mode')
    }

    if (!doc) return nativeFailure('scan', moduleName, 'scan_output_unreadable')
    const chains = Array.isArray(doc.chains) ? doc.chains : []
    const kept = chains.slice(0, BOUNDS.chains)
    const result = {
      status: doc.ok === true ? 'ok' : 'error',
      action: 'scan',
      exitCode: doc.ok === true ? 0 : 1,
      engine: nativeEngineBlock('native', moduleName),
    }
    result.scan = {
      capability: typeof doc.capability === 'string' ? doc.capability : 'pointer-scan',
      stage: typeof doc.stage === 'string' ? doc.stage : '',
      ok: doc.ok === true,
      chainCount: Number.isInteger(doc.chainCount) ? doc.chainCount : chains.length,
      /* 链总数与“因上限没回传的条数”分开给（t68）：只看 truncated 布尔无法判断是全量还是截断 */
      totalFound: Number.isInteger(doc.chainCount) ? doc.chainCount : chains.length,
      chainsOmitted: Math.max(0, chains.length - kept.length),
      truncated: doc.truncated === true || kept.length < chains.length,
      chains: jsonSafe(kept.map(summarizeChain)),
    }
    if (Array.isArray(doc.results)) result.scan.results = doc.results.length
    else if (Number.isInteger(doc.foundCount)) result.scan.results = doc.foundCount
    if (doc.anchor) result.scan.anchor = doc.anchor
    if (doc.debug) result.scan.debug = doc.debug
    if (typeof doc.origin === 'string' && doc.origin !== '') result.scan.origin = doc.origin
    if (typeof doc.relocationVerified === 'boolean') result.scan.relocationVerified = doc.relocationVerified
    /* v1 不回退 BFS（SCAN-SPEC §2.6.0）：native 与 python 两条路都必须显式带这个字段 */
    result.scan.bfsFallback = doc.bfsFallback === true
    /* writer-anchored：offsets 末元素已含 fieldOffset，提示不要把 +0xNN 再追加一次 */
    if (mode === 'writers' && result.scan.anchor && Number.isInteger(result.scan.anchor.fieldOffset)) {
      const off = `0x${result.scan.anchor.fieldOffset.toString(16).toUpperCase()}`
      result.scan.fieldOffsetHint = `offsets already end with the field offset (${off}); `
        + 'do not append it again'
    }
    /* usable 链 → 可直接粘进 spec 的 pointer 片段（绝不写 absolute） */
    const nativeSnippets = kept.map(chainSnippet).filter((row) => row !== null)
    if (nativeSnippets.length > 0) result.specSnippets = nativeSnippets
    /* 落盘 + “失败不覆盖成功”（与 python 路同口径） */
    try {
      const stored = await persistScanDocument(
        settings, scanFileStem(settings, input, 'pointer-scan'), doc)
      if (stored.path !== '') result.scan.path = stored.path
      if (stored.preservedLastSuccess !== '') result.scan.preservedLastSuccess = stored.preservedLastSuccess
    } catch (error) {
      result.scan.persistError = describeError(error)
    }
    if (Array.isArray(doc.warnings) && doc.warnings.length > 0) result.scan.warnings = doc.warnings.slice(0, 5).map(String)
    if (Array.isArray(doc.errors) && doc.errors.length > 0) {
      result.errors = doc.errors.slice(0, BOUNDS.errors).map((row) => ({
        path: typeof row.path === 'string' ? row.path : 'engine',
        message: String(row.code ? `${row.code}: ${row.message}` : row.message),
      }))
    }
    return result
  } finally {
    try {
      session.dispose()
    } catch {
      /* dispose must never mask the action result */
    }
  }
}

// ---- action=struct-diff ---------------------------------------------------
async function runStructDiffNative(settings, input, modules) {
  const opened = nativeSession(modules, input)
  if (!opened.ok) return nativeFailure('struct-diff', 'structdiff', opened.message)
  const session = opened.session
  try {
    const size = Number.isInteger(input.size) ? input.size : 0
    if (size < 1 || size > 4096) return nativeFailure('struct-diff', 'structdiff', 'invalid_size')
    const samples = Number.isInteger(input.samples) ? input.samples : 3
    const instances = []
    const instanceTexts = Array.isArray(input.instances) ? input.instances : []
    const chainTexts = Array.isArray(input.chains) ? input.chains : []
    for (const text of instanceTexts) {
      if (typeof text !== 'string' || text.trim() === '') continue
      const eq = text.indexOf('=')
      if (eq <= 0) return nativeFailure('struct-diff', 'structdiff', `invalid_instance: ${text}`)
      const label = text.slice(0, eq).trim()
      const rest = text.slice(eq + 1).trim()
      const colon = rest.lastIndexOf(':')
      const addressText = colon > 0 ? rest.slice(0, colon) : rest
      const tag = colon > 0 ? rest.slice(colon + 1).trim() : 'unknown'
      const address = nativeParseAddress(modules, session, addressText)
      if (address === null) return nativeFailure('struct-diff', 'structdiff', `invalid_instance_address: ${text}`)
      instances.push({ label, address, tag })
    }
    for (const text of chainTexts) {
      if (typeof text !== 'string' || text.trim() === '') continue
      const eq = text.indexOf('=')
      if (eq <= 0) return nativeFailure('struct-diff', 'structdiff', `invalid_chain: ${text}`)
      const label = text.slice(0, eq).trim()
      const rest = text.slice(eq + 1).trim()
      const colon = rest.lastIndexOf(':')
      const tag = colon > 0 ? rest.slice(colon + 1).trim() : 'unknown'
      let chain = null
      try {
        chain = JSON.parse(rest.slice(0, colon > 0 ? colon : rest.length))
      } catch {
        chain = null
      }
      if (!chain || !chain.baseAbsolute) return nativeFailure('struct-diff', 'structdiff', `invalid_chain: ${text}`)
      const resolved = modules.pointermap.resolveChain(session, chain)
      if (!resolved.ok) return nativeFailure('struct-diff', 'structdiff', `chain_unreadable: ${label}`)
      instances.push({ label, address: BigInt(resolved.data.addressHex), tag })
    }
    if (instances.length === 0) return nativeFailure('struct-diff', 'structdiff', 'instances_required')

    /* native/structdiff.js 的入参是 {label: [Buffer, …]}（每个实例按采样顺序一份） */
    const snapshots = {}
    for (const instance of instances) snapshots[instance.label] = []
    for (let sample = 0; sample < samples; sample += 1) {
      for (const instance of instances) {
        const read = session.read(instance.address, size)
        if (!read.ok) return nativeFailure('struct-diff', 'structdiff', `unreadable: ${instance.label}`)
        snapshots[instance.label].push(read.data.buf)
      }
      if (sample < samples - 1) await new Promise((resolve) => setTimeout(resolve, 120))
    }

    const doc = modules.structdiff.analyzeStructDiff({
      instances: jsonSafe(instances.map((row) => ({ label: row.label, tag: row.tag, address: row.address }))),
      snapshots,
      size,
      samples,
      pointerSize: session.pointerSize,
      process: { pid: opened.pid, process: session.mainModule ? session.mainModule.name : '' },
      /* python `struct_diff.Memory.is_readable`（:136-142）同义实现：
       * 按 4 KiB 页缓存，探针是 `read(addr, 8)` 必须整读成功 —— 恒真桩会把
       * “float@0 + float@4 拼出来的假 ptr8”和 13/21 那种假指针全部放行。 */
      isReadable: (() => {
        const pages = new Map()
        return (addr) => {
          const value = (() => {
            try { return BigInt(addr) } catch { return null }
          })()
          if (value === null) return false
          const page = (value & ~0xFFFn).toString()
          if (pages.has(page)) return pages.get(page)
          let ok = false
          try {
            const probe = session.read(value, 8)
            ok = Boolean(probe && probe.ok === true && probe.data && probe.data.read === 8)
          } catch {
            ok = false
          }
          pages.set(page, ok)
          return ok
        }
      })(),
    })
    const fields = Array.isArray(doc.fields) ? doc.fields : []
    const discriminators = Array.isArray(doc.discriminators) ? doc.discriminators : []
    const result = {
      status: doc.ok === true ? 'ok' : 'error',
      action: 'struct-diff',
      exitCode: doc.ok === true ? 0 : 1,
      structDiff: {
        ok: doc.ok === true,
        groupMode: doc.groupMode === true,
        /* 源头 jsonSafe：这些字段里带 64 位 BigInt（values/sampleValues/compareTemplate.value） */
        fields: jsonSafe(fields.slice(0, BOUNDS.fields)),
        discriminators: jsonSafe(discriminators.slice(0, BOUNDS.discriminators)),
        typeNotes: Array.isArray(doc.typeNotes) ? doc.typeNotes.slice(0, 8) : [],
        warnings: Array.isArray(doc.warnings) ? doc.warnings.slice(0, 8) : [],
      },
      engine: nativeEngineBlock('native', 'structdiff'),
    }
    if (fields.length > BOUNDS.fields) result.structDiff.fieldsOmitted = fields.length - BOUNDS.fields
    if (discriminators.length > BOUNDS.discriminators) {
      result.structDiff.discriminatorsOmitted = discriminators.length - BOUNDS.discriminators
    }
    return result
  } finally {
    try {
      session.dispose()
    } catch {
      /* ignore */
    }
  }
}

// ---- action=inject --------------------------------------------------------
async function runInjectNative(settings, input, modules) {
  let payload
  let mode
  let specPath = ''
  if (input.fragment !== undefined) {
    const fragment = input.fragment
    if (fragment === null || typeof fragment !== 'object' || Array.isArray(fragment)) {
      return failure('inject', 'fragment', 'invalid_fragment')
    }
    payload = {
      specVersion: '1.0',
      trainerName: 'Fragment',
      processName: 'Game.exe',
      groups: [{ id: 'g1', label: 'G1' }],
      features: [{
        id: 'f1',
        name: 'f1',
        group: 'g1',
        // AA 片段本身不带地址语义；给它一个占位 source，只为通过归一化
        source: { type: 'absolute', address: '0x0' },
        valueType: 'float',
        value: 0,
        hotkey: null,
        lock: false,
        ...fragment,
      }],
    }
    mode = 'fragment'
  } else {
    const specArg = typeof input.spec === 'string' ? input.spec.trim() : ''
    if (specArg === '') return failure('inject', 'fragment', 'fragment_or_spec_required')
    if (path.isAbsolute(specArg) || specArg.split(/[\\/]+/).includes('..')) {
      return failure('inject', 'spec', 'outside_workspace')
    }
    const found = await findSpecPath(settings, specArg)
    if (found === '') return failure('inject', 'spec', 'spec_not_found')
    try {
      payload = JSON.parse(await fsp.readFile(found, 'utf8'))
    } catch (error) {
      return failure('inject', 'spec', `invalid_json: ${describeError(error)}`)
    }
    mode = 'spec'
    specPath = found
  }

  let normalized
  try {
    normalized = modules.specNormalize.normalizeSpec(payload, specPath || 'fragment')
  } catch (error) {
    const errors = [{ path: 'engine', message: `spec_validation_failed: ${describeError(error)}` }]
    return {
      status: 'error',
      action: 'inject',
      exitCode: 1,
      engine: nativeEngineBlock('native', 'inject'),
      inject: { ok: false, mode, errors },
      errors,
    }
  }

  let plans = []
  const errors = []
  try {
    plans = modules.inject.plansForSpec(normalized) || []
  } catch (error) {
    errors.push({ path: 'engine', message: describeError(error) })
  }
  const report = errors.length === 0 ? modules.inject.buildReport(normalized, plans) : null
  const result = {
    status: errors.length === 0 ? 'ok' : 'error',
    action: 'inject',
    exitCode: errors.length === 0 ? 0 : 1,
    engine: nativeEngineBlock('native', 'inject'),
    inject: {
      ok: errors.length === 0,
      mode,
      errors,
      plans: plans.length,
    },
  }
  if (report) result.inject.report = report
  if (mode === 'spec') {
    result.inject.path = displayPath(settings.workspaceDir, specPath)
    const features = Array.isArray(payload.features) ? payload.features : []
    result.inject.features = features.length
    result.inject.injectFeatures = features.filter((feature) => feature && feature.inject !== undefined).length
  } else {
    result.inject.inject = payload.features[0].inject
    result.inject.feature = payload.features[0]
  }
  if (errors.length > 0) result.errors = errors
  return result
}

/** 解析 offsets：数组或 "0x10,0x18,0x0" / "[16,24,0]" 文本。 */
function nativeParseOffsets(input) {
  const raw = input.offsets
  if (Array.isArray(raw)) {
    return raw.map((v) => Number(v)).every((v) => Number.isInteger(v)) ? raw.map((v) => Number(v)) : null
  }
  if (typeof raw !== 'string' || raw.trim() === '') return null
  let text = raw.trim()
  if (text.startsWith('[')) {
    try {
      const arr = JSON.parse(text)
      if (!Array.isArray(arr)) return null
      const nums = arr.map((v) => Number(v))
      return nums.every((v) => Number.isInteger(v)) ? nums : null
    } catch {
      return null
    }
  }
  const parts = text.split(/[,;\s]+/).filter((s) => s !== '')
  const nums = parts.map((s) => Number.parseInt(s, s.toLowerCase().startsWith('0x') ? 16 : 10))
  return nums.every((v) => Number.isInteger(v)) ? nums : null
}

// ---- action=lock（链跟随锁，CE 指针路径 + 冻结）----------------------------
async function runLockNative(settings, input, modules) {
  const opened = nativeSession(modules, input)
  if (!opened.ok) return nativeFailure('lock', 'chainlock', opened.message)
  const session = opened.session
  try {
    const rootText = typeof input.root === 'string' ? input.root.trim() : ''
    if (rootText === '') return nativeFailure('lock', 'chainlock', 'root_required（静态基址，支持 0x… 或 Module+0x…）')
    const root = nativeParseAddress(modules, session, rootText)
    if (root === null) return nativeFailure('lock', 'chainlock', `invalid_root: ${rootText}`)
    const offsets = nativeParseOffsets(input)
    if (offsets === null || offsets.length === 0) return nativeFailure('lock', 'chainlock', 'offsets_required（例如 "0x10,0x18,0x0,0x18"）')
    if (typeof input.value !== 'number') return nativeFailure('lock', 'chainlock', 'value_required（要锁定的数值）')

    const res = await modules.chainlock.runChainLock(session, {
      root,
      offsets,
      value: input.value,
      valueType: typeof input.valueType === 'string' ? input.valueType : '4bytes',
      intervalMs: input.intervalMs,
      durationMs: input.durationMs,
      maxWrites: input.maxWrites,
    })
    return {
      status: res.ok ? 'ok' : 'error',
      action: 'lock',
      exitCode: 0,
      lock: res.data,
      engine: nativeEngineBlock('native', 'chainlock'),
      ...(res.errors.length ? { errors: res.errors } : {}),
      ...(res.warnings.length ? { warnings: res.warnings } : {}),
    }
  } catch (error) {
    const code = error && error.code ? error.code : 'E_LOCK_FAILED'
    return nativeFailure('lock', 'chainlock', `${code}: ${describeError(error)}`)
  } finally {
    session.dispose()
  }
}

// ---- action=hook（函数入口注入，CE Auto Assemble code cave）-----------------
async function runHookNative(settings, input, modules) {
  const opened = nativeSession(modules, input)
  if (!opened.ok) return nativeFailure('hook', 'entryhook', opened.message)
  const session = opened.session
  try {
    const op = typeof input.hookOp === 'string' ? input.hookOp.trim() : 'apply'
    const entryText = typeof input.entry === 'string' ? input.entry.trim() : ''
    if (entryText === '') return nativeFailure('hook', 'entryhook', 'entry_required（函数入口 VA 或 Module+0x…）')
    const entry = nativeParseAddress(modules, session, entryText)
    if (entry === null) return nativeFailure('hook', 'entryhook', `invalid_entry: ${entryText}`)

    const prologueText = typeof input.prologue === 'string' ? input.prologue.trim() : ''
    if (prologueText === '') {
      return nativeFailure('hook', 'entryhook', 'prologue_required（会被覆盖的原始字节 hex，且必须落在整指令边界）')
    }

    if (op === 'revert') {
      const plan = modules.entryhook.buildEntryHook({
        entry,
        prologue: prologueText,
        condition: { kind: 'always' },
        onMatch: { ret: true },
      })
      const back = modules.entryhook.revertHook(session, plan)
      return {
        status: back.ok ? 'ok' : 'error',
        action: 'hook',
        exitCode: back.ok ? 0 : -1,
        hook: { op: 'revert', entry: plan.entry, bytes: back.data.bytes },
        engine: nativeEngineBlock('native', 'entryhook'),
      }
    }

    let condition = { kind: 'always' }
    if (typeof input.condition === 'string' && input.condition.trim() !== '') {
      try { condition = JSON.parse(input.condition) } catch {
        return nativeFailure('hook', 'entryhook', 'condition_required_json（例如 {"kind":"dword","offset":20,"equals":1}）')
      }
    }
    let writes = []
    if (typeof input.writes === 'string' && input.writes.trim() !== '') {
      try { writes = JSON.parse(input.writes) } catch {
        return nativeFailure('hook', 'entryhook', 'writes_invalid_json')
      }
    }
    const onMatch = Array.isArray(writes) && writes.length > 0 ? { writes } : { ret: true }

    const plan = modules.entryhook.buildEntryHook({
      entry,
      prologue: prologueText,
      register: typeof input.register === 'string' ? input.register : 'rcx',
      condition,
      onMatch,
    })

    if (op === 'verify') {
      const cave = typeof input.cave === 'string' ? nativeParseAddress(modules, session, input.cave.trim()) : null
      if (cave === null) return nativeFailure('hook', 'entryhook', 'cave_required（verify 需要代码洞地址）')
      const v = modules.entryhook.verifyHook(session, plan, cave)
      return {
        status: v.ok ? 'ok' : 'error',
        action: 'hook',
        exitCode: v.ok ? 0 : -1,
        hook: { op: 'verify', entry: plan.entry, cave: `0x${BigInt(cave).toString(16).toUpperCase()}` },
        engine: nativeEngineBlock('native', 'entryhook'),
        ...(v.errors.length ? { errors: v.errors } : {}),
      }
    }

    const applied = modules.entryhook.applyHook(session, plan)
    return {
      status: applied.ok ? 'ok' : 'error',
      action: 'hook',
      exitCode: applied.ok ? 0 : -1,
      hook: { op: 'apply', ...applied.data },
      plan: {
        prologueLen: plan.prologueLen,
        replayedLen: plan.replayedLen,
        coveredLen: plan.coveredLen,
        caveHex: plan.caveHex,
      },
      engine: nativeEngineBlock('native', 'entryhook'),
      ...(applied.errors.length ? { errors: applied.errors } : {}),
    }
  } catch (error) {
    const code = error && error.code ? error.code : 'E_HOOK_FAILED'
    return nativeFailure('hook', 'entryhook', `${code}: ${describeError(error)}`)
  } finally {
    session.dispose()
  }
}

// ---- action=reapply（进程换代后自动重打补丁，CE auto-run-script-on-open）----
async function runReapplyNative(settings, input, modules) {
  const imageName = typeof input.imageName === 'string' ? input.imageName.trim() : ''
  if (imageName === '') return nativeFailure('reapply', 'reapply', 'imageName_required（例如 SampleGame.exe）')

  const hookSpec = {
    entry: typeof input.entry === 'string' ? input.entry : '',
    prologue: typeof input.prologue === 'string' ? input.prologue : '',
    condition: typeof input.condition === 'string' ? input.condition : '',
    writes: typeof input.writes === 'string' ? input.writes : '',
    register: typeof input.register === 'string' ? input.register : 'rcx',
  }
  const lockSpec = {
    root: typeof input.root === 'string' ? input.root : '',
    offsets: input.offsets,
    value: input.value,
    valueType: typeof input.valueType === 'string' ? input.valueType : '4bytes',
    intervalMs: input.intervalMs,
    durationMs: input.durationMs,
  }
  const wantHook = hookSpec.entry !== '' && hookSpec.prologue !== ''
  const wantLock = lockSpec.root !== ''
  if (!wantHook && !wantLock) {
    return nativeFailure('reapply', 'reapply', 'entry+prologue（重打钩子）或 root+offsets+value（重起锁）至少给一组')
  }

  const apply = async ({ pid }) => {
    const opened = modules.win32.openProcess(pid)
    if (!opened.ok) throw new Error(opened.errors[0].message)
    const session = opened.data.session
    try {
      const out = { pid }
      if (wantHook) {
        const entry = nativeParseAddress(modules, session, hookSpec.entry)
        if (entry === null) throw new Error(`invalid_entry: ${hookSpec.entry}`)
        let condition = { kind: 'always' }
        if (hookSpec.condition.trim() !== '') condition = JSON.parse(hookSpec.condition)
        let writes = []
        if (hookSpec.writes.trim() !== '') writes = JSON.parse(hookSpec.writes)
        const plan = modules.entryhook.buildEntryHook({
          entry,
          prologue: hookSpec.prologue,
          register: hookSpec.register,
          condition,
          onMatch: writes.length > 0 ? { writes } : { ret: true },
        })
        const applied = modules.entryhook.applyHook(session, plan)
        out.hook = { ok: applied.ok, entry: applied.data.entry, cave: applied.data.cave }
      }
      if (wantLock) {
        const root = nativeParseAddress(modules, session, lockSpec.root)
        if (root === null) throw new Error(`invalid_root: ${lockSpec.root}`)
        const offsets = nativeParseOffsets(lockSpec)
        if (offsets === null || offsets.length === 0) throw new Error('offsets_required')
        const locked = await modules.chainlock.runChainLock(session, {
          root,
          offsets,
          value: lockSpec.value,
          valueType: lockSpec.valueType,
          intervalMs: lockSpec.intervalMs,
          durationMs: lockSpec.durationMs,
        })
        out.lock = { ok: locked.ok, writes: locked.data.writes, finalAddress: locked.data.finalAddress }
      }
      return out
    } finally {
      session.dispose()
    }
  }

  const res = await modules.reapply.watchAndReapply({
    imageName,
    apply,
    listProcesses: () => modules.win32.listProcesses(),
    timeoutMs: input.timeoutMs,
    pollMs: input.pollMs,
    maxApplies: input.maxApplies,
    skipPid: Number.isInteger(input.pid) ? input.pid : 0,
  })
  return {
    status: res.ok ? 'ok' : 'error',
    action: 'reapply',
    exitCode: res.ok ? 0 : -1,
    reapply: res.data,
    engine: nativeEngineBlock('native', 'reapply'),
    ...(res.errors.length ? { errors: res.errors } : {}),
    ...(res.warnings.length ? { warnings: res.warnings } : {}),
  }
}

/** Native dispatch table: the single action→module mapping (NATIVE-SPEC §2.11). */
async function dispatchNative(settings, action, input) {
  const loaded = await loadNative()
  if (!loaded.ok) {
    return nativeFailure(action, 'win32', loaded.message, { errors: [{ path: 'engine', message: loaded.message }] })
  }
  const modules = loaded.modules
  if (action === 'generate') return runGenerateNative(settings, input, modules)
  if (action === 'check') return runCheckNative(settings, input, modules)
  if (action === 'template') return runTemplateNative(settings, input, modules)
  if (action === 'scan') return runScanNative(settings, input, modules)
  if (action === 'struct-diff') return runStructDiffNative(settings, input, modules)
  if (action === 'inject') return runInjectNative(settings, input, modules)
  if (action === 'lock') return runLockNative(settings, input, modules)
  if (action === 'hook') return runHookNative(settings, input, modules)
  if (action === 'reapply') return runReapplyNative(settings, input, modules)
  return nativeFailure(action, 'engine', 'E_BAD_PARAM unknown action')
}

/** Which actions each input parameter belongs to; used to report ignored parameters. */
const PARAMETER_ACTIONS = {
  spec: ['generate', 'inject'],
  format: ['generate'],
  out: ['generate'],
  path: ['template'],
  trainerName: ['template'],
  processName: ['template'],
  celuaPath: ['check'],
  process: ['scan', 'struct-diff'],
  pid: ['scan', 'struct-diff'],
  mode: ['scan'],
  value: ['scan'],
  valueType: ['scan'],
  targetAddress: ['scan'],
  maxDepth: ['scan'],
  steps: ['scan'],
  maxLevels: ['scan'],
  offsetWindow: ['scan'],
  timeoutMs: ['scan'],
  maxHits: ['scan'],
  breakpointSize: ['scan'],
  anchor: ['scan'],
  size: ['struct-diff'],
  instances: ['struct-diff'],
  chains: ['struct-diff'],
  samples: ['struct-diff'],
  fragment: ['inject'],
  root: ['lock', 'reapply'],
  offsets: ['lock', 'reapply'],
  intervalMs: ['lock', 'reapply'],
  durationMs: ['lock', 'reapply'],
  maxWrites: ['lock'],
  entry: ['hook', 'reapply'],
  prologue: ['hook', 'reapply'],
  condition: ['hook', 'reapply'],
  writes: ['hook', 'reapply'],
  register: ['hook', 'reapply'],
  hookOp: ['hook'],
  cave: ['hook'],
  imageName: ['reapply'],
  pollMs: ['reapply'],
  maxApplies: ['reapply'],
}

/** Append one note listing the parameters that this action does not read. */
function noteIgnoredParameters(result, input, action) {
  if (result === null || typeof result !== 'object') return result
  const ignored = Object.keys(PARAMETER_ACTIONS).filter(
    (name) => !PARAMETER_ACTIONS[name].includes(action) && input[name] !== undefined,
  )
  if (ignored.length === 0) return result
  const notes = Array.isArray(result.notes) ? result.notes : []
  return {
    ...result,
    notes: [...notes, `ignored: ${ignored.join(', ')} — used by another action`],
  }
}

/**
 * `TF_ENGINE=python` 的可用性探测（NPY-3）：**不 spawn**，只查可执行文件与引擎脚本。
 * 找不到就报 engine_unavailable，而不是让子进程炸在 spawn 里。
 */
function resolveExecutable(name, settings) {
  const raw = String(name || '').trim()
  if (raw === '') return ''
  if (path.isAbsolute(raw)) return fs.existsSync(raw) ? raw : ''
  if (raw.includes('/') || raw.includes('\\')) {
    const candidate = resolveFrom(settings.workspaceDir, raw)
    return fs.existsSync(candidate) ? candidate : ''
  }
  const exts = process.platform === 'win32'
    ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (dir === '') continue
    for (const ext of exts) {
      const candidate = path.join(dir, raw + ext)
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
      } catch {
        /* 目录不可读就当没命中 */
      }
    }
  }
  return ''
}

/** python 引擎是否真的可用（可执行 + tools/generate.py + tools/check.py）。 */
function pythonEngineStatus(settings) {
  const exe = resolveExecutable(settings.python, settings)
  if (exe === '') {
    return { ok: false, message: `engine_unavailable: 找不到 python 可执行文件 ${JSON.stringify(settings.python)}（TF_ENGINE=python 是显式 opt-in；默认引擎是 native）` }
  }
  for (const tool of ['generate.py', 'check.py']) {
    const script = path.join(settings.engineDir, 'tools', tool)
    if (!fs.existsSync(script)) {
      return { ok: false, message: `engine_unavailable: 缺少 ${displayPath(settings.workspaceDir, script)}（TF_ENGINE=python 需要完整 python 引擎）` }
    }
  }
  return { ok: true, exe }
}

/** 引擎门：非法值/off/python 缺失 → 直接失败；native 直接放行。 */
async function engineGate(settings, action) {
  const resolved = resolveEngineMode(process.env)
  if (resolved.error) {
    return {
      status: 'error',
      action,
      exitCode: -1,
      errors: [resolved.error],
      engine: { kind: 'none', module: 'engine', spawnCount },
    }
  }
  if (resolved.mode === 'off') {
    return {
      status: 'error',
      action,
      exitCode: -1,
      errors: [{
        path: 'engine',
        message: 'E_ENGINE_MODE_UNSUPPORTED TF_ENGINE=off：引擎已禁用（unset 走 native，或显式 TF_ENGINE=native）',
      }],
      engine: { kind: 'off', module: 'engine', spawnCount },
    }
  }
  if (resolved.mode === 'python') {
    const status = pythonEngineStatus(settings)
    if (!status.ok) {
      return {
        status: 'error',
        action,
        exitCode: -1,
        errors: [{ path: 'engine', message: status.message }],
        engine: { kind: 'python', module: 'engine', spawnCount },
      }
    }
  }
  return { mode: resolved.mode, source: resolved.source }
}


/**
 * 深度 JSON 安全化（t67 根修）。
 *
 * 原生内核为保 64 位精度用 BigInt（native/structdiff.js 的 values/sampleValues/compareTemplate，
 * pointermap 的地址同理）。宿主把工具回包交给模型时走 `JSON.stringify`，而它对 BigInt 直接抛
 * `Do not know how to serialize a BigInt` —— 所以**所有**回包在离开 execute() 前都要过这里。
 *
 * 规则：
 *  - BigInt → 精确十进制**字符串**（`BigInt.prototype.toString()`，与 native/generators/pyfmt 的
 *    `stringifyPy` 同一口径，不经过 Number，不丢位）；
 *  - Buffer/TypedArray → 十六进制字符串（截断到 4 KiB，避免把内存快照塞进回包）；
 *  - Map/Set → 对象/数组；循环引用 → "[Circular]"；
 *  - 其余标量/数组/纯对象递归处理，Date 保留 ISO 字符串。
 */
function jsonSafe(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value
  const type = typeof value
  if (type === 'bigint') return value.toString()
  if (type === 'number' || type === 'string' || type === 'boolean') return value
  if (type === 'function' || type === 'symbol') return undefined
  if (value instanceof Date) return value.toISOString()
  if (Buffer.isBuffer(value)) {
    const hex = value.subarray(0, 4096).toString('hex')
    return value.length > 4096 ? `${hex}…(${value.length}B)` : hex
  }
  if (ArrayBuffer.isView(value)) {
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    const hex = bytes.subarray(0, 4096).toString('hex')
    return bytes.length > 4096 ? `${hex}…(${bytes.length}B)` : hex
  }
  if (type === 'object') {
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    try {
      if (Array.isArray(value)) return value.map((row) => jsonSafe(row, seen))
      if (value instanceof Map) {
        const out = {}
        for (const [k, v] of value) out[String(k)] = jsonSafe(v, seen)
        return out
      }
      if (value instanceof Set) return [...value].map((row) => jsonSafe(row, seen))
      const out = {}
      for (const [k, v] of Object.entries(value)) {
        const converted = jsonSafe(v, seen)
        if (converted !== undefined) out[k] = converted
      }
      return out
    } finally {
      seen.delete(value)
    }
  }
  return value
}

function createDefinition(settings) {
  return {
    name: 'trainer_factory',
    description: TOOL_DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {}
      const action = typeof input.action === 'string' ? input.action.trim() : ''
      if (!ACTIONS.includes(action)) {
        return {
          status: 'error',
          exitCode: -1,
          errors: [{ path: 'action', message: 'invalid_action' }],
        }
      }
      try {
        const gate = await engineGate(settings, action)
        if (!gate.mode) return gate
        let result
        if (gate.mode === 'native') {
          const before = spawnCount
          result = await dispatchNative(settings, action, input)
          /* NATIVE-SPEC §2.11：native 路径上任何子进程都是缺陷，必须在回包前抓住 */
          if (spawnCount !== before) {
            return {
              status: 'error',
              action,
              exitCode: -1,
              errors: [{
                path: 'engine',
                message: `E_ENGINE_MODE_UNSUPPORTED engineMode=native 但路径上起了 ${spawnCount - before} 个子进程（spawnCount 必须为 0）`,
              }],
              engine: { kind: 'native', module: 'engine', spawnCount },
            }
          }
        } else if (action === 'generate') result = await runGenerate(settings, input, exec)
        else if (action === 'check') result = await runCheck(settings, input, exec)
        else if (action === 'scan') result = await runScan(settings, input, exec)
        else if (action === 'struct-diff') result = await runStructDiff(settings, input, exec)
        else if (action === 'inject') result = await runInject(settings, input, exec)
        else result = await runTemplate(settings, input)
        return noteIgnoredParameters(jsonSafe(result), input, action)
      } catch (error) {
        return {
          status: 'error',
          action,
          exitCode: -1,
          errors: [{ path: 'internal', message: describeError(error) }],
        }
      }
    },
  }
}

/** Self-update tool: check the GitHub manifest or install a newer branch tarball. */
function createUpdateTool(updateManager, settings) {
  return {
    name: 'trainer_factory_update',
    description:
      'Check for or install a dsh-trainer-factory plugin update from GitHub ('
      + settings.updateRepo + '@' + settings.updateBranch + '). mode=check compares the installed '
      + 'package.json version with the remote manifest and downloads nothing else; mode=install '
      + 'downloads the branch tarball, validates the DSH bundle manifest, backs up every overwritten '
      + 'file under the update backup directory and overlays the plugin tree (node_modules and .git '
      + 'untouched). A successful install takes effect after DSH restarts. force reinstalls the same '
      + 'version.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: {
          type: 'string',
          enum: ['check', 'install'],
          default: 'check',
          description: 'check = compare versions only; install = download and apply the remote branch.',
        },
        force: {
          type: 'boolean',
          default: false,
          description: 'With mode=install, reinstall even when the downloaded version is not newer.',
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      return updateManager.run(args)
    },
  }
}

export const inject = ['tools']

/**
 * Register the trainer_factory + trainer_factory_update tools and the panel routes
 * for the lifetime of this plugin row. The routes need the optional `webServer`
 * service; without it the tools still work and only the panel loses its data source.
 * @param ctx - Cordis context; `tools` is injected, `webServer` is optional.
 * @param config - Optional engine/update settings (workspaceDir, engineDir, python, powershell, cscPath,
 *   timeoutMs, updateRepo, updateBranch, autoCheckUpdates, updateBackupDir).
 */
export function apply(ctx, config) {
  const settings = normalizeSettings(config)
  const updateManager = createUpdateManager(settings)
  const tools = ctx ? ctx.tools : undefined
  if (!tools || typeof tools.register !== 'function') {
    throw new Error('trainer-factory: the tools service is unavailable')
  }
  const disposers = [
    tools.register(createDefinition(settings)),
    tools.register(createUpdateTool(updateManager, settings)),
  ]
  const disposeRoute = registerStateRoute(ctx, settings, updateManager)
  if (disposeRoute) disposers.push(disposeRoute)
  const disposeAll = () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* an already-released registration cannot fail the teardown */
      }
    }
  }
  if (settings.autoCheckUpdates) {
    try {
      const check = updateManager.check()
      if (check && typeof check.catch === 'function') check.catch(() => {})
    } catch {
      /* an online check is best effort and never blocks plugin startup */
    }
  }
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => disposeAll)
    return undefined
  }
  return disposeAll
}
