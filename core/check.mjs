#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectDiff } from './git-diff.mjs';
import { matchesGlob, readGraphConfig, readJsonIfPresent } from './config.mjs';
import { classifySymbols, surfaceNode } from './delta.mjs';
import { createLocalEngine } from './engine-local.mjs';
import { findDuplicates, formatDuplicate } from './dups.mjs';
import { comparePlan } from './plan.mjs';
import { compareTwins } from './twins.mjs';
import { runPlugins, selectedFlows } from './plugins.mjs';
import { renderSummary } from './report.mjs';
import { baseFor, commitOf, currentBranch, gitRef } from './base.mjs';
import { appendHubLog, projectIdFor } from './hub.mjs';
import { warningRecords } from './warnings.mjs';

// Warnings a check saw and the ones distinct suppressed, as hub records. Kept off the result, so the check's
// own output (--json, exit code) does not change; capture reads it through hubWarningsOf.
const hubWarnings = new WeakMap();

export function hubWarningsOf(result) {
  return hubWarnings.get(result) ?? { dismissed: [] };
}

// Base symbols of the changed code files that have a deleted hunk (new files and test files are skipped). Read once per
// check: classifySymbols attributes deleted lines to symbols with them, and removedSymbolNodes finds the symbols that
// left a kept file. A symbol can only leave a file by deleting its lines, so only these files are read at the base.
export async function deletionBaseSymbols({ adapter, base, diff, config }) {
  const paths = diff.changedFiles.filter((path) => {
    const file = diff.files?.get(path);
    return !file?.newFile && (!file || file.deleted.length > 0) && !matchesGlob(path, config.testGlobs ?? []);
  });
  if (!paths.length || typeof adapter.baseSymbols !== 'function') return { paths: [], symbols: [], sources: new Map() };
  return { paths, ...(await adapter.baseSymbols(paths, base)) };
}

// Symbols deleted from files that still exist: every symbol of a changed code file at the base that has no node with
// the same anchor at the head. They are surface nodes with change 'removed', so a plan's delta.remove anchor can match
// them. Test files and new files are skipped (a new file has no base); removed files keep their File node only.
export async function removedSymbolNodes({ adapter, base, diff, headSymbols, headSource, config, atBase = null }) {
  const deletions = atBase ?? await deletionBaseSymbols({ adapter, base, diff, config });
  if (!deletions.paths.length) return [];
  const pathSet = new Set(deletions.paths);
  const headAnchors = new Set(headSymbols
    .filter((symbol) => pathSet.has(symbol.filePath))
    .map((symbol) => surfaceNode(symbol, headSource, config).anchor));
  const removed = new Map();
  for (const symbol of deletions.symbols) {
    if (!pathSet.has(symbol.filePath)) continue;
    const node = surfaceNode(symbol, deletions.sources, config);
    if (headAnchors.has(node.anchor) || removed.has(node.anchor)) continue;
    removed.set(node.anchor, { ...node, surface: true, change: 'removed' });
  }
  return [...removed.values()];
}


// True when the working tree has a code change against HEAD: a tracked file changed (staged or not) or a new code file.
function workingTreeChangedFromHead(root, config) {
  const diff = collectDiff(root, 'HEAD', config);
  return diff.changedFiles.length > 0 || diff.removedFiles.length > 0;
}

function recordCheck(root, result, options, started, phases = {}, dismissedTexts = []) {
  const counts = {
    violations: result.violations?.length ?? 0,
    warnings: result.warnings?.length ?? 0,
    dismissed: result.dismissed ?? 0,
    surface: result.surface?.length ?? 0,
    notPlanned: (result.planActual ?? []).filter((node) => node.status === 'NOT PLANNED').length,
    plannedNotDone: result.planMissing?.length ?? 0,
  };
  const warned = warningRecords(result.warnings ?? []);
  const dismissed = warningRecords(dismissedTexts);
  hubWarnings.set(result, { dismissed: dismissed.warnings });
  const logged = appendHubLog({
    project: projectIdFor(root),
    cmd: 'check',
    plan: result.planId ?? options.planId ?? null,
    step: result.planStep ?? options.step ?? null,
    branch: currentBranch(root),
    base: commitOf(root, result.base),
    warnings: warned.warnings,
    dismissedIds: dismissed.warnings.map((record) => record.id),
    dismissedWarnings: dismissed.warnings,
    ...(warned.truncated || dismissed.truncated ? { warningsTruncated: true } : {}),
    exit: result.exitCode,
    ms: Date.now() - started,
    phases,
    counts,
  }, { root });
  if (!logged.ok) {
    result.warnings = [...(result.warnings ?? []), logged.warning];
    result.summary = `${result.summary ?? ''}\n  ! ${logged.warning}`;
  }
  return result;
}

export async function runCheck(options = {}) {
  const root = options.root ?? process.cwd();
  const started = Date.now();
  const phaseSeconds = { index: 0, engine: 0, plugins: 0 };
  const phases = {};
  let dismissedTexts = [];
  const finishPhase = (name, phaseStarted) => {
    const ms = Date.now() - phaseStarted;
    phases[name] = ms;
    if (process.env.PG_TIMING === '1') process.stderr.write(`pg timing ${name} ${ms} ms\n`);
    return ms;
  };
  try {
    const config = options.config ?? readGraphConfig(root);
    const baseChoice = baseFor(root, {
      base: options.base ?? null,
      planId: options.planId ?? null,
    });
    const diff = options.diff ?? collectDiff(root, baseChoice.base, config);
    const engine = options.engine ?? config.engine ?? 'local';
    if (engine === 'gitnexus') {
      return {
        base: baseChoice.base,
        baseSource: baseChoice.source,
        surface: [], internal: [], counts: { added: 0, modified: 0 },
        planActual: [], planMissing: [], warnings: [], infos: [], violations: [],
        anchorTotal: 0, anchorResolved: 0, exitCode: 2, engine,
        dismissed: 0,
        error: 'engine gitnexus was removed; use local',
        summary: 'check error: engine gitnexus was removed; use local',
      };
    }
    if (engine !== 'local' && !options.adapter) throw new Error(`unknown engine ${engine}`);
    const adapter = options.adapter ?? createLocalEngine({ root, config });
    let indexSummary = options.indexSummary ?? { files: 0, parsed: 0, cached: 0 };
    if (engine === 'local' && typeof adapter.index === 'function' && !options.noIndex) {
      indexSummary = diff.changedFiles.length === 0 && typeof adapter.cacheSummary === 'function'
        ? await adapter.cacheSummary()
        : await adapter.index(diff.changedFiles, 'partial');
    }
    let indexSeconds = 0;
    if (engine !== 'local' && !options.noIndex) {
      const refreshed = await adapter.refresh();
      indexSeconds = Math.round((refreshed.durationMs ?? 0) / 100) / 10;
    }
    phaseSeconds.index = Math.round(finishPhase('index', started) / 100) / 10;
    const engineStarted = Date.now();
    const symbols = options.symbols ?? await adapter.symbolsInFiles(diff.changedFiles);
    const source = options.source ?? new Map(diff.changedFiles.map((path) => [
      path, existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : '',
    ]));
    const deletions = await deletionBaseSymbols({ adapter, base: baseChoice.base, diff, config });
    const changed = classifySymbols(symbols, diff.files, deletions.symbols);
    const surfaced = changed.map((symbol) => surfaceNode(symbol, source, config));
    const routeHandlers = new Set(surfaced
      .filter((node) => node.kind === 'Route')
      .map((node) => node.handler));
    const surface = [...new Map(surfaced
      .filter((node) => node.surface)
      .filter((node) => !(node.kind === 'Method' && routeHandlers.has(`${node.className}.${node.name}`)))
      .map((node) => [node.anchor, node])).values()];
    const internal = surfaced.filter((node) => !node.surface);
    for (const path of diff.removedFiles) surface.push({ anchor: path, filePath: path, kind: 'File', change: 'removed', surface: true });
    const removedNodes = await removedSymbolNodes({
      adapter, base: baseChoice.base, diff, headSymbols: symbols, headSource: source, config, atBase: deletions,
    });
    for (const node of removedNodes) surface.push(node);
    finishPhase('surface', engineStarted);

    const planStarted = Date.now();
    let activePlan = null;
    if (!options.plan && !options.planId) {
      activePlan = readJsonIfPresent(join(root, '.graph', 'out', 'active-plan.json'), null);
    }
    const effectivePlanId = options.planId ?? activePlan?.id;
    const effectiveStep = options.step ?? activePlan?.step;
    const plan = options.plan ?? (effectivePlanId
      ? JSON.parse(readFileSync(join(root, '.graph', 'plans', effectivePlanId, 'plan.json'), 'utf8'))
      : null);
    const impactRecord = effectivePlanId
      ? readJsonIfPresent(join(root, '.graph', 'plans', effectivePlanId, 'impact.json'), null)
      : null;
    const hasPlannedAdds = (plan?.steps ?? [])
      .filter((item) => effectiveStep == null || Number(item.n) === Number(effectiveStep))
      .some((item) => (item.delta?.add ?? []).length > 0);
    // The guard only means "nothing to check" when the working tree also has no code change against HEAD. Staged,
    // unstaged and untracked code files are changes, so the check goes on and diffs them as usual.
    if (impactRecord?.step != null && Number(impactRecord.step) === Number(effectiveStep) &&
      hasPlannedAdds && impactRecord.base === gitRef(root, 'HEAD') && !workingTreeChangedFromHead(root, config)) {
      const result = {
        base: baseChoice.base,
        baseSource: baseChoice.source,
        planId: effectivePlanId,
        planStep: effectiveStep,
        planActive: Boolean(activePlan && !options.plan && !options.planId),
        engine,
        surface: [],
        internal: [],
        counts: { added: 0, modified: 0 },
        planActual: [],
        planMissing: [],
        warnings: [],
        infos: [],
        violations: ['base is HEAD: nothing to check'],
        plugins: [],
        pluginLines: [],
        indexSeconds: 0,
        indexSummary: { files: 0, parsed: 0, cached: 0 },
        phaseSeconds,
        edges: [],
        durationSeconds: Math.round((Date.now() - started) / 100) / 10,
        anchorTotal: 0,
        anchorResolved: 0,
        exitCode: 3,
        dismissed: 0,
      };
      result.summary = 'base is HEAD: nothing to check';
      if (options.writeOutput !== false) {
        const outDir = join(root, '.graph', 'out');
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, 'check.json'), `${JSON.stringify(result, null, 2)}\n`);
        if (effectivePlanId && effectiveStep != null) {
          writeFileSync(join(outDir, `step-${effectiveStep}.check.json`), `${JSON.stringify(result, null, 2)}\n`);
        }
      }
      finishPhase('report', planStarted);
      return recordCheck(root, result, options, started, phases);
    }
    const planResult = comparePlan(surface, plan, effectiveStep, [...surface, ...internal]);
    finishPhase('plan', planStarted);
    const twinsStarted = Date.now();
    const twins = options.twins ?? readJsonIfPresent(join(root, '.graph', 'twins.json'), { groups: [], distinct: [] });
    const changedAnchors = new Set(surfaced.map((node) => node.anchor));
    const twinResult = await compareTwins(twins, changedAnchors, (anchor) => adapter.resolveAnchor(anchor));
    const twinIdsByAnchor = new Map();
    for (const group of twins.groups ?? []) {
      for (const anchor of group.members ?? []) twinIdsByAnchor.set(anchor, group.id);
    }
    finishPhase('twins', twinsStarted);
    const changedInternalTwins = internal
      .filter((node) => twinIdsByAnchor.has(node.anchor))
      .map((node) => ({ anchor: node.anchor, change: node.change, twinId: twinIdsByAnchor.get(node.anchor) }));
    const selectedSteps = plan
    ? (effectiveStep == null ? (plan.steps ?? []) : (plan.steps ?? []).filter((item) => Number(item.n) === Number(effectiveStep)))
      : [];
    const reuse = [...new Set(selectedSteps.flatMap((item) => item.reuse ?? []))];
    let duplicateItems = [];
    let dismissed = 0;
    const duplicateStarted = Date.now();
    if (changed.some((symbol) => (symbol.kind === 'Function' || symbol.kind === 'Method') && symbol.change === 'added') &&
      typeof adapter.allSymbols === 'function') {
      duplicateItems = findDuplicates(changed, await adapter.allSymbols({ duplicate: true }), config, twins, { reuse });
      dismissed = duplicateItems.dismissed ?? 0;
      dismissedTexts = (duplicateItems.dismissedPairs ?? []).map((pair) => `dup ${pair.newAnchor} ~ ${pair.existingAnchor}`);
      if (engine === 'local' && adapter.indexStats) indexSummary = adapter.indexStats;
    }
    finishPhase('duplicates', duplicateStarted);
    const graphStarted = Date.now();
    const graph = options.graph ?? (changed.some((node) => node.change === 'modified') && typeof adapter.projectGraph === 'function'
      ? await adapter.projectGraph({ focusAnchors: [...new Set([...surface, ...internal].map((node) => node.anchor))] })
      : { edges: [] });
    const completeSymbols = options.allSymbols ?? symbols;
    const completeSource = new Map(source);
    for (const symbol of completeSymbols) {
      if (!completeSource.has(symbol.filePath) && existsSync(join(root, symbol.filePath))) {
        completeSource.set(symbol.filePath, readFileSync(join(root, symbol.filePath), 'utf8'));
      }
    }
    const changedSet = new Set([...surface, ...internal].map((node) => node.anchor));
    for (const anchor of options.changedAnchors ?? []) changedSet.add(anchor);
    const completeSurface = new Set(completeSymbols.map((symbol) => surfaceNode(symbol, completeSource, config))
      .filter((node) => node.surface).map((node) => node.anchor));
    finishPhase('graph', graphStarted);
    const callersStarted = Date.now();
    const isSurfaceCaller = (anchor) => {
      const route = /^([A-Za-z]+)\s+/.test(anchor);
      if (route) return true;
      const [filePath, name] = anchor.split('#');
      if (!filePath || !name || !existsSync(join(root, filePath))) return false;
      const raw = readFileSync(join(root, filePath), 'utf8');
      const member = name.split('.').at(-1);
      if (filePath.endsWith('.cs')) return new RegExp(`\\bpublic\\b[^\\n{;]*\\b${member}\\s*\\(`).test(raw);
      return new RegExp(`\\bexport\\s+(?:async\\s+)?(?:function|const|class|interface|type)\\s+${member}\\b`).test(raw);
    };
    const incoming = new Map();
    for (const edge of graph.edges ?? []) {
      if (edge.kind !== 'CALLS') continue;
      if (!incoming.has(edge.to)) incoming.set(edge.to, []);
      incoming.get(edge.to).push(edge);
    }
    const callerWarnings = [];
    const addCallers = (node) => {
      const edges = (incoming.get(node.anchor) ?? []).slice().sort((a, b) =>
        Number(changedSet.has(b.from)) - Number(changedSet.has(a.from)) || String(a.from).localeCompare(String(b.from)));
      node.callers = [...new Map(edges.map((edge) => [
        edge.from, { anchor: edge.from, status: edge.status, line: edge.line },
      ])).values()];
      if (node.kind !== 'Route' && (!node.surface || node.change === 'modified')) {
        const unchangedSurface = [...new Set(edges.map((edge) => edge.from))]
          .filter((anchor) => !changedSet.has(anchor) && (completeSurface.has(anchor) || isSurfaceCaller(anchor)));
        if (unchangedSurface.length) callerWarnings.push(
          `caller not reviewed: ${node.anchor} is called by ${unchangedSurface.length} unchanged surface nodes`,
        );
      }
    };
    for (const node of [...surface, ...internal]) addCallers(node);
    phaseSeconds.engine = Math.round((Date.now() - engineStarted) / 100) / 10;
    finishPhase('callers', callersStarted);
    const pluginsStarted = Date.now();
    const pluginReports = await runPlugins({
      root,
      base: baseChoice.base,
      diff,
      changed: diff.changedFiles,
      changedSymbols: changed,
      config,
      plan,
      step: effectiveStep,
    });
    phaseSeconds.plugins = Math.round(finishPhase('plugins', pluginsStarted) / 100) / 10;
    const pluginWarnings = pluginReports.flatMap((report) => report.flowWarnings ?? []);
    const pluginInfos = pluginReports.flatMap((report) => report.flowInfos ?? []);
    const pluginLines = pluginReports.flatMap((report) => {
      const flowLine = report.flowsTouched?.length
        ? `flows touched: ${report.flowsTouched.map((flow) => flow.id).join(', ')}`
        : null;
      const timing = `plugin ${report.id}: exit ${report.exitCode} · ${Math.round(report.durationMs / 100) / 10} s`;
      return [...(flowLine ? [flowLine] : []), ...report.lines, timing];
    });
    const pluginViolation = pluginReports.some((report) => report.exitCode === 3);
    const pluginWarning = pluginReports.some((report) => report.exitCode === 1);
    const pluginError = pluginReports.some((report) => report.exitCode === 2);
    const exitCode = twinResult.exitCode === 3 || pluginViolation
      ? 3
      : planResult.exitCode === 1 || twinResult.exitCode === 1 || duplicateItems.length || pluginWarning || callerWarnings.length
        ? 1
        : pluginError ? 2 : 0;
    const reportStarted = Date.now();
    const anchorTotal = (twins.groups ?? []).reduce((n, group) => n + (group.members ?? []).length, 0);
    const anchorResolved = anchorTotal - twinResult.violations.length;
    const result = {
      base: baseChoice.base,
      baseSource: baseChoice.source,
      planId: effectivePlanId,
      planStep: effectiveStep,
      planActive: Boolean(activePlan && !options.plan && !options.planId),
      engine,
      surface,
      internal,
      counts: {
        added: surface.filter((node) => node.change === 'added').length,
        modified: surface.filter((node) => node.change === 'modified').length,
      },
      planActual: planResult.actual,
      planMissing: planResult.plannedMissing,
      changedInternalTwins,
      duplicateItems,
      warnings: [...twinResult.warnings, ...duplicateItems.map(formatDuplicate), ...pluginWarnings, ...callerWarnings],
      infos: [...twinResult.infos, ...pluginInfos],
      violations: twinResult.violations,
      plugins: pluginReports,
      pluginLines,
      indexSeconds,
      indexSummary,
      phaseSeconds,
      edges: (graph.edges ?? []).filter((edge) => changedSet.has(edge.from) || changedSet.has(edge.to)),
      durationSeconds: Math.round((Date.now() - started) / 100) / 10,
      anchorTotal,
      anchorResolved,
      dismissed,
      exitCode,
    };
    result.summary = renderSummary(result);
    if (options.writeOutput !== false) {
      const outDir = join(root, '.graph', 'out');
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, 'check.json'), `${JSON.stringify(result, null, 2)}\n`);
      if (effectivePlanId && effectiveStep != null) {
        writeFileSync(join(outDir, `step-${effectiveStep}.check.json`), `${JSON.stringify(result, null, 2)}\n`);
      }
    }
    finishPhase('report', reportStarted);
    return recordCheck(root, result, options, started, phases, dismissedTexts);
  } catch (error) {
    return recordCheck(root, {
      base: options.base ?? 'HEAD',
      baseSource: options.base ? 'explicit' : undefined,
      surface: [],
      internal: [],
      counts: { added: 0, modified: 0 },
      planActual: [],
      planMissing: [],
      warnings: [],
      infos: [],
      violations: [],
      anchorTotal: 0,
      anchorResolved: 0,
      exitCode: 2,
      dismissed: 0,
      engine: options.engine ?? 'local',
      error: error instanceof Error ? error.message : String(error),
      summary: `check error: ${error instanceof Error ? error.message : String(error)}`,
      phaseSeconds,
    }, options, started, phases);
  }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base') args.base = argv[++i];
    else if (arg === '--plan') args.planId = argv[++i];
    else if (arg === '--step') args.step = Number(argv[++i]);
    else if (arg === '--engine') args.engine = argv[++i];
    else if (arg === '--root') args.root = argv[++i];
    else if (arg === '--json') args.json = true;
    else if (arg === '--no-index') args.noIndex = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.root) args.root = resolve(args.root);
  const result = await runCheck(args);
  process.stdout.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.summary}\n`);
  return result.exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 2;
  });
}
