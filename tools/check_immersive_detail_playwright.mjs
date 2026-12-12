import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkInstrumentSearch } from './check_instrument_search_playwright.mjs';

const fixture = async name => JSON.parse(await readFile(new URL('../fixtures/' + name + '.json', import.meta.url), 'utf8'));
const chart = await fixture('chart_first_shell_reference');
const indicators = await fixture('stock_detail_indicators');
const legend = await fixture('chart_legend');
const theme = await fixture('dark_theme_reference');
const search = await fixture('instrument_search_ui');
const remote = indicators.cases.find(c => c.id === 'premium' && c.expected.status === 'Disponible');
const { asOfUtcSec } = chart;
const web = fileURLToPath(new URL('../web/dist/', import.meta.url));
const local = 'http://qot-offline.test';
const { chromium } = await import(pathToFileURL(resolve(process.argv[2])).href);
const output = process.argv[3];
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const take = (page, name) => page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });

async function openWorkspace(browser, { width, height, deviceScaleFactor }, empty = false, withSurface = false) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor,
    offline: true, reducedMotion: 'reduce', serviceWorkers: 'block' });
  await context.addInitScript(() => Object.defineProperty(window, 'Worker', { value: undefined, configurable: true }));
  await context.routeWebSocket('**/*', socket => socket.close({ code: 1000, reason: 'Offline' }));
  const calls = [], errors = [];
  let surfaceLoaded = false;
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== local) return route.abort('internetdisconnected');
    const path = url.pathname;
    const params = url.searchParams;
    const symbol = params.get('symbol');
    if (!path.startsWith('/api/')) {
      const file = path === '/' ? 'index.html' : path.slice(1);
      if (!/^(index\.html|favicon\.png|assets\/[\w.-]+)$/.test(file)) return route.abort();
      const mime = { js: 'text/javascript', css: 'text/css', html: 'text/html', png: 'image/png' };
      return route.fulfill({ body: await readFile(join(web, file)), contentType: mime[file.split('.').at(-1)] });
    }
    calls.push(url);
    const reply = json => route.fulfill({ json });
    const bars = empty ? [] : chart.daily;
    if (path === '/api/health') return reply({ ok: true, warmupStatus: 'READY' });
    if (path === '/api/options/underlyings') return reply(withSurface ? search.universe : { status: 'OK', asOfUtcSec, underlyings: [] });
    if (path === '/api/ar/stock') return reply({ symbol, asOfUtcSec, feedStatus: empty ? 'NO_DATA' : 'DIFERIDO_20M',
      historicalBars: bars, stock: null, bond: null, assetType: 'STOCK', providerErrors: [], relatedOptionsCount: 0 });
    if (path === '/api/bars') return reply({ ...search.spyDaily, asOfUtcSec, symbol, timeframe: params.get('timeframe'), bars });
    if (withSurface && path === '/api/us/vol-surface') {
      if (symbol === 'SPY') surfaceLoaded = true;
      return reply({ symbol, status: 'OK', asOfUtcSec, cacheState: 'MISS', stale: false,
        surface: { status: 'OPERATIONAL', ticker: symbol, source: 'ORATS_DELAYED_CORE', iv30d: 0.21 } });
    }
    if (withSurface && path === '/api/snapshot' && symbol === 'SPY' && params.get('prefetch') === '0') {
      return reply({ symbol, asOfUtcSec, feedMode: 'EOD_CIERRE', marketContext: { unifiedQuotes: [] },
        dr1VolatilityContext: surfaceLoaded ? remote.input.dr1 : null });
    }
    return route.fulfill({ status: 503, json: { error: 'OFFLINE' } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(local);
  await page.locator('.qot-chart-plot canvas').first().waitFor();
  await page.locator('.qot-chart-empty').waitFor({ state: empty ? 'visible' : 'hidden' });
  if (!empty) await page.waitForFunction(t => document.querySelector('.qot-summary')?.textContent.includes(t), chart.marketTime);
  return { context, page, calls, errors };
}

async function full(page, label) {
  const { width, height } = page.viewportSize();
  assert.deepEqual(await page.locator('.qot-chart-plot').boundingBox(), { x: 0, y: 0, width, height }, label);
  assert.equal(await page.locator('.qot-market-header').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
}
async function inspect(viewport) {
  const { page, context, errors, calls } = await openWorkspace(browser, viewport, false, viewport.width === 1440);
  const id = viewport.width + 'x' + viewport.height;
  try {
    await full(page, 'Launch');
    assert.equal(await page.locator('.qot-main-nav').isVisible(), false);
    assert.equal(await page.locator('.qot-toolbar').isVisible(), false);
    const averages = page.locator('.qot-ma-legend > span:not(:empty)');
    await averages.first().waitFor();
    await page.mouse.move(viewport.width / 2, viewport.height / 2);
    const labels = await averages.allTextContents();
    assert.equal(labels.length, 4);
    assert.match(labels[0], /^EMA 9\s+[\d.]+,\d\d$/);
    assert.match(labels[3], /^SMA 200\s+—$/);
    const colors = legend.colors.map(code => 'rgb(' + code.slice(1).match(/../g).map(hex => parseInt(hex, 16)).join(', ') + ')');
    assert.deepEqual(await averages.evaluateAll(nodes => nodes.map(el => getComputedStyle(el).borderLeftColor)), colors);
    const geometry = await page.evaluate(() => {
      const boxes = ['.qot-chart-plot #tv-attr-logo', '.qot-price-legends', '.qot-floating-indicators', '.qot-execution-deck', '.qot-chart-options', '.qot-context-tools', '.qot-instrument-row', '.qot-chart-actions', '.qot-reading-strip'];
      return boxes.map(sel => {
        const { x, y, right, bottom } = document.querySelector(sel).getBoundingClientRect();
        return { sel, x, y, right, bottom };
      });
    });
    for (const [n, a] of geometry.entries()) {
      assert.ok(a.x >= 0 && a.right <= viewport.width && a.bottom <= viewport.height, JSON.stringify(a));
      for (const b of geometry.slice(n + 1)) {
        assert.ok(a.right <= b.x || b.right <= a.x || a.bottom <= b.y || b.bottom <= a.y, JSON.stringify([a, b]));
      }
    }
    await button(page, 'Mostrar navegación').hover();
    await page.locator('.qot-candle-legend').waitFor({ state: 'hidden' });
    await take(page, id + '-detalle');
    assert.deepEqual(await page.locator('[data-indicator] > span').allTextContents(), indicators.labels);
    for (const name of ['bias','institutional','premium','gamma','risk','quote']) {
      const trigger = page.locator('[data-indicator="' + name + '"]');
      await trigger.click();
      const panel = page.locator('[data-indicator-detail="' + name + '"]');
      await panel.waitFor();
      assert.deepEqual(await panel.locator('dt').allTextContents(), ['Fuente', 'Unidad', 'Actualizado']);
      assert.ok((await panel.locator('.qot-reading-limit').innerText()).length > 8);
      await full(page, name);
      if (name === 'quote') await take(page, id + '-fuente');
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'hidden' });
      assert.ok(await trigger.evaluate(node => node === document.activeElement));
    }
    await button(page, 'Herramientas del gráfico').click();
    await page.getByRole('button', { name: /^Medias \d+$/ }).click();
    await full(page, 'tools');
    await take(page, id + '-herramientas');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.locator('.qot-toolbar').waitFor({ state: 'hidden' });
    await button(page, 'Resumen del gráfico').click();
    await page.locator('#qot-day-stats').waitFor();
    await full(page, 'day stats');
    await page.keyboard.press('Escape');
    await page.keyboard.press('[');
    await page.locator('#qot-navigation[open]').waitFor();
    await full(page, 'keyboard navigation');
    await page.keyboard.press('Escape');
    await page.locator('#qot-navigation[open]').waitFor({ state: 'hidden' });
    await button(page, 'Mostrar navegación').click();
    await full(page, 'nav');
    await take(page, id + '-navegacion');
    await button(page, 'Inicio').click();
    await page.locator('.qot-market-header').waitFor();
    if (viewport.width === 1440) {
      const health = button(page, 'Salud de feeds');
      await health.click();
      const drawer = page.getByRole('dialog', { name: 'Salud de feeds' });
      await drawer.getByRole('status').filter({ hasText: 'Telemetría no disponible' }).waitFor();
      await page.keyboard.press('Escape');
      await drawer.waitFor({ state: 'hidden' });
      assert.ok(await health.evaluate(el => document.activeElement === el));
    }
    await button(page, 'Detalle de acción').click();
    await page.locator('.qot-chart-plot canvas').first().waitFor();
    await full(page, 'back from home');
    for (const name of ['Volatilidad DR-1 (C)', 'Ejecución y liquidez', 'Indicadores']) {
      const selection = name === 'Indicadores' ? page.getByRole('button', { name: /Indicadores/ }) : button(page, name);
      await selection.click();
      await full(page, name);
      await page.keyboard.press('Escape');
    }
    if (viewport.width === 1440) {
      await validateCanvas(page);
      const open = async key => {
        await page.keyboard.press('Control+k');
        await page.getByLabel('Buscar instrumentos', { exact: true }).fill(key);
        await page.locator('[data-instrument="' + key + '"] .is-instrument').click();
        await page.locator('.qot-summary-symbol').filter({ hasText: key.slice(3) }).waitFor();
        await full(page, key);
      };
      await open('AR:NVDA');
      await page.waitForFunction(() => document.querySelector('.qot-summary-price')?.dataset.available === 'true');
      assert.ok(calls.some(u => u.pathname === '/api/ar/options' && u.searchParams.get('underlying') === 'NVDA'));
      assert.equal(calls.some(u => u.pathname === '/api/snapshot' && u.searchParams.get('symbol') === 'NVDA'), false);
      assert.equal(calls.filter(u => u.pathname === '/api/us/vol-surface').length, 0);
      await open('US:SPY');
      const premium = page.locator('[data-indicator="premium"]');
      await premium.filter({ hasText: remote.expected.value }).waitFor();
      assert.ok(calls.filter(u => u.pathname === '/api/snapshot' && u.searchParams.get('symbol') === 'SPY' && u.searchParams.get('prefetch') === '0').length >= 2);
      assert.match(await page.locator('[data-indicator="quote"]').innerText(), /Últ. cierre/);
      await premium.click();
      await take(page, 'prima-volatilidad');
      await page.keyboard.press('Escape');
      await page.locator('[data-indicator="risk"]').click();
      assert.match(await page.locator('[data-indicator-detail="risk"]').innerText(), /Sin cobertura/);
      await page.keyboard.press('Escape');
      await open('AR:GGAL');
      await open('US:SPY');
      await premium.filter({ hasText: remote.expected.value }).waitFor();
      assert.equal(calls.filter(u => u.pathname === '/api/us/vol-surface').length, 1);
    }
    assert.deepEqual(errors, []);
    console.log(id + ' | chart covers viewport, overlays, indicators, legend and routing | OK');
  } catch (e) {
    console.error(errors);
    await take(page, id + '-error');
    throw e;
  } finally { await context.close(); }
}

async function validateCanvas(page) {
  const canvas = page.locator('.qot-chart-plot canvas').first();
  await canvas.evaluate(el => el.setAttribute('data-canvas-test', 'preserved'));
  await button(page, 'Pantalla completa').click();
  await page.waitForFunction(() => document.fullscreenElement?.classList.contains('qot-workspace'));
  await button(page, 'Ejecución y liquidez').click();
  await page.waitForFunction(() => {
    const plot = document.querySelector('.qot-chart-plot').getBoundingClientRect();
    return plot.width === innerWidth && plot.height === innerHeight && plot.x === 0 && plot.y === 0;
  });
  await take(page, 'pantalla-completa');
  await button(page, 'Ejecución y liquidez').click();
  await button(page, 'Salir de pantalla completa').click();
  await page.waitForFunction(() => document.fullscreenElement === null);
  await full(page, 'exit fullscreen');
  const counts = await page.locator('.qot-chart-plot canvas').evaluateAll((nodes, palette) => {
    const counts = { background: 0, up: 0, down: 0 };
    for (const node of nodes) {
      if (!node.width || !node.height) continue;
      const data = node.getContext('2d').getImageData(0, 0, node.width, node.height).data;
      for (const [name, [r, g, b]] of Object.entries(palette)) {
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] === r && data[i+1] === g && data[i+2] === b && data[i+3] === 255) counts[name]++;
        }
      }
    }
    return counts;
  }, theme.plot);
  assert.ok(counts.background > 10000 && counts.up > 100 && counts.down > 100, JSON.stringify(counts));
  await button(page, 'Herramientas del gráfico').click();
  const toggle = button(page, 'Alternar tema claro u oscuro');
  await toggle.click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light' &&
    Array.from(document.querySelectorAll('.qot-chart-plot canvas')).some(canvas => {
      const [r,g,b] = canvas.getContext('2d').getImageData(4, 4, 1, 1).data;
      return r === 245 && g === 248 && b === 252;
    }));
  await full(page, 'theme change');
  assert.equal(await canvas.getAttribute('data-canvas-test'), 'preserved');
  await take(page, 'detalle-claro');
  await toggle.click();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.documentElement.hasAttribute('data-theme'));
  console.log('Fullscreen, drawer, exact canvas colors, theme and canvas identity | OK');
}

try {
  for (const viewport of chart.viewports) await inspect(viewport);
  const { context, page } = await openWorkspace(browser, chart.viewports[1], true);
  await full(page, 'missing prices');
  assert.equal(await page.locator('.qot-summary-price').innerText(), '—');
  await context.close();
  await checkInstrumentSearch(browser, openWorkspace, chart.viewports[1], output);
} finally { await browser.close(); }
