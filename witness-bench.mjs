#!/usr/bin/env node
// witness-bench：本地合成测台协作与出样工具（Node.js 22，零外部依赖）。
//
// 用法：
//   node witness-bench.mjs [run] [case路径|资料目录] [--out 目录] [--text]
//   node witness-bench.mjs review [case路径] [--text]
//   node witness-bench.mjs supplement [case路径] --proposal '<JSON 观测五元组/对象>'
//   node witness-bench.mjs supplement [case路径] --proposal-file proposal.json
//   node witness-bench.mjs help
//
// 不带命令时等价于 run 内置 inputs/case.json；stdout 默认输出 JSON 报告。
import { readFile, writeFile, mkdir, stat, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join, basename, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export * from './lib/intervals.mjs';
export * from './lib/evidence.mjs';
export {
  BenchSession,
  processCase,
  evaluateSupplement,
  auditRetention,
  evaluateConformance,
  parseAskCut,
  parseCutActual,
  parseMove,
  parseTake,
} from './lib/session.mjs';
export { renderTextReport, renderMarkdownReport } from './lib/render.mjs';
import { processCase, evaluateSupplement } from './lib/session.mjs';
import { renderTextReport, renderMarkdownReport } from './lib/render.mjs';
import { inspectInputs } from './inspect-inputs.mjs';

const moduleDir = dirname(fileURLToPath(import.meta.url));
const bundledCase = join(moduleDir, 'inputs', 'case.json');

export const HELP = `witness-bench — 镀层见证条饱和拆量与样片实耗工具

命令:
  run [case] [--out DIR] [--text]   全流程复核/划样/实切/出样，输出 JSON（默认）或中文文本；
                                    给 --out 时另写 report.json、ledger.json、certificates.json、
                                    releases.json、decision.md
  review [case] [--text]           只做观测坐标换算与证据相交/收紧复核
  supplement [case] --proposal JSON 评估一条拟新增补测可证明哪些批位
      --proposal-file FILE         从文件读取补测观测（五元组或对象 JSON）
  inspect [dir]                    复用资料入口检查器（文件清单/字节数）
  help                             显示本帮助

case 路径可以是 case.json 文件，也可以是包含 case.json 的资料目录；缺省用内置 inputs/case.json。
所有业务结论都在 JSON 中带稳定 code；被拦截是正常业务结果，命令仍以 0 退出，
只有资料/用法错误才以 1 退出。
`;

/** 把用户给的路径解析为 case.json 文件：文件直接用；目录优先 case.json。 */
export async function resolveCasePath(input) {
  const p = resolve(input ?? bundledCase);
  const st = await stat(p).catch(() => null);
  if (!st) throw new Error(`资料路径不存在：${p}`);
  if (st.isFile()) return p;
  const candidate = join(p, 'case.json');
  if (existsSync(candidate)) return candidate;
  const files = await readdir(p);
  const json = files.find((f) => f.endsWith('.json'));
  if (json) return join(p, json);
  throw new Error(`目录中没有 case.json 或任何 JSON 资料：${p}`);
}

export async function loadCase(pathOrObject) {
  if (pathOrObject && typeof pathOrObject === 'object') return pathOrObject;
  const file = await resolveCasePath(pathOrObject);
  const text = await readFile(file, 'utf8');
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`${basename(file)}：JSON 解析失败：${e.message}`);
  }
  if (data === null || Array.isArray(data) || typeof data !== 'object') {
    throw new Error(`${basename(file)}：JSON 资料应为对象`);
  }
  data.source = file;
  return data;
}

function parseCliArgs(argv) {
  const args = [...argv];
  let command = 'run';
  if (args.length && !args[0].startsWith('-')) command = args.shift();
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith('--')) {
      const body = a.slice(2);
      const eq = body.indexOf('=');
      const key = eq >= 0 ? body.slice(0, eq) : body;
      const inline = eq >= 0 ? body.slice(eq + 1) : null;
      if (inline !== null) flags[key] = inline;
      else if (i + 1 < args.length && !args[i + 1].startsWith('--')) flags[key] = args[++i];
      else flags[key] = true;
    } else if (a.startsWith('-') && a.length > 1) {
      flags[a.slice(1)] = true;
    } else {
      positional.push(a);
    }
  }
  return { command, flags, positional };
}

export async function writeArtifacts(outDir, report) {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  await writeFile(
    join(outDir, 'ledger.json'),
    JSON.stringify({ ledger: report.ledger, retention: report.retention }, null, 2) + '\n',
    'utf8',
  );
  await writeFile(
    join(outDir, 'certificates.json'),
    JSON.stringify({ certificates: report.certificates, orderProofs: report.orderProofs }, null, 2) + '\n',
    'utf8',
  );
  await writeFile(join(outDir, 'releases.json'), JSON.stringify({ releases: report.releases }, null, 2) + '\n', 'utf8');
  await writeFile(join(outDir, 'decision.md'), renderMarkdownReport(report) + '\n', 'utf8');
  return ['report.json', 'ledger.json', 'certificates.json', 'releases.json', 'decision.md'];
}

export async function main(argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr) {
  let { command, flags, positional } = parseCliArgs(argv);

  if (flags.help || flags.h) {
    stdout.write(HELP);
    return 0;
  }

  // 允许直接把 case 路径当作第一个参数：node witness-bench.mjs inputs/case.json --out out
  const KNOWN_COMMANDS = new Set(['run', 'bench', 'review', 'supplement', 'inspect', 'help']);
  if (!KNOWN_COMMANDS.has(command)) {
    positional = [command, ...positional];
    command = 'run';
  }
  if (command === 'help') {
    stdout.write(HELP);
    return 0;
  }

  try {
    if (command === 'inspect') {
      const dir = positional[0] ?? join(moduleDir, 'inputs');
      const files = await inspectInputs(dir);
      stdout.write(JSON.stringify({ files }, null, 2) + '\n');
      return 0;
    }

    const casePath = positional[0] ?? (flags.case ?? bundledCase);

    if (command === 'review') {
      const data = await loadCase(casePath);
      const report = processCase(data);
      if (flags.text || flags.t) stdout.write(renderTextReport(report) + '\n');
      else stdout.write(JSON.stringify({ review: report.review, controls: report.controls }, null, 2) + '\n');
      return 0;
    }

    if (command === 'supplement') {
      const data = await loadCase(casePath);
      let proposal;
      if (flags['proposal-file']) {
        proposal = JSON.parse(await readFile(resolve(flags['proposal-file']), 'utf8'));
      } else if (flags.proposal) {
        proposal = JSON.parse(flags.proposal);
      } else {
        throw new Error('supplement 需要 --proposal \'<JSON>\' 或 --proposal-file <path>');
      }
      const result = evaluateSupplement(data, proposal);
      stdout.write(JSON.stringify(result, null, 2) + '\n');
      return 0;
    }

    if (command === 'run' || command === 'bench') {
      const data = await loadCase(casePath);
      const report = processCase(data);
      if (flags.out) {
        const written = await writeArtifacts(resolve(flags.out), report);
        if (flags.text || flags.t) stdout.write(renderTextReport(report) + '\n');
        stdout.write(`\n[witness-bench] 已写出 ${written.join(', ')} → ${resolve(flags.out)}\n`);
      } else if (flags.text || flags.t) {
        stdout.write(renderTextReport(report) + '\n');
      } else {
        stdout.write(JSON.stringify(report, null, 2) + '\n');
      }
      return 0;
    }

    stderr.write(`未知命令：${command}\n\n${HELP}`);
    return 1;
  } catch (e) {
    stderr.write(`witness-bench：${e.message}\n`);
    return 1;
  }
}

// 直接运行时启动 CLI（被 import 时不执行）。
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().then((code) => {
    process.exitCode = code;
  });
}
