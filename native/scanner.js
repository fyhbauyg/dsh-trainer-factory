'use strict';
/*
 * native/scanner.js —— 值定位（NATIVE-SPEC §2.3）
 *
 * 与 python 引擎 `pointer_scan.locate_value` 逐项对齐：
 *   exact / unknown-initial / snapshot-pair 三模式；
 *   纯 TypedArray / DataView（无 numpy、无外部进程）；
 *   foundCount 与地址集合必须一致（PAR/MOD-7）。
 */

import { PAGE_EXECUTE_READWRITE } from './win32.js';

const VALUE_TYPES = {
  byte: { size: 1, kind: 'u', mask: 0xff },
  '2bytes': { size: 2, kind: 'u' },
  '4bytes': { size: 4, kind: 'u' },
  '8bytes': { size: 8, kind: 'u' },
  float: { size: 4, kind: 'f' },
  double: { size: 8, kind: 'f' },
};

const E = {
  BAD_PARAM: 'E_BAD_PARAM',
  NOT_ATTACHED: 'E_NOT_ATTACHED',
  TOO_MANY_RESULTS: 'E_TOO_MANY_RESULTS',
  NO_RESULT: 'E_NO_RESULT',
  BUDGET: 'E_BUDGET',
  UNREADABLE: 'E_UNREADABLE',
};

const SCAN_SPEC_VERSION = '1.0';
const MAX_FOUND_DEFAULT = 200000;
const MAX_RESULTS_DEFAULT = 64;

const ok = (data, warnings = []) => ({ ok: true, code: null, errors: [], warnings, data });
const fail = (code, message, extra = null) => ({
  ok: false,
  code,
  errors: [{ code, message }],
  warnings: [],
  data: extra,
});

function resolveValueType(valueType) {
  const meta = VALUE_TYPES[valueType];
  return meta || null;
}

/** 按 align 步长把 Buffer 解释成 (绝对地址, 数值) 两个数组。 */
function decodeSlots(buf, view, step, width, baseAbs) {
  const n = Math.max(0, Math.floor((buf.length - width) / step) + 1);
  const addrs = new Array(n);
  const vals = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const off = i * step;
    addrs[i] = baseAbs + BigInt(off);
    switch (view.kind) {
      case 'f':
        vals[i] = width === 4 ? buf.readFloatLE(off) : buf.readDoubleLE(off);
        break;
      case 'u':
        if (width === 1) vals[i] = buf.readUInt8(off);
        else if (width === 2) vals[i] = buf.readUInt16LE(off);
        else if (width === 4) vals[i] = buf.readUInt32LE(off);
        else vals[i] = Number(buf.readBigUInt64LE(off));
        break;
      case 'i':
        if (width === 1) vals[i] = buf.readInt8(off);
        else if (width === 2) vals[i] = buf.readInt16LE(off);
        else if (width === 4) vals[i] = buf.readInt32LE(off);
        else vals[i] = Number(buf.readBigInt64LE(off));
        break;
      default:
        vals[i] = 0;
    }
  }
  return { addrs, vals };
}

/** 枚举区里的槽位（与 §2.3 实现要点 1/2 一致）。 */
export function scanSlots(session, {
  valueType = '4bytes',
  region = 'module',
  alignment = 'aligned',
  maxFound = MAX_FOUND_DEFAULT,
} = {}) {
  const meta = resolveValueType(valueType);
  if (!meta) return fail(E.BAD_PARAM, `未知 valueType: ${valueType}`);
  if (!['module', 'writable', 'all'].includes(region)) {
    return fail(E.BAD_PARAM, `未知 region: ${region} (module|writable|all)`);
  }
  if (!['aligned', 'notaligned'].includes(alignment)) {
    return fail(E.BAD_PARAM, `未知 alignment: ${alignment} (aligned|notaligned)`);
  }
  const width = meta.size;
  const step = alignment === 'aligned' ? width : 1;

  let regions;
  if (region === 'module') {
    if (!session.mainModule) return fail(E.NOT_ATTACHED, '目标进程没有主模块');
    regions = [{
      base: BigInt(session.mainModule.base),
      size: session.mainModule.size,
      protect: 0x04,
      module: session.mainModule.name,
    }];
  } else if (region === 'writable') {
    regions = session.regions('writable');
  } else {
    regions = session.regions('all-readable').filter((r) => !(r.protect & 0x10) && !(r.protect & 0x20) && !(r.protect & 0x40) && !(r.protect & 0x80));
  }

  const addrs = [];
  const vals = [];
  let truncated = false;
  const CHUNK = 4 << 20;
  for (const r of regions) {
    let pos = BigInt(r.base);
    const end = BigInt(r.base) + BigInt(r.size);
    while (pos < end) {
      const size = Number((end - pos) < BigInt(CHUNK) ? (end - pos) : BigInt(CHUNK));
      const readRes = session.read(pos, size);
      if (readRes.ok && readRes.data.read >= width) {
        const chunk = readRes.data.buf.subarray(0, readRes.data.read);
        const decoded = decodeSlots(chunk, meta, step, width, pos);
        const remain = maxFound - addrs.length;
        if (remain <= 0) {
          truncated = true;
          break;
        }
        if (decoded.addrs.length > remain) {
          addrs.push(...decoded.addrs.slice(0, remain));
          vals.push(...decoded.vals.slice(0, remain));
          truncated = true;
          break;
        }
        addrs.push(...decoded.addrs);
        vals.push(...decoded.vals);
      }
      pos += BigInt(size);
    }
    if (truncated) break;
  }
  return ok({ addrs, vals, truncated, valueType, region, alignment, width, step });
}

/** 采集指定地址上的当前值（用于 diff 类模式，避免重扫整块区）。 */
export function gatherValues(session, addrs, valueType) {
  const meta = resolveValueType(valueType);
  if (!meta) return fail(E.BAD_PARAM, `未知 valueType: ${valueType}`);
  const width = meta.size;
  const out = new Array(addrs.length).fill(NaN);
  for (let i = 0; i < addrs.length; i += 1) {
    const r = session.read(addrs[i], width);
    if (!r.ok || r.data.read < width) continue;
    const b = r.data.buf;
    if (meta.kind === 'f') out[i] = width === 4 ? b.readFloatLE(0) : b.readDoubleLE(0);
    else if (width === 1) out[i] = b.readUInt8(0);
    else if (width === 2) out[i] = b.readUInt16LE(0);
    else if (width === 4) out[i] = b.readUInt32LE(0);
    else out[i] = Number(b.readBigUInt64LE(0));
  }
  return ok({ values: out });
}

function applyDiff(prev, cur, step) {
  const diff = String(step.diff || 'changed');
  const by = Number(step.by || 0);
  const keep = new Array(prev.length).fill(false);
  for (let i = 0; i < prev.length; i += 1) {
    const p = prev[i];
    const c = cur[i];
    if (!Number.isFinite(p) || !Number.isFinite(c)) continue;
    switch (diff) {
      case 'changed': keep[i] = c !== p; break;
      case 'unchanged': keep[i] = c === p; break;
      case 'increased': keep[i] = c > p; break;
      case 'decreased': keep[i] = c < p; break;
      case 'increasedBy': keep[i] = Math.abs((c - p) - by) < 1e-6; break;
      case 'decreasedBy': keep[i] = Math.abs((p - c) - by) < 1e-6; break;
      case 'sameAs': keep[i] = Math.abs(c - by) < 1e-6; break;
      default: throw new Error(`未知 diff: ${diff}`);
    }
  }
  return keep;
}

function addressJson(session, addr) {
  const mod = session.moduleOf(addr);
  return {
    address: '0x' + BigInt(addr).toString(16).toUpperCase(),
    absolute: '0x' + BigInt(addr).toString(16).toUpperCase(),
    module: mod ? mod.name : null,
    rva: mod ? Number(BigInt(addr) - BigInt(mod.base)) : null,
    readable: session.read(addr, 1).ok,
  };
}

/** SCAN-SPEC §2.1：exact（精确值）。 */
export function locateExact(session, {
  value,
  valueType = '4bytes',
  region = 'module',
  alignment = 'aligned',
  maxFound = MAX_FOUND_DEFAULT,
  maxResults = MAX_RESULTS_DEFAULT,
} = {}) {
  if (value === undefined || value === null) return fail(E.BAD_PARAM, 'exact 模式必须给 value');
  const scan = scanSlots(session, { valueType, region, alignment, maxFound });
  if (!scan.ok) return scan;
  const { addrs, vals, truncated } = scan.data;
  if (truncated) {
    return fail(E.TOO_MANY_RESULTS, `扫描结果超过 maxFound=${maxFound}`, {
      foundCount: addrs.length,
      truncated: true,
    });
  }
  const meta = resolveValueType(valueType);
  const target = Number(value);
  const kept = [];
  for (let i = 0; i < vals.length; i += 1) {
    if (meta.kind === 'f') {
      if (Math.abs(vals[i] - target) < 1e-6) kept.push(i);
    } else if (vals[i] === target) kept.push(i);
  }
  const found = kept.length;
  const shown = kept.slice(0, maxResults);
  const results = shown.map((i) => addressJson(session, addrs[i]));
  return ok({
    scanSpecVersion: SCAN_SPEC_VERSION,
    stage: 'locateValue',
    query: { mode: 'exact', valueType, value: target, region, alignment },
    foundCount: found,
    truncated: found > shown.length,
    steps: [],
    results,
    valueAddr: results.length ? results[0].address : null,
    errors: [],
  });
}

/** SCAN-SPEC §2.1：unknown-initial（未知初值 + 逐级 diff）。 */
export async function locateUnknownInitial(session, {
  steps = [],
  valueType = '4bytes',
  region = 'module',
  alignment = 'aligned',
  maxFound = MAX_FOUND_DEFAULT,
  maxResults = MAX_RESULTS_DEFAULT,
  stepWaitMs = 700,
  sleep = (ms) => new Promise((res) => setTimeout(res, ms)),
} = {}) {
  if (!Array.isArray(steps) || !steps.length) {
    return fail(E.BAD_PARAM, 'unknown-initial 需要至少一个 steps（避免把巨量结果抛回）');
  }
  if (steps.length > 8) return fail(E.BAD_PARAM, 'steps 上限 8');
  const scan = scanSlots(session, { valueType, region, alignment, maxFound });
  if (!scan.ok) return scan;
  let { addrs, vals } = scan.data;
  if (scan.data.truncated) {
    return fail(E.TOO_MANY_RESULTS, `扫描结果超过 maxFound=${maxFound}`, { truncated: true });
  }
  const stepStats = [];
  for (const step of steps) {
    const before = addrs.length;
    await sleep(Math.max(50, stepWaitMs));
    const gathered = gatherValues(session, addrs, valueType);
    if (!gathered.ok) return gathered;
    const cur = gathered.data.values;
    let keep;
    try {
      keep = applyDiff(vals, cur, step);
    } catch (err) {
      return fail(E.BAD_PARAM, String(err.message));
    }
    const nextAddrs = [];
    const nextVals = [];
    for (let i = 0; i < keep.length; i += 1) {
      if (keep[i]) {
        nextAddrs.push(addrs[i]);
        nextVals.push(cur[i]);
      }
    }
    addrs = nextAddrs;
    vals = nextVals;
    stepStats.push({ diff: String(step.diff || 'changed'), foundCount: addrs.length, beforeCount: before });
    if (addrs.length && addrs.length > before) {
      return fail(E.BUDGET, `第 ${stepStats.length} 步候选数上升（${before} → ${addrs.length}）`);
    }
  }
  const shown = addrs.slice(0, maxResults);
  const results = shown.map((a) => addressJson(session, a));
  return ok({
    scanSpecVersion: SCAN_SPEC_VERSION,
    stage: 'locateValue',
    query: { mode: 'unknown-initial', valueType, region, alignment },
    foundCount: addrs.length,
    truncated: addrs.length > shown.length,
    steps: stepStats,
    results,
    valueAddr: results.length ? results[0].address : null,
    errors: [],
  });
}

/** SCAN-SPEC §2.1：snapshot-pair（两次快照取变化地址）。 */
export async function locateSnapshotPair(session, {
  samples = 2,
  valueType = '4bytes',
  region = 'module',
  alignment = 'aligned',
  maxFound = MAX_FOUND_DEFAULT,
  maxResults = MAX_RESULTS_DEFAULT,
  snapshotWaitMs = 700,
  sleep = (ms) => new Promise((res) => setTimeout(res, ms)),
} = {}) {
  const scan = scanSlots(session, { valueType, region, alignment, maxFound });
  if (!scan.ok) return scan;
  const { addrs } = scan.data;
  const firstVals = scan.data.vals.slice();
  if (scan.data.truncated) {
    return fail(E.TOO_MANY_RESULTS, `扫描结果超过 maxFound=${maxFound}`, { truncated: true });
  }
  await sleep(Math.max(200, snapshotWaitMs));
  const gathered = gatherValues(session, addrs, valueType);
  if (!gathered.ok) return gathered;
  const cur = gathered.data.values;
  const keep = applyDiff(firstVals, cur, { diff: 'changed' });
  const keptAddrs = [];
  for (let i = 0; i < keep.length; i += 1) if (keep[i]) keptAddrs.push(addrs[i]);
  const shown = keptAddrs.slice(0, maxResults);
  const results = shown.map((a) => addressJson(session, a));
  return ok({
    scanSpecVersion: SCAN_SPEC_VERSION,
    stage: 'locateValue',
    query: { mode: 'snapshot-pair', valueType, region, alignment },
    foundCount: keptAddrs.length,
    truncated: keptAddrs.length > shown.length,
    steps: [{ diff: 'changed', foundCount: keptAddrs.length, samples }],
    results,
    valueAddr: results.length ? results[0].address : null,
    errors: [],
  });
}

export { VALUE_TYPES, E as SCANNER_ERRORS };
export default {
  scanSlots,
  gatherValues,
  locateExact,
  locateUnknownInitial,
  locateSnapshotPair,
  VALUE_TYPES,
};
