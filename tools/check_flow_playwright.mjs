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

// Independent service payloads. AR publishes per-expiry analytics in addition
// to the aggregate, US only publishes the snapshot aggregate in this test.
const ledger = await fixture('flow_browser');
const at = (chain, date) => ledger[chain === us ? 'us' : 'ar'].find(row => row.date === date);
function exposure(book, local = false) {
  const { summary: n } = book;
  return {
    ...(local ? { gexStatus: 'VALID_CONTRACT_OI', currency: 'ARS', isPartial: false } : {}),
    netGex: n.gex, netDex: null, netVex: n.vex, netCex: n.cex,
    vannaRegime: 'SUPPORTIVE_ON_IV_DROP', charmPinStrike: n.pin,
    gammaFlipStatus: 'unique', gammaFlipSpot: n.flip, callWallStrike: n.callWall, putWallStrike: n.putWall,
    quality: { usableContracts: 32, usableOpenInterest: n.oi },
    byStrike: book.strikes.map((strike, i) => ({
      strike, callVolume: book.calls[i], putVolume: book.puts[i], callOi: book.callOi[i], putOi: book.putOi[i],
      callGex: book.callGex[i], putGex: book.putGex[i], netGex: book.gex[i],
      netVannaExposure: book.vex[i], netCharmExposure: book.cex[i],
    })),
  };
}

function engines(book, local = false) {
  const n = book.summary;
  const buyer = n.aggression > 0;
  const agresionTicks = {
    askPct: buyer ? 51 : 36, bidPct: buyer ? 34 : 47, neutralPct: buyer ? 15 : 17,
    netBiasPct: n.aggression, direction: buyer ? 'COMPRADOR' : 'VENDEDOR',
    label: buyer ? 'COMPRADOR +17.0%' : 'VENDEDOR -11.0%', totalNotional: local ? 8660000 : 126000,
    classifiedContracts: 22, method: local ? 'TICK_VARIATION_EOD' : 'LEE_READY_BBO',
  };
  const orderFlow = {
    evaluatedPrints: 22, netDirectionalPremiumUsd: local ? (buyer ? 4321000 : -2300000) : 29400,
    byStrikeFlow: [{ strike: n.pin, netCallAggressiveContracts: n.atmCallNet, netPutAggressiveContracts: n.atmPutNet }],
    ...(local ? {} : { agresionTicks }),
  };
  return {
    ...(local ? { orderFlowArs: orderFlow, netDirectionalPremiumUsdCcl: buyer ? 4321 : -2300 } : { orderFlow }),
    agresionTicks,
    gexCharmPin: { gexCharmPinStrike: n.pin, peakPinStrike: n.pin, eligibleContractsCount: 32 },
    flowAdjustedGex: { callWallStrike: n.callWall, putWallStrike: n.putWall, totalSignedDollarGex: n.gex },
    volOiAnomalies: { evaluatedContracts: 32, anomalies: [{
      strike: n.callWall, contractType: 'call', madLogScore: 4.8, isAnomaly: true,
      contractTicker: (local ? 'GGAL' : 'SPY') + book.date.replaceAll('-', '') + 'C' + n.callWall,
      expiryUtcSec: (local ? ar : us).expirations.find(e => e.date === book.date).at,
    }] },
  };
}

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
      thetaDaily: null, charm: null, vanna: null, askSize: 20, bidSize: 20,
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
  if (mode === 'long') {
    // Expose enough rows to test windowing with a real scroll, not synthetic DOM nodes.
    for (const exp of expiries) {
      for (const side of ['calls', 'puts']) {
        exp[side] = exp[side].flatMap(row => [-40, -30, -20, -10, 0, 10, 20, 30, 40].map(offset => ({
          ...row, strike: row.strike + offset, symbol: row.symbol + '_' + offset,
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
    ...(mode === 'full' ? {
      exposureSummaryByExpiry: Object.fromEntries(ledger.ar.map(row => [row.date, exposure(row, true)])),
      quantEnginesByExpiry: Object.fromEntries(ledger.ar.map(row => [row.date, engines(row, true)])),
      // Front snapshot should never replace an explicitly supplied expiry.
      exposureSummary: exposure(ledger.ar[0], true), quantEngines: engines(ledger.ar[0], true),
      primaryLiquidExpiryCode: ledger.ar[0].date,
    } : { exposureSummary: null, quantEngines: null }),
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
    ...(mode === 'full' ? { exposureSummary: exposure(ledger.us[0]), terminalEngines: engines(ledger.us[0]) } : {}),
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
  const preset = mode === 'scope' ? 'full' : mode;
  const arData = argentina(preset), usData = unitedStates(preset);
  if (mode === 'scope') {
    arData.quantEnginesByExpiry[ledger.ar[1].date] = null;
    const global = usData.exposureSummary;
    global.byStrike.push({ ...global.byStrike[0], strike: 500 });
    global.netGex += global.byStrike[0].netGex;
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

async function openFlujo(page) {
  await button(page, 'Mostrar navegación').click();
  const nav = page.locator('.qot-main-nav:visible');
  await nav.waitFor();
  await nav.getByRole('button', { name: 'Flujo', exact: true }).click();
  await button(page, 'Ver gráfico de AR:GGAL').first().waitFor();
  await finishFrame(page);
}

const flow = (page, id) => page.getByTestId('flow-' + id);
const bars = page => flow(page, 'row');
const chart = page => flow(page, 'chart');
const noTicket = async page => assert.equal(await page.getByText('Ticket de Orden Simulada', { exact: true }).count(), 0);
const numbers = text => (text.match(/[−-]?\d+(?:\.\d{3})*(?:,\d+)?/g) ?? [])
  .map(token => Number(token.replace('−', '-').replaceAll('.', '').replace(',', '.')));
const include = (text, n) => assert.ok(numbers(text).includes(n), 'Falta ' + n + ' en ' + text);
const cleanText = text => assert.doesNotMatch(text, /undefined|NaN|Infinity|\bnull\b/);

async function metric(page, label, expected) {
  await button(page, label).click();
  await finishFrame(page);
  assert.equal(await chart(page).getAttribute('data-metric'), expected);
  await noTicket(page);
}

async function readings(page, book, partial = false) {
  const current = await chart(page).getAttribute('data-metric');
  const seen = new Set();
  const pair = { volume: ['calls', 'puts'], oi: ['callOi', 'putOi'], premium: ['callPremium', 'putPremium'] }[current];
  const series = pair ? (partial ? book[pair[0]] : [...book[pair[0]], ...book[pair[1]]]) : book[current];
  const max = Math.max(...series.map(Math.abs));
  // Read the actual scroller and all mounted rows, also when virtualized.
  const viewport = chart(page);
  for (const fraction of [0, .5, 1]) {
    await viewport.evaluate((node, fraction) => { node.scrollTop = (node.scrollHeight - node.clientHeight) * fraction; }, fraction);
    await finishFrame(page);
    const visible = await bars(page).evaluateAll(nodes => nodes.map(node => ({
      strike: +node.dataset.strike, call: node.dataset.call, put: node.dataset.put,
      net: node.dataset.net, text: node.innerText,
      tracks: [...node.querySelectorAll('.flow-track')].map(track => [
        track.getBoundingClientRect().width, track.querySelector('i').getBoundingClientRect().width,
      ]),
    })));
    assert.ok(visible.length);
    for (const row of visible) {
      cleanText(row.text);
      const i = book.strikes.indexOf(row.strike);
      assert.ok(i >= 0, 'Base ajena al subyacente ' + row.strike);
      seen.add(row.strike);
      assert.equal(row.tracks.length, 2);
      const left = pair ? book[pair[0]][i] : Math.max(-book[current][i], 0);
      const right = pair ? (partial ? 0 : book[pair[1]][i]) : Math.max(book[current][i], 0);
      for (const [side, value] of [left, right].entries()) {
        const [width, bar] = row.tracks[side];
        assert.ok(width > 0 && Math.abs(bar - value / max * width) <= 1, JSON.stringify({ current, row, width, bar, value, max }));
      }
      if (pair) {
        const [c, p] = pair;
        for (const [value, key] of [[row.call, c], [row.put, p]]) {
          if (partial && key === p) {
            assert.equal(value, '');
            assert.match(row.text, /—/);
          } else {
            assert.notEqual(value, '');
            const expected = book[key][i];
            // Premium fixtures are exact to cents. Compare per contract at
            // 1e-9 and verify the whole position including every cent.
            if (current === 'premium') {
              assert.equal(Math.round(Number(value) * 100), expected * 100);
              const lots = key === c ? book.calls[i] : book.puts[i];
              if (lots > 0) assert.ok(Math.abs((Number(value) - expected) / lots) <= 1e-9);
            } else assert.equal(Number(value), expected, JSON.stringify({ row, key, expected }));
          }
        }
      } else {
        assert.notEqual(row.net, '');
        assert.equal(Number(row.net), book[current][i], JSON.stringify(row));
      }
    }
    if (seen.size === book.strikes.length) break;
  }
  assert.equal(seen.size, book.strikes.length);
  await viewport.evaluate(node => { node.scrollTop = (node.scrollHeight - node.clientHeight) / 2; });
  await finishFrame(page);
}

async function verifyHeader(page, book) {
  const expected = book.summary;
  await flow(page, 'summary').waitFor();
  for (const field of ['volume', 'oi', 'aggression']) include(await flow(page, field).innerText(), expected[field]);
  const gamma = await flow(page, 'gex').innerText();
  assert.match(gamma, /\d/);
  if (expected.gex < 0) assert.match(gamma, /[−-]/);
  const levels = await flow(page, 'levels').innerText();
  for (const label of [/call wall/i, /put wall/i, /zero gamma/i]) assert.match(levels, label);
  for (const price of [expected.callWall, expected.putWall, expected.flip]) include(levels, price);
  assert.ok((await page.getByTestId('planning-expiry').innerText()).includes(book.date));
  cleanText(await page.locator('main').innerText());
}

async function checkPeriods(page) {
  for (const label of ['Anterior', 'Vencimiento']) {
    await button(page, label).click();
    await flow(page, 'period-unavailable').waitFor();
    assert.ok((await flow(page, 'period-unavailable').innerText()).length > 24);
    assert.equal(await flow(page, 'summary').count(), 0);
    assert.equal(await chart(page).count(), 0);
  }
  await button(page, 'Hoy').click();
  await flow(page, 'summary').waitFor();
  await noTicket(page);
}

async function switchExpiry(page, date) {
  await page.getByTestId('planning-expiry').click();
  await page.getByRole('button', { name: new RegExp(date) }).click();
  await finishFrame(page);
  assert.ok((await page.getByTestId('planning-expiry').innerText()).includes(date));
}

async function chooseStrike(page, book, keyboard) {
  const strike = book.strikes[10];
  const target = page.locator('[data-testid="flow-row"][data-strike="' + strike + '"]');
  if (keyboard) await target.press('Enter');
  else await target.click();
  await finishFrame(page);
  include(await flow(page, 'selected').innerText(), strike);
  await noTicket(page);
}

async function diagnostics(page, local, term) {
  const detail = flow(page, 'diagnostics');
  const toggle = detail.locator('summary').first();
  if (!await detail.evaluate(node => node.open)) await toggle.press('Enter');
  const text = await detail.innerText();
  cleanText(text);
  for (const label of [/delta/i, /prima/i, /MAD|anomal/i, /vanna/i, /charm/i]) assert.match(text, label);
  include(text, local ? (term ? -2300000 : 4321000) : 29400);
  if (local) include(text, term ? -2300 : 4321);
  include(text, 4.8);
  await toggle.press('Enter');
}

async function desktop(page) {
  for (const market of ['ar', 'us']) {
    const local = market === 'ar';
    const chain = local ? ar : us;
    if (!local) await switchAsset(page, 'US:SPY');
    const [first, second] = ledger[market];
    await metric(page, 'Volumen', 'volume');
    await verifyHeader(page, first);
    assert.match(await flow(page, 'source').innerText(), local ? /cierre|EOD/i : /snapshot|BBO/i);
    await readings(page, first);
    await chooseStrike(page, first, true);
    await button(page, 'Centrar spot').click();
    await finishFrame(page);
    include(await flow(page, 'selected').innerText(), chain.spot);
    const netAggression = flow(page, 'selected').getByRole('row').filter({ hasText: 'Agresión neta' });
    assert.deepEqual(numbers(await netAggression.innerText()), [first.summary.atmCallNet, first.summary.atmPutNet]);
    assert.equal(await page.locator('[data-testid="flow-row"][data-atm=true]').getAttribute('aria-pressed'), 'true');
    await metric(page, local ? 'ARS' : 'USD', 'premium');
    await readings(page, first);
    await metric(page, 'Lotes', 'volume');
    await metric(page, 'Interés abierto', 'oi');
    await readings(page, first);
    for (const key of ['GEX', 'VEX', 'CEX']) {
      await metric(page, key, key.toLowerCase());
      await readings(page, first);
      include(await flow(page, 'spot').innerText(), chain.spot);
      include(await flow(page, 'flip').innerText(), first.summary.flip);
      const ordering = await chart(page).locator('[data-testid]').evaluateAll(nodes => nodes.map(el => el.dataset.strike ?? el.dataset.testid));
      const index = ordering.indexOf(String(chain.spot));
      assert.deepEqual(ordering.slice(index - 2, index + 1), ['flow-flip', 'flow-spot', String(chain.spot)]);
      if (key === 'GEX') {
        await chart(page).evaluate(el => el.scrollIntoView({ block: 'center' }));
        await take(page, 'flow-' + chain.symbol + '-gex');
      }
    }
    await diagnostics(page, local, 0);
    await checkPeriods(page);
    await switchExpiry(page, second.date);
    await metric(page, 'Volumen', 'volume');
    await readings(page, second);
    include(await flow(page, 'volume').innerText(), second.summary.volume);
    include(await flow(page, 'oi').innerText(), second.summary.oi);
    if (local) {
      await verifyHeader(page, second);
      assert.deepEqual(numbers(await netAggression.innerText()), [second.summary.atmCallNet, second.summary.atmPutNet]);
      await metric(page, 'VEX', 'vex');
      await readings(page, second);
      await metric(page, 'CEX', 'cex');
      await readings(page, second);
      await diagnostics(page, true, 1);
    } else {
      const text = await page.locator('main').innerText();
      assert.match(text, /global|agregad|conjunto|general|snapshot|todos los vencimientos/i);
    }
    await switchExpiry(page, first.date);
    await verifyHeader(page, first);
    console.log(chain.symbol + ' | lotes, primas, OI, GEX, VEX, CEX, niveles, agresión, diagnóstico y dos vencimientos OK');
  }
}

async function inspect(viewport) {
  const label = viewport.width + 'x' + viewport.height;
  const { context, page, calls, errors } = await openWorkspace(viewport);
  try {
    await openFlujo(page);
    const first = ledger.ar[0];
    await bars(page).first().waitFor();
    await verifyHeader(page, first);
    const box = await chart(page).boundingBox();
    assert.ok(box && box.width > 180 && box.height > 90 && box.x >= 0 && box.x + box.width <= viewport.width,
      JSON.stringify(box));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await flow(page, 'summary').evaluate(el => el.scrollIntoView({ block: 'center' }));
    await take(page, label + '-flujo');
    if (viewport.width === 390) {
      await chart(page).evaluate(el => el.scrollIntoView({ block: 'center' }));
      await take(page, 'flow-movil-bases');
    }
    await chooseStrike(page, first, false);
    await metric(page, 'Interés abierto', 'oi');
    include(await flow(page, 'selected').innerText(), first.strikes[10]);
    assert.equal(await page.locator('[data-testid="flow-row"][data-strike="' + first.strikes[10] + '"]').getAttribute('aria-pressed'), 'true');
    await metric(page, 'Volumen', 'volume');
    if (viewport.width === 1440) {
      await button(page, 'Alternar tema claro u oscuro').click();
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      await page.locator('main').evaluate(el => el.scrollTo(0,0));
      await take(page, 'flow-claro');
      await verifyHeader(page, first);
      await button(page, 'Alternar tema claro u oscuro').click();
      await page.waitForFunction(() => document.documentElement.dataset.theme !== 'light');
      await desktop(page);
      assert.ok(calls.some(u => u.pathname === '/api/snapshot' && u.searchParams.get('symbol') === 'SPY'));
    } else {
      await metric(page, 'Interés abierto', 'oi');
      await readings(page, first);
      await metric(page, 'GEX', 'gex');
      await readings(page, first);
      await checkPeriods(page);
    }
    await noTicket(page);
    assert.deepEqual(errors, []);
    console.log(label + ' DPR ' + viewport.deviceScaleFactor + ' | resumen, selección, distribución y períodos OK');
  } catch (error) {
    await take(page, label + '-flow-error');
    throw error;
  } finally { await context.close(); }
}

async function coverage(mode) {
  const { context, page, errors } = await openWorkspace(viewports[1], mode);
  try {
    await openFlujo(page);
    for (const key of ['AR:GGAL', 'US:SPY']) {
      if (key === 'US:SPY') await switchAsset(page, key);
      await finishFrame(page);
      const text = await page.locator('main').innerText();
      cleanText(text);
      assert.doesNotMatch(text, /100(?:,0+)?\s*%\s*(?:de )?calls|calls\s*100(?:,0+)?\s*%/i);
      const status = await page.locator('.options-status').innerText();
      assert.doesNotMatch(status, /Cargando datos en vivo/);
      if (mode === 'partial') {
        assert.match(status, /Cobertura parcial/);
        const book = ledger[key.slice(0,2).toLowerCase()][0];
        await metric(page, 'Volumen', 'volume');
        await readings(page, book, true);
        await metric(page, 'Interés abierto', 'oi');
        await readings(page, book, true);
        assert.match(text, /parcial|incomplet/i);
      } else {
        assert.equal(await bars(page).count(), 0);
        assert.match(status, /Sin datos de opciones/);
        assert.match(await flow(page, 'no-data').innerText(), /no informó contratos/);
      }
      assert.equal(await flow(page, 'flip').count(), 0);
      await noTicket(page);
      await take(page, 'flow-' + mode + '-' + key.slice(0, 2));
    }
    assert.deepEqual(errors, []);
    console.log(mode + ' | GGAL y SPY sin datos inventados ni órdenes OK');
  } finally { await context.close(); }
}

async function checkScopes() {
  const { context, page, errors } = await openWorkspace(viewports[1], 'scope');
  try {
    await openFlujo(page);
    await verifyHeader(page, ledger.ar[0]);
    assert.match(await flow(page, 'source').innerText(), new RegExp(ledger.ar[0].date));
    await switchExpiry(page, ledger.ar[1].date);
    include(await flow(page, 'volume').innerText(), ledger.ar[1].summary.volume);
    assert.equal(await flow(page, 'aggression').innerText(), '—');
    assert.doesNotMatch(await chart(page).innerText(), /\bPIN\b/);
    assert.doesNotMatch(await flow(page, 'selected').innerText(), /Agresión neta/);
    await switchAsset(page, 'US:SPY');
    await metric(page, 'GEX', 'gex');
    assert.match(await flow(page, 'source').innerText(), /global/i);
    assert.match(await flow(page, 'scope').innerText(), /1 fuera del gráfico/);
    assert.match(await flow(page, 'flip').innerText(), /global/i);
    assert.doesNotMatch(await chart(page).innerText(), /\bPIN\b/);
    assert.deepEqual(errors, []);
    console.log('GGAL y SPY | vencimiento sin motor propio y exposición global con bases externas OK');
  } finally { await context.close(); }
}

async function longChain() {
  const { context, page, errors } = await openWorkspace(viewports[1], 'long');
  try {
    await openFlujo(page);
    await bars(page).first().waitFor();
    await flow(page, 'spot').waitFor();
    include(await flow(page, 'volume').innerText(), ledger.ar[0].summary.volume * 9);
    const count = await bars(page).count();
    assert.ok(count < ledger.ar[0].strikes.length * 9);
    const list = chart(page);
    const [initial, atm] = await Promise.all([list.boundingBox(), page.locator('[data-testid="flow-row"][data-atm=true]').boundingBox()]);
    assert.ok(initial && atm && Math.abs(initial.y + initial.height / 2 - atm.y - atm.height / 2) <= 1);
    for (const [end, strike] of [[false, 3360], [true, 6640]]) {
      await list.evaluate((node, end) => { node.scrollTop = end ? node.scrollHeight : 0; }, end);
      const target = page.locator('[data-testid="flow-row"][data-strike="' + strike + '"]');
      await target.press('Enter');
      await finishFrame(page);
      include(await flow(page, 'selected').innerText(), strike);
    }
    await button(page, 'Centrar spot').click();
    await finishFrame(page);
    include(await flow(page, 'selected').innerText(), ar.spot);
    const [frame, spot] = await Promise.all([list.boundingBox(), flow(page, 'spot').boundingBox()]);
    assert.ok(frame && spot && spot.y >= frame.y && spot.y + spot.height <= frame.y + frame.height);
    await noTicket(page);
    assert.deepEqual(errors, []);
    console.log('GGAL | 153 bases, virtualización, extremos de la lista y recentrado OK');
  } finally { await context.close(); }
}

try {
  for (const viewport of viewports) await inspect(viewport);
  await checkScopes();
  await longChain();
  await coverage('partial');
  await coverage('empty');
} finally { await browser.close(); }
