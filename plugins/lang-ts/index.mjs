// TypeScript reader for the flow-graph extractor (regex + brace matching; no TypeScript compiler, no new dependency).
//
// It reads two kinds of code and nothing else:
//   1. API client wrappers: `export const ordersApi = { name: async (...) => { fetch(`${getApiBaseUrl()}/api/...`) } }`
//   2. UI functions named by the overlay (a function declaration or a `const name = ... =>`), and the imports of their file.
// The whole UI is never crawled. Dynamic URLs and non-literal fetch targets are returned as unresolved, not guessed.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, basename, join, relative, resolve } from 'node:path';
import { indexFile, splitTopLevel, squish, sanitize } from '../../core/lex.mjs';

export const id = 'ts';
export const version = '15';
export const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];

const tokens = (text) => [...text.matchAll(/[A-Za-z_$][\w$]*/g)].map((match) => match[0]);
const bodyTokens = (safe, start, end) => tokens(safe.slice(start, end));
const IDENTIFIER = /^[A-Za-z_$][\w$]*/;
const OPERATORS = ['===', '!==', '>>>', '**=', '&&=', '||=', '??=', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '**', '<<', '>>', '...'];

function splitParams(text) {
  const parts = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    if ('([{<'.includes(text[index])) depth++;
    else if (')]}>'.includes(text[index])) depth--;
    else if (text[index] === ',' && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function namesFromPattern(pattern) {
  const value = pattern.replace(/^\s*\.\.\./, '').replace(/\s*=.*$/s, '').trim();
  if (!value) return [];
  if (value.startsWith('{') && value.endsWith('}')) {
    return splitParams(value.slice(1, -1)).flatMap((part) => {
      const colon = part.indexOf(':');
      return namesFromPattern(colon >= 0 ? part.slice(colon + 1) : part);
    });
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    return splitParams(value.slice(1, -1)).flatMap(namesFromPattern);
  }
  const typeColon = value.indexOf(':');
  if (typeColon >= 0) return namesFromPattern(value.slice(0, typeColon));
  const identifiers = [...value.matchAll(/[A-Za-z_$][\w$]*/g)].map((match) => match[0]);
  return identifiers.length ? [identifiers.at(-1)] : [];
}

function parameterNames(text) {
  return splitParams(text).flatMap(namesFromPattern);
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

function matchingCloseParen(safe, open, openCharacter = '(', closeCharacter = ')') {
  let depth = 0;
  for (let index = open; index < safe.length; index++) {
    if (safe[index] === openCharacter) depth++;
    else if (safe[index] === closeCharacter && safe[index - 1] !== '=') {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function skipWhitespace(text, start) {
  let index = start;
  while (index < text.length && /\s/.test(text[index])) index++;
  return index;
}

function hookCallOpen(text, start) {
  let cursor = skipWhitespace(text, start);
  const hook = text.slice(cursor).match(/^use[A-Z][\w$]*/)?.[0];
  if (!hook) return -1;
  cursor += hook.length;
  cursor = skipWhitespace(text, cursor);
  if (text[cursor] === '<') {
    const genericClose = matchingCloseParen(text, cursor, '<', '>');
    if (genericClose < 0) return -1;
    cursor = skipWhitespace(text, genericClose + 1);
  }
  return text[cursor] === '(' ? cursor : -1;
}

function arrowParameterEnd(text, start) {
  let cursor = skipWhitespace(text, start);
  if (text.startsWith('async', cursor) && !/[A-Za-z0-9_$]/.test(text[cursor + 5] ?? '')) {
    cursor = skipWhitespace(text, cursor + 5);
  }
  if (text[cursor] === '(') {
    const close = matchingCloseParen(text, cursor);
    if (close >= 0) return close + 1;
    for (let candidate = cursor + 1; candidate < text.length; candidate++) {
      if (text[candidate] !== '(' || !/^\s*\(*\s*$/.test(text.slice(cursor, candidate))) continue;
      const nestedClose = matchingCloseParen(text, candidate);
      if (nestedClose >= 0) return nestedClose + 1;
    }
    return -1;
  }
  const identifier = text.slice(cursor).match(/^[A-Za-z_$][\w$]*/)?.[0];
  return identifier ? cursor + identifier.length : -1;
}

function validArrowHead(text, end) {
  const tail = text.slice(end).trim();
  return !tail || /^:\s*[\s\S]+$/.test(tail);
}

function isArrowBinding(text) {
  const directEnd = arrowParameterEnd(text, 0);
  if (directEnd >= 0 && validArrowHead(text, directEnd)) return true;
  const callOpen = hookCallOpen(text, 0);
  if (callOpen < 0) return false;
  const callbackEnd = arrowParameterEnd(text, callOpen + 1);
  return callbackEnd >= 0 && validArrowHead(text, callbackEnd);
}

function findArrow(code, start) {
  for (let cursor = start; cursor < code.length;) {
    const arrow = code.indexOf('=>', cursor);
    if (arrow < 0 || arrow - start > 400) return -1;
    if (isArrowBinding(code.slice(start, arrow))) return arrow;
    cursor = arrow + 2;
  }
  return -1;
}

function functionExpressionParameterOpen(text) {
  let cursor = skipWhitespace(text, 0);
  if (text.startsWith('async', cursor) && !/[A-Za-z0-9_$]/.test(text[cursor + 5] ?? '')) {
    cursor = skipWhitespace(text, cursor + 5);
  }
  const hookOpen = hookCallOpen(text, cursor);
  if (hookOpen >= 0) cursor = skipWhitespace(text, hookOpen + 1);
  if (!text.startsWith('function', cursor) || /[A-Za-z0-9_$]/.test(text[cursor + 8] ?? '')) return -1;
  cursor = skipWhitespace(text, cursor + 8);
  const name = text.slice(cursor).match(/^[A-Za-z_$][\w$]*/)?.[0];
  if (name) cursor = skipWhitespace(text, cursor + name.length);
  return text[cursor] === '(' ? cursor : -1;
}

function functionBodyOpen(code, F, close) {
  let cursor = close + 1;
  while (cursor < F.n && code[cursor] !== '{' && code[cursor] !== ';') cursor++;
  if (code[cursor] !== '{') return -1;
  if (/^:\s*$/.test(code.slice(close + 1, cursor).trim())) {
    const typeClose = F.braceMatch[cursor];
    if (typeClose < 0) return -1;
    cursor = typeClose + 1;
    while (cursor < F.n && code[cursor] !== '{' && code[cursor] !== ';') cursor++;
  }
  return code[cursor] === '{' ? cursor : -1;
}

function cjsExports(raw) {
  const names = new Set();
  for (const match of raw.matchAll(/(?:module\.)?exports\s*=\s*\{([\s\S]*?)\}/g)) {
    for (const part of splitParams(match[1])) {
      const property = part.split(':', 1)[0].trim();
      const value = part.includes(':') ? part.slice(part.indexOf(':') + 1).trim() : property;
      if (/^[A-Za-z_$][\w$]*$/.test(property)) names.add(property);
      if (/^[A-Za-z_$][\w$]*$/.test(value)) names.add(value);
    }
  }
  for (const match of raw.matchAll(/(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) names.add(match[1]);
  for (const match of raw.matchAll(/module\.exports\s*=\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  if (/module\.exports\s*=\s*(?:async\s+)?function\s*\(/.test(raw)) names.add('default');
  for (const match of raw.matchAll(/(?:module\.)?exports\.[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  return names;
}

function literalValue(text) {
  const match = /^\s*(['"`])([\s\S]*?)\1\s*$/.exec(text);
  return match?.[2] ?? null;
}

function ownParameterText(safe, start, symbolName) {
  if (!symbolName) return null;
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declaration = new RegExp(`\\b${escaped}\\b\\s*(?:(?:=|:)\\s*(?:async\\s*)?)?(?:<[^>\\n]*>\\s*)?\\(`, 'g');
  let candidate = null;
  for (const match of safe.slice(0, start).matchAll(declaration)) {
    const open = match.index + match[0].lastIndexOf('(');
    const close = matchingCloseParen(safe, open);
    if (close < 0 || close >= start) continue;
    if (!/^\s*(?::[\s\S]*?)?(?:=>)?\s*$/.test(safe.slice(close + 1, start))) continue;
    candidate = [open, close];
  }
  if (candidate) return safe.slice(candidate[0] + 1, candidate[1]);
  const match = declaration.exec(safe.slice(start));
  if (match) {
    const open = start + match.index + match[0].lastIndexOf('(');
    const close = matchingCloseParen(safe, open);
    if (close >= 0) return safe.slice(open + 1, close);
  }
  const singleArrow = new RegExp(`\\b${escaped}\\b\\s*=\\s*(?:async\\s+)?([A-Za-z_$][\\w$]*)\\s*=>`).exec(safe.slice(0, start));
  return singleArrow?.[1] ?? null;
}

function declaredNames(raw, safe, start, end, symbolName = null) {
  const names = new Set();
  if (symbolName) names.add(symbolName);
  const parameters = ownParameterText(safe, start, symbolName);
  if (parameters !== null) for (const name of parameterNames(parameters)) names.add(name);
  const region = safe.slice(start, end);
  for (const match of region.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+(.+?)\s+(?:of|in)\b/g)) {
    for (const name of namesFromPattern(match[1])) names.add(name);
  }
  for (const match of region.matchAll(/\b(?:const|let|var)\s+([^;\n]+?)(?=\s*(?:=|;|$))/g)) {
    for (const name of namesFromPattern(match[1])) names.add(name);
  }
  for (const match of region.matchAll(/(?:\(([^()]*)\)|\b([A-Za-z_$][\w$]*))\s*=>/g)) {
    for (const name of parameterNames(match[1] ?? match[2])) names.add(name);
  }
  for (const match of region.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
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
    if (character === '"' || character === "'" || character === '`') {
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
  const declared = declaredNames(raw, safe, start, end, symbolName);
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

function testCaseSymbols(rel, raw, F) {
  if (!/(^|\/)(?:test|tests|__tests__)\//i.test(rel) && !/\.(?:test|spec)\.[^.]+$/i.test(rel)) return [];
  const found = [];
  for (const match of raw.matchAll(/(?:^|[^\w$])(describe|it|test)\s*\(\s*(['"])(.*?)\2/g)) {
    const open = raw.indexOf('(', match.index);
    const close = open >= 0 ? F.parenMatch[open] : -1;
    if (open < 0 || close < 0) continue;
    const startLine = lineAt(raw, match.index + match[0].lastIndexOf(match[1]));
    const endLine = lineAt(raw, close);
    const parent = found
      .filter((item) => item.startOffset < match.index && item.endOffset >= close)
      .sort((a, b) => b.startOffset - a.startOffset)[0];
    const name = parent ? `${parent.name} > ${match[3]}` : match[3];
    found.push({
      name,
      kind: 'TestCase',
      filePath: rel,
      startLine,
      endLine,
      lines: endLine - startLine + 1,
      startOffset: match.index,
      endOffset: close,
      bodyTokens: [],
    });
  }
  return found.map(({ startOffset, endOffset, ...symbol }) => symbol);
}

function lineAt(raw, offset) {
  let line = 1;
  for (let i = 0; i < offset; i++) if (raw[i] === '\n') line++;
  return line;
}

function typeSymbols(rel, raw, safe, F) {
  const symbols = [];
  const typeRe = /(?:^|\n)\s*export\s+(?:(abstract)\s+)?(class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;
  for (const match of safe.matchAll(typeRe)) {
    const name = match[3];
    const start = match.index + match[0].lastIndexOf(match[2] ?? match[3]);
    const open = safe.indexOf('{', start);
    const close = open >= 0 ? F.braceMatch[open] : -1;
    const end = close >= 0 ? close + 1 : raw.length;
    const kind = match[2] === 'class' ? 'Class' : 'Interface';
    const startLine = lineAt(raw, start);
    const endLine = lineAt(raw, end);
    symbols.push({
      name, kind, filePath: rel, startLine, endLine, lines: endLine - startLine + 1,
      bodyTokens: bodyTokens(safe, start, end), bodyShapeTokens: bodyShapeTokens(raw, safe, start, end, name),
    });
    if (kind !== 'Class' || open < 0 || close < 0) continue;
    const body = safe.slice(open + 1, close);
    for (const method of body.matchAll(/(?:^|[}\n;])\s*(?:(?:public|private|protected|static|abstract|async|readonly|get|set|override|declare)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>)?\s*\(/g)) {
      const methodName = method[1];
      const namePos = open + 1 + method.index + method[0].lastIndexOf(methodName);
      if (F.depth[namePos] !== F.depth[open] + 1) continue;
      const parameterOpen = safe.indexOf('(', namePos + methodName.length);
      const parameterClose = parameterOpen >= 0 ? F.parenMatch[parameterOpen] : -1;
      if (parameterClose < 0) continue;
      let bodyOpen = parameterClose + 1;
      while (bodyOpen < close && safe[bodyOpen] !== '{' && safe[bodyOpen] !== ';') bodyOpen++;
      if (safe[bodyOpen] !== '{') continue;
      const bodyClose = F.braceMatch[bodyOpen];
      if (bodyClose < 0) continue;
      symbols.push({
        name: methodName, kind: 'Method', className: name, filePath: rel,
        startLine: lineAt(raw, namePos), endLine: lineAt(raw, bodyClose),
        lines: lineAt(raw, bodyClose) - lineAt(raw, namePos) + 1,
        bodyTokens: bodyTokens(safe, bodyOpen, bodyClose),
        bodyShapeTokens: bodyShapeTokens(raw, safe, bodyOpen, bodyClose, methodName),
      });
    }
  }
  return symbols;
}

export function symbols(rel, raw, sanitizeFn = sanitize) {
  const safe = sanitizeFn(raw, 'ts');
  const idx = indexTs(rel, raw);
  const exportedNames = cjsExports(raw);
  const lines = raw.split('\n');
  const result = [...typeSymbols(rel, raw, safe, idx.F), ...testCaseSymbols(rel, raw, idx.F)];
  for (const fn of idx.functions) {
    const escapedName = fn.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const declaration = new RegExp(`(?:^|\\n)\\s*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?(?:function\\s+${escapedName}\\b|(?:const|let|var)\\s+${escapedName}\\s*=)`).exec(raw);
    const declarationOffset = declaration ? declaration.index + declaration[0].lastIndexOf(fn.name) : fn.body?.[0] ?? 0;
    const startLine = lineAt(raw, declarationOffset);
    const definition = lines[startLine - 1] ?? '';
    if (/^\s*(?:export\s+)?(?:const|let|var)\s+\w+\s*=/.test(definition) &&
      !definition.includes('=>') && !fn.binding) continue;
    const start = fn.body?.[0] ?? 0;
    let end = fn.body?.[1] ?? raw.length;
    if (/^\s*(?:export\s+)?(?:const|let|var)\s+\w+\s*=/.test(definition) && raw[end - 1] !== '}') {
      const semicolon = raw.indexOf(';', end);
      if (semicolon >= 0) end = semicolon + 1;
    }

    const endLine = lineAt(raw, end);
    result.push({
      name: fn.name, kind: 'Function', filePath: rel, startLine, endLine,
      lines: endLine - startLine + 1,
      isExported: /^\s*export\b/.test(definition) || new RegExp(`\\bexport\\s*\\{[^}]*\\b${fn.name}\\b`).test(raw),
      cjsExported: exportedNames.has(fn.name),
      bodyTokens: bodyTokens(safe, start, end),
      bodyShapeTokens: bodyShapeTokens(raw, safe, start, end, fn.name),
    });
  }
  for (const object of idx.objects) {
    for (const member of object.members) {
      result.push({
        name: member.name, kind: 'Method', className: object.name, filePath: rel,
        startLine: member.line, endLine: member.endLine, lines: member.endLine - member.line + 1,
        bodyTokens: bodyTokens(safe, member.pos, member.end),
        bodyShapeTokens: bodyShapeTokens(raw, safe, member.pos, member.end, member.name),
      });
    }
  }
  result.push(...(idx.routes ?? []));
  return result;
}

function callSites(rel, raw, idx) {
  const sites = [];
  const lineOf = (offset) => (raw.slice(0, offset).match(/\n/g) ?? []).length + 1;
  const scan = (enclosing, start, end) => {
    const body = raw.slice(start, end);
    for (const match of body.matchAll(/require\s*\(\s*(['"])([^'"]+)\1\s*\)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
      sites.push({ enclosing, name: match[3], receiver: null, requireFrom: match[2], line: lineOf(start + match.index) });
    }
    // `function name(` declares a nested function; it is not a call.
    for (const match of body.matchAll(/(?<![\w$.])(?<!\bfunction\s*\*?\s*)([A-Za-z_$][\w$]*)\s*\(/g)) {
      if (match[1] === 'require') continue;
      sites.push({ enclosing, name: match[1], receiver: null, line: lineOf(start + match.index) });
    }
    for (const match of body.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
      if (/require\s*\(\s*['"][^'"]+['"]\s*$/.test(body.slice(Math.max(0, match.index - 80), match.index))) continue;
      sites.push({ enclosing, name: match[2], receiver: match[1], line: lineOf(start + match.index) });
    }
    const code = idx.F.code.slice(start, end);
    for (const match of code.matchAll(/<\s*([A-Z][\w$]*)(?:\s*\.\s*([A-Z][\w$]*))?\b/g)) {
      const prefix = code.slice(0, match.index);
      const previous = prefix.match(/\S(?=\s*$)/)?.[0];
      const previousWord = prefix.match(/\b([A-Za-z_$][\w$]*)\s*$/)?.[1];
      if (previous && /[A-Za-z0-9_$)\].]/.test(previous) && previousWord !== 'return') continue;
      sites.push({
        enclosing,
        name: match[2] ?? match[1],
        receiver: match[2] ? match[1] : null,
        line: lineOf(start + match.index),
      });
    }
  };
  for (const fn of idx.functions) scan(fn.name, fn.body[0], fn.body[1]);
  for (const object of idx.objects) {
    for (const member of object.members) scan(`${object.name}.${member.name}`, member.pos, member.end);
  }
  return sites;
}

export function facts(rel, raw, sanitizeFn = sanitize) {
  const idx = indexTs(rel, raw);
  return {
    symbols: symbols(rel, raw, sanitizeFn), imports: idx.imports, callSites: callSites(rel, raw, idx),
    metadata: { nestedNames: idx.nestedNames },
  };
}

const QUERY_VARS = new Set(['qs', 'query', 'search', 'params', 'qstr']);

function routeHandlerName(path) {
  const clean = String(path ?? 'route').replace(/[^A-Za-z0-9_$]+/g, '_').replace(/^(\d)/, '_$1');
  return `${clean || 'route'}Handler`;
}

function functionJsonPrefix(root, rel) {
  if (!root) return 'api';
  const rootAbs = resolve(root);
  let dir = resolve(root, dirname(rel));
  while (dir.startsWith(rootAbs)) {
    const hostPath = join(dir, 'host.json');
    if (existsSync(hostPath)) {
      try {
        const host = JSON.parse(readFileSync(hostPath, 'utf8'));
        return String(host.extensions?.http?.routePrefix ?? 'api').replace(/^\/+|\/+$/g, '');
      } catch {
        return 'api';
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'api';
}

function functionJsonPath(root, rel, scriptFile) {
  const base = dirname(rel);
  const candidate = resolve(root ?? '.', base, scriptFile || 'index.js');
  return relative(resolve(root ?? '.'), candidate).replaceAll('\\', '/');
}

export function functionJsonFacts(rel, raw, root) {
  if (basename(rel) !== 'function.json') return { symbols: [], imports: [], callSites: [] };
  let definition;
  try {
    definition = JSON.parse(raw);
  } catch {
    return { symbols: [], imports: [], callSites: [] };
  }
  const trigger = (definition.bindings ?? []).find((binding) =>
    binding && binding.type === 'httpTrigger' && (binding.direction ?? 'in') === 'in');
  if (!trigger) return { symbols: [], imports: [], callSites: [] };
  const prefix = functionJsonPrefix(root, rel);
  const route = String(trigger.route || basename(dirname(rel))).replace(/^\/+|\/+$/g, '');
  const name = `/${[prefix, route].filter(Boolean).join('/')}`;
  const methods = Array.isArray(trigger.methods) && trigger.methods.length
    ? trigger.methods.map((method) => String(method).toUpperCase())
    : ['ANY'];
  const modulePath = functionJsonPath(root, rel, definition.scriptFile);
  const handler = `${modulePath}#${definition.entryPoint || 'default'}`;
  const lines = raw.split(/\r?\n/).length;
  const symbols = methods.map((method) => ({
    name,
    kind: 'Route',
    method,
    filePath: rel,
    startLine: 1,
    endLine: lines,
    lines,
    handler,
    bodyTokens: [],
    bodyShapeTokens: [],
  }));
  return {
    symbols,
    imports: [],
    callSites: [],
    metadata: { language: 'ts', functionJson: true, definition },
  };
}

function routeSymbols(rel, raw, code, F) {
  const routes = [];
  const inlineFunctions = [];
  const addRoute = (name, method, handler, start, end, inlineStart = -1) => {
    if (!name || !handler) return;
    let handlerName = handler;
    if (inlineStart >= 0) {
      handlerName = routeHandlerName(name);
      const firstBody = code.indexOf('{', inlineStart);
      const bodyStart = firstBody >= 0 ? firstBody : inlineStart;
      const bodyEnd = firstBody >= 0 ? F.braceMatch[firstBody] : end;
      if (bodyEnd < 0) return;
      inlineFunctions.push({
        name: handlerName, file: rel, body: [bodyStart, bodyEnd],
        line: F.lineOf(inlineStart), endLine: F.lineOf(bodyEnd),
      });
    }
    routes.push({
      name, kind: 'Route', method, filePath: rel,
      startLine: F.lineOf(start), endLine: F.lineOf(end),
      lines: F.lineOf(end) - F.lineOf(start) + 1, handler: handlerName,
      bodyTokens: bodyTokens(code, start, end),
      bodyShapeTokens: bodyShapeTokens(raw, code, start, end, handlerName),
    });
  };
  for (const match of raw.matchAll(/\bapp\.http\s*\(/g)) {
    const open = raw.indexOf('(', match.index);
    const close = open >= 0 ? F.parenMatch[open] : -1;
    if (open < 0 || close < 0) continue;
    const parts = splitTopLevel(code, open + 1, close);
    const name = literalValue(raw.slice(parts[0][0], parts[0][1]).trim());
    if (!parts[1]) continue;
    const objectOpen = raw.indexOf('{', parts[1][0]);
    const objectClose = objectOpen >= 0 ? F.braceMatch[objectOpen] : -1;
    if (objectOpen < 0 || objectClose < 0) continue;
    const object = raw.slice(objectOpen + 1, objectClose);
    const route = literalValue(object.match(/\broute\s*:\s*(['"`][\s\S]*?['"`])/)?.[1]) ?? name;
    const methodsMatch = object.match(/\bmethods\s*:\s*\[([^\]]*)\]/);
    const methods = methodsMatch
      ? [...methodsMatch[1].matchAll(/(['"`])([A-Za-z]+)\1/g)].map((item) => item[2].toUpperCase())
      : ['ANY'];
    const handlerMatch = /\bhandler\s*:\s*/.exec(object);
    if (!handlerMatch) continue;
    const handlerOffset = objectOpen + 1 + handlerMatch.index + handlerMatch[0].length;
    const handlerText = raw.slice(handlerOffset, objectClose);
    const inline = /^(?:async\s+)?function\b/.test(handlerText) ||
      /^(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(handlerText);
    const handler = inline ? routeHandlerName(route) : handlerText.match(/^([A-Za-z_$][\w$]*)/)?.[1];
    for (const method of methods) addRoute(route, method, handler, match.index, close, inline ? handlerOffset : -1);
  }
  for (const match of raw.matchAll(/<Route\b/g)) {
    const tagEnd = raw.indexOf('>', match.index);
    if (tagEnd < 0) continue;
    const props = raw.slice(match.index, tagEnd);
    const path = literalValue(props.match(/\bpath\s*=\s*(['"][\s\S]*?['"])/)?.[1]);
    const handler = props.match(/\bComponent\s*=\s*\{\s*([A-Z][\w$]*(?:\.[A-Z][\w$]*)?)\s*\}/)?.[1]
      ?? props.match(/\belement\s*=\s*\{\s*<\s*([A-Z][\w$]*(?:\.[A-Z][\w$]*)?)/)?.[1];
    addRoute(path, 'ROUTE', handler, match.index, tagEnd);
  }
  const routeObjects = [];
  for (let open = 0; open < raw.length; open++) {
    if (raw[open] !== '{') continue;
    const close = F.braceMatch[open];
    if (close < 0) continue;
    const object = raw.slice(open, close + 1);
    const path = literalValue(object.match(/^\{\s*path\s*:\s*(['"][\s\S]*?['"])/)?.[1]);
    if (!path) continue;
    const handler = object.match(/\bComponent\s*:\s*([A-Z][\w$]*(?:\.[A-Z][\w$]*)?)/)?.[1]
      ?? object.match(/\belement\s*:\s*<\s*([A-Z][\w$]*(?:\.[A-Z][\w$]*)?)/)?.[1];
    routeObjects.push({ open, close, path, handler });
  }
  const joinPath = (parent, child) => child.startsWith('/') ? child :
    `${parent.replace(/\/+$/, '')}/${child.replace(/^\/+/, '')}`.replace(/^\/+/, '/');
  for (const routeObject of routeObjects) {
    const parent = routeObjects
      .filter((candidate) => candidate.open < routeObject.open && candidate.close > routeObject.close &&
        /\bchildren\s*:/.test(raw.slice(candidate.open, routeObject.open)))
      .sort((a, b) => (b.open - a.open))[0];
    const path = parent ? joinPath(parent.path, routeObject.path) : routeObject.path;
    addRoute(path, 'ROUTE', routeObject.handler, routeObject.open, routeObject.close);
  }
  return { routes, inlineFunctions };
}

export function indexTs(rel, raw) {
  const F = indexFile(rel, raw, 'ts');
  const code = F.code;
  const objects = [];
  for (const m of code.matchAll(/export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    const close = F.braceMatch[open];
    if (close < 0) continue;
    const objDepth = F.depth[open];
    const found = [];
    // Members of these objects are indented exactly two spaces (prettier layout). Parameter names inside a
    // multi-line signature are indented deeper, so they are excluded.
    for (const mm of code.slice(open + 1, close).matchAll(/(?:^|\n)( *)([A-Za-z_$][\w$]*)\s*:/g)) {
      if (mm[1].length !== 2) continue;
      const pos = open + 1 + mm.index + mm[0].lastIndexOf(mm[2]);
      if (F.depth[pos] === objDepth + 1) found.push({ name: mm[2], pos });
    }
    const members = found.map((f, i) => {
      const end = i + 1 < found.length ? found[i + 1].pos : close;
      return { name: f.name, pos: f.pos, end, line: F.lineOf(f.pos), endLine: F.lineOf(end) };
    });
    objects.push({ name: m[1], file: rel, line: F.lineOf(m.index), endLine: F.lineOf(close), members });
  }

  const functions = [];
  const nestedNames = [];
  for (const m of code.matchAll(/(?:^|\n)\s*(?:(?:export\s+(?:default\s+)?)|(?:(?:module\.)?exports(?:\.[A-Za-z_$][\w$]*)?\s*=\s*))?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>)?\s*\(/g)) {
    const nameOffset = m.index + m[0].lastIndexOf(m[1]);
    if (F.depth[nameOffset] !== 0) nestedNames.push(m[1]);
    const open = m.index + m[0].length - 1;
    const close = F.parenMatch[open];
    if (close < 0) continue;
    const b = functionBodyOpen(code, F, close);
    if (code[b] !== '{') continue;
    functions.push({ name: m[1], file: rel, body: [b, F.braceMatch[b]], line: F.lineOf(m.index), endLine: F.lineOf(F.braceMatch[b]) });
  }
  for (const m of code.matchAll(/(?:^|\n)\s*module\.exports\s*=\s*(?:async\s+)?function\s*\(/g)) {
    const open = code.indexOf('(', m.index);
    const close = open >= 0 ? F.parenMatch[open] : -1;
    if (close < 0) continue;
    const bodyOpen = functionBodyOpen(code, F, close);
    if (bodyOpen < 0 || F.braceMatch[bodyOpen] < 0) continue;
    functions.push({
      name: 'default', file: rel, body: [bodyOpen, F.braceMatch[bodyOpen]],
      line: F.lineOf(m.index), endLine: F.lineOf(F.braceMatch[bodyOpen]),
    });
  }
  for (const m of code.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g)) {
    const nameOffset = m.index + m[0].lastIndexOf(m[1]);
    if (F.depth[nameOffset] !== 0) nestedNames.push(m[1]);
    const after = m.index + m[0].length;
    const binding = code.slice(after);
    const functionExpressionOpen = functionExpressionParameterOpen(binding);
    if (functionExpressionOpen >= 0) {
      const open = after + functionExpressionOpen;
      const close = F.parenMatch[open];
      if (close < 0) continue;
      const bodyOpen = functionBodyOpen(code, F, close);
      if (bodyOpen < 0 || F.braceMatch[bodyOpen] < 0) continue;
      functions.push({
        name: m[1], file: rel, body: [bodyOpen, F.braceMatch[bodyOpen]],
        line: F.lineOf(m.index), endLine: F.lineOf(F.braceMatch[bodyOpen]),
        binding: 'function',
      });
      continue;
    }
    const arrow = findArrow(code, after);
    if (arrow < 0) continue;
    const between = code.slice(after, arrow);
    if (between.includes(';') || /\n\s*(const|let|var|function|export|return)\b/.test(between)) continue;
    if (!isArrowBinding(between)) continue;
    let b = arrow + 2;
    while (b < F.n && /\s/.test(code[b])) b++;
    let span;
    if (code[b] === '{') span = [b, F.braceMatch[b]];
    else {
      let k = b;
      let pd = 0;
      while (k < F.n) {
        const ch = code[k];
        if ('([{'.includes(ch)) pd++;
        else if (')]}'.includes(ch)) {
          if (pd === 0) break;
          pd--;
        } else if ((ch === ';' || ch === '\n') && pd <= 0) break;
        k++;
      }
      span = [b, k];
    }
    functions.push({ name: m[1], file: rel, body: span, line: F.lineOf(m.index), endLine: F.lineOf(span[1]), binding: 'arrow' });
  }
  for (const m of code.matchAll(/(?:^|\n)\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g)) {
    const nameOffset = m.index + m[0].lastIndexOf(m[1]);
    if (F.depth[nameOffset] !== 0) continue;
    const arrow = code.indexOf('=>', m.index);
    let b = arrow + 2;
    while (b < F.n && /\s/.test(code[b])) b++;
    let span;
    if (code[b] === '{') span = [b, F.braceMatch[b]];
    else {
      const semicolon = code.indexOf(';', b);
      span = [b, semicolon < 0 ? F.n : semicolon];
    }
    functions.push({ name: m[1], file: rel, body: span, line: F.lineOf(m.index), endLine: F.lineOf(span[1]) });
  }

  const imports = [];
  for (const m of raw.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    for (const part of m[1].split(',')) {
      const p = part.trim();
      if (!p) continue;
      const asM = /^([\w$]+)\s+as\s+([\w$]+)$/.exec(p);
      imports.push({ imported: asM ? asM[1] : p, local: asM ? asM[2] : p, from: m[2], line: F.lineOf(m.index) });
    }
  }
  for (const m of raw.matchAll(/import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"]/g)) {
    imports.push({ imported: '*', local: m[1], namespace: true, from: m[2], line: F.lineOf(m.index) });
  }
  for (const m of raw.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*(['"])([^'"]+)\2\s*\)/g)) {
    imports.push({ imported: '*', local: m[1], namespace: true, from: m[3], line: F.lineOf(m.index), commonjs: true });
  }
  for (const m of raw.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*(['"])([^'"]+)\2\s*\)/g)) {
    for (const part of m[1].split(',')) {
      const [imported, local] = part.trim().split(/\s*:\s*/);
      if (imported) imports.push({ imported, local: local ?? imported, from: m[3], line: F.lineOf(m.index), commonjs: true });
    }
  }
  for (const m of raw.matchAll(/require\s*\(\s*(['"])([^'"]+)\1\s*\)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
    imports.push({ imported: m[3], local: m[3], from: m[2], line: F.lineOf(m.index), commonjs: true });
  }
  const parsedRoutes = routeSymbols(rel, raw, code, F);
  functions.push(...parsedRoutes.inlineFunctions);
  return { rel, F, objects, functions, imports, routes: parsedRoutes.routes, nestedNames };
}

// Calls of fetch(...) / request(...) inside code[start, end). Returns raw first argument and HTTP method.
export function httpCallsIn(W, start, end) {
  const F = W.F;
  const out = [];
  for (const m of F.code.slice(start, end).matchAll(/(?<![\w$.])(fetch|request)\b/g)) {
    let p = start + m.index + m[0].length;
    while (p < F.n && /\s/.test(F.code[p])) p++;
    if (F.code[p] === '<') {
      // generic type arguments may contain parentheses (request<import('../types').X>(...)): skip to the matching '>'
      let depth = 0;
      for (; p < F.n; p++) {
        if (F.code[p] === '<') depth++;
        else if (F.code[p] === '>') {
          depth--;
          if (depth === 0) {
            p++;
            break;
          }
        }
      }
      while (p < F.n && /\s/.test(F.code[p])) p++;
    }
    if (F.code[p] !== '(') continue;
    const open = p;
    const close = F.parenMatch[open];
    if (close < 0) continue;
    const parts = splitTopLevel(F.code, open + 1, close, ',');
    const firstRaw = F.raw.slice(parts[0][0], parts[0][1]).trim();
    const optsRaw = parts[1] ? F.raw.slice(parts[1][0], parts[1][1]) : '';
    const method = (/method\s*:\s*['"`](\w+)['"`]/.exec(optsRaw)?.[1] ?? 'GET').toUpperCase();
    let literal = 'nonliteral';
    let text = firstRaw;
    if (firstRaw.startsWith('`') && firstRaw.endsWith('`') && firstRaw.length >= 2) {
      literal = 'template';
      text = firstRaw.slice(1, -1);
    } else if (/^(['"]).*\1$/s.test(firstRaw)) {
      literal = 'string';
      text = firstRaw.slice(1, -1);
    }
    const pos = m.index + start;
    out.push({ fn: m[1], method, literal, text, detail: squish(firstRaw), line: F.lineOf(pos), endLine: F.lineOf(close), pos });
  }
  return out;
}


// `${getApiBaseUrl()}/api/x/${id}?${qs}` -> { ok, path: '/api/x/{id}' } or { ok: false, reason, detail }.
export function normalizeClientUrl(call) {
  if (call.literal === 'nonliteral') return { ok: false, reason: 'non-literal-url', detail: call.detail };
  const text = call.text;
  const parts = [];
  let buf = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '$' && text[i + 1] === '{') {
      let depth = 0;
      let j = i + 2;
      for (; j < text.length; j++) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}') {
          if (depth === 0) break;
          depth--;
        }
      }
      parts.push({ type: 'text', value: buf });
      buf = '';
      parts.push({ type: 'expr', value: text.slice(i + 2, j).trim() });
      i = j + 1;
      continue;
    }
    buf += text[i];
    i++;
  }
  parts.push({ type: 'text', value: buf });
  let path = '';
  let cut = false;
  for (const p of parts) {
    if (cut) break;
    if (p.type === 'text') {
      const q = p.value.indexOf('?');
      if (q >= 0) {
        path += p.value.slice(0, q);
        cut = true;
      } else path += p.value;
      continue;
    }
    if (p.value === 'getApiBaseUrl()' && path === '') continue;
    if (QUERY_VARS.has(p.value)) {
      cut = true;
      continue;
    }
    if (/^[A-Za-z_$][\w$]*$/.test(p.value)) {
      if (path === '') return { ok: false, reason: 'dynamic-base-url', detail: `\${${p.value}}` };
      path += `{${p.value}}`;
      continue;
    }
    return { ok: false, reason: 'dynamic-url', detail: `\${${p.value}}` };
  }
  path = path.trim().replace(/\/+$/, '');
  if (!path.startsWith('/api/') && path !== '/api') return { ok: false, reason: 'non-api-url', detail: path };
  return { ok: true, path };
}

// Calls `obj.member(` inside code[start, end): the UI side of an API wrapper call.
export function memberCallsIn(W, start, end) {
  const F = W.F;
  const out = [];
  for (const m of F.code.slice(start, end).matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
    const pos = start + m.index;
    out.push({ obj: m[1], member: m[2], pos, line: F.lineOf(pos) });
  }
  return out;
}
