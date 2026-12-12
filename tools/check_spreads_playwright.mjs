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

const finishFrame = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));


async function openSpreads(page) {
  await button(page, 'Mostrar navegación').click();
  const nav = page.locator('.qot-main-nav:visible');
  await nav.waitFor();
  await nav.getByRole('button', { name: 'Spreads', exact: true }).click();
  await button(page, 'Ver gráfico de AR:GGAL').first().waitFor();
  await button(page, 'Débito').click();
  await finishFrame(page);
}
const spread = (page, id) => page.getByTestId('spread-' + id);
const plan = (page, id) => page.getByTestId('planning-' + id);
const rows = page => spread(page, 'row');
const chart = page => spread(page, 'chart');
const numberAR = text => Number(text.replace(/[^−\d,-]/g, '').replace('−', '-').replace(',', '.'));
const prices = page => spread(page, 'summary').locator('dd').allInnerTexts();
const noTicket = async page => assert.equal(await page.getByText('Ticket de Orden Simulada', { exact: true }).count(), 0);

async function curves(page) {
  const paths = await chart(page).locator('polyline[data-structure]').evaluateAll(lines =>
    lines.map(line => [line.dataset.structure, line.getAttribute('points')]));
  for (const [id, points] of paths) {
    assert.ok(id && points && !/NaN|undefined|Infinity/.test(points));
    assert.ok(points.trim().split(/\s+/).length >= 2, points);
  }
  assert.equal(new Set(paths.map(([id]) => id)).size, paths.length);
  return paths.map(([id]) => id).sort();
}

async function checkLogos(page, theme) {
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.qot-company-logo img'))
    .filter(img => img.complete && img.naturalWidth > 0).length > 4);
  const logos = await page.locator('.qot-company-logo').evaluateAll(wrappers => wrappers.map(el => {
    const problems = [];
    for (const node of [el, ...el.querySelectorAll('img, svg')]) {
      const style = getComputedStyle(node);
      for (const prop of ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomLeftRadius', 'borderBottomRightRadius',
        'borderTopWidth', 'borderLeftWidth', 'borderRightWidth', 'borderBottomWidth', 'paddingLeft', 'paddingTop', 'paddingBottom', 'paddingRight']) {
        if (style[prop] !== '0px') problems.push([prop, style[prop]]);
      }
      for (const prop of ['boxShadow', 'clipPath', 'maskImage', 'backgroundImage']) {
        if (style[prop] !== 'none') problems.push([prop, style[prop]]);
      }
      if (style.outlineStyle !== 'none') problems.push(['outline', style.outlineStyle]);
      if (style.filter.includes('drop-shadow')) problems.push(['shadow', style.filter]);
      for (const [, id] of style.filter.matchAll(/#(qot-mark-[\w-]+)/g)) {
        if (!document.getElementById(id)) problems.push(['unknown filter', id]);
      }
      if (node === el && style.overflow !== 'visible') problems.push(['overflow', style.overflow]);
      if (style.backgroundColor !== 'rgba(0, 0, 0, 0)') problems.push(['background', style.backgroundColor]);
      if (node.matches('img') && style.objectFit !== 'contain') problems.push(['fit', style.objectFit]);
      if (node.matches('img') && node.complete && !node.naturalWidth) problems.push(['broken asset', node.alt]);
    }
    return { title: el.title, problems };
  }));
  assert.ok(logos.some(logo => /GGAL/.test(logo.title)));
  assert.ok(logos.some(logo => /SPY/.test(logo.title)));
  assert.deepEqual(logos.filter(logo => logo.problems.length), [], theme);
  console.log(theme + ' | ' + logos.length + ' logos y monogramas sin marcos, recortes ni fondos de interfaz OK');
}

async function toggleTheme(page, light) {
  await button(page, 'Alternar tema claro u oscuro').click();
  await page.waitForFunction(light => (document.documentElement.dataset.theme === 'light') === light, light);
  await finishFrame(page);
}

async function sorting(page, credit) {
  const control = spread(page, 'sort');
  const firstPage = await rows(page).evaluateAll(items => items.map(row => row.dataset.id));
  assert.equal(firstPage.length, 20);
  await button(page, 'Página siguiente').click();
  await finishFrame(page);
  const secondPage = await rows(page).evaluateAll(items => items.map(row => row.dataset.id));
  assert.ok(secondPage.length && secondPage.every(id => !firstPage.includes(id)));
  await button(page, 'Página anterior').click();
  await finishFrame(page);
  assert.deepEqual(await rows(page).evaluateAll(items => items.map(row => row.dataset.id)), firstPage);
  const current = await chart(page).getAttribute('data-active');
  await button(page, 'Más columnas').click();
  const table = rows(page).first().locator('../..');
  const headings = await table.locator('th').allInnerTexts();
  for (const key of (credit ? ['Crédito / acción', 'Créd. / ancho', 'EV / acción', '|θ/ν|', 'Fuente POP']
                            : ['Débito / acción', 'Amplitud', 'Distancia', 'Precio de entrada'])) {
    assert.ok(headings.includes(key), key);
  }
  assert.equal(await rows(page).first().locator('td').count(), headings.length);
  await button(page, 'Menos columnas').click();
  assert.equal(await chart(page).getAttribute('data-active'), current);
  const options = ['risk', 'return', 'probability', 'liquidity'];
  if (credit) options.push('ev');
  else assert.equal(await control.locator('option[value="ev"]:enabled').count(), 0);
  for (const metric of options) {
    await control.selectOption(metric);
    await finishFrame(page);
    assert.equal(await control.inputValue(), metric);
    const cells = rows(page).locator('td[data-metric="' + metric + '"]');
    const values = await cells.evaluateAll(items => items.map(cell => [cell.dataset.value, cell.innerText]));
    assert.ok(values.length > 2, metric + ': insufficient data');
    let previous, finite = 0, sawMissing = false;
    const asc = metric === 'risk' || metric === 'liquidity';
    for (const [raw, text] of values) {
      if (raw === '') {
        assert.ok(text.includes('—'));
        sawMissing = true;
        continue;
      }
      assert.equal(sawMissing, false, 'Los faltantes deben quedar al final de la lista');
      const n = Number(raw);
      assert.ok(Number.isFinite(n) && /\d/.test(text), metric + ' ' + raw);
      if (finite > 0) assert.ok(asc ? n >= previous : n <= previous, JSON.stringify({ metric, previous, n, text }));
      previous = n;
      finite++;
    }
    assert.ok(finite > 1, metric + ': missing values in complete fixture');
  }
}

async function selectRow(page, index, viaKeyboard = false) {
  const row = rows(page).nth(index);
  const id = await row.getAttribute('data-id');
  assert.ok(id);
  if (viaKeyboard) await row.getByRole('button', { name: /^Seleccionar /i }).press('Enter');
  else await row.locator('td[data-metric="risk"]').click();
  await finishFrame(page);
  assert.equal(await chart(page).getAttribute('data-active'), id);
  assert.ok((await curves(page)).includes(id));
  await noTicket(page);
  return id;
}

async function comparison(page, id) {
  const fixed = [];
  for (const index of [0, 1]) {
    const row = rows(page).nth(index);
    fixed.push(await selectRow(page, index, true));
    await row.getByRole('button', { name: /^Fijar /i }).click();
    await row.getByRole('button', { name: /^Quitar /i }).waitFor();
  }
  for (const index of [2, 3]) {
    const active = await selectRow(page, index);
    assert.deepEqual(await curves(page), [...fixed, active].sort());
  }
  assert.equal(await spread(page, 'compare').locator('[aria-pressed]').count(), 3);
  assert.ok(await rows(page).nth(2).getByRole('button', { name: /^Fijar /i }).isDisabled());
  await chart(page).evaluate(node => node.scrollIntoView({ block: 'center' }));
  await take(page, 'spreads-comparacion' + (id === 'debit' ? '-debito' : ''));
  await rows(page).nth(1).getByRole('button', { name: /^Quitar /i }).click();
  assert.equal((await curves(page)).length, 2);
  await rows(page).nth(0).getByRole('button', { name: /^Quitar /i }).click();
  assert.equal((await curves(page)).length, 1);
}

async function scenarios(page) {
  const panel = spread(page, 'scenarios');
  const trigger = panel.locator('summary').first();
  if (!await panel.evaluate(node => node.open)) await trigger.press('Enter');
  const slider = panel.locator('input[type=range]').first();
  await slider.waitFor();
  const previous = await slider.inputValue();
  await slider.press('ArrowRight');
  assert.notEqual(await slider.inputValue(), previous);
  assert.match(await panel.innerText(), /Griegas/i);
  await panel.getByRole('button', { name: /Matriz Spot/ }).click();
  await panel.getByText(/Matriz 7×7/i).first().waitFor();
  await panel.getByRole('button', { name: 'Curvas', exact: true }).click();
  assert.doesNotMatch(await panel.innerText(), /NaN|undefined|Infinity/);
  await trigger.press('Enter');
}
const oracle = await fixture('spreads_browser');
const numericText = text => (text.match(/\d+(?:\.\d{3})*(?:,\d+)?/g) ?? []).map(numberAR);
async function checkTicket(page, symbol, side, expected) {
  await noTicket(page);
  await button(page, 'Operar').click();
  const heading = page.getByText('Ticket de Orden Simulada', { exact: true });
  await heading.waitFor();
  await page.locator('input[value="COMBO-' + symbol + '"]').waitFor();
  await button(page, 'Enviar Orden de ' + side + ' (COMBO-' + symbol + ')').waitFor();
  const gross = page.getByText('Monto Bruto (1 × estructura)', { exact: true });
  const value = await gross.locator('..').locator('span').last().innerText();
  assert.equal(Math.round(numberAR(value) * 100), expected.amountCents, symbol + ' ' + value);
  await heading.locator('../../..').getByRole('button').click();
  await noTicket(page);
}

async function parity(page, expected, id, symbol) {
  await rows(page).first().waitFor();
  assert.equal((await curves(page)).length, 1);
  const metrics = await prices(page);
  assert.ok(metrics.length >= 5, metrics.join(' | '));
  const [cost, loss, gain, equilibria, probability] = metrics;
  const cents = text => numericText(text).map(n => Math.round(n * 100));
  assert.deepEqual(cents(cost).slice(0, 2), [expected.amountCents, expected.amountCents / 100], cost);
  assert.equal(cents(loss)[0], expected.lossCents, loss);
  assert.equal(cents(gain)[0], expected.gainCents, gain);
  // A credit greater than the width of one condor wing can leave only one real root.
  // The debit summary adds the distance to spot in a separate <small>.
  const roots = id === 'credit' ? cents(equilibria) : cents(equilibria).slice(0, 1);
  assert.deepEqual(roots, expected.breakevenCents, equilibria);
  const markers = await chart(page).locator('circle title').allTextContents();
  assert.deepEqual(markers.flatMap(cents), expected.breakevenCents);
  assert.ok(probability.includes('%') && numericText(probability)[0] === expected.probability, probability);
  const valuation = page.locator('summary').filter({ hasText: /Patas, liquidez/i });
  await valuation.click();
  const details = valuation.locator('..');
  const amounts = await details.locator('dd').allInnerTexts();
  assert.deepEqual(amounts.slice(0, expected.legs.length).map(text => cents(text)[0]).sort((a, b) => a - b),
    expected.legs.map(leg => leg.premiumCents).sort((a, b) => a - b));
  assert.doesNotMatch(await details.innerText(), /NaN|undefined|Infinity/);
  await valuation.click();
  await scenarios(page);
  const panel = spread(page, 'scenarios');
  await panel.locator('summary').first().click();
  const total = await panel.locator('p').filter({ hasText: 'Costo neto' }).locator('span').first().innerText();
  const sign = id === 'debit' ? 1 : -1;
  assert.equal(Math.round(numberAR(total) * 100), sign * expected.amountCents, total);
  await panel.locator('summary').first().click();
  await checkTicket(page, symbol, sign > 0 ? 'Compra' : 'Venta', expected);
  await plan(page, 'import-' + id).click();
  await plan(page, 'qty').first().waitFor();
  const legs = await plan(page, 'editor').locator('tbody tr').evaluateAll(rows => rows.map(row => {
    const field = name => row.querySelector('[data-field="' + name + '"]');
    const val = name => field(name).querySelector('select, input').value;
    return { type: val('Tipo'), side: val('Lado'), qty: Number(val('Cantidad')),
      strike: Number(val('Base')), premium: field('Prima').innerText };
  }));
  assert.deepEqual(legs.map(({ premium, ...leg }) => ({
    ...leg, premiumCents: Math.round(numberAR(premium) * 100),
  })).sort((a,b) => a.strike-b.strike), [...expected.legs].sort((a,b) => a.strike-b.strike));
  await noTicket(page);
  await button(page, 'Spreads').last().click();
  await rows(page).first().waitFor();
}

async function holdings(page, panel, cells) {
  const update = async positions => {
    await page.evaluate(positions => {
      localStorage.setItem('quant_core_positions_v1', JSON.stringify({ positions }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'quant_core_positions_v1' }));
    }, positions);
    await finishFrame(page);
  };
  const held = contracts(ar, ar.expirations[0], 'put').find(q => q.strike === 4800);
  const otherTerm = contracts(ar, ar.expirations[1], 'put').find(q => q.strike === held.strike);
  const neutral = contracts(ar, ar.expirations[0], 'call').find(q => q.strike === held.strike);
  const filter = button(panel, 'Tenencia');
  await filter.click();
  await finishFrame(page);
  assert.equal(await cells.count(), 0);
  assert.equal(await rows(page).count(), 0);
  assert.equal(await chart(page).count(), 0);
  const closed = [
    { ticker: neutral.symbol, qty: 2, side: 'Compra' },
    { ticker: neutral.symbol, qty: 2, side: 'Venta' },
    { ticker: otherTerm.symbol, qty: 1, side: 'Compra' },
  ];
  await update(closed);
  assert.equal(await rows(page).count(), 0);
  assert.equal(await cells.count(), 0);
  await update([...closed, { ticker: held.symbol, qty: 1, side: 'Venta' }]);
  await rows(page).first().waitFor();
  assert.equal(await filter.getAttribute('aria-pressed'), 'true');
  const keys = await cells.evaluateAll(items => items.map(node => node.dataset.spreadKey));
  const ranking = await rows(page).evaluateAll(items => items.map(node => node.dataset.id));
  for (const position of [1, 2]) assert.ok(keys.some(key => Number(key.split('|')[position]) === held.strike));
  for (const key of [...keys, ...ranking]) {
    const [type, buy, sell] = key.split('|');
    assert.ok(type === 'PUT' && (Number(buy) === held.strike || Number(sell) === held.strike), key);
  }
  assert.ok(keys.includes(await chart(page).getAttribute('data-active')));
  await update([]);
  assert.equal(await rows(page).count(), 0);
  assert.equal(await cells.count(), 0);
  console.log('Tenencia | inventario vacío, neto cero, otra fecha y ambas patas por símbolo OK');
}

async function matrix(page) {
  const panel = spread(page, 'matrix');
  const trigger = panel.locator('summary').first();
  if (!await panel.evaluate(el => el.open)) await trigger.press('Enter');
  await panel.getByRole('button', { name: /^pares$/i }).click();
  await panel.getByRole('button', { name: /^todas$/i }).click();
  const cells = panel.locator('[data-spread-key]');
  await cells.first().waitFor();
  const count = await cells.count();
  assert.ok(count > 2);
  await panel.getByRole('button', { name: /^escalera$/i }).click();
  await finishFrame(page);
  assert.ok(await cells.count() > count);
  const next = cells.nth(5);
  const selected = await next.getAttribute('data-spread-key');
  await next.press('Enter');
  await finishFrame(page);
  assert.equal(await chart(page).getAttribute('data-active'), selected);
  await panel.getByRole('button', { name: /cerca ATM/i }).click();
  await finishFrame(page);
  assert.ok(await cells.count() < count * 4);
  await holdings(page, panel, cells);
  await panel.getByRole('button', { name: /cerca del precio/i }).click();
  await trigger.press('Enter');
}

async function creditFilters(page) {
  for (const kind of ['Bear Call', 'Bull Put', 'Iron Condor', 'Todos']) {
    const filter = page.getByRole('button', { name: new RegExp('^' + kind + ' \\(') });
    await filter.click();
    await finishFrame(page);
    const visible = await rows(page).allInnerTexts();
    assert.ok(visible.length > 1);
    if (kind !== 'Todos') for (const row of visible) assert.match(row, new RegExp(kind, 'i'));
  }
}

async function switchExpiry(page, date) {
  await plan(page, 'expiry').click();
  await page.getByRole('button', { name: new RegExp(date) }).click();
  await finishFrame(page);
  assert.ok((await plan(page, 'expiry').innerText()).includes(date));
  await rows(page).first().waitFor();
}

async function desktop(page) {
  for (const market of ['ar', 'us']) {
    if (market === 'us') await switchAsset(page, 'US:SPY');
    const label = market === 'ar' ? 'GGAL' : 'SPY';
    for (const [mode, id] of [['Débito', 'debit'], ['Crédito', 'credit']]) {
      await button(page, mode).click();
      await finishFrame(page);
      if (id === 'credit') {
        await chart(page).evaluate(el => el.scrollIntoView({ block: 'center' }));
        await take(page, label + '-credito');
      }
      await parity(page, oracle[market][id], id, label);
      console.log(label + ' ' + mode + ' | métricas, simulador, ticket ×1 sin envío y patas en Planificación OK');
      await button(page, mode).click();
      await rows(page).first().waitFor();
      if (market === 'ar') {
        await sorting(page, id === 'credit');
        await comparison(page, id);
        if (id === 'debit') await matrix(page);
        else await creditFilters(page);
        console.log(mode + ' | ordenamientos, paginación, filtros, selección, 3 curvas y acciones de teclado OK');
      }
    }
    await rows(page).nth(1).getByRole('button', { name: /^Fijar /i }).click();
    await selectRow(page, 2);
    assert.equal((await curves(page)).length, 2);
    if (market === 'us') {
      await switchExpiry(page, us.expirations[1].date);
      assert.equal((await curves(page)).length, 1, 'Cambiar vencimiento conserva solo la estructura actual');
      console.log('SPY | al cambiar vencimiento se limpian las referencias OK');
    }
  }
}

async function inspect(viewport) {
  const label = viewport.width + 'x' + viewport.height;
  const { context, page, calls, errors } = await openWorkspace(viewport);
  try {
    await openSpreads(page);
    await rows(page).first().waitFor();
    const box = await chart(page).boundingBox();
    assert.ok(box && box.width > 170 && box.height > 90 && box.x >= 0 && box.x + box.width <= viewport.width, JSON.stringify(box));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Sin desbordes de página');
    await spread(page, 'summary').evaluate(el => el.scrollIntoView({ block: 'center' }));
    await take(page, label + '-spreads');
    if (viewport.width === 1440) {
      await page.locator('main').evaluate(el => el.scrollTo(0,0));
      await checkLogos(page, 'Oscuro');
      await take(page, 'logos-oscuro');
      await toggleTheme(page, true);
      await checkLogos(page, 'Claro');
      await take(page, 'logos-claro');
      await toggleTheme(page, false);
      await desktop(page);
      assert.ok(calls.some(u => u.pathname === '/api/snapshot' && u.searchParams.get('symbol') === 'SPY'));
    } else {
      const initial = await chart(page).getAttribute('data-active');
      const nextIndex = initial === await rows(page).first().getAttribute('data-id') ? 1 : 0;
      await selectRow(page, nextIndex);
      assert.notEqual(await chart(page).getAttribute('data-active'), initial);
      await button(page, 'Crédito').click();
      await plan(page, 'import-credit').waitFor();
      await rows(page).first().waitFor();
      assert.equal((await curves(page)).length, 1);
      await selectRow(page, 1, true);
    }
    await noTicket(page);
    assert.deepEqual(errors, []);
    console.log(label + ' DPR ' + viewport.deviceScaleFactor + ' | gráfico, resumen, débito y crédito OK');
  } catch (error) {
    await take(page, label + '-error');
    console.error(errors, (await page.locator('main').innerText()).slice(0,1450));
    throw error;
  } finally { await context.close(); }
}

async function coverage(mode) {
  const { context, page, errors } = await openWorkspace(viewports[1], mode);
  try {
    await openSpreads(page);
    for (const key of ['AR:GGAL', 'US:SPY']) {
      if (key === 'US:SPY') await switchAsset(page, key);
      await button(page, 'Débito').click();
      await finishFrame(page);
      if (mode === 'partial') {
        await rows(page).first().waitFor();
        assert.equal((await curves(page)).length, 1);
        assert.doesNotMatch((await rows(page).allInnerTexts()).join(' '), /Bear Put/i);
      } else {
        assert.equal(await rows(page).count(), 0);
        assert.equal(await chart(page).count(), 0);
        assert.equal(await plan(page, 'import-debit').count(), 0);
      }
      assert.doesNotMatch(await page.locator('main').innerText(), /NaN|undefined|Infinity/);
      await noTicket(page);
      await take(page, 'spreads-' + mode + '-' + key.slice(0, 2));
    }
    assert.deepEqual(errors, []);
    console.log(mode + ' | GGAL y SPY sin contratos ni precios inventados OK');
  } finally { await context.close(); }
}

try {
  for (const viewport of viewports) await inspect(viewport);
  await coverage('partial');
  await coverage('empty');
} finally { await browser.close(); }
