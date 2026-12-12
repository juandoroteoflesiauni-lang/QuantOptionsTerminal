import { checkInstrumentSearch } from './check_instrument_search_playwright.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dist = fileURLToPath(new URL('../web/dist/', import.meta.url));
const oracle = fileURLToPath(new URL('./gen_chart_first_shell_fixture.py', import.meta.url));
const recorded = await readFile(new URL('../fixtures/chart_first_shell_reference.json', import.meta.url));
assert.deepEqual(execFileSync('python', [oracle, '--stdout']), recorded, 'Python fixture must regenerate byte-for-byte');
const reference = JSON.parse(recorded.toString('utf8'));

const modulePath = process.argv[2];
const screenshotPath = process.argv[3];
assert.ok(modulePath && screenshotPath, 'Usage: node tools/check_chart_first_playwright.mjs <Playwright index.mjs> <screenshot directory>');
const { chromium } = await import(pathToFileURL(resolve(modulePath)).href);
await mkdir(screenshotPath, { recursive: true });
const appUrl = 'http://qot-offline.test/';
const origin = new URL(appUrl).origin;
const mime = { js: 'text/javascript', css: 'text/css', png: 'image/png', html: 'text/html' };
const terminalFrames = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1D': 86400, '1W': 604800 };

function mockApi(url, empty) {
  const { pathname, searchParams } = url;
  const asOfUtcSec = reference.asOfUtcSec;
  const timeframe = searchParams.get('timeframe') ?? '1D';
  const barSeconds = terminalFrames[timeframe];
  const symbol = searchParams.get('symbol') ?? 'GGAL';
  const bars = empty ? [] : barSeconds >= 86400 ? reference.daily : reference.intraday;
  if (pathname === '/api/health') return { ok: true, warmupStatus: 'READY' };
  if (pathname === '/api/ar/stock') return {
    asOfUtcSec, symbol, feedStatus: empty ? 'NO_DATA' : 'DIFERIDO_20M', assetType: 'STOCK',
    historicalBars: bars, stock: null, bond: null, providerErrors: [],
    realizedVol20d: null, realizedVol60d: null, realizedVolUsd20d: null, rsi14: null,
    sma50: null, sma200: null, ema21: null, mtfRegime: 'NO_DATA', relatedOptionsCount: 0,
  };
  if (pathname === '/api/bars') return {
    asOfUtcSec, symbol, timeframe, barSeconds, rthOnly: false,
    status: empty ? 'PARTIAL' : 'OK', visibleStartIndex: 0,
    bars, formingBar: null,
    overlays: { ema21: [], sma50: [], sma200: [], hma55: [], sessionVwap: [], avwap: [], sessionVwapSupported: false },
    subPanes: { rsi14: [], sessionCvd: [], deltaMode: null },
  };
  if (pathname === '/api/options/underlyings') return { status: 'OK', asOfUtcSec, underlyings: [] };
  if (pathname === '/api/system/feeds-health' && !empty) return {
    asOfUtcSec, status: 'OK', providers: [],
    summary: { totalProviders: 0, configuredCount: 0, activeCount: 0, degradedCount: 0, notConfiguredCount: 0, armedOutOfSessionCount: 0 },
  };
  return null;
}

async function near(locator, axis, expected, label) {
  const metrics = await locator.boundingBox();
  assert.ok(metrics, label + ' must be visible');
  assert.ok(Math.abs(metrics[axis] - expected) <= 1, label + ': expected ' + expected + ', got ' + metrics[axis]);
}

async function assertImmersive(page, label) {
  const { width, height } = page.viewportSize();
  assert.equal(await page.locator('.qot-market-header').count(), 0, label + ' has no market header');
  assert.deepEqual(await page.locator('.qot-chart-plot').boundingBox(), { x: 0, y: 0, width, height }, label);
}

async function openNavigation(page) {
  await page.getByRole('button', { name: 'Mostrar navegación', exact: true }).click();
  await page.locator('#qot-navigation[open] .qot-main-nav').waitFor();
  await assertImmersive(page, 'Navigation overlays plot');
}

async function goHome(page) {
  await openNavigation(page);
  await page.locator('.qot-main-nav').getByRole('button', { name: 'Inicio', exact: true }).click();
  await page.locator('.qot-market-header').waitFor();
}

async function openTools(page) {
  await page.getByRole('button', { name: 'Herramientas del gráfico' }).click();
  await page.locator('.qot-toolbar').waitFor();
  await assertImmersive(page, 'Tools overlay plot');
}

async function openWorkspace(browser, viewport, empty) {
  const { width, height, deviceScaleFactor } = viewport;
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor, reducedMotion: 'reduce',
    offline: true, serviceWorkers: 'block',
  });
  await context.addInitScript(() => {
    // The page uses its own offline fallback path. A worker cannot establish a transport.
    Object.defineProperty(window, 'Worker', { configurable: true, value: undefined });
  });
  const requests = [];
  await context.routeWebSocket('**/*', (socket) => {
    socket.close({ code: 1000, reason: 'Offline fixture' });
  });
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort('internetdisconnected');
    if (url.pathname.startsWith('/api/')) {
      requests.push(url.pathname);
      const json = mockApi(url, empty);
      return json === null ? route.fulfill({ status: 503, json: { error: 'OFFLINE' } }) : route.fulfill({ json });
    }
    const path = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!/^(index\.html|favicon\.png|assets\/[\w.-]+)$/.test(path)) return route.abort('blockedbyclient');
    const extension = path.split('.').at(-1);
    return route.fulfill({ body: await readFile(join(dist, path)), contentType: mime[extension] });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(appUrl);
  const startupPlot = page.locator('.qot-chart-plot');
  await startupPlot.locator('canvas').first().waitFor();
  assert.deepEqual(await startupPlot.boundingBox(), { x: 0, y: 0, width, height }, 'Chart fills viewport on launch');
  if (!empty && width === 1440) {
    await page.locator('.qot-chart-empty').waitFor({ state: 'hidden' });
    await page.screenshot({ path: join(screenshotPath, 'inicio.png') });
  }
  if (empty) {
    await page.keyboard.press('[');
    await page.locator('.qot-main-nav[data-collapsed="false"]').waitFor();
    await page.keyboard.press('[');
    await page.locator('#qot-navigation').waitFor({ state: 'hidden' });
  }
  await openNavigation(page);
  await page.getByRole('button', { name: 'Detalle de acción', exact: true }).click();
  await page.getByRole('region', { name: 'Gráfico de precios' }).waitFor();
  await assertImmersive(page, 'Detail from navigation');
  await page.locator('.qot-chart-plot canvas').first().waitFor();
  if (empty) await page.locator('.qot-chart-empty').waitFor();
  else {
    await page.waitForFunction((time) => document.querySelector('.qot-summary')?.textContent?.includes(time), reference.marketTime);
    await page.locator('.qot-chart-empty').waitFor({ state: 'hidden' });
  }
  assert.ok(requests.includes('/api/ar/stock'), 'stock request was served from the offline fixture');
  return { context, page, errors };
}

async function checkTheme(page) {
  const toggle = page.getByRole('button', { name: 'Alternar tema claro u oscuro' });
  const canvas = page.locator('.qot-chart-plot canvas').first();
  await canvas.evaluate((element) => element.setAttribute('data-preserved-canvas', 'true'));
  await openTools(page);
  await toggle.click();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await page.waitForFunction(() => {
    const canvases = [...document.querySelectorAll('.qot-chart-plot canvas')];
    return canvases.some((element) => {
      const rgba = element.getContext('2d')?.getImageData(4, 4, 1, 1).data;
      return rgba?.[0] === 245 && rgba[1] === 248 && rgba[2] === 252;
    });
  });
  assert.equal(await canvas.getAttribute('data-preserved-canvas'), 'true');
}

async function checkContrast(page) {
  const contrast = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    const luminance = (key) => {
      const color = style.getPropertyValue('--qot-' + key).trim().slice(1);
      const hex = color.length === 3 ? [...color].map((n) => n + n).join('') : color;
      const channels = [0, 2, 4].map((i) => {
        const value = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
        return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
      });
      return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
    };
    const minimum = (colors) => Math.min(...colors.flatMap((color) =>
      ['bg', 'panel', 'raised'].map((bg) => {
        const pair = [luminance(color), luminance(bg)].sort((a, b) => b - a);
        return (pair[0] + .05) / (pair[1] + .05);
      })));
    return [
      minimum(['fg', 'muted', 'accent', 'price-up', 'price-down', 'gamma-pos', 'gamma-neg', 'vrp-elevated', 'vrp-compressed', 'risk-limit', 'alert', 'stale', 'missing']),
      minimum(['focus', 'control-border']),
    ];
  });
  assert.ok(contrast[0] >= 4.5 && contrast[1] >= 3, 'Text/focus contrast minimums: ' + contrast.join(', '));
  return contrast.map((n) => n.toFixed(2)).join(' / ');
}

async function checkDrawer(page) {
  const trigger = page.getByRole('button', { name: 'Salud de feeds', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Salud de feeds' });
  await dialog.waitFor();
  const close = dialog.getByRole('button', { name: 'Cerrar salud de feeds' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Cerrar salud de feeds');
  for (const key of ['Tab', 'Tab', 'Shift+Tab']) {
    await page.keyboard.press(key);
    assert.ok(await page.evaluate(() => {
      const active = document.activeElement;
      return active === document.body || Boolean(active?.closest('.qot-feeds-dialog[open]'));
    }), 'Tab focus cannot enter the application behind a modal');
  }
  await close.focus();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await trigger.evaluate((element) => element === document.activeElement), true);
}

async function checkDarkTheme(browser) {
  const generator = fileURLToPath(new URL('./gen_dark_theme_fixture.py', import.meta.url));
  const bytes = await readFile(new URL('../fixtures/dark_theme_reference.json', import.meta.url));
  assert.deepEqual(execFileSync('python', [generator, '--stdout']), bytes);
  const { css, plot, revealMs } = JSON.parse(bytes.toString('utf8'));
  const { context, page, errors } = await openWorkspace(browser, reference.viewports[1], false);
  try {
    const color = (locator, property = 'backgroundColor') =>
      locator.evaluate((element, key) => getComputedStyle(element)[key], property);
    const snapshot = (name) => page.screenshot({ path: join(screenshotPath, name + '.png'), animations: 'disabled' });
    const nav = page.locator('.qot-main-nav');
    await openNavigation(page);
    assert.equal(await color(nav), css.panel);
    assert.equal(await color(nav.locator('[aria-current="page"]')), css.navSelection);
    await page.keyboard.press('Escape');
    await openTools(page);
    assert.equal(await color(page.locator('.qot-toolbar')), css.base);
    const active = page.locator('.qot-timeframes [aria-pressed="true"]');
    await active.hover();
    assert.equal(await color(active), css.selected);
    assert.equal(await color(active, 'color'), css.selectedInk);

    // Inspect actual opaque pixels, independently of the CSS passed to the chart.
    const counts = await page.locator('.qot-chart-plot canvas').evaluateAll((layers, expected) => {
      const result = {};
      for (const [name, [r, g, b]] of Object.entries(expected)) {
        result[name] = 0;
        for (const canvas of layers) {
          if (!canvas.width || !canvas.height) continue;
          const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i] === r && pixels[i + 1] === g && pixels[i + 2] === b && pixels[i + 3] === 255) result[name]++;
          }
        }
      }
      return result;
    }, plot);
    assert.ok(counts.background > 10000 && counts.up > 100 && counts.down > 100, JSON.stringify(counts));
    await active.press('Tab');
    const focus = page.locator('.qot-timeframes :focus-visible');
    assert.equal(await color(focus, 'outlineStyle'), 'solid');
    assert.equal(await color(focus, 'outlineColor'), css.selected);
    const menu = page.getByRole('button', { name: /^Medias \d+$/ });
    await menu.click();
    assert.equal(await color(menu), css.selected);
    assert.equal(await color(menu.locator('span').first(), 'color'), css.selectedInk);
    await snapshot('menu');
    await page.keyboard.press('Escape');
    const toggle = page.getByRole('button', { name: 'Volatilidad DR-1 (C)', exact: true });
    await toggle.click();
    const panel = page.locator('#qot-right-dock');
    assert.equal(await color(panel), css.panel);
    assert.equal(await color(panel, 'animationName'), 'none');
    await snapshot('panel');
    await page.keyboard.press('Escape');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await toggle.click();
    assert.equal(await color(panel, 'animationName'), 'qot-reveal');
    assert.equal(await color(panel, 'animationDuration'), revealMs / 1000 + 's');
    await page.keyboard.press('Escape');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: 'Pantalla completa', exact: true }).click();
    await page.waitForFunction(() => document.fullscreenElement !== null);
    await snapshot('fullscreen');
    await page.getByRole('button', { name: 'Salir de pantalla completa' }).click();
    await page.waitForFunction(() => document.fullscreenElement === null);

    await goHome(page);
    await page.getByRole('button', { name: 'Expandir navegación', exact: true }).click();
    assert.equal(await color(page.locator('.qot-module-panel').first()), css.panel);
    await snapshot('home');
    await nav.getByRole('button', { name: 'Opciones', exact: true }).click();
    const options = page.locator('[data-qot-module-ready="opciones"]');
    assert.equal(await color(options.locator('.qot-module-panel').first()), css.panel);
    assert.equal(await color(options.locator('button.qot-selected').first()), css.selected);
    await snapshot('options');
    await nav.getByRole('button', { name: 'Monitor de mercados', exact: true }).click();
    const monitor = page.locator('[data-qot-module-ready="monitoreo"]');
    assert.equal(await color(monitor.locator('.qc-card').first()), css.panel);
    await snapshot('monitor');
    assert.deepEqual(errors, [], 'Theme page errors');
    console.log('Dark theme | exact Canvas colors, selections, reduced motion, Home, Options and Monitor | OK');
  } finally {
    await context.close();
  }
}

async function checkMarketNavigation(browser) {
  const { context, page, errors } = await openWorkspace(browser, reference.viewports[1], false);
  try {
    const header = page.locator('.qot-market-header');
    const nav = page.locator('.qot-main-nav');
    await goHome(page);
    const clock = header.getByRole('button', { name: 'Salud de feeds' });
    const times = JSON.parse(await readFile(new URL('../fixtures/market_time_reference.json', import.meta.url), 'utf8'));
    const tones = { PRE_MARKET: '--qot-alert', RTH: '--qot-price-up', AFTER_HOURS: '--qot-gamma-pos', CLOSED: '--qot-muted' };
    for (const [phase, token] of Object.entries(tones)) {
      const sample = times.find((row) => row.phase === phase);
      await page.clock.setFixedTime(new Date(sample.utc * 1000));
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      const label = 'NYSE · ' + sample.time.slice(0, 5) + ' ET';
      await page.waitForFunction(({ phase, label }) => {
        const chip = document.querySelector('.qot-market-header [data-session-tone]');
        return chip?.dataset.sessionTone === phase && chip.textContent.trim() === label;
      }, { phase, label }, { timeout: 5000 });
      assert.equal(await clock.evaluate((el, token) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(' + token + ')';
        el.appendChild(probe);
        const matches = getComputedStyle(probe).color === getComputedStyle(el).color;
        probe.remove();
        return matches;
      }, token), true, phase + ' color');
      await nav.getByRole('button', { name: 'Detalle de acción', exact: true }).click();
      await page.waitForFunction(time => document.querySelector('.qot-summary')?.textContent.includes(time), reference.marketTime);
      await assertImmersive(page, 'Quote time independent of NYSE clock');
      assert.ok((await page.locator('.qot-summary').innerText()).includes(reference.marketTime), 'Quote time independent of NYSE clock');
      await goHome(page);
    }
    assert.doesNotMatch(await header.innerText(), /ticks\/s|Feeds:|Tiempo real|NYSE \/ BYMA|\bWS\b/);
    await header.getByRole('button', { name: 'Expandir navegación' }).click();
    assert.doesNotMatch(await nav.innerText(), /Posiciones|Espacios|Plan Quant Pro|Configuración/);
    assert.equal(await page.getByText('Densidad:', { exact: true }).count(), 0);
    await page.screenshot({ path: join(screenshotPath, 'navegacion.png'), animations: 'disabled' });

    const checkDestination = async (control, market, symbol) => {
      const requested = page.waitForRequest((req) => {
        const url = new URL(req.url());
        return url.pathname === '/api/bars' && url.searchParams.get('symbol') === symbol && url.searchParams.get('market') === market;
      }, { timeout: 10000 });
      await Promise.all([requested, control.click({ timeout: 8000 })]);
      await page.locator('.qot-summary-symbol').filter({ hasText: symbol }).waitFor();
      await assertImmersive(page, market + ':' + symbol);
      assert.equal((await page.locator('.qot-summary-symbol').innerText()).trim(), symbol);
      assert.equal(await page.getByText('Ticket de Orden Simulada', { exact: true }).count(), 0);
    };
    await checkDestination(header.locator('[data-symbol-key="US:SPY"]').first(), 'US', 'SPY');
    await openNavigation(page);
    await nav.getByRole('button', { name: 'Mercado EE.UU.', exact: true }).click();
    await checkDestination(page.locator('[data-qot-module-ready="eeuu"] [data-id="NVDA"]').first(), 'US', 'NVDA');
    await openNavigation(page);
    await nav.getByRole('button', { name: 'CEDEARs', exact: true }).click();
    await checkDestination(page.locator('[data-detail="AR:NVDA"]').first(), 'AR', 'NVDA');
    await openNavigation(page);
    await nav.getByRole('button', { name: 'Acciones', exact: true }).click();
    await checkDestination(page.locator('[data-qot-module-ready="monitoreo"] [data-id="YPFD"]').first(), 'AR', 'YPFD');
    await openNavigation(page);
    await nav.getByRole('button', { name: 'Opciones', exact: true }).click();
    await page.getByRole('button', { name: 'Ver gráfico de AR:GGAL', exact: true }).click();
    await page.locator('.qot-summary-symbol').filter({ hasText: 'GGAL' }).waitFor();
    assert.equal(await page.getByText('Ticket de Orden Simulada', { exact: true }).count(), 0);
    for (const market of ['US', 'AR']) {
      await goHome(page);
      await header.getByRole('button', { name: 'Centro de alertas' }).click();
      const symbol = page.getByLabel('Ticker de la alerta');
      const create = page.getByRole('button', { name: 'Crear Alerta' });
      await symbol.fill(' ');
      assert.ok(await create.isDisabled());
      await page.getByLabel('Mercado de la alerta').selectOption(market);
      await symbol.fill('aapl');
      await create.click();
      await checkDestination(page.getByRole('button', { name: market + ':AAPL', exact: true }), market, 'AAPL');
    }
    await page.keyboard.press('n');
    await page.getByText('Ticket de Orden Simulada', { exact: true }).waitFor();
    assert.deepEqual(errors, [], 'Navigation page errors');
    console.log('NYSE clock and quote time | AR/US instrument routing, CEDEAR, explicit ticket | OK');
  } finally {
    await context.close();
  }
}

const browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
try {
  console.log('Playwright offline, Chromium ' + browser.version());
  for (const viewport of reference.viewports) {
    const { context, page, errors } = await openWorkspace(browser, viewport, false);
    const id = viewport.width + 'x' + viewport.height + (viewport.deviceScaleFactor === 2 ? '-dpr2' : '');
    try {
      await assertImmersive(page, id);
      assert.equal(await page.locator('.qot-main-nav').isVisible(), false, id + ' no permanent rail');
      await near(page.locator('.qot-chart-plot'), 'width', viewport.chartWidth, id + ' chart');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, id + ' viewport overflow');
      const body = await page.locator('.qot-chart-plot').boundingBox();
      assert.ok(body.height >= 100, id + ' chart height');
      await page.screenshot({ path: join(screenshotPath, id + '-dark.png'), animations: 'disabled' });
      const dark = await checkContrast(page);
      const plot = page.locator('.qot-chart-plot');
      await near(plot, 'height', viewport.chartHeight, id + ' chart height');
      const assertUnchanged = async (label) => {
        await near(plot, 'width', viewport.chartWidth, label + ' width');
        await near(plot, 'height', viewport.chartHeight, label + ' height');
      };
      const deck = page.getByRole('region', { name: 'Panel inferior de ejecución' });
      const deckButton = deck.getByRole('button', { name: 'Ejecución y liquidez' });
      assert.equal(await deckButton.getAttribute('aria-expanded'), 'false');
      await deckButton.click();
      const slider = deck.getByRole('slider', { name: 'Altura del panel' });
      const originalDeck = await deck.boundingBox();
      await slider.press('ArrowRight');
      assert.ok((await deck.boundingBox()).height >= originalDeck.height, 'Deck resizes within the viewport');
      await assertUnchanged('execution overlay');
      await page.keyboard.press('Escape');
      assert.equal(await deckButton.getAttribute('aria-expanded'), 'false');
      const rightPanel = page.getByRole('button', { name: 'Volatilidad DR-1 (C)', exact: true });
      await rightPanel.click();
      await page.locator('#qot-right-dock').waitFor();
      await assertUnchanged('context overlay');
      await page.getByRole('button', { name: 'Mantener placa abierta' }).click();
      await assertUnchanged('retained context overlay');
      await page.keyboard.press('Escape');
      await page.locator('#qot-right-dock').waitFor({ state: 'hidden' });
      const indicators = page.getByRole('button', { name: /Indicadores/ });
      await indicators.click();
      assert.equal(await indicators.getAttribute('aria-expanded'), 'true');
      await assertUnchanged('indicator overlay');
      await page.keyboard.press('Escape');
      assert.equal(await indicators.getAttribute('aria-expanded'), 'false');
      await openTools(page);
      const themeButton = page.getByRole('button', { name: 'Alternar tema claro u oscuro' });
      const themeBox = await themeButton.boundingBox();
      assert.ok(themeBox && themeBox.x + themeBox.width <= viewport.width, 'The theme control is reachable at ' + id);
      if (viewport.width < 1120) {
        const layers = page.getByRole('button', { name: /^Medias \d+$/ });
        await layers.click();
        assert.equal(await layers.getAttribute('aria-expanded'), 'true');
        await page.keyboard.press('Escape');
        assert.equal(await layers.getAttribute('aria-expanded'), 'false');
      }
      await page.keyboard.press('Escape');
      if (viewport.width === 1440 || viewport.deviceScaleFactor === 2) {
        await goHome(page);
        await checkDrawer(page);
        await page.getByRole('button', { name: 'Detalle de acción', exact: true }).click();
        await plot.locator('canvas').first().waitFor();
        await page.locator('.qot-chart-empty').waitFor({ state: 'hidden' });
        await assertImmersive(page, 'Return from feeds');
      }
      if (viewport.width === 1440) {
        await page.getByRole('button', { name: 'Pantalla completa', exact: true }).click();
        await page.waitForFunction(() => document.fullscreenElement?.classList.contains('qot-workspace'));
        const [screenWidth, screenHeight] = await page.evaluate(() => [innerWidth, innerHeight]);
        await near(plot, 'width', screenWidth, 'fullscreen chart width');
        await near(plot, 'height', screenHeight, 'fullscreen chart height');
        await deckButton.click();
        await near(plot, 'width', screenWidth, 'fullscreen chart width with execution open');
        await near(plot, 'height', screenHeight, 'fullscreen chart height with execution open');
        await page.screenshot({ path: join(screenshotPath, 'fullscreen-with-plates.png'), animations: 'disabled' });
        await deckButton.click();
        await page.getByRole('button', { name: 'Salir de pantalla completa' }).click();
        await page.waitForFunction(() => document.fullscreenElement === null);
        await assertUnchanged('exit fullscreen');
        const candles = await page.locator('.qot-chart-plot canvas').evaluateAll((elements) =>
          elements.some((element) => {
            const pixels = element.getContext('2d')?.getImageData(0, 0, element.width, element.height).data;
            if (!pixels) return false;
            for (let i = 0; i < pixels.length; i += 4) {
              if (pixels[i] === 52 && pixels[i + 1] === 199 && pixels[i + 2] === 88) return true;
            }
            return false;
          }));
        assert.equal(candles, true, 'Canvas must contain a candle in the palette color');
        await checkTheme(page);
        const light = await checkContrast(page);
        await page.screenshot({ path: join(screenshotPath, id + '-light.png'), animations: 'disabled' });
        console.log('Light theme text/control contrast: ' + light);
      }
      assert.deepEqual(errors, [], id + ' page errors');
      console.log(id + ' | chart ' + viewport.chartWidth + ' px | contrast text/control ' + dark + ' | OK');
    } finally {
      await context.close();
    }
  }

  const { context, page, errors } = await openWorkspace(browser, reference.viewports[1], true);
  try {
    assert.match(await page.locator('.qot-summary-price').innerText(), /^\s*—\s*$/);
    await goHome(page);
    await page.getByRole('button', { name: 'Salud de feeds', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Salud de feeds' });
    await dialog.getByRole('status').filter({ hasText: 'Telemetría no disponible' }).waitFor();
    await page.screenshot({ path: join(screenshotPath, '1440x900-no-data.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, [], 'No-data page errors');
    await page.getByRole('button', { name: 'Detalle de acción', exact: true }).click();
    await page.locator('.qot-chart-empty').waitFor();
    await assertImmersive(page, 'Missing quotes');
    const missing = page.locator('.qot-summary-price');
    assert.equal(await missing.getAttribute('data-available'), 'false');
    assert.equal(await missing.evaluate((element) =>
      getComputedStyle(element).color === getComputedStyle(element.parentElement).color), true);
    console.log('No-data chart and feed error, Escape and focus restoration | OK');
  } finally {
    await context.close();
  }
  await checkDarkTheme(browser);
  await checkMarketNavigation(browser);
  await checkInstrumentSearch(browser, openWorkspace, reference.viewports[1], screenshotPath);
} finally {
  await browser.close();
}
