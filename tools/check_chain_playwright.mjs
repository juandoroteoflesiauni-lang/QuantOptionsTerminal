import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const fixture = async name => JSON.parse(await readFile(new URL('../fixtures/' + name + '.json', import.meta.url), 'utf8'));
const { viewports } = await fixture('chart_first_shell_reference');
const { universe, spyDaily } = await fixture('instrument_search_ui');
const { ar, us, asOfUtcSec } = await fixture('planning_browser');
const oracle = await readFile(new URL('../fixtures/chain_browser.json', import.meta.url));
assert.deepEqual(execFileSync('python', [fileURLToPath(new URL('./gen_chain_browser.py', import.meta.url)), '--stdout']), oracle);
const expected = JSON.parse(oracle.toString('utf8'));
const web = fileURLToPath(new URL('../web/dist/', import.meta.url));
const local = 'http://qot-offline.test';
const { chromium } = await import(pathToFileURL(resolve(process.argv[2])).href);
const output = process.argv[3];
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const take = (page, name) => page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });

// The quotes and contract activity are inputs. Expected outputs use a separate Python ledger.
const ledger = await fixture('flow_browser');
const at = (chain, date) => ledger[chain === us ? 'us' : 'ar'].find(row => row.date === date);
// Convert the independent synthetic quotes into the two service contracts.
function contracts(chain, exp, contractType) {
  const book = at(chain, exp.date);
  return exp.quotes.map(({ strike, gamma, vegaPer1Pct, ...pair }, i) => {
    const { mid, ask, bid, delta } = pair[contractType];
    const code = chain.symbol + exp.date.replaceAll('-', '') + contractType[0].toUpperCase() + strike;
    const intrinsic = Math.max(0, (contractType === 'call' ? 1 : -1) * (chain.spot - strike));
    const common = {
      strike, contractType, expirationDate: exp.date, expiryUtcSec: exp.at, bid, ask, delta, gamma, vegaPer1Pct,
      volume: book[contractType + 's'][i], openInterest: book[contractType + 'Oi'][i],
      thetaDaily: contractType === 'call' ? 0.65 : -1.03, charm: null, vanna: null,
      changePct: contractType === 'call' ? 1.15 : -3.78,
    };
    return chain === us
      ? { ...common, ticker: code, quoteTimestampUtcSec: asOfUtcSec, ownIv: chain.iv, mid, lastPrice: mid }
      : { ...common, symbol: code, underlying: ar.symbol, expiryCode: exp.date, daysToExpiry: exp.days,
        askSize: 22, bidSize: 17, mark: mid, last: mid, iv: ar.iv, intrinsic, extrinsic: mid - intrinsic, rho: null, contractMultiplier: 100,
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
  if (mode === 'long') {
    // Expose enough rows to test windowing with a real scroll, not synthetic DOM nodes.
    for (const exp of expiries) {
      for (const side of ['calls', 'puts']) {
        exp[side] = exp[side].flatMap(row => [-40, -30, -20, -10, 0, 10, 20, 30, 40].map(offset => ({
          ...row, strike: row.strike + offset, symbol: offset === 0 ? row.symbol : row.symbol + '_' + offset,
        })));
      }
      exp.strikes = exp.calls.map(call => call.strike);
    }
  }
  return {
    asOfUtcSec, feedStatus: empty ? 'NO_DATA' : partial ? 'PARTIAL' : 'EOD_CIERRE',
    market: 'AR', underlying: ar.symbol, spot: empty ? null : ar.spot, expiries,
    continuousRate: ar.rate, rateTna: 100 * Math.expm1(ar.rate), dividendYield: 0, lotSize: 100,
    settlement: 'T+0', exerciseCutoffArt: '15:30 ART', providerErrors: [],
    exposureSummary: null, quantEngines: null,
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
    feedMode: empty ? 'NO_DATA' : partial ? 'PARTIAL' : 'LIVE', marketContext: { unifiedQuotes: [] },
    envelope: { snapshot: { metrics: { spot: empty ? null : us.spot, realizedVolAnnualized: mode === 'full' ? 0.18 : null } } },
    volSurfaceSummary: {
      iv30d: empty ? null : us.iv, slices, frontSlice: slices[0],
      contracts: expiries.flatMap(e => [...contracts(us, e, 'call'), ...(partial ? [] : contracts(us, e, 'put'))]),
    },
    optionsChain: {
      selectedExpirationDate: empty ? null : expiries[0].date,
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
  if (mode === 'stale') {
    // A cached envelope may still contain dates, prices and ATM quotes after a feed outage.
    assert.ok(arData.expiries[0].calls.length && usData.volSurfaceSummary.contracts.length);
    arData.feedStatus = 'NO_DATA';
    usData.feedMode = 'NO_DATA';
  }
  // Keep April in the expiry catalogue, but load its book only when requested.
  let pending;
  if (mode === 'pending') {
    const surface = usData.volSurfaceSummary, meta = usData.optionsChain.availableExpirations[1];
    const contracts = surface.contracts.filter(row => row.expirationDate === meta.expirationDate);
    pending = {
      status: 'OK', symbol: us.symbol, feedMode: 'LIVE', quoteMode: 'LIVE_NBBO',
      spot: us.spot, asOfUtcSec: asOfUtcSec + 1, contracts, slice: surface.slices[1],
      expirationDate: meta.expirationDate, daysToExpiry: meta.daysToExpiry, expiryMeta: { ...meta },
      syntheticRates: null, volAnalyticsExpiry: null, exposureSummary: null,
    };
    meta.loaded = false;
    surface.slices = [surface.frontSlice];
    surface.contracts = surface.contracts.filter(row => row.expirationDate !== meta.expirationDate);
  }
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
    if (path === '/api/options/expiry' && symbol === us.symbol && pending &&
        params.get('expiration') === pending.expirationDate) return reply(pending);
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

async function openChain(page) {
  await button(page, 'Mostrar navegación').click();
  const nav = page.locator('.qot-main-nav:visible');
  await nav.waitFor();
  await nav.getByRole('button', { name: 'Cadena completa', exact: true }).click();
  await button(page, 'Ver gráfico de AR:GGAL').first().waitFor();
  await finishFrame(page);
}


const el = (root, id) => root.getByTestId('chain-' + id);
const expiry = (page, book) => page.locator('[data-testid="chain-expiry"][data-expiry="' + book.date + '"]');
const atm = root => root.locator('[data-testid="chain-row"][data-atm=true]');
const ticket = page => page.getByText('Ticket de Orden Simulada', { exact: true });
const clean = text => assert.doesNotMatch(text, /undefined|NaN|Infinity|\bnull\b/);

async function fields(root, expectedValues) {
  const values = await root.locator('[data-field]').evaluateAll(nodes =>
    Object.fromEntries(nodes.map(n => [n.dataset.field, [n.dataset.value, n.innerText]])));
  for (const [key, target] of Object.entries(expectedValues)) {
    assert.ok(key in values, key + ' ausente en ' + Object.keys(values).join(', '));
    const [value, display] = values[key];
    if (target === null) {
      assert.equal(value, '', key);
      assert.match(display, /—/, key);
    } else {
      assert.ok(value !== '' && Math.abs(Number(value) - target) <= 1e-9,
        key + ' esperado ' + target + ' obtenido ' + value);
      assert.match(display, /\d/, key);
    }
  }
}

async function verifySummary(page, book) {
  const summary = el(expiry(page, book), 'summary');
  await summary.waitFor();
  const text = await summary.innerText();
  clean(text);
  assert.ok(text.includes(book.atm === ar.spot ? 'ARS' : 'USD'));
  for (const { turnoverM } of [book.call, book.put]) {
    const amount = turnoverM.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    assert.ok(text.includes(amount + ' M'), amount + ' M in ' + text);
  }
  await fields(summary, {
    callLots: book.call.sideLots, putLots: book.put.sideLots,
    callSharePct: book.call.share, putSharePct: book.put.share,
    totalOi: book.oi, maxPainStrike: book.maxPain,
    atmIvPct: book.iv, oneSigmaMoveAbs: book.sigma,
  });
}

async function inspectDetail(page, book, local, screenshot = false, holdings) {
  const section = expiry(page, book);
  const trigger = el(atm(section), 'base');
  await trigger.press('Enter');
  const detail = el(page, 'detail');
  await detail.waitFor();
  assert.equal(await ticket(page).count(), 0);
  clean(await detail.innerText());
  for (const side of ['call', 'put']) {
    const row = book[side];
    await fields(detail, {
      [side + 'Last']: row.timeValue,
      ...(local ? { [side + 'Mark']: row.timeValue } : {}),
      [side + 'Change']: side === 'call' ? 1.15 : -3.78,
      [side + 'Bid']: row.sellCents / 100,
      [side + 'Ask']: row.buyCents / 100,
      [side + 'BidSize']: local ? 17 : null,
      [side + 'AskSize']: local ? 22 : null,
      [side + 'Delta']: row.delta,
      [side + 'Gamma']: book.gamma,
      [side + 'Vega']: book.vega,
      [side + 'Theta']: side === 'call' ? 0.65 : -1.03,
      [side + 'IV']: book.iv,
      [side + 'OI']: row.oi,
      [side + 'Volume']: row.lots,
      [side + 'Rotation']: row.turnover,
      [side + 'Intrinsic']: 0,
      [side + 'TimeValue']: row.timeValue,
      [side + 'TimeValuePct']: row.timePct,
    });
  }
  if (holdings) await fields(detail, holdings);
  assert.doesNotMatch(await detail.locator('[data-field="callTheta"]').innerText(), /[−-]/);
  assert.match(await detail.locator('[data-field="putTheta"]').innerText(), /[−-]/);
  const fits = await detail.evaluate(n => n.scrollWidth <= n.clientWidth + 1);
  assert.ok(fits, 'El detalle desborda horizontalmente');
  if (screenshot) await take(page, 'chain-detail-' + page.viewportSize().width);
  await page.keyboard.press('Escape');
  await detail.waitFor({ state: 'hidden' });
  assert.ok(await trigger.evaluate(n => n === document.activeElement));
}

async function paintedPrices(row, book, showLast) {
  // A registered price can have correct text but a zero-sized host due to CSS containment.
  const readings = await row.locator('.imperative-price-cell > span:last-child').evaluateAll(nodes => nodes.map(host => {
    const cell = host.closest('[data-col]');
    const range = document.createRange();
    range.selectNodeContents(host);
    const text = range.getBoundingClientRect();
    const frames = [host, host.parentElement, cell].map(n => n.getBoundingClientRect());
    return {
      kind: cell.dataset.col, key: cell.parentElement.classList.contains('oc-call') ? 'call' : 'put',
      value: host.innerText, shown: cell.getClientRects().length > 0,
      painted: text.width > 0 && text.height > 0 && frames.every(rect =>
        rect.width > 0 && rect.height > 0 && text.left >= rect.left - 1 && text.right <= rect.right + 1 &&
        text.top >= rect.top - 2 && text.bottom <= rect.bottom + 2),
      frames: frames.map(r => [r.width, r.height]), text: [text.width, text.height],
    };
  }));
  for (const key of ['call', 'put']) {
    for (const kind of showLast ? ['Ask','Bid','Last'] : ['Ask','Bid']) {
      const cell = readings.find(item => item.kind === kind && item.key === key);
      assert.ok(cell?.shown && cell.painted, JSON.stringify(cell));
      const price = kind === 'Last' ? book[key].timeValue : (kind === 'Ask' ? book[key].buyCents : book[key].sellCents) / 100;
      assert.equal(cell.value, price.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    }
  }
}

async function inspectQuote(page, book) {
  const row = atm(expiry(page, book));
  const complete = await button(page, 'Completa').getAttribute('aria-pressed') === 'true';
  await paintedPrices(row, book, complete && page.viewportSize().width >= 720);
  const quotes = await row.locator('[data-quote-id]').evaluateAll(nodes => nodes.map(n => ({
    id: n.dataset.quoteId, symbol: n.dataset.ticker, px: Number(n.dataset.px), text: n.innerText,
  })));
  assert.equal(quotes.length, 4);
  for (const [kind, leg] of [['Call', book.call], ['Put', book.put]]) {
    for (const [action, cents] of [['Compra', leg.buyCents], ['Venta', leg.sellCents]]) {
      const key = [book.atm, kind, action].join(':');
      const quote = quotes.find(entry => entry.id === key);
      assert.equal(quote?.symbol, leg.symbol, key);
      assert.equal(Math.round(quote.px * 100), cents, key);
      const display = (cents / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      assert.ok(quote.text.includes(display), key + ' ' + quote.text + ' ≠ ' + display);
    }
  }
}

async function modes(page, book) {
  const section = expiry(page, book);
  for (const label of ['Griegas', 'Valor tiempo', 'Liquidez', 'Completa']) {
    const control = button(page, label);
    await control.click();
    await finishFrame(page);
    assert.equal(await control.getAttribute('aria-pressed'), 'true');
    const text = await atm(section).innerText();
    clean(text);
    assert.equal(await atm(section).getAttribute('data-strike'), String(book.atm));
    if (label === 'Griegas') {
      assert.match(text, /0,65/);
      assert.doesNotMatch(text, /[−-]0,65/);
      assert.match(text, /[−-]1,03/);
    }
    if (label === 'Liquidez' || label === 'Completa') await inspectQuote(page, book);
    if (page.viewportSize().width === 1440) {
      await el(section, 'viewport').evaluate(n => n.scrollIntoView({ block: 'center' }));
      await take(page, 'chain-' + book.atm + '-' + label.toLowerCase().replace(' ', '-'));
    }
  }
}

async function sweep(page, book) {
  const section = expiry(page, book);
  const viewport = el(section, 'viewport');
  const seen = new Set();
  for (const fraction of [0, 0.5, 1]) {
    await viewport.evaluate((el, n) => { el.scrollTop = (el.scrollHeight - el.clientHeight) * n; }, fraction);
    await finishFrame(page);
    for (const strike of await el(section, 'row').evaluateAll(nodes => nodes.map(el => Number(el.dataset.strike)))) {
      seen.add(strike);
    }
  }
  return [...seen].sort((x, y) => x - y);
}

async function inspectBands(page, book, source) {
  for (const [label, strikes] of Object.entries(book.bands)) {
    const control = button(page, label);
    await control.click();
    await finishFrame(page);
    assert.equal(await control.getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await sweep(page, book), strikes);
    await verifySummary(page, book);
  }
  await button(page, 'Todas').click();
  assert.deepEqual(await sweep(page, book), source.strikes);
  await el(expiry(page, book), 'center').click();
  await finishFrame(page);
}

async function setPositions(page, positions) {
  await page.evaluate(positions => {
    localStorage.setItem('quant_core_positions_v1', JSON.stringify({ positions }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'quant_core_positions_v1' }));
  }, positions);
  await finishFrame(page);
}

async function ticketAndPlanning(page, market) {
  const local = market === 'ar';
  const [first, second] = expected[market];
  const section = expiry(page, first);
  const name = local ? 'Call' : 'Put';
  const leg = local ? first.call : first.put;
  const bid = '[data-quote-id="' + first.atm + ':' + name + ':Venta"]';
  const ask = '[data-quote-id="' + first.atm + ':' + name + ':Compra"]';
  const operate = button(page, 'Operar próxima punta');
  const build = button(page, 'Agregar pata');
  assert.equal(await build.getAttribute('aria-pressed'), 'true');
  await operate.click();
  assert.equal(await operate.getAttribute('aria-pressed'), 'true');
  await button(page, 'Griegas').click();
  await button(page, 'Completa').click();
  assert.equal(await build.getAttribute('aria-pressed'), 'true');
  await operate.click();
  await section.locator(ask).press('Enter');
  const heading = ticket(page);
  await heading.waitFor();
  await page.locator('input[value="' + leg.symbol + '"]').waitFor();
  await button(page, 'Enviar Orden de Compra (' + leg.symbol + ')').waitFor();
  await page.getByText(local ? 'Precio Límite ($ ARS)' : 'Precio Límite (USD)', { exact: true }).waitFor();
  const gross = page.getByText('Monto Bruto (10 lotes × 100)', { exact: true });
  const amount = await gross.locator('..').locator('span').last().innerText();
  assert.equal(Number(amount.replace(/\D/g, '')), leg.buyGrossCents);
  assert.match(amount, local ? /\$/ : /USD/);
  if (!local) {
    assert.equal(await page.getByText(/Derechos BYMA/).count(), 0);
    assert.equal(await page.getByText('DMA BYMA', { exact: true }).count(), 0);
  }
  await take(page, 'chain-ticket-' + market);
  await heading.locator('../../..').getByRole('button').click();
  await heading.waitFor({ state: 'hidden' });
  assert.equal(await build.getAttribute('aria-pressed'), 'true');
  // A quote with the same strike but a different expiry must enter the correct draft.
  const other = expiry(page, second);
  if (await el(other, 'toggle').getAttribute('aria-expanded') === 'false') await el(other, 'toggle').click();
  await other.locator(bid).click();
  const qty = page.getByTestId('planning-qty');
  await qty.first().waitFor();
  assert.equal(await ticket(page).count(), 0);
  assert.ok((await page.getByTestId('planning-expiry').innerText()).includes(second.date));
  assert.equal(await qty.last().inputValue(), '10');
  await button(page, 'Cadena completa').last().click();
  console.log(market + ' | ticket explícito sin envío, retorno al armado y Planificación en otra fecha OK');
}

async function verifyLayout(page, book) {
  const section = expiry(page, book);
  await atm(section).waitFor();
  await finishFrame(page);
  const viewport = el(section, 'viewport');
  const box = await viewport.boundingBox();
  const width = page.viewportSize().width;
  assert.ok(box && box.width >= 220 && box.height > 80 && box.x >= 0 && box.x + box.width <= width);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await viewport.evaluate(n => n.scrollIntoView({ block: 'center' }));
  const check = await atm(section).evaluate(n => {
    const base = n.querySelector('[data-testid="chain-base"]').getBoundingClientRect();
    const rect = n.closest('[data-testid="chain-viewport"]').getBoundingClientRect();
    const quotes = Array.from(n.querySelectorAll('[data-quote-id]'), el => el.getBoundingClientRect());
    return {
      aligned: Math.abs(base.left + base.width / 2 - (rect.left + rect.width / 2)) <= 10,
      contained: quotes.every(q => q.width > 0 && q.left >= rect.left - 1 && q.right <= rect.right + 1),
      visible: base.y >= rect.y - 1 && base.bottom <= rect.bottom + 1,
    };
  });
  assert.deepEqual(check, { aligned: true, contained: true, visible: true });
  await el(section, 'spot').waitFor();
  await inspectQuote(page, book);
}

async function inspectViewport(viewport) {
  const { page, context, errors } = await openWorkspace(viewport);
  const label = viewport.width + 'x' + viewport.height;
  try {
    await openChain(page);
    const [front, next] = expected.ar;
    const second = expiry(page, next);
    await verifySummary(page, front);
    assert.equal(await el(second, 'toggle').getAttribute('aria-expanded'), 'false');
    await atm(expiry(page, front)).waitFor();
    await finishFrame(page);
    await take(page, label + '-apertura');
    await verifyLayout(page, front);
    await take(page, label + '-cadena');
    await inspectDetail(page, front, true, viewport.width === 390 || viewport.width === 1440);
    if (viewport.width === 1440) {
      await button(page, 'Alternar tema claro u oscuro').click();
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      await verifyLayout(page, front);
      await take(page, 'chain-claro');
      await button(page, 'Alternar tema claro u oscuro').click();
      await page.waitForFunction(() => document.documentElement.dataset.theme !== 'light');
      for (const key of ['ar','us']) {
        if (key === 'us') await switchAsset(page, 'US:SPY');
        const [first, other] = expected[key];
        const current = expiry(page, first), later = expiry(page, other);
        if (await el(current, 'toggle').getAttribute('aria-expanded') === 'false') await el(current, 'toggle').click();
        await verifySummary(page, first);
        await setPositions(page, [
          { ticker: first.call.symbol, side: 'Compra', qty: 7 },
          { ticker: first.call.symbol, side: 'Venta', qty: 2 },
          { ticker: first.put.symbol, side: 'Venta', qty: 3 },
          { ticker: other.put.symbol, side: 'Compra', qty: 9 },
        ]);
        await inspectDetail(page, first, key === 'ar', false, { callHoldings: 5, putHoldings: -3 });
        await modes(page, first);
        await inspectBands(page, first, ledger[key][0]);
        if (await el(later, 'toggle').getAttribute('aria-expanded') === 'false') await el(later, 'toggle').press('Enter');
        await verifySummary(page, other);
        await inspectQuote(page, other);
        await inspectDetail(page, other, key === 'ar', false, { callHoldings: 0, putHoldings: 9 });
        await setPositions(page, []);
        await inspectBands(page, other, ledger[key][1]);
        await el(later, 'toggle').press('Enter');
        await el(later, 'viewport').waitFor({ state: 'hidden' });
        console.log(key + ' | dos fechas, tenencia neta, cuatro vistas, tres bandas y detalle contra referencia Python OK');
        await ticketAndPlanning(page, key);
      }
    } else {
      await modes(page, front);
      await inspectBands(page, front, ledger.ar[0]);
    }
    assert.equal(await ticket(page).count(), 0);
    assert.deepEqual(errors, []);
    console.log(label + ' DPR ' + viewport.deviceScaleFactor + ' | ATM, puntas visibles, teclado y detalle OK');
  } catch (error) {
    await take(page, label + '-chain-error');
    throw error;
  } finally { await context.close(); }
}

async function coverage(mode) {
  const { context, page, errors } = await openWorkspace(viewports[1], mode);
  try {
    await openChain(page);
    for (const key of ['ar', 'us']) {
      if (key === 'us') await switchAsset(page, 'US:SPY');
      await finishFrame(page);
      const text = await page.locator('main').innerText();
      clean(text);
      const book = expected[key][0];
      if (mode === 'partial') {
        const section = expiry(page, book);
        await atm(section).waitFor();
        const summary = el(section, 'summary');
        await fields(summary, {
          callLots: book.call.sideLots, putLots: null, callSharePct: null, putSharePct: null, maxPainStrike: null,
        });
        assert.doesNotMatch(await summary.innerText(), /100(?:,0+)?\s*%/);
        assert.match(text, /parcial|incomplet/i);
        assert.equal(await atm(section).locator('[data-quote-id]').count(), 2);
        await el(atm(section), 'base').click();
        const detail = el(page, 'detail');
        await detail.waitFor();
        await fields(detail, { putVolume: null, putOI: null, putIV: null, putDelta: null, putGamma: null, putLast: null });
        await button(page, 'Cerrar detalle').click();
        await detail.waitFor({ state: 'hidden' });
      } else {
        assert.equal(await el(page, 'row').count(), 0);
        assert.equal(await page.locator('[data-quote-id]').count(), 0);
        assert.match(text, /sin (datos|contratos|vencimientos)|no informó/i);
      }
      assert.equal(await ticket(page).count(), 0);
      await take(page, 'chain-' + mode + '-' + key);
    }
    assert.deepEqual(errors, []);
    console.log(mode + ' | GGAL y SPY sin datos inventados OK');
  } finally { await context.close(); }
}

async function pendingExpiry() {
  const { context, page, errors, calls } = await openWorkspace(viewports[1], 'pending');
  try {
    await openChain(page);
    await switchAsset(page, 'US:SPY');
    const [front, other] = expected.us;
    const section = expiry(page, other);
    const toggle = el(section, 'toggle');
    const loads = () => calls.filter(u => u.pathname === '/api/options/expiry');
    await verifySummary(page, front);
    await toggle.waitFor();
    assert.equal(await el(section, 'row').count(), 0);
    assert.equal(loads().length, 0);
    await toggle.press('Enter');
    await verifySummary(page, other);
    await atm(section).waitFor();
    await inspectQuote(page, other);
    await toggle.click();
    await el(section, 'viewport').waitFor({ state: 'hidden' });
    await toggle.click();
    await verifySummary(page, other);
    assert.deepEqual(loads().map(u => u.searchParams.get('expiration')), [other.date]);
    assert.equal(await ticket(page).count(), 0);
    assert.deepEqual(errors, []);
    console.log('SPY | carga puntual del segundo vencimiento, reapertura sin otra consulta OK');
  } finally { await context.close(); }
}

async function longChain() {
  const { context, page, errors } = await openWorkspace(viewports[1], 'long');
  try {
    await openChain(page);
    const book = expected.ar[0];
    const section = expiry(page, book);
    await verifyLayout(page, book);
    const mounted = await el(section, 'row').count();
    assert.ok(mounted > 0 && mounted < 153);
    const list = el(section, 'viewport');
    for (const [end, strike] of [[false, 3360], [true, 6640]]) {
      await list.evaluate((node, end) => { node.scrollTop = end ? node.scrollHeight : 0; }, end);
      const target = section.locator('[data-testid="chain-row"][data-strike="' + strike + '"]');
      await el(target, 'base').press('Enter');
      const detail = el(page, 'detail');
      await detail.waitFor();
      assert.ok((await detail.innerText()).replaceAll('.', '').includes(String(strike)));
      await page.keyboard.press('Escape');
    }
    await el(section, 'center').click();
    await verifyLayout(page, book);
    await take(page, 'chain-153');
    assert.deepEqual(errors, []);
    console.log('GGAL | ' + mounted + ' bases montadas de 153, extremos por teclado y recentrado OK');
  } finally { await context.close(); }
}

try {
  for (const viewport of viewports) await inspectViewport(viewport);
  await pendingExpiry();
  await longChain();
  await coverage('partial');
  await coverage('empty');
  await coverage('stale');
} finally { await browser.close(); }
