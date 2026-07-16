import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { captureAll, chineseLocaleFingerprint, validateLocaleVerification } from './browser-capture.mjs';
import { flattenLocale, loadLocaleFile, loadLocaleMap } from './locale.mjs';
import { buildComponentRouteIndex, buildProductionReachability, discoverPageKeys, excludeEnglishLocaleFiles, extractLiteralI18nReferences, filesForGlobs, resolvePageEntry } from './source-analysis.mjs';
import { addImage, assertTaskWorkbookIsUntranslated, atomicWrite, createWorkbook, HEADERS, styleDataRow, styleManualScreenshotRow, styleSheet } from './workbook.mjs';
import { absolute, canonicalPath, exists, isInside, requireInside, safeName } from './shared.mjs';

const SCHEMA_VERSION = 3;
const ALLOWED_DEPRECATION = new Set(['no-reference', 'code-unreferenced']);

function digest(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

async function readJson(file) { return JSON.parse(await fs.readFile(file, 'utf8')); }

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const token = `${process.pid}-${crypto.randomUUID()}`;
  const temporary = `${file}.${token}.tmp`; const backup = `${file}.${token}.bak`;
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

function contextAt(text, line, radius = 5) {
  const lines = text.split(/\r?\n/); const start = Math.max(0, line - radius - 1); const end = Math.min(lines.length, line + radius);
  return { startLine: start + 1, endLine: end, text: lines.slice(start, end).join('\n') };
}

export async function buildProjectIndex(config) {
  const allSourceFiles = excludeEnglishLocaleFiles(config, await filesForGlobs(config.projectRoot, config.sourceGlobs));
  const reachability = await buildProductionReachability(config, allSourceFiles);
  const routerFiles = excludeEnglishLocaleFiles(config, await filesForGlobs(config.projectRoot, config.routerGlobs));
  const sourceCache = new Map(); const fileRecords = {};
  for (const file of [...new Set([...reachability.productionFiles, ...routerFiles])]) {
    const text = await fs.readFile(path.join(config.projectRoot, file), 'utf8');
    sourceCache.set(file, text);
    fileRecords[file] = { hash: digest(text), production: reachability.productionFiles.includes(file),
      staticEntryHint: reachability.reachable.has(file) ? 'connected' : 'not-connected' };
  }
  const routeIndex = await buildComponentRouteIndex(config, reachability.productionFiles, routerFiles, sourceCache);
  const keys = {};
  for (const file of reachability.productionFiles) {
    const text = sourceCache.get(file);
    for (const reference of extractLiteralI18nReferences(text)) {
      if (!keys[reference.keyPath]) keys[reference.keyPath] = { references: [] };
      keys[reference.keyPath].references.push({
        file, line: reference.line, column: reference.column, fileHash: fileRecords[file].hash,
        staticEntryHint: reachability.reachable.has(file) ? 'connected' : 'not-connected',
        componentDependencyPath: reachability.entryPathFor(file),
        routes: [...routeIndex.routesFor(file)], context: contextAt(text, reference.line)
      });
    }
  }
  const mockFiles = excludeEnglishLocaleFiles(config, await filesForGlobs(config.projectRoot, config.mockGlobs));
  const snapshot = { files: fileRecords, keys, mockFiles, roots: reachability.roots, entryGraphHintComplete: reachability.complete };
  return { schemaVersion: SCHEMA_VERSION, generatedAt: new Date().toISOString(), projectRoot: config.projectRoot,
    projectFingerprint: digest(snapshot), entryGraphHintComplete: reachability.complete, ...snapshot };
}

export async function indexProject(config) {
  const index = await buildProjectIndex(config);
  const output = path.join(config.workDir, 'index', 'project-index.json');
  await writeJson(output, index);
  return { output, projectFingerprint: index.projectFingerprint, keys: Object.keys(index.keys).length, files: Object.keys(index.files).length };
}

async function resolveScope(config, args) {
  if (args['locale-dir']) {
    const directory = await canonicalPath(absolute(config.projectRoot, args['locale-dir']));
    requireInside(config.projectRoot, directory, '--locale-dir');
    const stat = await fs.stat(directory);
    if (!stat.isDirectory()) throw new Error(`--locale-dir 必须指向语言包目录: ${directory}`);
    const sources = config.localeSources.filter(source => isInside(directory, source.file));
    if (!sources.length) throw new Error(`--locale-dir 中没有已配置的 localeSources: ${directory}`);
    const values = new Map();
    for (const source of sources) {
      const locale = await loadLocaleFile(source.file);
      for (const [keyPath, value] of flattenLocale(locale, source.prefix ?? '')) {
        if (values.has(keyPath)) throw new Error(`--locale-dir 中存在重复 key path: ${keyPath}`);
        values.set(keyPath, value);
      }
    }
    return { mode: 'locale-dir', values, keys: [...values.keys()], pageEntry: null,
      localeFiles: sources.map(source => source.file) };
  }
  if (args['locale-file']) {
    const file = await canonicalPath(absolute(config.projectRoot, args['locale-file']));
    const locale = await loadLocaleFile(file);
    const source = config.localeSources.find(item => path.resolve(item.file) === path.resolve(file));
    if (!source && path.resolve(file) !== path.resolve(config.chineseLocale ?? '')) throw new Error(`语言文件未出现在 localeSources 中: ${file}`);
    const values = flattenLocale(locale, source?.prefix ?? '');
    return { mode: 'locale-file', values, keys: [...values.keys()], pageEntry: null };
  }
  if (args.page || args['page-name']) {
    const values = await loadLocaleMap(config);
    const pageEntry = await resolvePageEntry(config, args['page-name'], args.page);
    const keys = await discoverPageKeys(config, pageEntry.route, values, pageEntry.component);
    return { mode: 'page', values, keys, pageEntry };
  }
  throw new Error('Specify one scope: --page-name, --page, --locale-file, or --locale-dir.');
}

export async function collectTaskKeys(config, args) {
  const taskId = safeName(args.task ?? new Date().toISOString().replace(/[:.]/g, '-'));
  const indexFile = args.index ? await canonicalPath(args.index) : path.join(config.workDir, 'index', 'project-index.json');
  requireInside(config.tempDir, indexFile, '--index');
  const index = await readJson(indexFile);
  const scope = await resolveScope(config, args);
  const items = scope.keys.map(keyPath => {
    const references = index.keys[keyPath]?.references ?? [];
    const codeUnreferenced = references.length > 0 && index.entryGraphHintComplete === true
      && references.every(reference => reference.staticEntryHint === 'not-connected');
    const deprecationReason = !references.length ? 'no-reference' : codeUnreferenced ? 'code-unreferenced' : undefined;
    const status = deprecationReason ? 'deprecated' : 'analysis-required';
    const routeCandidates = [...new Set(references.flatMap(item => item.routes))];
    if (scope.pageEntry?.route) routeCandidates.unshift(scope.pageEntry.route);
    return { keyPath, chinese: scope.values.get(keyPath), status, deprecationReason, entryGraphHintComplete: index.entryGraphHintComplete === true,
      references, routeCandidates: [...new Set(routeCandidates)] };
  });
  const taskKeys = { schemaVersion: SCHEMA_VERSION, taskId, mode: scope.mode, projectFingerprint: index.projectFingerprint,
    generatedAt: new Date().toISOString(), items };
  const output = path.join(config.workDir, 'tasks', `${taskId}-keys.json`);
  await writeJson(output, taskKeys);
  return { output, taskId, total: items.length, deprecated: items.filter(item => item.status === 'deprecated').length,
    analysisRequired: items.filter(item => item.status === 'analysis-required').length, review: items.filter(item => item.status === 'code-liveness-review').length };
}

function validateDeprecation(item, sourceItem) {
  if (!ALLOWED_DEPRECATION.has(item.deprecationReason)) throw new Error(`${item.keyPath}: 非法废弃原因 ${item.deprecationReason}`);
  const references = sourceItem.references ?? [];
  if (item.deprecationReason === 'no-reference' && references.length) throw new Error(`${item.keyPath}: 存在完整 key 引用，不能按 no-reference 废弃`);
  if (item.deprecationReason === 'code-unreferenced'
    && (!references.length || sourceItem.entryGraphHintComplete !== true || references.some(reference => reference.staticEntryHint !== 'not-connected'))) {
    throw new Error(`${item.keyPath}: 使用词条的代码仍被有效入口引用，不能按 code-unreferenced 废弃`);
  }
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalValue(value[key])]));
  return value;
}

function sameJson(left, right) { return JSON.stringify(canonicalValue(left)) === JSON.stringify(canonicalValue(right)); }

function validateDisplayPath(item, scenario) {
  const displayPath = item.displayPath;
  if (!displayPath || !String(displayPath.entryPage ?? '').trim() || displayPath.entryRoute !== scenario.route) {
    throw new Error(`${item.keyPath}: 显示路径必须包含入口界面，并且 entryRoute 与场景 route 一致`);
  }
  const mockIds = (scenario.mocks ?? []).map(mock => mock.id).sort();
  const mockSteps = displayPath.mockSteps;
  if (!Array.isArray(mockSteps) || !sameJson(mockSteps.map(step => step.mockId).sort(), mockIds)) {
    throw new Error(`${item.keyPath}: 显示路径必须逐项说明场景中的全部 Mock`);
  }
  for (const step of mockSteps) if (!String(step.purpose ?? '').trim()) throw new Error(`${item.keyPath}: Mock 步骤缺少 purpose`);
  const actions = scenario.actions ?? []; const interactionSteps = displayPath.interactionSteps;
  if (!Array.isArray(interactionSteps) || interactionSteps.length !== actions.length) {
    throw new Error(`${item.keyPath}: 显示路径必须逐项说明场景中的全部界面操作`);
  }
  for (let index = 0; index < interactionSteps.length; index += 1) {
    if (interactionSteps[index].actionIndex !== index || !String(interactionSteps[index].description ?? '').trim()
      || !String(interactionSteps[index].expectedResult ?? '').trim()) {
      throw new Error(`${item.keyPath}: 操作步骤必须按顺序包含 actionIndex、description 和 expectedResult`);
    }
  }
  if (!displayPath.displayCondition || !String(displayPath.displayCondition.description ?? '').trim()
    || !sameJson(displayPath.displayCondition.readyWhen, scenario.readyWhen)) {
    throw new Error(`${item.keyPath}: 显示路径的显示条件必须说明并复用场景 readyWhen`);
  }
  const target = displayPath.target; const expectedText = item.expectedChineseText ?? item.chinese;
  if (!target || !item.selectors.includes(target.selector) || target.expectedChineseText !== expectedText) {
    throw new Error(`${item.keyPath}: 显示路径目标必须绑定实际 selector 和中文词条`);
  }
  if (!target.runtimeEvidence?.stateFingerprint || !target.runtimeEvidence?.observedUrl) {
    throw new Error(`${item.keyPath}: 运行时显示路径缺少 stateFingerprint 或 observedUrl`);
  }
  const requiredCaptureSteps = ['verify-locale', 'verify-target-text', 'highlight', 'screenshot'];
  if (!sameJson(displayPath.captureSteps, requiredCaptureSteps)) {
    throw new Error(`${item.keyPath}: 截图步骤必须依次验证中文、验证目标、高亮、截图`);
  }
}

function validateRuntimeProof(item, scenario) {
  const proof = item.runtimeProof;
  if (!proof || proof.kind !== 'runtime-discovery' || proof.discoveryVersion !== 1) throw new Error(`${item.keyPath}: 缺少运行时发现证明`);
  if (proof.route !== scenario.route || proof.actionDigest !== digest(scenario.actions ?? []) || !proof.stateFingerprint || !proof.observedUrl) {
    throw new Error(`${item.keyPath}: 运行时证明与实际路由、操作或状态指纹不一致`);
  }
  if (proof.selector !== item.selectors?.[0] || proof.expectedChineseText !== (item.expectedChineseText ?? item.chinese)
    || Number(proof.occurrence ?? 0) !== Number(item.occurrence ?? 0) || (proof.textAttribute ?? null) !== (item.textAttribute ?? null)) {
    throw new Error(`${item.keyPath}: 运行时证明与目标 selector、中文或属性不一致`);
  }
  if (proof.networkPolicy !== 'mocked-api-only') throw new Error(`${item.keyPath}: 正式任务只接受 mocked-api-only 网络隔离下的运行时证明`);
  if ((proof.blockedRequests ?? []).some(request => ['unmocked-api', 'unmocked-write'].includes(request.kind))) {
    throw new Error(`${item.keyPath}: 运行时证明仍依赖未配置的接口或写请求`);
  }
}

function validateReadyProof(item, scenario) {
  validateRuntimeProof(item, scenario);
}

function canonicalScenario(scenario) {
  return digest({ route: scenario.route, mocks: scenario.mocks ?? [], actions: scenario.actions ?? [], readyWhen: scenario.readyWhen ?? null,
    localeVerification: scenario.localeVerification });
}

export async function validatePlanFile(planFile) {
  const plan = await readJson(await canonicalPath(planFile));
  if (plan.schemaVersion !== SCHEMA_VERSION || plan.proofPolicy !== 'runtime-only' || !Array.isArray(plan.items) || !Array.isArray(plan.scenarios)) throw new Error('Capture plan schema or proof policy invalid');
  for (const scenario of plan.scenarios) {
    if (!scenario.id || !scenario.route || !scenario.readyWhen || scenario.canonicalId !== canonicalScenario(scenario)) throw new Error(`场景 ${scenario.id ?? '<unknown>'} 内容摘要无效`);
    if (/:([A-Za-z0-9_]+)/.test(scenario.route)) throw new Error(`场景 ${scenario.id} 路由仍包含动态参数`);
    validateLocaleVerification(scenario.localeVerification, `场景 ${scenario.id ?? scenario.canonicalId} localeVerification`);
    const mockIds = new Set();
    for (const mock of scenario.mocks ?? []) {
      if (!mock.id || !mock.url || mockIds.has(mock.id)) throw new Error(`场景 ${scenario.id} Mock 缺少 id/url 或 ID 重复`);
      mockIds.add(mock.id);
    }
  }
  const keys = new Set(); const scenarioById = new Map(plan.scenarios.map(item => [item.canonicalId, item]));
  for (const item of plan.items) {
    if (!item.keyPath || keys.has(item.keyPath)) throw new Error(`Capture plan key missing or duplicate: ${item.keyPath}`);
    keys.add(item.keyPath);
    if (item.status === 'deprecated') validateDeprecation(item, item);
    else if (item.status === 'ready') {
      if (!scenarioById.has(item.scenarioCanonicalId)) throw new Error(`${item.keyPath}: missing canonical scenario`);
      validateReadyProof(item, scenarioById.get(item.scenarioCanonicalId));
      validateDisplayPath(item, scenarioById.get(item.scenarioCanonicalId));
    } else if (!['runtime-unresolved', 'manual-screenshot-required'].includes(item.status)) throw new Error(`${item.keyPath}: 非法计划状态 ${item.status}`);
  }
  const expectedBlockers = plan.items.filter(item => item.status === 'runtime-unresolved').map(item => `${item.keyPath}|${item.status}`).sort();
  const actualBlockers = (plan.blockers ?? []).map(item => `${item.keyPath}|${item.status}`).sort();
  if (!sameJson(actualBlockers, expectedBlockers)) throw new Error('Capture plan blockers 与未解决词条不一致');
  return { valid: true, total: plan.items.length, scenarios: plan.scenarios.length, blockers: actualBlockers.length };
}

export async function executePlan(config, args) {
  if (!args.plan) throw new Error('--plan is required');
  const planFile = await canonicalPath(args.plan); requireInside(config.tempDir, planFile, '--plan'); const plan = await readJson(planFile);
  const validation = await validatePlanFile(planFile);
  if (validation.blockers) throw new Error(`Capture plan has ${validation.blockers} blocker(s)`);
  const hasReadyItems = plan.items.some(item => item.status === 'ready');
  const localeFingerprint = hasReadyItems ? chineseLocaleFingerprint(config) : null;
  const results = []; const scenarioByCanonical = new Map(plan.scenarios.map(item => [item.canonicalId, item]));
  for (const scenario of plan.scenarios) {
    const items = plan.items.filter(item => item.status === 'ready' && item.scenarioCanonicalId === scenario.canonicalId);
    if (!items.length) continue;
    const prepared = items.map(item => {
      const screenshotFile = path.join(config.screenshotDir, `${digest(`${plan.projectFingerprint}|${scenario.canonicalId}|${localeFingerprint}|${item.keyPath}`).slice(0, 20)}.png`);
      return { keyPath: item.keyPath, chinese: item.chinese, route: scenario.route, scenarioId: scenario.canonicalId, screenshotFile,
        displayPath: item.displayPath, runtimeProof: item.runtimeProof,
        override: { mocks: scenario.mocks ?? [], actions: scenario.actions ?? [], readyWhen: scenario.readyWhen,
          localeVerification: scenario.localeVerification, selector: item.selectors[0], occurrence: item.occurrence,
          expectedChineseText: item.expectedChineseText, textAttribute: item.textAttribute } };
    });
    try {
      const pending = [];
      for (const item of prepared) {
        if (item.runtimeProof || !config.browser.reuseScreenshots || !await exists(item.screenshotFile)) pending.push(item);
        else results.push({ keyPath: item.keyPath, scenarioId: scenario.canonicalId, status: 'success', screenshot: item.screenshotFile,
          reused: true, localeVerified: true, displayPath: item.displayPath, runtimeProof: item.runtimeProof });
      }
      const captures = pending.length ? await captureAll(config, pending) : new Map();
      for (const item of pending) {
        const capture = captures.get(item.keyPath);
        results.push({ keyPath: item.keyPath, scenarioId: scenario.canonicalId, status: 'success', screenshot: capture.screenshot,
          captureMode: capture.captureMode, replayEvidence: capture.replayEvidence,
          localeVerified: true, displayPath: item.displayPath, runtimeProof: item.runtimeProof });
      }
    } catch (error) {
      for (const item of prepared.filter(value => !results.some(result => result.keyPath === value.keyPath))) {
        results.push({ keyPath: item.keyPath, scenarioId: scenario.id, status: 'failed', failureType: 'capture-failed', error: error.message });
      }
    }
  }
  for (const item of plan.items.filter(value => value.status === 'deprecated')) results.push({ keyPath: item.keyPath, status: 'deprecated' });
  const report = { schemaVersion: SCHEMA_VERSION, planFile, taskId: plan.taskId, chineseLocaleFingerprint: localeFingerprint, generatedAt: new Date().toISOString(), results,
    summary: { total: results.length, success: results.filter(item => item.status === 'success').length, failed: results.filter(item => item.status === 'failed').length,
      deprecated: results.filter(item => item.status === 'deprecated').length } };
  const output = path.join(config.workDir, 'reports', `${plan.taskId}-capture-report.json`); await writeJson(output, report);
  return { output, ...report.summary };
}

function deprecatedMessage(item) {
  return item.deprecationReason === 'code-unreferenced'
    ? '使用该词条的代码未被有效生产入口引用，判定为失效词条'
    : '代码中未找到完整 key 引用，判定为失效词条';
}

export async function buildTaskFromPlan(config, args) {
  if (!args.plan || !args.report) throw new Error('--plan and --report are required');
  const planFile = await canonicalPath(args.plan); const reportFile = await canonicalPath(args.report);
  requireInside(config.tempDir, planFile, '--plan'); requireInside(config.tempDir, reportFile, '--report');
  const plan = await readJson(planFile); const report = await readJson(reportFile);
  const validation = await validatePlanFile(planFile);
  if (validation.blockers) throw new Error(`Capture plan has ${validation.blockers} blocker(s)`);
  if (report.schemaVersion !== SCHEMA_VERSION || report.taskId !== plan.taskId || path.resolve(report.planFile ?? '') !== path.resolve(planFile)) {
    throw new Error('截图报告 schema、taskId 或 planFile 与当前计划不一致');
  }
  if (report.summary?.failed) throw new Error(`仍有 ${report.summary.failed} 个截图失败词条，只修复失败场景后再生成 Excel`);
  const readyItems = plan.items.filter(item => item.status === 'ready');
  if (readyItems.length) {
    const currentLocaleFingerprint = chineseLocaleFingerprint(config);
    if (!report.chineseLocaleFingerprint || report.chineseLocaleFingerprint !== currentLocaleFingerprint) {
      throw new Error('截图报告缺少当前中文设置指纹或语言策略已变化，必须重新执行截图');
    }
  }
  if (!Array.isArray(report.results) || report.results.length !== plan.items.length) throw new Error('截图报告没有恰好覆盖计划全部词条');
  const resultByKey = new Map();
  for (const result of report.results) {
    if (!result.keyPath || resultByKey.has(result.keyPath)) throw new Error(`截图报告 key 缺失或重复: ${result.keyPath}`);
    resultByKey.set(result.keyPath, result);
  }
  const wb = createWorkbook(); const ws = wb.addWorksheet('翻译任务'); ws.addRow(HEADERS); styleSheet(ws);
  for (const item of plan.items) {
    const deprecated = item.status === 'deprecated'; const manual = item.status === 'manual-screenshot-required'; const result = resultByKey.get(item.keyPath);
    if (deprecated && result?.status !== 'deprecated') throw new Error(`${item.keyPath}: 废弃词条的截图报告状态不一致`);
    if (manual && result?.status !== 'manual-screenshot-required') throw new Error(`${item.keyPath}: 人工截图词条的报告状态不一致`);
    if (!deprecated && !manual && (!result || result.status !== 'success' || !result.screenshot || result.localeVerified !== true
      || result.scenarioId !== item.scenarioCanonicalId)) throw new Error(`${item.keyPath}: 缺少通过中文验证的成功截图或场景不一致`);
    if (!deprecated && !manual && (!sameJson(result.runtimeProof, item.runtimeProof) || result.captureMode !== 'fresh-runtime-replay'
      || result.replayEvidence?.stateFingerprint !== item.runtimeProof.stateFingerprint
      || result.replayEvidence?.observedUrl !== item.runtimeProof.observedUrl
      || result.replayEvidence?.networkPolicy !== item.runtimeProof.networkPolicy)) {
      throw new Error(`${item.keyPath}: 截图报告缺少匹配的干净上下文重放证据`);
    }
    if (!deprecated && !manual) {
      result.screenshot = await canonicalPath(result.screenshot); requireInside(config.screenshotDir, result.screenshot, `${item.keyPath} screenshot`);
    }
    const attemptSummary = (item.manualScreenshot?.attempts ?? []).map(attempt => {
      const reason = attempt.failure?.error ?? attempt.error ?? attempt.blocker?.diagnostics?.reason ?? attempt.blocker?.status ?? attempt.status;
      return `${attempt.phase}: ${reason}`;
    }).join('；').slice(0, 1200);
    const manualMessage = `自动分析与截图两轮均失败，请人工进入界面定位该词条并补充完整界面高亮截图${attemptSummary ? `。失败记录：${attemptSummary}` : ''}`;
    const row = ws.addRow([item.chinese, item.chinese, deprecated ? deprecatedMessage(item) : manual ? manualMessage : '', item.keyPath]).number;
    styleDataRow(ws, row, deprecated);
    if (manual) styleManualScreenshotRow(ws, row);
    if (!deprecated && !manual) addImage(wb, ws, result.screenshot, row);
  }
  const taskName = safeName(args.task ?? plan.taskId); const taskFile = path.join(config.taskOutputDir, `${safeName(config.projectName)}-translation-task-${taskName}.xlsx`);
  assertTaskWorkbookIsUntranslated(ws);
  await atomicWrite(wb, taskFile);
  return { taskWorkbook: taskFile, rows: plan.items.length, deprecated: plan.items.filter(item => item.status === 'deprecated').length };
}
