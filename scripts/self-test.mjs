import ExcelJS from 'exceljs';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { applyLocaleSetupBeforeNavigation, chineseLocaleFingerprint, installStrictNetworkIsolation, matchesExpectedChinese, validateLocaleVerification } from './lib/browser-capture.mjs';
import { loadConfig } from './lib/config.mjs';
import { buildRouteSeeds, buildRuntimeCapturePlan, isStableDomId, takeNextDiscoveryRoute } from './lib/runtime-discovery.mjs';
import { filesForGlobs } from './lib/source-analysis.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const localeEvents = []; let injectedCookie;
await applyLocaleSetupBeforeNavigation({
  async addCookies(cookies) { localeEvents.push('addCookies'); [injectedCookie] = cookies; },
  async cookies() { localeEvents.push('verifyCookies'); return [{ ...injectedCookie, domain: 'example.test', path: '/' }]; }
}, { async addInitScript() { throw new Error('Cookie setup must not register a storage init script'); } }, {
  baseUrl: 'https://example.test/app',
  browser: { localeSetup: { method: 'cookie', key: 'x-gde-locale', value: 'zh_CN', options: { path: '/', sameSite: 'Lax' },
    sourceEvidence: [{ file: 'src/i18n.ts', line: 12, expression: "cookies.get('x-gde-locale')" }] } }
});
if (localeEvents.join(',') !== 'addCookies,verifyCookies') throw new Error('Cookie was not injected and verified before navigation');
if (injectedCookie.url !== 'https://example.test/' || 'path' in injectedCookie || injectedCookie.name !== 'x-gde-locale' || injectedCookie.value !== 'zh_CN') throw new Error('Configured Cookie name, value, or url/path normalization is incorrect');
let rejectedLegacyLocale = false;
try {
  chineseLocaleFingerprint({ browser: { localeSetup: { method: 'cookie', key: 'locale', value: 'zh-CN',
    sourceEvidence: [{ file: 'src/i18n.ts', expression: "cookies.get('locale')" }] } } });
} catch (error) {
  rejectedLegacyLocale = /中文值为 zh_CN/.test(error.message);
}
if (!rejectedLegacyLocale) throw new Error('Legacy zh-CN locale cookie value must be rejected');
let rejectedMissingCookieName = false;
try {
  chineseLocaleFingerprint({ browser: { localeSetup: { method: 'cookie', key: ' ', value: 'zh_CN',
    sourceEvidence: [{ file: 'src/i18n.ts', expression: "getCookie('x-gde-locale')" }] } } });
} catch (error) {
  rejectedMissingCookieName = /明确名称/.test(error.message);
}
if (!rejectedMissingCookieName) throw new Error('Blank locale cookie name must be rejected');
validateLocaleVerification({ selector: 'html', attribute: { name: 'lang', value: 'zh-CN' } });
if (isStableDomId('el-id-8739-3') || !isStableDomId('job-name')) throw new Error('Generated Element Plus ids must not be used as replay selectors');
if (!matchesExpectedChinese('已成功保存 3 条记录', '已成功保存 {count} 条记录')) throw new Error('Chinese placeholder verification failed');
if (matchesExpectedChinese('查看最近创建的数据同步任务及其运行状态', '运行状态')) throw new Error('Static Chinese text must not match a containing sentence');
const fairRoutes = [
  { seed: { route: '/first' }, queue: [[]], explored: 0, maxStates: 3 },
  { seed: { route: '/second' }, queue: [[]], explored: 0, maxStates: 3 },
];
const fairFirst = takeNextDiscoveryRoute(fairRoutes, 0);
const fairSecond = takeNextDiscoveryRoute(fairRoutes, fairFirst.nextCursor);
if (fairFirst.routeState.seed.route !== '/first' || fairSecond.routeState.seed.route !== '/second') throw new Error('Runtime discovery routes must be scheduled fairly');
const prioritizedSeeds = buildRouteSeeds({ discovery: { defaultRouteParam: '__i18n__', routeParams: {}, routes: [] }, browser: { localeSetup: {} }, keyOverrides: {}, pageEntries: {
  plain: { route: '/page', component: 'src/Page.vue' },
  interactive: { route: '/page', component: 'src/Page.vue', actions: [{ type: 'click', selector: '#open' }] },
  mocked: { route: '/page', component: 'src/Page.vue', mocks: [{ id: 'api', url: '**/api' }] }
} }, { items: [{ keyPath: 'page.title', references: [{ file: 'src/Page.vue' }], routeCandidates: ['/page'] }] });
if (prioritizedSeeds[0].pageName !== 'mocked' || prioritizedSeeds[1].pageName !== 'interactive') throw new Error('Configured business scenarios must be explored before generic routes');

let networkHandler; const blockedNetwork = [];
await installStrictNetworkIsolation({ async routeWebSocket() {}, async route(_pattern, handler) { networkHandler = handler; } },
  [{ method: 'POST', url: '**/api/mock-save' }], { baseUrl: 'https://example.test', discovery: { networkPolicy: 'mocked-api-only' } }, blockedNetwork);
async function networkDecision({ method = 'GET', url = 'https://example.test/app', type = 'document' } = {}) {
  let decision;
  await networkHandler({ request: () => ({ method: () => method, url: () => url, resourceType: () => type, postData: () => 'payload' }),
    fallback: () => { decision = 'fallback'; }, abort: () => { decision = 'abort'; } });
  return decision;
}
if (await networkDecision({ method: 'POST', url: 'https://example.test/api/write', type: 'fetch' }) !== 'abort'
  || await networkDecision({ url: 'https://example.test/api/read', type: 'xhr' }) !== 'abort'
  || await networkDecision({ url: 'https://outside.test/script.js', type: 'script' }) !== 'abort'
  || await networkDecision({ method: 'POST', url: 'https://example.test/api/mock-save', type: 'fetch' }) !== 'fallback'
  || await networkDecision() !== 'fallback') throw new Error('Strict runtime network isolation policy failed');

const root = await fs.mkdtemp(path.join(os.tmpdir(), '界面 翻译项目-'));
const projectOutput = path.join(root, '.ui-translation'); const tempDir = path.join(projectOutput, '.tmp');
await fs.mkdir(path.join(root, 'src', 'views'), { recursive: true });
await fs.mkdir(path.join(root, 'src', 'components'), { recursive: true });
await fs.mkdir(path.join(root, 'src', 'router'), { recursive: true });
await fs.mkdir(projectOutput, { recursive: true });

const chineseCommon = { save: '保存', cancel: '取消', machine: '机器翻译词条', obsolete: '旧功能' };
const initialEnglish = { save: 'Placeholder save', cancel: 'Cancel draft', machine: 'Machine placeholder', obsolete: 'Legacy', untouched: 'Keep me' };
await fs.writeFile(path.join(root, 'src', 'common-zh.json'), `${JSON.stringify(chineseCommon, null, 2)}\n`);
await fs.writeFile(path.join(root, 'src', 'common-en.json'), `${JSON.stringify(initialEnglish, null, 2)}\n`);
await fs.writeFile(path.join(root, 'src', 'yaml-zh.yaml'), 'label: 标签\n');
await fs.writeFile(path.join(root, 'src', 'yaml-en.yaml'), '# preserve comment\nlabel: Placeholder\nother: Keep\n');
await fs.writeFile(path.join(root, 'src', 'i18n.ts'), "export const locale = getCookie('locale') || 'zh_CN';\n");
await fs.writeFile(path.join(root, 'src', 'views', 'Demo.vue'), `<template><button id="open">{{ $t('common.save') }}</button><span>{{ $t('common.cancel') }} {{ $t('common.machine') }}</span></template>`);
await fs.writeFile(path.join(root, 'src', 'App.vue'), `<template>{{ $t('yaml.label') }}</template>`);
await fs.writeFile(path.join(root, 'src', 'components', 'Orphan.vue'), `<template>{{ $t('orphan.title') }}</template>`);
await fs.writeFile(path.join(root, 'src', 'static-only.json'), JSON.stringify({ orphan: { title: '孤儿标题' }, commented: { title: '注释标题' } }));
await fs.writeFile(path.join(root, 'src', 'comments.ts'), `// t('commented.title')\nexport const value = 1`);
await fs.writeFile(path.join(root, 'src', 'router', 'index.ts'), `const Demo = () => import('../views/Demo.vue'); export default [{ path: '/configured-demo/:id', component: Demo }]`);

const globbed = await filesForGlobs(root, ['src/**/*.vue', 'src/router/**/*.ts']);
if (!globbed.includes('src/App.vue') || !globbed.includes('src/router/index.ts')) throw new Error('Globstar must match direct children');

const config = {
  projectName: 'demo', projectRoot: root, baseUrl: 'http://127.0.0.1:9', outputRoot: projectOutput, tempDir,
  localeSources: [{ file: 'src/common-zh.json', prefix: 'common' }, { file: 'src/yaml-zh.yaml', prefix: 'yaml' }],
  englishLocaleSources: [{ file: 'src/common-en.json', prefix: 'common' }, { file: 'src/yaml-en.yaml', prefix: 'yaml' }],
  sourceGlobs: ['src/**/*.vue', 'src/**/*.ts', 'src/**/*.json'], routerGlobs: ['src/router/**/*.ts'],
  entryGlobs: ['src/App.vue', 'src/router/**/*.ts'], taskOutputDir: 'tasks', screenshotDir: 'screenshots', workDir: 'work',
  browser: { reuseScreenshots: true, localeSetup: { method: 'cookie', key: 'locale', value: 'zh_CN', options: { path: '/', sameSite: 'Lax' },
    sourceEvidence: [{ file: 'src/i18n.ts', line: 1, expression: "getCookie('locale')" }],
    verify: { selector: 'html', attribute: { name: 'lang', value: 'zh-CN' } } } },
  discovery: { routes: [], maxDepth: 3, maxStatesPerRoute: 50, maxActionsPerState: 20,
    settleMs: 0, networkPolicy: 'mocked-api-only' },
  pageEntries: { Demo: { route: '/configured-demo/:id', params: { id: 'mock-record' }, component: 'src/views/Demo.vue' } }
};
const configFile = path.join(projectOutput, 'project-config.json'); await fs.writeFile(configFile, JSON.stringify(config));
const generationConfig = await loadConfig(configFile);
if (generationConfig.englishLocaleAccess !== 'forbidden' || generationConfig.englishLocaleSources.length !== 0 || generationConfig.englishLocaleSourceMetadata.length !== 2) throw new Error('Task generation config exposed English locale sources');
if (generationConfig.discovery.maxRuntimeMs !== 45000) throw new Error('Runtime discovery budget default is incorrect');
const importConfig = await loadConfig(configFile, { requireBaseUrl: false, requireEnglishLocales: true });
if (importConfig.englishLocaleAccess !== 'import-only' || importConfig.englishLocaleSources.length !== 2) throw new Error('Import config did not unlock English locale sources');

function run(args) {
  const result = spawnSync(process.execPath, [path.join(scriptDir, 'cli.mjs'), ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}
function runFail(args, expected) {
  const result = spawnSync(process.execPath, [path.join(scriptDir, 'cli.mjs'), ...args], { encoding: 'utf8' });
  if (result.status === 0 || !result.stderr.includes(expected)) throw new Error(`Expected failure containing ${expected}: ${result.stderr}`);
}

const i18nReport = run(['analyze-i18n', '--config', configFile]);
if (i18nReport.chineseLocaleCandidates < 1 || i18nReport.englishLocaleCandidates < 1) throw new Error('i18n analysis did not separate locale candidates');
runFail(['create-task', '--config', configFile, '--page-name', 'Demo', '--task', 'legacy'], '不允许替代逐条运行时证明');
await fs.rm(tempDir, { recursive: true });

const englishBeforeTask = await fs.readFile(path.join(root, 'src', 'common-en.json'), 'utf8');
await fs.writeFile(path.join(root, 'src', 'common-en.json'), '{ deliberately malformed English locale');
const projectIndex = run(['index-project', '--config', configFile]);
const indexData = JSON.parse(await fs.readFile(projectIndex.output, 'utf8'));
if (!indexData.keys['common.save'] || indexData.keys['commented.title']) throw new Error('Static key index is incorrect');
if (indexData.files['src/common-en.json']) throw new Error('Project index read an English locale file');
if (!['connected', 'not-connected'].includes(indexData.keys['common.save'].references[0].staticEntryHint)) throw new Error('Index did not emit a non-authoritative entry hint');
if (!indexData.keys['common.save'].references[0].componentDependencyPath.includes('src/views/Demo.vue')) throw new Error('Index did not record the component dependency path');

const directoryCollected = run(['collect-keys', '--config', configFile, '--index', projectIndex.output, '--locale-dir', 'src', '--task', 'directory-pipeline']);
if (directoryCollected.total !== 5) throw new Error(`Locale directory collection did not merge configured sources: ${JSON.stringify(directoryCollected)}`);
const directoryTaskKeys = JSON.parse(await fs.readFile(directoryCollected.output, 'utf8'));
if (new Set(directoryTaskKeys.items.map(item => item.keyPath)).size !== 5) throw new Error('Locale directory collection produced missing or duplicate keys');

const collected = run(['collect-keys', '--config', configFile, '--index', projectIndex.output, '--locale-file', 'src/common-zh.json', '--task', 'pipeline']);
if (collected.total !== 4 || collected.deprecated !== 1 || collected.analysisRequired !== 3) throw new Error(`Task key collection is incorrect: ${JSON.stringify(collected)}`);
const taskKeys = JSON.parse(await fs.readFile(collected.output, 'utf8'));
const runtimeConfig = await loadConfig(configFile);
const seed = { id: 'demo-runtime', pageName: 'Demo', route: '/configured-demo/mock-record', mocks: [], initialActions: [],
  localeVerification: runtimeConfig.browser.localeSetup.verify };
const selectorByKey = { 'common.save': '#open', 'common.cancel': 'span', 'common.machine': 'span' };
const observations = new Map(taskKeys.items.filter(item => item.status !== 'deprecated').map((item, index) => [item.keyPath, {
  keyPath: item.keyPath, seed, actions: index === 2 ? [{ type: 'click', selector: '#open', label: '保存' }] : [],
  match: { selector: selectorByKey[item.keyPath], occurrence: 0, textAttribute: null },
  stateFingerprint: crypto.createHash('sha256').update(`runtime-state-${item.keyPath}`).digest('hex'),
  observedUrl: `http://127.0.0.1:9/configured-demo/mock-record#${index}`, blockedRequests: []
}]));
const plan = buildRuntimeCapturePlan(runtimeConfig, taskKeys, observations, { runId: 'runtime-self-test', routes: [seed] });
const planFile = path.join(tempDir, 'work', 'plans', 'pipeline-capture-plan.json');
await fs.mkdir(path.dirname(planFile), { recursive: true }); await fs.writeFile(planFile, JSON.stringify(plan, null, 2));
const validated = run(['validate-plan', '--config', configFile, '--plan', planFile]);
if (!validated.valid || validated.total !== 4) throw new Error('Capture plan validation failed');
if (plan.items.filter(item => item.status === 'ready').some(item => !item.displayPath || item.runtimeProof?.kind !== 'runtime-discovery')) throw new Error('Plan lost runtime proof or display paths');
const modelOnlyPlan = structuredClone(plan); delete modelOnlyPlan.items.find(item => item.status === 'ready').runtimeProof;
await fs.writeFile(planFile, JSON.stringify(modelOnlyPlan));
runFail(['validate-plan', '--config', configFile, '--plan', planFile], '缺少运行时发现证明');
const tamperedPlan = structuredClone(plan); tamperedPlan.items.find(item => item.status === 'ready').runtimeProof.selector = '#tampered';
await fs.writeFile(planFile, JSON.stringify(tamperedPlan));
runFail(['validate-plan', '--config', configFile, '--plan', planFile], '运行时证明与目标 selector');
await fs.writeFile(planFile, JSON.stringify(plan, null, 2));

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XwM6WQAAAABJRU5ErkJggg==', 'base64');
await fs.mkdir(path.join(tempDir, 'screenshots'), { recursive: true });
const localeFingerprint = chineseLocaleFingerprint(await loadConfig(configFile));
for (const item of plan.items.filter(value => value.status === 'ready')) {
  const screenshotHash = crypto.createHash('sha256').update(`${plan.projectFingerprint}|${item.scenarioCanonicalId}|${localeFingerprint}|${item.keyPath}`).digest('hex').slice(0, 20);
  await fs.writeFile(path.join(tempDir, 'screenshots', `${screenshotHash}.png`), png);
}
const report = { schemaVersion: 3, planFile, taskId: plan.taskId, chineseLocaleFingerprint: localeFingerprint,
  generatedAt: new Date().toISOString(), results: plan.items.map(item => item.status === 'ready'
    ? { keyPath: item.keyPath, scenarioId: item.scenarioCanonicalId, status: 'success', screenshot: path.join(tempDir, 'screenshots',
      `${crypto.createHash('sha256').update(`${plan.projectFingerprint}|${item.scenarioCanonicalId}|${localeFingerprint}|${item.keyPath}`).digest('hex').slice(0, 20)}.png`),
      localeVerified: true, displayPath: item.displayPath, runtimeProof: item.runtimeProof, captureMode: 'fresh-runtime-replay',
      replayEvidence: { stateFingerprint: item.runtimeProof.stateFingerprint, observedUrl: item.runtimeProof.observedUrl,
        networkPolicy: item.runtimeProof.networkPolicy, blockedRequests: [] } }
    : { keyPath: item.keyPath, status: 'deprecated' }),
  summary: { total: 4, success: 3, failed: 0, deprecated: 1 } };
const reportFile = path.join(tempDir, 'work', 'reports', 'pipeline-capture-report.json');
await fs.mkdir(path.dirname(reportFile), { recursive: true }); await fs.writeFile(reportFile, JSON.stringify(report, null, 2));
const built = run(['build-task', '--config', configFile, '--plan', planFile, '--report', reportFile, '--task', 'pipeline']);
if (!built.temporaryFilesRemoved || await fs.stat(tempDir).then(() => true, () => false)) throw new Error('build-task did not clean temporary files');
if (await fs.readFile(path.join(root, 'src', 'common-en.json'), 'utf8') !== '{ deliberately malformed English locale') throw new Error('Task generation accessed English locale content');
await fs.writeFile(path.join(root, 'src', 'common-en.json'), englishBeforeTask);

const task = new ExcelJS.Workbook(); await task.xlsx.readFile(built.taskWorkbook); const taskSheet = task.worksheets[0];
if (taskSheet.rowCount !== 5 || taskSheet.getImages().length !== 3) throw new Error('Workbook rows or screenshots are incorrect');
for (let row = 2; row <= taskSheet.rowCount; row += 1) if (taskSheet.getCell(row, 2).value !== taskSheet.getCell(row, 1).value) throw new Error('English column must initially copy Chinese');
if (taskSheet.getRow(5).getCell(1).fill?.fgColor?.argb !== 'FFF4CCCC') throw new Error('No-reference row is not red');

runFail(['import-task', '--config', configFile, '--task-file', built.taskWorkbook], '未完成词条');
const translations = { 'common.save': 'Save', 'common.cancel': 'Cancel', 'common.machine': 'Machine translation term' };
for (let row = 2; row <= taskSheet.rowCount; row += 1) {
  const key = taskSheet.getCell(row, 4).text; if (translations[key]) taskSheet.getCell(row, 2).value = translations[key];
}
await task.xlsx.writeFile(built.taskWorkbook);
const dryRun = run(['import-task', '--config', configFile, '--task-file', built.taskWorkbook, '--dry-run']);
if (!dryRun.dryRun || dryRun.updated !== 3) throw new Error('Dry-run import is incorrect');
const imported = run(['import-task', '--config', configFile, '--task-file', built.taskWorkbook]);
if (imported.dryRun || imported.updated !== 3 || imported.modifiedFiles.length !== 1) throw new Error('JSON import is incorrect');

const yamlBook = new ExcelJS.Workbook(); const yamlSheet = yamlBook.addWorksheet('翻译任务');
yamlSheet.addRow(['中文', '英文', '界面截图（提供完整界面，标记待翻译词条）', '词条key path']);
yamlSheet.addRow(['标签', 'Label', '', 'yaml.label']);
const yamlFile = path.join(projectOutput, 'tasks', 'yaml.xlsx'); await yamlBook.xlsx.writeFile(yamlFile);
const yamlImport = run(['import-task', '--config', configFile, '--task-file', yamlFile]);
if (yamlImport.updated !== 1) throw new Error('YAML import failed');
const yamlText = await fs.readFile(path.join(root, 'src', 'yaml-en.yaml'), 'utf8'); const yamlValue = YAML.parse(yamlText);
if (yamlValue.label !== 'Label' || yamlValue.other !== 'Keep' || !yamlText.includes('# preserve comment')) throw new Error('YAML import lost content');

const staticConfigFile = path.join(projectOutput, 'static-config.json');
await fs.writeFile(staticConfigFile, JSON.stringify({ ...config, localeSources: [{ file: 'src/static-only.json', prefix: '' }] }));
const staticIndex = run(['index-project', '--config', staticConfigFile]);
const staticCollected = run(['collect-keys', '--config', staticConfigFile, '--index', staticIndex.output, '--locale-file', 'src/static-only.json', '--task', 'static-only']);
if (staticCollected.deprecated !== 2 || staticCollected.analysisRequired !== 0) throw new Error('Static invalidation rules are incorrect');
const staticTaskKeys = JSON.parse(await fs.readFile(staticCollected.output, 'utf8'));
const unresolvedPlan = buildRuntimeCapturePlan(await loadConfig(staticConfigFile), staticTaskKeys, new Map(), { runId: 'static-runtime' });
if (unresolvedPlan.blockers.length !== 0 || unresolvedPlan.items.find(item => item.keyPath === 'orphan.title').deprecationReason !== 'code-unreferenced') {
  throw new Error('Key used only by unreferenced code must be invalidated');
}
const illegalDeprecatedPlan = structuredClone(unresolvedPlan); const orphan = illegalDeprecatedPlan.items.find(item => item.keyPath === 'orphan.title');
orphan.references[0].staticEntryHint = 'connected';
const illegalPlanFile = path.join(tempDir, 'work', 'plans', 'illegal-deprecated.json');
await fs.mkdir(path.dirname(illegalPlanFile), { recursive: true }); await fs.writeFile(illegalPlanFile, JSON.stringify(illegalDeprecatedPlan));
runFail(['validate-plan', '--config', staticConfigFile, '--plan', illegalPlanFile], '使用词条的代码仍被有效入口引用');
const firstSequential = run(['process-next', '--config', staticConfigFile, '--task-keys', staticCollected.output, '--task', 'static-sequential']);
if (firstSequential.completedAll || firstSequential.status !== 'deprecated' || firstSequential.position !== 1) throw new Error('Sequential processing did not stop after one key');
const secondSequential = run(['process-next', '--config', staticConfigFile, '--task-keys', staticCollected.output, '--task', 'static-sequential']);
if (!secondSequential.completedAll || secondSequential.status !== 'complete' || secondSequential.rows !== 2 || !secondSequential.temporaryFilesRemoved) {
  throw new Error('Sequential processing did not finalize after the last key');
}
const staticBatchIndex = run(['index-project', '--config', staticConfigFile]);
const staticBatchCollected = run(['collect-keys', '--config', staticConfigFile, '--index', staticBatchIndex.output, '--locale-file', 'src/static-only.json', '--task', 'static-batch']);
const staticBatch = run(['process-all', '--config', staticConfigFile, '--task-keys', staticBatchCollected.output, '--task', 'static-batch']);
if (!staticBatch.completedAll || !staticBatch.batchMode || staticBatch.rows !== 2 || staticBatch.calls !== 2 || !staticBatch.temporaryFilesRemoved) {
  throw new Error('Batch sequential processing did not finalize deterministically');
}

const manualConfigFile = path.join(projectOutput, 'manual-config.json');
await fs.writeFile(manualConfigFile, JSON.stringify({ ...config, pageEntries: {}, discovery: { ...config.discovery, routes: [] } }));
run(['index-project', '--config', manualConfigFile]);
const manualTaskKeysFile = path.join(tempDir, 'work', 'tasks', 'manual-fallback-keys.json');
const manualTaskKeys = { schemaVersion: 3, taskId: 'manual-fallback', mode: 'locale-file', projectFingerprint: 'manual-project', generatedAt: new Date().toISOString(),
  items: [{ keyPath: 'manual.title', chinese: '人工截图词条', status: 'analysis-required', entryGraphHintComplete: true,
    deprecationReason: undefined, references: [{ file: 'src/views/Manual.vue', line: 1, column: 1, staticEntryHint: 'connected',
      componentDependencyPath: ['src/App.vue', 'src/views/Manual.vue'], routes: [] }], routeCandidates: [] }] };
await fs.mkdir(path.dirname(manualTaskKeysFile), { recursive: true }); await fs.writeFile(manualTaskKeysFile, JSON.stringify(manualTaskKeys));
const deferredInitial = run(['process-next', '--config', manualConfigFile, '--task-keys', manualTaskKeysFile, '--task', 'manual-fallback']);
const deferredRetry = run(['process-next', '--config', manualConfigFile, '--task-keys', manualTaskKeysFile, '--task', 'manual-fallback']);
const manualComplete = run(['process-next', '--config', manualConfigFile, '--task-keys', manualTaskKeysFile, '--task', 'manual-fallback']);
if (deferredInitial.status !== 'deferred' || deferredInitial.processingPhase !== 'initial'
  || deferredRetry.status !== 'deferred' || deferredRetry.processingPhase !== 'retry'
  || manualComplete.status !== 'complete-with-manual-screenshots' || manualComplete.manualScreenshotsRequired !== 1) {
  throw new Error('Two-pass deferral and manual screenshot fallback failed');
}
const manualBook = new ExcelJS.Workbook(); await manualBook.xlsx.readFile(manualComplete.taskWorkbook); const manualSheet = manualBook.worksheets[0];
if (!manualSheet.getCell(2, 3).text.includes('请人工进入界面') || manualSheet.getCell(2, 1).fill?.fgColor?.argb !== 'FFFFF2CC') {
  throw new Error('Manual screenshot row was not clearly marked');
}

console.log(JSON.stringify({ ok: true, version: '8.1.7', processingMode: 'one-key-at-a-time', localePolicy: 'cookie:<source-backed-key>=zh_CN', reachabilityDecision: 'runtime-proof-required', modelRole: 'configuration-suggestions-only',
  replayRequired: true, staticInvalidationRules: ['no-reference', 'code-unreferenced'], chineseUiGate: true,
  englishLocaleGenerationAccess: 'forbidden', projectLocalTempCleanup: true }));
await fs.rm(root, { recursive: true, force: true });
