import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

function activePlanFor(root) {
  const path = join(root, '.graph', 'out', 'active-plan.json');
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

export function baseFor(root, { base = null, planId = null, active = undefined } = {}) {
  if (base) return { base, source: 'explicit' };
  const selected = active === undefined ? activePlanFor(root) : active;
  const id = planId ?? selected?.id;
  if (id) {
    const impactPath = join(root, '.graph', 'plans', id, 'impact.json');
    if (existsSync(impactPath)) {
      try {
        const impact = JSON.parse(readFileSync(impactPath, 'utf8'));
        if (impact.base) return { base: impact.base, source: 'plan impact' };
      } catch {
        // A corrupt impact record falls through to the repository base.
      }
    }
  }
  const mergeBase = git(root, ['merge-base', 'HEAD', 'origin/main']);
  return { base: mergeBase ?? 'HEAD', source: mergeBase ? 'merge-base' : 'fallback HEAD' };
}

export function gitRef(root, ref) {
  return git(root, ['rev-parse', ref]);
}

// The checked-out branch name, or null when HEAD is detached or git is unavailable.
export function currentBranch(root) {
  const name = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return name && name !== 'HEAD' ? name : null;
}

// The full commit id for a ref or a base value; the value itself when it does not resolve.
export function commitOf(root, base) {
  if (/^[0-9a-f]{40}$/.test(String(base ?? ''))) return base;
  return gitRef(root, base) ?? base ?? null;
}
