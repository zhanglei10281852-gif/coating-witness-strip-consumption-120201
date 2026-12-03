// 质检员可读的中文结论渲染（纯文本 / Markdown 出样单）。
import { formatIv, formatThickness } from './intervals.mjs';

function certLine(c) {
  const env = c.envelope ? formatThickness(c.envelope) : '—';
  const stateMap = {
    issued: '已签发',
    'one-sided': '仅单侧量界',
    conflict: '量界矛盾',
    unproven: '证据不足',
  };
  return `- 项目 ${c.orderId}（${c.stripId} ${formatIv(c.segment)}）：${stateMap[c.status] ?? c.status}，厚度量界 ${env}，证明号 ${c.id}${
    c.conformance && c.conformance.status !== 'not-evaluated' ? `，规格判定 ${c.conformance.status}` : ''
  }`;
}

export function renderTextReport(report) {
  const L = [];
  const bar = '='.repeat(72);
  L.push(bar);
  L.push('镀层见证条 · 合成测台协作与出样复核结论');
  L.push(`工具 ${report.meta.tool} ${report.meta.version} / ${report.meta.schema}　资料：${report.meta.caseSource}`);
  L.push(bar);

  L.push('');
  L.push('一、观测复核（局部坐标经 mounts 换算为实体条坐标；坐标段左闭右开）');
  for (const f of report.review.findings) {
    const tag = f.severity === 'error' ? '[错误]' : f.severity === 'warn' ? '[注意]' : '[复核]';
    L.push(`${tag} ${f.message}`);
  }
  for (const n of report.review.nearMisses) {
    L.push(`[坐标] ${n.message}`);
  }

  L.push('');
  L.push('二、项目批位证明（新生成证明）');
  if (report.certificates.length) {
    for (const c of report.certificates) L.push(certLine(c));
  } else {
    L.push('（无 need 型项目）');
  }

  L.push('');
  L.push('三、实体留样台账');
  for (const s of report.retention.strips) {
    L.push(`- 条带 ${s.stripId}：原长 ${s.originalLength}，已实切离条 ${s.removedLength}（${s.removed.map(formatIv).join('、') || '无'}），条体现存 ${s.remainingLength}（${s.remaining.map(formatIv).join('、')}）`);
    for (const r of s.reservations) {
      L.push(`  · 保留约定 ${r.id}（${r.label}，连续）${formatIv(r.interval)}：${r.fulfillable ? '完整可兑现' : '已不可兑现'}${r.sources?.length ? `（来源 ${r.sources.join('+')}）` : ''}`);
    }
  }
  for (const p of report.ledger.pieces) {
    L.push(`- 实体段 ${p.id}：${p.stripId} ${formatIv(p.interval)}（长 ${p.length}），状态 ${p.status}${p.mountId ? `，在夹装 ${p.mountId}` : ''}${p.holderOrderId ? `，实收方 ${p.holderOrderId}` : ''}`);
  }
  L.push(`留样审计：${report.retention.sufficient ? '充足' : '不足'}。${report.retention.verdict}`);
  for (const sh of report.retention.shortages) L.push(`  [短缺] ${sh.message}`);

  L.push('');
  L.push('四、抽取请求与划样（askCut 仅为安排，cutActual 才是实物）');
  for (const r of report.ledger.requests) {
    const conv = r.decision?.convention;
    const convTxt = conv?.need ? `，约定 need ${formatIv(conv.need)}${conv.allow ? ` / allow ${formatIv(conv.allow)}` : ''}` : '';
    const stateMap = { planned: '已批准·待实切', cut: '已实切', completed: '已实切并实收', rejected: '已拒绝' };
    L.push(`- #${r.seq} [${r.source}] ${r.orderId ?? '?'} askCut ${r.stripId} ${formatIv(r.interval)}${convTxt} → ${stateMap[r.state] ?? r.state}${r.linkedPieceId ? `（${r.linkedPieceId}）` : ''}`);
    const detail = r.state === 'rejected' ? r.message : (r.resolutionMessage ?? r.message);
    if (detail) L.push(`    ${r.state === 'rejected' ? '拦截原因' : '说明'}：${detail}`);
    for (const w of r.decision?.warnings ?? []) L.push(`    [提示] ${w.message}`);
  }

  L.push('');
  L.push('五、对抗/边界控制项处理（controls 走同一闸门）');
  for (const c of report.controls) {
    L.push(`- ${c.name}（${c.kind}）：${c.outcome}${c.code ? ` / ${c.code}` : ''} —— ${c.message ?? ''}`);
  }

  L.push('');
  L.push('六、出样与领用（凭本次证明 + 实收实体段）');
  if (report.releases.length) {
    for (const r of report.releases) {
      L.push(`- 出样单 ${r.id}：${r.orderId} 领用 ${r.pieceId}（${r.stripId} ${formatIv(r.segment)}），凭证 ${r.certificateId}`);
    }
  } else {
    L.push('- 本次无出样。');
  }
  for (const a of report.batchDecisions.pendingActions) {
    L.push(`- [待办] ${a.message ?? `${a.action}:${a.code}`}`);
  }

  L.push('');
  L.push('七、质检员结论');
  for (const line of report.qcConclusion.summaryLines) L.push(line);
  L.push(bar);
  return L.join('\n');
}

export function renderMarkdownReport(report) {
  const M = [];
  M.push(`# 镀层见证条协作复核与出样结论`);
  M.push('');
  M.push(`- 工具：\`${report.meta.tool}@${report.meta.version}\`（${report.meta.schema}）`);
  M.push(`- 资料：\`${report.meta.caseSource}\``);
  M.push('');
  M.push('## 1. 观测复核');
  M.push('');
  M.push('| 级别 | 结论 |');
  M.push('| --- | --- |');
  for (const f of report.review.findings) {
    M.push(`| ${f.severity} | ${f.message.replace(/\|/g, '\\|')} |`);
  }
  for (const n of report.review.nearMisses) {
    M.push(`| coordinate | ${n.message.replace(/\|/g, '\\|')} |`);
  }
  M.push('');
  M.push('## 2. 批位证明');
  M.push('');
  M.push('| 项目 | 条带/段 | 状态 | 厚度量界 | 证明号 | 规格判定 |');
  M.push('| --- | --- | --- | --- | --- | --- |');
  for (const c of report.certificates) {
    M.push(
      `| ${c.orderId} | ${c.stripId} ${formatIv(c.segment)} | ${c.status} | ${c.envelope ? formatThickness(c.envelope) : '—'} | \`${c.id}\` | ${c.conformance?.status ?? '—'} |`,
    );
  }
  M.push('');
  M.push('## 3. 实体留样台账');
  M.push('');
  M.push('| 条带 | 现存段 | 现存长度 | 保留约定 | 可兑现 |');
  M.push('| --- | --- | --- | --- | --- |');
  for (const s of report.retention.strips) {
    const res = s.reservations.map((r) => `${r.id} ${formatIv(r.interval)}`).join('<br>') || '—';
    const ok = s.reservations.every((r) => r.fulfillable);
    M.push(`| ${s.stripId} | ${s.remaining.map(formatIv).join('、')} | ${s.remainingLength} | ${res} | ${ok ? '是' : '否'} |`);
  }
  M.push('');
  M.push(`**留样审计：${report.retention.sufficient ? '充足' : '不足'}** — ${report.retention.verdict}`);
  M.push('');
  M.push('### 实体段');
  M.push('');
  M.push('| 段号 | 条带 | 实体坐标 | 长度 | 状态 | 实收方 |');
  M.push('| --- | --- | --- | --- | --- | --- |');
  for (const p of report.ledger.pieces) {
    M.push(`| ${p.id} | ${p.stripId} | ${formatIv(p.interval)} | ${p.length} | ${p.status} | ${p.holderOrderId ?? '—'} |`);
  }
  M.push('');
  M.push('## 4. 划样请求');
  M.push('');
  M.push('| # | 来源 | 项目 | 段 | 状态 | 代码/说明 |');
  M.push('| --- | --- | --- | --- | --- | --- |');
  for (const r of report.ledger.requests) {
    const detail = r.state === 'rejected' ? r.message : (r.resolutionMessage ?? r.message);
    M.push(`| ${r.seq} | ${r.source} | ${r.orderId ?? '?'} | ${r.stripId} ${formatIv(r.interval)} | ${r.state} | ${r.code ?? ''} ${(detail ?? '').replace(/\|/g, '\\|')} |`);
  }
  M.push('');
  M.push('## 5. 控制项处理');
  M.push('');
  M.push('| 控制项 | 类型 | 结果 | 代码 | 说明 |');
  M.push('| --- | --- | --- | --- | --- |');
  for (const c of report.controls) {
    M.push(`| ${c.name} | ${c.kind} | ${c.outcome} | ${c.code ?? ''} | ${(c.message ?? '').replace(/\|/g, '\\|')} |`);
  }
  M.push('');
  M.push('## 6. 出样单');
  M.push('');
  if (report.releases.length) {
    M.push('| 出样单 | 项目 | 实体段 | 证明 |');
    M.push('| --- | --- | --- | --- |');
    for (const r of report.releases) {
      M.push(`| ${r.id} | ${r.orderId} | ${r.pieceId} ${formatIv(r.segment)} | \`${r.certificateId}\` |`);
    }
  } else {
    M.push('本次无出样。');
  }
  M.push('');
  M.push('## 7. 质检员结论');
  M.push('');
  const q = report.qcConclusion;
  M.push(`- 可证明批位（${q.provenBatchPositions.length}）：`);
  for (const p of q.provenBatchPositions) {
    M.push(`  - ${p.orderId} @ ${p.stripId ?? ''} ${formatIv(p.segment)} → 厚度 ${formatThickness(p.envelope)}（证明 \`${p.certificateId}\`）`);
  }
  M.push(`- 拦截/暂停抽取（${q.rejectedRequests.length}）：`);
  for (const r of q.rejectedRequests) {
    M.push(`  - ${r.orderId ?? '?'}${r.interval ? ` ${formatIv(r.interval)}` : ''}：${(r.codes ?? []).join('/')}`);
  }
  M.push(`- 已实办出样（${q.releases.length}）：${q.releases.length ? q.releases.map((r) => `${r.orderId}←${r.pieceId}（\`${r.certificateId}\`）`).join('；') : '无'}`);
  M.push(`- 实体留样审计：**${q.retentionSufficient ? '充足' : '不足'}** — ${q.retentionVerdict}`);
  if (q.pendingActions?.length) {
    M.push('- 后续待办：');
    for (const a of q.pendingActions) M.push(`  - ${a.message ?? `${a.action}:${a.code ?? ''}`}`);
  }
  M.push('');
  return M.join('\n');
}
