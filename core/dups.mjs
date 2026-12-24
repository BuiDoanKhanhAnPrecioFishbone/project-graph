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

const FILTER_SLACK = 1e-9;

function asSet(value) {
  return value instanceof Set ? value : new Set(tokensOf(value));
}

// Jaccard of two token Sets. It walks the smaller Set and copies neither one.
function jaccardSets(left, right) {
  if (!left.size && !right.size) return 1;
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  let intersection = 0;
  for (const token of small) if (large.has(token)) intersection++;
  return intersection / (left.size + right.size - intersection || 1);
}

function jaccard(a = [], b = []) {
  return jaccardSets(asSet(a), asSet(b));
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

const bodyFloor = (dup) => Math.min(dup.bodyThreshold, dup.nameBodyThreshold);

// Set-level view of one symbol, built once per findDuplicates call.
export function entryOf(symbol) {
  return {
    symbol,
    anchor: anchor(symbol),
    body: new Set(tokensOf(symbol.bodyTokens)),
    shape: new Set(tokensOf(shapeOf(symbol))),
  };
}

// The duplicate rule for one pair: body Jaccard passes bodyThreshold (or nameBodyThreshold with the same name),
// or shape Jaccard passes shapeThreshold.
export function scoreEntries(current, other, dup) {
  const body = jaccardSets(current.body, other.body);
  const shape = jaccardSets(current.shape, other.shape);
  const sameName = normalizedName(current.symbol.name) === normalizedName(other.symbol.name);
  const rawPass = body >= dup.bodyThreshold || (sameName && body >= dup.nameBodyThreshold);
  const shapePass = shape >= dup.shapeThreshold;
  if (!rawPass && !shapePass) return null;
  return { body, shape, name: sameName, shapeOnly: !rawPass && shapePass };
}

// Jaccard(A, B) <= min(|A|, |B|) / max(|A|, |B|), so a size ratio below a path's threshold cannot pass that path.
function ratioCanPass(a, b, threshold) {
  if (a === 0 && b === 0) return true;
  return Math.min(a, b) / Math.max(a, b) >= threshold - FILTER_SLACK;
}

function sizeCanPass(current, other, dup) {
  return ratioCanPass(current.body.size, other.body.size, bodyFloor(dup)) ||
    ratioCanPass(current.shape.size, other.shape.size, dup.shapeThreshold);
}

// Prefix filter for one token path (exact for Jaccard). Tokens are ordered rarest first, by document frequency over
// the existing symbols and then by text. Two sets with Jaccard >= t always share a token in their prefixes of length
// |s| - ceil(t|s|) + 1, so the index holds only those prefixes. A threshold that is not positive turns the path off:
// every existing symbol is a candidate. Empty sets are kept apart, because two empty sets have Jaccard 1.
function buildPathIndex(entries, pick, threshold) {
  if (!(threshold > 0)) {
    const everyone = entries.map((_, index) => index);
    return { query: () => everyone };
  }
  const frequency = new Map();
  for (const entry of entries) {
    for (const token of pick(entry)) frequency.set(token, (frequency.get(token) ?? 0) + 1);
  }
  const byRarity = (a, b) => (frequency.get(a) ?? 0) - (frequency.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0);
  // A rank per indexed token, rarest first. A token no existing symbol has gets -1 and sorts first; it can never
  // match, and every common token still has the same rank on both sides, which is all the filter needs.
  const rankOf = new Map([...frequency.keys()].sort(byRarity).map((token, rank) => [token, rank]));
  const prefixOf = (set) => {
    const ranks = [...set].map((token) => rankOf.get(token) ?? -1).sort((a, b) => a - b);
    const length = Math.max(1, set.size - Math.ceil(threshold * set.size - FILTER_SLACK) + 1);
    return ranks.slice(0, length);
  };
  const postings = new Array(rankOf.size);
  const emptyEntries = [];
  entries.forEach((entry, index) => {
    const set = pick(entry);
    if (!set.size) {
      emptyEntries.push(index);
      return;
    }
    for (const rank of prefixOf(set)) (postings[rank] ??= []).push(index);
  });
  return {
    query(set) {
      if (!set.size) return emptyEntries;
      const found = [];
      for (const rank of prefixOf(set)) {
        if (rank < 0) continue;
        for (const index of postings[rank] ?? []) found.push(index);
      }
      return found;
    },
  };
}

// Every (current, other) pair that passes the duplicate rule, in `existing` order for each current. The prefix and
// size filters only skip pairs that cannot pass, so the result equals an all-pairs scan.
export function candidatePairs(currents, existing, dup = DEFAULTS) {
  const bodyIndex = buildPathIndex(existing, (entry) => entry.body, bodyFloor(dup));
  const shapeIndex = buildPathIndex(existing, (entry) => entry.shape, dup.shapeThreshold);
  const pairs = [];
  for (const current of currents) {
    const indices = [...new Set([...bodyIndex.query(current.body), ...shapeIndex.query(current.shape)])]
      .sort((a, b) => a - b);
    for (const index of indices) {
      const other = existing[index];
      if (current.anchor === other.anchor) continue;
      if (current.symbol.filePath === other.symbol.filePath && current.symbol.name === other.symbol.name) continue;
      if (!sizeCanPass(current, other, dup)) continue;
      const match = scoreEntries(current, other, dup);
      if (match) pairs.push({ current, other, match });
    }
  }
  return pairs;
}

export function findDuplicates(changed, all, config = {}, twins = { groups: [], distinct: [] }, plan = null) {
  const dup = { ...DEFAULTS, ...(config.dup ?? {}) };
  const excluded = [...(config.exclude ?? []), ...(dup.exclude ?? [])];
  const candidates = [];
  let dismissed = 0;
  const dismissedPairs = [];
  const existing = all.filter((symbol) => eligible(symbol, config, excluded)).map(entryOf);
  const currents = changed.filter((symbol) =>
    (symbol.change == null || symbol.change === 'added') && eligible(symbol, config, excluded)).map(entryOf);
  for (const { current, other, match } of candidatePairs(currents, existing, dup)) {
    const currentAnchor = current.anchor;
    if (isDistinct(current.symbol, other.symbol, twins)) {
      dismissed++;
      dismissedPairs.push({ newAnchor: currentAnchor, existingAnchor: other.anchor });
      continue;
    }
    const group = twinGroup(other.anchor, twins);
    const currentGroup = twinGroup(currentAnchor, twins);
    if (areTwinAnchors(currentAnchor, other.anchor, twins)) continue;
    const suggestGroup = group && currentGroup?.id !== group.id;
    candidates.push({
      newAnchor: currentAnchor,
      existingAnchor: other.anchor,
      existingFile: other.symbol.filePath,
      existingStart: other.symbol.startLine,
      existingEnd: other.symbol.endLine,
      body: match.body,
      shape: match.shape,
      name: match.name,
      shapeOnly: match.shapeOnly,
      suggestion: suggestGroup ? `add ${currentAnchor} to twin group ${group.id}` : '',
      note: plan?.reuse?.some((reuse) => reuse === other.anchor) ? 'plan said reuse it' : '',
    });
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
  result.dismissedPairs = dismissedPairs;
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
