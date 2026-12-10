'use strict';
/*
 * native/chainlock.js —— 链跟随锁（CE「指针路径 + 冻结」的原生等价物）
 *
 * 真机依据（CE 官方教程第 8 关，已验证通关）：
 *   静态根 0x100346ca0 → +0x10 → +0x18 → +0x00 → 生命值在末级 +0x18。
 *   点「改变指针」时整条链会被重建（叶子从 0x153e1b8 搬到 0x153e118），
 *   所以锁不能只认叶子地址，必须每 tick 从静态根重新解析。
 *
 * 硬约束：
 *  - 每 tick 重新解析，叶子搬家记入 relocations（CE 里看不到这一步，但它是真相）；
 *  - 只写解析成功的这一格，解析失败记 failedResolves，绝不写"上一次的叶子"；
 *  - 写入后回读校验（readback），不一致记 verifyMismatch；
 *  - 地址一律 BigInt，缓冲区一律 Buffer；解码失败一律 typed throw。
 */

import { resolveChain } from './pointermap.js';

const E = {
  BAD_PARAM: 'E_LOCK_BAD_PARAM',
  UNREADABLE: 'E_LOCK_UNREADABLE',
  WRITE_DENIED: 'E_LOCK_WRITE_DENIED',
  VERIFY_FAILED: 'E_LOCK_VERIFY_FAILED',
  ABORTED: 'E_LOCK_ABORTED',
};

const VALUE_TYPES = ['1byte', '2bytes', '4bytes', '8bytes', 'float', 'double'];
const VALUE_SIZE = { '1byte': 1, '2bytes': 2, '4bytes': 4, '8bytes': 8, float: 4, double: 8 };

class LockError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'LockError';
    this.code = code;
    this.detail = detail;
  }
}

function encodeValue(value, valueType) {
  if (!VALUE_TYPES.includes(valueType)) {
    throw new LockError(E.BAD_PARAM, `valueType 非法：${valueType}（允许 ${VALUE_TYPES.join('/')}）`);
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw new LockError(E.BAD_PARAM, `value 非法：${value}`);
  const buf = Buffer.alloc(VALUE_SIZE[valueType]);
  switch (valueType) {
    case '1byte': buf.writeUInt8(n & 0xff, 0); break;
    case '2bytes': buf.writeUInt16LE(n & 0xffff, 0); break;
    case '4bytes': buf.writeInt32LE(n | 0, 0); break;
    case '8bytes': buf.writeBigInt64LE(BigInt(Math.trunc(n)), 0); break;
    case 'float': buf.writeFloatLE(n, 0); break;
    case 'double': buf.writeDoubleLE(n, 0); break;
    default: break;
  }
  return buf;
}

function decodeValue(buf, valueType) {
  if (!buf || buf.length < VALUE_SIZE[valueType]) return null;
  switch (valueType) {
    case '1byte': return buf.readUInt8(0);
    case '2bytes': return buf.readUInt16LE(0);
    case '4bytes': return buf.readInt32LE(0);
    case '8bytes': return Number(buf.readBigInt64LE(0));
    case 'float': return buf.readFloatLE(0);
    case 'double': return buf.readDoubleLE(0);
    default: return null;
  }
}

const hex = (v) => `0x${BigInt(v).toString(16).toUpperCase()}`;

function normalizeOffsets(offsets) {
  if (!Array.isArray(offsets) || offsets.length === 0) {
    throw new LockError(E.BAD_PARAM, 'offsets 必须是非空数组（最后一项含字段偏移）');
  }
  return offsets.map((o) => {
    const n = Number(o);
    if (!Number.isInteger(n)) throw new LockError(E.BAD_PARAM, `offset 非法：${o}`);
    return n;
  });
}

/**
 * 解析一次链，返回 { address, addressHex }；解析失败抛 E_LOCK_UNREADABLE。
 *
 * 注意：pointermap.resolveChain 只保证"逐级解引用没失败"，中间某一级是 0 时它仍会
 * 返回 address=0（readable=false）。锁绝对不能往 0 上写，所以这里再做一次可读性判定，
 * 把"解到空指针"归类成解析失败，让上层跳过这一 tick 而不是报写失败。
 */
export function resolveOnce(session, root, offsets, probeSize = 1) {
  const chain = { base: hex(root), baseAbsolute: hex(root), offsets };
  const r = resolveChain(session, chain);
  if (!r.ok) throw new LockError(E.UNREADABLE, r.errors[0].message, { root: hex(root), offsets });
  if (r.data.readable === false || r.data.address === 0n) {
    throw new LockError(E.UNREADABLE, `链解析到不可读地址 ${r.data.addressHex}（多半是中间某一级指针为 0）`, {
      root: hex(root),
      offsets,
      address: r.data.addressHex,
    });
  }
  const probe = session.read(r.data.address, probeSize);
  if (!probe.ok) {
    throw new LockError(E.UNREADABLE, `叶子 ${r.data.addressHex} 不可读：${probe.errors[0].message}`, {
      root: hex(root),
      offsets,
      address: r.data.addressHex,
    });
  }
  return { address: r.data.address, addressHex: r.data.addressHex };
}

/**
 * 跑一段链跟随锁。
 * @param {object} session  win32.Session
 * @param {object} opts     { root, offsets, value, valueType='4bytes', intervalMs=5,
 *                            durationMs=1000, maxWrites=Infinity, signal, clock? }
 * @returns {Promise<object>} { ok, data:{...} }
 */
export async function runChainLock(session, opts = {}) {
  const root = BigInt(opts.root ?? 0n);
  if (root <= 0n) throw new LockError(E.BAD_PARAM, 'root 必填（静态基址）');
  const offsets = normalizeOffsets(opts.offsets);
  const valueType = opts.valueType || '4bytes';
  const pattern = encodeValue(opts.value, valueType);
  const intervalMs = Number.isFinite(opts.intervalMs) ? Math.max(0, Number(opts.intervalMs)) : 5;
  const durationMs = Number.isFinite(opts.durationMs) ? Math.max(0, Number(opts.durationMs)) : 1000;
  const maxWrites = Number.isFinite(opts.maxWrites) ? Math.max(1, Number(opts.maxWrites)) : Infinity;
  const clock = opts.clock || { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
  const signal = opts.signal || null;

  const data = {
    root: hex(root),
    offsets,
    valueType,
    writes: 0,
    failedResolves: 0,
    verifyMismatch: 0,
    relocations: [],
    ticks: 0,
    finalAddress: null,
    finalValue: null,
    aborted: false,
  };

  const t0 = clock.now();
  let lastLeaf = null;
  while (clock.now() - t0 < durationMs && data.writes < maxWrites) {
    if (signal && signal.aborted) { data.aborted = true; break; }
    data.ticks += 1;
    let leaf = null;
    try {
      leaf = resolveOnce(session, root, offsets, pattern.length);
    } catch (error) {
      data.failedResolves += 1;
      if (data.failedResolves === 1 && data.relocations.length === 0 && data.writes === 0) {
        // 第一 tick 就解析不了：这是参数错，不是"链暂时不可用"
        throw error;
      }
      await clock.sleep(intervalMs);
      continue;
    }
    if (lastLeaf !== null && leaf.address !== lastLeaf) {
      data.relocations.push({ from: hex(lastLeaf), to: leaf.addressHex, tick: data.ticks });
    }
    lastLeaf = leaf.address;

    const w = session.write(leaf.address, pattern);
    if (!w.ok) throw new LockError(E.WRITE_DENIED, w.errors[0].message, { address: leaf.addressHex });
    data.writes += 1;

    const back = session.read(leaf.address, pattern.length);
    if (!back.ok) {
      data.verifyMismatch += 1;
    } else {
      const now = decodeValue(back.data.buf, valueType);
      const want = decodeValue(pattern, valueType);
      const equal = valueType === 'float' || valueType === 'double'
        ? Math.abs(now - want) <= Math.abs(want || 1) * 1e-6
        : now === want;
      if (!equal) data.verifyMismatch += 1;
      data.finalValue = now;
      data.finalAddress = leaf.addressHex;
    }
    await clock.sleep(intervalMs);
  }

  return {
    ok: data.writes > 0,
    code: data.writes > 0 ? null : E.ABORTED,
    errors: data.writes > 0 ? [] : [{ path: 'lock', message: '一次都没写成功（durationMs 太短或被 abort）' }],
    warnings: data.verifyMismatch > 0 ? [`回读不一致 ${data.verifyMismatch} 次（目标可能自己在写同一格）`] : [],
    data,
  };
}

export { E as LOCK_ERRORS, LockError, encodeValue, decodeValue };
export default { runChainLock, resolveOnce, encodeValue, decodeValue, E };
