# 镀层见证条协作复核与出样结论

- 工具：`witness-bench@0.1.0`（witness-bench/v1）
- 资料：`/workspace/inputs/case.json`

## 1. 观测复核

| 级别 | 结论 |
| --- | --- |
| info | S [0,3)（thin）：2 条同片同段有效观测相交得闭合量界 [2,3]；真正收紧方：low@m1 |
| info | S [0,3)（thin）：强量程测头 high 的带 [0,5] 未能收紧交集（加入后交集仍为 [2,3]，未收紧（该测头在本段噪声/量程不占优））——该浓淡段高量程噪声/口径不占优 |
| info | S [4,6)（dense）：2 条同片同段有效观测相交得闭合量界 [8,9]；真正收紧方：high@m2 |
| info | T [4,8)（end）：仅 high@mT 一条有效观测（[2,3]）；无同段第二条观测，不发生相交 |

## 2. 批位证明

| 项目 | 条带/段 | 状态 | 厚度量界 | 证明号 | 规格判定 |
| --- | --- | --- | --- | --- | --- |
| X | S [4,6) | issued | [8,9] | `CERT-S-4-6-X` | not-evaluated |
| Y | S [0,3) | issued | [2,3] | `CERT-S-0-3-Y` | not-evaluated |

## 3. 实体留样台账

| 条带 | 现存段 | 现存长度 | 保留约定 | 可兑现 |
| --- | --- | --- | --- | --- |
| S | [3,12) | 9 | archive [8,12) | 是 |
| T | [0,8) | 8 | — | 是 |

**留样审计：充足** — 实体留样当前足以兑现全部已登记约定：连续原样段完好，定宽段或已实收或仍可切。

### 实体段

| 段号 | 条带 | 实体坐标 | 长度 | 状态 | 实收方 |
| --- | --- | --- | --- | --- | --- |
| piece3 | S | [0,3) | 3 | taken | Y |

## 4. 划样请求

| # | 来源 | 项目 | 段 | 状态 | 代码/说明 |
| --- | --- | --- | --- | --- | --- |
| 2 | inputs.requests | X | S [4,7) | planned | plan-approved 划样请求已批准（仅安排，未产生实物）：S [4,7) → X |
| 3 | inputs.requests | X | S [7,10) | rejected | overlaps-reservation 请求段侵入原样保留约定 archive（[8,12)，archive），重叠 [8,10)；连续留样不可切断，碎块不能抵充；请求段 [7,10) 未覆盖 X 的定宽切段 need [4,6) |
| 4 | inputs.requests | Y | S [0,3) | completed | plan-approved 请求与实切 piece3 同截，且已由 Y 凭证明实收；安排已兑现，不再重复切分 |
| 8 | controls.conflictBypassAttempt | Y | S [7,10) | rejected | overlaps-reservation 请求段侵入原样保留约定 archive（[8,12)，archive），重叠 [8,10)；连续留样不可切断，碎块不能抵充；请求段 [7,10) 未覆盖 Y 的定宽切段 need [0,3) |

## 5. 控制项处理

| 控制项 | 类型 | 结果 | 代码 | 说明 |
| --- | --- | --- | --- | --- |
| wrongMount | report | ingested | observation-mapped | 控制观测换算到实体 S [6,8)（probe=high, mount=m2, flip=true）；与官方同段簇：否（不得相交） |
| duplicate | cutActual | rejected | duplicate-cut | 同一截 S [0,3) 已实切为 piece3（#5）；不能重复实切，也不能按测头局部坐标把同一截重分一次 |
| conflictBypassAttempt | askCut | rejected | overlaps-reservation | 请求段侵入原样保留约定 archive（[8,12)，archive），重叠 [8,10)；连续留样不可切断，碎块不能抵充；请求段 [7,10) 未覆盖 Y 的定宽切段 need [0,3) |

## 6. 出样单

| 出样单 | 项目 | 实体段 | 证明 |
| --- | --- | --- | --- |
| REL-piece3-Y | Y | piece3 [0,3) | `CERT-S-0-3-Y` |

## 7. 质检员结论

- 可证明批位（2）：
  - X @ S [4,6) → 厚度 [8,9]（证明 `CERT-S-4-6-X`）
  - Y @ S [0,3) → 厚度 [2,3]（证明 `CERT-S-0-3-Y`）
- 拦截/暂停抽取（2）：
  - X [7,10)：overlaps-reservation/does-not-cover-need
  - Y [7,10)：overlaps-reservation/does-not-cover-need
- 已实办出样（1）：Y←piece3（`CERT-S-0-3-Y`）
- 实体留样审计：**充足** — 实体留样当前足以兑现全部已登记约定：连续原样段完好，定宽段或已实收或仍可切。
- 后续待办：
  - 项目 X 的证明已生成（CERT-S-4-6-X，量界 [8,9]），但只有划样安排、尚无实切实体段；需对 S [4,6) 附近办理 cutActual 并登记后才能出样领用

