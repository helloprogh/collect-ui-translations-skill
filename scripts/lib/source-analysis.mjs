import fs from 'node:fs/promises';
import path from 'node:path';
import { exists, normalizeRoute } from './shared.mjs';

function wildcardRegex(pattern) {
  const normalized = pattern.replaceAll('\\', '/');
  let out = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    const char = normalized[i];
    if (char === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') { out += '(?:.*/)?'; i += 2; }
      else { out += '.*'; i += 1; }
    }
    else if (char === '*') out += '[^/]*';
    else if (char === '?') out += '[^/]';
    else out += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
  }
  return new RegExp(`${out}$`);
}

export async function walk(dir, root = dir) {
  const output = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist', 'build', '.ui-translation'].includes(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) output.push(...await walk(full, root));
    else output.push(path.relative(root, full).replaceAll('\\', '/'));
  }
  return output;
}

export async function filesForGlobs(root, patterns) {
  const regexes = patterns.map(wildcardRegex);
  return (await walk(root)).filter(file => regexes.some(re => re.test(file)));
}

export function excludeEnglishLocaleFiles(config, files) {
  const excluded = new Set((config.englishLocaleSourceFiles ?? []).map(file => path.resolve(file)));
  return files.filter(file => !excluded.has(path.resolve(config.projectRoot, file)));
}

export async function resolveImport(root, ownerFile, request) {
  let base;
  if (request.startsWith('@/')) base = path.join(root, 'src', request.slice(2));
  else if (request.startsWith('.')) base = path.resolve(root, path.dirname(ownerFile), request);
  else return undefined;
  for (const candidate of [base, ...['.vue', '.ts', '.js', '.tsx', '.jsx'].map(ext => `${base}${ext}`),
    ...['index.vue', 'index.ts', 'index.js'].map(file => path.join(base, file))]) {
    if (await exists(candidate)) return path.relative(root, candidate).replaceAll('\\', '/');
  }
  return undefined;
}

export async function discoverPageKeys(config, pageRoute, localeMap, component) {
  const sourceFiles = excludeEnglishLocaleFiles(config, await filesForGlobs(config.projectRoot, config.sourceGlobs));
  const wanted = normalizeRoute(pageRoute).toLowerCase();
  const seeds = sourceFiles.filter(file => normalizeRoute(inferFileRoute(file) ?? '/__none__').toLowerCase() === wanted);
  if (component) {
    const normalizedComponent = component.replaceAll('\\', '/').replace(/^@\//, 'src/');
    if (sourceFiles.includes(normalizedComponent) && !seeds.includes(normalizedComponent)) seeds.push(normalizedComponent);
  }
  if (!seeds.length) throw new Error(`No view/page source matched ${pageRoute}. Add component to pageEntries or use --locale-file.`);
  const visited = new Set(); const queue = [...seeds];
  while (queue.length) {
    const file = queue.shift(); if (visited.has(file)) continue; visited.add(file);
    const text = await fs.readFile(path.join(config.projectRoot, file), 'utf8');
    for (const match of text.matchAll(/(?:from\s*|import\s*\()['\"]([^'\"]+)['\"]/g)) {
      const resolved = await resolveImport(config.projectRoot, file, match[1]);
      if (resolved && sourceFiles.includes(resolved) && !visited.has(resolved)) queue.push(resolved);
    }
  }
  const keys = new Set();
  for (const file of visited) {
    const text = await fs.readFile(path.join(config.projectRoot, file), 'utf8');
    for (const key of localeMap.keys()) {
      if (text.includes(`'${key}'`) || text.includes(`\"${key}\"`) || text.includes(`\`${key}\``)) keys.add(key);
    }
  }
  for (const [key, override] of Object.entries(config.keyOverrides)) {
    if (override?.route && normalizeRoute(override.route).toLowerCase() === wanted && localeMap.has(key)) keys.add(key);
  }
  if (!keys.size) throw new Error(`No i18n key references found for ${pageRoute} in ${[...visited].join(', ')}`);
  return [...keys];
}

function fillRouteParams(route, params = {}) {
  return route.replace(/:([A-Za-z0-9_]+)(\([^)]*\))?[?+*]?/g, (full, name) => {
    if (params[name] === undefined) throw new Error(`页面路由缺少动态参数 ${name}: ${route}`);
    return encodeURIComponent(String(params[name]));
  });
}

export async function findPageCandidates(config, pageName) {
  const files = excludeEnglishLocaleFiles(config, await filesForGlobs(config.projectRoot, [...new Set([...config.routerGlobs, ...config.sourceGlobs])]));
  const candidates = [];
  for (const file of files) {
    const text = await fs.readFile(path.join(config.projectRoot, file), 'utf8');
    const imports = new Map();
    for (const match of text.matchAll(/import\s+([A-Za-z_$][\w$]*)[^'\"]*from\s*['\"]([^'\"]+)['\"]/g)) imports.set(match[1], match[2]);
    for (const match of text.matchAll(/(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=.*?import\s*\(\s*['\"]([^'\"]+)['\"]\s*\)/g)) imports.set(match[1], match[2]);
    let index = text.indexOf(pageName);
    while (index >= 0) {
      const start = Math.max(0, index - 1200); const end = Math.min(text.length, index + pageName.length + 1200);
      const window = text.slice(start, end);
      for (const match of window.matchAll(/(?:path|url|route)\s*:\s*['\"]([^'\"]+)['\"]/g)) {
        const nearby = window.slice(Math.max(0, match.index - 600), Math.min(window.length, match.index + match[0].length + 600));
        const componentName = nearby.match(/component\s*:\s*([A-Za-z_$][\w$]*)/)?.[1];
        const componentRequest = componentName ? imports.get(componentName) : nearby.match(/component\s*:\s*\(?.*?import\s*\(\s*['\"]([^'\"]+)['\"]/)?.[1];
        const component = componentRequest ? await resolveImport(config.projectRoot, file, componentRequest) : undefined;
        candidates.push({ pageName, route: match[1], component, source: file, evidence: nearby });
      }
      index = text.indexOf(pageName, index + pageName.length);
    }
  }
  const unique = new Map();
  for (const item of candidates) unique.set(`${item.route}|${item.source}`, item);
  return [...unique.values()];
}

export async function resolvePageEntry(config, pageName, explicitRoute) {
  if (explicitRoute) return { pageName: pageName ?? explicitRoute, route: explicitRoute, params: {}, actions: [], mocks: [] };
  const configured = config.pageEntries[pageName];
  if (configured?.route) return { pageName, ...configured, route: fillRouteParams(configured.route, configured.params) };
  const candidates = await findPageCandidates(config, pageName);
  const routes = [...new Set(candidates.map(item => item.route))];
  if (routes.length === 1 && routes[0].startsWith('/')) return { pageName, route: routes[0], component: candidates.find(item => item.component)?.component,
    params: {}, actions: [], mocks: [], inferredFrom: candidates };
  if (routes.length === 1) throw new Error(`只找到相对路由 ${routes[0]}，必须分析父路由并在 pageEntries 中写入完整路径。`);
  if (!routes.length) throw new Error(`无法根据界面名称找到入口: ${pageName}。请运行 analyze-page 检查候选并写入 pageEntries。`);
  throw new Error(`界面名称对应多个入口: ${pageName} -> ${routes.join(', ')}。请在 pageEntries 中确认。`);
}

export function inferFileRoute(file) {
  const normalized = file.replaceAll('\\', '/');
  const match = normalized.match(/(?:^|\/)src\/(?:views|pages)\/(.+)\.(?:vue|tsx?|jsx?)$/i);
  if (!match) return undefined;
  const parts = match[1].split('/').filter(Boolean);
  const last = parts.at(-1).replace(/^(index|page)$/i, '');
  if (!last) parts.pop(); else parts[parts.length - 1] = last;
  return '/' + parts.map(p => p.replace(/\[\.\.\.(.+?)\]/g, ':$1*').replace(/\[(.+?)\]/g, ':$1')).filter(Boolean).join('/');
}

export function maskCodeComments(textValue) {
  let output = ''; let state = 'code';
  for (let i = 0; i < textValue.length; i += 1) {
    const char = textValue[i]; const next = textValue[i + 1];
    if (state === 'line') {
      if (char === '\n') { state = 'code'; output += '\n'; } else output += ' ';
    } else if (state === 'block') {
      if (char === '*' && next === '/') { output += '  '; i += 1; state = 'code'; }
      else output += char === '\n' ? '\n' : ' ';
    } else if (state === 'single' || state === 'double' || state === 'template') {
      output += char;
      if (char === '\\') { output += next ?? ''; i += 1; }
      else if ((state === 'single' && char === "'") || (state === 'double' && char === '"') || (state === 'template' && char === '`')) state = 'code';
    } else if (char === '/' && next === '/') { output += '  '; i += 1; state = 'line'; }
    else if (char === '/' && next === '*') { output += '  '; i += 1; state = 'block'; }
    else {
      output += char;
      if (char === "'") state = 'single';
      else if (char === '"') state = 'double';
      else if (char === '`') state = 'template';
    }
  }
  return output;
}

export function extractLiteralI18nReferences(textValue) {
  const text = maskCodeComments(textValue);
  const references = [];
  const pattern = /(?:\$t|\bi18n\.t|\bt|\btranslate)\s*\(\s*(['"`])([^'"`\r\n]+)\1/g;
  for (const match of text.matchAll(pattern)) {
    const previousNewline = text.lastIndexOf('\n', match.index - 1);
    references.push({ keyPath: match[2], line: text.slice(0, match.index).split('\n').length, column: match.index - previousNewline });
  }
  return references;
}

export async function buildProductionReachability(config, sourceFiles) {
  sourceFiles = excludeEnglishLocaleFiles(config, sourceFiles);
  const excluded = new Set(await filesForGlobs(config.projectRoot, config.productionExcludeGlobs));
  const productionFiles = sourceFiles.filter(file => !excluded.has(file));
  const roots = (await filesForGlobs(config.projectRoot, config.entryGlobs)).filter(file => productionFiles.includes(file));
  const graph = new Map();
  for (const file of productionFiles) {
    const textValue = await fs.readFile(path.join(config.projectRoot, file), 'utf8');
    const imports = new Set();
    for (const match of textValue.matchAll(/(?:from\s*|import\s*\()['"]([^'"]+)['"]/g)) {
      const imported = await resolveImport(config.projectRoot, file, match[1]);
      if (imported && productionFiles.includes(imported)) imports.add(imported);
    }
    graph.set(file, imports);
  }
  const reachable = new Set(); const predecessor = new Map(); const queue = [...roots];
  while (queue.length) {
    const file = queue.shift(); if (reachable.has(file)) continue; reachable.add(file);
    for (const imported of graph.get(file) ?? []) {
      if (!predecessor.has(imported) && !roots.includes(imported)) predecessor.set(imported, file);
      queue.push(imported);
    }
  }
  const entryPathFor = file => {
    if (!reachable.has(file)) return [];
    const path = [file]; const seen = new Set(path);
    while (!roots.includes(path[0]) && predecessor.has(path[0])) {
      const parent = predecessor.get(path[0]); if (seen.has(parent)) break; path.unshift(parent); seen.add(parent);
    }
    return path;
  };
  return { roots, productionFiles, excluded: [...excluded], reachable, complete: roots.length > 0, graph, entryPathFor };
}

export async function buildComponentRouteIndex(config, sourceFiles, routerFiles, sourceCache) {
  const reverseImports = new Map();
  for (const file of sourceFiles) {
    const textValue = sourceCache.get(file) ?? await fs.readFile(path.join(config.projectRoot, file), 'utf8');
    for (const match of textValue.matchAll(/(?:from\s*|import\s*\()['\"]([^'\"]+)['\"]/g)) {
      const imported = await resolveImport(config.projectRoot, file, match[1]);
      if (!imported || !sourceFiles.includes(imported)) continue;
      if (!reverseImports.has(imported)) reverseImports.set(imported, new Set());
      reverseImports.get(imported).add(file);
    }
  }
  const routeByComponent = new Map();
  for (const file of routerFiles) {
    const textValue = sourceCache.get(file) ?? await fs.readFile(path.join(config.projectRoot, file), 'utf8');
    const imports = new Map();
    for (const match of textValue.matchAll(/import\s+([A-Za-z_$][\w$]*)[^'\"]*from\s*['\"]([^'\"]+)['\"]/g)) imports.set(match[1], match[2]);
    for (const match of textValue.matchAll(/(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=.*?import\s*\(\s*['\"]([^'\"]+)['\"]\s*\)/g)) imports.set(match[1], match[2]);
    for (const pathMatch of textValue.matchAll(/path\s*:\s*['\"]([^'\"]+)['\"]/g)) {
      const nearby = textValue.slice(pathMatch.index, Math.min(textValue.length, pathMatch.index + 1000));
      const componentName = nearby.match(/component\s*:\s*([A-Za-z_$][\w$]*)/)?.[1];
      const request = componentName ? imports.get(componentName) : nearby.match(/component\s*:\s*\(?.*?import\s*\(\s*['\"]([^'\"]+)['\"]/)?.[1];
      const component = request ? await resolveImport(config.projectRoot, file, request) : undefined;
      if (!component) continue;
      if (!routeByComponent.has(component)) routeByComponent.set(component, new Set());
      routeByComponent.get(component).add(pathMatch[1]);
    }
  }
  function routesFor(file) {
    const routes = new Set(); const seen = new Set(); const queue = [file];
    while (queue.length) {
      const current = queue.shift(); if (seen.has(current)) continue; seen.add(current);
      for (const route of routeByComponent.get(current) ?? []) routes.add(route);
      for (const parent of reverseImports.get(current) ?? []) queue.push(parent);
    }
    return routes;
  }
  return { routesFor };
}

export async function analyzeKeys(config, keys, values, forcedRoute, pageEntry) {
  const allSourceFiles = excludeEnglishLocaleFiles(config, await filesForGlobs(config.projectRoot, config.sourceGlobs));
  const reachability = await buildProductionReachability(config, allSourceFiles);
  const sourceFiles = reachability.productionFiles;
  const routerFiles = excludeEnglishLocaleFiles(config, await filesForGlobs(config.projectRoot, config.routerGlobs));
  const sourceCache = new Map();
  for (const file of [...new Set([...sourceFiles, ...routerFiles])]) sourceCache.set(file, await fs.readFile(path.join(config.projectRoot, file), 'utf8'));
  const routeIndex = await buildComponentRouteIndex(config, sourceFiles, routerFiles, sourceCache);
  const literalIndex = new Map();
  for (const file of sourceFiles) {
    for (const reference of extractLiteralI18nReferences(sourceCache.get(file))) {
      if (!literalIndex.has(reference.keyPath)) literalIndex.set(reference.keyPath, []);
      literalIndex.get(reference.keyPath).push({ file, ...reference,
        staticEntryHint: reachability.reachable.has(file) ? 'connected' : 'not-connected' });
    }
  }
  const results = [];
  for (const key of keys) {
    const chinese = values.get(key);
    const referenceEvidence = literalIndex.get(key) ?? [];
    const references = [...new Set(referenceEvidence.map(item => item.file))];
    const referencedFiles = [...new Set(referenceEvidence.map(item => item.file))];
    const candidates = new Set();
    for (const ref of referencedFiles) {
      const indexedRoutes = [...routeIndex.routesFor(ref)];
      if (indexedRoutes.length) {
        for (const route of indexedRoutes) candidates.add(route);
      } else {
        const direct = inferFileRoute(ref);
        if (direct) candidates.add(direct);
      }
    }
    const keyOverride = config.keyOverrides[key] ?? {};
    let matchedPageEntry = pageEntry;
    if (!matchedPageEntry) {
      for (const [configuredName, configuredEntry] of Object.entries(config.pageEntries)) {
        if (!configuredEntry?.route) continue;
        const rawRoute = normalizeRoute(configuredEntry.route);
        const filledRoute = fillRouteParams(configuredEntry.route, configuredEntry.params);
        const matchesCandidate = candidates.has(rawRoute);
        const matchesOverride = keyOverride.route && normalizeRoute(keyOverride.route) === normalizeRoute(filledRoute);
        if (matchesCandidate || matchesOverride) {
          matchedPageEntry = { pageName: configuredName, ...configuredEntry, route: filledRoute };
          break;
        }
      }
    }
    const override = matchedPageEntry ? {
      route: matchedPageEntry.route,
      actions: keyOverride.actions ?? matchedPageEntry.actions ?? [],
      mocks: keyOverride.mocks ?? matchedPageEntry.mocks ?? [],
      localeVerification: keyOverride.localeVerification ?? matchedPageEntry.localeVerification ?? config.browser.localeSetup?.verify,
      selector: keyOverride.selector,
      occurrence: keyOverride.occurrence,
      ...keyOverride
    } : keyOverride;
    const soleCandidate = candidates.size === 1 ? [...candidates][0] : undefined;
    const noReference = referenceEvidence.length === 0;
    const codeUnreferenced = referenceEvidence.length > 0 && reachability.complete
      && referenceEvidence.every(reference => reference.staticEntryHint === 'not-connected');
    const deprecationReason = noReference ? 'no-reference' : codeUnreferenced ? 'code-unreferenced' : undefined;
    const route = referenceEvidence.length ? (override.route ?? forcedRoute ?? (soleCandidate?.startsWith('/') ? soleCandidate : undefined)) : undefined;
    const status = !chinese ? 'missing-locale' : deprecationReason ? 'deprecated'
      : 'runtime-discovery-required';
    results.push({ keyPath: key, chinese, references, referenceEvidence, routeCandidates: [...candidates], route,
      deprecationReason, override: Object.keys(override).length ? override : null, status });
  }
  return results;
}
