'use strict';
/*
 * native/pointermap.js —— 指针图 / BFS 链搜索 / 正向解析 / writer-anchored 爬升
 * （NATIVE-SPEC §2.4；语义对齐 python 引擎 pointer_scan.py + climb_chain.py）
 *
 * 硬约束（照搬，不允许"优化"掉）：
 *  - BFS：maxDepth ≤ 4、|offset| ≤ 4096、终点必须 inModule && 非可执行（§S-6）；
 *  - offsets 是**前向行走顺序**；
 *  - writer-anchored：offsets 末元素已含 fieldOffset（normalization:"appended"），
 *    下游禁止再追加；
 *  - 地址一律 BigInt，缓冲区一律 Buffer。
 */

import { isExecutable } from './win32.js';

const MAX_DEPTH_HARD = 4;
const MAX_OFFSET_HARD = 0x1000;
const MAX_RESULTS_HARD = 256;
const MIN_POINTER_VALUE = 0x10000n;
const MAX_POINTER_VALUE = 0x7ffffffeffffn;
const SCAN_SPEC_VERSION = '1.0';

const MAX_LEVELS_DEFAULT = 8;
const MAX_LEVELS_HARD = 16;
const WINDOW_MAX_DEFAULT = 0x100;
const WINDOW_MAX_HARD = 0x100;
const MAX_BRANCH_DEFAULT = 32;
const MAX_NODES_DEFAULT = 4096;

const E = {
  BAD_PARAM: 'E_BAD_PARAM',
  POINTER_SIZE_MISMATCH: 'E_POINTER_SIZE_MISMATCH',
  BUDGET: 'E_BUDGET',
  NO_RESULT: 'E_NO_RESULT',
  UNREADABLE: 'E_UNREADABLE',
  NOT_ATTACHED: 'E_NOT_ATTACHED',
};

const ok = (data, warnings = []) => ({ ok: true, code: null, errors: [], warnings, data });
const fail = (code, message, extra = null) => ({
  ok: false,
  code,
  errors: [{ code, message }],
  warnings: [],
  data: extra,
});

const hex = (v) => '0x' + BigInt(v).toString(16).toUpperCase();
const protectName = (protect) => '0x' + (protect & 0xff).toString(16).toUpperCase().padStart(2, '0');

/** SCAN-SPEC §2.4 权重表（与 python confidence_for 逐项一致）。 */
export function confidenceFor(depth, offsets, verifyOk, verifySamples, hasNegative, ambiguous) {
  let score = 0.6;
  if (depth <= 2) score += 0.1;
  else if (depth === 3) score += 0.05;
  if (offsets.every((o) => Number(o) !== 0)) score += 0.05;
  if (verifyOk && verifySamples >= 2) score += 0.2;
  if (ambiguous) score -= 0.1;
  if (hasNegative) score -= 0.05;
  if (offsets.some((o) => MAX_OFFSET_HARD - 32 <= Number(o) && Number(o) <= MAX_OFFSET_HARD)) {
    score -= 0.05;
  }
  if (verifySamples < 1) score -= 0.2;
  if (!verifyOk) return 0;
  const clamped = Math.max(0, score);
  return Math.floor(clamped * 100 + 0.5) / 100;
}

// ---------------------------------------------------------------------------
// 指针图
// ---------------------------------------------------------------------------
export class PointerMap {
  constructor(pointerSize, align, addrs, vals, staticOk, regions, truncated) {
    this.pointerSize = pointerSize;
    this.align = align;
    this.addrs = addrs;
    this.vals = vals;
    this.staticOk = staticOk;
    this.regions = regions;
    this.truncated = truncated;
    // 按值排序的索引，供区间查询
    const order = new Array(vals.length);
    for (let i = 0; i < vals.length; i += 1) order[i] = i;
    order.sort((a, b) => (vals[a] < vals[b] ? -1 : vals[a] > vals[b] ? 1 : 0));
    this.order = order;
    this.sortedVals = order.map((i) => vals[i]);
  }

  lowerBound(target) {
    let lo = 0;
    let hi = this.sortedVals.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.sortedVals[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  upperBound(target) {
    let lo = 0;
    let hi = this.sortedVals.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.sortedVals[mid] <= target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** [lo, hi] 内的槽位索引（BigInt）。 */
  slotsInValueRange(lo, hi) {
    const left = this.lowerBound(BigInt(lo));
    const right = this.upperBound(BigInt(hi));
    if (right <= left) return [];
    return this.order.slice(left, right);
  }

  toJSON(slotPreview = 2000) {
    const n = Math.min(slotPreview, this.addrs.length);
    const slots = [];
    for (let i = 0; i < n; i += 1) {
      slots.push({ address: hex(this.addrs[i]), value: hex(this.vals[i]) });
    }
    let edgeCount = 0;
    for (const v of this.vals) if (v > 0n) edgeCount += 1;
    return {
      pointerSize: this.pointerSize,
      align: this.align,
      regions: this.regions.map((r) => ({
        base: hex(r.base),
        size: r.size,
        protect: protectName(r.protect),
        module: r.module || null,
      })),
      slotCount: this.addrs.length,
      edgeCount,
      slots,
      budget: { slotsUsed: this.addrs.length, edgesUsed: edgeCount, hitLimit: Boolean(this.truncated) },
    };
  }
}

function regionIndex(session, regions) {
  const sorted = regions.slice().sort((a, b) => (a.base < b.base ? -1 : a.base > b.base ? 1 : 0));
  return {
    sorted,
    regionOf(addr) {
      const a = BigInt(addr);
      let lo = 0;
      let hi = sorted.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const r = sorted[mid];
        if (a < r.base) hi = mid - 1;
        else if (a >= r.base + BigInt(r.size)) lo = mid + 1;
        else return r;
      }
      return null;
    },
  };
}

/** SCAN-SPEC §2.2 指针图。 */
export function buildPointerMap(session, {
  pointerSize = 0,
  align = 0,
  regionFilter = 'data',
  maxSlots = 4000000,
  strictNoExec = false,
} = {}) {
  const ps = Number(pointerSize || session.pointerSize);
  if (![4, 8].includes(ps)) return fail(E.BAD_PARAM, `pointerSize 只能是 4 或 8（收到 ${pointerSize}）`);
  if (ps !== session.pointerSize) {
    return fail(
      E.POINTER_SIZE_MISMATCH,
      `pointerSize=${ps} 与目标位宽 ${session.pointerSize} 不符（S-1）`
    );
  }
  const step = Number(align || ps);
  if (![4, 8].includes(step)) return fail(E.BAD_PARAM, `align 只能是 4 或 8（收到 ${align}）`);
  if (!['data', 'writable', 'all-readable'].includes(regionFilter)) {
    return fail(E.BAD_PARAM, `未知 regionFilter: ${regionFilter}`);
  }

  const regions = session.regions(regionFilter, !strictNoExec);
  const addrs = [];
  const vals = [];
  let truncated = false;
  const CHUNK = 4 << 20;
  for (const r of regions) {
    let pos = BigInt(r.base);
    const end = BigInt(r.base) + BigInt(r.size);
    while (pos < end) {
      const size = Number(end - pos < BigInt(CHUNK) ? end - pos : BigInt(CHUNK));
      const readRes = session.read(pos, size);
      if (readRes.ok && readRes.data.read >= ps) {
        const buf = readRes.data.buf.subarray(0, readRes.data.read);
        const n = Math.floor((buf.length - ps) / step) + 1;
        for (let i = 0; i < n; i += 1) {
          if (addrs.length >= maxSlots) {
            truncated = true;
            break;
          }
          const off = i * step;
          addrs.push(pos + BigInt(off));
          vals.push(ps === 8 ? buf.readBigUInt64LE(off) : BigInt(buf.readUInt32LE(off)));
        }
      }
      if (truncated) break;
      pos += BigInt(size);
    }
    if (truncated) break;
  }

  // §S-5：值必须落在合法区间且落在**已枚举的可读区**内
  const readable = regionIndex(session, session.regions('all-readable', true));
  const keptAddrs = [];
  const keptVals = [];
  for (let i = 0; i < vals.length; i += 1) {
    const v = vals[i];
    if (v < MIN_POINTER_VALUE || v >= MAX_POINTER_VALUE) continue;
    if (!readable.regionOf(v)) continue;
    keptAddrs.push(addrs[i]);
    keptVals.push(v);
  }

  // §S-6：槽位落在本模块镜像内且页面可当静态基址（本模块 RWX 放行）
  const staticOk = new Array(keptAddrs.length).fill(false);
  const main = session.mainModule;
  if (main) {
    const mainBase = BigInt(main.base);
    const mainEnd = mainBase + BigInt(main.size);
    const modRegions = session.regions('module', true);
    for (let i = 0; i < keptAddrs.length; i += 1) {
      const a = keptAddrs[i];
      if (a < mainBase || a >= mainEnd) continue;
      let blocked = false;
      for (const r of modRegions) {
        if (a >= r.base && a < BigInt(r.base) + BigInt(r.size)) {
          const exec = isExecutable(r.protect);
          const isRwx = (r.protect & 0xff) === 0x40;
          if (strictNoExec || (exec && !isRwx)) blocked = true;
          break;
        }
      }
      staticOk[i] = !blocked;
    }
  }

  const pm = new PointerMap(ps, step, keptAddrs, keptVals, staticOk, regions, truncated);
  const body = pm.toJSON();
  body.scanSpecVersion = SCAN_SPEC_VERSION;
  body.stage = 'buildPointerMap';
  body.ok = true;
  body.errors = [];
  if (truncated) body.warnings = [E.BUDGET];
  const res = ok(body, truncated ? [E.BUDGET] : []);
  res.pointerMap = pm; // 供同进程内 findChains/climb 复用（不序列化）
  return res;
}

// ---------------------------------------------------------------------------
// 正向解析
// ---------------------------------------------------------------------------
export function forwardResolve(session, base, offsets, pointerSize = 0) {
  if (!offsets || !offsets.length) return null;
  const ps = pointerSize || session.pointerSize;
  let cur = session.readPointer(base, ps);
  if (cur === null || cur === undefined) return null;
  for (let i = 0; i < offsets.length; i += 1) {
    cur += BigInt(offsets[i]);
    if (i < offsets.length - 1) {
      const next = session.readPointer(cur, ps);
      if (next === null || next === undefined) return null;
      cur = next;
    }
  }
  return cur;
}

export function resolveChain(session, chain) {
  const base = BigInt(chain.baseAbsolute);
  const offsets = (chain.offsets || []).map((o) => BigInt(o));
  const addr = forwardResolve(session, base, offsets, session.pointerSize);
  if (addr === null || addr === undefined) {
    return fail(E.UNREADABLE, `链 ${chain.base} ${JSON.stringify(chain.offsets)} 解析失败`);
  }
  const readable = session.read(addr, 1).ok;
  return ok({ address: addr, addressHex: hex(addr), readable });
}

// ---------------------------------------------------------------------------
// 链搜索（§2.3 反向 BFS）
// ---------------------------------------------------------------------------
function regionJson(session, addr) {
  const r = session.regionOf(addr);
  const mod = session.moduleOf(addr);
  return {
    protect: r ? protectName(r.protect) : '0x01',
    executable: r ? isExecutable(r.protect) : false,
    module: mod ? mod.name : null,
  };
}

export async function findChains(session, target, {
  maxDepth = 4,
  maxOffset = MAX_OFFSET_HARD,
  allowNegativeOffsets = false,
  maxResults = 64,
  maxEdges = 2000000,
  maxNodesPerLevel = 1500,
  maxCandidates = 15000,
  minDepth = 1,
  verify = true,
  verifyIntervalMs = 0,
  pointerMap = null,
  pointerSize = 0,
  sleep = (ms) => new Promise((res) => setTimeout(res, ms)),
} = {}) {
  if (maxDepth < 1 || maxDepth > MAX_DEPTH_HARD) {
    return fail(E.BAD_PARAM, `maxDepth 必须 1..${MAX_DEPTH_HARD}（收到 ${maxDepth}）`);
  }
  if (maxOffset < 0 || maxOffset > MAX_OFFSET_HARD) {
    return fail(E.BAD_PARAM, `maxOffset 必须 0..${MAX_OFFSET_HARD}（收到 ${maxOffset}）`);
  }
  if (maxResults < 1 || maxResults > MAX_RESULTS_HARD) {
    return fail(E.BAD_PARAM, `maxResults 必须 1..${MAX_RESULTS_HARD}（收到 ${maxResults}）`);
  }
  const ps = Number(pointerSize || session.pointerSize);
  let pm = pointerMap;
  if (!pm) {
    const built = buildPointerMap(session, { pointerSize: ps });
    if (!built.ok) return built;
    pm = built.pointerMap;
  }

  const loBound = allowNegativeOffsets ? -maxOffset : 0;
  const warnings = [];
  if (pm.truncated) warnings.push(E.BUDGET);
  const t = BigInt(target);
  const regions = session.regions('all-readable', true);
  const regionLookup = regionIndex(session, regions);
  const addrToIndex = new Map();
  for (let i = 0; i < pm.addrs.length; i += 1) addrToIndex.set(pm.addrs[i].toString(16), i);
  let edgesUsed = 0;
  let edgeTruncated = false;
  let searchTruncated = false;

  let levelNodes = [{ node: t, path: [] }];
  const candidates = [];
  const deadline = Date.now() + 30000;

  for (let depth = 1; depth <= maxDepth; depth += 1) {
    levelNodes.sort((a, b) => {
      const sa = a.path.reduce((acc, p) => acc + Math.abs(p[0]), 0);
      const sb = b.path.reduce((acc, p) => acc + Math.abs(p[0]), 0);
      if (sa !== sb) return sa - sb;
      if (a.path.length !== b.path.length) return a.path.length - b.path.length;
      return a.node < b.node ? -1 : a.node > b.node ? 1 : 0;
    });
    const nextNodes = new Map();
    for (const cur of levelNodes) {
      if (Date.now() > deadline) {
        searchTruncated = true;
        warnings.push(E.BUDGET);
        break;
      }
      const idxs = pm.slotsInValueRange(cur.node - BigInt(maxOffset), cur.node - BigInt(loBound));
      if (!idxs.length) continue;
      const ancestors = new Set(cur.path.map((p) => p[1]));
      for (const i of idxs) {
        const v = pm.vals[i];
        const off = Number(cur.node - v);
        if (off < loBound || off > maxOffset) continue;
        const slot = pm.addrs[i];
        if (slot === cur.node || ancestors.has(slot)) continue;
        // 同区约束：off 必须落在"被指向结构"内部（与 python 版一致）
        const rv = regionLookup.regionOf(v);
        if (!rv) continue;
        const inside = cur.node >= rv.base && cur.node < rv.base + BigInt(rv.size);
        if (!inside) continue;
        edgesUsed += 1;
        const newPath = [[off, cur.node], ...cur.path];
        const pathKey = newPath.map(([o, nd]) => `${o}:${nd.toString(16)}`).join('|');
        nextNodes.set(slot.toString(16) + '|' + pathKey, { node: slot, path: newPath });
        if (edgesUsed >= maxEdges) {
          edgeTruncated = true;
          warnings.push(E.BUDGET);
          break;
        }
      }
      if (edgesUsed >= maxEdges) break;
    }
    if (!nextNodes.size) break;

    for (const { node, path } of nextNodes.values()) {
      if (depth < minDepth) continue;
      const idx = addrToIndex.get(node.toString(16));
      if (idx === undefined || !pm.staticOk[idx]) continue;
      candidates.push({ base: node, offsets: path.map((p) => p[0]) });
    }
    levelNodes = [...nextNodes.values()];
    if (levelNodes.length > maxNodesPerLevel) {
      levelNodes.sort((a, b) => {
        const sa = a.path.reduce((acc, p) => acc + Math.abs(p[0]), 0);
        const sb = b.path.reduce((acc, p) => acc + Math.abs(p[0]), 0);
        return sa - sb;
      });
      levelNodes = levelNodes.slice(0, maxNodesPerLevel);
      searchTruncated = true;
      warnings.push(E.BUDGET);
    }
    if (candidates.length > maxCandidates) {
      candidates.sort((a, b) => a.offsets.reduce((s, o) => s + Math.abs(o), 0) - b.offsets.reduce((s, o) => s + Math.abs(o), 0));
      candidates.length = maxCandidates;
      searchTruncated = true;
      warnings.push(E.BUDGET);
    }
    if (edgeTruncated) break;
  }

  // 去重 (base, offsets)
  const uniq = new Map();
  for (const c of candidates) uniq.set(c.base.toString(16) + '|' + c.offsets.join(','), c);
  const candList = [...uniq.values()];

  const interval = verifyIntervalMs || 500;
  const pass1 = [];
  for (const c of candList) pass1.push(forwardResolve(session, c.base, c.offsets, ps));

  let pass2 = [];
  if (verify && candList.length) {
    await sleep(Math.max(50, interval)); // 批量：所有候选各解析一次 → 等一次 → 再解析一次
    pass2 = candList.map((c) => forwardResolve(session, c.base, c.offsets, ps));
  }

  const finalCounts = new Map();
  candList.forEach((c, i) => {
    const f = pass1[i];
    if (f !== null && f !== undefined) {
      const key = f.toString(16);
      finalCounts.set(key, (finalCounts.get(key) || 0) + 1);
    }
  });

  const chains = [];
  candList.forEach((c, i) => {
    const final = pass1[i];
    const first = pass1[i];
    const second = pass2[i];
    let verifyBlock;
    if (!verify) {
      verifyBlock = { method: 'resolve-twice', intervalMs: interval, samples: 0, ok: false, detail: 'not-run' };
    } else if (final === null || final === undefined) {
      verifyBlock = {
        method: 'resolve-twice', intervalMs: interval, samples: 2, ok: false,
        detail: 'forward resolve failed (unreadable)',
      };
    } else {
      const okFlag = String(first) === String(second) && first === t;
      verifyBlock = {
        method: 'resolve-twice', intervalMs: interval, samples: 2, ok: okFlag,
        detail: okFlag ? 'both resolves == target' : `resolve mismatch: ${first} / ${second} vs target ${hex(t)}`,
      };
    }
    const hasNegative = c.offsets.some((o) => o < 0);
    const ambiguous = final !== null && final !== undefined && (finalCounts.get(final.toString(16)) || 0) > 1;
    const conf = confidenceFor(c.offsets.length, c.offsets, verifyBlock.ok, verifyBlock.samples, hasNegative, ambiguous);
    const usable = Boolean(verifyBlock.ok) && conf >= 0.7;
    const mod = session.moduleOf(c.base);
    const baseRegion = regionJson(session, c.base);
    const chainWarnings = [];
    if (!usable) chainWarnings.push('low-confidence');
    if (baseRegion.executable) chainWarnings.push('base-in-executable-page');
    chains.push({
      base: mod ? `${mod.name}+0x${(c.base - BigInt(mod.base)).toString(16).toUpperCase()}` : hex(c.base),
      baseRva: mod ? Number(c.base - BigInt(mod.base)) : null,
      baseAbsolute: hex(c.base),
      baseRegion,
      offsets: c.offsets.slice(),
      depth: c.offsets.length,
      hasNegativeOffset: hasNegative,
      finalAddress: final === null || final === undefined ? null : hex(final),
      confidence: conf,
      usable,
      verify: verifyBlock,
      warnings: chainWarnings,
    });
  });

  chains.sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    if (a.depth !== b.depth) return a.depth - b.depth;
    const sa = a.offsets.reduce((s, o) => s + Math.abs(o), 0);
    const sb = b.offsets.reduce((s, o) => s + Math.abs(o), 0);
    if (sa !== sb) return sa - sb;
    return (a.baseRva === null ? Number.MAX_SAFE_INTEGER : a.baseRva) - (b.baseRva === null ? Number.MAX_SAFE_INTEGER : b.baseRva);
  });
  const truncated = chains.length > maxResults;
  const shown = chains.slice(0, maxResults).map((c, i) => ({ id: `chain-${i + 1}`, ...c }));
  const status = edgeTruncated ? 'E_EDGE_BUDGET' : searchTruncated ? 'E_SEARCH_BUDGET' : 'OK';
  return ok({
    scanSpecVersion: SCAN_SPEC_VERSION,
    stage: 'findChains',
    status,
    target: { address: hex(t), module: (session.moduleOf(t) || {}).name || null, rva: session.moduleOf(t) ? Number(t - BigInt(session.moduleOf(t).base)) : null },
    valueAddr: hex(t),
    params: { maxDepth, maxOffset, allowNegativeOffsets: Boolean(allowNegativeOffsets), maxResults, minDepth, maxEdges },
    chainCount: shown.length,
    truncated: Boolean(truncated),
    edgesTruncated: Boolean(edgeTruncated),
    searchTruncated: Boolean(searchTruncated),
    edgeLimit: maxEdges,
    edgeUsed: edgesUsed,
    chains: shown,
    warnings,
    errors: [],
  }, warnings);
}

// ---------------------------------------------------------------------------
// writer-anchored：从对象基址精确爬升（SCAN-SPEC §2.6.2 R3 / K-1..K-4）
// ---------------------------------------------------------------------------
function staticObjectChain(session, objectBase, fieldOffset) {
  const mod = session.moduleOf(objectBase);
  const region = regionJson(session, objectBase);
  return {
    base: mod ? `${mod.name}+0x${(objectBase - BigInt(mod.base)).toString(16).toUpperCase()}` : hex(objectBase),
    baseRva: mod ? Number(objectBase - BigInt(mod.base)) : null,
    baseAbsolute: hex(objectBase),
    baseRegion: region,
    offsets: [fieldOffset],
    fieldOffset,
    depth: 1,
    normalization: 'appended',
    resolveMode: 'static-object',
    staticObject: true,
    baseExecutable: region.executable,
    usable: !region.executable,
    confidence: 0.75,
    hasNegativeOffset: false,
    levels: [],
    warnings: ['static-object'],
  };
}

function makeChain(session, base, levels, fieldOffset, warnings) {
  const walk = levels.slice().reverse().map((l) => Number(l.offset));
  if (!walk.length) walk.push(0);
  walk[walk.length - 1] += fieldOffset; // appended：末元素并入 fieldOffset
  const mod = session.moduleOf(base);
  const region = regionJson(session, base);
  const windowLevels = levels.filter((l) => l.matchKind === 'window').length;
  let conf = 0.6;
  if (mod) conf += 0.1;
  if (windowLevels === 0) conf += 0.05;
  conf -= 0.05 * Math.min(windowLevels, 3);
  conf = Math.max(0, Math.min(1, Math.round(conf * 100) / 100));
  return {
    base: mod ? `${mod.name}+0x${(base - BigInt(mod.base)).toString(16).toUpperCase()}` : hex(base),
    baseRva: mod ? Number(base - BigInt(mod.base)) : null,
    baseAbsolute: hex(base),
    baseRegion: region,
    offsets: walk,
    fieldOffset,
    depth: walk.length,
    normalization: 'appended',
    resolveMode: 'pointer-walk',
    staticObject: false,
    confidence: conf,
    hasNegativeOffset: walk.some((o) => o < 0),
    levels: levels.map((l) => ({
      level: l.level,
      storage: hex(l.storage),
      target: hex(l.target),
      offset: l.offset,
      matchKind: l.matchKind,
      readable: true,
      module: (session.moduleOf(l.storage) || {}).name || null,
    })),
    baseExecutable: region.executable,
    rootIsStatic: Boolean(mod) && !region.executable,
    usable: !region.executable,
    warnings: [...new Set([...warnings, ...(region.executable ? ['base-in-executable-page'] : [])])].sort(),
  };
}

/** 从 objectBase 反查到模块静态根；返回 chains（offsets 末元素已含 fieldOffset）。 */
export function climbFromObjectBase(session, objectBase, fieldOffset = 0, {
  maxLevels = MAX_LEVELS_DEFAULT,
  windowMax = WINDOW_MAX_DEFAULT,
  exactFirst = true,
  maxBranchPerLevel = MAX_BRANCH_DEFAULT,
  maxClimbNodes = MAX_NODES_DEFAULT,
  requireModuleRoot = true,
  pointerMap = null,
  maxResults = 4,
} = {}) {
  if (maxLevels < 1 || maxLevels > MAX_LEVELS_HARD) {
    return fail(E.BAD_PARAM, `maxLevels 必须在 1..${MAX_LEVELS_HARD}（收到 ${maxLevels}）`);
  }
  if (windowMax < 0 || windowMax > WINDOW_MAX_HARD) {
    return fail(E.BAD_PARAM, `windowMax 必须在 0..${WINDOW_MAX_HARD}（收到 ${windowMax}）`);
  }
  if (!requireModuleRoot) {
    // 诊断模式：允许停在堆上，但链 usable=false（由调用方降级）
  }
  let pm = pointerMap;
  if (!pm) {
    const built = buildPointerMap(session, {});
    if (!built.ok) return built;
    pm = built.pointerMap;
  }
  const psize = session.pointerSize;
  const warnings = [];
  const rejected = [];
  const chains = [];
  const object = BigInt(objectBase);

  if (session.moduleOf(object)) {
    chains.push(staticObjectChain(session, object, fieldOffset));
    return ok({
      ok: true,
      chains,
      climb: { visited: 1, nodes: 1, maxLevels, windowMax, maxBranchPerLevel, maxClimbNodes, rootPolicy: 'module-non-exec', budgetHit: false },
      rejected: [],
      warnings: chains[0].warnings,
      errors: [],
    });
  }

  const slotReadable = (slot) => {
    if (!session.read(slot, psize).ok) return false;
    return session.readPointer(slot, psize) !== null;
  };

  const candidatesFor = (node, kind) => {
    const lo = kind === 'exact' ? node : node - BigInt(windowMax);
    const hi = kind === 'exact' ? node : node + BigInt(windowMax);
    const idxs = pm.slotsInValueRange(kind === 'exact' ? node : (lo < 0n ? 0n : lo), hi);
    const out = [];
    for (const i of idxs) {
      const slot = pm.addrs[i];
      const val = pm.vals[i];
      const off = Number(node - val);
      if (kind === 'exact' && off !== 0) continue;
      if (kind === 'window' && (off === 0 || Math.abs(off) > windowMax)) continue;
      if (!slotReadable(slot)) {
        rejected.push({ level: null, storage: hex(slot), reason: 'unreadable', target: hex(node), offset: off, matchKind: kind });
        continue;
      }
      const r = session.regionOf(slot);
      if (r && isExecutable(r.protect) && !session.moduleOf(slot)) {
        rejected.push({ level: null, storage: hex(slot), reason: 'executable', target: hex(node), offset: off, matchKind: kind });
        continue;
      }
      out.push({ storage: slot, offset: off, matchKind: kind, value: val });
    }
    out.sort((a, b) => (Math.abs(a.offset) - Math.abs(b.offset)) || (a.storage < b.storage ? -1 : a.storage > b.storage ? 1 : 0));
    return out;
  };

  const visited = new Set([object.toString(16)]);
  let nodes = 1;
  let budgetHit = false;
  const queue = [{ node: object, levels: [] }];

  while (queue.length) {
    const { node, levels } = queue.shift();
    const lvl = levels.length + 1;
    if (lvl > maxLevels) { budgetHit = true; break; }
    if (levels.length && session.moduleOf(node)) {
      chains.push(makeChain(session, node, levels, fieldOffset, []));
      if (chains.length >= maxResults) break;
      continue;
    }
    let cands = exactFirst ? candidatesFor(node, 'exact') : [];
    if (!cands.length && windowMax > 0) {
      cands = candidatesFor(node, 'window');
      if (cands.length) warnings.push(`window-match@level${lvl}`);
    }
    if (!cands.length) {
      rejected.push({ level: lvl, reason: 'dead-end', target: hex(node) });
      continue;
    }
    let taken = 0;
    for (const c of cands) {
      if (taken >= Math.max(maxBranchPerLevel, 1)) {
        if (!warnings.includes(`branch-truncated@level${lvl}`)) warnings.push(`branch-truncated@level${lvl}`);
        break;
      }
      const key = c.storage.toString(16);
      if (visited.has(key)) continue;
      if (nodes >= maxClimbNodes) { budgetHit = true; break; }
      visited.add(key);
      nodes += 1;
      taken += 1;
      queue.push({
        node: c.storage,
        levels: [...levels, { level: lvl, storage: c.storage, target: node, offset: c.offset, matchKind: c.matchKind }],
      });
    }
    if (budgetHit) break;
  }

  if (budgetHit) warnings.push(E.BUDGET);
  chains.sort((a, b) => (a.depth - b.depth) || (b.confidence - a.confidence));
  const resultOk = chains.length > 0;
  return ok({
    ok: resultOk,
    chains,
    climb: { visited: visited.size, nodes, maxLevels, windowMax, maxBranchPerLevel, maxClimbNodes, rootPolicy: 'module-non-exec', budgetHit },
    rejected,
    warnings,
    errors: resultOk ? [] : [{ code: E.NO_RESULT, message: `从 ${hex(object)} 起没有候选能爬到模块静态根` }],
  }, warnings);
}

// ---------------------------------------------------------------------------
// writer-anchored 编排（anchor 由 writer.js 产出；本轮 t60 只消费）
// ---------------------------------------------------------------------------
export function findChainsWriteAnchored(session, target, {
  anchor = null,
  maxLevels = MAX_LEVELS_DEFAULT,
  windowMax = WINDOW_MAX_DEFAULT,
  requireModuleRoot = true,
  pointerSize = 0,
} = {}) {
  const ps = Number(pointerSize || session.pointerSize);
  const t = BigInt(target);
  if (!anchor) {
    return fail(E.BAD_PARAM, 'findChainsWriteAnchored 需要 anchor（由 writer.js 产出）');
  }
  const fieldOffset = Number(anchor.fieldOffset || 0);
  const objectBase = t - BigInt(fieldOffset);
  const climbed = climbFromObjectBase(session, objectBase, fieldOffset, {
    maxLevels, windowMax, requireModuleRoot,
  });
  if (!climbed.ok && !climbed.data?.chains?.length) return climbed;

  const chains = (climbed.data.chains || []).map((c, i) => {
    const baseAbs = BigInt(c.baseAbsolute);
    const offsets = c.offsets.map((o) => BigInt(o));
    const final = c.resolveMode === 'static-object'
      ? baseAbs + BigInt(c.fieldOffset || 0)
      : forwardResolve(session, baseAbs, offsets, ps);
    const okResolve = final !== null && final !== undefined && final === t;
    // static-object 是"基址 + fieldOffset"，没有解引用；再算一次也必须走同一语义，
    // 否则会把一条本来正确的链误判为不可用（t60 实测踩到）。
    const twice = !okResolve
      ? null
      : (c.resolveMode === 'static-object'
        ? baseAbs + BigInt(c.fieldOffset || 0)
        : forwardResolve(session, baseAbs, offsets, ps));
    const verifyOk = Boolean(okResolve && twice === t);
    const conf = Math.min(Number(c.confidence || 0), 0.8);
    const rootOk = !c.baseExecutable;
    return {
      id: `chain-${i + 1}`,
      origin: 'writer-anchored',
      base: c.base,
      baseRva: c.baseRva,
      baseAbsolute: c.baseAbsolute,
      baseRegion: c.baseRegion,
      offsets: c.offsets.slice(),
      depth: c.depth,
      normalization: 'appended',
      fieldOffset: c.fieldOffset,
      hasNegativeOffset: Boolean(c.hasNegativeOffset),
      finalAddress: final === null || final === undefined ? null : hex(final),
      confidence: conf,
      usable: Boolean(verifyOk && conf >= 0.7 && rootOk),
      baseExecutable: Boolean(c.baseExecutable),
      relocationVerified: false,
      anchor,
      climbSteps: c.levels || [],
      climbLevels: (c.levels || []).length,
      resolveMode: c.resolveMode,
      verify: {
        method: 'resolve-twice',
        ok: verifyOk,
        resolvedAddress: final === null || final === undefined ? null : hex(final),
        targetAddress: hex(t),
      },
      warnings: [...new Set([...(c.warnings || []), 'relocation-untested'])].sort(),
    };
  });

  return ok({
    scanSpecVersion: SCAN_SPEC_VERSION,
    stage: 'findChainsWriteAnchored',
    origin: 'writer-anchored',
    ok: chains.length > 0,
    target: { address: hex(t), module: (session.moduleOf(t) || {}).name || null, rva: session.moduleOf(t) ? Number(t - BigInt(session.moduleOf(t).base)) : null },
    anchor,
    chainCount: chains.length,
    relocationVerified: false,
    usableSemantics: 'usable = 当前解析正确 + 置信度达标 + 根非可执行；不代表已验证可搬家',
    chains,
    rejected: climbed.data.rejected || [],
    warnings: ['offsets-appended-do-not-append-field-offset-again', ...(climbed.warnings || [])],
    errors: [],
  }, climbed.warnings || []);
}

export { MAX_DEPTH_HARD, MAX_OFFSET_HARD, MAX_LEVELS_HARD, WINDOW_MAX_HARD, E as POINTERMAP_ERRORS };
export default {
  buildPointerMap,
  findChains,
  resolveChain,
  climbFromObjectBase,
  findChainsWriteAnchored,
  forwardResolve,
  confidenceFor,
  PointerMap,
};
