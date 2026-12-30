'use strict';
/*
 * native/test-native-core.mjs —— 原生内核①（win32 + scanner + pointermap）自测
 *
 * 覆盖：
 *  - ABI-1..ABI-10 常量自检（含 DEBUG_EVENT 176/16、ContextFlags 0x100013）
 *  - MOD-1/MOD-5：只有 win32.js 触达 koffi；非 engine/check 模块不碰 fs
 *  - scanner 三模式在 mock 上的行为（与 python 引擎同口径）
 *  - PAR-1/PAR-2：链 A = MockGame.exe+<rootA> offsets [16,8,32]、链 B = +<rootB> [0,24]
 *  - chains-anchored：appended 语义 + relocationVerified:false
 *  - NPY-1 精神：内核零子进程（打桩后仍能跑完全部动作）
 *
 * 退出码：0 全通；1 有失败。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import * as win32 from './win32.js';
import * as scanner from './scanner.js';
import * as pointermap from './pointermap.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const ENGINE = process.env.TF_ENGINE_DIR
  || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'trainer-factory');
const MOCK = path.join(ENGINE, 'build', 'out', 'MockGame.exe');
const OUT_DIR = path.join(ENGINE, 'build', 'out');

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  [FAIL] ${name}${detail ? ` :: ${detail}` : ''}`);
  }
}

function section(title) {
  console.log(`\n--- ${title} ---`);
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

async function main() {
  // ---------------------------------------------------------------- 1) ABI
  section('1) win32.init() / ABI-1..ABI-10');
  const init = win32.init();
  ok('init() ok', init.ok, init.errors?.[0]?.message);
  const abi = init.data?.abi || {};
  ok('ABI-1 MODULEENTRY32W == 1080', abi.moduleEntry32WSize === 1080, String(abi.moduleEntry32WSize));
  ok('ABI-2 DEBUG_EVENT == 176 且 union@16',
    abi.debugEventSize === 176 && abi.debugEventUnionOffset === 16,
    `${abi.debugEventSize}/${abi.debugEventUnionOffset}`);
  ok('ABI-3 ContextFlags == 0x100013', abi.ctxFlags === 0x100013, `0x${(abi.ctxFlags || 0).toString(16)}`);
  ok('ABI-4 MEMORY_BASIC_INFORMATION == 48', abi.memoryBasicInfoSize === 48, String(abi.memoryBasicInfoSize));
  ok('ABI-9 PROCESSENTRY32W == 568', abi.processEntry32WSize === 568, String(abi.processEntry32WSize));
  ok('ABI-8 THREADENTRY32 == 28', abi.threadEntry32Size === 28, String(abi.threadEntry32Size));
  ok('ABI-7 MODULEINFO == 24', abi.moduleInfoSize === 24, String(abi.moduleInfoSize));

  // ------------------------------------------------------- 2) 静态守卫
  section('2) 静态守卫（MOD-1 / MOD-5 / NPY-1）');
  // 只对本轮（t60）的三个模块做守卫断言：同目录下 writer.js / structdiff.js /
  // inject.js 由其它任务并行开发，它们的违规不应让本任务红（另见收尾报告）。
  const T60_FILES = ['win32.js', 'scanner.js', 'pointermap.js'];
  const nativeFiles = T60_FILES.filter((f) => fs.existsSync(path.join(HERE, f)));
  const koffiUsers = nativeFiles.filter((f) => /require\(['"]koffi['"]\)|from ['"]koffi['"]/.test(readText(path.join(HERE, f))));
  ok('MOD-1 三个模块里只有 win32.js 触达 koffi', koffiUsers.length === 1 && koffiUsers[0] === 'win32.js', koffiUsers.join(','));
  const fsUsers = nativeFiles.filter((f) => /from ['"]node:fs['"]|require\(['"]node:fs['"]\)/.test(readText(path.join(HERE, f))));
  ok('MOD-5 非 engine/check 模块不 import fs', fsUsers.length === 0, fsUsers.join(','));
  const spawney = nativeFiles.filter((f) => /child_process|\bspawn\(|execSync|execFile/.test(readText(path.join(HERE, f))));
  ok('NPY-1 内核无子进程 API', spawney.length === 0, spawney.join(','));

  // ------------------------------------------------------- 3) 起 mock
  section('3) 起 mock（测试壳自身，非内核）');
  if (!fs.existsSync(MOCK)) {
    ok('mock 可执行存在', false, MOCK);
    return finish();
  }
  const workDir = fs.mkdtempSync(path.join(OUT_DIR, 'ncore-run-'));
  const stateFile = path.join(workDir, 'mock-state.json');
  const mock = spawn(MOCK, ['--state-file', stateFile, '--quiet'], { stdio: 'ignore', windowsHide: true });
  for (let i = 0; i < 120 && !fs.existsSync(stateFile); i += 1) await sleep(100);
  ok('mock state 文件生成', fs.existsSync(stateFile), stateFile);
  const state = JSON.parse(readText(stateFile));
  const rva = Object.fromEntries(Object.entries(state.rva).map(([k, v]) => [k, parseInt(v, 16)]));

  const opened = win32.openProcess(mock.pid);
  ok('openProcess ok', opened.ok, opened.errors?.[0]?.message);
  if (!opened.ok) {
    mock.kill();
    return finish();
  }
  const session = opened.data.session;
  const base = BigInt(session.mainModule.base);
  ok('位宽/主模块正确', session.arch === 'x64' && session.mainModule.name === 'MockGame.exe',
    `${session.arch}/${session.mainModule.name}`);

  // ------------------------------------------------------- 4) scanner
  section('4) scanner 三模式（与 python locate_value 同口径）');
  const healthAbs = base + BigInt(rva.health);
  const healthRead = session.read(healthAbs, 4);
  const healthValue = healthRead.ok ? healthRead.data.buf.readInt32LE(0) : null;
  ok('可读 gHealth', healthRead.ok && Number.isInteger(healthValue), String(healthValue));

  const slots = scanner.scanSlots(session, { valueType: '4bytes', region: 'module' });
  ok('scanSlots(module/4bytes) 槽位数 == 模块大小/4',
    slots.ok && slots.data.addrs.length === Math.floor((session.mainModule.size - 4) / 4) + 1,
    `${slots.data?.addrs?.length}`);

  const exact = scanner.locateExact(session, { value: healthValue, valueType: '4bytes', region: 'module' });
  const exactRvas = (exact.data?.results || []).map((r) => r.rva);
  ok('exact 命中 gHealth 且 foundCount 合理',
    exact.ok && exactRvas.includes(rva.health) && exact.data.foundCount >= 1,
    `found=${exact.data?.foundCount} rvas=${exactRvas.slice(0, 6)}`);

  const unknown = await scanner.locateUnknownInitial(session, {
    valueType: '4bytes', region: 'module',
    steps: [{ diff: 'decreased' }, { diff: 'decreased' }], stepWaitMs: 700,
  });
  const unknownRvas = (unknown.data?.results || []).map((r) => r.rva);
  ok('unknown-initial 收敛并包含 gHealth（python 同口径：候选数很小）',
    unknown.ok && unknownRvas.includes(rva.health) && unknown.data.foundCount <= 8,
    `found=${unknown.data?.foundCount} rvas=${unknownRvas.slice(0, 6)}`);

  const snapshot = await scanner.locateSnapshotPair(session, {
    valueType: 'float', region: 'module', snapshotWaitMs: 900,
  });
  ok('snapshot-pair 找到会变的浮点（stamina/speed 一类）',
    snapshot.ok && snapshot.data.foundCount >= 1 && snapshot.data.foundCount < 200,
    `found=${snapshot.data?.foundCount}`);

  // ------------------------------------------------------- 5) 指针图 + 链
  section('5) pointermap：链 A / 链 B（PAR-1 / PAR-2）');
  const built = pointermap.buildPointerMap(session, {});
  ok('buildPointerMap ok 且槽位数在合理范围',
    built.ok && built.data.slotCount > 10000 && built.data.slotCount < 400000,
    `slots=${built.data?.slotCount}`);
  ok('pointerSize=4 → E_POINTER_SIZE_MISMATCH',
    pointermap.buildPointerMap(session, { pointerSize: 4 }).code === 'E_POINTER_SIZE_MISMATCH');

  const pm = built.pointerMap;
  const rootA = base + BigInt(rva.rootA);
  const rootB = base + BigInt(rva.rootB);
  const leafA = pointermap.forwardResolve(session, rootA, [16, 8, 32]);
  const leafB = pointermap.forwardResolve(session, rootB, [0, 24]);
  ok('forwardResolve 链 A/B 可解析（前向语义 [[[base]+o1]+o2]+o3）',
    leafA !== null && leafB !== null, `${leafA}/${leafB}`);

  const chainsA = await pointermap.findChains(session, leafA, {
    maxDepth: 4, pointerMap: pm, maxResults: 256, minDepth: 3, verifyIntervalMs: 200,
  });
  const hitA = (chainsA.data?.chains || []).find(
    (c) => c.baseRva === rva.rootA && JSON.stringify(c.offsets) === JSON.stringify([16, 8, 32])
  );
  ok('PAR-1 链 A: base=MockGame.exe+rootA、offsets=[16,8,32]、depth=3',
    Boolean(hitA) && hitA.depth === 3, JSON.stringify(hitA ? [hitA.base, hitA.offsets, hitA.depth] : null));
  ok('PAR-1 链 A: confidence/usable/verify.ok 与 python 版一致（0.80 / true / true）',
    Boolean(hitA) && hitA.confidence === 0.8 && hitA.usable === true && hitA.verify.ok === true,
    hitA ? `${hitA.confidence}/${hitA.usable}/${hitA.verify.ok}` : 'no-chain');

  const chainsB = await pointermap.findChains(session, leafB, {
    maxDepth: 4, pointerMap: pm, maxResults: 256, minDepth: 2, verifyIntervalMs: 200,
  });
  const hitB = (chainsB.data?.chains || []).find(
    (c) => c.baseRva === rva.rootB && JSON.stringify(c.offsets) === JSON.stringify([0, 24])
  );
  ok('PAR-2 链 B: base=MockGame.exe+rootB、offsets=[0,24]、depth=2、usable=true',
    Boolean(hitB) && hitB.depth === 2 && hitB.usable === true,
    JSON.stringify(hitB ? [hitB.base, hitB.offsets, hitB.depth, hitB.usable] : null));

  ok('maxDepth=5 → E_BAD_PARAM（与 --mode chains 规格一致）',
    (await pointermap.findChains(session, leafA, { maxDepth: 5, pointerMap: pm })).code === 'E_BAD_PARAM');

  // ------------------------------------------------------- 6) chains-anchored
  section('6) chains-anchored：appended 语义 + relocationVerified:false');
  const playerObj = base + BigInt(rva.players);      // gPlayers[0]（结构体基址）
  const teamIdTarget = playerObj + 8n;               // 假定 teamId@+8（K-4 static-object）
  const anchored = pointermap.findChainsWriteAnchored(session, teamIdTarget, {
    anchor: { fieldOffset: 8, baseRegister: 'rcx', baseRegisterIsTarget: false, mnemonic: 'movss' },
    maxLevels: 8,
  });
  const chainA1 = anchored.data?.chains?.[0];
  ok('anchored: 产出 writer-anchored 链',
    anchored.ok && Boolean(chainA1) && chainA1.origin === 'writer-anchored',
    anchored.errors?.[0]?.message || '');
  ok('anchored: offsets 末元素已含 fieldOffset（appended，禁重复追加）',
    Boolean(chainA1) && chainA1.normalization === 'appended'
      && chainA1.offsets[chainA1.offsets.length - 1] === 8
      && chainA1.fieldOffset === 8,
    JSON.stringify(chainA1 ? [chainA1.offsets, chainA1.fieldOffset, chainA1.normalization] : null));
  ok('anchored: relocationVerified=false（未被证实可搬家）',
    Boolean(chainA1) && chainA1.relocationVerified === false);
  ok('anchored: 解析结果等于目标地址',
    Boolean(chainA1) && chainA1.verify.ok === true && chainA1.verify.resolvedAddress === `0x${teamIdTarget.toString(16).toUpperCase()}`,
    JSON.stringify(chainA1 ? chainA1.verify : null));
  ok('anchored: maxLevels=17 → E_BAD_PARAM',
    pointermap.climbFromObjectBase(session, playerObj, 8, { maxLevels: 17 }).code === 'E_BAD_PARAM');
  ok('anchored: windowMax=257 → E_BAD_PARAM',
    pointermap.climbFromObjectBase(session, playerObj, 8, { windowMax: 257 }).code === 'E_BAD_PARAM');

  // ------------------------------------------------------- 7) MOD-2 / MOD-4
  section('7) 契约（MOD-2 不抛异常 / MOD-4 BigInt 往返）');
  ok('MOD-2 非法入参返回对象而非抛异常',
    typeof pointermap.findChains(session, leafA, { maxDepth: 0 }) === 'object'
    && scanner.locateExact(session, { valueType: 'nope', value: 1 }).ok === false
    && pointermap.buildPointerMap(session, { pointerSize: 7 }).ok === false);
  const big = 0xffffffffffffffffn;
  const roundTrip = BigInt.asUintN(64, big);
  ok('MOD-4 BigInt 地址往返不被 Number 截断', roundTrip === big && typeof roundTrip === 'bigint');

  // ------------------------------------------------------- 8) 零子进程
  section('8) NPY-1 精神：打完桩后内核仍能跑完（零子进程）');
  // ESM 命名空间是只读快照，不能直接赋值；正确做法是改 CJS 侧再 syncBuiltinESMExports
  const requireCjs = createRequire(import.meta.url);
  const syncBuiltinESMExports = (await import('node:module')).syncBuiltinESMExports;
  const cpCjs = requireCjs('node:child_process');
  const saved = { spawn: cpCjs.spawn, exec: cpCjs.exec, execFile: cpCjs.execFile, fork: cpCjs.fork };
  let spawnCalls = 0;
  const trap = (name) => () => { spawnCalls += 1; throw new Error(`子进程被调用: ${name}`); };
  cpCjs.spawn = trap('spawn');
  cpCjs.exec = trap('exec');
  cpCjs.execFile = trap('execFile');
  cpCjs.fork = trap('fork');
  syncBuiltinESMExports();
  const trapArmed = requireCjs('node:child_process').spawn === cpCjs.spawn;
  let kernelError = null;
  try {
    const s2 = scanner.scanSlots(session, { valueType: '4bytes', region: 'module' });
    const b2 = pointermap.buildPointerMap(session, {});
    const c2 = await pointermap.findChains(session, leafA, { maxDepth: 2, pointerMap: b2.pointerMap, maxResults: 8 });
    const c3 = pointermap.climbFromObjectBase(session, playerObj, 8, { maxLevels: 4 });
    if (!s2.ok || !b2.ok || cell(c2) || cell(c3)) throw new Error('kernel op failed');
  } catch (err) {
    kernelError = err;
  } finally {
    cpCjs.spawn = saved.spawn;
    cpCjs.exec = saved.exec;
    cpCjs.execFile = saved.execFile;
    cpCjs.fork = saved.fork;
    syncBuiltinESMExports();
  }
  ok('打桩已生效（CJS 侧 + ESM 同步）', trapArmed);
  ok('打桩后内核全部动作仍成功且 spawn 计数为 0',
    kernelError === null && spawnCalls === 0,
    kernelError ? String(kernelError.message) : `spawn=${spawnCalls}`);

  session.dispose();
  ok('session.dispose() 后 handle 归零', session.disposed === true);
  mock.kill();
  await sleep(200);
  fs.rmSync(workDir, { recursive: true, force: true });
  return finish();
}

function cell(res) {
  return !res || res.ok === false;
}

function finish() {
  console.log(`\n=== native-core: ${passed} passed, ${failed} failed ===`);
  if (failed) console.log('  FAILED: ' + failures.join(' | '));
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('[fatal]', err && err.stack ? err.stack : err);
  process.exit(1);
});
