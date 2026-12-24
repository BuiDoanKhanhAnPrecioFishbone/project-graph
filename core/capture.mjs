#!/usr/bin/env node

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { hubWarningsOf, runCheck } from './check.mjs';
import { createLocalEngine } from './engine-local.mjs';
import { readGraphConfig } from './config.mjs';
import { actualAnchorList, git, prediction } from './plan-cli.mjs';
import { anchorMatches, planAnchors, planHash, readPlan, planStep } from './plan.mjs';
import { appendHubLog, projectIdFor } from './hub.mjs';
import { warningRecords } from './warnings.mjs';

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function impactPath(root, id) {
  return join(root, '.graph', 'plans', id, 'impact.json');
}

function actualFlows(result) {
  return [...new Set((result.plugins ?? []).flatMap((plugin) =>
    (plugin.flowsTouched ?? []).map((flow) => flow.id)))];
}

function plannedFlows(impact) {
  return [...new Set((impact.flows ?? []).map((flow) => typeof flow === 'string' ? flow : flow.id))];
}

export async function captureStep(root, id, stepNumber, base, forceReason, solutionId) {
  const plan = readPlan(root, id);
  const step = planStep(plan, stepNumber);
  const impact = existsSync(impactPath(root, id)) ? JSON.parse(readFileSync(impactPath(root, id), 'utf8')) : null;
  const effectiveBase = base ?? impact?.base ?? 'HEAD';
  const result = await runCheck({
    root, base: effectiveBase, planId: id, step: step.n,
  });
  if (result.exitCode === 3 && !forceReason) {
    process.stdout.write(`capture refused: check exit 3; use --force "reason"\n`);
    return 3;
  }
  const currentHash = planHash(plan);
  const planned = planAnchors(plan, step.n);
  const actual = actualAnchorList(result);
  const plannedAnchorList = [...new Set([...planned.add, ...planned.modify, ...planned.remove])];
  const actualDiff = prediction(plannedAnchorList, actual, anchorMatches);
  const flowPrediction = prediction(plannedFlows(impact ?? {}), actualFlows(result));
  const currentHead = git(root, ['rev-parse', 'HEAD']);
  const dirtyTree = Boolean(git(root, ['status', '--porcelain']));
  const baseSha = git(root, ['rev-parse', effectiveBase]);
  const headSha = git(root, ['rev-parse', 'HEAD']);
  const record = {
    id, step: step.n, time: new Date().toISOString(),
    base: baseSha, head: headSha, baseSha, headSha,
    dirty: dirtyTree, dirtyTree,
    checkExitCode: result.exitCode, checkExit: result.exitCode, checkSeconds: result.durationSeconds,
    planned: (result.planActual ?? []).map(compactNode),
    actual: actual.map((anchor) => ({ anchor })),
    plannedAnchors: plannedAnchorList, actualAnchors: actual,
    plannedNotDone: (result.planMissing ?? []).map(compactNode),
    warnings: result.warnings ?? [], twinWarnings: (result.warnings ?? []).filter((item) => item.startsWith('twin ')),
    duplicateWarnings: (result.warnings ?? []).filter((item) => item.startsWith('dup ')),
    callerWarnings: (result.warnings ?? []).filter((item) => item.startsWith('caller ')),
    flowsTouched: actualFlows(result),
    prediction: { flows: flowPrediction, anchors: actualDiff },
    force: forceReason ?? null,
    planChanged: Boolean(impact && impact.planHash !== currentHash),
    anchorDifference: impact && impact.planHash !== currentHash
      ? { before: impact.anchors, after: planned } : null,
  };
  const stepPath = join(root, '.graph', 'plans', id, 'steps', `${step.n}.json`);
  writeJson(stepPath, record);
  appendFileSync(join(root, '.graph', 'plans', id, 'log.jsonl'), `${JSON.stringify(record)}\n`);
  if (solutionId) {
    const solutionPath = join(root, '.graph', 'solutions', `${solutionId}.json`);
    if (!existsSync(solutionPath)) throw new Error(`Missing solution: ${solutionId}`);
    const solution = JSON.parse(readFileSync(solutionPath, 'utf8'));
    solution.evidence = [...new Set([...(solution.evidence ?? []), relative(root, stepPath).replaceAll('\\', '/')])];
    writeJson(solutionPath, solution);
  }
  // A forced capture overrides every warning it saw; distinct-suppressed ones stay dismissed.
  const seen = warningRecords(result.warnings ?? []);
  const suppressed = [...hubWarningsOf(result).dismissed, ...(forceReason ? seen.warnings : [])];
  const dismissedWarnings = [...new Map(suppressed.map((record) => [record.id, record])).values()];
  const logResult = appendHubLog({
    project: projectIdFor(root),
    cmd: 'capture',
    plan: id,
    step: step.n,
    warnings: seen.warnings,
    dismissedIds: dismissedWarnings.map((record) => record.id),
    dismissedWarnings,
    ...(seen.truncated ? { warningsTruncated: true } : {}),
    exit: result.exitCode,
    ms: Math.round((result.durationSeconds ?? 0) * 1000),
    counts: {
      violations: result.violations?.length ?? 0,
      warnings: result.warnings?.length ?? 0,
      dismissed: forceReason
        ? (result.warnings?.length ?? 0) + (result.violations?.length ?? 0)
        : 0,
      surface: result.surface?.length ?? 0,
      notPlanned: (result.planActual ?? []).filter((node) => node.status === 'NOT PLANNED').length,
      plannedNotDone: result.planMissing?.length ?? 0,
    },
  }, { root });
  if (!logResult.ok) process.stdout.write(`! ${logResult.warning}\n`);

  function compactNode(node) {
    return {
      anchor: node.anchor,
      kind: node.kind,
      filePath: node.filePath,
      startLine: node.startLine,
      endLine: node.endLine,
      change: node.change,
      status: node.status,
      plannedAnchor: node.plannedAnchor,
      similarity: node.similarity,
    };
  }
  process.stdout.write(`capture ${id} step ${step.n}: ${stepPath}\n`);
  return result.exitCode;
}

async function captureSolution(root, id, args) {
  const titleIndex = args.indexOf('--title');
  const problemIndex = args.indexOf('--problem');
  const approachIndex = args.indexOf('--approach');
  const keywordsIndex = args.indexOf('--keywords');
  const stacksIndex = args.indexOf('--stacks');
  const anchorsIndex = args.indexOf('--anchors');
  const title = titleIndex >= 0 ? args[titleIndex + 1] : '';
  const problem = problemIndex >= 0 ? args[problemIndex + 1] : '';
  const approach = approachIndex >= 0 ? args[approachIndex + 1] : '';
  const keywords = keywordsIndex >= 0
    ? args[keywordsIndex + 1].split(',').map((item) => item.trim()).filter(Boolean) : [];
  const stacks = stacksIndex >= 0
    ? args[stacksIndex + 1].split(',').map((item) => item.trim()).filter(Boolean) : [];
  const anchors = anchorsIndex >= 0 ? args[anchorsIndex + 1].split(',').map((item) => item.trim()).filter(Boolean) : [];
  const config = readGraphConfig(root);
  const engine = createLocalEngine({ root, config });
  for (const anchor of anchors) {
    if (!(await engine.resolveAnchor(anchor)).resolved) throw new Error(`unresolved anchor: ${anchor}`);
  }
  const path = join(root, '.graph', 'solutions', `${id}.json`);
  if (existsSync(path)) throw new Error(`Solution already exists: ${id}`);
  writeJson(path, {
    id, title, problem, approach, keywords, stacks, anchors, evidence: [],
    status: 'candidate', source: config.repo ?? basename(root),
  });
  process.stdout.write(`solution ${id} created\n`);
  return 0;
}

export async function captureMain(argv = process.argv.slice(2)) {
  const [id, ...args] = argv;
  const rootIndex = args.indexOf('--root');
  const root = rootIndex >= 0 ? args[rootIndex + 1] : process.cwd();
  if (id === 'solution') return captureSolution(root, args[0], args.slice(1));
  const stepIndex = args.indexOf('--step');
  if (stepIndex < 0) throw new Error('capture requires --step N');
  const baseIndex = args.indexOf('--base');
  const forceIndex = args.indexOf('--force');
  const solutionIndex = args.indexOf('--solution');
  return captureStep(
    root, id, Number(args[stepIndex + 1]),
    baseIndex >= 0 ? args[baseIndex + 1] : null,
    forceIndex >= 0 ? args[forceIndex + 1] : null,
    solutionIndex >= 0 ? args[solutionIndex + 1] : null,
  );
}

