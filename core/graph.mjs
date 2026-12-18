import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, normalize, relative, resolve } from 'node:path';
import { BCL_STATIC } from '../plugins/lang-csharp/index.mjs';
import { matchesGlob } from './config.mjs';

const TS_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];
const CS_NOISE = new Set(['Select', 'Where', 'Any', 'First', 'FirstOrDefault', 'ToList', 'Count', 'Add', 'Remove', 'ToString']);

const fullName = (symbol) => symbol.className ? `${symbol.className}.${symbol.name}` : symbol.name;
const anchorOf = (symbol) => symbol.kind === 'Route'
  ? `${String(symbol.method ?? 'GET').toUpperCase()} ${symbol.name}`
  : `${symbol.filePath}#${fullName(symbol)}`;
const baseName = (type) => String(type ?? '').replace(/<.*$/s, '').split('.').pop().replace(/\?$/, '');

function factsByFile(facts) {
  return new Map(facts.map((item) => [item.filePath, item]));
}

function tsConfigFor(file, root, supplied) {
  if (supplied?.has(file)) return supplied.get(file);
  if (!root) return null;
  let dir = resolve(root, dirname(file));
  const rootAbs = resolve(root);
  while (dir.startsWith(rootAbs)) {
    const path = join(dir, 'tsconfig.json');
    if (existsSync(path)) {
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8'));
        const options = parsed.compilerOptions ?? {};
        return { baseUrl: options.baseUrl ?? '.', paths: options.paths ?? {}, dir: relative(rootAbs, dir).replaceAll('\\', '/') };
      } catch { return null; }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function pathCandidates(path, files) {
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//, '');
  const candidates = [normalized];
  if (!extname(normalized)) for (const ext of TS_EXTENSIONS) candidates.push(`${normalized}${ext}`);
  for (const ext of TS_EXTENSIONS) candidates.push(`${normalized}/index${ext}`);
  return candidates.find((candidate) => files.has(candidate)) ?? null;
}

function resolveImport(from, specifier, options) {
  if (!specifier.startsWith('.') && !specifier.startsWith('@')) return null;
  const files = options.files;
  let base;
  if (specifier.startsWith('.')) base = normalize(join(dirname(from), specifier));
  else {
    const config = tsConfigFor(from, options.root, options.tsconfigs);
    const pathEntries = Object.entries(config?.paths ?? {});
    const match = pathEntries.find(([pattern]) => pattern.endsWith('/*')
      ? specifier.startsWith(pattern.slice(0, -1)) : specifier === pattern);
    if (!match) return null;
    const tail = match[0].endsWith('/*') ? specifier.slice(match[0].length - 1) : '';
    const mapped = match[1][0].replace('*', tail);
    const baseDir = config?.dir ? join(config.dir, config.baseUrl ?? '.') : (config?.baseUrl ?? '.');
    base = normalize(join(baseDir, mapped));
  }
  return pathCandidates(base, files);
}

function symbolFor(facts, name, className = null) {
  return (facts?.symbols ?? []).filter((symbol) => symbol.kind !== 'TestCase' &&
    symbol.name === name && (!className || symbol.className === className));
}

function routeHandlerSymbols(route, fact, byFile, options) {
  const handler = String(route.handler ?? '');
  const separator = handler.indexOf('#');
  if (separator >= 0) {
    const file = handler.slice(0, separator).replaceAll('\\', '/');
    const name = handler.slice(separator + 1);
    const targetFact = byFile.get(file);
    let candidates = name === 'default'
      ? (targetFact?.symbols ?? []).filter((symbol) => symbol.isExported || symbol.cjsExported)
      : symbolFor(targetFact, name);
    if (name === 'default' && candidates.length > 1) {
      candidates = candidates.filter((symbol) => symbol.cjsExported);
    }
    return candidates;
  }
  const imports = new Map();
  for (const item of fact.imports ?? []) {
    const targetFile = resolveImport(fact.filePath, item.from, options);
    if (targetFile) imports.set(item.local, { ...item, targetFile });
  }
  const imported = imports.get(handler);
  if (imported) {
    return symbolFor(byFile.get(imported.targetFile), imported.imported);
  }
  return symbolFor(fact, handler);
}

function sourceSymbol(fact, enclosing) {
  if (!enclosing) return null;
  const [className, name] = enclosing.includes('.') ? enclosing.split(/\.(?=[^.]+$)/) : [null, enclosing];
  return symbolFor(fact, name, className)[0] ?? symbolFor(fact, enclosing)[0] ?? null;
}

// Keys of the edges already in each array, so a duplicate check is a set lookup, not a scan of every edge.
const edgeKeys = new WeakMap();
const edgeKey = (edge) => `${edge.kind}|${edge.from}|${edge.to}|${edge.line ?? ''}`;

function addEdge(edges, edge) {
  let keys = edgeKeys.get(edges);
  if (!keys || keys.size !== edges.length) {
    keys = new Set(edges.map(edgeKey));
    edgeKeys.set(edges, keys);
  }
  const key = edgeKey(edge);
  if (keys.has(key)) return;
  keys.add(key);
  edges.push(edge);
}

function buildTsEdges(facts, options, edges, unresolved) {
  const byFile = factsByFile(facts);
  for (const fact of facts) {
    const imports = new Map();
    for (const item of fact.imports ?? []) {
      const targetFile = resolveImport(fact.filePath, item.from, options);
      if (!targetFile) continue;
      imports.set(item.local, { ...item, targetFile });
      addEdge(edges, { kind: 'IMPORTS', from: fact.filePath, to: targetFile, status: 'exact', line: item.line });
    }
    for (const site of fact.callSites ?? []) {
      if (options.focusNames?.size && !options.focusNames.has(site.name)) continue;
      const source = sourceSymbol(fact, site.enclosing);
      if (!source) { unresolved.set(fact.filePath, (unresolved.get(fact.filePath) ?? 0) + 1); continue; }
      const from = anchorOf(source);
      let candidates = [];
      const imported = site.requireFrom
        ? { imported: site.name, local: site.name, from: site.requireFrom, commonjs: true }
        : imports.get(site.receiver ?? site.name);
      if (imported) {
        const targetFile = imported.targetFile ?? resolveImport(fact.filePath, imported.from, options);
        const targetFact = byFile.get(targetFile);
        if (imported.namespace && !site.receiver && !site.requireFrom) {
          candidates = (targetFact?.symbols ?? []).filter((symbol) =>
            (symbol.isExported || symbol.cjsExported) && symbol.kind !== 'TestCase');
        } else {
          candidates = symbolFor(targetFact, site.name, site.receiver && !imported.namespace ? imported.imported : null);
          if (candidates.length === 0) candidates = symbolFor(targetFact, imported.imported);
          if (candidates.length === 0 && imported.namespace) {
            candidates = (targetFact?.symbols ?? []).filter((symbol) =>
              (symbol.isExported || symbol.cjsExported) && symbol.name === site.name);
          }
        }
      } else if (site.receiver) {
        candidates = symbolFor(fact, site.name, site.receiver);
      } else {
        candidates = symbolFor(fact, site.name);
      }
      const via = site.receiver ? 'object-member' : (imported ? 'import' : 'same-file');
      if (candidates.length === 1) addEdge(edges, { kind: 'CALLS', from, to: anchorOf(candidates[0]), status: 'exact', line: site.line, via });
      else if (candidates.length > 1) unresolved.set(fact.filePath, (unresolved.get(fact.filePath) ?? 0) + 1);
      else unresolved.set(fact.filePath, (unresolved.get(fact.filePath) ?? 0) + 1);
    }
    for (const route of fact.symbols?.filter((symbol) => symbol.kind === 'Route') ?? []) {
      const candidates = routeHandlerSymbols(route, fact, byFile, options);
      if (candidates?.length === 1) addEdge(edges, {
        kind: 'HANDLES', from: anchorOf(route), to: anchorOf(candidates[0]), status: 'exact',
      });
    }
  }
}

function buildCsEdges(facts, options, edges, unresolved) {
  const methodsByType = new Map();
  const methodsByFileType = new Map();
  for (const fact of facts) {
    for (const symbol of fact.symbols.filter((item) => item.kind === 'Method')) {
      const method = { ...symbol, fact };
      if (!methodsByType.has(method.className)) methodsByType.set(method.className, []);
      methodsByType.get(method.className).push(method);
      const key = `${fact.filePath}:${method.className}`;
      if (!methodsByFileType.has(key)) methodsByFileType.set(key, []);
      methodsByFileType.get(key).push(method);
    }
  }
  const registrations = options.registrations ?? facts.flatMap((fact) => fact.metadata?.registrations ?? []);
  // Registered implementations per interface name, built once: looking them up per call site was most of the build time.
  const implsByIface = new Map();
  for (const item of registrations ?? []) {
    if (!item.impl) continue;
    const key = baseName(item.iface);
    if (!implsByIface.has(key)) implsByIface.set(key, []);
    implsByIface.get(key).push(baseName(item.impl));
  }
  const typeInfo = new Map(facts.flatMap((fact) => (fact.metadata?.types ?? []).map((type) => [`${fact.filePath}:${type.name}`, { ...type, fact }])));
  const typesByName = new Map();
  for (const type of typeInfo.values()) {
    if (!typesByName.has(type.name)) typesByName.set(type.name, []);
    typesByName.get(type.name).push(type);
  }
  const extensionMethods = facts.flatMap((fact) => (fact.metadata?.extensions ?? []).map((extension) => ({ ...extension, fact })));
  const byType = (name) => methodsByType.get(name) ?? [];
  const assignableTypes = (name) => {
    const result = [];
    const seen = new Set();
    const visit = (current) => {
      if (!current || seen.has(current)) return;
      seen.add(current);
      result.push(current);
      for (const type of typesByName.get(current) ?? []) for (const base of type.bases ?? []) visit(baseName(base));
    };
    visit(baseName(name));
    return result;
  };
  const extensionNamespaceAllowed = (extension, fact, globalUsings) => {
    const callerNamespace = fact.metadata?.namespace ?? '';
    const extensionNamespace = extension.namespace ?? '';
    const enclosing = callerNamespace && (extensionNamespace === callerNamespace ||
      callerNamespace.startsWith(`${extensionNamespace}.`));
    const imported = (fact.metadata?.usings ?? []).includes(extensionNamespace) || globalUsings.has(extensionNamespace);
    return enclosing || imported;
  };
  const testGlobs = options.testGlobs ?? [];
  const globalUsings = new Set(facts
    .filter((fact) => fact.filePath.split('/').at(-1) === 'GlobalUsings.cs')
    .flatMap((fact) => fact.metadata?.usings ?? []));
  for (const fact of facts) {
    for (const site of fact.callSites ?? []) {
      if (options.focusNames?.size && !options.focusNames.has(site.name)) continue;
      if (BCL_STATIC.has(site.receiver?.split('.')[0]) || BCL_STATIC.has(baseName(site.receiverType))) continue;
      const source = sourceSymbol(fact, site.enclosing);
      if (!source) { unresolved.set(fact.filePath, (unresolved.get(fact.filePath) ?? 0) + 1); continue; }
      const sourceType = typeInfo.get(`${fact.filePath}:${source.className}`);
      const receiver = site.receiver ?? null;
      let receiverType = site.receiverType;
      let via = site.receiverVia ?? null;
      if (!receiverType && receiver === 'this') {
        receiverType = source?.className ?? null;
        via = 'same-class';
      } else if (!receiverType && receiver === 'base') {
        receiverType = sourceType?.bases?.[0] ?? null;
        via = 'same-class';
      }
      let targets = [];
      const iface = receiverType && baseName(receiverType);
      const impls = (iface && implsByIface.get(iface)) || [];
      if (impls.length) {
        targets = [...new Set(impls)].flatMap((impl) => byType(impl).filter((method) => method.name === site.name));
        if (targets.length) via = 'registration';
      } else if (receiverType) {
        targets = byType(baseName(receiverType)).filter((method) => method.name === site.name &&
          (via !== 'static' || method.isStatic));
      } else if (!receiver) {
        targets = (methodsByFileType.get(`${fact.filePath}:${source.className}`) ?? [])
          .filter((method) => method.name === site.name);
        via = 'same-class';
      } else if (site.receiverVia === 'static' &&
        receiver?.split('.').every((part) => /^[A-Z]/.test(baseName(part))) &&
        methodsByType.has(baseName(receiver))) {
        targets = byType(baseName(receiver)).filter((method) => method.name === site.name && method.isStatic);
        if (targets.length) via = 'static';
      }
      if (!targets.length && !receiver) receiverType = source?.className ?? null;
      if (!targets.length && receiverType) {
        const receiverTypes = new Set(assignableTypes(receiverType));
        const matchingExtensions = extensionMethods.filter((extension) =>
          extension.name === site.name &&
          receiverTypes.has(baseName(extension.extendedType)) &&
          extensionNamespaceAllowed(extension, fact, globalUsings),
        );
        targets = matchingExtensions.flatMap((extension) =>
          byType(extension.className).filter((method) => method.name === site.name && method.isStatic));
        if (targets.length) via = 'extension';
      }
      // Production code cannot call into the test project, so test fakes registered for an interface are not targets.
      if (testGlobs.length && !matchesGlob(fact.filePath, testGlobs)) {
        targets = targets.filter((method) => !matchesGlob(method.filePath ?? '', testGlobs));
      }
      if (targets.length === 1) addEdge(edges, { kind: 'CALLS', from: anchorOf(source), to: anchorOf(targets[0]), status: 'exact', line: site.line, via: via ?? 'field' });
      else if (targets.length > 1) for (const target of targets) addEdge(edges, { kind: 'CALLS', from: anchorOf(source), to: anchorOf(target), status: 'candidate', line: site.line, via: via ?? 'field' });
      else unresolved.set(fact.filePath, (unresolved.get(fact.filePath) ?? 0) + 1);
    }
  }
  for (const fact of facts) {
    for (const route of fact.symbols.filter((symbol) => symbol.kind === 'Route')) {
      const [className, methodName] = String(route.handler ?? '').split(/\.(?=[^.]+$)/);
      const target = (methodsByFileType.get(`${fact.filePath}:${className}`) ?? [])
        .find((method) => method.name === methodName);
      if (target) addEdge(edges, { kind: 'HANDLES', from: anchorOf(route), to: anchorOf(target), status: 'exact' });
    }
  }
}

export function buildProjectGraph(facts, options = {}) {
  const files = options.files ?? new Set(facts.map((fact) => fact.filePath));
  const edges = [];
  const unresolvedByFile = new Map(facts.map((fact) => [fact.filePath, 0]));
  const tsFacts = facts.filter((fact) => TS_EXTENSIONS.includes(extname(fact.filePath)) ||
    fact.metadata?.language === 'ts');
  const csFacts = facts.filter((fact) => extname(fact.filePath) === '.cs');
  const focusNames = new Set((options.focusAnchors ?? []).map((anchor) => String(anchor).split('#').at(-1)?.split('.').at(-1)).filter(Boolean));
  buildTsEdges(tsFacts, { ...options, files, focusNames }, edges, unresolvedByFile);
  buildCsEdges(csFacts, { ...options, focusNames }, edges, unresolvedByFile);
  return { edges, unresolvedByFile };
}

export { anchorOf, resolveImport };
