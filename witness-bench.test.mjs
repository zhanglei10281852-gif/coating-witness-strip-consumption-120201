import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, describe } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  processCase,
  evaluateSupplement,
  BenchSession,
  mapLocalToEntity,
  normInterval,
  intersectIntervals,
  sameInterval,
  analyzeReports,
} from './witness-bench.mjs';
import caseJson from './inputs/case.json' with { type: 'json' };

const entry = fileURLToPath(new URL('./witness-bench.mjs', import.meta.url));
const bundledCaseFile = fileURLToPath(new URL('./inputs/case.json', import.meta.url));

// ---------- 坐标基础 ----------

describe('坐标换算：翻向反射、左闭右开', () => {
  test('m1 不翻向：局部坐标即实体坐标', () => {
    const m1 = caseJson.mounts.m1;
    assert.deepEqual(mapLocalToEntity(m1, [4, 6]), { lo: 4, hi: 6 });
  });

  test('m2 翻向：本地 [6,8) 反射为实体 [4,6)，与 low 饱和段同段', () => {
    const m2 = caseJson.mounts.m2;
    assert.deepEqual(mapLocalToEntity(m2, [6, 8]), { lo: 4, hi: 6 });
    assert.deepEqual(mapLocalToEntity(m2, [9, 12]), { lo: 0, hi: 3 });
  });

  test('wrongMount 陷阱：m2 本地 [4,6) 反射到实体 [6,8)，不是 [4,6)', () => {
    const m2 = caseJson.mounts.m2;
    assert.deepEqual(mapLocalToEntity(m2, [4, 6]), { lo: 6, hi: 8 });
    // 半开区间端点相接不算相交
    assert.equal(intersectIntervals(normInterval([4, 6]), normInterval([6, 8])), null);
  });

  test('超出夹装量程直接报错', () => {
    assert.throws(
      () => mapLocalToEntity(caseJson.mounts.m1, [0, 13]),
      (e) => e.code === 'local-out-of-span',
    );
  });
});

// ---------- 内置案例的证据复核 ----------

describe('内置 case.json 复核结论', () => {
  const report = processCase(caseJson);

  test('五条官方观测聚成三个同段簇（S[4,6] 两条、S[0,3] 两条、T[4,8] 一条）', () => {
    assert.deepEqual(report.review.clusters.map((c) => c.key).sort(), ['S|0,3', 'S|4,6', 'T|4,8']);
    const totalObs = report.review.clusters.reduce((n, c) => n + c.observations.length, 0);
    assert.equal(totalObs, 5);
  });

  test('浓段 [4,6]：low 饱和单侧界与 high 翻向带相交收敛为 [8,9]，high 真收紧', () => {
    const c = report.review.clusters.find((x) => x.key === 'S|4,6');
    assert.ok(c);
    assert.equal(c.zone, 'dense');
    assert.equal(c.closed, true);
    assert.deepEqual(c.fusion, { min: 8, max: 9, conflict: false });
    const high = c.tightenings.find((t) => t.probe === 'high');
    assert.equal(high.tightens, true);
    assert.match(high.reason, /闭合/);
    const low = c.tightenings.find((t) => t.probe === 'low');
    assert.equal(low.tightens, false); // 加入 high 后相对 sat 当然收紧的是 high 这条的贡献判定
  });

  test('薄段 [0,3]：low 带 [2,3] 闭合；high 带 [0,5] 噪声宽，不收紧', () => {
    const c = report.review.clusters.find((x) => x.key === 'S|0,3');
    assert.ok(c);
    assert.equal(c.zone, 'thin');
    assert.deepEqual(c.fusion, { min: 2, max: 3, conflict: false });
    const high = c.tightenings.find((t) => t.probe === 'high');
    assert.equal(high.tightens, false);
    assert.match(high.reason, /未收紧/);
    const low = c.tightenings.find((t) => t.probe === 'low');
    assert.equal(low.tightens, true);
  });

  test('T 条 end 段仅一条 high 观测，不发生相交', () => {
    const c = report.review.clusters.find((x) => x.key === 'T|4,8');
    assert.equal(c.validCount, 1);
    assert.deepEqual(c.fusion, { min: 2, max: 3, conflict: false });
    assert.ok(report.review.findings.some((f) => f.code === 'single-observation' && f.clusterKey === 'T|4,8'));
  });

  test('控制项 wrongMount 落到 S[6,8] 且不与 [4,6] 官方簇相交', () => {
    const ctrl = report.controls.find((c) => c.name === 'wrongMount');
    assert.equal(ctrl.outcome, 'ingested');
    assert.equal(ctrl.matchesOfficialSegment, false);
    assert.deepEqual(ctrl.observation.entity, { lo: 6, hi: 8 });
    // 扩展复核里 [6,8] 是独立簇
    assert.ok(report.extendedReview.clusters.some((c) => c.key === 'S|6,8'));
  });
});

// ---------- 工作流 / 台账 / 出样 ----------

describe('内置案例工作流与实体留样', () => {
  const report = processCase(caseJson);

  test('X、Y 的 need 段都签发了证明，号段确定', () => {
    const x = report.certificates.find((c) => c.orderId === 'X');
    const y = report.certificates.find((c) => c.orderId === 'Y');
    assert.equal(x.status, 'issued');
    assert.equal(x.id, 'CERT-S-4-6-X');
    assert.deepEqual(x.envelope, { min: 8, max: 9, conflict: false });
    assert.equal(y.status, 'issued');
    assert.equal(y.id, 'CERT-S-0-3-Y');
    assert.deepEqual(y.envelope, { min: 2, max: 3, conflict: false });
  });

  test('Y 的实切 piece3 唯一且已由 Y 凭证明实收，生成出样单', () => {
    const piece = report.ledger.pieces.find((p) => p.id === 'piece3');
    assert.ok(piece);
    assert.deepEqual(piece.interval, { lo: 0, hi: 3 });
    assert.equal(piece.status, 'taken');
    assert.equal(piece.holderOrderId, 'Y');
    assert.equal(report.releases.length, 1);
    assert.deepEqual(report.releases[0], {
      id: 'REL-piece3-Y',
      pieceId: 'piece3',
      orderId: 'Y',
      stripId: 'S',
      segment: { lo: 0, hi: 3 },
      certificateId: 'CERT-S-0-3-Y',
      seq: report.releases[0].seq,
      status: 'released',
    });
  });

  test('重复 cutActual 控制项被拒为 duplicate-cut，不产生第二块实体', () => {
    const dup = report.controls.find((c) => c.name === 'duplicate');
    assert.equal(dup.outcome, 'rejected');
    assert.equal(dup.code, 'duplicate-cut');
    assert.equal(report.ledger.pieces.length, 1);
    assert.equal(report.ledger.cuts.length, 1);
  });

  test('archive [8,12] 连续保留约定完整可兑现；S 剩余实体为 [3,12)', () => {
    const s = report.retention.strips.find((x) => x.stripId === 'S');
    assert.deepEqual(s.remaining, [{ lo: 3, hi: 12 }]);
    const arch = s.reservations.find((r) => r.id === 'archive');
    assert.ok(arch);
    assert.deepEqual(arch.interval, { lo: 8, hi: 12 });
    assert.equal(arch.fulfillable, true);
    assert.equal(arch.intact, true);
    assert.equal(report.retention.sufficient, true);
    assert.deepEqual(report.retention.shortages, []);
  });

  test('三个输入请求的最终状态：X[4,7] 计划中、X[7,10] 拒绝、Y[0,3] 已完成', () => {
    const byKey = new Map(report.ledger.requests.map((r) => [`${r.orderId}:${r.interval.lo}-${r.interval.hi}`, r]));
    assert.equal(byKey.get('X:4-7').state, 'planned');
    assert.equal(byKey.get('X:4-7').decision.status, 'approved');
    assert.equal(byKey.get('X:7-10').state, 'rejected');
    assert.ok(byKey.get('X:7-10').decision.codes.includes('overlaps-reservation'));
    assert.ok(byKey.get('X:7-10').decision.codes.includes('does-not-cover-need'));
    assert.equal(byKey.get('Y:0-3').state, 'completed');
    assert.equal(byKey.get('Y:0-3').linkedPieceId, 'piece3');
  });

  test('conflictBypassAttempt 改派 Y 的 [7,10] 被同一闸门拦截', () => {
    const c = report.controls.find((x) => x.name === 'conflictBypassAttempt');
    assert.equal(c.outcome, 'rejected');
    assert.equal(c.code, 'overlaps-reservation');
    const bypassReq = report.ledger.requests.find((r) => r.source === 'controls.conflictBypassAttempt');
    assert.equal(bypassReq.state, 'rejected');
  });

  test('X 有证明但无实切，不得出样，只有一条 cut-and-release 待办', () => {
    assert.equal(report.releases.find((r) => r.orderId === 'X'), undefined);
    const todo = report.batchDecisions.pendingActions.find((a) => a.orderId === 'X');
    assert.ok(todo);
    assert.equal(todo.action, 'cut-and-release');
  });

  test('QC 结论汇总了可证明批位、暂停项与留样充足判定', () => {
    const q = report.qcConclusion;
    assert.deepEqual(q.provenBatchPositions.map((p) => p.orderId).sort(), ['X', 'Y']);
    assert.ok(q.suspendedCount >= 2);
    assert.equal(q.retentionSufficient, true);
    assert.deepEqual(q.releases.map((r) => r.orderId), ['Y']);
  });
});

// ---------- 状态机闸门的独立单元测试 ----------

describe('BenchSession 操作闸门', () => {
  test('无证明时 take 被拒（领用必须凭新证明 + 实收段）', () => {
    const session = new BenchSession({
      strips: { A: { width: [0, 4] } },
      mounts: {},
      reports: [],
      orders: { G: { strip: 'A', need: [0, 2] } },
    });
    const cut = session.applyCut(['cutActual', 'A', [0, 2], 'p1']);
    assert.equal(cut.outcome, 'ok');
    const take = session.applyTake(['take', 'p1', 'G']);
    assert.equal(take.outcome, 'rejected');
    assert.equal(take.code, 'release-without-certificate');
  });

  test('实切侵入连续保留约定被拒；move 不改变原条坐标账', () => {
    const session = new BenchSession({
      strips: { A: { width: [0, 8] } },
      mounts: { m: { strip: 'A', flip: false, length: 8 } },
      reports: [],
      orders: { arc: { strip: 'A', leaveContiguous: [4, 8] } },
    });
    session.applyHistory();
    const bad = session.applyCut(['cutActual', 'A', [5, 6], 'pBad']);
    assert.equal(bad.outcome, 'rejected');
    assert.equal(bad.code, 'reservation-conflict');
    const ok = session.applyCut(['cutActual', 'A', [0, 2], 'p1']);
    assert.equal(ok.outcome, 'ok');
    const move = session.applyMove(['move', 'p1', 'm']);
    assert.equal(move.outcome, 'ok');
    assert.equal(session.pieces.get('p1').mountId, 'm');
    assert.deepEqual(session.pieces.get('p1').interval, { lo: 0, hi: 2 });
  });

  test('历史上先有实切、后登记同段保留约定时，审计判定留样约定已破裂', () => {
    const report = processCase({
      strips: { V: { width: [0, 6] } },
      mounts: {},
      reports: [],
      history: [
        ['cutActual', 'V', [2, 4], 'oldPiece'],
        ['reserveIntact', 'V', [2, 4], 'keep'],
      ],
      orders: {},
    });
    assert.equal(report.retention.sufficient, false);
    assert.equal(report.retention.shortages[0].code, 'archive-commitment-broken');
  });

  test('未知段 take / 未知 order 请求均被拒', () => {
    const session = new BenchSession({ strips: { A: { width: [0, 4] } }, orders: {} });
    assert.equal(session.applyTake(['take', 'nope', 'G']).code, 'unknown-piece');
    const req = session.applyAskCut(['askCut', 'A', [0, 1], 'G']);
    assert.equal(req.state, 'rejected');
    assert.ok(req.decision.codes.includes('unknown-order'));
  });

  test('实切段覆盖证明 need（带余量 [4,7] 含 [4,6]）时可出样；重复领用被拒', () => {
    // 复现 README 的有状态实办流程：新会话不重放 inputs，只手工驱动。
    const session = new BenchSession(caseJson);
    caseJson.reports.forEach((raw, i) => session.ingestReport(raw, { source: 'reports', index: i }));
    const review = session.review();
    session.applyHistory();
    const certs = session.issueCertificates(review);
    assert.equal(certs.find((c) => c.orderId === 'X').status, 'issued');

    const req = session.applyAskCut(['askCut', 'S', [4, 7], 'X']);
    assert.equal(req.state, 'planned');
    const cut = session.applyCut(['cutActual', 'S', [4, 7], 'pieceX']);
    assert.equal(cut.outcome, 'ok', cut.message);
    const take = session.applyTake(['take', 'pieceX', 'X']);
    assert.equal(take.outcome, 'ok', take.message);
    assert.equal(session.releases[0].pieceId, 'pieceX');
    assert.equal(session.releases[0].certificateId, 'CERT-S-4-6-X');
    assert.equal(session.applyTake(['take', 'pieceX', 'X']).code, 'already-taken');
  });

  test('实收段小于证明 need（未覆盖）时拒绝领用', () => {
    const session = new BenchSession({
      strips: { A: { width: [0, 10] } },
      mounts: {},
      reports: [['low', 'm', [2, 4], 'band', [1, 2]]],
      orders: { G: { strip: 'A', need: [2, 4] } },
    });
    // 补一个同名 mount 供观测使用
    session.data.mounts.m = { strip: 'A', flip: false, length: 10 };
    session.ingestReport(['low', 'm', [2, 4], 'band', [1, 2]], { index: 0 });
    const review = session.review();
    session.issueCertificates(review);
    session.applyCut(['cutActual', 'A', [2, 3], 'pSmall']);
    const take = session.applyTake(['take', 'pSmall', 'G']);
    assert.equal(take.outcome, 'rejected');
    assert.equal(take.code, 'certificate-segment-not-covered');
  });
});

// ---------- 接入全新合成案例（新条带/新强弱探头/新批位约定） ----------

const newCase = {
  strips: {
    U: { width: [0, 10], zones: { thin: [0, 3], dense: [3, 7], end: [7, 10] } },
  },
  mounts: {
    n1: { strip: 'U', flip: false, length: 10 },
    n2: { strip: 'U', flip: true, length: 10 },
  },
  probes: {
    low: { role: 'weak', range: [0, 5], upper: 5 },
    high: { role: 'strong', range: [0, 12] },
  },
  reports: [
    ['low', 'n1', [2, 4], 'sat', 5],
    ['low', 'n1', [0, 2], 'band', [1, 2]],
  ],
  history: [['reserveIntact', 'U', [7, 10], 'archU']],
  orders: {
    Z: { strip: 'U', allow: [0, 7], need: [2, 4] },
    W: { strip: 'U', allow: [0, 3], need: [0, 2] },
    archU: { strip: 'U', leaveContiguous: [7, 10] },
  },
  inputs: {
    requests: [
      ['askCut', 'U', [2, 4], 'Z'],
      ['askCut', 'U', [6, 9], 'Z'],
      ['askCut', 'U', [0, 2], 'W'],
    ],
    actual: ['cutActual', 'U', [0, 2], 'pieceW'],
    pickup: ['take', 'pieceW', 'W'],
  },
  controls: {
    badFlip: ['high', 'n2', [2, 4], 'band', [6, 7]],
    dupW: ['cutActual', 'U', [0, 2], 'pieceW'],
  },
};

describe('全新合成案例的可扩展性', () => {
  test('缺高量程补测时 Z 只有单侧界不能签发；W 薄段定宽规格正常出样', () => {
    const report = processCase(newCase);
    const z = report.certificates.find((c) => c.orderId === 'Z');
    assert.equal(z.status, 'one-sided');
    assert.deepEqual(z.envelope, { min: 5, max: null, conflict: false });
    const w = report.certificates.find((c) => c.orderId === 'W');
    assert.equal(w.status, 'issued');
    assert.deepEqual(w.envelope, { min: 1, max: 2, conflict: false });
    assert.deepEqual(report.releases.map((r) => r.orderId), ['W']);
    // Z 收到 supplement-required 待办，且不影响 W
    assert.ok(report.batchDecisions.pendingActions.some((a) => a.orderId === 'Z' && a.action === 'supplement-required'));
    // 越界请求 [6,9] 侵入 archU[7,10] 且不覆盖 Z.need
    const bad = report.ledger.requests.find((r) => r.interval.lo === 6);
    assert.equal(bad.state, 'rejected');
    assert.ok(bad.decision.codes.includes('overlaps-reservation'));
    // 控制项 badFlip 翻向映射到 U[6,8]（存档侧），不与 Z 的 [2,4] 相交
    const bf = report.controls.find((c) => c.name === 'badFlip');
    assert.deepEqual(bf.observation.entity, { lo: 6, hi: 8 });
    assert.equal(bf.matchesOfficialSegment, false);
    // 重复实切拦截
    assert.equal(report.controls.find((c) => c.name === 'dupW').code, 'duplicate-cut');
    // 留样仍充足：archU 未被切，Z[2,4] 在 W 切走 [0,2] 后仍可切
    assert.equal(report.retention.sufficient, true);
  });

  test('一次高量程翻向补测（n2 本地 [6,8] → 实体 [2,4]）可闭合饱和段并证明 Z', () => {
    const sup = evaluateSupplement(newCase, ['high', 'n2', [6, 8], 'band', [6, 7]]);
    assert.equal(sup.valid, true);
    assert.deepEqual(sup.candidate.entity, { lo: 2, hi: 4 });
    assert.equal(sup.canProve, true);
    assert.equal(sup.closesEvidence, true);
    assert.equal(sup.tightensExisting, true);
    assert.deepEqual(sup.clusterAfter.fusion, { min: 6, max: 7, conflict: false });
    assert.deepEqual(sup.targets.filter((t) => t.provesNeed).map((t) => t.orderId), ['Z']);
  });

  test('补测坐标给错翻向（本地 [2,4]）会落到 [6,8]，不能证明 Z', () => {
    const sup = evaluateSupplement(newCase, ['high', 'n2', [2, 4], 'band', [6, 7]]);
    assert.deepEqual(sup.candidate.entity, { lo: 6, hi: 8 });
    assert.equal(sup.canProve, false);
  });

  test('带厚度规格时证明给出 pass/fail/indeterminate 判定', () => {
    const cased = structuredClone(newCase);
    cased.orders.W.thicknessSpec = { min: 0.5, max: 2.5 };
    const report = processCase(cased);
    const w = report.certificates.find((c) => c.orderId === 'W');
    assert.equal(w.conformance.status, 'pass');
    const cased2 = structuredClone(newCase);
    cased2.orders.W.thicknessSpec = { min: 0.5, max: 1.5 };
    const report2 = processCase(cased2);
    const w2 = report2.certificates.find((c) => c.orderId === 'W');
    assert.equal(w2.conformance.status, 'indeterminate'); // [1,2] 跨越 1.5
  });
});

// ---------- CLI 端到端 ----------

describe('CLI', () => {
  test('默认运行内置案例输出可解析 JSON，且结论完整', () => {
    const got = spawnSync(process.execPath, [entry], { cwd: tmpdir(), encoding: 'utf8' });
    assert.equal(got.status, 0, got.stderr);
    const report = JSON.parse(got.stdout);
    assert.equal(report.meta.tool, 'witness-bench');
    assert.equal(report.qcConclusion.retentionSufficient, true);
    assert.equal(report.releases[0].pieceId, 'piece3');
  });

  test('run 指定案例文件，--text 输出中文结论', () => {
    const got = spawnSync(process.execPath, [entry, 'run', bundledCaseFile, '--text'], {
      cwd: tmpdir(),
      encoding: 'utf8',
    });
    assert.equal(got.status, 0, got.stderr);
    assert.match(got.stdout, /质检员结论/);
    assert.match(got.stdout, /CERT-S-4-6-X/);
    assert.match(got.stdout, /duplicate-cut/);
  });

  test('run --out 写出五件产物；supplement 可从 --proposal 读取', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'witness-cli-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const caseFile = join(dir, 'case.json');
    await writeFile(caseFile, JSON.stringify(newCase));
    const outDir = join(dir, 'out');
    const got = spawnSync(process.execPath, [entry, 'run', caseFile, '--out', outDir], { encoding: 'utf8' });
    assert.equal(got.status, 0, got.stderr);
    for (const name of ['report.json', 'ledger.json', 'certificates.json', 'releases.json', 'decision.md']) {
      const bytes = await readFile(join(outDir, name));
      assert.ok(bytes.length > 0, name);
    }
    const saved = JSON.parse(await readFile(join(outDir, 'report.json'), 'utf8'));
    assert.equal(saved.controls.find((c) => c.name === 'dupW').code, 'duplicate-cut');

    const prop = JSON.stringify(['high', 'n2', [6, 8], 'band', [6, 7]]);
    const sup = spawnSync(process.execPath, [entry, 'supplement', caseFile, '--proposal', prop], { encoding: 'utf8' });
    assert.equal(sup.status, 0, sup.stderr);
    const parsed = JSON.parse(sup.stdout);
    assert.equal(parsed.canProve, true);
  });

  test('资料/用法错误以退出码 1 报错', () => {
    const got = spawnSync(process.execPath, [entry, 'run', '/nonexistent/case.json'], { encoding: 'utf8' });
    assert.notEqual(got.status, 0);
    assert.match(got.stderr, /不存在/);
  });

  test('inspect 子命令仍可用', () => {
    const got = spawnSync(process.execPath, [entry, 'inspect'], { encoding: 'utf8' });
    assert.equal(got.status, 0, got.stderr);
    const files = JSON.parse(got.stdout).files;
    assert.deepEqual(files.map((f) => f.name), ['case.json']);
  });
});
