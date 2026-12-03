// 资料归一化 + 观测复核：局部坐标换算、饱和单侧界、同片同段相交、高量程收紧分析。
import {
  BenchError,
  normInterval,
  mapLocalToEntity,
  satConstraint,
  bandConstraint,
  fuseConstraints,
  isTighter,
  sameInterval,
  overlapLength,
  formatIv,
  formatThickness,
} from './intervals.mjs';

export const TOOL_NAME = 'witness-bench';
export const SCHEMA_VERSION = 'witness-bench/v1';

/** 把 case.json 的外层对象补成带默认值的规范结构（不丢弃未知字段）。 */
export function normalizeCase(raw, source = '<object>') {
  if (raw === null || Array.isArray(raw) || typeof raw !== 'object') {
    throw new BenchError('bad-case', 'case 资料应为 JSON 对象');
  }
  return {
    ...raw,
    source,
    strips: raw.strips ?? {},
    mounts: raw.mounts ?? {},
    reports: Array.isArray(raw.reports) ? raw.reports : [],
    history: Array.isArray(raw.history) ? raw.history : [],
    orders: raw.orders ?? {},
    inputs: raw.inputs ?? {},
    controls: raw.controls ?? {},
    probes: raw.probes ?? raw.probeProfiles ?? {},
  };
}

/**
 * 解析一条观测。支持资料里的五元组：
 *   [probe, mountId, [localLo, localHi], kind, payload]
 * 也支持等价对象形式，便于接入新的合成见证条/测头。
 */
export function parseReport(raw) {
  let r = raw;
  if (Array.isArray(r)) {
    const [probe, mount, interval, kind, payload, extra] = r;
    r = { probe, mount, interval, kind, payload, ...(extra && typeof extra === 'object' ? extra : {}) };
  }
  if (!r || typeof r !== 'object') {
    throw new BenchError('bad-report', `观测必须是数组或对象：${JSON.stringify(raw)}`);
  }
  const refFlag = r.referenceOk ?? r.refValid ?? r.inReference ?? r.conditions?.ok;
  return {
    probe: r.probe ?? r.probeId ?? r.head ?? null,
    mountId: r.mount ?? r.mountId ?? r.mountRef ?? null,
    interval: r.interval ?? r.segment ?? r.range ?? r.at ?? r.local ?? null,
    kind: r.kind ?? r.type ?? r.reportKind ?? 'band',
    payload: r.payload ?? r.value ?? r.band ?? r.bounds ?? r.ceiling ?? null,
    referenceOk: refFlag === undefined ? true : Boolean(refFlag),
    mountOk: r.mountValid === undefined ? true : Boolean(r.mountValid),
    id: r.id ?? null,
  };
}

function probeStrength(probeId, data, obs) {
  const profile = data.probes?.[probeId];
  const role = profile?.role ?? profile?.strength ?? profile?.class;
  if (role === 'strong' || role === 'high' || role === 'strong-range') return 'strong';
  if (role === 'weak' || role === 'low' || role === 'weak-range') return 'weak';
  if (/high|strong|高|强/.test(String(probeId))) return 'strong';
  if (/low|weak|低|弱/.test(String(probeId))) return 'weak';
  return 'unknown';
}

/** 校验并换算单条观测，产出带 validity 与厚度量界的记录（不抛业务异常，错误挂在 errors 上）。 */
export function buildObservation(data, raw, meta = {}) {
  const parsed = parseReport(raw);
  const errors = [];
  const obs = {
    id: parsed.id ?? meta.id ?? null,
    source: meta.source ?? 'reports',
    index: meta.index ?? null,
    probe: parsed.probe,
    probeStrength: probeStrength(parsed.probe, data),
    mountId: parsed.mountId,
    kind: parsed.kind,
    raw,
    local: null,
    entity: null,
    stripId: null,
    constraint: null,
    valid: false,
    errors,
    warnings: [],
  };

  if (!parsed.probe) errors.push('missing-probe');

  const mount = data.mounts?.[parsed.mountId];
  if (!mount) {
    errors.push(`unknown-mount:${parsed.mountId}`);
  } else {
    obs.mount = { ...mount };
    if (mount.valid === false) errors.push('mount-flagged-invalid');
    const strip = data.strips?.[mount.strip];
    if (!strip) errors.push(`unknown-strip:${mount.strip}`);
    else obs.stripId = mount.strip;

    try {
      obs.local = normInterval(parsed.interval, `report#${meta.index ?? '?'}.local`);
    } catch (e) {
      errors.push(e.code ?? 'bad-interval');
    }

    if (obs.local) {
      try {
        obs.entity = mapLocalToEntity(mount, obs.local);
      } catch (e) {
        errors.push(e.code ?? 'coord-mapping-failed');
      }
      if (obs.entity && strip) {
        const width = normInterval(strip.width, 'strip.width');
        if (!(obs.entity.lo >= width.lo && obs.entity.hi <= width.hi)) {
          errors.push('entity-out-of-strip');
        }
      }
    }
  }

  if (!parsed.referenceOk) errors.push('reference-condition-failed');
  if (!parsed.mountOk) errors.push('clamp-condition-failed');

  try {
    if (parsed.kind === 'sat') {
      const c = parsed.payload && typeof parsed.payload === 'object'
        ? (parsed.payload.ceiling ?? parsed.payload.value ?? parsed.payload.max)
        : parsed.payload;
      obs.constraint = satConstraint(c);
    } else if (parsed.kind === 'band') {
      obs.constraint = bandConstraint(parsed.payload);
    } else {
      errors.push(`unknown-report-kind:${parsed.kind}`);
    }
  } catch (e) {
    errors.push(e.code ?? 'bad-payload');
  }

  obs.valid = errors.length === 0 && obs.entity !== null && obs.constraint !== null;
  return obs;
}

export function publicObs(obs) {
  return {
    id: obs.id,
    source: obs.source,
    index: obs.index,
    probe: obs.probe,
    probeStrength: obs.probeStrength,
    mountId: obs.mountId,
    stripId: obs.stripId,
    kind: obs.kind,
    local: obs.local,
    entity: obs.entity,
    constraint: obs.constraint,
    valid: obs.valid,
    errors: [...obs.errors],
    warnings: [...obs.warnings],
  };
}

/**
 * 复核一组观测：换算坐标 → 按 (strip, 实体段严格相等) 聚段 →
 * 仅对同片同段且有效的观测求厚度量界交集 → 评估每条测头是否真收紧。
 */
export function analyzeObservations(data, observations) {
  const clustersMap = new Map();
  for (const obs of observations) {
    if (!obs.entity || !obs.stripId) continue;
    const key = `${obs.stripId}|${obs.entity.lo},${obs.entity.hi}`;
    if (!clustersMap.has(key)) {
      clustersMap.set(key, {
        key,
        stripId: obs.stripId,
        entity: { ...obs.entity },
        zone: zoneOf(data, obs.stripId, obs.entity),
        observations: [],
      });
    }
    clustersMap.get(key).observations.push(obs);
  }

  const clusters = [];
  for (const cluster of clustersMap.values()) {
    const valid = cluster.observations.filter((o) => o.valid);
    const invalid = cluster.observations.filter((o) => !o.valid);
    const fusion = fuseConstraints(valid.map((o) => o.constraint));
    const tightenings = valid.map((o) => {
      const others = valid.filter((x) => x !== o).map((x) => x.constraint);
      const withoutThis = others.length ? fuseConstraints(others) : null;
      const tightens = fusion && !fusion.conflict && isTighter(fusion, withoutThis);
      let reason = '';
      if (!others.length) reason = '该段只有一条有效观测，无相交对象';
      else if (fusion?.conflict) reason = '量界相交为空，观测互相矛盾';
      else if (tightens) {
        if (withoutThis?.max === null && fusion.max !== null) reason = `把单侧界收敛为闭合带 ${formatThickness(fusion)}`;
        else reason = `收窄量界 ${formatThickness(withoutThis)} → ${formatThickness(fusion)}`;
      } else {
        reason = `加入后交集仍为 ${formatThickness(fusion)}，未收紧（该测头在本段噪声/量程不占优）`;
      }
      return {
        probe: o.probe,
        probeStrength: o.probeStrength,
        mountId: o.mountId,
        observationIndex: o.index,
        kind: o.kind,
        tightens,
        alone: o.constraint,
        withoutThis,
        fused: fusion,
        reason,
      };
    });

    cluster.validCount = valid.length;
    cluster.invalidCount = invalid.length;
    cluster.fusion = fusion;
    cluster.closed = !!fusion && !fusion.conflict && fusion.max !== null;
    cluster.oneSided = !!fusion && !fusion.conflict && fusion.max === null;
    cluster.conflict = !!fusion?.conflict;
    cluster.tightenings = tightenings;
    cluster.observations = cluster.observations.map(publicObs);
    clusters.push(cluster);
  }

  clusters.sort((a, b) => (a.stripId < b.stripId ? -1 : a.stripId > b.stripId ? 1 : a.entity.lo - b.entity.lo));

  const findings = buildFindings(data, clusters, observations);
  const nearMisses = buildNearMisses(clusters);
  return { clusters, findings, nearMisses, observations: observations.map(publicObs) };
}

/** 便捷入口：直接对 case.reports（或给定原始观测数组）做复核。 */
export function analyzeReports(data, raws = data.reports) {
  const normalized = normalizeCase(data, data.source);
  const observations = raws.map((raw, i) => buildObservation(normalized, raw, { source: 'reports', index: i }));
  return analyzeObservations(normalized, observations);
}

export function zoneOf(data, stripId, entity) {
  const strip = data.strips?.[stripId];
  if (!strip?.zones) return null;
  for (const [name, range] of Object.entries(strip.zones)) {
    let z;
    try {
      z = normInterval(range, `zone:${name}`);
    } catch {
      continue;
    }
    if (entity.lo >= z.lo && entity.hi <= z.hi) return name;
  }
  return null;
}

function buildFindings(data, clusters, allObs) {
  const findings = [];
  for (const c of clusters) {
    const seg = `${c.stripId} ${formatIv(c.entity)}${c.zone ? `（${c.zone}）` : ''}`;
    if (c.invalidCount > 0) {
      for (const o of c.observations) {
        if (!o.valid) {
          findings.push({
            code: 'observation-invalid',
            severity: 'error',
            clusterKey: c.key,
            message: `观测 ${o.probe}@${o.mountId}（${seg}）无效：${o.errors.join('、')}`,
          });
        }
      }
    }
    if (c.conflict) {
      findings.push({
        code: 'evidence-conflict',
        severity: 'error',
        clusterKey: c.key,
        message: `${seg} 同段观测量界相交为空（${c.observations
          .filter((o) => o.valid)
          .map((o) => `${o.probe}:${formatThickness(o.constraint)}`)
          .join(' 与 ')}），不得据此签认`,
      });
      continue;
    }
    const validObs = c.observations.filter((o) => o.valid);
    if (validObs.length >= 2) {
      const tighteners = c.tightenings.filter((t) => t.tightens).map((t) => `${t.probe}@${t.mountId}`);
      if (c.closed) {
        findings.push({
          code: 'fusion-closed',
          severity: 'info',
          clusterKey: c.key,
          envelope: c.fusion,
          tighteners,
          message: `${seg}：${validObs.length} 条同片同段有效观测相交得闭合量界 ${formatThickness(c.fusion)}${
            tighteners.length ? `；真正收紧方：${tighteners.join('、')}` : ''
          }`,
        });
      } else if (c.oneSided) {
        findings.push({
          code: 'fusion-one-sided',
          severity: 'warn',
          clusterKey: c.key,
          envelope: c.fusion,
          message: `${seg}：相交后仍只有一侧量界 ${formatThickness(c.fusion)}，饱和侧无法闭合，需补测`,
        });
      }
      const strongNoTighten = c.tightenings.filter((t) => t.probeStrength === 'strong' && !t.tightens);
      for (const t of strongNoTighten) {
        findings.push({
          code: 'strong-probe-no-tightening',
          severity: 'info',
          clusterKey: c.key,
          probe: t.probe,
          message: `${seg}：强量程测头 ${t.probe} 的带 ${formatThickness(t.alone)} 未能收紧交集（${t.reason}）——该浓淡段高量程噪声/口径不占优`,
        });
      }
    } else if (validObs.length === 1) {
      const o = validObs[0];
      findings.push({
        code: 'single-observation',
        severity: 'info',
        clusterKey: c.key,
        envelope: o.constraint,
        message: `${seg}：仅 ${o.probe}@${o.mountId} 一条有效观测（${formatThickness(o.constraint)}）；无同段第二条观测，不发生相交`,
      });
    }
  }
  return findings;
}

/** 同条带、端点相接或部分重叠但不严格同段的簇：禁止按局部坐标直接对齐相交。 */
function buildNearMisses(clusters) {
  const out = [];
  for (let i = 0; i < clusters.length; i++) {
    for (let j = i + 1; j < clusters.length; j++) {
      const a = clusters[i];
      const b = clusters[j];
      if (a.stripId !== b.stripId) continue;
      if (sameInterval(a.entity, b.entity)) continue;
      const ov = overlapLength(a.entity, b.entity);
      const adjacent = a.entity.hi === b.entity.lo || b.entity.hi === a.entity.lo;
      if (ov > 0 || adjacent) {
        out.push({
          a: a.key,
          b: b.key,
          kind: adjacent ? 'adjacent-endpoint' : 'partial-overlap',
          overlap: ov,
          message: adjacent
            ? `${a.key} 与 ${b.key} 端点相接（半开区间不重叠），非同段，不得相交`
            : `${a.key} 与 ${b.key} 部分重叠 ${ov}，非同一整段，不得按观测相交规则合并`,
        });
      }
    }
  }
  return out;
}
