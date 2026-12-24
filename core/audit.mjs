#!/usr/bin/env node

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJsonIfPresent } from './config.mjs';
import { appendHubLog, parseSince, projectIdFor } from './hub.mjs';
import { warningRecord, warningRecords } from './warnings.mjs';
import { gitMaxBuffer } from './git-diff.mjs';

// `pg audit`: how far the twins of a ref have drifted over a window. The delta is checked on a clean checkout of
// the ref, so the working tree of the audited repository is never read or changed.

const PRODUCT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT_OF_SYNC = /^twin (\S+): (\d+)\/(\d+) changed \(unchanged: (.+)\)$/;

export class AuditError extends Error {}

function git(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: gitMaxBuffer() });
}

function gitText(cwd, args) {
  const result = git(cwd, args);
  if (result.status !== 0) throw new AuditError((result.stderr || '').trim() || `git ${args[0]} failed`);
  return result.stdout.trim();
}

export function parseAuditArgs(argv) {
  const args = { root: process.cwd(), ref: 'origin/main', since: '7d', json: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => {
      if (index + 1 >= argv.length) throw new AuditError(`${arg} needs a value`);
      index++;
      return argv[index];
    };
    if (arg === '--root') args.root = resolve(value());
    else if (arg === '--ref') args.ref = value();
    else if (arg === '--since') args.since = value();
    else if (arg === '--json') args.json = true;
    else throw new AuditError(`unknown audit argument ${arg}`);
  }
  parseSince(args.since);
  return args;
}

// The window: from the most recent first-parent commit of `ref` older than `since` to the tip. With no such commit,
// the base is the root commit of the first-parent history. A tip that is itself older than `since` gives no commits.
export function auditWindow(root, ref, since, now = Date.now()) {
  const resolved = git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (resolved.status !== 0) throw new AuditError(`ref ${ref} does not resolve`);
  const tip = resolved.stdout.trim();
  const cutoff = Math.floor((now - parseSince(since)) / 1000);
  const history = gitText(root, ['log', '--first-parent', '--format=%H %ct', tip])
    .split(/\r?\n/).filter(Boolean)
    .map((line) => {
      const [sha, time] = line.split(' ');
      return { sha, time: Number(time) };
    });
  const older = history.find((commit) => commit.time < cutoff);
  const base = older ?? history.at(-1);
  const commits = Number(gitText(root, ['rev-list', '--count', '--first-parent', `${base.sha}..${tip}`]));
  return {
    ref,
    tip,
    base: base.sha,
    baseSource: older ? `last first-parent commit older than ${since}` : `root commit: no first-parent commit is older than ${since}`,
    commits,
    baseDate: gitText(root, ['log', '-1', '--format=%cs', base.sha]),
    tipDate: gitText(root, ['log', '-1', '--format=%cs', tip]),
  };
}

// Runs `callback` on a clean checkout of `commit` in a temporary folder. The checkout and its folder are removed on
// every path, including an error.
export function withCheckout(root, commit, callback) {
  const dir = mkdtempSync(join(tmpdir(), 'project-graph-audit-'));
  const path = join(dir, 'checkout');
  try {
    const added = git(root, ['worktree', 'add', '--detach', '--quiet', path, commit]);
    if (added.status !== 0) throw new AuditError(`worktree add failed: ${(added.stderr || '').trim()}`);
    const cache = join(root, '.graph', 'out', 'index-cache.json');
    if (existsSync(cache)) {
      mkdirSync(join(path, '.graph', 'out'), { recursive: true });
      copyFileSync(cache, join(path, '.graph', 'out', 'index-cache.json'));
    }
    return callback(path);
  } finally {
    git(root, ['worktree', 'remove', '--force', path]);
    rmSync(dir, { recursive: true, force: true });
    git(root, ['worktree', 'prune']);
  }
}

// `pg check` on the checkout with the window's base. Exit 0, 1 and 3 are results; anything else is a tool error.
function checkCheckout(checkout, base) {
  const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'check', '--root', checkout, '--base', base, '--json'], {
    cwd: PRODUCT_ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: gitMaxBuffer(),
    env: { ...process.env, PG_HUB_RECORD: '0' },
  });
  let parsed = null;
  try { parsed = JSON.parse(result.stdout); } catch { parsed = null; }
  if (result.error?.code === 'ENOBUFS') {
    throw new AuditError(`check's JSON output passed the ${gitMaxBuffer()}-byte limit (PG_GIT_MAX_BUFFER can raise it)`);
  }
  if (!parsed || ![0, 1, 3].includes(result.status)) {
    const reason = parsed?.error ?? (result.stderr || result.stdout || '').trim().split(/\r?\n/)[0];
    throw new AuditError(`check failed on the ref's checkout (exit ${result.status}): ${reason}`);
  }
  return parsed;
}

function commitsTouching(root, window, file) {
  return gitText(root, ['log', '--first-parent', '--format=%h %cs %s', `${window.base}..${window.tip}`, '--', file])
    .split(/\r?\n/).filter(Boolean);
}

// The twin groups check reports out of sync, with their changed members and the window's commits on each.
function findings(root, checkout, window, check) {
  const changed = new Set([...(check.surface ?? []), ...(check.internal ?? [])].map((node) => node.anchor));
  const twins = readJsonIfPresent(join(checkout, '.graph', 'twins.json'), { groups: [] });
  const groups = new Map((twins.groups ?? []).map((group) => [group.id, group]));
  const twinTexts = (check.warnings ?? []).filter((text) => /^twin /.test(text));
  const duplicates = (check.warnings ?? []).filter((text) => /^dup /.test(text));
  const outOfSync = twinTexts.flatMap((text) => {
    const match = OUT_OF_SYNC.exec(text);
    if (!match) return [];
    const group = groups.get(match[1]);
    const members = group?.members ?? [];
    const changedMembers = members.length
      ? members.filter((anchor) => changed.has(anchor))
      : [...changed].filter((anchor) => (group?.mirror ?? []).some((prefix) => anchor.split('#')[0].startsWith(prefix)));
    return [{
      id: warningRecord(text).id,
      group: match[1],
      text,
      changed: changedMembers.map((anchor) => ({
        anchor,
        commits: commitsTouching(root, window, anchor.split('#')[0]),
      })),
      unchanged: match[4].split(', ').map((item) => item.trim()),
    }];
  });
  return {
    outOfSync,
    duplicates,
    violations: check.violations ?? [],
    warnings: warningRecords([...twinTexts, ...duplicates]).warnings,
  };
}

function shortSha(sha) {
  return String(sha ?? '').slice(0, 7);
}

function renderText(report) {
  const lines = [
    `audit ${report.ref}: base ${shortSha(report.base)} (${report.baseDate}, ${report.baseSource}) → tip ${shortSha(report.tip)} (${report.tipDate}) · ${report.commits} first-parent commits`,
  ];
  for (const group of report.outOfSync) {
    lines.push(`out of sync ${group.group}: changed ${group.changed.length} · not changed ${group.unchanged.length} (${group.unchanged.join(', ')})`);
    for (const member of group.changed) {
      lines.push(`  ${member.anchor} · ${member.commits.length ? member.commits.join(' | ') : 'no first-parent commit touched the file in the window'}`);
    }
  }
  for (const text of report.violations) lines.push(`unresolved: ${text}`);
  lines.push(`duplicate warnings that reached ${report.ref}: ${report.duplicates.length}`);
  for (const text of report.duplicates) lines.push(`  ${text}`);
  lines.push(`twins out of sync: ${report.outOfSync.length} · ${report.seconds} s`);
  return `${lines.join('\n')}\n`;
}

export function runAudit(args, now = Date.now()) {
  const started = Date.now();
  const window = auditWindow(args.root, args.ref, args.since, now);
  const found = withCheckout(args.root, window.tip, (checkout) => {
    const check = checkCheckout(checkout, window.base);
    return findings(args.root, checkout, window, check);
  });
  return {
    root: resolve(args.root),
    ...window,
    ...found,
    exitCode: found.outOfSync.length ? 1 : 0,
    seconds: Math.round((Date.now() - started) / 100) / 10,
  };
}

export function auditMain(argv = process.argv.slice(2)) {
  let json = argv.includes('--json');
  try {
    const args = parseAuditArgs(argv);
    json = args.json;
    const report = runAudit(args);
    const logged = appendHubLog({
      cmd: 'audit',
      project: projectIdFor(report.root),
      root: report.root,
      ref: report.ref,
      base: report.base,
      tip: report.tip,
      commits: report.commits,
      outOfSync: report.outOfSync.map((group) => group.id),
      warnings: report.warnings,
    }, { root: report.root });
    if (!logged.ok) process.stdout.write(`! ${logged.warning}\n`);
    process.stdout.write(json
      ? `${JSON.stringify(report, null, 2)}\n`
      : renderText(report));
    return report.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) process.stdout.write(`${JSON.stringify({ error: message }, null, 2)}\n`);
    else process.stderr.write(`audit error: ${message}\n`);
    return 2;
  }
}
