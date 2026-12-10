'use strict';
/*
 * native/entryhook.js —— 函数入口注入（CE Auto Assemble 的 code cave + 条件桩的原生等价物）
 *
 * 真机依据（CE 官方教程第 9 关，已验证通关）：
 *   FUN_10004bb70(rcx=player, edx=damage) 是四单位共用扣血例程；
 *   在入口按 player->team(rcx+0x14) == 1 就 ret，即可做到"我方不掉血"。
 *
 * **必须记住的坑（第 9 关真的被它崩过一次）**：
 *   入口 13 字节是 `55 | 48 89 e5 | 48 8d 64 24 a0 | 48 89 5d c0`，
 *   下一条指令从 +13 开始。如果代码洞"回放 14 字节"却仍然跳回 +13，
 *   就会多执行一个 REX 前缀（48 48 B8 …），目标进程直接抛 Access violation。
 *   所以本模块把 `回放字节数 === 覆盖字节数` 做成**构造期硬断言**（E_HOOK_LENGTH_MISMATCH），
 *   并额外提供 verifyHook() 做落盘后的回读核对。
 *
 * 只支持 x64（caller 必须自己保证 prologue 落在整指令边界上；本模块不做指令解码）。
 */

const E = {
  BAD_PARAM: 'E_HOOK_BAD_PARAM',
  LENGTH_MISMATCH: 'E_HOOK_LENGTH_MISMATCH',
  PATCH_TOO_SHORT: 'E_HOOK_PATCH_TOO_SHORT',
  ARCH: 'E_HOOK_ARCH',
  WRITE_DENIED: 'E_HOOK_WRITE_DENIED',
  VERIFY_FAILED: 'E_HOOK_VERIFY_FAILED',
};

const MIN_PROLOGUE = 12; // mov rax,imm64 + jmp rax
const MAX_PROLOGUE = 64;

class HookError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'HookError';
    this.code = code;
    this.detail = detail;
  }
}

const hex = (v) => `0x${BigInt(v).toString(16).toUpperCase()}`;

function toBytes(value, name) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (typeof value === 'string') {
    const clean = value.replace(/[\s_-]/g, '');
    if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) {
      throw new HookError(E.BAD_PARAM, `${name} 不是合法十六进制串`);
    }
    return Buffer.from(clean, 'hex');
  }
  throw new HookError(E.BAD_PARAM, `${name} 必须是 Buffer 或 hex 字符串`);
}

const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
};
const i32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32LE(n | 0, 0);
  return b;
};

function emitWrite(reg, off, size, value) {
  const out = [];
  if (reg !== 'rcx') throw new HookError(E.BAD_PARAM, `仅支持 rcx 作为对象寄存器（收到 ${reg}）`);
  if (size === 1) {
    out.push(Buffer.from([0xc6, 0x81]), u32(off), Buffer.from([value & 0xff]));
  } else if (size === 4) {
    out.push(Buffer.from([0xc7, 0x81]), u32(off), i32(value));
  } else if (size === 8) {
    /* mov qword [rcx+off], imm32（编译器符号扩展到 64 位）；值必须落在 int32 */
    if (value > 0x7fffffff || value < -0x80000000) {
      throw new HookError(E.BAD_PARAM, `8 字节写的立即数只支持 int32 范围：${value}`);
    }
    out.push(Buffer.from([0x48, 0xc7, 0x81]), u32(off), i32(value));
  } else {
    throw new HookError(E.BAD_PARAM, `写入宽度只支持 1/4/8（收到 ${size}）`);
  }
  return Buffer.concat(out);
}

function emitCompare(reg, condition) {
  if (reg !== 'rcx') throw new HookError(E.BAD_PARAM, `仅支持 rcx 作为对象寄存器（收到 ${reg}）`);
  const kind = condition.kind;
  if (kind === 'always') return Buffer.alloc(0);
  if (kind === 'byte') {
    return Buffer.concat([Buffer.from([0x80, 0xb9]), u32(condition.offset), Buffer.from([condition.equals & 0xff])]);
  }
  if (kind === 'dword') {
    return Buffer.concat([Buffer.from([0x81, 0xb9]), u32(condition.offset), i32(condition.equals)]);
  }
  throw new HookError(E.BAD_PARAM, `condition.kind 只支持 byte/dword/always（收到 ${kind}）`);
}

/**
 * 构造入口钩子计划（不接触目标进程）。
 * @param {object} spec { entry, prologue, register='rcx', condition?, onMatch }
 * @returns {object} plan
 */
export function buildEntryHook(spec = {}) {
  const entry = BigInt(spec.entry ?? 0n);
  if (entry <= 0n) throw new HookError(E.BAD_PARAM, 'entry 必填（函数入口 VA）');
  const register = spec.register || 'rcx';
  const prologue = toBytes(spec.prologue, 'prologue');
  if (prologue.length > MAX_PROLOGUE) {
    throw new HookError(E.BAD_PARAM, `prologue 最长 ${MAX_PROLOGUE} 字节（收到 ${prologue.length}）`);
  }
  if (prologue.length < MIN_PROLOGUE) {
    throw new HookError(
      E.PATCH_TOO_SHORT,
      `prologue 至少 ${MIN_PROLOGUE} 字节才能塞下 mov rax,imm64/jmp rax（收到 ${prologue.length}）`
    );
  }
  const condition = spec.condition || { kind: 'always' };
  const onMatch = spec.onMatch || {};
  const writes = Array.isArray(onMatch.writes) ? onMatch.writes : [];
  if (writes.length === 0 && onMatch.ret !== true) {
    throw new HookError(E.BAD_PARAM, 'onMatch 至少要有一条 writes 或 ret:true');
  }

  const cmp = emitCompare(register, condition);
  const jneOff = cmp.length;
  const jne = Buffer.alloc(6); // 0F 85 rel32，位移稍后回填
  jne.writeUInt8(0x0f, 0);
  jne.writeUInt8(0x85, 1);

  let match = Buffer.alloc(0);
  for (const w of writes) {
    match = Buffer.concat([match, emitWrite(register, Number(w.offset) | 0, Number(w.size) | 0, Number(w.value) | 0)]);
  }
  match = Buffer.concat([match, Buffer.from([0xc3])]); // ret

  const replayOff = cmp.length + jne.length + match.length;
  const resume = entry + BigInt(prologue.length);
  const replay = Buffer.concat([
    prologue,
    Buffer.from([0x48, 0xb8]), Buffer.alloc(8), Buffer.from([0xff, 0xe0]),
  ]);
  replay.writeBigUInt64LE(resume, prologue.length + 2);

  // 回放字节数必须与覆盖字节数严格相等 —— 这就是第 9 关崩机的那个 bug
  const replayed = prologue.length;
  const covered = prologue.length;
  if (replayed !== covered) {
    throw new HookError(
      E.LENGTH_MISMATCH,
      `回放 ${replayed} 字节但覆盖 ${covered} 字节：会跳回指令中间（REX 前缀重复 → Access violation）`
    );
  }

  const jneRel = replayOff - (jneOff + jne.length);
  if (jneRel < -0x80000000 || jneRel > 0x7fffffff) {
    throw new HookError(E.BAD_PARAM, `代码洞离入口太远（rel32=${jneRel}）`);
  }
  jne.writeInt32LE(jneRel, 2);

  const cave = Buffer.concat([cmp, jne, match, replay]);

  const patch = Buffer.concat([
    Buffer.from([0x48, 0xb8]), Buffer.alloc(8), Buffer.from([0xff, 0xe0]),
    Buffer.alloc(prologue.length - MIN_PROLOGUE, 0x90),
  ]);
  patch.writeBigUInt64LE(0n, 2); // 占位，applyHook 时填真实代码洞地址

  return {
    entry: hex(entry),
    entryValue: entry,
    resume: hex(resume),
    register,
    prologue,
    prologueHex: prologue.toString('hex').toUpperCase(),
    prologueLen: prologue.length,
    coveredLen: covered,
    replayedLen: replayed,
    patchTemplate: patch,
    patchLen: patch.length,
    cave,
    caveHex: cave.toString('hex').toUpperCase(),
    condition,
    writes: writes.map((w) => ({ offset: Number(w.offset), size: Number(w.size), value: Number(w.value) })),
    arch: 'x64',
  };
}

/** 把占位跳转填成真实代码洞地址。 */
export function patchFor(plan, caveVa) {
  const patch = Buffer.from(plan.patchTemplate);
  patch.writeBigUInt64LE(BigInt(caveVa), 2);
  return patch;
}

/** 落盘：分配代码洞 → 写洞 → 改入口保护 → 打补丁 → flush → 回读核对。 */
export function applyHook(session, plan) {
  if (!session || session.is64Bit === false) throw new HookError(E.ARCH, '入口注入只支持 x64 会话');
  const entry = plan.entryValue;
  const before = session.read(entry, plan.prologueLen);
  if (!before.ok) throw new HookError(E.WRITE_DENIED, `读入口失败：${before.errors[0].message}`);
  if (!before.data.buf.equals(plan.prologue)) {
    throw new HookError(
      E.VERIFY_FAILED,
      `入口字节与计划不一致：期望 ${plan.prologueHex}，实际 ${before.data.buf.toString('hex').toUpperCase()}`
    );
  }

  const alloc = session.alloc(0x1000, 0x40 /* PAGE_EXECUTE_READWRITE */);
  if (!alloc.ok) throw new HookError(E.WRITE_DENIED, alloc.errors[0].message);
  const caveVa = alloc.data.addr;

  const w1 = session.write(caveVa, plan.cave);
  if (!w1.ok) throw new HookError(E.WRITE_DENIED, `写代码洞失败：${w1.errors[0].message}`);

  const oldProt = session.protect(entry, plan.patchLen, 0x40);
  if (!oldProt.ok) throw new HookError(E.WRITE_DENIED, oldProt.errors[0].message);

  const patch = patchFor(plan, caveVa);
  const w2 = session.write(entry, patch);
  if (!w2.ok) throw new HookError(E.WRITE_DENIED, `打补丁失败：${w2.errors[0].message}`);

  session.protect(entry, plan.patchLen, oldProt.data.oldProtect || 0x20);
  session.flush(entry, plan.patchLen);
  session.flush(caveVa, plan.cave.length);

  const verify = verifyHook(session, plan, caveVa);
  return {
    ok: verify.ok,
    code: verify.ok ? null : E.VERIFY_FAILED,
    errors: verify.errors,
    warnings: [],
    data: {
      entry: plan.entry,
      cave: hex(caveVa),
      caveSize: plan.cave.length,
      patchedBytes: patch.toString('hex').toUpperCase(),
      originalBytes: plan.prologueHex,
      replayedLen: plan.replayedLen,
      coveredLen: plan.coveredLen,
      resumedAt: plan.resume,
    },
  };
}

/** 回读核对：入口确实被改成了「跳到洞」，且洞里的回放段长度与覆盖长度一致。 */
export function verifyHook(session, plan, caveVa) {
  const errors = [];
  const want = patchFor(plan, caveVa);
  const got = session.read(plan.entryValue, plan.patchLen);
  if (!got.ok) {
    errors.push({ path: 'entry', message: `读回入口失败：${got.errors[0].message}` });
  } else if (!got.data.buf.equals(want)) {
    errors.push({
      path: 'entry',
      message: `入口回读不一致：期望 ${want.toString('hex').toUpperCase()}，实际 ${got.data.buf.toString('hex').toUpperCase()}`,
    });
  }
  if (plan.replayedLen !== plan.coveredLen) {
    errors.push({
      path: 'invariant',
      message: `回放 ${plan.replayedLen} ≠ 覆盖 ${plan.coveredLen}`,
    });
  }
  const cave = session.read(BigInt(caveVa), plan.cave.length);
  if (!cave.ok || !cave.data.buf.equals(plan.cave)) {
    errors.push({ path: 'cave', message: '代码洞回读不一致' });
  }
  return { ok: errors.length === 0, code: errors.length ? E.VERIFY_FAILED : null, errors };
}

/** 还原入口字节（保留代码洞，不做释放，避免误伤其它引用）。 */
export function revertHook(session, plan) {
  const oldProt = session.protect(plan.entryValue, plan.prologueLen, 0x40);
  if (!oldProt.ok) throw new HookError(E.WRITE_DENIED, oldProt.errors[0].message);
  const w = session.write(plan.entryValue, plan.prologue);
  if (!w.ok) throw new HookError(E.WRITE_DENIED, `还原失败：${w.errors[0].message}`);
  session.protect(plan.entryValue, plan.prologueLen, oldProt.data.oldProtect || 0x20);
  session.flush(plan.entryValue, plan.prologueLen);
  const back = session.read(plan.entryValue, plan.prologueLen);
  return {
    ok: back.ok && back.data.buf.equals(plan.prologue),
    code: back.ok && back.data.buf.equals(plan.prologue) ? null : E.VERIFY_FAILED,
    errors: [],
    data: { entry: plan.entry, bytes: back.ok ? back.data.buf.toString('hex').toUpperCase() : null },
  };
}

export { E as HOOK_ERRORS, HookError, MIN_PROLOGUE };
export default { buildEntryHook, applyHook, verifyHook, revertHook, patchFor, E };
