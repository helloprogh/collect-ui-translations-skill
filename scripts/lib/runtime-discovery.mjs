import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import {
  applyLocaleSetupBeforeNavigation,
  chineseLocaleFingerprint,
  installStrictNetworkIsolation,
  joinUrl,
  localeContextOptions,
  localeQuery,
  runActions,
  runtimeStateFingerprint,
  waitForStableRuntimeState,
  setupMocks,
  validateLocaleVerification,
  verifyChineseCondition
} from './browser-capture.mjs';
import { canonicalPath, exists, normalizeRoute, requireInside, safeName } from './shared.mjs';

const SCHEMA_VERSION = 3;

function digest(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

async function readJson(file) { return JSON.parse(await fs.readFile(file, 'utf8')); }

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const token = `${process.pid}-${crypto.randomUUID()}`; const temporary = `${file}.${token}.tmp`; const backup = `${file}.${token}.bak`;
  await fs.writeFile(temporary, JSON.stringify(value, null, 2));
  const existed = await exists(file);
  try {
    if (existed) await fs.rename(file, backup);
    await fs.rename(temporary, file);
    if (existed) await fs.rm(backup, { force: true });
  } catch (error) {
    if (await exists(backup)) await fs.rename(backup, file).catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return file;
}

function fillRoute(route, params, fallback) {
  if (!route || !String(route).startsWith('/')) return null;
  return String(route)
    .replace(/:([A-Za-z0-9_]+)(\?)?/g, (_, name, optional) => {
      const value = params?.[name];
      if (value !== undefined) return encodeURIComponent(String(value));
      return optional ? '' : encodeURIComponent(String(fallback));
    })
    .replace(/\*+$/, encodeURIComponent(String(fallback)))
    .replace(/\/{2,}/g, '/');
}

function routeKey(seed) {
  return digest({ route: seed.route, mocks: seed.mocks ?? [], initialActions: seed.initialActions ?? [] });
}

export function buildRouteSeeds(config, taskKeys) {
  const seeds = new Map(); const fallback = config.discovery.defaultRouteParam;
  const add = value => {
    const route = fillRoute(value.route, { ...config.discovery.routeParams, ...(value.params ?? {}) }, fallback);
    if (!route) return;
    const mocks = (value.mocks ?? []).map((mock, index) => ({ ...mock,
      id: mock.id ?? `mock-${index + 1}-${digest({ method: mock.method ?? '*', url: mock.url }).slice(0, 8)}` }));
    const seed = { id: value.id ?? safeName(value.pageName ?? route), pageName: value.pageName ?? route, route,
      mocks, initialActions: value.initialActions ?? value.actions ?? [],
      localeVerification: value.localeVerification ?? config.browser.localeSetup?.verify };
    if (seed.localeVerification) validateLocaleVerification(seed.localeVerification, `${seed.pageName} localeVerification`);
    seeds.set(routeKey(seed), seed);
  };
  const pageEntries = Object.entries(config.pageEntries);
  for (const item of taskKeys.items ?? []) {
    const componentFiles = new Set((item.references ?? []).flatMap(reference => [reference.file, ...(reference.componentDependencyPath ?? [])]));
    const overrideRoute = config.keyOverrides[item.keyPath]?.route;
    if (overrideRoute) add({ pageName: item.keyPath, route: overrideRoute, ...config.keyOverrides[item.keyPath] });
    for (const route of item.routeCandidates ?? []) {
      const matching = pageEntries.find(([, entry]) => normalizeRoute(entry.route) === normalizeRoute(route));
      if (matching) add({ pageName: matching[0], ...matching[1] });
      else add({ route, pageName: route });
    }
    for (const [pageName, entry] of pageEntries) if (entry.component && componentFiles.has(entry.component)) add({ pageName, ...entry });
  }
  for (const route of config.discovery.routes) add(route);
  return [...seeds.values()].map((seed, index) => ({ seed, index }))
    .sort((left, right) => {
      const score = value => (value.mocks?.length ?? 0) * 100 + (value.initialActions?.length ?? 0);
      return score(right.seed) - score(left.seed) || left.index - right.index;
    }).map(item => item.seed);
}

function actionDescription(action) {
  if (action.description) return action.description;
  if (action.type === 'click') return `点击 ${action.label || action.selector || action.text}`;
  if (action.type === 'fill') return `填写 ${action.selector || action.text}`;
  if (action.type === 'select') return `选择 ${action.selector || action.text}`;
  if (action.type === 'waitFor') return `等待 ${action.selector || action.text} 可见`;
  if (action.type === 'wait') return `等待 ${action.ms ?? 250}ms`;
  return `${action.type} ${action.selector || action.text || ''}`.trim();
}

function displayInteractionSteps(actions) {
  return actions.map((action, actionIndex) => ({ actionIndex, description: actionDescription(action),
    expectedResult: action.expectedResult ?? (action.type === 'waitFor' ? '目标界面状态稳定可见' : '界面进入下一可观察状态') }));
}

function canonicalScenario(scenario) {
  return digest({ route: scenario.route, mocks: scenario.mocks ?? [], actions: scenario.actions ?? [], readyWhen: scenario.readyWhen,
    localeVerification: scenario.localeVerification });
}

export function buildRuntimeCapturePlan(config, taskKeys, observations, diagnostics = {}) {
  const observationByKey = observations instanceof Map ? observations : new Map(observations.map(item => [item.keyPath, item]));
  const scenarios = new Map(); const items = [];
  for (const source of taskKeys.items) {
    if (source.status === 'deprecated') { items.push(source); continue; }
    const observation = observationByKey.get(source.keyPath);
    if (!observation) {
      items.push({ ...source, status: 'runtime-unresolved', runtimeDiagnostics: diagnostics.keys?.[source.keyPath] ?? { reason: 'not-observed' } });
      continue;
    }
    const actions = [...(observation.seed.initialActions ?? []), ...(observation.actions ?? [])];
    const readyWhen = { selector: observation.match.selector, occurrence: observation.match.occurrence ?? 0 };
    const scenario = { id: `runtime-${digest({ route: observation.seed.route, actions }).slice(0, 16)}`,
      route: observation.seed.route, mocks: observation.seed.mocks ?? [], actions, readyWhen,
      localeVerification: observation.seed.localeVerification ?? config.browser.localeSetup?.verify };
    const canonicalId = canonicalScenario(scenario); scenario.canonicalId = canonicalId; scenarios.set(canonicalId, scenario);
    const expectedChineseText = source.chinese;
    const runtimeProof = { kind: 'runtime-discovery', discoveryVersion: 1, route: scenario.route,
      actionDigest: digest(actions), stateFingerprint: observation.stateFingerprint, observedUrl: observation.observedUrl,
      selector: observation.match.selector, occurrence: observation.match.occurrence ?? 0,
      textAttribute: observation.match.textAttribute ?? null, expectedChineseText,
      networkPolicy: config.discovery.networkPolicy, blockedRequests: observation.blockedRequests ?? [] };
    const item = { ...source, status: 'ready', scenarioId: scenario.id, scenarioCanonicalId: canonicalId,
      selectors: [observation.match.selector], occurrence: observation.match.occurrence ?? 0,
      textAttribute: observation.match.textAttribute, expectedChineseText, runtimeProof,
      displayPath: { generatedBy: 'runtime-discovery', entryPage: observation.seed.pageName, entryRoute: scenario.route,
        mockSteps: (scenario.mocks ?? []).map(mock => ({ mockId: mock.id, purpose: mock.purpose ?? `回放已配置 Mock ${mock.id}` })),
        interactionSteps: displayInteractionSteps(actions),
        displayCondition: { description: `运行时观察到中文词条“${expectedChineseText}”`, readyWhen },
        target: { selector: observation.match.selector, expectedChineseText,
          runtimeEvidence: { stateFingerprint: observation.stateFingerprint, observedUrl: observation.observedUrl,
            textAttribute: observation.match.textAttribute ?? null } },
        captureSteps: ['verify-locale', 'verify-target-text', 'highlight', 'screenshot'] } };
    items.push(item);
  }
  const blockers = items.filter(item => !['ready', 'deprecated'].includes(item.status)).map(item => ({ keyPath: item.keyPath, status: item.status,
    diagnostics: item.runtimeDiagnostics }));
  return { schemaVersion: SCHEMA_VERSION, runId: diagnostics.runId ?? `runtime-${Date.now()}`, taskId: taskKeys.taskId,
    projectFingerprint: taskKeys.projectFingerprint, discoveryFingerprint: digest({ observations, routes: diagnostics.routes ?? [] }),
    generatedAt: new Date().toISOString(), proofPolicy: 'runtime-only', items, scenarios: [...scenarios.values()], blockers };
}

export function isStableDomId(id) {
  return typeof id === 'string' && Boolean(id) && !/^el-id-\d+-\d+$/.test(id);
}

export function takeNextDiscoveryRoute(routeStates, cursor = 0) {
  if (!routeStates.length) return null;
  for (let offset = 0; offset < routeStates.length; offset += 1) {
    const index = (cursor + offset) % routeStates.length;
    const routeState = routeStates[index];
    if (routeState.queue.length && routeState.explored < routeState.maxStates) {
      return { routeState, nextCursor: (index + 1) % routeStates.length };
    }
  }
  return null;
}

async function scanTargets(page, targets, overrides) {
  const payload = { unstableIdPattern: '^el-id-\\d+-\\d+$', targetsInPage: targets.map(item => ({ keyPath: item.keyPath, chinese: item.chinese,
    selector: overrides[item.keyPath]?.selector, occurrence: overrides[item.keyPath]?.occurrence ?? 0,
    textAttribute: overrides[item.keyPath]?.textAttribute })) };
  return page.evaluate(({ targetsInPage, unstableIdPattern }) => {
    const normalized = value => String(value ?? '').replace(/\s+/g, ' ').trim();
    const visible = element => { const style = getComputedStyle(element); const rect = element.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0; };
    const escape = value => CSS.escape(String(value));
    const selectorFor = element => {
      for (const name of ['data-testid', 'data-test', 'data-cy']) if (element.hasAttribute(name)) return `[${name}="${escape(element.getAttribute(name))}"]`;
      if (element.id && !new RegExp(unstableIdPattern).test(element.id)) return `#${escape(element.id)}`;
      if (element.getAttribute('aria-label')) return `${element.tagName.toLowerCase()}[aria-label="${escape(element.getAttribute('aria-label'))}"]`;
      const parts = []; let current = element;
      while (current && current.nodeType === 1 && current !== document.documentElement && parts.length < 8) {
        let part = current.tagName.toLowerCase();
        const siblings = [...current.parentElement?.children ?? []].filter(child => child.tagName === current.tagName);
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
        parts.unshift(part); current = current.parentElement;
      }
      return parts.join(' > ');
    };
    const matches = (actual, expected) => {
      actual = normalized(actual); expected = normalized(expected); if (!actual || !expected) return false;
      if (actual === expected) return true;
      const placeholderPattern = /\{\{[^}]+\}\}|\{[^}]+\}|%[sdif]|:[A-Za-z_$][\w$]*/;
      if (!placeholderPattern.test(expected)) return false;
      const segments = expected.split(/\{\{[^}]+\}\}|\{[^}]+\}|%[sdif]|:[A-Za-z_$][\w$]*/g).map(normalized).filter(Boolean);
      return segments.length > 0 && segments.every(segment => actual.includes(segment));
    };
    const results = [];
    for (const target of targetsInPage) {
      if (target.selector) {
        const elements = [...document.querySelectorAll(target.selector)].filter(visible); const element = elements[target.occurrence];
        if (!element) continue;
        const attr = target.textAttribute; const value = attr === 'value' ? element.value : attr ? element.getAttribute(attr) : element.innerText;
        if (matches(value, target.chinese)) results.push({ keyPath: target.keyPath, selector: target.selector, occurrence: target.occurrence,
          textAttribute: attr ?? null, actual: normalized(value).slice(0, 200) });
        continue;
      }
      const candidates = [];
      for (const element of document.querySelectorAll('body *')) {
        if (!visible(element) || element.id === '__ui_translation_overlay__') continue;
        for (const [attribute, value] of [['placeholder', element.getAttribute('placeholder')], ['aria-label', element.getAttribute('aria-label')],
          ['title', element.getAttribute('title')], ['value', 'value' in element ? element.value : null]]) {
          if (matches(value, target.chinese)) candidates.push({ element, textAttribute: attribute, rank: 0, actual: value });
        }
        if (matches(element.innerText, target.chinese)) {
          const childMatches = [...element.children].some(child => visible(child) && matches(child.innerText, target.chinese));
          if (!childMatches) candidates.push({ element, textAttribute: null, rank: 1, actual: element.innerText });
        }
      }
      candidates.sort((a, b) => a.rank - b.rank);
      if (!candidates.length) continue;
      const chosen = candidates[0]; const selector = selectorFor(chosen.element);
      const matchesForSelector = [...document.querySelectorAll(selector)]; const occurrence = matchesForSelector.indexOf(chosen.element);
      results.push({ keyPath: target.keyPath, selector, occurrence: Math.max(0, occurrence), textAttribute: chosen.textAttribute,
        actual: normalized(chosen.actual).slice(0, 200), matchCount: candidates.length });
    }
    return results;
  }, payload);
}

async function discoverActions(page, config) {
  const raw = await page.evaluate(() => {
    const visible = element => { const style = getComputedStyle(element); const rect = element.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0 && !element.disabled; };
    const escape = value => CSS.escape(String(value));
    const selectorFor = element => {
      for (const name of ['data-testid', 'data-test', 'data-cy']) if (element.hasAttribute(name)) return `[${name}="${escape(element.getAttribute(name))}"]`;
      if (element.id) return `#${escape(element.id)}`;
      if (element.getAttribute('aria-label')) return `${element.tagName.toLowerCase()}[aria-label="${escape(element.getAttribute('aria-label'))}"]`;
      const parts = []; let current = element;
      while (current && current !== document.documentElement && parts.length < 8) {
        let part = current.tagName.toLowerCase(); const siblings = [...current.parentElement?.children ?? []].filter(child => child.tagName === current.tagName);
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`; parts.unshift(part); current = current.parentElement;
      }
      return parts.join(' > ');
    };
    const labelFor = element => (element.innerText || element.getAttribute('aria-label') || element.labels?.[0]?.innerText
      || element.getAttribute('placeholder') || element.title || element.name || element.id || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const result = [...document.querySelectorAll('button,[role="button"],[role="tab"],[role="menuitem"],a[href],summary')]
      .filter(visible).map(element => ({ type: 'click', selector: selectorFor(element), label: labelFor(element),
        href: element.href ?? null, role: element.getAttribute('role'), tag: element.tagName.toLowerCase() }));
    for (const element of document.querySelectorAll('input,textarea,select')) {
      if (!visible(element) || element.readOnly) continue;
      const selector = selectorFor(element); const label = labelFor(element); const tag = element.tagName.toLowerCase();
      if (tag === 'select') {
        const option = [...element.options].find(value => !value.disabled && value.value && value.value !== element.value);
        if (option) result.push({ type: 'select', selector, label, value: option.value });
        continue;
      }
      if (tag === 'textarea') { result.push({ type: 'fill', selector, label, value: '__i18n__' }); continue; }
      const type = (element.type || 'text').toLowerCase();
      if (['checkbox', 'radio'].includes(type)) {
        if (!element.checked) result.push({ type: 'click', selector, label });
        continue;
      }
      const values = { text: '__i18n__', search: '__i18n__', tel: '13800138000', email: 'i18n@example.test',
        url: 'https://example.test', number: element.min || '1', date: '2024-01-01', 'datetime-local': '2024-01-01T00:00',
        time: '12:00', month: '2024-01', password: 'I18nTest1!' };
      if (values[type] !== undefined && element.value !== values[type]) result.push({ type: 'fill', selector, label, value: values[type] });
    }
    return result;
  });
  const blocked = new RegExp(config.discovery.blockedActionPattern, 'i'); const origin = new URL(config.baseUrl).origin;
  const unique = new Map();
  for (const candidate of raw) {
    if (!candidate.selector || !candidate.label || blocked.test(candidate.label)) continue;
    if (candidate.href) { try { if (new URL(candidate.href).origin !== origin) continue; } catch { continue; } }
    const key = `${candidate.type}|${candidate.selector}|${candidate.value ?? ''}`;
    if (!unique.has(key)) unique.set(key, candidate);
  }
  return [...unique.values()].slice(0, config.discovery.maxActionsPerState)
    .map(candidate => ({ type: candidate.type, selector: candidate.selector, label: candidate.label,
      ...(candidate.value === undefined ? {} : { value: candidate.value }),
      description: candidate.type === 'click' ? `点击“${candidate.label}”`
        : candidate.type === 'fill' ? `在“${candidate.label}”中填写隔离测试值`
          : `在“${candidate.label}”中选择隔离测试选项`, expectedResult: '界面进入新的可观察状态' }));
}

async function replayState(browser, config, seed, actions, targets) {
  const context = await browser.newContext({ viewport: config.browser.viewport, storageState: config.browser.storageState, serviceWorkers: 'block',
    ignoreHTTPSErrors: config.browser.ignoreHTTPSErrors, ...localeContextOptions(config.browser.localeSetup) });
  context.setDefaultTimeout(config.browser.timeoutMs); const page = await context.newPage(); const blockedRequests = [];
  try {
    await applyLocaleSetupBeforeNavigation(context, page, config);
    await setupMocks(page, seed.mocks, config);
    await installStrictNetworkIsolation(page, seed.mocks, config, blockedRequests);
    const url = joinUrl(config.baseUrl, seed.route, localeQuery(config.browser.localeSetup));
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: config.browser.timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: Math.min(config.browser.timeoutMs, 3000) }).catch(() => {});
    for (const action of [...seed.initialActions, ...actions]) {
      await runActions(page, [action]); await page.waitForTimeout(config.discovery.settleMs);
    }
    if (seed.localeVerification) await verifyChineseCondition(page, seed.localeVerification, `${seed.pageName} 中文验证`);
    let matches = await scanTargets(page, targets, config.keyOverrides);
    if (matches.length) {
      await page.waitForTimeout(config.discovery.settleMs);
      matches = await scanTargets(page, targets, config.keyOverrides);
    }
    const fingerprint = await waitForStableRuntimeState(page, config.discovery.settleMs);
    const candidates = actions.length < config.discovery.maxDepth ? await discoverActions(page, config) : [];
    return { matches, stateFingerprint: fingerprint, observedUrl: page.url(), candidates, blockedRequests };
  } finally { await context.close(); }
}

function summarizeConfigurationGaps(routeReports, ambiguous, duplicateChinese) {
  const requests = new Map(); const routeFailures = [];
  for (const route of routeReports) {
    if (route.attempts.length && route.attempts.every(attempt => attempt.error)) {
      routeFailures.push({ route: route.seed.route, errors: [...new Set(route.attempts.map(attempt => attempt.error))] });
    }
    for (const attempt of route.attempts) for (const request of attempt.blockedRequests ?? []) {
      if (!['unmocked-api', 'unmocked-write'].includes(request.kind)) continue;
      const key = `${request.method}|${request.url}`;
      if (!requests.has(key)) requests.set(key, { ...request, suggestedMock: { id: `runtime-gap-${digest(key).slice(0, 10)}`,
        method: request.method, url: request.url, status: 200, body: {}, purpose: '补齐运行时探索阻断的前端请求；响应字段必须从前端读取点确定',
        needsFrontendResponseShapeAnalysis: true } });
    }
  }
  return { unmockedRequests: [...requests.values()], routeFailures,
    ambiguousKeys: [...ambiguous].map(keyPath => ({ keyPath, sameChineseKeys: duplicateChinese.get(
      [...duplicateChinese.entries()].find(([, keys]) => keys.includes(keyPath))?.[0]) ?? [] })) };
}

export async function discoverRuntimePaths(config, args) {
  if (!args['task-keys']) throw new Error('--task-keys is required');
  chineseLocaleFingerprint(config);
  const taskKeysFile = await canonicalPath(args['task-keys']); requireInside(config.tempDir, taskKeysFile, '--task-keys');
  const taskKeys = await readJson(taskKeysFile); const runId = safeName(args.run ?? `${taskKeys.taskId}-runtime`);
  const allTargets = taskKeys.items.filter(item => item.status !== 'deprecated');
  const requestedKey = args['key-path'];
  if (requestedKey && !taskKeys.items.some(item => item.keyPath === requestedKey)) throw new Error(`--key-path 不在任务中: ${requestedKey}`);
  const selectedTaskKeys = requestedKey ? { ...taskKeys, items: taskKeys.items.filter(item => item.keyPath === requestedKey) } : taskKeys;
  const targets = selectedTaskKeys.items.filter(item => item.status !== 'deprecated');
  const duplicateChinese = new Map();
  for (const item of allTargets) {
    if (!duplicateChinese.has(item.chinese)) duplicateChinese.set(item.chinese, []); duplicateChinese.get(item.chinese).push(item.keyPath);
  }
  const targetByKey = new Map(allTargets.map(item => [item.keyPath, item]));
  const routesFor = item => new Set((item.routeCandidates ?? []).map(normalizeRoute));
  const routeDisambiguates = (keyPath, sameChineseKeys) => {
    const ownRoutes = routesFor(targetByKey.get(keyPath));
    if (!ownRoutes.size) return false;
    return sameChineseKeys.filter(peer => peer !== keyPath).every(peer => {
      const peerRoutes = routesFor(targetByKey.get(peer));
      return peerRoutes.size > 0 && ![...ownRoutes].some(route => peerRoutes.has(route));
    });
  };
  const ambiguous = new Set([...duplicateChinese.values()].filter(keys => keys.length > 1).flatMap(keys => keys
    .filter(key => !config.keyOverrides[key]?.selector && !routeDisambiguates(key, keys))));
  const scannable = targets.filter(item => !ambiguous.has(item.keyPath)); const seeds = buildRouteSeeds(config, selectedTaskKeys);
  if (!seeds.length && scannable.length) throw new Error('运行时探索没有可用入口路由；配置 pageEntries、discovery.routes 或可解析的 routeCandidates');
  const observations = new Map(); const routeReports = []; const startedAt = Date.now(); let runtimeBudgetExhausted = false;
  if (scannable.length) {
    const launchOptions = { headless: config.browser.headless };
    if (config.browser.executablePath) launchOptions.executablePath = config.browser.executablePath;
    else if (config.browser.channel) launchOptions.channel = config.browser.channel;
    let browser;
    try { browser = await chromium.launch(launchOptions); }
    catch (error) { throw new Error(`运行时探索无法启动浏览器；配置已安装的 browser.channel 或 browser.executablePath。${error.message}`); }
    try {
      const routeStates = seeds.map(seed => ({ seed, queue: [[]], stateSeen: new Set(), attempts: [], explored: 0,
        maxStates: config.discovery.maxStatesPerRoute }));
      let routeCursor = 0;
      while (observations.size < scannable.length) {
        const nextRoute = takeNextDiscoveryRoute(routeStates, routeCursor);
        if (!nextRoute) break;
        routeCursor = nextRoute.nextCursor;
        const { routeState } = nextRoute;
        if (Date.now() - startedAt >= config.discovery.maxRuntimeMs) { runtimeBudgetExhausted = true; break; }
        const actions = routeState.queue.shift(); routeState.explored += 1;
        try {
          const state = await replayState(browser, config, routeState.seed, actions, scannable.filter(item => !observations.has(item.keyPath)));
          routeState.attempts.push({ actions, stateFingerprint: state.stateFingerprint, observedUrl: state.observedUrl, blockedRequests: state.blockedRequests });
          const hasBlockingDependency = state.blockedRequests.some(request => ['unmocked-api', 'unmocked-write'].includes(request.kind));
          if (!hasBlockingDependency) for (const match of state.matches) if (!observations.has(match.keyPath)) observations.set(match.keyPath, { keyPath: match.keyPath, seed: routeState.seed, actions,
            match, stateFingerprint: state.stateFingerprint, observedUrl: state.observedUrl, blockedRequests: state.blockedRequests });
          if (routeState.stateSeen.has(state.stateFingerprint)) continue; routeState.stateSeen.add(state.stateFingerprint);
          for (const candidate of state.candidates) routeState.queue.push([...actions, candidate]);
        } catch (error) { routeState.attempts.push({ actions, error: error.message }); }
      }
      for (const routeState of routeStates) routeReports.push({ seed: routeState.seed, exploredStates: routeState.explored,
        attempts: routeState.attempts, runtimeBudgetExhausted });
    } finally { await browser.close(); }
  }
  const keyDiagnostics = {};
  for (const item of targets) if (!observations.has(item.keyPath)) keyDiagnostics[item.keyPath] = ambiguous.has(item.keyPath)
    ? { reason: 'duplicate-chinese-needs-selector', sameChineseKeys: duplicateChinese.get(item.chinese) }
    : { reason: runtimeBudgetExhausted ? 'runtime-budget-exhausted' : 'not-observed', attemptedRoutes: seeds.map(seed => seed.route),
      maxRuntimeMs: config.discovery.maxRuntimeMs };
  const configurationGaps = summarizeConfigurationGaps(routeReports, ambiguous, duplicateChinese);
  const diagnostics = { runId, routes: routeReports, keys: keyDiagnostics, configurationGaps };
  const plan = buildRuntimeCapturePlan(config, selectedTaskKeys, observations, diagnostics);
  const reportFile = path.join(config.workDir, 'runtime-discovery', `${runId}-report.json`);
  const planFile = path.join(config.workDir, 'plans', `${taskKeys.taskId}-capture-plan.json`);
  await writeJson(reportFile, { schemaVersion: SCHEMA_VERSION, generatedAt: new Date().toISOString(), taskKeysFile, observations: [...observations.values()], ...diagnostics });
  await writeJson(planFile, plan);
  return { plan: planFile, report: reportFile, total: selectedTaskKeys.items.length, discovered: observations.size,
    deprecated: selectedTaskKeys.items.filter(item => item.status === 'deprecated').length, blockers: plan.blockers.length,
    exploredRoutes: seeds.length, exploredStates: routeReports.reduce((sum, item) => sum + item.exploredStates, 0),
    unmockedRequests: configurationGaps.unmockedRequests.length, routeFailures: configurationGaps.routeFailures.length };
}

export { SCHEMA_VERSION as RUNTIME_SCHEMA_VERSION };
