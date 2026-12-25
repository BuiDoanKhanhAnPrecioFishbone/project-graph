#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { createLocalEngine } from './engine-local.mjs';
import { matchesGlob, readGraphConfig } from './config.mjs';
import { detectStacks } from './init.mjs';
import { buildProjectGraph } from './graph.mjs';
import { callersTree } from './callers.mjs';
import { runPlugins } from './plugins.mjs';
import { projectIdFor, readHubSolutions, appendHubLog, sameSolution } from './hub.mjs';
import {
  jaccard, planAnchors, planHash, planStep, readPlan, selectedPlanSteps,
} from './plan.mjs';

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`);
  return result.stdout.trim();
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function anchorFor(symbol) {
  return symbol.kind === 'Route'
    ? `${String(symbol.method ?? 'GET').toUpperCase()} ${symbol.name}`
    : `${symbol.filePath}#${symbol.className ? `${symbol.className}.` : ''}${symbol.name}`;
}

function symbolMap(symbols) {
  return new Map(symbols.map((symbol) => [anchorFor(symbol), symbol]));
}

function stepFiles(step) {
  return [...new Set([
    ...(step.delta?.add ?? []),
    ...(step.delta?.modify ?? []),
    ...(step.delta?.remove ?? []),
    ...(step.reuse ?? []),
  ].map((anchor) => anchor.split('#', 1)[0].replace(/^[A-Z]+\\s+/, '')))];
}

function solutionSourcePath(root, configuredPath) {
  const expanded = String(configuredPath).startsWith('~')
    ? join(homedir(), String(configuredPath).slice(1))
    : configuredPath;
  return resolve(root, expanded);
}

function solutionSourceLabel(solution, sourceDir, ownDir, config) {
  return solution.source ?? (sourceDir === ownDir
    ? config.repo ?? basename(resolve(ownDir, '..', '..'))
    : basename(resolve(sourceDir, '..', '..')));
}

function solutionTokens(value) {
  return String(value ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .match(/[a-z0-9]+/g) ?? [];
}

function hasTokenSequence(tokens, needle) {
  if (!needle.length || needle.length > tokens.length) return false;
  for (let index = 0; index <= tokens.length - needle.length; index += 1) {
    if (needle.every((token, offset) => tokens[index + offset] === token)) return true;
  }
  return false;
}

function readSolutions(root, config) {
  const ownDir = resolve(root, '.graph', 'solutions');
  const sources = [{ dir: ownDir, own: true }];
  const warnings = [];
  const seen = new Set([ownDir]);
  for (const configuredPath of config.solutionSources ?? []) {
    const dir = solutionSourcePath(root, configuredPath);
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (!existsSync(dir)) {
      warnings.push(`solution source missing: ${configuredPath}`);
      continue;
    }
    sources.push({ dir, own: false });
  }
  const solutions = [];
  const projectId = projectIdFor(root);
  for (const { dir, own } of sources) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith('.json')) continue;
      const solution = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      solutions.push({
        ...solution,
        source: solution.source ?? (own ? projectId : undefined),
        _own: own,
        _sourceDir: dir,
        _source: solutionSourceLabel(solution, dir, ownDir, config),
      });
    }
  }
  if (config.hub !== false) {
    for (const solution of readHubSolutions()) {
      solutions.push({ ...solution, _own: false, _hub: true, _sourceDir: null, _source: solution.source ?? 'hub' });
    }
  }
  const unique = [];
  for (const solution of solutions) {
    if (unique.some((existing) => sameSolution(existing, solution))) continue;
    unique.push(solution);
  }
  return { solutions: unique, warnings };
}

function matchSolutions(root, config, plan, step, anchors, plannedSet, stepPathList) {
  const { solutions: available, warnings } = readSolutions(root, config);
  const projectStacks = new Set(
    (config.stacks ?? detectStacks(root).stacks.map((stack) => stack.id)).map((stack) => String(stack).toLowerCase()),
  );
  const textTokens = solutionTokens([plan.goal, step.goal, step.description, step.text].filter(Boolean).join(' '));
  const anchorTokens = solutionTokens(anchors.join(' '));
  const matches = [];
  for (const solution of available) {
    const keywords = [...new Set((solution.keywords ?? [])
      .map((keyword) => String(keyword).trim())
      .filter(Boolean))];
    const keywordTokens = new Map(keywords.map((keyword) => [keyword, solutionTokens(keyword)]));
    const textKeywordMatches = keywords.filter((keyword) =>
      hasTokenSequence(textTokens, keywordTokens.get(keyword)));
    const anchorKeywordMatches = keywords.filter((keyword) =>
      hasTokenSequence(anchorTokens, keywordTokens.get(keyword)));
    const keywordMatches = [...new Set([...textKeywordMatches, ...anchorKeywordMatches])];
    const stackMatches = [...new Set((solution.stacks ?? [])
      .map((stack) => String(stack).trim())
      .filter((stack) => projectStacks.has(stack.toLowerCase())))];
    const anchorMatches = solution._own
      ? (solution.anchors ?? []).filter((anchor) =>
        plannedSet.has(anchor) || stepPathList.includes(anchor.split('#', 1)[0]))
      : [];
    if (!textKeywordMatches.length && anchorKeywordMatches.length < 2 && !anchorMatches.length) continue;
    const matched = [
      ...keywordMatches,
      ...stackMatches.map((stack) => `stack:${stack}`),
      ...anchorMatches.map((anchor) => `anchor:${anchor}`),
    ];
    const score = keywordMatches.length * 10 + stackMatches.length * 5 + anchorMatches.length * 20;
    const { _own, _hub, _sourceDir, _source, ...record } = solution;
    matches.push({
      ...record,
      approach: record.approach ?? '',
      keywords: record.keywords ?? [],
      stacks: record.stacks ?? [],
      anchors: record.anchors ?? [],
      evidence: record.evidence ?? [],
      status: record.status ?? 'candidate',
      source: _source,
      matched,
      score,
    });
  }
  matches.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
  return { solutions: matches, warnings };
}

function syntheticDiff(symbols, step) {
  const byAnchor = symbolMap(symbols);
  const files = new Map();
  for (const anchor of [...(step.delta?.modify ?? []), ...(step.delta?.remove ?? [])]) {
    const symbol = byAnchor.get(anchor);
    if (!symbol?.filePath) continue;
    const existing = files.get(symbol.filePath) ?? {
      path: symbol.filePath, added: [], deleted: [], newFile: false, removed: false,
    };
    existing.added.push([symbol.startLine, symbol.endLine]);
    existing.deleted.push([symbol.startLine, symbol.endLine]);
    files.set(symbol.filePath, existing);
  }
  return {
    files,
    changedFiles: [...files.keys()],
    removedFiles: [],
  };
}

function actualAnchorList(result) {
  return [...(result.surface ?? []), ...(result.internal ?? [])].map((node) => node.anchor);
}

function prediction(planned, actual, matches = (left, right) => left === right) {
  const expected = new Set(planned ?? []);
  const observed = new Set(actual ?? []);
  return {
    hit: [...expected].filter((item) => [...observed].some(candidate => matches(candidate, item))),
    missed: [...expected].filter((item) => ![...observed].some(candidate => matches(candidate, item))),
    extra: [...observed].filter((item) => ![...expected].some(candidate => matches(candidate, item))),
  };
}

// Why an add or modify anchor can never match a check node, or null. Test files are not graph nodes, and a file whose
// extension is not a code extension is never indexed. Route anchors ("GET /x") are not files and are not checked here.
export function unresolvableReason(anchor, config = {}) {
  if (/^[A-Za-z]+\s+/.test(anchor)) return null;
  const file = anchor.split('#', 1)[0];
  if (matchesGlob(file, config.testGlobs ?? [])) return 'test file, not a graph node';
  const extension = extname(file);
  if (!(config.codeExtensions ?? []).includes(extension)) {
    return `${extension || 'no extension'} is not a code extension`;
  }
  return null;
}

export async function impact(root, id, stepNumber, json = false, base = 'HEAD', rebase = false) {
  const started = Date.now();
  const plan = readPlan(root, id);
  const step = planStep(plan, stepNumber ?? plan.steps?.[0]?.n);
  const impactPath = join(root, '.graph', 'plans', id, 'impact.json');
  let previous = null;
  if (existsSync(impactPath)) {
    try { previous = JSON.parse(readFileSync(impactPath, 'utf8')); } catch { previous = null; }
  }
  const previousStep = previous?.step != null && Number(previous.step) === Number(step.n);
  const baseKept = previousStep && !rebase && previous.base;
  if (baseKept) base = previous.base;
  const config = readGraphConfig(root);
  const engine = createLocalEngine({ root, config });
  const symbols = await engine.allSymbols({ snapshot: true });
  const byAnchor = symbolMap(symbols);
  const anchors = planAnchors(plan, step.n);
  const violations = [];
  for (const anchor of [...anchors.modify, ...anchors.remove, ...anchors.reuse]) {
    if (!(await engine.resolveAnchor(anchor)).resolved) violations.push(`unresolved anchor: ${anchor}`);
  }
  for (const anchor of anchors.add) {
    if ((await engine.resolveAnchor(anchor)).resolved) violations.push(`add anchor already exists: ${anchor}`);
  }
  const graph = await engine.projectGraph();
  const callers = {};
  const plannedSet = new Set([...anchors.add, ...anchors.modify, ...anchors.remove]);
  for (const anchor of [...anchors.modify, ...anchors.remove]) {
    const tree = callersTree(graph, anchor, 2, Number.MAX_SAFE_INTEGER);
    tree.sort((left, right) => {
      const planned = Number(plannedSet.has(right.anchor)) - Number(plannedSet.has(left.anchor));
      if (planned) return planned;
      const leftTest = matchesGlob(left.anchor.split('#', 1)[0], config.testGlobs ?? []);
      const rightTest = matchesGlob(right.anchor.split('#', 1)[0], config.testGlobs ?? []);
      return Number(leftTest) - Number(rightTest);
    });
    const testCount = tree.filter((item) =>
      matchesGlob(item.anchor.split('#', 1)[0], config.testGlobs ?? [])).length;
    callers[anchor] = {
      count: tree.length, prodCount: tree.length - testCount, testCount, anchors: tree.slice(0, 5),
    };
  }
  const twinData = existsSync(join(root, '.graph', 'twins.json'))
    ? JSON.parse(readFileSync(join(root, '.graph', 'twins.json'), 'utf8')) : { groups: [] };
  const twins = [];
  const warnings = [];
  for (const anchor of [...anchors.add, ...anchors.modify]) {
    const reason = unresolvableReason(anchor, config);
    if (reason) warnings.push(`anchor can never resolve: ${anchor} (${reason})`);
  }
  for (const group of twinData.groups ?? []) {
    const changed = (group.members ?? []).filter((anchor) => plannedSet.has(anchor));
    if (!changed.length) continue;
    twins.push({ id: group.id, policy: group.policy, members: group.members ?? [] });
    if (group.policy === 'keep-in-sync') {
      for (const anchor of changed) {
        const missing = (group.members ?? []).filter((member) => !plannedSet.has(member));
        if (missing.length) warnings.push(`twin ${group.id}: plan modifies ${anchor} but not ${missing[0]}`);
      }
    }
  }
  const diff = syntheticDiff(symbols, step);
  const changedSymbols = [...(step.delta?.modify ?? []), ...(step.delta?.remove ?? [])]
    .map((anchor) => byAnchor.get(anchor)).filter(Boolean);
  const reports = await runPlugins({
    root, base, diff, changed: diff.changedFiles, changedSymbols, config, plan, step: step.n,
  });
  const flows = reports.flatMap((report) => report.flowsTouched ?? []);
  const flowLines = reports.flatMap((report) => report.flowsTouched?.length
    ? [`flows: ${report.flowsTouched.map((flow) => flow.id).join(', ')}`] : ['flows: none']);
  const similar = [];
  for (const anchor of anchors.add) {
    const name = anchor.split('#').at(-1)?.split('.').at(-1) ?? anchor;
    const file = anchor.split('#', 1)[0].replace(/^[A-Z]+\\s+/, '');
    const qualified = anchor.split('#').at(-1) ?? '';
    const expectedKinds = anchor.match(/^[A-Z]+\\s+/)
      ? new Set(['Route'])
      : qualified.includes('.')
        ? new Set(['Method', 'Function'])
        : file.endsWith('.ts') || file.endsWith('.tsx') || file.endsWith('.js') || file.endsWith('.mjs')
          ? new Set(['Function', 'Class', 'Interface'])
          : new Set(['Class', 'Method']);
    const candidates = symbols
      .filter((symbol) => !config.testGlobs?.some((glob) => glob.includes('test') && symbol.filePath.includes('test')))
      .filter((symbol) => expectedKinds.has(symbol.kind))
      .map((symbol) => ({ symbol, score: jaccard(name, symbol.name) }))
      .filter((item) => item.score >= 0.5)
      .sort((left, right) => right.score - left.score || anchorFor(left.symbol).localeCompare(anchorFor(right.symbol)))
      .slice(0, 3);
    similar.push(...candidates.map((item) => ({
      anchor, similar: anchorFor(item.symbol), score: Number(item.score.toFixed(2)),
    })));
  }
  const solutionResult = matchSolutions(root, config, plan, step, [
    ...anchors.add, ...anchors.modify, ...anchors.remove, ...anchors.reuse,
  ], plannedSet, stepFiles(step));
  const solutions = solutionResult.solutions;
  warnings.push(...solutionResult.warnings);
  const resolvedBase = git(root, ['rev-parse', base]) || base;
  const baseLine = baseKept
    ? `base kept ${resolvedBase.slice(0, 7)} (use --rebase to move it)`
    : rebase
      ? `base rebased to ${resolvedBase.slice(0, 7)}`
      : null;
  const result = {
    id, step: step.n, goal: plan.goal, base: resolvedBase, head: git(root, ['rev-parse', 'HEAD']),
    planHash: planHash(plan), anchors, callers, twins, flows, flowLines, similar, solutions,
    warnings, violations,
    lines: [
      `plan ${id} step ${step.n}: ${plan.goal ?? ''}`,
      ...(baseLine ? [baseLine] : []),
      ...[...anchors.modify, ...anchors.remove].map((anchor) =>
        (() => {
          const item = callers[anchor] ?? {};
          const items = item.anchors ?? [];
          return `modify/remove ${anchor} (callers ${item.count ?? 0}: ${item.prodCount ?? 0} prod, ${item.testCount ?? 0} test: ${items.map((caller) => caller.anchor).join(', ') || 'none'})`;
        })()),
      ...twins.map((group) => `twin ${group.id}: ${group.policy}`),
      ...similar.map((item) => `similar: ${item.similar} (name ${item.score.toFixed(2)})`),
      ...flowLines,
      ...solutions.slice(0, 3).map((solution) =>
        `solution ${solution.id} (${solution.source}): ${solution.title} · matched: ${solution.matched.join(', ')} · ${solution.status}`),
      ...warnings.map((warning) => `! ${warning}`),
      ...violations.map((violation) => `! ${violation}`),
    ],
    exitCode: violations.length ? 3 : warnings.length ? 1 : 0,
  };
  const logResult = appendHubLog({
    project: projectIdFor(root),
    cmd: 'plan impact',
    plan: id,
    step: step.n,
    exit: result.exitCode,
    ms: Date.now() - started,
    counts: { violations: violations.length, warnings: warnings.length },
  }, { root });
  if (!logResult.ok) {
    result.warnings.push(logResult.warning);
    result.lines.push(`! ${logResult.warning}`);
  }
  const record = { ...result, time: new Date().toISOString() };
  writeJson(join(root, '.graph', 'plans', id, 'impact.json'), record);
  process.stdout.write(json ? `${JSON.stringify(record, null, 2)}\n` : `${record.lines.join('\n')}\nexit ${record.exitCode}\n`);
  return record.exitCode;
}

export async function planMain(argv = process.argv.slice(2)) {
  const [action, ...args] = argv;
  const rootIndex = args.indexOf('--root');
  const root = rootIndex >= 0 ? args[rootIndex + 1] : process.cwd();
  if (action === 'new') {
    const id = args[0];
    const goalIndex = args.indexOf('--goal');
    const goal = goalIndex >= 0 ? args[goalIndex + 1] : '';
    const path = join(root, '.graph', 'plans', id, 'plan.json');
    if (existsSync(path)) throw new Error(`Plan already exists: ${id}`);
    writeJson(path, { id, goal, steps: [{ n: 1, delta: { add: [], modify: [], remove: [] }, reuse: [] }] });
    process.stdout.write(`plan ${id} created\n`);
    return 0;
  }
  if (action === 'impact') {
    const id = args[0];
    const stepIndex = args.indexOf('--step');
    const json = args.includes('--json');
    const baseIndex = args.indexOf('--base');
    return impact(root, id, stepIndex >= 0 ? Number(args[stepIndex + 1]) : null, json,
      baseIndex >= 0 ? args[baseIndex + 1] : 'HEAD', args.includes('--rebase'));
  }
  if (action === 'use') {
    const out = join(root, '.graph', 'out', 'active-plan.json');
    if (args[0] === '--clear') {
      if (existsSync(out)) rmSync(out);
      process.stdout.write('active plan cleared\n');
      return 0;
    }
    const id = args[0];
    const stepIndex = args.indexOf('--step');
    const step = stepIndex >= 0 ? Number(args[stepIndex + 1]) : 1;
    readPlan(root, id);
    writeJson(out, { id, step });
    process.stdout.write(`active plan ${id} step ${step}\n`);
    return 0;
  }
  throw new Error(`Unknown plan action ${action}`);
}

export { actualAnchorList, git, prediction, syntheticDiff };
