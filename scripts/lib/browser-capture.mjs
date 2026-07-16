import { chromium } from 'playwright';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { absolute, canonicalPath, hash, isInside, requireInside } from './shared.mjs';

export function joinUrl(base, route, query = {}) {
  const normalized = route.startsWith('/') ? route : `/${route}`;
  const url = new URL(normalized, base.endsWith('/') ? base : `${base}/`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  return url.toString();
}

function globRegex(pattern) {
  const escaped = String(pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '::DOUBLE::').replace(/\*/g, '[^/]*').replace(/::DOUBLE::/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function requestMatchesMock(request, mock) {
  if (mock.method && request.method().toUpperCase() !== String(mock.method).toUpperCase()) return false;
  try { return globRegex(mock.url).test(request.url()); } catch { return false; }
}

export async function installStrictNetworkIsolation(page, mocks, config, blocked = []) {
  const baseOrigin = new URL(config.baseUrl).origin;
  if (typeof page.routeWebSocket === 'function') await page.routeWebSocket('**/*', socket => {
    blocked.push({ kind: 'websocket', url: socket.url() }); socket.close();
  });
  await page.route('**/*', async route => {
    const request = route.request(); const url = request.url(); const type = request.resourceType();
    if ((mocks ?? []).some(mock => requestMatchesMock(request, mock))) return route.fallback();
    let origin;
    try { origin = new URL(url).origin; } catch { return route.abort('blockedbyclient'); }
    if (origin !== baseOrigin) {
      blocked.push({ kind: 'external', method: request.method(), resourceType: type, url });
      return route.abort('blockedbyclient');
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method().toUpperCase())) {
      blocked.push({ kind: 'unmocked-write', method: request.method(), resourceType: type, url,
        postData: request.postData()?.slice(0, 1000) ?? null });
      return route.abort('blockedbyclient');
    }
    if (['xhr', 'fetch'].includes(type) && config.discovery.networkPolicy === 'mocked-api-only') {
      blocked.push({ kind: 'unmocked-api', method: request.method(), resourceType: type, url,
        postData: request.postData()?.slice(0, 1000) ?? null });
      return route.abort('blockedbyclient');
    }
    return route.fallback();
  });
  return blocked;
}

export async function runtimeStateFingerprint(page) {
  const value = await page.evaluate(() => {
    const visibleText = [...document.querySelectorAll('body *')].filter(element => {
      const style = getComputedStyle(element); const rect = element.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0 && element.children.length === 0;
    }).map(element => (element.innerText || element.getAttribute('aria-label') || element.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean).slice(0, 400).join('|');
    return { url: location.href, visibleText, dialogs: document.querySelectorAll('[role="dialog"],dialog,[aria-modal="true"]').length };
  });
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function waitForStableRuntimeState(page, settleMs = 150, timeoutMs = 3000) {
  const interval = Math.max(50, Number(settleMs) || 150);
  const deadline = Date.now() + Math.max(interval * 3, Number(timeoutMs) || 3000);
  let previous = null; let consecutive = 0; let current = null;
  while (Date.now() < deadline) {
    await page.waitForTimeout(interval);
    current = await runtimeStateFingerprint(page);
    if (current === previous) consecutive += 1;
    else consecutive = 1;
    if (consecutive >= 3) return current;
    previous = current;
  }
  return current ?? runtimeStateFingerprint(page);
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  return value;
}

function containsHan(value) { return /\p{Script=Han}/u.test(String(value ?? '')); }
function looksLikeChineseLocale(value) { return /(^|[-_])zh($|[-_])|chinese|中文|简体|繁体/i.test(String(value ?? '')); }

export function validateLocaleVerification(condition, label = '中文验证条件') {
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) throw new Error(`${label} 必须是对象`);
  if (Array.isArray(condition.all)) {
    if (!condition.all.length) throw new Error(`${label}.all 不能为空`);
    for (const [index, child] of condition.all.entries()) validateLocaleVerification(child, `${label}.all[${index}]`);
    return condition;
  }
  if (typeof condition.text === 'string' && condition.text.trim()) {
    if (!containsHan(condition.text)) throw new Error(`${label}.text 必须包含可见中文字符`);
    return condition;
  }
  if (typeof condition.selector === 'string' && condition.selector.trim()) {
    const attributeValid = condition.attribute && typeof condition.attribute.name === 'string' && condition.attribute.name
      && condition.attribute.value !== undefined;
    if (typeof condition.expectedText === 'string' && condition.expectedText.trim()) {
      if (!containsHan(condition.expectedText)) throw new Error(`${label}.expectedText 必须包含可见中文字符`);
      return condition;
    }
    if (attributeValid) {
      if (!looksLikeChineseLocale(condition.attribute.value)) throw new Error(`${label}.attribute.value 必须明确表示中文 locale`);
      return condition;
    }
    throw new Error(`${label} 使用 selector 时必须配置 expectedText 或 attribute.name/value`);
  }
  throw new Error(`${label} 必须使用可验证中文内容的 text、selector+expectedText、selector+attribute 或 all`);
}

export function validateChineseLocaleSetup(config) {
  const setup = config.browser?.localeSetup;
  if (!setup || typeof setup !== 'object' || !setup.method) throw new Error('截图前必须根据 i18n 初始化配置 browser.localeSetup，禁止依赖浏览器当前语言');
  if (setup.method !== 'cookie' || typeof setup.key !== 'string' || !setup.key.trim() || setup.value !== 'zh_CN') {
    throw new Error('正式任务固定要求 browser.localeSetup 使用有明确名称的 Cookie，且中文值为 zh_CN');
  }
  if (!Array.isArray(setup.sourceEvidence) || !setup.sourceEvidence.length) throw new Error('browser.localeSetup.sourceEvidence 必须记录 i18n 初始化中的中文设置依据');
  for (const evidence of setup.sourceEvidence) {
    if (!evidence || typeof evidence.file !== 'string' || !evidence.file || (!evidence.line && !evidence.expression)) {
      throw new Error('localeSetup.sourceEvidence 每项必须包含 file，并包含 line 或 expression');
    }
  }
  if (setup.verify) validateLocaleVerification(setup.verify, 'localeSetup.verify');
  return setup;
}

export function chineseLocaleFingerprint(config) {
  const setup = validateChineseLocaleSetup(config);
  return hash(JSON.stringify(stableValue({ policyVersion: 3, setup })));
}

export async function applyLocaleSetupBeforeNavigation(context, page, config) {
  const setup = validateChineseLocaleSetup(config);
  const options = setup.options ?? {};
  if (typeof options !== 'object' || Array.isArray(options)) throw new Error('localeSetup.cookie options 必须是对象');
  if ('name' in options || 'value' in options) throw new Error('localeSetup.cookie options 禁止覆盖 name 或 value');
  const cookie = { ...options, name: setup.key, value: setup.value };
  if (cookie.url && cookie.domain) throw new Error('localeSetup.cookie options 不能同时配置 url 和 domain');
  if (cookie.domain) {
    if (!cookie.path) cookie.path = '/';
  } else {
    cookie.url = new URL(cookie.path ?? '/', cookie.url ?? config.baseUrl).toString();
    delete cookie.path;
  }
  await context.addCookies([cookie]);
  const effective = (await context.cookies([config.baseUrl]))
    .find(item => item.name === setup.key && item.value === setup.value);
  if (!effective) {
    throw new Error(`中文语言 Cookie ${setup.key}=zh_CN 在首次导航前未生效；检查 domain、path、secure、sameSite 和 baseUrl`);
  }
  return { method: 'cookie', cookie: { name: effective.name, value: effective.value, domain: effective.domain, path: effective.path } };
}

export function localeContextOptions(setup) {
  return {};
}

export function localeQuery(setup) {
  return {};
}

async function locatorFor(page, spec, chinese) {
  if (spec.selector) return page.locator(spec.selector).nth(spec.occurrence ?? 0);
  return page.getByText(chinese, { exact: true }).nth(spec.occurrence ?? 0);
}

function normalizedText(value) { return String(value ?? '').replace(/\s+/g, ' ').trim(); }

export function matchesExpectedChinese(actualValue, expectedValue) {
  const actual = normalizedText(actualValue); const expected = normalizedText(expectedValue);
  if (!expected) return false;
  if (actual === expected) return true;
  const placeholderPattern = /\{\{[^}]+\}\}|\{[^}]+\}|%[sdif]|:[A-Za-z_$][\w$]*/;
  if (!placeholderPattern.test(expected)) return false;
  const segments = expected.split(/\{\{[^}]+\}\}|\{[^}]+\}|%[sdif]|:[A-Za-z_$][\w$]*/g)
    .map(normalizedText).filter(Boolean);
  return segments.length > 0 && segments.every(segment => actual.includes(segment));
}

export async function verifyChineseCondition(page, condition, label) {
  validateLocaleVerification(condition, label);
  if (Array.isArray(condition.all)) {
    for (const [index, child] of condition.all.entries()) await verifyChineseCondition(page, child, `${label}.all[${index}]`);
    return;
  }
  if (condition.text) {
    await page.getByText(condition.text, { exact: condition.exact ?? true }).nth(condition.occurrence ?? 0).waitFor({ state: 'visible' });
    return;
  }
  const locator = page.locator(condition.selector).nth(condition.occurrence ?? 0);
  await locator.waitFor({ state: 'visible' });
  if (condition.expectedText) {
    const actual = await locator.innerText();
    if (!matchesExpectedChinese(actual, condition.expectedText)) throw new Error(`${label} 失败：${condition.selector} 未显示预期中文 ${condition.expectedText}`);
  } else {
    const actual = await locator.getAttribute(condition.attribute.name);
    if (String(actual) !== String(condition.attribute.value)) throw new Error(`${label} 失败：${condition.selector} 的 ${condition.attribute.name}=${actual}，预期 ${condition.attribute.value}`);
  }
}

async function assertTargetChinese(locator, item, expected, textAttribute) {
  const actual = textAttribute === 'value' ? await locator.inputValue() : textAttribute ? await locator.getAttribute(textAttribute) : await locator.innerText();
  if (!matchesExpectedChinese(actual, expected)) throw new Error(`${item.keyPath}: 目标元素未显示中文词条；实际为 ${normalizedText(actual).slice(0, 120)}`);
}

async function waitForTargetChinese(page, locator, item, expected, textAttribute, timeoutMs) {
  const deadline = Date.now() + timeoutMs; let actual = '';
  while (Date.now() < deadline) {
    try {
      actual = textAttribute === 'value' ? await locator.inputValue() : textAttribute ? await locator.getAttribute(textAttribute) : await locator.innerText();
      if (matchesExpectedChinese(actual, expected)) return;
    } catch {}
    await page.waitForTimeout(50);
  }
  throw new Error(`${item.keyPath}: 等待目标中文词条超时；实际为 ${normalizedText(actual).slice(0, 120)}`);
}

export async function runActions(page, actions = []) {
  for (const action of actions) {
    const target = action.selector ? page.locator(action.selector).nth(action.occurrence ?? 0)
      : action.text ? page.getByText(action.text, { exact: true }).nth(action.occurrence ?? 0) : null;
    if (action.type === 'click') await target.click();
    else if (action.type === 'fill') await target.fill(String(action.value ?? ''));
    else if (action.type === 'select') await target.selectOption(String(action.value));
    else if (action.type === 'hover') await target.hover();
    else if (action.type === 'waitFor') await target.waitFor({ state: 'visible' });
    else if (action.type === 'wait') await page.waitForTimeout(Number(action.ms ?? 250));
    else if (action.type === 'press') await target.press(action.key);
    else throw new Error(`Unsupported action type: ${action.type}`);
  }
}

export async function setupMocks(page, mocks = [], config) {
  await page.unrouteAll({ behavior: 'wait' });
  const hits = new Map();
  for (const mock of mocks) {
    if (!mock.url) throw new Error('Mock 缺少 url');
    let body = mock.body;
    if (mock.bodyFile) {
      const bodyFile = await canonicalPath(absolute(config.tempDir, mock.bodyFile));
      const relative = path.relative(config.projectRoot, bodyFile);
      const inProject = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
      const inTemp = isInside(config.tempDir, bodyFile);
      if (inProject && !inTemp) throw new Error('Mock bodyFile 在项目内时只能位于 tempDir，禁止修改项目 fixture');
      requireInside(config.tempDir, bodyFile, 'Mock bodyFile');
      body = JSON.parse(await fs.readFile(bodyFile, 'utf8'));
    }
    await page.route(mock.url, async route => {
      if (mock.method && route.request().method().toUpperCase() !== String(mock.method).toUpperCase()) return route.fallback();
      const id = mock.id ?? `${mock.method ?? '*'} ${mock.url}`;
      const count = (hits.get(id) ?? 0) + 1; hits.set(id, count);
      const response = Array.isArray(mock.sequence) ? (mock.sequence[Math.min(count - 1, mock.sequence.length - 1)] ?? {}) : mock;
      if (Number(response.delayMs ?? mock.delayMs ?? 0) > 0) await new Promise(resolve => setTimeout(resolve, Number(response.delayMs ?? mock.delayMs)));
      if ((response.mode ?? mock.mode) === 'abort') return route.abort(response.errorCode ?? mock.errorCode ?? 'failed');
      const responseBody = response.body ?? body;
      await route.fulfill({ status: Number(response.status ?? mock.status ?? 200), contentType: response.contentType ?? mock.contentType ?? 'application/json',
        headers: response.headers ?? mock.headers, body: typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody ?? {}) });
    });
  }
  return hits;
}

export async function waitForReady(page, condition) {
  if (!condition) return;
  if (Array.isArray(condition.all)) {
    for (const child of condition.all) await waitForReady(page, child);
    return;
  }
  if (condition.selector) await page.locator(condition.selector).nth(condition.occurrence ?? 0).waitFor({ state: condition.state ?? 'visible' });
  else if (condition.text) await page.getByText(condition.text, { exact: condition.exact ?? true }).nth(condition.occurrence ?? 0).waitFor({ state: 'visible' });
  else if (condition.ms !== undefined) await page.waitForTimeout(Number(condition.ms));
}

export function assertMockHits(mocks, hits) {
  for (const mock of mocks) {
    if (!mock.expectedHits) continue;
    const id = mock.id ?? `${mock.method ?? '*'} ${mock.url}`;
    const count = hits.get(id) ?? 0;
    const min = Number(mock.expectedHits.min ?? 0); const max = mock.expectedHits.max === undefined ? Infinity : Number(mock.expectedHits.max);
    if (count < min || count > max) throw new Error(`Mock ${id} 命中 ${count} 次，期望 ${min}-${Number.isFinite(max) ? max : '∞'} 次`);
  }
}

async function addOverlay(locator, keyPath) {
  await locator.evaluate((element, key) => {
    document.getElementById('__ui_translation_overlay__')?.remove();
    const overlay = document.createElement('div');
    overlay.id = '__ui_translation_overlay__'; overlay.dataset.keyPath = key;
    Object.assign(overlay.style, { position: 'absolute', inset: '0', pointerEvents: 'none', zIndex: '2147483647' });
    const range = document.createRange(); range.selectNodeContents(element);
    const rects = [...range.getClientRects()];
    const boxes = rects.length ? rects : [element.getBoundingClientRect()];
    for (const rect of boxes) {
      if (!rect.width || !rect.height) continue;
      const box = document.createElement('div');
      Object.assign(box.style, {
        position: 'absolute', left: `${rect.left + scrollX - 4}px`, top: `${rect.top + scrollY - 4}px`,
        width: `${rect.width + 8}px`, height: `${rect.height + 8}px`, boxSizing: 'border-box',
        background: 'rgba(255,215,0,.30)', border: '4px solid #ff3b30', borderRadius: '5px',
        boxShadow: '0 0 0 2px rgba(255,255,255,.95)'
      });
      overlay.appendChild(box);
    }
    document.documentElement.appendChild(overlay);
  }, keyPath);
}

export async function captureAll(config, ready) {
  chineseLocaleFingerprint(config);
  await fs.mkdir(config.screenshotDir, { recursive: true });
  const launchOptions = { headless: config.browser.headless };
  if (config.browser.executablePath) launchOptions.executablePath = config.browser.executablePath;
  else if (config.browser.channel) launchOptions.channel = config.browser.channel;
  let browser;
  try { browser = await chromium.launch(launchOptions); }
  catch (error) {
    const source = config.browser.executablePath ? `browser.executablePath=${config.browser.executablePath}`
      : config.browser.channel ? `browser.channel=${config.browser.channel}` : 'Playwright bundled Chromium';
    throw new Error(`Unable to launch ${source}. Configure an installed Chrome/Edge channel or executablePath; install Chromium only when neither is used. ${error.message}`);
  }
  const output = new Map();
  try {
    const groups = new Map();
    for (const item of ready) {
      const override = item.override ?? {};
      const signature = item.scenarioId ?? JSON.stringify({ route: item.route, mocks: override.mocks ?? [], actions: override.actions ?? [], readyWhen: override.readyWhen ?? null });
      if (!groups.has(signature)) groups.set(signature, []);
      groups.get(signature).push(item);
    }
    for (const items of groups.values()) {
      const context = await browser.newContext({ viewport: config.browser.viewport, storageState: config.browser.storageState,
        serviceWorkers: 'block', ignoreHTTPSErrors: config.browser.ignoreHTTPSErrors, ...localeContextOptions(config.browser.localeSetup) });
      context.setDefaultTimeout(config.browser.timeoutMs); const page = await context.newPage(); const blockedRequests = [];
      try {
        // 每个场景都从干净上下文开始，且必须在任何业务导航前完成语言设置。
        await applyLocaleSetupBeforeNavigation(context, page, config);
        const first = items[0]; const common = first.override ?? {};
        const url = joinUrl(config.baseUrl, first.route, localeQuery(config.browser.localeSetup));
        const mockHits = await setupMocks(page, common.mocks, config);
        await installStrictNetworkIsolation(page, common.mocks, config, blockedRequests);
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: config.browser.timeoutMs });
        await page.waitForLoadState('networkidle', { timeout: Math.min(config.browser.timeoutMs, 5000) }).catch(() => {});
        if (/login|signin|auth/i.test(new URL(page.url()).pathname) && !/login|signin|auth/i.test(new URL(url).pathname)) {
          throw new Error(`${first.keyPath}: redirected to login; configure browser.storageState`);
        }
        await runActions(page, common.actions);
        await waitForReady(page, common.readyWhen);
        const localeVerification = common.localeVerification ?? config.browser.localeSetup.verify;
        if (!localeVerification) throw new Error(`${first.keyPath}: 场景缺少 localeVerification，禁止生成未确认中文的截图`);
        await verifyChineseCondition(page, localeVerification, `${first.keyPath} 中文界面验证`);
        assertMockHits(common.mocks ?? [], mockHits);
        for (const item of items) {
          const override = item.override ?? {};
          const expectedChinese = override.expectedChineseText ?? item.chinese;
          const locator = await locatorFor(page, override, expectedChinese);
          await locator.waitFor({ state: 'visible' });
          await waitForTargetChinese(page, locator, item, expectedChinese, override.textAttribute, config.browser.timeoutMs);
        }
        const replayStateFingerprint = await waitForStableRuntimeState(page, config.discovery.settleMs); const replayObservedUrl = page.url();
        for (const item of items) {
          if (item.runtimeProof && (item.runtimeProof.stateFingerprint !== replayStateFingerprint || item.runtimeProof.observedUrl !== replayObservedUrl)) {
            throw new Error(`${item.keyPath}: 确定性重放状态与运行时发现证明不一致`);
          }
          const override = item.override ?? {};
          const expectedChinese = override.expectedChineseText ?? item.chinese;
          const locator = await locatorFor(page, override, expectedChinese);
          await locator.waitFor({ state: 'visible' });
          const count = await (override.selector ? page.locator(override.selector) : page.getByText(expectedChinese, { exact: true })).count();
          if (count === 0) throw new Error(`${item.keyPath}: rendered text not found on ${page.url()}`);
          if (!override.selector && override.occurrence === undefined && count > 1) throw new Error(`${item.keyPath}: ${count} exact text matches; set selector or occurrence`);
          await assertTargetChinese(locator, item, expectedChinese, override.textAttribute);
          await locator.scrollIntoViewIfNeeded(); await addOverlay(locator, item.keyPath); await page.waitForTimeout(100);
          const file = item.screenshotFile ?? path.join(config.screenshotDir, `${hash(item.keyPath)}.png`);
          await page.screenshot({ path: file, fullPage: true });
          output.set(item.keyPath, { screenshot: file, captureMode: 'fresh-runtime-replay',
            replayEvidence: { stateFingerprint: replayStateFingerprint, observedUrl: replayObservedUrl,
              networkPolicy: config.discovery.networkPolicy, blockedRequests } });
        }
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  return output;
}
