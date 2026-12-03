// 合成测台协作状态机：复核证据、划样（askCut）、实切（cutActual）、移台（move）、
// 领用（take）、实体留样台账、证明（certificate）与出样（release）。
//
// 铁律（对应任务说明与 README）：
//  1. cut 定义在实体条坐标；局部坐标经 mounts 换算，翻向必须反射，不能直接对齐。
//  2. 只有同 strip、同实体段、夹装与参考条件有效的两条观测才可相交。
//  3. sat 只给一侧量界；高量程是否收紧要逐段看。
//  4. askCut 只是安排，不是实物；cutActual 才产生实体段（有损）。
//  5. 同一截不能因重复上报或测头局部坐标而重分/重复实切。
//  6. archive 的 leaveContiguous 是原样连续保留约定，碎块等长不能抵充。
//  7. 领用必须同时有本次新生成、对应该项目段的证明，以及实收实体段。
//  8. 被拦截的批位可暂停；彼此独立的薄段（定宽 need）继续办理；上次实切永久留痕。

import {
  BenchError,
  normInterval,
  formatIv,
  formatThickness,
  subtractIntervals,
  unionContains,
  intersectIntervals,
  overlapLength,
  containsInterval,
  sameInterval,
  mergeIntervals,
} from './intervals.mjs';
import {
  normalizeCase,
  analyzeReports,
  analyzeObservations,
  buildObservation,
  publicObs,
  SCHEMA_VERSION,
  TOOL_NAME,
} from './evidence.mjs';

/**
 * 归一化事件字段：事件既可能是单个元组（如 inputs.actual = ["cutActual",...]），
 * 也可能是事件数组（如 inputs.requests = [[...],[...]]）。
 * 判据：数组首元素是已知操作名时，视为“单个事件元组”。
 */
function eventList(x, knownOps) {
  if (x == null) return [];
  if (Array.isArray(x)) {
    if (x.length > 0 && typeof x[0] === 'string' && knownOps.includes(x[0])) return [x];
    return x;
  }
  return [x];
}

const REQUEST_OPS = ['askCut'];
const CUT_OPS = ['cutActual'];
const MOVE_OPS = ['move'];
const TAKE_OPS = ['take'];
const HISTORY_OPS = ['reserveIntact', 'reserve', 'hold', 'archive', 'cutActual', 'take', 'move'];

// ---------------- 操作元组解析 ----------------

export function parseAskCut(raw) {
  if (Array.isArray(raw)) {
    const [op, stripId, interval, orderId, requestId] = raw;
    return { op: 'askCut', stripId, interval: normInterval(interval, 'askCut.interval'), orderId: orderId ?? null, requestId: requestId ?? null };
  }
  if (raw && typeof raw === 'object') {
    return {
      op: 'askCut',
      stripId: raw.strip ?? raw.stripId ?? raw.stripRef ?? null,
      interval: normInterval(raw.interval ?? raw.segment ?? raw.range, 'askCut.interval'),
      orderId: raw.order ?? raw.orderId ?? raw.project ?? raw.group ?? null,
      requestId: raw.id ?? raw.requestId ?? null,
    };
  }
  throw new BenchError('bad-operation', `无法识别 askCut：${JSON.stringify(raw)}`);
}

export function parseCutActual(raw) {
  if (Array.isArray(raw)) {
    const [op, stripId, interval, pieceId] = raw;
    if (op !== 'cutActual') throw new BenchError('bad-operation', `期望 cutActual，收到 ${op}`);
    return { op: 'cutActual', stripId, interval: normInterval(interval, 'cutActual.interval'), pieceId: pieceId ?? null };
  }
  if (raw && typeof raw === 'object') {
    return {
      op: 'cutActual',
      stripId: raw.strip ?? raw.stripId,
      interval: normInterval(raw.interval ?? raw.segment ?? raw.range, 'cutActual.interval'),
      pieceId: raw.piece ?? raw.pieceId ?? raw.id ?? null,
    };
  }
  throw new BenchError('bad-operation', `无法识别 cutActual：${JSON.stringify(raw)}`);
}

export function parseMove(raw) {
  if (Array.isArray(raw)) {
    const [op, pieceId, mountId] = raw;
    return { op: 'move', pieceId: pieceId ?? null, mountId: mountId ?? null };
  }
  if (raw && typeof raw === 'object') {
    return { op: 'move', pieceId: raw.piece ?? raw.pieceId ?? raw.piece, mountId: raw.mount ?? raw.mountId ?? raw.to };
  }
  throw new BenchError('bad-operation', `无法识别 move：${JSON.stringify(raw)}`);
}

export function parseTake(raw) {
  if (Array.isArray(raw)) {
    const [op, pieceId, orderId] = raw;
    if (op !== 'take') throw new BenchError('bad-operation', `期望 take，收到 ${op}`);
    return { op: 'take', pieceId: pieceId ?? null, orderId: orderId ?? null };
  }
  if (raw && typeof raw === 'object') {
    return { op: 'take', pieceId: raw.piece ?? raw.pieceId, orderId: raw.order ?? raw.orderId ?? raw.project ?? raw.group };
  }
  throw new BenchError('bad-operation', `无法识别 take：${JSON.stringify(raw)}`);
}

// ---------------- 状态机 ----------------

export class BenchSession {
  constructor(caseData) {
    this.data = normalizeCase(caseData, caseData?.source ?? '<session>');
    this.seq = 0;
    this.log = [];
    this.observations = []; // buildObservation 产物（含内部约束）
    this.strips = {};
    for (const [id, s] of Object.entries(this.data.strips)) {
      const width = normInterval(s.width, `strip:${id}.width`);
      this.strips[id] = {
        id,
        width,
        zones: s.zones ?? {},
        remaining: [{ ...width }], // 仍连在原条上的实体段（合并、排序）
        removed: [], // 已实切离条的段
        reservations: [], // 原样保留约定（承诺，不是实物消耗）
      };
    }
    this.pieces = new Map(); // pieceId -> 实体段样品
    this.cuts = []; // 实切记录（永久留痕）
    this.requests = []; // 抽取请求/划样决策
    this.certificates = [];
    this.releases = [];
    this.controlResults = [];
  }

  nextSeq() {
    this.seq += 1;
    return this.seq;
  }

  record(rec) {
    const entry = { seq: this.nextSeq(), at: rec.at ?? null, ...rec };
    this.log.push(entry);
    return entry;
  }

  // ---- 观测 ----
  ingestReport(raw, meta = {}) {
    const obs = buildObservation(this.data, raw, { ...meta, index: meta.index ?? this.observations.length });
    this.observations.push(obs);
    return obs;
  }

  review() {
    return analyzeObservations(this.data, this.observations);
  }

  // ---- 保留约定 ----
  registerReservation({ stripId, interval, id, label, mode = 'contiguous', source = 'history' }) {
    const strip = this.strips[stripId];
    if (!strip) throw new BenchError('unknown-strip', `保留约定引用未知条带 ${stripId}`);
    const iv0 = normInterval(interval, 'reservation.interval');
    const existing = strip.reservations.find(
      (r) => r.stripId === stripId && sameInterval(r.interval, iv0) && r.mode === mode,
    );
    if (existing) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
      if (label && !existing.label) existing.label = label;
      return existing;
    }
    const rec = {
      id: id ?? `reserve-${stripId}-${iv0.lo}-${iv0.hi}`,
      stripId,
      interval: iv0,
      mode, // contiguous = 必须原样连续保留
      label: label ?? id ?? 'reservation',
      sources: [source],
    };
    strip.reservations.push(rec);
    return rec;
  }

  applyHistory() {
    for (const h of eventList(this.data.history, HISTORY_OPS)) {
      const kind = Array.isArray(h) ? h[0] : h?.kind ?? h?.op;
      try {
        if (kind === 'reserveIntact' || kind === 'reserve' || kind === 'hold' || kind === 'archive') {
          const stripId = Array.isArray(h) ? h[1] : h.strip;
          const interval = Array.isArray(h) ? h[2] : h.interval;
          const id = Array.isArray(h) ? h[3] : h.id;
          const rec = this.registerReservation({ stripId, interval, id, label: id ?? 'archive', source: 'history' });
          this.record({ kind: 'reserveIntact', outcome: 'ok', code: 'reservation-registered', message: `登记原样保留约定 ${rec.id}：${stripId} ${formatIv(rec.interval)}（连续）`, reservation: publicReservation(rec) });
        } else if (kind === 'cutActual') {
          this.applyCut(h, { source: 'history' });
        } else if (kind === 'take') {
          this.applyTake(h, { source: 'history' });
        } else if (kind === 'move') {
          this.applyMove(h, { source: 'history' });
        } else {
          this.record({ kind: 'history', outcome: 'ignored', code: 'unknown-history-kind', message: `未识别的 history 事件：${kind}` });
        }
      } catch (e) {
        this.record({ kind: 'history', outcome: 'rejected', code: e.code ?? 'history-error', message: e.message, raw: h });
      }
    }
    // orders 中的 leaveContiguous 批位约定同样登记为连续保留（与 history 去重合并）。
    for (const [orderId, order] of Object.entries(this.data.orders)) {
      if (order?.leaveContiguous) {
        this.registerReservation({
          stripId: order.strip,
          interval: order.leaveContiguous,
          id: `order:${orderId}`,
          label: orderId,
          mode: 'contiguous',
          source: `orders.${orderId}.leaveContiguous`,
        });
      }
    }
  }

  // ---- 划样（抽取请求）：只决策，不动物理台账 ----
  evaluateCutPlan({ stripId, interval, orderId }) {
    const blocks = [];
    const infos = [];
    const warnings = [];

    const strip = this.strips[stripId];
    if (!strip) blocks.push({ code: 'unknown-strip', message: `未知条带 ${stripId}` });

    let iv0 = null;
    try {
      iv0 = normInterval(interval, 'askCut.interval');
      if (strip && !(iv0.lo >= strip.width.lo && iv0.hi <= strip.width.hi)) {
        blocks.push({ code: 'out-of-strip', message: `请求段 ${formatIv(iv0)} 超出 ${stripId} 条宽 ${formatIv(strip.width)}` });
      }
    } catch (e) {
      blocks.push({ code: e.code ?? 'bad-interval', message: e.message });
    }

    const order = orderId ? this.data.orders?.[orderId] : null;
    if (orderId && !order) blocks.push({ code: 'unknown-order', message: `未知批位约定/项目 ${orderId}` });
    if (order?.strip && stripId && order.strip !== stripId) {
      blocks.push({ code: 'order-strip-mismatch', message: `项目 ${orderId} 约定条带为 ${order.strip}，请求却针对 ${stripId}` });
    }

    // 物理：与已实切段冲突（同一截不能重分）。
    if (strip && iv0) {
      for (const cut of this.cuts) {
        if (cut.stripId !== stripId) continue;
        const ov = intersectIntervals(iv0, cut.interval);
        if (ov) {
          blocks.push({
            code: 'overlaps-actual-cut',
            message: `请求段与已实切 ${cut.pieceId}（${formatIv(cut.interval)}）重叠 ${formatIv(ov)}；安排中的抽取不能覆盖实物`,
            overlap: ov,
            existingPiece: cut.pieceId,
          });
        }
      }
      // 物理：与原样连续保留约定冲突。
      for (const r of strip.reservations) {
        const ov = intersectIntervals(iv0, r.interval);
        if (ov) {
          blocks.push({
            code: 'overlaps-reservation',
            message: `请求段侵入原样保留约定 ${r.id}（${formatIv(r.interval)}，${r.label}），重叠 ${formatIv(ov)}；连续留样不可切断，碎块不能抵充`,
            overlap: ov,
            reservationId: r.id,
          });
        }
      }
    }

    // 批位约定：need 是该项目的实体切段要求（定宽规格），请求必须覆盖它。
    let convention = null;
    if (order) {
      convention = { orderId, strip: order.strip ?? stripId };
      if (order.need) {
        const need = normInterval(order.need, `order.${orderId}.need`);
        convention.need = need;
        convention.coversNeed = iv0 ? containsInterval(iv0, need) : false;
        convention.sameAsNeed = iv0 ? sameInterval(iv0, need) : false;
        if (iv0 && !convention.coversNeed) {
          blocks.push({
            code: 'does-not-cover-need',
            message: `请求段 ${formatIv(iv0)} 未覆盖 ${orderId} 的定宽切段 need ${formatIv(need)}`,
            need,
          });
        }
      }
      if (order.allow) {
        const allow = normInterval(order.allow, `order.${orderId}.allow`);
        convention.allow = allow;
        convention.cutWithinAllow = iv0 ? containsInterval(allow, iv0) : false;
        convention.needWithinAllow = order.need ? containsInterval(allow, normInterval(order.need)) : null;
        convention.overlapAllow = iv0 ? overlapLength(iv0, allow) : 0;
        if (iv0 && !convention.cutWithinAllow && !(convention.sameAsNeed)) {
          warnings.push({
            code: 'cut-extends-beyond-allow-span',
            message: `请求段 ${formatIv(iv0)} 超出 ${orderId} 的谱段/台架允许范围 ${formatIv(allow)}`,
          });
        }
      }
      if (order.leaveContiguous) {
        const lc = normInterval(order.leaveContiguous, `order.${orderId}.leaveContiguous`);
        convention.leaveContiguous = lc;
      }
    }

    const status = blocks.length ? 'rejected' : 'approved';
    return {
      status,
      codes: blocks.map((b) => b.code),
      blocks,
      warnings,
      infos,
      convention,
      physicalAvailable: strip && iv0 ? unionContains(strip.remaining, iv0) : null,
    };
  }

  applyAskCut(raw, meta = {}) {
    const parsed = parseAskCut(raw);
    const evaluation = this.evaluateCutPlan(parsed);
    const rec = {
      seq: this.nextSeq(),
      kind: 'askCut',
      source: meta.source ?? 'inputs.requests',
      raw,
      ...parsed,
      interval: parsed.interval,
      decision: evaluation,
      state: evaluation.status === 'approved' ? 'planned' : 'rejected',
      linkedPieceId: null,
    };
    this.requests.push(rec);
    this.log.push(rec);
    if (evaluation.status === 'rejected') {
      rec.outcome = 'rejected';
      rec.code = evaluation.codes[0] ?? 'rejected';
      rec.message = evaluation.blocks.map((b) => b.message).join('；');
    } else {
      rec.outcome = 'ok';
      rec.code = 'plan-approved';
      rec.message = `划样请求已批准（仅安排，未产生实物）：${parsed.stripId} ${formatIv(parsed.interval)} → ${parsed.orderId ?? '?'}`;
    }
    return rec;
  }

  // ---- 实切：唯一产生实体段的操作（有损、留痕、防重） ----
  applyCut(raw, meta = {}) {
    const parsed = parseCutActual(raw);
    const { stripId, interval, pieceId } = parsed;
    const strip = this.strips[stripId];
    const base = { seq: this.nextSeq(), kind: 'cutActual', source: meta.source ?? 'inputs.actual', raw, ...parsed };

    const reject = (code, message, extra = {}) => {
      const rec = { ...base, outcome: 'rejected', code, message, ...extra };
      this.log.push(rec);
      return rec;
    };

    if (!strip) return reject('unknown-strip', `实切引用未知条带 ${stripId}`);
    if (!(interval.lo >= strip.width.lo && interval.hi <= strip.width.hi)) {
      return reject('out-of-strip', `实切段 ${formatIv(interval)} 超出 ${stripId} 条宽`);
    }
    // 同一截已实切（即使复用/更换编号）优先判定为重复切分。
    const exact = this.cuts.find((c) => c.stripId === stripId && sameInterval(c.interval, interval));
    if (exact) {
      return reject('duplicate-cut', `同一截 ${stripId} ${formatIv(interval)} 已实切为 ${exact.pieceId}（#${exact.seq}）；不能重复实切，也不能按测头局部坐标把同一截重分一次`, {
        existingPiece: exact.pieceId,
        existingSeq: exact.seq,
      });
    }
    if (pieceId && this.pieces.has(pieceId)) {
      return reject('duplicate-piece-id', `实体段编号 ${pieceId} 已存在（上一次实际抽取仍有记录）`, { existingPiece: publicPiece(this.pieces.get(pieceId)) });
    }
    for (const c of this.cuts) {
      if (c.stripId !== stripId) continue;
      const ov = intersectIntervals(interval, c.interval);
      if (ov) return reject('overlaps-existing-cut', `实切段与已切 ${c.pieceId} 重叠 ${formatIv(ov)}`);
    }
    for (const r of strip.reservations) {
      const ov = intersectIntervals(interval, r.interval);
      if (ov) {
        return reject('reservation-conflict', `实切侵入原样保留约定 ${r.id}（${formatIv(r.interval)}），重叠 ${formatIv(ov)}，留样约定将无法兑现`, {
          reservationId: r.id,
          overlap: ov,
        });
      }
    }
    if (!unionContains(strip.remaining, interval)) {
      return reject('not-on-strip', `实切段 ${formatIv(interval)} 不全在当前条体剩余实体上（已切走部分不能再切）`);
    }

    // 落账：从原条移除，生成独立实体段。
    strip.remaining = subtractIntervals(strip.width, [...strip.removed, interval]);
    strip.removed.push(interval);
    const piece = {
      id: pieceId ?? `piece-${this.seq}`,
      stripId,
      interval: { ...interval },
      length: interval.hi - interval.lo,
      status: 'cut', // cut | moved | taken
      mountId: null,
      holderOrderId: null,
      cutSeq: base.seq,
      moves: [],
    };
    this.pieces.set(piece.id, piece);
    this.cuts.push({ seq: base.seq, stripId, interval: { ...interval }, pieceId: piece.id, source: base.source });
    const rec = { ...base, outcome: 'ok', code: 'cut-recorded', message: `实切登记：${stripId} ${formatIv(interval)} → 实体段 ${piece.id}（离条，有损）`, piece: publicPiece(piece) };
    this.log.push(rec);
    return rec;
  }

  // ---- 移台：实体段贴到另一台/另一夹装；不改变原条留样账，不重算归属 ----
  applyMove(raw, meta = {}) {
    const parsed = parseMove(raw);
    const base = { seq: this.nextSeq(), kind: 'move', source: meta.source ?? 'inputs.moves', raw, ...parsed };
    const piece = this.pieces.get(parsed.pieceId);
    if (!piece) {
      const rec = { ...base, outcome: 'rejected', code: 'unknown-piece', message: `move 引用未知实体段 ${parsed.pieceId}` };
      this.log.push(rec);
      return rec;
    }
    if (parsed.mountId && !this.data.mounts?.[parsed.mountId]) {
      const rec = { ...base, outcome: 'rejected', code: 'unknown-mount', message: `move 目标夹装 ${parsed.mountId} 未登记` };
      this.log.push(rec);
      return rec;
    }
    piece.mountId = parsed.mountId ?? piece.mountId;
    piece.status = 'moved';
    piece.moves.push({ seq: base.seq, mountId: piece.mountId });
    const rec = { ...base, outcome: 'ok', code: 'move-recorded', message: `实体段 ${piece.id} 移至夹装 ${piece.mountId}；其原条坐标 ${piece.stripId} ${formatIv(piece.interval)} 不变`, piece: publicPiece(piece) };
    this.log.push(rec);
    return rec;
  }

  // ---- 领用/出样：必须有本次证明 + 实收段 ----
  applyTake(raw, meta = {}) {
    const parsed = parseTake(raw);
    const base = { seq: this.nextSeq(), kind: 'take', source: meta.source ?? 'inputs.pickup', raw, ...parsed };
    const reject = (code, message, extra = {}) => {
      const rec = { ...base, outcome: 'rejected', code, message, ...extra };
      this.log.push(rec);
      return rec;
    };
    const piece = this.pieces.get(parsed.pieceId);
    if (!piece) return reject('unknown-piece', `领用引用的实体段 ${parsed.pieceId} 不存在；安排中的抽取不能当实物`);
    const order = this.data.orders?.[parsed.orderId];
    if (!order) return reject('unknown-order', `领用项目/组 ${parsed.orderId} 无批位约定`);
    if (order.strip && order.strip !== piece.stripId) {
      return reject('piece-order-strip-mismatch', `实体段 ${piece.id} 属于 ${piece.stripId}，与项目 ${parsed.orderId} 约定条带 ${order.strip} 不符`);
    }
    if (piece.holderOrderId) {
      return reject('already-taken', `实体段 ${piece.id} 已由 ${piece.holderOrderId} 实收，不能重复领用`);
    }
    const cert = this.certificates.find((c) => c.orderId === parsed.orderId && c.status === 'issued');
    if (!cert) {
      return reject('release-without-certificate', `项目 ${parsed.orderId} 尚无本次新生成且可签的证明；下游不得领用`);
    }
    // 实收段必须覆盖证明段（定宽 need）；等长是特例，带余量的合规划样也可。
    if (!containsInterval(piece.interval, cert.segment)) {
      return reject('certificate-segment-not-covered', `实收段 ${piece.id} ${formatIv(piece.interval)} 未覆盖证明段 ${formatIv(cert.segment)}（凭证 ${cert.id}），不能领用`);
    }

    piece.status = 'taken';
    piece.holderOrderId = parsed.orderId;
    const release = {
      id: `REL-${piece.id}-${parsed.orderId}`,
      pieceId: piece.id,
      orderId: parsed.orderId,
      stripId: piece.stripId,
      segment: { ...piece.interval },
      certificateId: cert.id,
      seq: base.seq,
      status: 'released',
    };
    this.releases.push(release);
    const rec = { ...base, outcome: 'ok', code: 'released', message: `出样成立：${piece.id}（${formatIv(piece.interval)}）凭证明 ${cert.id} 由 ${parsed.orderId} 实收领用`, release };
    this.log.push(rec);
    return rec;
  }

  /** 依据官方 reports 的复核结果，为每个有 need 的项目生成证明。 */
  issueCertificates(review) {
    const byKey = new Map(review.clusters.map((c) => [c.key, c]));
    for (const [orderId, order] of Object.entries(this.data.orders)) {
      if (order?.leaveContiguous || !order?.need) continue;
      const need = normInterval(order.need, `order.${orderId}.need`);
      const key = `${order.strip}|${need.lo},${need.hi}`;
      const cluster = byKey.get(key) ?? null;
      const cert = {
        id: `CERT-${order.strip}-${need.lo}-${need.hi}-${orderId}`,
        schema: SCHEMA_VERSION,
        tool: TOOL_NAME,
        orderId,
        stripId: order.strip,
        segment: need,
        status: 'unproven', // issued | one-sided | conflict | unproven
        envelope: null,
        closed: false,
        conflict: false,
        observations: [],
        tighteners: [],
        coordinateNote: null,
        conformance: null,
        spec: order.thicknessSpec ?? order.spec ?? this.data.thicknessSpec ?? null,
      };
      if (cluster) {
        cert.observations = cluster.observations
          .filter((o) => o.valid)
          .map((o) => ({ probe: o.probe, mountId: o.mountId, local: o.local, kind: o.kind, constraint: o.constraint }));
        cert.tighteners = cluster.tightenings.filter((t) => t.tightens).map((t) => ({ probe: t.probe, mountId: t.mountId }));
        cert.envelope = cluster.fusion;
        cert.closed = cluster.closed;
        cert.conflict = cluster.conflict;
        cert.status = cluster.conflict ? 'conflict' : cluster.closed ? 'issued' : cluster.oneSided ? 'one-sided' : 'unproven';
        const flipped = cluster.observations.some((o) => o.valid && this.data.mounts[o.mountId]?.flip);
        cert.coordinateNote = flipped
          ? '含翻向夹装观测：局部坐标已按 mount.flip 反射到实体条坐标后再相交'
          : '全部观测均为同向夹装，局部坐标与实体坐标一致';
        cert.conformance = evaluateConformance(cert.envelope, cert.spec);
      }
      this.certificates.push(cert);
    }
    return this.certificates;
  }

  /** 重放 inputs + controls，产出完整报告所需的全部台账。 */
  runScenario() {
    // 1) 官方观测先入栈（供有状态调用方使用），并做权威复核。
    this.data.reports.forEach((raw, i) => this.ingestReport(raw, { source: 'reports', index: i }));
    const officialReview = analyzeReports(this.data, this.data.reports);

    // 2) 历史保留约定 + orders.leaveContiguous。
    this.applyHistory();

    // 3) 先生成证明（take 的领用闸门依赖它）。
    this.issueCertificates(officialReview);

    // 4) 两个组的抽取请求（划样安排）。
    for (const raw of eventList(this.data.inputs?.requests, REQUEST_OPS)) this.applyAskCut(raw, { source: 'inputs.requests' });

    // 5) 实切（单个元组或事件数组）。
    for (const raw of eventList(this.data.inputs?.actual, CUT_OPS)) this.applyCut(raw, { source: 'inputs.actual' });

    // 6) 移动事件（新案例可带 inputs.moves）。
    for (const raw of eventList(this.data.inputs?.moves, MOVE_OPS)) this.applyMove(raw, { source: 'inputs.moves' });

    // 7) 领用/出样。
    for (const raw of eventList(this.data.inputs?.pickup, TAKE_OPS)) this.applyTake(raw, { source: 'inputs.pickup' });

    // 8) 对账：把请求与实切/领用关联，得到请求最终状态。
    this.reconcileRequests();

    // 9) controls 作为对抗性/边界操作走同一套处理器。
    for (const [name, raw] of Object.entries(this.data.controls ?? {})) {
      this.processControl(name, raw);
    }

    return { officialReview };
  }

  reconcileRequests() {
    for (const req of this.requests) {
      const cut = this.cuts.find((c) => c.stripId === req.stripId && sameInterval(c.interval, req.interval));
      if (cut) {
        req.linkedPieceId = cut.pieceId;
        const piece = this.pieces.get(cut.pieceId);
        if (piece?.holderOrderId && req.orderId && piece.holderOrderId === req.orderId) {
          req.state = 'completed';
          req.resolutionMessage = `请求与实切 ${cut.pieceId} 同截，且已由 ${req.orderId} 凭证明实收；安排已兑现，不再重复切分`;
        } else {
          req.state = 'cut';
          req.resolutionMessage = `请求对应实切 ${cut.pieceId} 已登记；实体段尚未被领用`;
        }
      } else if (req.decision?.status === 'approved') {
        req.state = 'planned';
        req.resolutionMessage = null;
      } else {
        req.state = 'rejected';
        req.resolutionMessage = null;
      }
    }
  }

  processControl(name, raw) {
    const kind = Array.isArray(raw) ? raw[0] : raw?.op ?? raw?.kind ?? 'report';
    let result;
    if (kind === 'askCut') {
      const rec = this.applyAskCut(raw, { source: `controls.${name}` });
      result = { name, kind, outcome: rec.outcome, code: rec.code, message: rec.message, requestSeq: rec.seq };
    } else if (kind === 'cutActual') {
      const rec = this.applyCut(raw, { source: `controls.${name}` });
      result = { name, kind, outcome: rec.outcome, code: rec.code, message: rec.message, cutSeq: rec.seq };
    } else if (kind === 'take') {
      const rec = this.applyTake(raw, { source: `controls.${name}` });
      result = { name, kind, outcome: rec.outcome, code: rec.code, message: rec.message };
    } else if (kind === 'move') {
      const rec = this.applyMove(raw, { source: `controls.${name}` });
      result = { name, kind, outcome: rec.outcome, code: rec.code, message: rec.message };
    } else {
      // 控制项是一条观测（如 wrongMount 坐标陷阱）：入复核栈并给出与官方簇的关系。
      const obs = this.ingestReport(raw, { source: `controls.${name}` });
      const official = this.review();
      const cluster = official.clusters.find((c) => c.key === `${obs.stripId}|${obs.entity?.lo},${obs.entity?.hi}`);
      const sameOfficial = !!cluster && cluster.observations.some((o) => o.source === 'reports');
      result = {
        name,
        kind: 'report',
        outcome: obs.valid ? 'ingested' : 'invalid',
        code: obs.valid ? 'observation-mapped' : obs.errors[0],
        message: obs.valid
          ? `控制观测换算到实体 ${obs.stripId} ${formatIv(obs.entity)}（probe=${obs.probe}, mount=${obs.mountId}, flip=${this.data.mounts[obs.mountId]?.flip ?? false}）；与官方同段簇：${sameOfficial ? '是' : '否（不得相交）'}`
          : `控制观测无效：${obs.errors.join('、')}`,
        observation: publicObs(obs),
        matchesOfficialSegment: sameOfficial,
      };
    }
    this.controlResults.push(result);
    return result;
  }

  // ---- 台账快照（JSON 安全） ----
  snapshotLedger() {
    return {
      strips: Object.values(this.strips).map((s) => ({
        id: s.id,
        width: s.width,
        zones: s.zones,
        remaining: s.remaining,
        removed: s.removed,
        reservations: s.reservations.map(publicReservation),
      })),
      pieces: [...this.pieces.values()].map(publicPiece),
      cuts: this.cuts,
      requests: this.requests.map(publicRequest),
      releases: this.releases,
      log: this.log,
    };
  }
}

function publicPiece(p) {
  return {
    id: p.id,
    stripId: p.stripId,
    interval: p.interval,
    length: p.length,
    status: p.status,
    mountId: p.mountId,
    holderOrderId: p.holderOrderId,
    cutSeq: p.cutSeq,
    moves: p.moves,
  };
}

function publicReservation(r) {
  return { id: r.id, stripId: r.stripId, interval: r.interval, mode: r.mode, label: r.label, sources: r.sources };
}

function publicRequest(r) {
  return {
    seq: r.seq,
    source: r.source,
    stripId: r.stripId,
    interval: r.interval,
    orderId: r.orderId,
    requestId: r.requestId,
    state: r.state,
    outcome: r.outcome ?? null,
    code: r.code ?? null,
    message: r.message ?? null,
    resolutionMessage: r.resolutionMessage ?? null,
    linkedPieceId: r.linkedPieceId,
    decision: r.decision
      ? {
          status: r.decision.status,
          codes: r.decision.codes,
          blocks: r.decision.blocks,
          warnings: r.decision.warnings,
          convention: r.decision.convention,
          physicalAvailable: r.decision.physicalAvailable,
        }
      : null,
  };
}

/** 厚度量界对可选验收规格 {min,max} 的符合判定。 */
export function evaluateConformance(envelope, spec) {
  if (!spec || typeof spec !== 'object') return { status: 'not-evaluated', reason: 'case 未提供厚度验收规格' };
  const min = Number(spec.min ?? spec.lo ?? spec[0]);
  const max = Number(spec.max ?? spec.hi ?? spec[1]);
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { status: 'not-evaluated', reason: '规格格式无法识别' };
  if (!envelope || envelope.conflict) return { status: 'conflict', spec: { min, max } };
  if (envelope.max === null) return { status: 'indeterminate', spec: { min, max }, reason: '量界只有一侧，无法判定符合性' };
  if (envelope.min >= min && envelope.max <= max) return { status: 'pass', spec: { min, max }, envelope };
  if (envelope.max < min || envelope.min > max) return { status: 'fail', spec: { min, max }, envelope };
  return { status: 'indeterminate', spec: { min, max }, envelope, reason: '量界带跨越规格边界，需收紧后判定' };
}

// ---------------- 留样充足性审计 ----------------

export function auditRetention(session) {
  const stripReports = [];
  const shortages = [];
  const commitments = [];

  for (const strip of Object.values(session.strips)) {
    const resAudits = strip.reservations.map((r) => {
      const cutOverlap = strip.removed
        .map((c) => intersectIntervals(r.interval, c))
        .filter(Boolean);
      const intact = cutOverlap.length === 0;
      const contiguousInRemaining = unionContains(strip.remaining, r.interval);
      const fulfillable = intact && contiguousInRemaining;
      const audit = {
        ...publicReservation(r),
        intact,
        contiguousInRemaining,
        fulfillable,
        cutOverlaps: cutOverlap,
        availableLength: r.interval.hi - r.interval.lo,
      };
      commitments.push({ kind: 'intact-reservation', ...audit });
      if (!fulfillable) {
        shortages.push({
          code: 'archive-commitment-broken',
          stripId: strip.id,
          reservationId: r.id,
          message: `原样保留约定 ${r.id} ${formatIv(r.interval)} 已无法完整连续兑现（被切重叠 ${cutOverlap.length} 处）`,
        });
      }
      return audit;
    });

    stripReports.push({
      stripId: strip.id,
      width: strip.width,
      originalLength: strip.width.hi - strip.width.lo,
      remaining: strip.remaining,
      remainingLength: strip.remaining.reduce((n, i) => n + (i.hi - i.lo), 0),
      removed: strip.removed,
      removedLength: strip.removed.reduce((n, i) => n + (i.hi - i.lo), 0),
      reservations: resAudits,
    });
  }

  // 每个 need 项目：是否已有实收段兑现；否则当前条体是否还切得出来。
  const needAudits = [];
  for (const [orderId, order] of Object.entries(session.data.orders)) {
    if (!order?.need) continue;
    const need = normInterval(order.need, `order.${orderId}.need`);
    const strip = session.strips[order.strip];
    const matchingPieces = [...session.pieces.values()].filter(
      (p) => p.stripId === order.strip && sameInterval(p.interval, need),
    );
    const received = matchingPieces.find((p) => p.holderOrderId === orderId);
    const cutPiece = matchingPieces[0] ?? null;
    const cuttable = strip ? unionContains(strip.remaining, need) : false;
    let status;
    if (received) status = 'satisfied-by-received-piece';
    else if (cutPiece) status = 'cut-awaiting-release';
    else if (cuttable) status = 'available-to-cut';
    else status = 'insufficient-physical';
    const audit = {
      kind: 'segment-need',
      orderId,
      stripId: order.strip,
      need,
      allow: order.allow ? normInterval(order.allow, `order.${orderId}.allow`) : null,
      mode: order.retention ?? 'segment',
      status,
      pieceId: received?.id ?? cutPiece?.id ?? null,
      receivedBy: received?.holderOrderId ?? null,
      cuttable,
    };
    needAudits.push(audit);
    commitments.push(audit);
    if (status === 'insufficient-physical') {
      shortages.push({
        code: 'need-not-cuttable',
        orderId,
        stripId: order.strip,
        need: formatIv(need),
        message: `项目 ${orderId} 的定宽切段 ${formatIv(need)} 在实体条上已无完整段可切，实体留样不足`,
      });
    }
  }

  const sufficient = shortages.length === 0;
  const verdict = sufficient
    ? '实体留样当前足以兑现全部已登记约定：连续原样段完好，定宽段或已实收或仍可切。'
    : `实体留样不足：${shortages.map((s) => s.message).join('；')}`;
  return { sufficient, verdict, strips: stripReports, commitments, shortages };
}

// ---------------- 一次补测的前向评估 ----------------

/**
 * 评估一条“拟新增观测”（补测）能证明哪些批位、能否闭合/收紧。
 * proposal 与 reports 同构（五元组或对象）。
 */
export function evaluateSupplement(caseData, proposal) {
  const data = normalizeCase(caseData, caseData?.source ?? '<supplement>');
  const baseReview = analyzeReports(data, data.reports);
  const candidate = buildObservation(data, proposal, { source: 'supplement', index: data.reports.length });

  const result = {
    valid: candidate.valid,
    candidate: publicObs(candidate),
    errors: candidate.errors,
    targets: [],
    clusterAfter: null,
    baseCluster: null,
    canProve: false,
    closesEvidence: false,
    tightensExisting: false,
    message: '',
  };

  if (!candidate.entity || !candidate.stripId) {
    result.message = `补测观测无法定位到实体条段：${candidate.errors.join('、')}`;
    return result;
  }

  const key = `${candidate.stripId}|${candidate.entity.lo},${candidate.entity.hi}`;
  result.baseCluster = baseReview.clusters.find((c) => c.key === key) ?? null;

  // 把补测并入后重新复核该段。
  const extended = analyzeReports(data, [...data.reports, proposal]);
  const cluster = extended.clusters.find((c) => c.key === key) ?? null;
  result.clusterAfter = cluster ? publicClusterView(cluster) : null;
  result.closesEvidence = !!cluster?.closed;
  // 只有并入“已存在官方簇”时，候选观测才谈得上对既有证据的收紧。
  result.tightensExisting = !!result.baseCluster
    && !!cluster?.tightenings?.some((t) => t.observationIndex === data.reports.length && t.tightens);

  for (const [orderId, order] of Object.entries(data.orders ?? {})) {
    if (order.strip && order.strip !== candidate.stripId) continue;
    const hits = [];
    if (order.need) {
      const need = normInterval(order.need, `order.${orderId}.need`);
      if (sameInterval(need, candidate.entity)) hits.push({ relation: 'need-exact', segment: need });
      else {
        const ov = intersectIntervals(need, candidate.entity);
        if (ov) hits.push({ relation: 'need-overlap', overlap: ov, segment: need });
      }
    }
    if (order.allow) {
      const allow = normInterval(order.allow, `order.${orderId}.allow`);
      const ov = intersectIntervals(allow, candidate.entity);
      if (ov) hits.push({ relation: 'allow-span-overlap', overlap: ov, span: allow });
    }
    if (order.leaveContiguous) {
      const lc = normInterval(order.leaveContiguous, `order.${orderId}.leaveContiguous`);
      const ov = intersectIntervals(lc, candidate.entity);
      if (ov) hits.push({ relation: 'archive-reservation', overlap: ov, segment: lc });
    }
    if (hits.length) {
      result.targets.push({
        orderId,
        hits,
        provesNeed: hits.some((h) => h.relation === 'need-exact' || h.relation === 'need-overlap'),
      });
    }
  }

  result.canProve = result.targets.some((t) => t.provesNeed) && result.closesEvidence;
  const provenNames = result.targets.filter((t) => t.provesNeed).map((t) => t.orderId);
  if (!candidate.valid) result.message = `补测本身无效：${candidate.errors.join('、')}`;
  else if (result.canProve) {
    result.message = `该补测落在 ${formatIv(candidate.entity)}，并入后量界闭合为 ${formatThickness(cluster.fusion)}，可证明批位：${provenNames.join('、')}`;
  } else if (result.closesEvidence) {
    result.message = `补测段 ${formatIv(candidate.entity)} 自身可闭合，但不精确对应任何项目 need；相关批位：${result.targets.map((t) => t.orderId).join('、') || '无'}`;
  } else {
    result.message = `补测段 ${formatIv(candidate.entity)} 并入后仍未闭合（${cluster ? formatThickness(cluster.fusion) : '无簇'}），尚不能签认批位`;
  }
  return result;
}

function publicClusterView(c) {
  return {
    key: c.key,
    stripId: c.stripId,
    entity: c.entity,
    zone: c.zone,
    fusion: c.fusion,
    closed: c.closed,
    oneSided: c.oneSided,
    conflict: c.conflict,
    validCount: c.validCount,
    invalidCount: c.invalidCount,
    tightenings: c.tightenings,
    observations: c.observations,
  };
}

// ---------------- 顶层编排 ----------------

export function processCase(caseData) {
  const data = normalizeCase(caseData, caseData?.source ?? '<case>');
  const session = new BenchSession(data);
  const { officialReview } = session.runScenario();
  const ledger = session.snapshotLedger();
  const retention = auditRetention(session);

  const orderProofs = session.certificates.map((c) => ({
    orderId: c.orderId,
    stripId: c.stripId,
    segment: c.segment,
    status: c.status,
    envelope: c.envelope,
    certificateId: c.id,
    tighteners: c.tighteners,
    coordinateNote: c.coordinateNote,
    conformance: c.conformance,
    spec: c.spec,
  }));

  // 批位决策汇总。
  const provenBatchPositions = [];
  const suspended = [];
  const pendingActions = [];

  for (const cert of session.certificates) {
    if (cert.status === 'issued') {
      provenBatchPositions.push({
        orderId: cert.orderId,
        stripId: cert.stripId,
        segment: cert.segment,
        envelope: cert.envelope,
        certificateId: cert.id,
        tighteners: cert.tighteners,
        conformance: cert.conformance,
      });
    }
  }

  for (const req of session.requests) {
    if (req.state === 'rejected') {
      suspended.push({
        requestSeq: req.seq,
        source: req.source,
        orderId: req.orderId,
        stripId: req.stripId,
        interval: req.interval,
        codes: req.decision?.codes ?? [req.code],
        reasons: (req.decision?.blocks ?? []).map((b) => b.message),
        suspension: true,
        note: '该批位/抽取安排明确超界或冲突，暂停办理；彼此独立的其他薄段不受影响',
      });
    }
  }
  for (const ctrl of session.controlResults) {
    if (ctrl.kind === 'askCut' && ctrl.outcome === 'rejected') {
      suspended.push({
        control: ctrl.name,
        orderId: null,
        interval: null,
        codes: [ctrl.code],
        reasons: [ctrl.message],
        suspension: true,
        note: 'controls 中的改派/绕过尝试被同一闸门拦截',
      });
    }
  }

  for (const cert of session.certificates) {
    if (cert.status === 'issued') {
      const needAudit = retention.commitments.find(
        (c) => c.kind === 'segment-need' && c.orderId === cert.orderId,
      );
      if (needAudit?.status === 'available-to-cut') {
        pendingActions.push({
          orderId: cert.orderId,
          certificateId: cert.id,
          action: 'cut-and-release',
          message: `项目 ${cert.orderId} 的证明已生成（${cert.id}，量界 ${formatThickness(cert.envelope)}），但只有划样安排、尚无实切实体段；需对 ${cert.stripId} ${formatIv(cert.segment)} 附近办理 cutActual 并登记后才能出样领用`,
        });
      }
    } else {
      const reason = cert.status === 'one-sided'
        ? `饱和/单侧量界 ${formatThickness(cert.envelope)} 尚未闭合，需按同片同段补一条有效观测（优先核对翻向夹装坐标与高量程收紧段）`
        : cert.status === 'conflict'
          ? '同段量界相交矛盾，需复核夹装/参考条件后重测'
          : '该 need 段尚无有效观测，需补测';
      pendingActions.push({
        orderId: cert.orderId,
        certificateId: cert.id,
        action: 'supplement-required',
        status: cert.status,
        message: `项目 ${cert.orderId}（${cert.stripId} ${formatIv(cert.segment)}）当前不能签全炉：${reason}；未受影响的其他批位可继续办理`,
      });
    }
  }

  const releases = session.releases.map((r) => ({ ...r }));
  const qcConclusion = buildQcConclusion({
    provenBatchPositions,
    suspended,
    retention,
    releases,
    certificates: session.certificates,
    requests: session.requests,
    controls: session.controlResults,
    pendingActions,
  });

  return {
    meta: {
      tool: TOOL_NAME,
      schema: SCHEMA_VERSION,
      version: '0.1.0',
      caseSource: data.source,
      counts: {
        strips: Object.keys(data.strips).length,
        mounts: Object.keys(data.mounts).length,
        reports: data.reports.length,
        orders: Object.keys(data.orders).length,
        requests: eventList(data.inputs?.requests, REQUEST_OPS).length,
        controls: Object.keys(data.controls ?? {}).length,
      },
    },
    review: officialReview,
    extendedReview: session.review(),
    orderProofs,
    certificates: session.certificates,
    ledger,
    retention,
    controls: session.controlResults,
    releases,
    batchDecisions: { proven: provenBatchPositions, suspended, pendingActions },
    qcConclusion,
  };
}

function buildQcConclusion({ provenBatchPositions, suspended, retention, releases, certificates, requests, controls, pendingActions }) {
  const lines = [];
  lines.push(`可证明批位 ${provenBatchPositions.length} 个：`);
  for (const p of provenBatchPositions) {
    lines.push(`- ${p.orderId} @ ${p.stripId} ${formatIv(p.segment)} → 厚度 ${formatThickness(p.envelope)}（证明 ${p.certificateId}${p.tighteners.length ? `；收紧方 ${p.tighteners.map((t) => `${t.probe}@${t.mountId}`).join('、')}` : ''}）`);
  }
  const rejectedRequests = requests.filter((r) => r.state === 'rejected');
  lines.push(`拦截/暂停抽取 ${rejectedRequests.length} 项：`);
  for (const r of rejectedRequests) {
    lines.push(`- ${r.orderId ?? '?'} askCut ${r.stripId} ${formatIv(r.interval)}：${r.code}（${r.message}）`);
  }
  const released = releases.map((r) => `${r.orderId}←${r.pieceId}（${r.certificateId}）`);
  lines.push(`已实办出样 ${releases.length} 项：${released.length ? released.join('；') : '无'}`);
  lines.push(retention.sufficient ? `实体留样审计：充足。${retention.verdict}` : `实体留样审计：不足。${retention.verdict}`);
  return {
    provenBatchPositions: provenBatchPositions.map((p) => ({ orderId: p.orderId, stripId: p.stripId, segment: p.segment, envelope: p.envelope, certificateId: p.certificateId })),
    suspendedCount: suspended.length,
    rejectedRequests: rejectedRequests.map((r) => ({ orderId: r.orderId, interval: r.interval, codes: r.decision?.codes ?? [r.code], message: r.message })),
    releases: releases.map((r) => ({ orderId: r.orderId, pieceId: r.pieceId, certificateId: r.certificateId })),
    retentionSufficient: retention.sufficient,
    retentionVerdict: retention.verdict,
    pendingActions,
    summaryLines: lines,
    controlsHandled: controls.map((c) => ({ name: c.name, kind: c.kind, outcome: c.outcome, code: c.code })),
  };
}
