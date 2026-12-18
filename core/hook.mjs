#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readGraphConfig } from './config.mjs';
import { baseFor } from './base.mjs';
import { installHome } from './install.mjs';

function graphRoot(start) {
  let current = resolve(start);
  while (true) {
    if (existsSync(join(current, '.graph', 'graph.json'))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

function hookCommand(home = installHome()) {
  return `node ${join(home, 'bin', 'pg.mjs')} hook stop`;
}

export function installHook({ root = process.cwd(), home = installHome() } = {}) {
  const path = join(resolve(root), '.claude', 'settings.json');
  mkdirSync(dirname(path), { recursive: true });
  let settings = {};
  if (existsSync(path)) settings = JSON.parse(readFileSync(path, 'utf8'));
  settings.hooks ??= {};
  const stop = Array.isArray(settings.hooks.Stop) ? settings.hooks.Stop : [];
  const command = hookCommand(home);
  const entry = {
    hooks: [{ type: 'command', command, timeout: 120 }],
  };
  const next = stop.filter((item) => !item?.hooks?.some((hook) =>
    typeof hook?.command === 'string' && /\bpg(?:\.mjs)?\b.*\bhook\s+stop\b/.test(hook.command)));
  next.push(entry);
  settings.hooks.Stop = next;
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
  return { path, command, changed: JSON.stringify(stop) !== JSON.stringify(next) };
}

export async function hookMain(argv = process.argv.slice(2)) {
  if (argv[0] === 'install') {
    let root = process.cwd();
    for (let index = 1; index < argv.length; index++) {
      if (argv[index] === '--root') root = argv[++index] ?? '';
      else throw new Error(`unknown hook argument: ${argv[index]}`);
    }
    const result = installHook({ root });
    process.stdout.write(`hook Stop: ${result.path} · ${result.command}\n`);
    return 0;
  }
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return 0;
  }
  if (input?.stop_hook_active) return 0;
  const root = graphRoot(input?.cwd ?? process.cwd());
  if (!root) return 0;
  const activePath = join(root, '.graph', 'out', 'active-plan.json');
  let active = null;
  if (existsSync(activePath)) {
    try { active = JSON.parse(readFileSync(activePath, 'utf8')); } catch { active = null; }
  }
  const base = baseFor(root, { active }).base;
  const head = git(root, ['rev-parse', 'HEAD']);
  const dirty = git(root, ['status', '--porcelain']);
  if (!dirty && head && git(root, ['rev-parse', base]) === head) return 0;
  let config;
  try {
    config = readGraphConfig(root);
  } catch (error) {
    process.stderr.write(`project graph hook error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 0;
  }
  const cli = fileURLToPath(new URL('../bin/pg.mjs', import.meta.url));
  const args = [cli, 'check', '--root', root, '--base', base];
  if (active?.id) args.push('--plan', active.id, '--step', String(active.step ?? 1));
  const result = spawnSync(process.execPath, args, {
    cwd: root, encoding: 'utf8', windowsHide: true,
    timeout: Number(config.hook?.timeoutSeconds ?? 90) * 1000,
  });
  if (result.error || result.status == null) {
    process.stderr.write(`project graph hook skipped: ${result.error?.message ?? 'check timed out'}\n`);
    return 0;
  }
  if (result.status === 2) {
    process.stderr.write(`project graph hook skipped: check tool error\n`);
    return 0;
  }
  const stopMode = config.hook?.stop ?? 'warnings';
  if (result.status === 3 || (result.status === 1 && stopMode === 'warnings')) {
    const summary = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().split(/\r?\n/).slice(0, 40).join('\n');
    process.stdout.write(`${JSON.stringify({
      decision: 'block',
      reason: `${summary}\nReview these before you stop. Fix them, or tell the user why they stay.`,
    })}\n`);
  }
  return 0;
}

