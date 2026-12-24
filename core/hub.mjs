import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { detectStacks } from './init.mjs';
import { hubPresetPath } from './presets.mjs';
import {
  formatWarningRow, markIndex, OUTCOMES, projectsOfId, renderReport, warningRows,
} from './warnings.mjs';

export const DEFAULT_LOG_ROTATE_BYTES = 5 * 1024 * 1024;
const STACK_REFRESH_MS = 86_400_000;

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function atomicWrite(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(temp, path);
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
}

export function hubRoot() {
  return resolve(process.env.PG_HOME || join(homedir(), '.project-graph'));
}

function projectsPath(home) {
  return join(home, 'projects.json');
}

function solutionsPath(home, id) {
  return join(home, 'solutions', `${id}.json`);
}

function logPath(home) {
  return join(home, 'log.jsonl');
}

function readProjects(home) {
  const record = readJson(projectsPath(home), { projects: [] });
  return Array.isArray(record.projects) ? record.projects : [];
}

function readGraphProject(root) {
  const path = join(root, '.graph', 'graph.json');
  const config = readJson(path, {});
  return typeof config.project === 'string' && config.project.trim() ? config.project.trim() : null;
}

export function projectIdFor(root, projects = null) {
  const resolvedRoot = resolve(root);
  const existing = (projects ?? readProjects(hubRoot())).find((project) => resolve(project.root) === resolvedRoot);
  return existing?.id ?? readGraphProject(resolvedRoot) ?? basename(resolvedRoot);
}

function stackIds(stacks = []) {
  return [...new Set((stacks ?? []).map((stack) => typeof stack === 'string' ? stack : stack.id)
    .map((stack) => String(stack ?? '').trim()).filter(Boolean))];
}

function stacksFor(root, stacks) {
  const provided = stackIds(stacks ?? []);
  return provided.length ? provided : stackIds(detectStacks(root).stacks);
}

function stacksAreStale(project, now = Date.now()) {
  if (!project.stacks?.length) return true;
  const lastSeen = Date.parse(project.lastSeenAt ?? '');
  return !Number.isFinite(lastSeen) || now - lastSeen >= STACK_REFRESH_MS;
}

export function registerProject({ root = process.cwd(), id = null, stacks = null } = {}) {
  const home = hubRoot();
  const resolvedRoot = resolve(root);
  const projects = readProjects(home);
  const existing = projects.find((project) => resolve(project.root) === resolvedRoot);
  const now = new Date().toISOString();
  if (existing) {
    if (stackIds(stacks).length || stacksAreStale(existing)) {
      existing.stacks = stacksFor(resolvedRoot, stacks);
    }
    atomicWrite(projectsPath(home), { projects });
    return existing;
  }

  const requested = id?.trim() || readGraphProject(resolvedRoot) || basename(resolvedRoot);
  let candidate = requested;
  let suffix = 2;
  while (projects.some((project) => project.id === candidate)) candidate = `${requested}-${suffix++}`;
  const project = {
    id: candidate,
    root: resolvedRoot,
    stacks: stacksFor(resolvedRoot, stacks),
    registeredAt: now,
    lastSeenAt: now,
  };
  atomicWrite(projectsPath(home), { projects: [...projects, project] });
  return project;
}

function touchProject(home, root, id, stacks = []) {
  const resolvedRoot = resolve(root);
  const projects = readProjects(home);
  const existing = projects.find((project) => resolve(project.root) === resolvedRoot);
  if (!existing) {
    registerProject({ root, id, stacks });
    return;
  }
  const now = Date.now();
  const lastSeen = Date.parse(existing.lastSeenAt ?? '');
  const refreshStacks = !stackIds(stacks).length && stacksAreStale(existing, now);
  if (Number.isFinite(lastSeen) && now - lastSeen < 60_000 && !refreshStacks) return;
  existing.lastSeenAt = new Date().toISOString();
  if (stackIds(stacks).length) existing.stacks = stackIds(stacks);
  else if (refreshStacks) existing.stacks = stacksFor(resolvedRoot, stacks);
  atomicWrite(projectsPath(home), { projects });
}

function rotateLog(home, maxBytes) {
  const path = logPath(home);
  if (!existsSync(path) || statSync(path).size <= maxBytes) return;
  const rotated = join(home, 'log.1.jsonl');
  if (existsSync(rotated)) rmSync(rotated, { force: true });
  renameSync(path, rotated);
  writeFileSync(path, '');
}

export function appendHubLog(entry, {
  root = null,
  stacks = [],
  home = hubRoot(),
  maxBytes = DEFAULT_LOG_ROTATE_BYTES,
} = {}) {
  if (process.env.PG_HUB_RECORD === '0') return { ok: true, recorded: false };
  try {
    mkdirSync(home, { recursive: true });
    const project = entry.project ?? (root ? projectIdFor(root) : null);
    if ((entry.cmd === 'check' || entry.cmd === 'probe') && root) touchProject(home, root, project, stacks);
    appendFileSync(logPath(home), `${JSON.stringify({
      at: new Date().toISOString(),
      ...(root ? { root: resolve(root) } : {}),
      ...entry,
      ...(project ? { project } : {}),
    })}\n`);
    rotateLog(home, maxBytes);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      warning: `hub unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function isUnder(root, parent) {
  const childPath = resolve(root);
  const parentPath = resolve(parent);
  const childRelative = relative(parentPath, childPath);
  return childRelative === '' ||
    (childRelative !== '..' && !childRelative.startsWith(`..${sep}`) && !isAbsolute(childRelative));
}

export function pruneProjects({
  home = hubRoot(),
  dryRun = false,
  tempRoot = tmpdir(),
} = {}) {
  const projects = readProjects(home);
  const removed = projects.filter((project) =>
    !existsSync(project.root) || isUnder(project.root, tempRoot));
  if (!dryRun && removed.length) {
    const removedIds = new Set(removed.map((project) => project.id));
    atomicWrite(projectsPath(home), { projects: projects.filter((project) => !removedIds.has(project.id)) });
  }
  return { removed, remaining: projects.filter((project) => !removed.includes(project)) };
}

export function readHubSolutions(home = hubRoot()) {
  const dir = join(home, 'solutions');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((file) => file.endsWith('.json')).sort().flatMap((file) => {
    try {
      return [JSON.parse(readFileSync(join(dir, file), 'utf8'))];
    } catch {
      return [];
    }
  });
}

function normalizedSolutionPart(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function solutionHash(solution) {
  const normalized = ['title', 'problem', 'approach']
    .map((field) => normalizedSolutionPart(solution?.[field]))
    .join('\n');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function sameSolution(left, right) {
  if (left.id !== right.id) return false;
  if (left.source && left.source === right.source) return true;
  const leftHash = solutionHash(left);
  const rightHash = solutionHash(right);
  if (leftHash === rightHash) return true;
  return (left._hub && left.origin?.hash === rightHash) ||
    (right._hub && right.origin?.hash === leftHash);
}

export function promoteSolution({ root = process.cwd(), id, as = null } = {}) {
  if (!id) throw new Error('hub promote requires a solution id');
  const sourcePath = join(resolve(root), '.graph', 'solutions', `${id}.json`);
  if (!existsSync(sourcePath)) throw new Error(`Missing solution: ${id}`);
  const local = JSON.parse(readFileSync(sourcePath, 'utf8'));
  const project = registerProject({ root });
  const targetId = as?.trim() || id;
  const home = hubRoot();
  const existing = readHubSolutions(home).find((solution) => solution.id === targetId);
  if (existing && existing.source !== project.id) {
    throw new Error(`solution id ${targetId} is already owned by ${existing.source}; use --as <new-id>`);
  }
  const evidence = (local.evidence ?? []).map((path) =>
    String(path).startsWith(`${project.id}:`) ? String(path) : `${project.id}:${path}`);
  const solution = {
    ...local,
    id: targetId,
    source: project.id,
    evidence: [...new Set(evidence)],
    origin: {
      project: project.id,
      id: local.id,
      hash: solutionHash(local),
    },
  };
  atomicWrite(solutionsPath(home, targetId), solution);
  return solution;
}

export function forgetProject(id, home = hubRoot()) {
  const projects = readProjects(home);
  const next = projects.filter((project) => project.id !== id);
  if (next.length === projects.length) throw new Error(`Unknown project: ${id}`);
  atomicWrite(projectsPath(home), { projects: next });
}

function genericPresetEntry(entry) {
  const value = String(entry);
  return value.startsWith('**/') || !value.includes('/');
}

function presetExtras(current, baseline) {
  const extras = {};
  for (const key of ['codeExtensions', 'exclude', 'testGlobs', 'pageGlobs']) {
    const values = [...new Set((current?.[key] ?? []).filter((entry) =>
      !(baseline?.[key] ?? []).includes(entry)))];
    if (values.length) extras[key] = values;
  }
  const dup = [...new Set((current?.dup?.exclude ?? []).filter((entry) =>
    !(baseline?.dup?.exclude ?? []).includes(entry)))];
  if (dup.length) extras.dup = { exclude: dup };
  return extras;
}

export function learnPreset({ root = process.cwd() } = {}) {
  const resolvedRoot = resolve(root);
  const project = registerProject({ root: resolvedRoot });
  const current = readJson(join(resolvedRoot, '.graph', 'graph.json'), {});
  const detection = detectStacks(resolvedRoot, { includeHub: false });
  const lines = [];
  for (const stack of detection.stacks.map((item) => item.id)) {
    const extras = presetExtras(current, detection.config);
    const skipped = [];
    const keep = (values, label) => (values ?? []).filter((entry) => {
      if (genericPresetEntry(entry)) return true;
      skipped.push(`skipped (project path): ${entry}`);
      return false;
    });
    for (const key of ['codeExtensions', 'exclude', 'testGlobs', 'pageGlobs']) {
      if (extras[key]) extras[key] = keep(extras[key], key);
    }
    if (extras.dup?.exclude) extras.dup.exclude = keep(extras.dup.exclude, 'dup.exclude');
    const hasExtras = Object.values(extras).some((value) =>
      Array.isArray(value) ? value.length : Object.values(value ?? {}).some((list) => list.length));
    if (hasExtras) {
      const path = hubPresetPath(stack);
      const existing = readJson(path, {});
      const merged = { ...existing, source: project.id };
      for (const key of ['codeExtensions', 'exclude', 'testGlobs', 'pageGlobs']) {
        merged[key] = [...new Set([...(existing[key] ?? []), ...(extras[key] ?? [])])];
        if (!merged[key].length) delete merged[key];
      }
      if (extras.dup?.exclude?.length) {
        merged.dup = {
          ...(existing.dup ?? {}),
          exclude: [...new Set([...(existing.dup?.exclude ?? []), ...extras.dup.exclude])],
        };
      }
      atomicWrite(path, merged);
      lines.push(`learned preset ${stack} (${project.id})`);
    } else {
      lines.push(`learned preset ${stack}: no generic extras`);
    }
    lines.push(...skipped);
  }
  if (!detection.stacks.length) lines.push('skipped preset learn: no detected stacks');
  return { project, lines };
}

function formatProject(project) {
  const missing = existsSync(project.root) ? '' : ' · missing';
  return `${project.id} · ${project.root} · ${project.stacks?.join(',') || 'none'} · ${project.lastSeenAt ?? 'n/a'}${missing}`;
}

function formatSolution(solution) {
  return `${solution.id} · ${solution.source ?? 'n/a'} · ${solution.status ?? 'candidate'} · ${(solution.keywords ?? []).join(',') || 'none'}`;
}

function percentile(values, fraction) {
  if (!values.length) return null;
  const index = Math.max(0, Math.ceil(values.length * fraction) - 1);
  return values[index];
}

function median(values) {
  if (!values.length) return null;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

export function parseSince(value) {
  const match = /^(\d+)([dhm])$/i.exec(value ?? '');
  if (!match) throw new Error(`invalid --since value: ${value}`);
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2].toLowerCase()];
  return Number(match[1]) * unit;
}

function readHubLogs(home) {
  return ['log.1.jsonl', 'log.jsonl'].flatMap((file) => {
    const path = join(home, file);
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  });
}

// Log lines with the current project name. With visibleOnly, lines whose root `pg hub prune` would remove
// (missing, or under the OS temp folder) are left out and counted in `omitted`.
export function visibleLines(home, { visibleOnly = false } = {}) {
  const projects = readProjects(home);
  const byRoot = new Map(projects.map((project) => [resolve(project.root), project]));
  const byId = new Map(projects.map((project) => [project.id, project]));
  const lines = [];
  const omittedRoots = new Set();
  let omittedLines = 0;
  for (const entry of readHubLogs(home)) {
    const registered = entry.root ? byRoot.get(resolve(entry.root)) : byId.get(entry.project);
    const root = entry.root ?? registered?.root ?? null;
    if (visibleOnly && root && (!existsSync(root) || isUnder(root, tmpdir()))) {
      omittedLines++;
      omittedRoots.add(resolve(root));
      continue;
    }
    lines.push(registered && registered.id !== entry.project ? { ...entry, project: registered.id } : entry);
  }
  return { lines, omitted: { lines: omittedLines, roots: omittedRoots.size } };
}

export function stats({
  project = null, since = '30d', home = hubRoot(), now = Date.now(), visibleOnly = false,
} = {}) {
  const cutoff = now - parseSince(since);
  const logs = visibleLines(home, { visibleOnly }).lines.filter((entry) =>
    (!project || entry.project === project) && Date.parse(entry.at ?? '') >= cutoff);
  const checks = logs.filter((entry) => entry.cmd === 'check');
  const changedChecks = checks.filter((entry) => Number(entry.counts?.surface ?? 0) > 0);
  const times = changedChecks.map((entry) => Number(entry.ms)).filter(Number.isFinite).sort((a, b) => a - b);
  const warnings = checks.map((entry) => entry.counts?.warnings).filter(Number.isFinite);
  const dismissed = checks.map((entry) => entry.counts?.dismissed).filter(Number.isFinite);
  const statLines = logs.filter((entry) => entry.cmd === 'check' || entry.cmd === 'capture');
  const warningsTotal = statLines.reduce((sum, entry) =>
    sum + (Number.isFinite(entry.counts?.warnings) ? entry.counts.warnings : 0), 0);
  const dismissedTotal = statLines.reduce((sum, entry) =>
    sum + (Number.isFinite(entry.counts?.dismissed) ? entry.counts.dismissed : 0), 0);
  const steps = logs.filter((entry) => entry.cmd === 'capture');
  const cleanSteps = steps.filter((entry) => Number.isFinite(entry.counts?.notPlanned) &&
    Number.isFinite(entry.counts?.plannedNotDone));
  const cleanCount = cleanSteps.filter((entry) => entry.counts.notPlanned === 0 && entry.counts.plannedNotDone === 0).length;
  const projectCounts = new Map();
  for (const entry of checks) projectCounts.set(entry.project ?? 'n/a', (projectCounts.get(entry.project ?? 'n/a') ?? 0) + 1);
  return {
    medianMs: median(times),
    p90Ms: percentile(times, 0.9),
    warnings: warnings.length === checks.length ? warnings.reduce((sum, value) => sum + value, 0) : null,
    dismissed: dismissed.length === checks.length ? dismissed.reduce((sum, value) => sum + value, 0) : null,
    warningsTotal: statLines.length ? warningsTotal : null,
    dismissedTotal: statLines.length ? dismissedTotal : null,
    dismissalRate: statLines.length ? dismissedTotal / (warningsTotal + dismissedTotal || 1) : null,
    cleanSteps: steps.length && cleanSteps.length === steps.length ? cleanCount : null,
    totalSteps: steps.length && cleanSteps.length === steps.length ? steps.length : null,
    checkCount: checks.length,
    projectCounts,
  };
}

function formatStat(value, suffix = '') {
  return value == null ? 'n/a' : `${value}${suffix}`;
}

export function hubMain(argv = process.argv.slice(2)) {
  const [action, ...args] = argv;
  const option = (name, fallback = null) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : fallback;
  };
  const root = option('--root', process.cwd());
  if (action === 'preset' && args[0] === 'learn') {
    const result = learnPreset({ root });
    process.stdout.write(`${result.lines.join('\n')}${result.lines.length ? '\n' : ''}`);
    return 0;
  }
  if (action === 'register') {
    const project = registerProject({ root, id: option('--id') });
    process.stdout.write(`${formatProject(project)}\n`);
    return 0;
  }
  if (action === 'list') {
    for (const project of readProjects(hubRoot())) process.stdout.write(`${formatProject(project)}\n`);
    return 0;
  }
  if (action === 'forget') {
    forgetProject(args[0]);
    return 0;
  }
  if (action === 'prune') {
    const dryRun = args.includes('--dry-run');
    const result = pruneProjects({ dryRun });
    for (const project of result.removed) {
      process.stdout.write(`${dryRun ? 'would remove' : 'removed'} ${formatProject(project)}\n`);
    }
    if (!result.removed.length) process.stdout.write('nothing to prune\n');
    return 0;
  }
  if (action === 'promote') {
    const solution = promoteSolution({ root, id: args[0], as: option('--as') });
    process.stdout.write(`promoted ${solution.id} (${solution.source})\n`);
    return 0;
  }
  if (action === 'solutions') {
    for (const solution of readHubSolutions()) process.stdout.write(`${formatSolution(solution)}\n`);
    return 0;
  }
  if (action === 'stats') {
    const result = stats({ project: option('--project'), since: option('--since', '30d'), visibleOnly: true });
    process.stdout.write(`check time with a change: median ${formatStat(result.medianMs, ' ms')} · p90 ${formatStat(result.p90Ms, ' ms')}\n`);
    process.stdout.write(`warnings dismissed: ${result.dismissalRate == null ? 'n/a' : `${result.dismissedTotal}/${result.warningsTotal + result.dismissedTotal}`}\n`);
    process.stdout.write(`steps clean: ${result.cleanSteps == null ? 'n/a' : `${result.cleanSteps}/${result.totalSteps}`}\n`);
    process.stdout.write(`check count: ${result.checkCount ? [...result.projectCounts].map(([id, count]) => `${id}=${count}`).join(', ') : 'n/a'}\n`);
    return 0;
  }
  if (action === 'mark') return markCommand(args, option);
  if (action === 'warnings') return warningsCommand(option);
  if (action === 'report') return reportCommand(option);
  throw new Error(`unknown hub command: ${action ?? '<none>'}`);
}

function inPeriod(entry, from, to) {
  const time = Date.parse(entry.at ?? '');
  return Number.isFinite(time) && time >= from && time < to;
}

function markCommand(args, option) {
  const [id, verdict] = args;
  if (!id || !['catch', 'false'].includes(verdict)) {
    process.stderr.write('usage: pg hub mark <id> catch|false [--note "..."] [--project P]\n');
    return 2;
  }
  const home = hubRoot();
  const projects = projectsOfId(visibleLines(home).lines, id);
  if (!projects.size) {
    process.stderr.write(`mark: id ${id} is not in the log\n`);
    return 2;
  }
  const asked = option('--project');
  if (asked && !projects.has(asked)) {
    process.stderr.write(`mark: id ${id} is not in project ${asked}\n`);
    return 2;
  }
  if (!asked && projects.size > 1) {
    process.stderr.write(`mark: id ${id} is in ${projects.size} projects; pass --project\n`);
    return 2;
  }
  const project = asked ?? [...projects][0];
  const logged = appendHubLog({ cmd: 'mark', id, verdict, note: option('--note') ?? '', project }, { home });
  if (!logged.ok) {
    process.stderr.write(`${logged.warning}\n`);
    return 1;
  }
  process.stdout.write(`marked ${id} ${verdict} (${project})\n`);
  return 0;
}

function warningsCommand(option) {
  const outcome = option('--outcome');
  if (outcome && !OUTCOMES.includes(outcome)) {
    process.stderr.write(`warnings: --outcome must be one of ${OUTCOMES.join('|')}\n`);
    return 2;
  }
  const home = hubRoot();
  const now = Date.now();
  const from = now - parseSince(option('--since', '7d'));
  const { lines } = visibleLines(home, { visibleOnly: true });
  const rows = warningRows(lines.filter((entry) => inPeriod(entry, from, now + 1)), {
    now,
    project: option('--project'),
    outcome,
    marks: markIndex(readHubLogs(home)),
  });
  process.stdout.write(rows.length ? rows.map((row) => `${formatWarningRow(row)}\n`).join('') : 'no warnings in this window\n');
  return 0;
}

function reportCommand(option) {
  const home = hubRoot();
  const now = Date.now();
  const span = parseSince(option('--since', '7d'));
  const { lines, omitted } = visibleLines(home, { visibleOnly: true });
  const text = renderReport({
    period: lines.filter((entry) => inPeriod(entry, now - span, now + 1)),
    previous: lines.filter((entry) => inPeriod(entry, now - 2 * span, now - span)),
    marks: markIndex(readHubLogs(home)),
    now,
    previousNow: now - span,
    span,
    since: option('--since', '7d'),
    omitted,
  });
  const out = option('--out');
  if (out) {
    writeFileSync(resolve(out), text);
    process.stdout.write(`report written: ${resolve(out)}\n`);
  } else {
    process.stdout.write(text);
  }
  return 0;
}
