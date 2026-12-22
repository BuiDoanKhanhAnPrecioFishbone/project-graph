import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function findFunction(raw, name) {
  const marker = new RegExp(`function\\s+${name}\\s*\\(`).exec(raw);
  if (!marker) throw new Error(`function ${name} not found`);
  const open = raw.indexOf('{', marker.index);
  if (open < 0) throw new Error(`body for ${name} not found`);
  return { marker, open };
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

function findBalancedClose(raw, open) {
  let depth = 0;
  for (let i = open; i < raw.length; i++) {
    if (raw[i] === '{') depth++;
    else if (raw[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

export function insertInFunction(raw, name, line) {
  const { open } = findFunction(raw, name);
  return `${raw.slice(0, open + 1)}\n${line}${raw.slice(open + 1)}`;
}

export function insertInMethod(raw, name, line) {
  const marker = findMethod(raw, name);
  if (!marker) throw new Error(`method ${name} not found`);
  const open = raw.indexOf('{', marker.index);
  if (open < 0) throw new Error(`body for ${name} not found`);
  return `${raw.slice(0, open + 1)}\n${line}${raw.slice(open + 1)}`;
}

export function copyFunction(raw, name, newName) {
  const { marker, open } = findFunction(raw, name);
  const close = findBalancedClose(raw, open);
  if (close < 0) throw new Error(`body for ${name} not found`);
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
