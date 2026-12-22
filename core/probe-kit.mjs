import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function findFunction(raw, name) {
  const declaration = new RegExp(`function\\s+${name}\\s*\\(`).exec(raw);
  if (declaration) {
    const open = raw.indexOf('{', declaration.index);
    if (open < 0) throw new Error(`body for ${name} not found`);
    return { marker: declaration, open, arrowParams: null };
  }
  const arrow = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:const|let|var)\\s+${name}\\s*=\\s*(?:async\\s+)?(?:\\([^\\n]*\\)|[A-Za-z_$][\\w$]*)\\s*=>`).exec(raw);
  if (!arrow) throw new Error(`function ${name} not found`);
  const arrowStart = raw.indexOf('=>', arrow.index);
  const open = raw.indexOf('{', arrowStart + 2);
  const equals = raw.indexOf('=', arrow.index);
  const parameterText = raw.slice(equals + 1, arrowStart).trim().replace(/^async\s+/, '').trim();
  if (open < 0) {
    const semicolon = raw.indexOf(';', arrowStart + 2);
    const expressionEnd = semicolon >= 0 ? semicolon : raw.indexOf('\n', arrowStart + 2);
    return {
      marker: arrow,
      open: -1,
      arrowParams: parameterText.startsWith('(') && parameterText.endsWith(')')
        ? parameterText.slice(1, -1) : parameterText,
      expressionStart: arrowStart + 2,
      expressionEnd: expressionEnd < 0 ? raw.length : expressionEnd,
    };
  }
  return {
    marker: arrow,
    open,
    arrowParams: parameterText.startsWith('(') && parameterText.endsWith(')')
      ? parameterText.slice(1, -1) : parameterText,
  };
}

function findMethod(raw, name) {
  const expression = new RegExp(`\\b${name}\\s*\\(`, 'g');
  let first = null;
  for (const match of raw.matchAll(expression)) {
    if (!first) first = match;
    const lineStart = raw.lastIndexOf('\n', match.index) + 1;
    const line = raw.slice(lineStart, match.index);
    if (/\b(?:public|private|protected|internal|static|async|virtual|override)\b/.test(line)) return match;
  }
  return first;
}

function findObjectProperty(raw, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const expression = new RegExp(`(^|\\n)([ \\t]*)${escaped}\\s*:`, 'g');
  const match = expression.exec(raw);
  if (!match) return null;
  const lineStart = match.index + (match[1] === '\n' ? 1 : 0);
  const lineEnd = raw.indexOf('\n', lineStart);
  return { lineStart, lineEnd: lineEnd < 0 ? raw.length : lineEnd };
}

function findBalancedClose(raw, open) {
  let depth = 0;
  for (let i = open; i < raw.length; i++) {
    if (raw[i] === '{') depth++;
    else if (raw[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

export function insertInFunction(raw, name, line) {
  const { open, expressionStart, expressionEnd } = findFunction(raw, name);
  if (open < 0) {
    const expression = raw.slice(expressionStart, expressionEnd).trim();
    return `${raw.slice(0, expressionStart)}{\n${line}return ${expression};\n}${raw.slice(expressionEnd)}`;
  }
  return `${raw.slice(0, open + 1)}\n${line}${raw.slice(open + 1)}`;
}

export function insertInMethod(raw, name, line) {
  const marker = findMethod(raw, name);
  if (!marker) {
    const property = findObjectProperty(raw, name);
    if (!property) throw new Error(`method ${name} not found`);
    const comment = line.trim().replace(/\s+$/, '');
    return `${raw.slice(0, property.lineEnd)} ${comment}${raw.slice(property.lineEnd)}`;
  }
  const open = raw.indexOf('{', marker.index);
  if (open < 0) throw new Error(`body for ${name} not found`);
  return `${raw.slice(0, open + 1)}\n${line}${raw.slice(open + 1)}`;
}

export function copyFunction(raw, name, newName) {
  const { marker, open, arrowParams, expressionStart, expressionEnd } = findFunction(raw, name);
  if (open < 0) {
    const expression = raw.slice(expressionStart, expressionEnd).trim();
    return `export function ${newName}(${arrowParams}) { return ${expression}; }`;
  }
  const close = findBalancedClose(raw, open);
  if (close < 0) throw new Error(`body for ${name} not found`);
  if (arrowParams !== null) return `export function ${newName}(${arrowParams}) ${raw.slice(open, close + 1)}`;
  return `export function ${newName}(${raw.slice(marker.index + marker[0].length, close + 1)}`;
}

export function copyMethod(raw, name, newName, className) {
  const method = findMethod(raw, name);
  if (!method) throw new Error(`method ${name} not found`);
  const open = raw.indexOf('{', method.index);
  const close = findBalancedClose(raw, open);
  if (open < 0 || close < 0) throw new Error(`body for ${name} not found`);
  const classMarker = new RegExp(`\\bclass\\s+${className}\\b`).exec(raw);
  if (!classMarker) throw new Error(`class ${className} not found`);
  const classOpen = raw.indexOf('{', classMarker.index);
  const classClose = findBalancedClose(raw, classOpen);
  if (classOpen < 0 || classClose < 0 || method.index < classOpen || method.index > classClose) {
    throw new Error(`method ${name} is not inside class ${className}`);
  }
  const lineStart = raw.lastIndexOf('\n', method.index) + 1;
  const declaration = raw.slice(lineStart, close + 1).replace(
    new RegExp(`\\b${name}\\b`), newName,
  );
  return `${raw.slice(0, classClose)}\n${declaration}\n${raw.slice(classClose)}`;
}

export function addPublicMethod(raw, className, name) {
  const classMarker = new RegExp(`\\bclass\\s+${className}\\b`).exec(raw);
  if (!classMarker) throw new Error(`class ${className} not found`);
  const classOpen = raw.indexOf('{', classMarker.index);
  const classClose = findBalancedClose(raw, classOpen);
  if (classOpen < 0 || classClose < 0) throw new Error(`body for class ${className} not found`);
  const indent = /^\s*/m.exec(raw.slice(classOpen + 1))?.[0] ?? '  ';
  return `${raw.slice(0, classClose)}\n${indent}public void ${name}() { }\n${raw.slice(classClose)}`;
}

export function createProbeKit() {
  return {
    insertInFunction,
    insertInMethod,
    copyFunction,
    copyMethod,
    addPublicMethod,
    read: (path) => readFile(path, 'utf8'),
    write: (path, content) => writeFile(path, content),
    writePlan: async (root, id, steps) => {
      const dir = join(root, '.graph', 'plans', id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'plan.json'), `${JSON.stringify({ id, goal: 'probe', steps }, null, 2)}\n`);
    },
  };
}
