// 区间与坐标换算基础。
// 坐标段一律左闭右开 [lo, hi)（见 README：条位置左闭右开）。
// 厚度量界为闭区间（“量界闭合”），用 { min, max } 表示，max === null 表示 +Infinity。

export class BenchError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BenchError';
    this.code = code;
    this.details = details;
  }
}

/** 构造一个左闭右开坐标区间。 */
export function iv(lo, hi) {
  return { lo: Number(lo), hi: Number(hi) };
}

/** 把 [a,b] 数组或 {lo,hi} 规范成坐标区间；非法时抛 BenchError。 */
export function normInterval(input, label = 'interval') {
  let lo;
  let hi;
  if (Array.isArray(input)) {
    if (input.length < 2) throw new BenchError('bad-interval', `${label} 应为 [lo, hi]`);
    [lo, hi] = input.map(Number);
  } else if (input && typeof input === 'object') {
    lo = Number(input.lo ?? input[0]);
    hi = Number(input.hi ?? input[1]);
  } else {
    throw new BenchError('bad-interval', `${label} 无法识别`);
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) {
    throw new BenchError('bad-interval', `${label} 必须满足 0 <= lo < hi（收到 ${JSON.stringify(input)}）`);
  }
  return { lo, hi };
}

export const intervalLength = (i) => i.hi - i.lo;

export const sameInterval = (a, b) => !!a && !!b && a.lo === b.lo && a.hi === b.hi;

/** 左闭右开区间交集；端点相接（如 [4,6) 与 [6,8)）不算相交。 */
export function intersectIntervals(a, b) {
  const lo = Math.max(a.lo, b.lo);
  const hi = Math.min(a.hi, b.hi);
  return lo < hi ? { lo, hi } : null;
}

export function overlapLength(a, b) {
  const c = intersectIntervals(a, b);
  return c ? intervalLength(c) : 0;
}

export function containsInterval(outer, inner) {
  return outer.lo <= inner.lo && inner.hi <= outer.hi;
}

/** 从 base 中挖掉 cut，返回剩余的若干左闭右开段（已排序）。 */
export function subtractInterval(base, cut) {
  const out = [];
  if (cut.lo > base.lo) out.push({ lo: base.lo, hi: Math.min(cut.lo, base.hi) });
  if (cut.hi < base.hi) out.push({ lo: Math.max(cut.hi, base.lo), hi: base.hi });
  return out.filter((i) => i.hi > i.lo);
}

/** 从 base 中挖掉多个段。 */
export function subtractIntervals(base, cuts) {
  let pieces = [base];
  for (const cut of cuts) {
    const next = [];
    for (const p of pieces) next.push(...subtractInterval(p, cut));
    pieces = next;
  }
  return mergeIntervals(pieces);
}

/** 合并相交或端点相接的区间（[0,3) 与 [3,12) 可合并回 [0,12)）。 */
export function mergeIntervals(list) {
  const sorted = list
    .filter((i) => i && i.hi > i.lo)
    .map((i) => ({ lo: i.lo, hi: i.hi }))
    .sort((a, b) => (a.lo < b.lo ? -1 : a.lo > b.lo ? 1 : a.hi - b.hi));
  const out = [];
  for (const cur of sorted) {
    const last = out[out.length - 1];
    if (last && cur.lo <= last.hi) last.hi = Math.max(last.hi, cur.hi);
    else out.push({ ...cur });
  }
  return out;
}

/** 目标段是否被区间并集完整覆盖。 */
export function unionContains(intervals, target) {
  let covered = 0;
  for (const i of intervals) {
    const c = intersectIntervals(i, target);
    if (c) covered += intervalLength(c);
  }
  return covered >= intervalLength(target) - 1e-9;
}

export function formatIv(i) {
  return `[${i.lo},${i.hi})`;
}

/**
 * 台架局部坐标 → 实体条坐标。
 * mounts 定义传感局部坐标；flip=true 表示换夹后翻向，需沿长度反射：
 *   实体 x = length - 局部 u（区间端点交换）。
 * 绝不允许把两台仪器的局部坐标直接对齐。
 */
export function mapLocalToEntity(mount, local) {
  const u = normInterval(local, 'local-interval');
  const length = Number(mount?.length);
  if (!Number.isFinite(length) || length <= 0) {
    throw new BenchError('bad-mount', `mount 缺少有效 length：${JSON.stringify(mount)}`);
  }
  if (u.lo < 0 || u.hi > length) {
    throw new BenchError(
      'local-out-of-span',
      `局部段 ${formatIv(u)} 超出夹装量程 [0,${length})`,
      { local: u, length },
    );
  }
  if (!mount.flip) return { lo: u.lo, hi: u.hi };
  return { lo: length - u.hi, hi: length - u.lo };
}

/** 实体段 → 某夹装下的局部段（mapLocalToEntity 的逆变换，用于补测布点）。 */
export function mapEntityToLocal(mount, entity) {
  const x = normInterval(entity, 'entity-interval');
  const length = Number(mount?.length);
  if (!mount.flip) return { lo: x.lo, hi: x.hi };
  return { lo: length - x.hi, hi: length - x.lo };
}

// ---------- 厚度量界（闭区间，max=null 表示无上界） ----------

/** sat 报告：探头量程上界 ceiling 被打满，真实值 >= ceiling（只给一侧量界）。 */
export function satConstraint(ceiling) {
  const c = Number(ceiling);
  if (!Number.isFinite(c) || c < 0) {
    throw new BenchError('bad-payload', `sat 上界必须是非负数：${JSON.stringify(ceiling)}`);
  }
  return { min: c, max: null, side: 'lower' };
}

/** band 报告：给出闭合厚度带 [lo, hi]。 */
export function bandConstraint(payload) {
  let min;
  let max;
  if (Array.isArray(payload)) {
    [min, max] = payload.map(Number);
  } else if (payload && typeof payload === 'object') {
    min = Number(payload.min ?? payload.lo ?? payload[0]);
    max = Number(payload.max ?? payload.hi ?? payload[1]);
  } else {
    throw new BenchError('bad-payload', `band 应为 [lo, hi]：${JSON.stringify(payload)}`);
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max || min < 0) {
    throw new BenchError('bad-payload', `band 量界非法：${JSON.stringify(payload)}`);
  }
  return { min, max };
}

/** 相交若干厚度量界（闭区间）。冲突（空集）返回 { conflict: true }。 */
export function fuseConstraints(constraints) {
  if (!constraints.length) return null;
  let min = -Infinity;
  let max = Infinity;
  for (const c of constraints) {
    min = Math.max(min, c.min);
    max = Math.min(max, c.max === null ? Infinity : c.max);
  }
  if (min > max) return { min, max: null, conflict: true };
  return { min, max: Number.isFinite(max) ? max : null, conflict: false };
}

/** 新量界 fAll 相对去掉某条后的 fOthers 是否真正收紧（收窄或闭合一侧）。 */
export function isTighter(fAll, fOthers) {
  if (!fAll || fAll.conflict) return false;
  if (!fOthers) return true;
  if (fOthers.conflict) return false;
  const raisesLower = fAll.min > fOthers.min + 1e-12;
  const closesUpper = fOthers.max === null && fAll.max !== null;
  const lowersUpper = fOthers.max !== null && fAll.max !== null && fAll.max < fOthers.max - 1e-12;
  return raisesLower || closesUpper || lowersUpper;
}

export function formatThickness(c) {
  if (!c) return '无';
  if (c.conflict) return '矛盾(空集)';
  if (c.max === null) return `≥${c.min}`;
  if (c.min === c.max) return `${c.min}`;
  return `[${c.min},${c.max}]`;
}
