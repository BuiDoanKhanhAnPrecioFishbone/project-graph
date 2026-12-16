#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readGraphConfig } from './config.mjs';
import { baseFor } from './base.mjs';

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

export async function hookMain() {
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

