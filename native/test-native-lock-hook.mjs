#!/usr/bin/env node
/**
 * native/test-native-lock-hook.mjs —— 链跟随锁 / 入口注入 / 重启重打 的自检。
 *
 * 这三件套来自 CE 官方教程第 8、9 关的真机通关经验（见 docs/LOCK-HOOK-REAPPLY.md）：
 *  1. lock：静态根 + offsets 每 tick 重解析，叶子搬家必须跟住（第 8 关「改变指针」会重建整条链）；
 *  2. hook：入口跳板 + 代码洞，「回放字节数 === 覆盖字节数」是构造期硬断言
 *     （第 9 关多抄 1 字节 → REX 前缀重复 → Access violation）；
 *  3. reapply：进程换代后重新打补丁（第 9 关「重新启动游戏并自动执行」会换进程）。
 *
 * 退出码：0=全绿；1=有断言失败。
 */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// 零 child_process：任何 require('child_process') 都直接抛
const Module = require('node:module');
const origLoad = Module._load;
let childProcessAttempts = 0;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'child_process' || request === 'node:child_process') {
    childProcessAttempts += 1;
    throw new Error('child_process is forbidden in native kernel (零外部进程)');
  }
  return origLoad.call(this, request, parent, isMain);
};

let PASS = 0;
const FAILS = [];
function check(cond, name, detail = '') {
  if (cond) {
    PASS += 1;
    console.log(`  [PASS] ${name}${detail ? '  — ' + detail : ''}`);
    return true;
  }
  FAILS.push(name);
  console.log(`  [FAIL] ${name}${detail ? '  — ' + detail : ''}`);
  return false;
}

const asUrl = (rel) => pathToFileURL(path.join(__dirname, rel)).href;
const chainlock = await import(asUrl('chainlock.js'));
const entryhook = await import(asUrl('entryhook.js'));
const reapply = await import(asUrl('reapply.js'));

// ---------------------------------------------------------------------------
// 内存假进程：可读写、可分配、可改保护
// ---------------------------------------------------------------------------
class MockSession {
  constructor() {
    this.is64Bit = true;
    this.pointerSize = 8;
    this.pages = new Map(); // base(BigInt) -> Buffer
    this.nextAlloc = 0x500000n;
    this.writes = 0;
    this.protectCalls = 0;
    this.flushed = [];
  }

  #pageOf(addr, size) {
    const a = BigInt(addr);
    for (const [base, buf] of this.pages) {
      if (a >= base && a + BigInt(size) <= base + BigInt(buf.length)) {
        return { base, buf, off: Number(a - base) };
      }
    }
    return null;
  }

  map(base, buf) {
    this.pages.set(BigInt(base), Buffer.from(buf));
  }

  peek(addr, size) {
    const p = this.#pageOf(addr, size);
    if (!p) return null;
    return p.buf.subarray(p.off, p.off + size);
  }

  read(addr, size) {
    const p = this.#pageOf(addr, size);
    if (!p) return { ok: false, code: 'E_UNREADABLE', errors: [{ path: 'read', message: `no page @${BigInt(addr).toString(16)}` }], warnings: [], data: null };
    return { ok: true, code: null, errors: [], warnings: [], data: { buf: Buffer.from(p.buf.subarray(p.off, p.off + size)), read: size } };
  }

  readPointer(addr, pointerSize = 0) {
    const ps = pointerSize || this.pointerSize;
    const r = this.read(addr, ps);
    if (!r.ok || r.data.read < ps) return null;
    return ps === 8 ? r.data.buf.readBigUInt64LE(0) : BigInt(r.data.buf.readUInt32LE(0));
  }

  write(addr, buf) {
    const p = this.#pageOf(addr, buf.length);
    if (!p) return { ok: false, code: 'E_WRITE_DENIED', errors: [{ path: 'write', message: 'no page' }], warnings: [], data: null };
    this.writes += 1;
    Buffer.from(buf).copy(p.buf, p.off);
    return { ok: true, code: null, errors: [], warnings: [], data: { written: buf.length } };
  }

  alloc(size) {
    const addr = this.nextAlloc;
    this.nextAlloc += BigInt(Math.ceil(size / 0x1000) * 0x1000);
    this.pages.set(addr, Buffer.alloc(size));
    return { ok: true, code: null, errors: [], warnings: [], data: { addr } };
  }

  protect() {
    this.protectCalls += 1;
    return { ok: true, code: null, errors: [], warnings: [], data: { oldProtect: 0x20 } };
  }

  flush(addr, size) {
    this.flushed.push([BigInt(addr), size]);
    return { ok: true, code: null, errors: [], warnings: [], data: { flushed: true } };
  }

  dispose() {
    return { ok: true, code: null, errors: [], warnings: [], data: { closed: true } };
  }
}

/**
 * 按 pointermap.forwardResolve 的真实语义造一条 4 段链：
 *   p = *(root) ; p += 0 ; p = *(p) ; p += 0x10 ; p = *(p) ; p += 0x18 ; p = *(p) ; p += 0 ; → leaf
 * 也就是 offsets = [0x0, 0x10, 0x18, 0x0]，共 3 个指针槽 + 1 个叶子。
 */
const CHAIN = {
  root: 0x10000n,
  slot1: 0x20000n,   // *(root) = slot1，slot1+0 存 slot2
  slot2: 0x30000n,
  slot3: 0x40000n,   // slot3+0x18 存 leaf
  leaf: 0x50000n,
};

function buildChain(session, { value = 5000 } = {}) {
  session.map(CHAIN.root, Buffer.alloc(0x40));
  session.map(CHAIN.slot1, Buffer.alloc(0x40));
  session.map(CHAIN.slot2, Buffer.alloc(0x40));
  session.map(CHAIN.slot3, Buffer.alloc(0x40));
  session.map(CHAIN.leaf, Buffer.alloc(0x40));
  session.peek(CHAIN.root, 8).writeBigUInt64LE(CHAIN.slot1, 0);
  session.peek(CHAIN.slot1, 8).writeBigUInt64LE(CHAIN.slot2, 0);
  session.peek(CHAIN.slot2, 0x20).writeBigUInt64LE(CHAIN.slot3, 0x10);
  session.peek(CHAIN.slot3, 0x20).writeBigUInt64LE(CHAIN.leaf, 0x18);
  session.peek(CHAIN.leaf, 4).writeInt32LE(value, 0);
  return [0x0, 0x10, 0x18, 0x0];
}

// ---------------------------------------------------------------------------
console.log('\n== chainlock：链跟随锁 ==');
{
  const s = new MockSession();
  const offsets = buildChain(s);
  // 让第 4 个 tick 后叶子搬家（模拟 CE 第 8 关「改变指针」重建链）
  let ticks = 0;
  const MOVED = 0x60000n;
  const clock = {
    now: () => ticks,
    sleep: async () => {
      ticks += 1;
      if (ticks === 4) {
        s.map(MOVED, Buffer.alloc(0x40));
        s.peek(CHAIN.slot3, 0x20).writeBigUInt64LE(MOVED, 0x18);
      }
    },
  };
  const res = await chainlock.runChainLock(s, { root: 0x10000n, offsets, value: 5000, durationMs: 10, intervalMs: 1, clock });
  check(res.ok, 'lock 至少写成功一次', `writes=${res.data.writes}`);
  check(res.data.relocations.length === 1, '记录到 1 次叶子搬家', JSON.stringify(res.data.relocations));
  check(res.data.relocations[0].from === '0x50000' && res.data.relocations[0].to === '0x60000', 'relocation 前后地址正确');
  const newLeaf = s.peek(0x60000n, 4);
  check(newLeaf.readInt32LE(0) === 5000, '搬家后的新叶子被写成 5000', `${newLeaf.readInt32LE(0)}`);
  check(res.data.finalAddress === '0x60000', 'finalAddress 落在新叶子', String(res.data.finalAddress));
  check(res.data.verifyMismatch === 0, '回读全部一致');
}

{
  const s = new MockSession();
  const offsets = buildChain(s);
  s.peek(CHAIN.slot3, 0x20).writeBigUInt64LE(0n, 0x18); // 链断掉
  let threw = null;
  try {
    await chainlock.runChainLock(s, { root: 0x10000n, offsets, value: 1, durationMs: 5, intervalMs: 1, clock: { now: () => 0, sleep: async () => {} } });
  } catch (error) { threw = error; }
  check(!!threw && threw.code === chainlock.LOCK_ERRORS.UNREADABLE, '第一 tick 解析失败 → 抛 E_LOCK_UNREADABLE', threw && threw.code);
}

{
  const s = new MockSession();
  const offsets = buildChain(s);
  let threw = null;
  try {
    await chainlock.runChainLock(s, { root: 0n, offsets, value: 1, durationMs: 5 });
  } catch (error) { threw = error; }
  check(!!threw && threw.code === chainlock.LOCK_ERRORS.BAD_PARAM, 'root 缺省 → E_LOCK_BAD_PARAM');
}

{
  const s = new MockSession();
  const buf = chainlock.encodeValue(5000, '4bytes');
  check(buf.length === 4 && buf.readInt32LE(0) === 5000, 'encodeValue 4bytes');
  const f = chainlock.encodeValue(1.5, 'float');
  check(Math.abs(chainlock.decodeValue(f, 'float') - 1.5) < 1e-6, 'float 往返一致');
}

// ---------------------------------------------------------------------------
console.log('\n== entryhook：入口注入 ==');
const PROLOGUE_13 = '554889e5488d6424a048895dc0'; // 第 9 关 FUN_10004bb70 的 13 字节
{
  const plan = entryhook.buildEntryHook({
    entry: 0x10004bb70n,
    prologue: PROLOGUE_13,
    condition: { kind: 'dword', offset: 0x14, equals: 1 },
    onMatch: { ret: true },
  });
  check(plan.prologueLen === 13, 'prologue 13 字节');
  check(plan.replayedLen === plan.coveredLen, '硬断言：回放字节数 === 覆盖字节数');
  check(plan.patchLen === 13, '入口补丁长度与 prologue 等长', `${plan.patchLen}`);
  check(plan.caveHex.startsWith('81B9'), '代码洞以 cmp dword [rcx+off],imm32 开头', plan.caveHex.slice(0, 16));
  check(plan.caveHex.includes('0F85'), '含 jne rel32 回放分支');
  check(plan.caveHex.endsWith('FFE0'), '代码洞以 jmp rax 收尾（跳回原函数）');
  check(plan.resume === '0x10004BB7D', 'resume = entry + 13', plan.resume);
}

{
  let threw = null;
  try {
    entryhook.buildEntryHook({ entry: 0x1000n, prologue: '554889e5', onMatch: { ret: true } });
  } catch (error) { threw = error; }
  check(!!threw && threw.code === entryhook.HOOK_ERRORS.PATCH_TOO_SHORT, 'prologue 太短 → E_HOOK_PATCH_TOO_SHORT', threw && threw.code);
}

{
  const plan = entryhook.buildEntryHook({
    entry: 0x10004bb70n,
    prologue: PROLOGUE_13,
    condition: { kind: 'dword', offset: 0x14, equals: 1 },
    onMatch: { writes: [{ offset: 0xa8, size: 4, value: 1 }], ret: true },
  });
  check(plan.writes.length === 1, '带字段写的计划可构造');
  check(plan.caveHex.includes('C781'), '含 mov dword [rcx+off],imm32 写指令');
}

{
  // 落盘 → 回读核对 → 还原
  const s = new MockSession();
  s.map(0x10004bb70n, Buffer.from(PROLOGUE_13 + '90'.repeat(16), 'hex'));
  const plan = entryhook.buildEntryHook({
    entry: 0x10004bb70n,
    prologue: PROLOGUE_13,
    condition: { kind: 'dword', offset: 0x14, equals: 1 },
    onMatch: { ret: true },
  });
  const applied = entryhook.applyHook(s, plan);
  check(applied.ok, 'applyHook 成功', JSON.stringify(applied.data || applied.errors));
  check(applied.data.replayedLen === applied.data.coveredLen, '回包里回放长度 === 覆盖长度（防第 9 关那个 bug）');
  const entryNow = s.peek(0x10004bb70n, 13);
  check(entryNow[0] === 0x48 && entryNow[1] === 0xb8, '入口首字节变成 mov rax,imm64');
  check(entryNow.subarray(10).every((b) => b === 0xff || b === 0xe0 || b === 0x90), '入口跳板 = jmp rax + nop 填充');
  const caveVa = BigInt(applied.data.cave);
  check(s.peek(caveVa, plan.cave.length).equals(plan.cave), '代码洞内容落盘正确');
  const reverted = entryhook.revertHook(s, plan);
  check(reverted.ok, 'revertHook 还原成功');
  check(reverted.data.bytes === plan.prologueHex, '还原后字节与原始一致', reverted.data.bytes);
}

{
  // 入口字节对不上 → 拒绝打补丁（防止打错函数）
  const s = new MockSession();
  s.map(0x10004bb70n, Buffer.from('c3' + '00'.repeat(20), 'hex'));
  const plan = entryhook.buildEntryHook({ entry: 0x10004bb70n, prologue: PROLOGUE_13, onMatch: { ret: true } });
  let threw = null;
  try { entryhook.applyHook(s, plan); } catch (error) { threw = error; }
  check(!!threw && threw.code === entryhook.HOOK_ERRORS.VERIFY_FAILED, '入口字节不符 → E_HOOK_VERIFY_FAILED（拒绝盲打）', threw && threw.code);
}

// ---------------------------------------------------------------------------
console.log('\n== reapply：进程换代后重打 ==');
{
  const calls = [];
  let round = 0;
  const clock = { now: () => round * 100, sleep: async () => { round += 1; } };
  const res = await reapply.watchAndReapply({
    imageName: 'gtutorial-x86_64.exe',
    skipPid: 111,
    timeoutMs: 10000,
    pollMs: 1,
    clock,
    listProcesses: () => (round === 0
      ? { ok: true, data: [{ pid: 111, name: 'gtutorial-x86_64.exe' }] }
      : { ok: true, data: [{ pid: 222, name: 'Gtutorial-X86_64.exe' }] }),
    apply: async ({ pid }) => { calls.push(pid); return { ok: true, entry: '0x10004BB70' }; },
  });
  check(res.ok, 'reapply 成功', JSON.stringify(res.data.events));
  check(calls.length === 1 && calls[0] === 222, '只对新 pid 222 重打（跳过旧 pid 111，且大小写不敏感）', JSON.stringify(calls));
  check(res.data.applies === 1, 'applies=1');
}

{
  let round = 0;
  const seen = [];
  const clock = { now: () => round * 100, sleep: async () => { round += 1; } };
  const res = await reapply.watchAndReapply({
    imageName: 'x.exe',
    timeoutMs: 5000,
    pollMs: 1,
    clock,
    listProcesses: () => (round === 0
      ? { ok: true, data: [{ pid: 1, name: 'x.exe' }] }
      : { ok: true, data: [{ pid: 2, name: 'x.exe' }] }),
    apply: async ({ pid }) => { seen.push(pid); throw Object.assign(new Error('boom'), { code: 'E_HOOK_VERIFY_FAILED' }); },
  });
  check(!res.ok, 'apply 抛错时整体 ok=false');
  check(res.data.events.some((e) => e.kind === 'apply-error' && e.code === 'E_HOOK_VERIFY_FAILED'), '错误被记录而不是吞掉');
  const errEvents = res.data.events.filter((e) => e.kind === 'apply-error');
  check(errEvents.length >= 1 && res.warnings.length === errEvents.length, 'warnings 与 apply-error 事件一一对应',
    `events=${errEvents.length} warnings=${res.warnings.length}`);
  check(res.data.applies === 0, 'apply 全失败时 applies=0');
}

{
  let threw = null;
  try { await reapply.watchAndReapply({ imageName: '', listProcesses: () => ({ ok: true, data: [] }), apply: async () => {} }); }
  catch (error) { threw = error; }
  check(!!threw && threw.code === reapply.REAPPLY_ERRORS.BAD_PARAM, 'imageName 缺省 → E_REAPPLY_BAD_PARAM');
}

{
  const clock = { now: () => 0, sleep: async () => {} };
  const res = await reapply.watchAndReapply({
    imageName: 'never.exe', timeoutMs: 0, pollMs: 1, clock,
    listProcesses: () => ({ ok: true, data: [] }), apply: async () => {},
  });
  check(!res.ok && res.code === reapply.REAPPLY_ERRORS.TIMEOUT, '等不到进程 → E_REAPPLY_TIMEOUT');
}

// ---------------------------------------------------------------------------
check(childProcessAttempts === 0, '全程零 child_process（0 次 require 尝试）');

console.log('');
if (FAILS.length === 0) {
  console.log(`ALL GREEN — ${PASS} 项断言全部通过`);
  process.exit(0);
}
console.log(`FAILED — ${PASS} passed, ${FAILS.length} failed:`);
for (const f of FAILS) console.log(`  - ${f}`);
process.exit(1);
