// C# scoped reader for the CV flow-graph extractor.
//
// What it does: indexes types, members, constructor/field types, Entity Framework DbSets, DI registrations and
// controller routes across api/**/*.cs; and, per method body, lists invocation sites with the enclosing condition
// scopes (if/else/catch/try/loop/lambda/switch) and return/throw statements.
//
// What it does NOT do: overload resolution beyond arity and literal type checks, generics, properties, local
// functions, delegates, reflection, partial classes, conditional compilation, source generators or inheritance from
// framework types. Each of those is either reported as unresolved by the caller or listed as a blind spot.

import { indexFile, splitTopLevel, squish, sanitize } from '../../core/lex.mjs';

export const id = 'csharp';
export const version = '18';
export const extensions = ['.cs'];

const tokens = (text) => [...text.matchAll(/[A-Za-z_$][\w$]*/g)].map((match) => match[0]);
const bodyTokens = (safe, start, end) => tokens(safe.slice(start, end));
const IDENTIFIER = /^[A-Za-z_][\w$]*/;
const OPERATORS = ['>>=', '<<=', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '<<', '>>', '??='];

function parameterNames(text) {
  return parseParamList(text).map((param) => param.name);
}

function matchingOpenParen(safe, close) {
  let depth = 0;
  for (let index = close; index >= 0; index--) {
    if (safe[index] === ')') depth++;
    else if (safe[index] === '(') {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function matchingCloseParen(safe, open) {
  let depth = 0;
  for (let index = open; index < safe.length; index++) {
    if (safe[index] === '(') depth++;
    else if (safe[index] === ')') {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function ownParameterText(safe, start, symbolName) {
  if (!symbolName) return null;
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declaration = new RegExp(`\\b${escaped}\\b\\s*\\(`, 'g');
  let candidate = null;
  for (const match of safe.slice(0, start).matchAll(declaration)) {
    const open = match.index + match[0].lastIndexOf('(');
    const close = matchingCloseParen(safe, open);
    if (close < 0 || close >= start) continue;
    if (!/^\s*(?:where\b[\s\S]*?)?\s*$/.test(safe.slice(close + 1, start))) continue;
    candidate = [open, close];
  }
  if (candidate) return safe.slice(candidate[0] + 1, candidate[1]);
  const match = declaration.exec(safe.slice(start));
  if (!match) return null;
  const open = start + match.index + match[0].lastIndexOf('(');
  const close = matchingCloseParen(safe, open);
  return close >= 0 ? safe.slice(open + 1, close) : null;
}

function declaredNames(safe, start, end, symbolName = null) {
  const names = new Set();
  if (symbolName) names.add(symbolName);
  const parameters = ownParameterText(safe, start, symbolName);
  if (parameters !== null) for (const name of parameterNames(parameters)) names.add(name);
  const region = safe.slice(start, end);
  const localPattern = /\b(?:var|[A-Z][\w.]*(?:<[^;=(){}]*?>)?(?:\?|\[\])?|string|int|bool|long|double|object|Guid|DateTime|CancellationToken)\s+([A-Za-z_]\w*)\s*(?==|;|\bin\b|\))/g;
  for (const match of region.matchAll(localPattern)) names.add(match[1]);
  for (const match of region.matchAll(/\bout\s+(?:var|[A-Za-z_][\w.<>,?[\]]*)\s+([A-Za-z_]\w*)/g)) names.add(match[1]);
  for (const match of region.matchAll(/\bforeach\s*\(\s*(?:var|[A-Za-z_][\w.<>,?[\]]*)\s+([A-Za-z_]\w*)\s+in\b/g)) names.add(match[1]);
  for (const match of region.matchAll(/\bcatch\s*\(\s*(?:[A-Za-z_][\w.<>,?[\]]*)\s+([A-Za-z_]\w*)\s*\)/g)) names.add(match[1]);
  for (const match of region.matchAll(/(?:\(([^()]*)\)|\b([A-Za-z_]\w*))\s*=>/g)) {
    for (const name of parameterNames(match[1] ?? match[2])) names.add(name);
  }
  for (const match of region.matchAll(/\bis\s+[A-Za-z_][\w.<>,?[\]]*\s+([A-Za-z_]\w*)\b/g)) names.add(match[1]);
  for (const match of region.matchAll(/\bvar\s*\(([^)]*)\)\s*=/g)) {
    for (const name of match[1].split(',').map((item) => item.trim()).filter(Boolean)) names.add(name);
  }
  return names;
}

function lexicalTokens(raw, start, end) {
  const result = [];
  for (let index = start; index < end;) {
    const character = raw[index];
    if (/\s/.test(character)) {
      index++;
      continue;
    }
    if (character === '/' && raw[index + 1] === '/') {
      index = raw.indexOf('\n', index + 2);
      if (index < 0 || index >= end) break;
      continue;
    }
    if (character === '/' && raw[index + 1] === '*') {
      const close = raw.indexOf('*/', index + 2);
      index = close < 0 ? end : close + 2;
      continue;
    }
    if (character === '"' || character === "'") {
      const quote = character;
      let close = index + 1;
      while (close < end) {
        if (raw[close] === '\\') close += 2;
        else if (raw[close] === quote) { close++; break; }
        else close++;
      }
      result.push(raw.slice(index, close));
      index = close;
      continue;
    }
    const identifier = raw.slice(index).match(IDENTIFIER);
    if (identifier) {
      result.push(identifier[0]);
      index += identifier[0].length;
      continue;
    }
    const number = raw.slice(index).match(/^(?:\d+(?:\.\d+)?|0[xob][\da-f]+)/i);
    if (number) {
      result.push(number[0]);
      index += number[0].length;
      continue;
    }
    const operator = OPERATORS.find((item) => raw.startsWith(item, index));
    if (operator) {
      result.push(operator);
      index += operator.length;
      continue;
    }
    result.push(character);
    index++;
  }
  return result;
}

function bodyShapeTokens(raw, safe, start, end, symbolName = null) {
  const declared = declaredNames(safe, start, end, symbolName);
  const placeholders = new Map();
  let next = 1;
  const result = [];
  for (const token of lexicalTokens(raw, start, end)) {
    const previous = result.at(-1);
    if (declared.has(token) && previous !== '.') {
      if (!placeholders.has(token)) placeholders.set(token, `$${next++}`);
      result.push(placeholders.get(token));
    } else result.push(token);
  }
  return result;
}

export function symbols(rel, raw, sanitizeFn = sanitize) {
  const safe = sanitizeFn(raw, 'cs');
  const idx = indexCSharp([{ rel, raw }]);
  const result = [];
  for (const type of idx.types) {
    const kind = type.kind === 'interface' ? 'Interface' : 'Class';
    result.push({
      name: type.name, kind, filePath: rel, startLine: type.line, endLine: type.endLine,
      lines: type.endLine - type.line + 1,
      bodyTokens: bodyTokens(safe, type.start, type.bodyClose >= 0 ? type.bodyClose : raw.length),
    });
  }

  for (const method of idx.methods) {
    const start = method.body?.open ?? method.nameIdx;
    const end = method.body?.close ?? raw.length;
    result.push({
      name: method.name, kind: 'Method', className: method.typeName, filePath: rel,
      startLine: method.startLine, endLine: method.endLine,
      lines: method.endLine - method.startLine + 1, mods: method.mods, attrs: method.attrs,
      isStatic: method.isStatic,
      bodyTokens: bodyTokens(safe, start, end), bodyShapeTokens: bodyShapeTokens(raw, safe, start, end, method.name),
    });
  }
  for (const route of idx.routes) {
    const action = route.action;
    result.push({
      name: route.path, kind: 'Route', method: route.verb, filePath: rel,
      startLine: action.startLine, endLine: action.endLine, lines: action.endLine - action.startLine + 1,
      handler: `${route.controller}.${action.name}`, unresolved: route.unresolvedTemplate === true,
      bodyTokens: bodyTokens(safe, action.body?.open ?? action.nameIdx, action.body?.close ?? raw.length),
      bodyShapeTokens: bodyShapeTokens(raw, safe, action.body?.open ?? action.nameIdx, action.body?.close ?? raw.length),
    });
  }
  return result;
}

export function facts(rel, raw, sanitizeFn = sanitize) {
  const idx = indexCSharp([{ rel, raw }]);
  const symbolsResult = symbols(rel, raw, sanitizeFn);
  const fileInfo = fileMetadata(raw);
  const callSites = [];
  for (const method of idx.methods) {
    const analysis = analyseMethod(idx, method);
    for (const call of analysis.calls) {
      if (call.skip || BCL_STATIC.has(call.recvText?.split('.')[0])) continue;
      const receiver = resolveReceiver(idx, method, call.recvText, call.nameIdx, analysis);
      callSites.push({
        enclosing: `${method.typeName}.${method.name}`,
        name: call.name,
        receiver: call.recvText,
        receiverType: receiver.type,
        receiverVia: receiver.via,
        line: call.line,
      });
    }
  }
  return {
    symbols: symbolsResult,
    imports: [],
    callSites,
    metadata: {
      namespace: fileInfo.namespace,
      usings: fileInfo.usings,
      types: idx.types.map((type) => ({
        name: type.name,
        bases: type.bases,
        isStatic: type.isStatic,
        fields: [...type.fields.entries()].map(([name, value]) => ({ name, type: value.type })),
        primaryParams: type.primaryParams.map((param) => ({ name: param.name, type: param.type })),
        ctor: type.ctor?.params?.map((param) => ({ name: param.name, type: param.type })) ?? [],
      })),
      extensions: idx.methods
        .filter((method) => method.isStatic && method.params[0]?.raw?.startsWith('this '))
        .map((method) => ({
          name: method.name,
          className: method.typeName,
          extendedType: method.params[0].type,
          namespace: fileInfo.namespace,
        })),
      registrations: idx.registrations.map(({ iface, impl }) => ({ iface, impl })),
    },
  };
}

function fileMetadata(raw) {
  const namespaces = [...raw.matchAll(/\bnamespace\s+([A-Za-z_][\w.]*)/g)].map((match) => match[1]);
  const usings = [...raw.matchAll(/^\s*(?:global\s+)?using\s+([A-Za-z_][\w.]*)\s*;/gm)].map((match) => match[1]);
  return { namespace: namespaces.at(-1) ?? '', usings };
}

function declaredTypeAt(analysis, name, offset) {
  const declarations = analysis.locals.filter((local) => local.name === name && local.offset < offset);
  if (!declarations.length) return null;
  const types = [...new Set(declarations.map((local) => local.type ?? ''))];
  return types.length === 1 && types[0] ? types[0] : null;
}

function resolveReceiver(idx, method, receiver, offset, analysis) {
  if (!receiver) return { type: null, via: 'same-class' };
  if (receiver === 'this') return { type: method.typeName, via: 'same-class' };
  if (receiver === 'base') return { type: method.type.bases[0] ?? null, via: 'same-class' };
  const parts = splitChain(receiver).map(segmentName);
  const first = parts[0];
  const declaredReceiver = (name) => {
    const localType = declaredTypeAt(analysis, name, offset);
    if (localType) {
      return {
        type: localType,
        via: analysis.locals.find((local) => local.name === name && local.offset < offset)?.via ?? 'local',
      };
    }
    if (analysis.locals.some((local) => local.name === name && local.offset < offset)) return { type: null, via: 'local' };
    const parameter = method.params.find((item) => item.name === name);
    if (parameter) return { type: parameter.type, via: 'param' };
    const field = method.type?.fields?.get(name);
    if (field) return { type: field.type, via: 'field' };
    const primaryParameter = method.type?.primaryParams?.find((item) => item.name === name);
    if (primaryParameter) return { type: primaryParameter.type, via: 'field' };
    const ctorParameter = method.type?.ctor?.params?.find((item) => item.name === name);
    if (ctorParameter) return { type: ctorParameter.type, via: 'field' };
    return null;
  };
  if (parts.length === 2 && parts[0] === 'this') return declaredReceiver(parts[1]) ?? { type: null, via: null };
  if (parts.length === 1) {
    if (first === 'this') return { type: method.typeName, via: 'same-class' };
    if (first === 'base') return { type: method.type.bases[0] ?? null, via: 'same-class' };
    const resolved = declaredReceiver(first);
    if (resolved) return resolved;
  } else if (declaredReceiver(first)) {
    return { type: null, via: declaredReceiver(first).via };
  }
  if (parts.length > 1 && parts.every((part) => /^[A-Z]/.test(part))) {
    return { type: parts.at(-1), via: 'static' };
  }
  if (parts.length === 1 && /^[A-Z]/.test(first)) return { type: first, via: 'static' };
  return { type: null, via: null };
}

// Words that look like calls (`if (`, `return (`) but are not method invocations.
export const CS_KEYWORDS = new Set([
  'if', 'for', 'foreach', 'while', 'switch', 'catch', 'using', 'lock', 'return', 'await', 'new', 'typeof', 'nameof',
  'sizeof', 'default', 'when', 'throw', 'fixed', 'checked', 'unchecked', 'else', 'do', 'is', 'as', 'out', 'ref', 'in',
  'base', 'this', 'stackalloc', 'yield', 'lock', 'not', 'and', 'or',
]);

// Framework / BCL statics: calls on these receivers are noise for the flow graph (counted, not followed).
export const BCL_STATIC = new Set([
  'Task', 'ValueTask', 'Guid', 'Path', 'File', 'Directory', 'JsonSerializer', 'Math', 'Enumerable', 'Regex', 'string',
  'String', 'Convert', 'DateTime', 'DateTimeOffset', 'TimeSpan', 'Console', 'Encoding', 'StringComparer', 'Stopwatch',
  'Activity', 'Environment', 'Uri', 'Random', 'Debug', 'Array', 'List', 'Dictionary', 'HashSet', 'Interlocked',
  'Monitor', 'SHA256', 'StringBuilder', 'Enum', 'CultureInfo', 'Thread', 'Parallel', 'Lazy', 'KeyValuePair', 'Tuple',
  'Func', 'Action', 'Exception', 'ArgumentException', 'Nullable', 'CancellationToken', 'BitConverter',
  'Hangfire', 'ChangeTracker', 'Npgsql', 'char', 'int', 'long', 'double', 'decimal', 'float', 'byte', 'bool', 'object',
  'Object', 'Char', 'Int32', 'Int64', 'Double', 'Boolean', 'Byte', 'Decimal', 'ReferenceEquals', 'Buffer',
]);


// Collection / LINQ / string methods: noise when the receiver type is unknown (they never reach a repo service).
export const NOISE_METHODS = new Set([
  'Select', 'SelectMany', 'Where', 'Any', 'All', 'First', 'FirstOrDefault', 'Single', 'SingleOrDefault', 'Last',
  'LastOrDefault', 'ToList', 'ToArray', 'ToDictionary', 'ToHashSet', 'ToLookup', 'Concat', 'Distinct', 'OrderBy',
  'OrderByDescending', 'ThenBy', 'ThenByDescending', 'GroupBy', 'Include', 'ThenInclude', 'AsSplitQuery',
  'AsNoTracking', 'AsQueryable', 'Count', 'Sum', 'Max', 'Min', 'Average', 'Skip', 'Take', 'Append', 'Prepend', 'Zip',
  'Join', 'Contains', 'ContainsKey', 'TryGetValue', 'GetValueOrDefault', 'Add', 'AddRange', 'Remove', 'RemoveAll',
  'Insert', 'Clear', 'Split', 'Trim', 'TrimEnd', 'TrimStart', 'Replace', 'StartsWith', 'EndsWith', 'ToLower',
  'ToUpper', 'ToLowerInvariant', 'ToUpperInvariant', 'Format', 'Equals', 'GetHashCode', 'ToString', 'IsNullOrWhiteSpace',
  'IsNullOrEmpty', 'Substring', 'IndexOf', 'AppendLine', 'Normalize', 'Sort', 'Reverse', 'Keys', 'Values', 'CompareTo',
  'Parse', 'TryParse', 'GetType', 'Deconstruct', 'Cast', 'OfType', 'Reduce', 'Aggregate', 'ForEach', 'Net',
  'GetRequiredService', 'GetService', 'Dispose', 'DisposeAsync', 'Flush', 'Close', 'Write', 'WriteLine', 'Read',
  'ReadAsync', 'Append', 'Key', 'Load', 'Save', 'Test', 'Matches',
]);

// Controller helpers that build HTTP responses. Their calls are framework noise; the response itself is an
// EXCEPTION-kind outcome of the enclosing method (see responseFromText).
export const FRAMEWORK_RESPONSE = new Set([
  'Ok', 'BadRequest', 'NotFound', 'Conflict', 'Problem', 'StatusCode', 'Unauthorized', 'Forbid', 'File', 'Accepted',
  'NoContent', 'Created', 'CreatedAtAction', 'UnprocessableEntity', 'ValidationProblem', 'PhysicalFile',
]);

const RESPONSE_BY_NAME = { BadRequest: 400, Unauthorized: 401, Forbid: 403, NotFound: 404, Conflict: 409,
  UnprocessableEntity: 422, ValidationProblem: 400, InternalServerError: 500 };
const RESPONSE_BY_STATUS_NAME = { BadRequest: 400, Unauthorized: 401, Forbidden: 403, NotFound: 404, Conflict: 409,
  UnprocessableEntity: 422, InternalServerError: 500 };

const MOD = '(?:\\b(?:public|private|protected|internal|static|async|virtual|override|sealed|new|readonly|partial|extern|unsafe|abstract)\\s+)*';
const RET = '(?:\\([^;{}]*\\)\\??|[A-Za-z_][\\w.]*(?:\\s*<[^;{}=]*?>)?(?:\\?|\\[\\])?)';
const METHOD_RE = new RegExp(
  `((?:\\[[^\\]\\n]*\\]\\s*)*)(${MOD})(${RET})\\s+([A-Za-z_]\\w*)\\s*(<[^;{}()]*?>)?\\s*\\(([^;{}]*?)\\)\\s*(?:where\\b[^{;=]*?)?(\\{|=>|;)`,
  'dg',
);
const CTOR_RE = /((?:\[[^\]\n]*\]\s*)*)((?:\b(?:public|private|protected|internal)\s+)+)([A-Za-z_]\w*)\s*\(([^;{}]*?)\)\s*(?::\s*(?:base|this)\s*\([^;{}]*\)\s*)?(\{|=>)/dg;
const FIELD_RE = /((?:\[[^\]\n]*\]\s*)*)((?:\b(?:public|private|protected|internal|static|readonly|volatile)\s+)+)([A-Za-z_][\w.]*(?:\s*<[^;{}()=]*?>)?(?:\?|\[\])?)\s+([A-Za-z_]\w*)\s*(?:=[^;{}]*)?;/dg;
const TYPE_RE = /\b(class|interface|record|struct)\s+([A-Za-z_]\w*)(\s*<[^<>{};]*>)?/g;
const REG_RE = /\b(?:TryAdd|Add)(Scoped|Singleton|Transient)\s*<\s*([A-Za-z_][\w.]*)\s*(?:,\s*([A-Za-z_][\w.]*)\s*)?>\s*\(/g;
const REG_ANY_RE = /\b(?:TryAdd|Add)(?:Scoped|Singleton|Transient)\s*</g;
const LOCAL_RE = /(?<![\w.])(var|[A-Z][\w.]*(?:<[^;=(){}]*?>)?(?:\?|\[\])?|string|int|bool|long|double|object|Guid|DateTime|CancellationToken)\s+([a-z_]\w*)\s*(=|;|\bin\b)/g;
const CALL_RE = /\b([A-Za-z_]\w*)\s*(<[^<>();{}=]*>)?\s*\(/g;
const VERB_RE = /\[(HttpGet|HttpPost|HttpPut|HttpPatch|HttpDelete|HttpHead|HttpOptions)(?:\(\s*"([^"]*)"\s*\))?\s*\]/g;

// `Foo<Bar>` -> `Foo<Bar>`; `Acme.Api.Services.IFoo?` -> `Acme.Api.Services.IFoo`.
export function normalizeType(text) {
  return squish(String(text ?? ''))
    .replace(/^global::/, '')
    .replace(/\?(?=\s*($|[>,\]]))/g, '')
    .replace(/\s*<\s*/g, '<')
    .replace(/\s*>/g, '>')
    .replace(/,\s*/g, ', ')
    .trim();
}

// `Acme.Api.Services.ICoreValueEnricher<X>` -> `ICoreValueEnricher`.
export function baseName(type) {
  if (!type) return '';
  return type.replace(/<.*$/s, '').split('.').pop().trim();
}

// Generic argument list of a type: `Task<Foo<Bar>>` -> `Foo<Bar>`; `Task<Foo>` -> `Foo`; otherwise null.
export function genericArg(type) {
  const m = /^[\w.]+<(.*)>$/s.exec(type ?? '');
  return m ? m[1].trim() : null;
}

function splitString(text, sep) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let k = 0; k < text.length; k++) {
    const ch = text[k];
    if ('([{<'.includes(ch)) depth++;
    else if (')]}>'.includes(ch)) depth--;
    else if (ch === sep && depth === 0) {
      parts.push(text.slice(start, k));
      start = k + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

export function parseParamList(text) {
  if (!text || !text.trim()) return [];
  const out = [];
  for (const part of splitString(text, ',')) {
    let s = part.replace(/\[[^\]]*\]/g, '').trim();
    s = s.replace(/^(this|ref|out|in|params|readonly)\s+/, '').trim();
    let def = null;
    const eq = findTopEquals(s);
    if (eq >= 0) {
      def = s.slice(eq + 1).trim();
      s = s.slice(0, eq).trim();
    }
    const m = /^(.*?)\s*([A-Za-z_]\w*)$/s.exec(s);
    if (!m) continue;
    out.push({ type: normalizeType(m[1]), name: m[2], optional: def !== null, def, raw: squish(part) });
  }
  return out;
}

function findTopEquals(s) {
  for (let k = 0; k < s.length; k++) {
    if (s[k] === '=' && s[k + 1] !== '>' && s[k + 1] !== '=' && s[k - 1] !== '=' && s[k - 1] !== '!' && s[k - 1] !== '<' && s[k - 1] !== '>') return k;
  }
  return -1;
}

function endSemi(code, pos) {
  let depth = 0;
  for (let k = pos; k < code.length; k++) {
    const ch = code[k];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth < 0) return k;
    } else if (ch === ';' && depth === 0) return k;
  }
  return code.length;
}

export function responseFromText(text) {
  const t = squish(text).replace(/^return\s+/, '');
  const m = /^(BadRequest|Unauthorized|Forbid|NotFound|Conflict|Problem|StatusCode|ValidationProblem|UnprocessableEntity)\s*\(/.exec(t);
  if (!m) return null;
  const name = m[1];
  if (name === 'StatusCode') {
    const c = /^StatusCode\s*\(\s*(\d{3})/.exec(t);
    return c ? { code: Number(c[1]), name: 'StatusCode' } : { code: null, name };
  }
  if (name === 'Problem') {
    const s = /StatusCodes\.Status(\d{3}|\w+)/.exec(t);
    let code = 500; // ASP.NET Problem() default when no statusCode is given
    if (s) code = /^\d+$/.test(s[1]) ? Number(s[1]) : (RESPONSE_BY_STATUS_NAME[s[1]] ?? null);
    return { code, name };
  }
  return { code: RESPONSE_BY_NAME[name] ?? null, name };
}

function collectTypes(idx, F) {
  const code = F.code;
  for (const m of code.matchAll(TYPE_RE)) {
    const kindWord = m[1];
    const name = m[2];
    const headerStart = m.index + m[0].length;
    let q = headerStart;
    let pd = 0;
    while (q < F.n) {
      const ch = code[q];
      if (ch === '(') pd++;
      else if (ch === ')') pd--;
      else if (pd === 0 && (ch === '{' || ch === ';')) break;
      q++;
    }
    let primaryText = null;
    let basesText = code.slice(headerStart, q);
    const trimmed = basesText.trimStart();
    if (trimmed.startsWith('(')) {
      const open = headerStart + (basesText.length - trimmed.length);
      const close = F.parenMatch[open];
      primaryText = code.slice(open + 1, close);
      basesText = code.slice(close + 1, q);
    }
    const colon = basesText.indexOf(':');
    const bases = colon < 0 ? [] : splitString(basesText.slice(colon + 1).replace(/\swhere\b.*$/s, ''), ',')
      .map((b) => baseName(normalizeType(b.replace(/\(.*$/s, ''))))
      .filter(Boolean);
    const bodyOpen = code[q] === '{' ? q : -1;
    const staticHeader = /\bstatic\s*$/.test(code.slice(Math.max(0, m.index - 20), m.index));
    const t = {
      name,
      kind: kindWord,
      isStatic: staticHeader,
      file: F.rel,
      F,
      start: m.index,
      bodyOpen,
      bodyClose: bodyOpen >= 0 ? F.braceMatch[bodyOpen] : -1,
      depth: bodyOpen >= 0 ? F.depth[bodyOpen] : -1,
      line: F.lineOf(m.index),
      endLine: F.lineOf(bodyOpen >= 0 ? F.braceMatch[bodyOpen] : q),
      bases,
      primaryParams: primaryText !== null ? parseParamList(primaryText) : [],
      fields: new Map(),
      methods: [],
      ctor: null,
    };
    idx.types.push(t);
    if (!idx.typesByName.has(name)) idx.typesByName.set(name, []);
    idx.typesByName.get(name).push(t);
  }
}

function innermostType(F, idx, pos) {
  let best = null;
  for (const t of F.types) {
    if (t.bodyOpen >= 0 && t.bodyOpen < pos && pos < t.bodyClose && (!best || t.bodyOpen > best.bodyOpen)) best = t;
  }
  return best;
}

function collectMembers(idx, F) {
  const code = F.code;
  for (const m of code.matchAll(METHOD_RE)) {
    const nameStart = m.indices[4][0];
    const t = innermostType(F, idx, nameStart);
    if (!t || F.depth[nameStart] !== t.depth + 1) continue;
    const term = m[7];
    const termIdx = m.indices[7][0];
    let body = null;
    let exprSpan = null;
    if (term === '{') body = { open: termIdx, close: F.braceMatch[termIdx] };
    else if (term === '=>') {
      let k = termIdx + 2;
      let pd = 0;
      while (k < F.n) {
        const ch = code[k];
        if (ch === '(' || ch === '[' || ch === '{') pd++;
        else if (ch === ')' || ch === ']' || ch === '}') pd--;
        else if (ch === ';' && pd <= 0) break;
        k++;
      }
      exprSpan = [termIdx + 2, k];
    }
    const endPos = body ? body.close : exprSpan ? exprSpan[1] : termIdx;
    const method = {
      typeName: t.name,
      type: t,
      file: F.rel,
      F,
      name: m[4],
      params: parseParamList(m[6]),
      ret: normalizeType(m[3]),
      mods: m[2] || '',
      isStatic: /\bstatic\b/.test(m[2] || ''),
      isInterface: t.kind === 'interface',
      attrs: m[1] ? F.raw.slice(m.indices[1][0], m.indices[1][1]) : '',
      nameIdx: nameStart,
      line: F.lineOf(m.index),
      startLine: F.lineOf(m.index),
      endLine: F.lineOf(endPos),
      body,
      exprSpan,
      analysis: null,
      id: null,
    };
    method.arity = method.params.length;
    t.methods.push(method);
    idx.methods.push(method);
  }
  for (const m of code.matchAll(CTOR_RE)) {
    const nameStart = m.indices[3][0];
    const t = innermostType(F, idx, nameStart);
    if (!t || F.depth[nameStart] !== t.depth + 1 || m[3] !== t.name) continue;
    const termIdx = m.indices[5][0];
    const body = m[5] === '{' ? { open: termIdx, close: F.braceMatch[termIdx] } : null;
    const params = parseParamList(m[4]);
    const assigns = [];
    if (body) {
      const bodyCode = code.slice(body.open + 1, body.close);
      for (const a of bodyCode.matchAll(/\b(?:this\.)?(_?[A-Za-z]\w*)\s*=\s*([A-Za-z_]\w*)\s*(?:\?\?[^;]*)?;/g)) {
        const p = params.find((x) => x.name === a[2]);
        if (p) assigns.push({ field: a[1], type: p.type, line: F.lineOf(body.open + 1 + a.index), param: p.name });
      }
    }
    t.ctor = { params, assigns, line: F.lineOf(m.index), endLine: F.lineOf(body ? body.close : termIdx) };
  }
  for (const m of code.matchAll(FIELD_RE)) {
    const nameStart = m.indices[4][0];
    const t = innermostType(F, idx, nameStart);
    if (!t || F.depth[nameStart] !== t.depth + 1) continue;
    if (!t.fields.has(m[4])) t.fields.set(m[4], { type: normalizeType(m[3]), line: F.lineOf(m.index), source: 'field' });
  }
}

function collectRoutesAndRegistrations(idx) {
  for (const t of idx.types) {
    if (t.bodyOpen < 0) continue;
    const F = t.F;
    const prev = Math.max(F.code.lastIndexOf(';', t.start), F.code.lastIndexOf('}', t.start), F.code.lastIndexOf('{', t.start));
    const classAttrs = F.raw.slice(prev + 1, t.start);
    // a controller is a class named *Controller, or one with [ApiController]/[Route], or one deriving ControllerBase
    const isController = t.name.endsWith('Controller') || /\[ApiController\]|\[Route\(/.test(classAttrs)
      || t.bases.some((b) => /ControllerBase$/.test(b));
    if (!isController) continue;
    const rm = /\[Route\(\s*"([^"]*)"\s*\)\]/.exec(classAttrs);
    const classRoute = rm ? rm[1] : null;
    for (const m of t.methods) {
      for (const v of m.attrs.matchAll(VERB_RE)) {
        const template = v[2] ?? '';
        const path = joinRoute(classRoute ?? '', template, t.name);
        idx.routes.push({
          verb: v[1].replace(/^Http/, '').toUpperCase(),
          path,
          template,
          classRoute,
          controller: t.name,
          action: m,
          file: t.file,
          line: m.line,
          unresolvedTemplate: /\[action\]/i.test(template) || /\[action\]/i.test(classRoute ?? ''),
        });
      }
    }
  }

  for (const F of idx.files) {
    for (const m of F.code.matchAll(REG_RE)) {
      const openIdx = m.index + m[0].length - 1;
      const closeIdx = F.parenMatch[openIdx];
      const argsCode = closeIdx > openIdx ? F.code.slice(openIdx + 1, closeIdx) : '';
      const factory = /^\s*(\(\s*[A-Za-z_]\w*\s*\)|[A-Za-z_]\w*)\s*=>/.test(argsCode) || /^\s*\(\s*\)\s*=>/.test(argsCode);
      const newImpl = /new\s+([A-Za-z_][\w.]*)/.exec(argsCode);
      const iface = baseName(m[2]);
      const impl = m[3] ? baseName(m[3]) : factory ? (newImpl ? baseName(newImpl[1]) : null) : iface;
      const pos = m.index;
      const enclosing = idx.methods.filter((mm) => mm.F === F && mm.body && mm.body.open < pos && pos < mm.body.close)
        .sort((a, b) => (b.body.open - a.body.open))[0] ?? null;
      const conditions = enclosing ? conditionsAt(F, analyseMethod(idx, enclosing), pos) : [];
      idx.registrations.push({
        lifetime: m[1],
        iface,
        impl,
        factory,
        file: F.rel,
        line: F.lineOf(pos),
        endLine: F.lineOf(closeIdx > 0 ? closeIdx : pos),
        text: squish(F.raw.slice(pos, closeIdx > 0 ? closeIdx + 1 : pos + 80)),
        enclosing: enclosing ? `${enclosing.typeName}.${enclosing.name}` : null,
        conditions,
        guarded: conditions.some((c) => ['guard', 'else', 'catch', 'case'].includes(c.kind)),
      });
    }
    for (const m of F.code.matchAll(REG_ANY_RE)) {
      if (!F.code.slice(m.index, m.index + 200).match(REG_RE)) idx.registrationsUnparsed.push({ file: F.rel, line: F.lineOf(m.index) });
    }
    for (const m of F.code.matchAll(/DbSet<\s*([A-Za-z_]\w*)\s*>\s+([A-Za-z_]\w*)\s*(\{|=>|;)/g)) {
      idx.dbSets.set(m[2], m[1]);
    }
  }
}

function joinRoute(base, template, controller) {
  let p = (base ? base.replace(/\/+$/, '') + '/' : '') + template;
  p = p.replace(/\[controller\]/gi, controller.replace(/Controller$/, '').toLowerCase());
  p = p.replace(/\{([A-Za-z_]\w*)(:[^}]*)?\}/g, '{$1}');
  p = '/' + p.replace(/^\/+/, '').replace(/\/+$/, '');
  return p.replace(/\/{2,}/g, '/');
}

// Builds the whole C# index. files: [{ rel, raw }] with forward-slash relative paths and LF newlines.
export function indexCSharp(files) {
  const idx = {
    files: [],
    types: [],
    typesByName: new Map(),
    methods: [],
    registrations: [],
    registrationsUnparsed: [],
    routes: [],
    dbSets: new Map(),
    testMethodCount: 0,
  };
  for (const f of files) {
    const F = indexFile(f.rel, f.raw, 'cs');
    F.types = [];
    idx.files.push(F);
    const before = idx.types.length;
    collectTypes(idx, F);
    F.types = idx.types.slice(before);
    collectMembers(idx, F);
  }
  // Stable method ids: Type.Name, or Type.Name/arity when overloaded, with @file when two types share a name.
  const idCount = new Map();
  for (const m of idx.methods) {
    const overloaded = idx.methods.filter((o) => o.typeName === m.typeName && o.name === m.name).length > 1;
    m.key = `${m.typeName}.${m.name}${overloaded ? '/' + m.arity : ''}`;
    idCount.set(m.key, (idCount.get(m.key) ?? 0) + 1);
  }
  for (const m of idx.methods) {
    m.id = `m:${m.key}${idCount.get(m.key) > 1 ? '@' + m.file : ''}`;
    m.displayName = `${m.typeName}.${m.name}`;
  }
  collectRoutesAndRegistrations(idx);
  idx.duplicateTypeNames = [...idx.typesByName.entries()].filter(([, v]) => v.length > 1).map(([k]) => k).sort();
  return idx;
}

// Per-method analysis: block scopes, invocation sites, returns and throws. Cached on the method record.
export function analyseMethod(idx, m) {
  if (m.analysis) return m.analysis;
  const F = m.F;
  const code = F.code;
  const raw = F.raw;
  let rs = -1;
  let re = -1;
  if (m.body) {
    rs = m.body.open + 1;
    re = m.body.close;
  } else if (m.exprSpan) {
    [rs, re] = m.exprSpan;
  }
  const A = { blocks: [], calls: [], returns: [], throws: [], locals: [], rs, re, exprBodied: !!m.exprSpan, F };
  m.analysis = A;
  if (rs < 0) return A;

  if (m.body) {
    // Braces inside a parenthesised group (property patterns in `when (x is T { A: 1 })`, object initialisers in
    // arguments) are part of an expression, not statement blocks, and do not end a header.
    const parenPairs = [];
    for (let k = rs; k < re; k++) if (code[k] === '(' && F.parenMatch[k] > k) parenPairs.push([k, F.parenMatch[k]]);
    const insideParens = (pos) => parenPairs.some(([o, c]) => o < pos && pos < c);
    const openOf = new Map(parenPairs.map(([o, c]) => [c, o]));
    for (let b = rs; b < re; b++) {
      if (code[b] !== '{' || F.braceMatch[b] < 0 || insideParens(b)) continue;
      const blk = makeBlock(F, b, rs, openOf);
      blk.id = A.blocks.length;
      A.blocks.push(blk);
    }
    for (const bl of A.blocks) {
      let parent = null;
      for (const o of A.blocks) {
        if (o !== bl && o.open < bl.open && o.close > bl.close && (!parent || o.open > parent.open)) parent = o;
      }
      bl.parent = parent ? parent.id : null;
    }
    for (const bl of A.blocks) {
      if (bl.kind === 'else' && bl.elseClose !== null) {
        const prev = A.blocks.find((o) => o.close === bl.elseClose);
        if (prev) bl.ref = prev.id;
      }
      if (bl.kind === 'catch' && bl.catchTryClose !== null) {
        // chained catch clauses: each one follows the previous catch, which follows the try block
        let cur = bl;
        for (let guard = 0; cur && cur.kind === 'catch' && cur.catchTryClose !== null && guard < 20; guard++) {
          const prev = A.blocks.find((o) => o.close === cur.catchTryClose);
          if (!prev) break;
          if (prev.kind === 'try') {
            bl.tryId = prev.id;
            break;
          }
          cur = prev;
        }
      }
    }
    for (const bl of A.blocks) {
      if (bl.kind === 'catch' && bl.tryId !== undefined) {
        const tr = A.blocks[bl.tryId];
        tr.catches = tr.catches ?? [];
        tr.catches.push(bl.id);
      }
      if (bl.kind === 'catch') {
        const bodyText = squish(raw.slice(bl.open + 1, bl.close));
        bl.exits = /\b(return|throw)\b[^;]*;\s*$/.test(bodyText);
      }
    }
  }

  const region = code.slice(rs, re);
  for (const cm of region.matchAll(CALL_RE)) {
    const name = cm[1];
    if (CS_KEYWORDS.has(name)) continue;
    const nameIdx = rs + cm.index;
    const preceding = code.slice(Math.max(rs, nameIdx - 8), nameIdx);
    if (/\bnew\s*$/.test(preceding)) {
      A.calls.push({ name, ctor: true, nameIdx, offset: nameIdx, skip: true });
      continue;
    }
    const openIdx = rs + cm.index + cm[0].length - 1;
    const closeIdx = F.parenMatch[openIdx];
    if (closeIdx < 0) continue;
    const recv = receiverBefore(F, nameIdx);
    const argsCode = code.slice(openIdx + 1, closeIdx);
    const argParts = argsCode.trim() === '' ? [] : splitTopLevel(code, openIdx + 1, closeIdx, ',');
    const lineNo = F.lineOf(nameIdx);
    A.calls.push({
      name,
      generic: cm[2] ? cm[2].slice(1, -1).trim() : null,
      nameIdx,
      offset: nameIdx,
      openIdx,
      closeIdx,
      argCount: argParts.length,
      args: argParts.map(([a, b]) => squish(raw.slice(a, b))),
      recvText: recv ? recv.chain : null,
      recvKeyword: recv ? recv.keyword : null,
      line: lineNo,
      endLine: F.lineOf(closeIdx),
      text: squish(F.raw.slice(F.starts[lineNo - 1], F.starts[lineNo] ?? F.n)).slice(0, 180),
      skip: false,
    });
  }
  for (const r of region.matchAll(/(?<![\w.])return\b/g)) {
    const pos = rs + r.index;
    const end = endSemi(code, pos);
    const text = squish(raw.slice(pos, end));
    const conds = conditionsAt(F, A, pos);
    A.returns.push({
      offset: pos,
      line: F.lineOf(pos),
      endLine: F.lineOf(end),
      text,
      conditions: conds,
      inLambda: conds.some((c) => c.kind === 'lambda'),
      response: responseFromText(text),
      variable: /^return\s+[a-z_]\w*\s*;$/.test(text) ? text.replace(/^return\s+/, '').replace(/;$/, '') : null,
    });
  }
  for (const t of region.matchAll(/(?<![\w.])throw\b/g)) {
    const pos = rs + t.index;
    const end = endSemi(code, pos);
    const text = squish(raw.slice(pos, end));
    const typeM = /new\s+([A-Za-z_][\w.]*)/.exec(text);
    A.throws.push({
      offset: pos,
      line: F.lineOf(pos),
      endLine: F.lineOf(end),
      text,
      type: typeM ? baseName(typeM[1]) : null,
      conditions: conditionsAt(F, A, pos),
    });
  }
  for (const d of region.matchAll(LOCAL_RE)) {
    const namePos = rs + d.index + d[0].lastIndexOf(d[2]);
    const local = { type: normalizeType(d[1]), name: d[2], offset: namePos, rhs: null };
    if (d[3] === '=') {
      const eqPos = rs + d.index + d[0].indexOf('=', d[1].length + d[2].length);
      const semi = endSemi(code, eqPos + 1);
      local.rhs = squish(raw.slice(eqPos + 1, semi));
      local.rhsOffset = eqPos + 1;
      const constructed = /^new\s+([A-Za-z_][\w.]*)/.exec(local.rhs);
      if (local.type === 'var' && constructed) {
        local.type = normalizeType(constructed[1]);
        local.via = 'local';
      }
      if (local.type === 'var') local.type = null;
    }
    if (local.type !== 'var' && local.type) local.via = 'local';
    A.locals.push(local);
  }
  return A;
}

function parenContent(header) {
  const open = header.indexOf('(');
  if (open < 0) return header;
  let depth = 0;
  for (let k = open; k < header.length; k++) {
    if (header[k] === '(') depth++;
    else if (header[k] === ')') {
      depth--;
      if (depth === 0) return header.slice(open + 1, k).trim();
    }
  }
  return header.slice(open + 1).trim();
}

function makeBlock(F, open, rs, openOf = new Map()) {
  const code = F.code;
  let s = open - 1;
  while (s >= rs) {
    const ch = code[s];
    if (ch === ')' && openOf.has(s)) {
      s = openOf.get(s) - 1; // skip a whole parenthesised group (conditions may contain braces)
      continue;
    }
    if (ch === ';' || ch === '{' || ch === '}') break;
    s--;
  }
  const hs = s + 1;
  const header = squish(F.raw.slice(hs, open));
  let p = hs - 1;
  while (p >= rs && /\s/.test(code[p])) p--;
  const prevDelim = p >= rs ? code[p] : '';
  const blk = {
    id: -1,
    open,
    close: F.braceMatch[open],
    header,
    kind: 'block',
    cond: null,
    exceptionType: null,
    elseClose: null,
    catchTryClose: null,
    startLine: F.lineOf(hs),
    endLine: F.lineOf(F.braceMatch[open]),
    parent: null,
  };
  if (/^(else\s+)?if\b/.test(header)) {
    blk.kind = 'guard';
    blk.cond = parenContent(header.replace(/^else\s+/, ''));
  } else if (header === 'else') {
    blk.kind = 'else';
    blk.elseClose = prevDelim === '}' ? p : null;
  } else if (header === 'try') {
    blk.kind = 'try';
  } else if (/^catch\b/.test(header)) {
    blk.kind = 'catch';
    const et = /catch\s*\(\s*([\w.<>]+)/.exec(header);
    blk.exceptionType = et ? baseName(et[1]) : null;
    blk.catchTryClose = prevDelim === '}' ? p : null;
  } else if (header === 'finally') {
    blk.kind = 'finally';
  } else if (/^(foreach|for|while)\b/.test(header) || header === 'do') {
    blk.kind = 'loop';
    blk.cond = /^(foreach|for|while)\b/.test(header) ? parenContent(header) : null;
  } else if (/^switch\b/.test(header)) {
    blk.kind = 'switch';
    blk.cond = parenContent(header);
  } else if (/=>$/.test(header)) {
    blk.kind = 'lambda';
  }
  return blk;
}

// Conditions enclosing a code offset, outermost first. Each: { kind, text, span:{startLine,endLine} }.
export function conditionsAt(F, A, offset) {
  const out = [];
  const containing = A.blocks.filter((b) => b.open < offset && offset < b.close).sort((a, b) => a.open - b.open);
  for (const b of containing) {
    if (b.kind === 'block' || b.kind === 'switch') continue;
    let text = b.header;
    if (b.kind === 'else') {
      const ref = b.ref !== undefined ? A.blocks[b.ref] : null;
      text = ref ? `else (of: ${ref.header})` : 'else';
    }
    out.push({ kind: b.kind, text, span: { startLine: b.startLine, endLine: b.endLine } });
  }
  // switch-case labels: the nearest label at the switch body's own depth before the offset
  for (const b of containing.filter((x) => x.kind === 'switch')) {
    const lbl = [...F.code.slice(b.open + 1, offset).matchAll(/\b(case\s+[^:;{}]+|default)\s*:/g)]
      .filter((mm) => F.depth[b.open + 1 + mm.index] === F.depth[b.open] + 1)
      .pop();
    if (lbl) {
      const pos = b.open + 1 + lbl.index;
      out.push({ kind: 'case', text: squish(F.raw.slice(pos, pos + lbl[0].length)), span: { startLine: F.lineOf(pos), endLine: F.lineOf(pos) } });
    }
  }
  return out;
}

// `if (cond) stmt;` written without braces: the condition of the statement that contains the offset.
export function inlineCondAt(F, A, offset) {
  const code = F.code;
  let s = offset - 1;
  while (s >= A.rs && code[s] !== ';' && code[s] !== '{' && code[s] !== '}') s--;
  const start = s + 1;
  const prefix = code.slice(start, offset);
  const m = /^\s*(else\s+)?if\s*\(/.exec(prefix);
  if (!m) return null;
  const open = start + m[0].length - 1;
  const close = F.parenMatch[open];
  if (close < 0 || close >= offset) return null;
  const condText = squish(F.raw.slice(open + 1, close));
  const line = F.lineOf(start + m.index + (m[0].length - m[0].trimStart().length));
  return { kind: 'guard', text: `if (${condText})`, span: { startLine: line, endLine: F.lineOf(close) }, inline: true };
}

// Receiver text of a member call `recv.Name(` at nameIdx. Returns { chain, keyword } or null for bare calls.
export function receiverBefore(F, nameIdx) {
  const code = F.code;
  let k = nameIdx - 1;
  while (k >= 0 && /\s/.test(code[k])) k--;
  if (k < 0 || code[k] !== '.') return null;
  const dot = k;
  k--;
  let depth = 0;
  while (k >= 0) {
    const ch = code[k];
    if (ch === ')' || ch === ']') depth++;
    else if (ch === '(' || ch === '[') {
      if (depth === 0) break;
      depth--;
    } else if (/\s/.test(ch)) {
      if (depth > 0) {
        k--;
        continue;
      }
      // a line break inside a fluent chain continues the chain only when the next token is '.'
      let n = k + 1;
      while (n < dot && /\s/.test(code[n])) n++;
      if (code[n] === '.') {
        k--;
        continue;
      }
      break;
    } else if (depth === 0 && !/[\w.?!]/.test(ch)) break;
    k--;
  }
  let chain = F.raw.slice(k + 1, dot).replace(/[?!]/g, '').trim();
  // a cast in front of the chain, e.g. (int)Math.Round(...): the chain is what follows the cast
  const cast = /^\(\s*[\w.<>[\]]+\s*\)\s*/.exec(chain);
  if (cast) chain = chain.slice(cast[0].length);
  else if (/^[\w.<>[\]]+\)/.test(chain)) chain = chain.slice(chain.indexOf(')') + 1).trim();
  let p = k;
  while (p >= 0 && /\s/.test(code[p])) p--;
  const word = /(\w+)$/.exec(code.slice(Math.max(0, p - 10), p + 1));
  const keyword = word && ['await', 'return', 'new', 'throw'].includes(word[1]) ? word[1] : null;
  return { chain, keyword };
}

// Splits a receiver chain on top-level dots: `_db.Entry(x).Collection(y)` -> ['_db', 'Entry(x)', 'Collection(y)'].
export function splitChain(chain) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of chain) {
    if (ch === '(' || ch === '[' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || ch === '>') depth--;
    if (ch === '.' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function segmentName(seg) {
  return seg.replace(/\(.*$/s, '').replace(/<.*$/s, '').trim();
}

// True when the method body declares a local function with this name (a call to it is then a visible unknown).
export function declaresLocalFunction(A, name) {
  if (!A || A.rs < 0) return false;
  const region = A.F.code.slice(A.rs, A.re);
  for (const m of region.matchAll(new RegExp(`(?<![\\w.])([A-Za-z_][\\w<>[\\],.?]*)\\s+${name}\\s*\\(`, 'g'))) {
    if (!['return', 'await', 'new', 'throw', 'else', 'case', 'yield', 'is', 'as', 'in'].includes(m[1])) return true;
  }
  return false;
}


// Test methods of the api.Tests tree: which members they call and which identifiers they mention.
export function scanTests(files) {
  const out = [];
  for (const f of files) {
    const F = indexFile(f.rel, f.raw, 'cs');
    for (const m of F.code.matchAll(/\[(?:Fact|Theory)[^\]]*\]\s*public\s+(?:async\s+)?Task\s+([A-Za-z_]\w*)\s*\(/g)) {
      const open = F.code.indexOf('{', m.index + m[0].length);
      if (open < 0) continue;
      const close = F.braceMatch[open];
      const body = F.code.slice(open, close);
      const calls = new Set([...body.matchAll(/\.\s*([A-Za-z_]\w*)\s*\(/g)].map((x) => x[1]));
      const idents = new Set([...body.matchAll(/\b[A-Za-z_]\w*\b/g)].map((x) => x[0]));
      out.push({ file: f.rel, name: m[1], startLine: F.lineOf(m.index), body, calls, idents });
    }
  }
  return out;
}
