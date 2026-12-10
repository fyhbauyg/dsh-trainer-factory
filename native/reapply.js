'use strict';
/*
 * native/reapply.js —— 进程重启后自动重打补丁
 * （CE "auto run script on process open" 的原生等价物）
 *
 * 真机依据（CE 官方教程第 9 关）：点「重新启动游戏并自动执行」时，
 * 目标进程退出并拉起同名的新进程；我们打在旧进程 .text 上的
 * 入口补丁随进程消失，必须在新进程里重新打一次。CE 里靠 CE 自己做这件事，
 * 没有 CE 时必须自己盯着 PID 换代。
 *
 * 硬约束：
 *  - 只认「新 pid」：同一个 pid 不重复 apply（防抖）；
 *  - apply 抛错不终止 watch，记进 events，继续等下一次；
 *  - 全程可注入 listProcesses / clock，测试不需要真进程。
 */

const E = {
  BAD_PARAM: 'E_REAPPLY_BAD_PARAM',
  LIST_FAILED: 'E_REAPPLY_LIST_FAILED',
  TIMEOUT: 'E_REAPPLY_TIMEOUT',
};

class ReapplyError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'ReapplyError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * 盯同名进程换代并重放补丁。
 * @param {object} opts
 *   imageName     进程映像名（大小写不敏感），如 'SampleGame.exe'
 *   apply         async ({pid}) => 任意结果；抛错会被记录
 *   listProcesses () => { ok, data:[{pid,name}] }，默认 win32.listProcesses
 *   timeoutMs     总预算，默认 60000
 *   pollMs        轮询间隔，默认 300
 *   maxApplies    最多重放几次，默认 1
 *   skipPid       起始 pid（下一个不同 pid 才算换代）
 *   clock         { now, sleep } 注入用
 * @returns {Promise<object>} { ok, data:{ applies, events, lastPid } }
 */
export async function watchAndReapply(opts = {}) {
  const imageName = typeof opts.imageName === 'string' ? opts.imageName.trim() : '';
  if (!imageName) throw new ReapplyError(E.BAD_PARAM, 'imageName 必填');
  if (typeof opts.apply !== 'function') throw new ReapplyError(E.BAD_PARAM, 'apply 必须是函数');
  if (typeof opts.listProcesses !== 'function') throw new ReapplyError(E.BAD_PARAM, 'listProcesses 必填');

  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(0, Number(opts.timeoutMs)) : 60000;
  const pollMs = Number.isFinite(opts.pollMs) ? Math.max(0, Number(opts.pollMs)) : 300;
  const maxApplies = Number.isFinite(opts.maxApplies) ? Math.max(1, Number(opts.maxApplies)) : 1;
  const clock = opts.clock || { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
  const wanted = imageName.toLowerCase();
  const seen = new Set();
  if (Number.isInteger(opts.skipPid) && opts.skipPid > 0) seen.add(opts.skipPid);

  const events = [];
  let applies = 0;
  let lastPid = null;
  const t0 = clock.now();

  while (applies < maxApplies && clock.now() - t0 < timeoutMs) {
    const listed = opts.listProcesses();
    if (!listed || listed.ok !== true) {
      const message = listed && listed.errors && listed.errors[0] ? listed.errors[0].message : 'listProcesses 失败';
      events.push({ at: clock.now() - t0, kind: 'list-error', message });
      await clock.sleep(pollMs);
      continue;
    }
    const rows = (listed.data || []).filter((r) => String(r.name || '').toLowerCase() === wanted);
    for (const row of rows) {
      const pid = Number(row.pid);
      if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue;
      seen.add(pid);
      lastPid = pid;
      const started = clock.now();
      try {
        const result = await opts.apply({ pid });
        applies += 1;
        events.push({ at: started - t0, kind: 'applied', pid, ms: clock.now() - started, result: summarize(result) });
      } catch (error) {
        events.push({
          at: started - t0,
          kind: 'apply-error',
          pid,
          code: error && error.code ? error.code : 'E_UNKNOWN',
          message: error && error.message ? String(error.message) : String(error),
        });
      }
      if (applies >= maxApplies) break;
    }
    if (applies >= maxApplies) break;
    await clock.sleep(pollMs);
  }

  const ok = applies > 0;
  return {
    ok,
    code: ok ? null : E.TIMEOUT,
    errors: ok ? [] : [{ path: 'reapply', message: `${timeoutMs}ms 内没有等到新的 ${imageName} 进程` }],
    warnings: events.filter((e) => e.kind === 'apply-error').map((e) => `${e.pid}: ${e.code} ${e.message}`),
    data: { imageName, applies, events, lastPid, waitedMs: clock.now() - t0 },
  };
}

function summarize(result) {
  if (result && typeof result === 'object') {
    const pick = {};
    for (const k of ['ok', 'code', 'entry', 'cave', 'patchedBytes', 'address', 'writes']) {
      if (result[k] !== undefined) pick[k] = result[k];
    }
    if (result.data && typeof result.data === 'object') {
      for (const k of ['entry', 'cave', 'patchedBytes', 'writes', 'finalAddress']) {
        if (result.data[k] !== undefined) pick[k] = result.data[k];
      }
    }
    return pick;
  }
  return result === undefined ? null : result;
}

export { E as REAPPLY_ERRORS, ReapplyError };
export default { watchAndReapply, E };
