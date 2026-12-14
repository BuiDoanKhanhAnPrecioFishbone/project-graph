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
