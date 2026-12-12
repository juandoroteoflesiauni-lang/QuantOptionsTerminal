import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const fixture = async name => JSON.parse(await readFile(new URL('../fixtures/' + name + '.json', import.meta.url), 'utf8'));
const { viewports } = await fixture('chart_first_shell_reference');
const { universe, spyDaily } = await fixture('instrument_search_ui');
const { ar, us, asOfUtcSec } = await fixture('planning_browser');
const web = fileURLToPath(new URL('../web/dist/', import.meta.url));
const local = 'http://qot-offline.test';
const { chromium } = await import(pathToFileURL(resolve(process.argv[2])).href);
const output = process.argv[3];
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const take = (page, name) => page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });

// Convert the independent synthetic quotes into the two service contracts.
function contracts(chain, exp, contractType) {
  return exp.quotes.map(({ strike, gamma, vegaPer1Pct, ...pair }) => {
    const { mid, ask, bid, delta } = pair[contractType];
    const code = chain.symbol + exp.date.replaceAll('-', '') + contractType[0].toUpperCase() + strike;
    const intrinsic = Math.max(0, (contractType === 'call' ? 1 : -1) * (chain.spot - strike));
    const common = {
      strike, contractType, expirationDate: exp.date, expiryUtcSec: exp.at, bid, ask, delta, gamma, vegaPer1Pct,
      volume: 580, openInterest: 1250, thetaDaily: null, charm: null, vanna: null, askSize: 20, bidSize: 20,
    };
    return chain === us
      ? { ...common, ticker: code, quoteTimestampUtcSec: asOfUtcSec, ownIv: chain.iv, mid, lastPrice: mid }
      : { ...common, symbol: code, underlying: ar.symbol, expiryCode: exp.date, daysToExpiry: exp.days,
        mark: mid, last: mid, iv: ar.iv, intrinsic, extrinsic: mid - intrinsic, rho: null, contractMultiplier: 100,
        source: 'MODEL', quoteAsOfUtcSec: asOfUtcSec };
  });
}

function argentina(mode) {
  const empty = mode === 'empty';
  const partial = mode === 'partial';
  const expiries = empty ? [] : ar.expirations.map(exp => ({
    expiryCode: exp.date, expiryLabel: exp.date, expirationDate: exp.date, expiryUtcSec: exp.at,
    days: exp.days, ivAtm: ar.iv, strikes: exp.quotes.map(q => q.strike), loaded: true,
    calls: contracts(ar, exp, 'call'), puts: partial ? [] : contracts(ar, exp, 'put'),
    riskReversal25: null, butterfly25: null, butterflyArbitrageFree: true,
  }));
  return {
    asOfUtcSec, feedStatus: empty ? 'NO_DATA' : partial ? 'PARTIAL' : 'EOD_CIERRE',
    market: 'AR', underlying: ar.symbol, spot: empty ? null : ar.spot, expiries,
    continuousRate: ar.rate, rateTna: 100 * Math.expm1(ar.rate), dividendYield: 0, lotSize: 100,
    settlement: 'T+0', exerciseCutoffArt: '15:30 ART', exposureSummary: {}, providerErrors: [],
    realizedVol20d: partial || empty ? null : 0.41, historicalCloses: partial || empty ? [] : ar.history,
    termStructure: expiries.map(e => ({ atm: e.ivAtm, label: e.expirationDate, days: e.days, expiryCode: e.expiryCode })),
  };
}

function unitedStates(mode) {
  const partial = mode === 'partial', empty = mode === 'empty';
  const expiries = empty ? [] : us.expirations;
  const slices = expiries.map(e => ({
    expirationDate: e.date, expirySec: e.at, timeToExpiryDays: e.days, ivAtm: us.iv,
    rate: us.rate, dividendYield: 0, isButterflyArbitrageFree: true,
  }));
  return {
    asOfUtcSec, symbol: us.symbol, status: empty ? 'NO_DATA' : 'OK',
    feedMode: empty ? 'NO_DATA' : partial ? 'PARTIAL' : 'EOD_CIERRE', marketContext: { unifiedQuotes: [] },
    envelope: { snapshot: { metrics: { spot: empty ? null : us.spot, realizedVolAnnualized: mode === 'full' ? 0.18 : null } } },
    volSurfaceSummary: {
      iv30d: empty ? null : us.iv, slices, frontSlice: slices[0],
      contracts: expiries.flatMap(e => [...contracts(us, e, 'call'), ...(partial ? [] : contracts(us, e, 'put'))]),
    },
    optionsChain: {
      selectedExpiration: empty ? null : expiries[0].date,
      availableExpirations: expiries.map(e => ({
        expirationDate: e.date, daysToExpiry: e.days, loaded: true,
        validCallCount: e.quotes.length, validPutCount: partial ? 0 : e.quotes.length, hasCompleteAtmChain: !partial,
      })),
    },
  };
}

async function openWorkspace({ width, height, deviceScaleFactor }, mode = 'full') {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor,
    offline: true, reducedMotion: 'reduce', serviceWorkers: 'block' });
  await context.addInitScript(() => Object.defineProperty(window, 'Worker', { value: undefined, configurable: true }));
  await context.routeWebSocket('**/*', socket => socket.close({ code: 1000, reason: 'Offline' }));
  const arData = argentina(mode), usData = unitedStates(mode);
  const calls = [], errors = [];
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
    if (path === '/api/health') return reply({ ok: true, warmupStatus: 'READY' });
    if (path === '/api/options/underlyings') return reply({ ...universe, asOfUtcSec });
    if (path === '/api/ar/options' && params.get('underlying') === ar.symbol) return reply(arData);
    if (path === '/api/snapshot' && symbol === us.symbol) return reply(usData);
    if (path === '/api/ar/stock') return reply({ symbol, asOfUtcSec, feedStatus: 'NO_DATA',
      historicalBars: [], stock: null, bond: null, assetType: 'STOCK', providerErrors: [], relatedOptionsCount: 0 });
    if (path === '/api/bars') return reply({ ...spyDaily, asOfUtcSec, symbol, timeframe: params.get('timeframe'), bars: [] });
    return route.fulfill({ status: 503, json: { error: 'OFFLINE' } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(local);
  await page.locator('.qot-chart-plot canvas').first().waitFor();
  return { context, page, calls, errors };
}

async function switchAsset(page, key) {
  await button(page, 'Cambiar subyacente').click();
  await page.getByLabel('Buscar instrumentos', { exact: true }).fill(key);
  await button(page, 'Usar en Opciones ' + key).click();
  await button(page, 'Ver gráfico de ' + key).first().waitFor();
}

const byTest = (page, name) => page.getByTestId('planning-' + name);
const svg = page => byTest(page, 'map-svg');
const target = page => byTest(page, 'map-target');
const finishFrame = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));

async function openPlan(page) {
  await button(page, 'Mostrar navegación').click();
  const nav = page.locator('.qot-main-nav:visible');
  await nav.waitFor();
  assert.equal(await nav.getByRole('button', { name: 'Planificación', exact: true }).count(), 1);
  assert.equal(await nav.getByRole('button', { name: /^(Mapa|Estrategias|Armado a mano)$/ }).count(), 0);
  await nav.getByRole('button', { name: 'Planificación', exact: true }).click();
  await button(page, 'Ver gráfico de AR:GGAL').first().waitFor();
  assert.equal(await page.getByText('Ticket de Orden Simulada', { exact: true }).count(), 0);
}

async function centerMap(page) {
  await svg(page).waitFor();
  await svg(page).evaluate(node => node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }));
  await finishFrame(page);
}

// Test real MouseEvents against the rendered mark in CSS px, independently of SVG units and DPR.
async function at(page, x, y) {
  return svg(page).evaluate((node, pt) => {
    const p = new DOMPoint(pt.x, pt.y).matrixTransform(node.getScreenCTM());
    return { x: Math.round(p.x), y: Math.round(p.y) };
  }, { x, y });
}

async function centerOf(locator) {
  const box = await locator.boundingBox();
  assert.ok(box);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function hover(page, x, y) {
  const pt = await at(page, x, y);
  const cross = byTest(page, 'map-crosshair');
  await page.mouse.move(pt.x, pt.y);
  await cross.waitFor();
  await finishFrame(page);
  const center = await centerOf(cross);
  const error = Math.hypot(center.x - pt.x, center.y - pt.y);
  assert.ok(error <= 1, JSON.stringify({ pt, center, error }));
  const tooltip = byTest(page, 'map-tooltip');
  await tooltip.waitFor();
  assert.doesNotMatch(await tooltip.innerText(), /NaN|undefined/);
  const tip = await tooltip.boundingBox();
  assert.ok(tip && pt.y >= tip.y - 1 && pt.y <= tip.y + tip.height + 1 && (
    Math.abs(pt.x - tip.x) <= 18 || Math.abs(pt.x - tip.x - tip.width) <= 18
  ), 'La ficha debe permanecer junto al cursor ' + JSON.stringify({ pt, tip }));
  return error;
}

async function mark(page, x, y) {
  const point = await at(page, x, y);
  await page.mouse.click(point.x, point.y);
  await target(page).waitFor();
  await finishFrame(page);
  return centerOf(target(page));
}

async function moveAfterScroll(page) {
  const before = await svg(page).boundingBox();
  const still = await centerOf(byTest(page, 'map-crosshair'));
  const moved = await svg(page).evaluate(node => {
    for (let p = node.parentElement; p; p = p.parentElement) {
      if (p !== document.scrollingElement && !/auto|scroll/.test(getComputedStyle(p).overflowY)) continue;
      const old = p.scrollTop;
      p.scrollTop += old >= 25 ? -25 : 25;
      if (Math.abs(old - p.scrollTop) >= 5) return true;
    }
    return false;
  });
  if (!moved) return null;
  await finishFrame(page);
  const after = await svg(page).boundingBox();
  assert.ok(Math.abs(before.y - after.y) >= 5, 'El gráfico debe desplazarse dentro del contenedor');
  const current = await centerOf(byTest(page, 'map-crosshair'));
  const drift = Math.hypot(current.x - still.x, current.y - still.y);
  assert.ok(drift <= 1, 'Desfase tras desplazar el mapa bajo el cursor: ' + drift);
  const error = Math.max(drift, await hover(page, 570, 176));
  await centerMap(page);
  return error;
}

async function testPointer(page, viewport) {
  const errors = [];
  await centerMap(page);
  const initial = await target(page).count();
  for (const pt of [[375, 152], [670, 222], [820, 126]]) errors.push(await hover(page, ...pt));
  assert.equal(await target(page).count(), initial, 'El movimiento del cursor no debe crear un objetivo');
  assert.match(await byTest(page, 'map-tooltip').innerText(), /20 mar/i);
  const scrolled = await moveAfterScroll(page);
  if (scrolled != null) errors.push(scrolled);
  const first = await mark(page, 565, 148);
  const end = await at(page, 884, 148);
  assert.ok(Math.abs(first.x - end.x) <= 1 && Math.abs(first.y - end.y) <= 2, JSON.stringify({ first, end }));
  errors.push(await hover(page, 475, 205));
  assert.deepEqual(await centerOf(target(page)), first, 'La cruz no debe mover el objetivo');
  await button(page, 'Antes').click();
  await centerMap(page);
  const start = await mark(page, 479, 190);
  const final = await at(page, 697.12, 155); // Día 12 de 18 en el eje de futuros.
  await page.mouse.move(Math.round(start.x), Math.round(start.y));
  await page.mouse.down();
  await page.mouse.move(final.x, final.y);
  await page.mouse.up();
  await finishFrame(page);
  const dragged = await centerOf(target(page));
  assert.ok(Math.abs(dragged.x - final.x) <= 1 && Math.abs(dragged.y - final.y) <= 2,
    'El último punto del arrastre debe fijar día y precio ' + JSON.stringify({ dragged, final }));
  assert.match(await byTest(page, 'map-tooltip').innerText(), /14 mar/i);
  await button(page, 'Al vencimiento').click();
  await centerMap(page);
  assert.ok(Math.abs((await centerOf(target(page))).x - (await at(page, 884, 155)).x) <= 1);
  await page.getByTitle('Acercar', { exact: true }).click();
  await centerMap(page);
  errors.push(await hover(page, 609, 157));
  await page.getByTitle('Alejar', { exact: true }).click();
  if (viewport.width === 1440) {
    await page.setViewportSize({ width: 1320, height: 830 });
    await centerMap(page);
    errors.push(await hover(page, 442, 183));
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.evaluate(() => { document.body.style.zoom = '1.15'; });
    await centerMap(page);
    errors.push(await hover(page, 722, 212));
    await page.evaluate(() => { document.body.style.zoom = ''; });
  }
  await centerMap(page);
  errors.push(await hover(page, 533, 160));
  return { max: Math.max(...errors), scroll: scrolled !== null };
}

async function selectExpiry(page, date) {
  await byTest(page, 'expiry').click();
  await page.getByRole('button', { name: new RegExp(date) }).click();
  await finishFrame(page);
  assert.ok((await byTest(page, 'expiry').innerText()).includes(date));
}

async function testDraft(page) {
  const qty = byTest(page, 'qty').first(), summary = byTest(page, 'summary');
  const proposals = byTest(page, 'proposal');
  const active = page.locator('[data-testid="planning-proposal"][aria-pressed="true"]');
  const editor = byTest(page, 'editor');
  const legs = () => editor.locator('tbody tr').evaluateAll(rows => rows.map(row => ({
    text: row.innerText,
    values: [...row.querySelectorAll('input,select')].map(field => field.value),
  })));
  assert.equal(await active.count(), 1);
  const originalLegs = await legs();
  assert.ok(originalLegs.length > 0);
  const original = await proposals.allInnerTexts();
  await button(page, '$500 mil').click();
  await finishFrame(page);
  assert.notDeepEqual(await proposals.allInnerTexts(), original, 'El capital cambia el tamaño de propuestas');
  assert.equal(await active.count(), 0, 'Cambiar el capital desmarca la propuesta previa');
  assert.deepEqual(await legs(), originalLegs, 'El cambio de capital no debe alterar el armado');
  const budget = page.getByLabel('Capital personalizado', { exact: true });
  const invalid = page.getByText(/Ingresá un capital entero/i);
  for (const value of ['100', '50,00']) {
    await budget.focus();
    await budget.fill(value);
    await invalid.waitFor();
    assert.equal(await budget.getAttribute('aria-invalid'), 'true');
    await proposals.first().waitFor({ state: 'detached' });
    assert.equal(await proposals.count(), 0, 'Capital inválido sin dimensionamiento: ' + value);
    assert.deepEqual(await legs(), originalLegs);
    await button(page, '$250 mil').click();
    await invalid.waitFor({ state: 'hidden' });
    assert.equal(await budget.getAttribute('aria-invalid'), 'false');
    await proposals.first().waitFor();
    assert.deepEqual(await legs(), originalLegs);
  }
  await centerMap(page);
  await mark(page, 519, 264);
  assert.notDeepEqual(await proposals.allInnerTexts(), original, 'El objetivo cambia las propuestas');
  await mark(page, 690, 155);
  await proposals.first().click();
  await qty.waitFor();
  await finishFrame(page);
  const initial = await summary.locator('dd').first().innerText();
  assert.match(initial, /\d/);
  assert.match(await summary.innerText(), /ARS/);
  const manual = String(Number(await qty.inputValue()) + 37);
  await qty.fill(manual);
  await qty.blur();
  await finishFrame(page);
  const edited = await summary.innerText();
  assert.notEqual(await summary.locator('dd').first().innerText(), initial, 'Editar lotes cambia el flujo neto');
  assert.equal(await qty.inputValue(), manual);
  await proposals.last().click();
  await byTest(page, 'apply').waitFor();
  assert.equal(await qty.inputValue(), manual);
  assert.equal(await summary.innerText(), edited);
  await take(page, 'planificacion-borrador');

  await selectExpiry(page, ar.expirations[1].date);
  assert.equal(await byTest(page, 'qty').count(), 0);
  assert.equal(await target(page).count(), 0);
  await selectExpiry(page, ar.expirations[0].date);
  assert.equal(await qty.inputValue(), manual);
  await switchAsset(page, 'US:SPY');
  await centerMap(page);
  assert.equal(await byTest(page, 'qty').count(), 0);
  assert.equal(await target(page).count(), 0);
  await mark(page, 690, 155);
  await proposals.first().click();
  await qty.waitFor();
  assert.notEqual(await qty.inputValue(), manual);
  assert.match(await summary.innerText(), /USD/);
  assert.match(await summary.locator('dd').first().innerText(), /\d/);
  await page.mouse.move(2, 2);
  await take(page, 'planificacion-us');
  await switchAsset(page, 'AR:GGAL');
  await qty.waitFor();
  assert.equal(await qty.inputValue(), manual);
  await proposals.last().click();
  await byTest(page, 'apply').click();
  await byTest(page, 'apply').waitFor({ state: 'hidden' });
  assert.notEqual(await qty.inputValue(), manual);
  assert.notEqual(await summary.innerText(), edited);
  const preserved = page.locator('.plan-root > details.plan-expand');
  assert.equal(await preserved.count(), 5);
  for (const panel of await preserved.all()) {
    const trigger = panel.locator('summary').first();
    await trigger.press('Enter');
    await finishFrame(page);
    assert.ok(await panel.evaluate(node => node.open));
    if (await panel.evaluate(node => node.classList.contains('plan-comparison'))) {
      await button(page, 'Por objetivo').click();
      await button(page, 'Por familia').click();
    }
    assert.doesNotMatch(await panel.innerText(), /NaN|undefined/);
    await trigger.press('Enter');
  }
}

async function testImports(page) {
  for (const [name, id] of [['Débito', 'debit'], ['Crédito', 'credit']]) {
    await button(page, 'Spreads').last().click();
    await button(page, name).click();
    await byTest(page, 'import-' + id).click();
    await byTest(page, 'qty').first().waitFor();
    assert.ok(await byTest(page, 'qty').count() >= 2);
    assert.equal(await page.getByText('Ticket de Orden Simulada', { exact: true }).count(), 0);
  }
  const before = await byTest(page, 'qty').count();
  await button(page, 'Cadena completa').last().click();
  await page.locator('[data-quote-id="5000:Call:Compra"]').first().click();
  await byTest(page, 'qty').first().waitFor();
  assert.equal(await byTest(page, 'qty').count(), before + 1);
  assert.equal(await page.getByText('Ticket de Orden Simulada', { exact: true }).count(), 0);
}

async function inspectTicket(page) {
  // Compare to the individual legs before fees, without placing an order.
  const grossLegs = await byTest(page, 'editor').locator('[data-field="Bruto"]').allInnerTexts();
  assert.ok(grossLegs.length >= 3);
  const net = grossLegs.reduce((total, value) => {
    assert.match(value, /^[+−]\$\s*[\d.]+$/);
    return total + (value.startsWith('−') ? -1 : 1) * Number(value.replace(/\D/g, ''));
  }, 0);
  assert.ok(net !== 0);
  await page.locator('summary').filter({ hasText: 'Griegas, cobertura y ticket' }).click();
  await button(page, 'Enviar Estrategia al Ticket de Orden').click();
  await page.getByText('Ticket de Orden Simulada', { exact: true }).waitFor();
  await page.locator('input[value="COMBO-GGAL"]').waitFor();
  const line = page.getByText('Monto Bruto (1 × estructura)', { exact: true });
  await line.waitFor();
  const gross = await line.locator('..').locator('span').last().innerText();
  assert.equal(Number(gross.replace(/\D/g, '')), Math.abs(net) * 100, 'Monto bruto en centavos del combo');
  console.log('COMBO-GGAL | 1 × estructura | suma bruta de patas ' + gross + ' | sin envío OK');
}

async function inspect(viewport) {
  const { context, page, errors, calls } = await openWorkspace(viewport);
  const label = viewport.width + 'x' + viewport.height;
  try {
    await openPlan(page);
    const toggle = byTest(page, 'toggle');
    const desktop = viewport.width >= 1280;
    const pointer = await testPointer(page, viewport);
    await page.mouse.move(2, 2);
    if (desktop) {
      const first = await svg(page).boundingBox();
      await toggle.click();
      await centerMap(page);
      const expanded = await svg(page).boundingBox();
      assert.ok(expanded.width > first.width, 'Al plegar el panel aumenta el ancho disponible');
      pointer.max = Math.max(pointer.max, await hover(page, 420, 153));
      await toggle.click();
    }
    await centerMap(page);
    await page.mouse.move(2, 2);
    await byTest(page, 'map-tooltip').waitFor({ state: 'hidden' });
    await take(page, label + '-objetivo');
    if (!desktop) await toggle.click();
    const proposals = byTest(page, 'proposal');
    await proposals.first().waitFor();
    assert.ok(await proposals.count() >= 2);
    await proposals.nth(1).click();
    await byTest(page, 'qty').first().waitFor();
    await page.mouse.move(2, 2);
    if (!desktop) await take(page, label + '-placa');
    await centerMap(page);
    if (viewport.width === 1920) {
      await page.locator('.plan-page').evaluate(node => window.scrollBy(0, node.getBoundingClientRect().top - 60));
    }
    await byTest(page, 'map-tooltip').waitFor({ state: 'hidden' });
    assert.match(await byTest(page, 'summary').locator('dd').first().innerText(), /\d/);
    await take(page, label + '-planificacion');
    if (viewport.width === 1440) {
      await testDraft(page);
      await testImports(page);
      await inspectTicket(page);
      console.log('Capital, borradores por activo y vencimiento, teclado, Cadena y Spreads débito/crédito OK');
      assert.ok(calls.some(u => u.pathname === '/api/snapshot' && u.searchParams.get('symbol') === 'SPY' && !u.searchParams.has('timeframe')));
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.ok(calls.some(u => u.pathname === '/api/ar/options' && u.searchParams.get('underlying') === 'GGAL'));
    assert.deepEqual(errors, []);
    console.log(label + ' DPR ' + viewport.deviceScaleFactor + ' | cruz máx. ' + pointer.max.toFixed(3) +
      ' px CSS | clic, arrastre, modos de fecha, zoom, propuestas y editor OK' + (pointer.scroll ? ' | scroll OK' : ''));
    return pointer.scroll;
  } catch (e) {
    await take(page, label + '-error');
    console.error(errors, (await page.locator('body').innerText()).slice(-950));
    throw e;
  } finally { await context.close(); }
}

async function coverage(mode) {
  const { context, page, errors } = await openWorkspace(viewports[1], mode);
  try {
    await openPlan(page);
    for (const key of ['AR:GGAL', 'US:SPY']) {
      if (key === 'US:SPY') await switchAsset(page, key);
      if (mode === 'partial') {
        await centerMap(page);
        await hover(page, 620, 140);
        await mark(page, 620, 150);
      } else {
        await page.getByText('Mapa sin datos suficientes', { exact: true }).waitFor();
        await byTest(page, 'expiry').waitFor();
        assert.match(await byTest(page, 'expiry').innerText(), /Sin vto/);
        assert.equal(await byTest(page, 'proposal').count(), 0);
        assert.equal(await byTest(page, 'qty').count(), 0);
      }
      assert.doesNotMatch(await page.locator('body').innerText(), /NaN|undefined/);
      assert.deepEqual(errors, []);
      await take(page, 'planificacion-' + mode + '-' + key.slice(0, 2));
    }
    console.log(mode + ' | cobertura, faltantes y renderizado OK');
  } finally { await context.close(); }
}

try {
  let scroll = false;
  for (const viewport of viewports) scroll = (await inspect(viewport)) || scroll;
  assert.ok(scroll, 'La cruz se debe probar después de desplazar el mapa');
  await coverage('partial');
  await coverage('empty');
} finally { await browser.close(); }
