import { symbolAnchor } from './delta.mjs';
import { matchesGlob } from './config.mjs';
import { areTwinAnchors, twinGroupForAnchor } from './twins.mjs';

const DEFAULTS = { minLines: 4, bodyThreshold: 0.75, shapeThreshold: 0.9, nameBodyThreshold: 0.45 };
const PREFIX = /^(get|fetch|load|read|use|compute|count|build|to|is|has)/i;

function anchor(symbol) {
  return symbol.anchor ?? symbolAnchor(symbol);
}

function normalizedName(name) {
  const value = String(name ?? '');
  const stripped = value.replace(PREFIX, '');
  return (stripped || value).toLowerCase();
}

const tokensOf = (value) => Array.isArray(value) ? value : value instanceof Set ? [...value] : String(value ?? '').split('\u0000').filter(Boolean);
const shapeOf = (symbol) => symbol.bodyShapeTokens ?? symbol.bodyTokens;

function jaccard(a = [], b = []) {
  const left = new Set(tokensOf(a));
  const right = new Set(tokensOf(b));
  if (!left.size && !right.size) return 1;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection++;
  return intersection / (left.size + right.size - intersection || 1);
}

function isTest(symbol, config = {}) {
  return matchesGlob(symbol.filePath ?? '', config.testGlobs ?? ['**/*.test.*', '**/tests/**', 'api.Tests/**']);
}

function isConstructor(symbol) {
  return symbol.kind === 'Method' &&
    (symbol.name === 'constructor' || (symbol.className && symbol.name === symbol.className));
}

function isDistinct(a, b, twins) {
  const pair = [anchor(a), anchor(b)];
  return (twins.distinct ?? []).some((distinct) =>
    (distinct[0] === pair[0] && distinct[1] === pair[1]) ||
    (distinct[0] === pair[1] && distinct[1] === pair[0]));
}

function twinGroup(anchorValue, twins) {
  return twinGroupForAnchor(anchorValue, twins);
}

function eligible(symbol, config, exclude) {
  return (symbol.kind === 'Function' || symbol.kind === 'Method') &&
    (symbol.lines ?? (symbol.endLine - symbol.startLine + 1)) >= (config.dup?.minLines ?? DEFAULTS.minLines) &&
  ((symbol.bodyTokens?.length ?? 0) > 0 || (symbol.bodyShapeTokens?.length ?? 0) > 0) &&
    !isTest(symbol, config) &&
    !isConstructor(symbol) &&
    !matchesGlob(symbol.filePath ?? '', exclude ?? []);
}

function candidate(symbol, other, dup) {
  const currentLines = symbol.lines ?? symbol.endLine - symbol.startLine + 1;
  const otherLines = other.lines ?? other.endLine - other.startLine + 1;
  if (Math.max(currentLines, otherLines) / Math.max(1, Math.min(currentLines, otherLines)) > 3) return null;
  const body = jaccard(symbol.bodyTokens, other.bodyTokens);
  const shape = jaccard(shapeOf(symbol), shapeOf(other));
  const sameName = normalizedName(symbol.name) === normalizedName(other.name);
  const rawPass = body >= dup.bodyThreshold || (sameName && body >= dup.nameBodyThreshold);
  const shapePass = shape >= dup.shapeThreshold;
  if (!rawPass && !shapePass) return null;
  return { body, shape, name: sameName, shapeOnly: !rawPass && shapePass };
}

export function findDuplicates(changed, all, config = {}, twins = { groups: [], distinct: [] }, plan = null) {
  const dup = { ...DEFAULTS, ...(config.dup ?? {}) };
  const excluded = [...(config.exclude ?? []), ...(dup.exclude ?? [])];
  const candidates = [];
  let dismissed = 0;
  const existing = all.filter((symbol) => eligible(symbol, config, excluded));
  const tokenSets = new Map(existing.map((symbol) => [symbol, {
    body: new Set(tokensOf(symbol.bodyTokens)),
    shape: new Set(tokensOf(shapeOf(symbol))),
  }]));
  const tokenOwners = new Map();
  for (const symbol of existing) {
    const tokens = tokenSets.get(symbol);
    for (const token of new Set([...tokens.body, ...tokens.shape])) {
      if (!tokenOwners.has(token)) tokenOwners.set(token, []);
      tokenOwners.get(token).push(symbol);
    }
  }
  for (const current of changed.filter((symbol) =>
    (symbol.change == null || symbol.change === 'added') && eligible(symbol, config, excluded))) {
    const currentAnchor = anchor(current);
    const currentTokens = {
      body: new Set(tokensOf(current.bodyTokens)),
      shape: new Set(tokensOf(shapeOf(current))),
    };
    const possible = new Set();
    for (const token of new Set([...currentTokens.body, ...currentTokens.shape])) {
      for (const other of tokenOwners.get(token) ?? []) possible.add(other);
    }
    for (const other of existing) {
      if (!possible.has(other)) continue;
      if (currentAnchor === anchor(other)) continue;
      if (current.filePath === other.filePath && current.name === other.name) continue;
      const otherTokens = tokenSets.get(other);
      const body = jaccard(currentTokens.body, otherTokens.body);
      const shape = jaccard(currentTokens.shape, otherTokens.shape);
      const sameName = normalizedName(current.name) === normalizedName(other.name);
      const rawPass = body >= dup.bodyThreshold || (sameName && body >= dup.nameBodyThreshold);
      const shapePass = shape >= dup.shapeThreshold;
      const match = !rawPass && !shapePass ? null : {
        body, shape, name: sameName, shapeOnly: !rawPass && shapePass,
      };
      if (!match) continue;
      if (isDistinct(current, other, twins)) {
        dismissed++;
        continue;
      }
      const group = twinGroup(anchor(other), twins);
      const currentGroup = twinGroup(currentAnchor, twins);
      if (areTwinAnchors(currentAnchor, anchor(other), twins)) continue;
      const suggestGroup = group && currentGroup?.id !== group.id;
      candidates.push({
        newAnchor: currentAnchor,
        existingAnchor: anchor(other),
        existingFile: other.filePath,
        existingStart: other.startLine,
        existingEnd: other.endLine,
        body: match.body,
        shape: match.shape,
        name: match.name,
        shapeOnly: match.shapeOnly,
        suggestion: suggestGroup ? `add ${currentAnchor} to twin group ${group.id}` : '',
        note: plan?.reuse?.some((reuse) => reuse === anchor(other)) ? 'plan said reuse it' : '',
      });
    }
  }
  const unique = new Map();
  for (const item of candidates) {
    const key = `${item.newAnchor}|${item.existingAnchor}`;
    if (!unique.has(key) || unique.get(key).body < item.body) unique.set(key, item);
  }
  const byNew = new Map();
  for (const item of unique.values()) {
    if (!byNew.has(item.newAnchor)) byNew.set(item.newAnchor, []);
    byNew.get(item.newAnchor).push(item);
  }
  const result = [...byNew.values()].flatMap((items) => items.sort((a, b) => b.body - a.body).slice(0, 3));
  result.dismissed = dismissed;
  return result;
}

export function auditDuplicates(all, config = {}, twins = { groups: [], distinct: [] }, minBody = 0, includeTwins = false) {
  const dup = { ...DEFAULTS, ...(config.dup ?? {}) };
  const symbols = all.filter((symbol) => eligible(symbol, config, [...(config.exclude ?? []), ...(dup.exclude ?? [])]));
  const tokenOwners = new Map();
  for (const symbol of symbols) {
    for (const token of new Set([...tokensOf(symbol.bodyTokens), ...tokensOf(shapeOf(symbol))])) {
      if (!tokenOwners.has(token)) tokenOwners.set(token, []);
      tokenOwners.get(token).push(symbol);
    }
  }
  const rareLimit = Math.max(1, Math.ceil(symbols.length * 0.01));
  const rare = new Map([...tokenOwners].filter(([, owners]) => owners.length <= rareLimit));
  const seen = new Set();
  const pairs = [];
  for (const symbol of symbols) {
    const candidates = new Set();
    for (const token of new Set(tokensOf(symbol.bodyTokens))) {
      for (const other of rare.get(token) ?? []) candidates.add(other);
    }
    const symbolGroup = twinGroup(anchor(symbol), twins);
    if (symbolGroup) {
      for (const other of symbols) {
        if (other !== symbol && areTwinAnchors(anchor(symbol), anchor(other), twins)) candidates.add(other);
      }
    }
    for (const other of candidates) {
      if (symbol === other || symbol.filePath === other.filePath) continue;
      const key = [anchor(symbol), anchor(other)].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const sameTwin = areTwinAnchors(anchor(symbol), anchor(other), twins);
      const match = candidate(symbol, other, dup);
      const effective = match ?? (sameTwin ? {
        body: jaccard(symbol.bodyTokens, other.bodyTokens),
        shape: jaccard(shapeOf(symbol), shapeOf(other)),
        name: normalizedName(symbol.name) === normalizedName(other.name),
        shapeOnly: false,
      } : null);
      if (!effective || (!sameTwin && effective.body < minBody)) continue;
      if (sameTwin && !includeTwins) {
        pairs.hiddenTwinPairs = (pairs.hiddenTwinPairs ?? 0) + 1;
        continue;
      }
      const pair = {
        left: anchor(symbol),
        right: anchor(other),
        body: effective.body,
        shape: effective.shape,
        shapeOnly: effective.shapeOnly,
        name: effective.name,
        twin: null,
        distinct: isDistinct(symbol, other, twins),
      };
      const leftGroup = twinGroup(pair.left, twins);
      const rightGroup = twinGroup(pair.right, twins);
      pair.twin = leftGroup && rightGroup && leftGroup.id === rightGroup.id
        ? leftGroup.id
        : leftGroup?.id ?? rightGroup?.id ?? null;
      pairs.push(pair);
    }
  }
  pairs.hiddenTwinPairs ??= 0;
  return pairs.sort((a, b) => (a.twin ? -1 : 0) - (b.twin ? -1 : 0) || b.body - a.body);
}

export function formatDuplicate(item) {
  if (item.shapeOnly) return `dup ${item.newAnchor} ~ ${item.existingAnchor} (same shape ${item.shape.toFixed(2)}, names differ.)`;
  const name = item.name ? ', name' : '';
  const note = item.note ? ` - ${item.note}` : '';
  const suggestion = item.suggestion ? ` (${item.suggestion})` : '';
  return `dup ${item.newAnchor} ~ ${item.existingAnchor} (body ${item.body.toFixed(2)}${name})${suggestion}${note}`;
}

export { jaccard, normalizedName };
