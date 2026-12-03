# 镀层测头的饱和拆量与样片实耗（witness-bench）

本地、零依赖的 Node.js 22 合成测台协作与出样工具。它把一条见证样带的
**坐标换算 → 观测复核/证据相交 → 批位证明 → 划样决策 → 实切台账 → 出样领用**
整条链路做成可重放、可测试、可接新案例的确定性工具，回答质检员的两个问题：

1. 一次补测（或已有观测）能够证明哪些批位；
2. 已留下的实体留样约定是否仍能兑现、实体样品是否已经不足。

原始资料 `inputs/case.json` 是一个刻意构造的案例：低量程测头在浓段饱和、
高量程经翻向夹装复测同段并收紧、薄段高量程噪声偏大、一条 `wrongMount`
坐标陷阱、一次重复实切、一次改派绕过存档的抽取。工具对 `controls` 中的
对抗操作走与正式输入完全相同的闸门。

## 领域规则（代码即这些规则）

- **坐标**：条位置一律左闭右开 `[lo, hi)`；`cut`/`askCut`/`need`/`allow`/
  `leaveContiguous` 都定义在**实体条坐标**。传感局部坐标由 `mounts` 定义：
  `flip:false` 时 `x=u`；`flip:true`（换夹后翻向）时 `x = length - u`，
  区间端点交换。**绝不把两台仪器的局部坐标直接对齐。**
  例：`m2`（S，flip，length 12）本地 `[6,8)` → 实体 `[4,6)`，与 `m1`
  本地 `[4,6)` 的 low 饱和段是同一片同一段；而控制项 `m2` 本地 `[4,6)`
  → 实体 `[6,8)`，不得与 `[4,6)` 相交。
- **量界**：厚度带是闭区间。`sat` 报告（payload 为 low 上界 6）表示真实值
  `≥ 6`，只有一侧量界；`band [a,b]` 给出闭合厚度带。
- **相交条件**：只有两条（或多条）观测对应**同一条 strip、同一严格相等的实体段**、
  且夹装有效（mount 存在、局部段在量程内、换算后在条宽内）与参考条件有效时，
  才把厚度量界取交集。端点相接/部分重叠/坐标换算后不同段的观测一律不相交。
- **收紧判断**：逐条比较“含该观测的交集”与“去掉该观测的交集”。
  - 浓段 `S[4,6)`：`low sat ≥6` 与 `high band [8,9]` 相交得 `[8,9]`，
    high 把单侧界收敛成闭合带，**真收紧**（并与饱和事实一致：真值超过 low 上界 6）。
  - 薄段 `S[0,3)`：`low band [2,3]` 已闭合；`high band [0,5]` 带宽 5、
    噪声偏大，交集仍是 `[2,3]`，**high 不收紧**；薄段按定宽规格（`need`）办理。
- **批位约定**：`orders.<项目>` 中 `need` 是该批位的实体切段要求（定宽段，
  请求必须覆盖它），`allow` 是该项目的谱段/台架允许范围（用于批位归属与补测
   targeting）；`leaveContiguous` 是 archive 式**原样连续保留**约定。
  对明确越界/冲突的抽取（如 `[7,10)` 侵入 `archive [8,12)` 的 `[8,10)`，
  且不覆盖 X 的 `need [4,6)`）拒绝并暂停该批位；彼此独立的薄段（Y `[0,3)`）
  不受影响、继续办理。
- **实物台账**：`askCut` 只是安排（`planned`），不是实物；只有 `cutActual`
  才从原条有损切下独立实体段（`pieceId`）。同一截重复上报（同 strip+同段，
  或同 pieceId）一律拒绝（`duplicate-cut` / `duplicate-piece-id`），
  不能按测头局部坐标把同一截重分一次。`move` 只改变实体段所在夹装，
  不改变其原条坐标与归属；`take` 是领用。
- **留样约定兑现**：`leaveContiguous`/`reserveIntact` 是连续硬约束，
  任何实切或批准的划样与其相交即拦截；不能用断成小块的等长碎片抵充。
  工具审计每条保留段是否完整、是否仍被现存条体覆盖，并核对每个 `need`
  是“已实收 / 已切待领 / 仍可切 / 实物不足”。
- **出样闸门**：`take`/领用要求同时满足：存在该实体段、项目约定条带一致、
  **本次运行新签发且状态 `issued` 的证明**覆盖同一截、该段尚未被领用。
  证明只对同段有效观测相交出的闭合量界签发；单侧界/矛盾/无观测分别为
  `one-sided`/`conflict`/`unproven`，并给出 `supplement-required` 待办。
  下游只能凭新证明 + 实收实体段领用；只有划样安排的项目（如案例中的 X）
  即使证据已闭合也不能出样。
- **留痕与续办**：所有操作（含被拒的 controls）进入 append-only 日志；
  上一次实际抽取永久在账。实切后若仍不足以签全炉，未受影响批位继续办理。

## 本地运行

使用 Node.js 22（仓库锁定零外部依赖）：

```sh
npm ci --ignore-scripts --no-audit --no-fund   # 本仓库无第三方依赖
node inspect-inputs.mjs                         # 资料入口检查（文件/字节数/JSON 外层）
npm test                                        # node --test：资料检查 + 领域测试 33 项
```

工具命令（`witness-bench` 也可用 `node witness-bench.mjs` 直接调用）：

```sh
# 全流程：复核 + 划样 + 实切 + 出样，stdout 输出完整 JSON 报告
node witness-bench.mjs run inputs/case.json

# 中文质检员结论（不传命令时默认 run 内置 inputs/case.json）
node witness-bench.mjs --text
npm run bench:text

# 写出五件产物到 out/
npm run bench
#   out/report.json          完整结构化报告
#   out/ledger.json          实体台账 + 留样审计
#   out/certificates.json    新生成证明/批位证明状态
#   out/releases.json        出样/领用单
#   out/decision.md          中文复核与出样结论单

# 只看证据复核（JSON：review + controls）
node witness-bench.mjs review inputs/case.json --text

# 一次补测的前向评估：这条观测换算到哪一段、能否闭合、能证明哪个批位
node witness-bench.mjs supplement inputs/case.json \
  --proposal '["high","m2",[6,8],"band",[8,9]]'
# 翻向陷阱：同样的 high 带但本地 [4,6] → 实体 [6,8]，不能证明 X 的 [4,6]
node witness-bench.mjs supplement inputs/case.json \
  --proposal '["high","m2",[4,6],"band",[8,9]]'

node witness-bench.mjs help
```

`run`/`review`/`supplement` 的第一个位置参数可以是 `case.json` 文件，
也可以是包含 `case.json` 的资料目录；缺省用内置 `inputs/case.json`。
业务拦截是正常结论，命令仍退出 0；只有资料/用法错误退出 1 并在 stderr
给出文件名与原因。

### 内置案例的关键结论（与 `out/decision.md` 一致）

| 事项 | 结论 | 稳定 code / 号 |
| --- | --- | --- |
| X 批位 `S[4,6)` | low 饱和 `≥6` + high@m2 翻向 `[8,9]` 相交 → `[8,9]`，签发证明 | `CERT-S-4-6-X` |
| Y 批位 `S[0,3)` | low `[2,3]` 闭合；high `[0,5]` 不收紧，签发证明 | `CERT-S-0-3-Y` |
| Y 实切/领用 | `cutActual S[0,3] → piece3`，`take piece3→Y` 凭证明出样 | `REL-piece3-Y` |
| X 请求 `[4,7]` | 覆盖 `need[4,6]`、在 `allow[0,7]` 内、无实物/存档冲突 → 批准划样（仅安排） | `plan-approved` / state `planned` |
| X 请求 `[7,10]` | 侵入 archive `[8,12)`（重叠 `[8,10)`）且不覆盖 need → 拒绝并暂停 | `overlaps-reservation` + `does-not-cover-need` |
| Y 请求 `[0,3]` | 与 piece3 同截且已实收 → 对账为已完成，不重复切分 | state `completed` |
| 控制项 wrongMount | 换算到 `S[6,8)`，与官方 `[4,6]` 簇不同段，不相交 | `observation-mapped` / `matchesOfficialSegment:false` |
| 控制项 duplicate | 与首次实切同截 → 拒绝 | `duplicate-cut` |
| 控制项 conflictBypassAttempt | `[7,10]→Y` 改派绕过，被同一存档闸门拦截 | `overlaps-reservation` |
| 留样审计 | `S` 切走 `[0,3)` 后现存 `[3,12)`；archive `[8,12)` 完整连续；充足 | `retention.sufficient=true` |
| X 后续 | 证明已在但无实切实体段 → 待办 `cut-and-release`，实切登记后才能出样 | — |

## 接入新的合成见证条 / 强弱测头 / 批位约定

复制 `inputs/case.json` 的外层结构造一个新文件传给 `run <file>` 即可，
字段全部数据驱动，也支持对象形式的观测与事件：

```jsonc
{
  "strips": { "U": { "width": [0, 10], "zones": { "thin": [0,3], "dense": [3,7], "end": [7,10] } } },
  "mounts": {
    "n1": { "strip": "U", "flip": false, "length": 10 },
    "n2": { "strip": "U", "flip": true,  "length": 10 }
  },
  // 可选：声明强弱测头角色与量程；不提供时按 probe id（low/high/弱/强…）与 sat 上界推断
  "probes": { "low":  { "role": "weak",  "range": [0, 5] },
              "high": { "role": "strong", "range": [0, 12] } },
  "reports": [
    ["low",  "n1", [2, 4], "sat", 5],          // 饱和：真实值 >= 5（单侧界）
    ["high", "n2", [6, 8], "band", [6, 7]]     // 翻向本地[6,8] → 实体[2,4]，相交闭合
  ],
  "history": [ ["reserveIntact", "U", [7, 10], "archU"] ],
  "orders": {
    "Z":    { "strip": "U", "allow": [0, 7],  "need": [2, 4] },
    "archU":{ "strip": "U", "leaveContiguous": [7, 10] },
    // 可选厚度验收：{ "min": 0, "max": 7 }，证明会给 pass/fail/indeterminate
    "W":    { "strip": "U", "allow": [0, 3], "need": [0, 2], "thicknessSpec": { "min": 1, "max": 3 } }
  },
  "inputs": {
    "requests": [ ["askCut", "U", [2, 4], "Z"] ],
    "actual":  ["cutActual", "U", [2, 4], "pieceZ"],   // 单个元组或元组数组均可
    "moves":   [ ["move", "pieceZ", "n2"] ],           // 可选：抽段贴到另一台
    "pickup":  ["take", "pieceZ", "Z"]
  },
  "controls": { "anyAdversarialOrBoundary": ["askCut", "U", [7, 10], "Z"] }
}
```

事件字段既接受单个五元组/四元组，也接受事件数组；`controls` 是
`{名称: 操作或观测}` 的映射，逐项走同一处理器并在报告 `controls[]` 中
给出 `outcome/code/message`。

## 库 API

```js
import { processCase, evaluateSupplement, BenchSession, analyzeReports } from './witness-bench.mjs';

const report = processCase(caseObject);   // 全流程 + 中文结论数据（JSON 安全）
console.log(report.qcConclusion.summaryLines);

// 前向评估一条补测
const sup = evaluateSupplement(caseObject, ['high', 'm2', [6, 8], 'band', [8, 9]]);
sup.canProve;        // 是否能闭合并精确对应某个 order.need
sup.targets;         // 命中的批位约定（need-exact / need-overlap / allow-span / archive）

// 有状态地“实办”每一步（适合协作服务/脚本编排）
const session = new BenchSession(caseObject);
session.data.reports.forEach((r, i) => session.ingestReport(r, { index: i }));
const review = session.review();
session.applyHistory();
session.issueCertificates(review);
session.applyAskCut(['askCut', 'S', [4, 7], 'X']);   // 划样决策（不改实物）
session.applyCut(['cutActual', 'S', [4, 7], 'pieceX']); // 实切登记
session.applyTake(['take', 'pieceX', 'X']);           // 凭证明+实收段出样
session.snapshotLedger();
```

主要导出：区间/坐标工具（`iv`、`normInterval`、`mapLocalToEntity`、
`mapEntityToLocal`、`intersectIntervals`、`fuseConstraints`、`formatThickness`
等）、`analyzeReports`、`processCase`、`evaluateSupplement`、
`BenchSession`、`auditRetention`、`renderTextReport`、`renderMarkdownReport`、
`BenchError`（带稳定 `code`）。`index.mjs` 是同一 API 的库入口。

## 测试

`witness-bench.test.mjs`（随 `npm test` 自动发现）覆盖：翻向坐标陷阱、
半开端点、饱和单侧界与高量程收紧/不收紧、同段相交规则、内置案例全部
批位/台账/控制项结论、重复实切与无证明领用闸门、存档破裂审计、
全新案例端到端（含“缺补测时 Z 仅单侧界、一次翻向补测证明 Z”）、
厚度规格判定与 CLI 子进程。原有 `inspect-inputs.test.mjs` 保持通过。

## 目录

```
witness-bench.mjs        CLI + 对外 API 总入口（也可 import）
index.mjs                库入口（re-export）
lib/intervals.mjs        区间/坐标换算/厚度量界
lib/evidence.mjs         资料归一化、观测校验、聚段、相交与收紧分析
lib/session.mjs          BenchSession 状态机、划样/实切/移台/领用、证明、审计、编排
lib/render.mjs           中文文本与 Markdown 结论渲染
inspect-inputs.mjs       既有资料检查入口（保留）
inputs/case.json         合成见证条案例（只读资料）
out/                     npm run bench 生成的报告与出样单（产物）
```
