import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const routePattern = /^([a-z]+)\s+(.+)$/i;

function anchorMatches(actual, planned) {
  const aRoute = routePattern.exec(actual);
  const pRoute = routePattern.exec(planned);
  if (aRoute && pRoute) {
    const path = pRoute[2].split('/').filter(Boolean).map((s) => s.startsWith('{') ? '[^/]+' : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/');
    return aRoute[1].toLowerCase() === pRoute[1].toLowerCase() &&
      new RegExp(`^/${path}/?$`, 'i').test(aRoute[2]);
  }

  return actual === planned;
}

export function selectedPlanAnchors(plan, step) {
  const steps = step == null ? plan.steps : plan.steps.filter((s) => Number(s.n) === Number(step));
  const selected = { add: [], modify: [], remove: [] };
  for (const item of steps) for (const key of Object.keys(selected)) selected[key].push(...(item.delta?.[key] ?? []));
  return selected;
}

export function comparePlan(actualNodes, plan, step, allChangedNodes = actualNodes) {
  if (!plan) return { actual: actualNodes.map((n) => ({ ...n })), plannedMissing: [], exitCode: 0 };
  const selected = selectedPlanAnchors(plan, step);
  const all = [...selected.add.map((anchor) => ({ anchor, change: 'added' })),
    ...selected.modify.map((anchor) => ({ anchor, change: 'modified' })),
    ...selected.remove.map((anchor) => ({ anchor, change: 'removed' }))];
  const matchFor = (node) => all.find((planned) => anchorMatches(node.anchor, planned.anchor) &&
    (planned.change === node.change || (planned.change === 'added' && node.change === 'modified')));
  const actual = actualNodes.map((node) => {
    const match = matchFor(node);
    return { ...node, status: match ? 'planned' : 'NOT PLANNED', plannedAnchor: match?.anchor };
  });
  const internalPlanned = allChangedNodes
    .filter((node) => node.surface === false)
    .map((node) => ({ node, match: matchFor(node) }))
    .filter(({ match }) => match)
    .map(({ node, match }) => ({ ...node, status: 'planned', plannedAnchor: match.anchor }));
  const plannedMissing = all.filter((planned) => !allChangedNodes.some((node) => anchorMatches(node.anchor, planned.anchor) &&
    (node.change === planned.change || (planned.change === 'added' && node.change === 'modified'))))
    .map((planned) => ({ ...planned, status: 'PLANNED NOT DONE' }));
  return {
    actual: [...actual, ...internalPlanned],
    plannedMissing,
    exitCode: actual.some((n) => n.status === 'NOT PLANNED') || plannedMissing.length ? 1 : 0,
  };
}

export function selectedPlanSteps(plan, step) {
  const steps = plan?.steps ?? [];
  return step == null ? steps : steps.filter((item) => Number(item.n) === Number(step));
}

export function planAnchors(plan, step) {
  const selected = selectedPlanSteps(plan, step);
  return {
    add: [...new Set(selected.flatMap((item) => item.delta?.add ?? []))],
    modify: [...new Set(selected.flatMap((item) => item.delta?.modify ?? []))],
    remove: [...new Set(selected.flatMap((item) => item.delta?.remove ?? []))],
    reuse: [...new Set(selected.flatMap((item) => item.reuse ?? []))],
  };
}

function normalized(value) {
  if (Array.isArray(value)) return value.map(normalized);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalized(value[key])]));
}

export function planHash(plan) {
  return createHash('sha1').update(JSON.stringify(normalized(plan))).digest('hex');
}

export function readPlan(root, id) {
  const path = join(root, '.graph', 'plans', id, 'plan.json');
  if (!existsSync(path)) throw new Error(`Missing plan: ${id}`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function planStep(plan, step) {
  const selected = selectedPlanSteps(plan, step);
  if (!selected.length) throw new Error(`Plan ${plan.id ?? '<unknown>'} has no step ${step}`);
  return selected[0];
}

export function nameTokens(name) {
  return new Set(String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((token) => token.toLowerCase())
    .filter(Boolean));
}

export function jaccard(left, right) {
  const a = nameTokens(left);
  const b = nameTokens(right);
  const union = new Set([...a, ...b]).size;
  if (!union) return 0;
  return [...a].filter((token) => b.has(token)).length / union;
}

export { anchorMatches };
