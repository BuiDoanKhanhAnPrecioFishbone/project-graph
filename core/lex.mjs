// Scoped lexical helpers shared by the C# and TypeScript readers of the flow-graph extractor.
//
// This is NOT a parser. sanitize() returns a "code" view of the raw text in which comments and literal contents are
// blanked, so regexes and brace matching are not fooled by strings. Every offset in the code view is the same offset in
// the raw text, which lets the extractor quote the raw source verbatim and cite exact line numbers.
// Known blind spots of this approach (macros, regex literals, nested quotes in JSX text) are listed in README.md.

export function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, '\n');
}

const REGEX_PREFIX_WORDS = new Set([
  'case', 'delete', 'do', 'else', 'export', 'instanceof', 'in', 'of', 'return', 'throw', 'typeof', 'void', 'yield',
]);

function looksLikeRegexLiteral(raw, index) {
  let cursor = index - 1;
  while (cursor >= 0 && /\s/.test(raw[cursor])) cursor--;
  if (cursor < 0) return true;
  if (raw[cursor] === '<') return false;
  if ('([{=,:;!&|?+\-*%^~<>'.includes(raw[cursor])) return true;
  const word = raw.slice(0, cursor + 1).match(/[A-Za-z_$][\w$]*$/)?.[0];
  return word ? REGEX_PREFIX_WORDS.has(word) : false;
}

function regexLiteralEnd(raw, start) {
  let inClass = false;
  for (let cursor = start + 1; cursor < raw.length; cursor++) {
    const character = raw[cursor];
    if (character === '\\') {
      cursor++;
      continue;
    }
    if (character === '\n') return -1;
    if (character === '[') inClass = true;
    else if (character === ']') inClass = false;
    else if (character === '/' && !inClass) {
      cursor++;
      while (cursor < raw.length && /[A-Za-z]/.test(raw[cursor])) cursor++;
      return cursor;
    }
  }
  return -1;
}

export function sanitize(raw, lang) {
  const n = raw.length;
  const out = raw.split('');
  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < n) {
    const c = raw[i];
    const d = raw[i + 1];
    if (c === '/' && d === '/') {
      let j = raw.indexOf('\n', i);
      if (j < 0) j = n;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '/' && d === '*') {
      let j = raw.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      blank(i, j);
      i = j;
      continue;
    }
    if (lang !== 'cs' && c === '/' && looksLikeRegexLiteral(raw, i)) {
      const end = regexLiteralEnd(raw, i);
      if (end > i) {
        blank(i, end);
        i = end;
        continue;
      }
    }
    if (lang === 'cs') {
      const lit = csLiteralEnd(raw, i);
      if (lit) {
        blank(lit.from, lit.to);
        i = lit.next;
        continue;
      }
    } else if (c === '`') {
      const close = skipTemplate(raw, i + 1);
      blank(i + 1, close);
      i = close + 1;
      continue;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && raw[j] !== c && raw[j] !== '\n') {
        if (raw[j] === '\\') j++;
        j++;
      }
      blank(i + 1, j);
      i = j + 1;
      continue;
    }
    i++;
  }
  return out.join('');
}

function csLiteralEnd(raw, i) {
  const n = raw.length;
  if (raw[i] === '"' && raw.startsWith('"""', i)) {
    let j = raw.indexOf('"""', i + 3);
    j = j < 0 ? n : j;
    return { from: i + 3, to: j, next: Math.min(n, j + 3) };
  }
  let p = i;
  while (p < n && (raw[p] === '@' || raw[p] === '$')) p++;
  if (p > i && raw[p] === '"') {
    const verbatim = raw.slice(i, p).includes('@');
    let j = p + 1;
    if (verbatim) {
      while (j < n) {
        if (raw[j] === '"') {
          if (raw[j + 1] === '"') {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
    } else {
      while (j < n && raw[j] !== '"' && raw[j] !== '\n') {
        if (raw[j] === '\\') j++;
        j++;
      }
    }
    return { from: p + 1, to: j, next: j + 1 };
  }
  if (raw[i] === '"' || raw[i] === "'") {
    let j = i + 1;
    while (j < n && raw[j] !== raw[i] && raw[j] !== '\n') {
      if (raw[j] === '\\') j++;
      j++;
    }
    return { from: i + 1, to: j, next: j + 1 };
  }
  return null;
}

// Index of the closing backtick of a template literal whose body starts at j (nested ${} and templates handled).
function skipTemplate(raw, j) {
  const n = raw.length;
  while (j < n) {
    const ch = raw[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === '`') return j;
    if (ch === '$' && raw[j + 1] === '{') {
      j = skipToBrace(raw, j + 2) + 1;
      continue;
    }
    j++;
  }
  return n;
}

// Index of the '}' that closes a ${ expression whose code starts at j.
function skipToBrace(raw, j) {
  const n = raw.length;
  let depth = 0;
  while (j < n) {
    const ch = raw[j];
    if (ch === '`') {
      j = skipTemplate(raw, j + 1) + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let k = j + 1;
      while (k < n && raw[k] !== ch && raw[k] !== '\n') {
        if (raw[k] === '\\') k++;
        k++;
      }
      j = k + 1;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      if (depth === 0) return j;
      depth--;
    }
    j++;
  }
  return n;
}

function lineOfIndex(starts, idx) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= idx) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

// Builds the per-file view used by every extractor: code view, line starts, brace/paren matches and brace depth.
export function indexFile(rel, raw, lang) {
  const code = sanitize(raw, lang);
  const n = code.length;
  const starts = [0];
  for (let k = 0; k < n; k++) if (raw[k] === '\n') starts.push(k + 1);
  const braceMatch = new Int32Array(n).fill(-1);
  const parenMatch = new Int32Array(n).fill(-1);
  const depth = new Int32Array(n + 1);
  const bstack = [];
  const pstack = [];
  let d = 0;
  for (let k = 0; k < n; k++) {
    depth[k] = d;
    const ch = code[k];
    if (ch === '{') {
      bstack.push(k);
      d++;
    } else if (ch === '}') {
      d = Math.max(0, d - 1);
      const o = bstack.pop();
      if (o !== undefined) braceMatch[o] = k;
    } else if (ch === '(') {
      pstack.push(k);
    } else if (ch === ')') {
      const o = pstack.pop();
      if (o !== undefined) parenMatch[o] = k;
    }
  }
  depth[n] = d;
  return {
    rel,
    raw,
    code,
    n,
    starts,
    braceMatch,
    parenMatch,
    depth,
    lineOf: (idx) => lineOfIndex(starts, idx),
  };
}

// Splits code[from, to) on a separator at nesting level zero (parens, brackets, braces). Returns [start, end) pairs.
export function splitTopLevel(code, from, to, sep = ',') {
  const parts = [];
  let depth = 0;
  let start = from;
  for (let k = from; k < to; k++) {
    const ch = code[k];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === sep && depth === 0) {
      parts.push([start, k]);
      start = k + 1;
    }
  }
  parts.push([start, to]);
  return parts;
}

export function squish(text) {
  return text.replace(/\s+/g, ' ').trim();
}
