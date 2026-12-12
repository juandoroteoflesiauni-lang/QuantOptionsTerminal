import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const fixture = async name => JSON.parse(await readFile(new URL('../fixtures/' + name + '.json', import.meta.url), 'utf8'));
const { viewports } = await fixture('chart_first_shell_reference');
const { universe, spyDaily } = await fixture('instrument_search_ui');
const { ar, us, asOfUtcSec } = await fixture('planning_browser');
const oracle = await readFile(new URL('../fixtures/volatility_browser.json', import.meta.url));
assert.deepEqual(execFileSync('python', [fileURLToPath(new URL('./gen_volatility_browser.py', import.meta.url)), '--stdout']), oracle);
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
      ? { ...common, ticker: code, quoteTimestampUtcSec: asOfUtcSec, ownIv: atm(chain, exp) / 100, mid, lastPrice: mid }
      : { ...common, symbol: code, underlying: ar.symbol, expiryCode: exp.date, daysToExpiry: exp.days,
        askSize: 22, bidSize: 17, mark: mid, last: mid, iv: atm(chain, exp) / 100, intrinsic, extrinsic: mid - intrinsic, rho: null, contractMultiplier: 100,
        source: 'MODEL', quoteAsOfUtcSec: asOfUtcSec };
  });
}

const atm = (chain, term) => chain.iv * 100 + (term === chain.expirations[0] ? 0 : chain === ar ? 2.5 : -3.5);
const wing = (iv, offset) => iv - offset / 4 + offset ** 2 / 100;

// These are service DTOs, not production helpers. Dates and prices come from planning_browser.
function smile(chain, term, onlyOtm) {
  const level = atm(chain, term);
  const points = side => term.quotes.map(q => {
    const moneynessPct = 100 * (q.strike / chain.spot - 1);
    return {
      strike: q.strike, ...q[side], moneynessPct, ivPct: wing(level, moneynessPct),
      isOtm: side === 'call' ? q.strike >= chain.spot : q.strike <= chain.spot,
      volume: 15, openInterest: 300, isShortDteItm: false,
    };
  }).filter(p => !onlyOtm || p.isOtm);
  return {
    status: 'OK', onlyOtm, isShortDteSlice: false, excludedItmCount: 0,
    callPoints: points('call'), putPoints: points('put'),
    compositeOtmPoints: term.quotes.map(({ strike }) => {
      const moneynessPct = 100 * (strike / chain.spot - 1);
      return { strike, moneynessPct, ivPct: wing(level, moneynessPct),
        sourceSide: strike < chain.spot ? 'PUT' : strike > chain.spot ? 'CALL' : 'ATM_AVG' };
    }),
    atmIvPct: level, callWingAvgIvPct: level - 1, putWingAvgIvPct: level + 3, callVsPutSkewPp: -4,
    iv25DeltaCallPct: level - 0.5, iv25DeltaPutPct: level + 2, riskReversal25DeltaPp: -2.5,
  };
}

function matrix(chain) {
  const offsetsPct = [-10, -7.5, -5, -2.5, 0, 2.5, 5, 7.5, 10];
  return {
    status: 'OK', offsetsPct, termRegime: chain === ar ? 'CONTANGO' : 'BACKWARDATION',
    termSpreadPp: atm(chain, chain.expirations[1]) - atm(chain, chain.expirations[0]),
    rows: chain.expirations.map(e => ({
      expiryCode: e.date, expiryLabel: e.date, daysToExpiry: e.days, atmIvPct: atm(chain, e),
      cells: offsetsPct.map(offsetPct => ({ offsetPct, ivPct: wing(atm(chain, e), offsetPct) })),
    })),
  };
}

function history(chain) {
  const current = chain === ar ? 41 : 22;
  const historySeries = Array.from({ length: 84 }, (_, index) => {
    const d = index - 83;
    const time = asOfUtcSec + (d + 2 * Math.floor(d / 5)) * 86400;
    return { time, date: new Date(time * 1000).toISOString().slice(0, 10),
      close: chain.spot * (1 + 0.04 * Math.sin(d / 15)), rvPct: current + Math.sin(d / 9) * 6 + Math.sin(d / 2) };
  });
  const seasonalityMonths = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic']
    .map((monthLabel, i) => ({ monthIndex: i + 1, monthLabel, tradingDays: 60, monthsSampled: 3,
      meanDailyReturnPct: (i - 5) / 50, avgMonthlyReturnPct: (i - 5) / 3, annualizedVolPct: current + i % 5,
      positiveMonthRatePct: i % 2 === 0 ? 66.67 : 33.33 }));
  const quantiles = { minPct: current - 7, p20Pct: current - 4, p40Pct: current - 2, medianPct: current,
    p60Pct: current + 2, p80Pct: current + 4, maxPct: current + 7 };
  const edges = [quantiles.minPct, quantiles.p20Pct, quantiles.p40Pct, quantiles.p60Pct, quantiles.p80Pct, quantiles.maxPct];
  const buckets = ['VERY_LOW', 'LOW', 'NORMAL', 'HIGH', 'EXTREME'].map((id, i) => ({
    id, label: ['Muy baja', 'Baja', 'Normal', 'Alta', 'Extrema'][i], rangeLabel: edges[i] + '–' + edges[i + 1] + '%',
    minBoundPct: edges[i], maxBoundPct: edges[i + 1], occurrences: 10 + i,
    avgVolChange30dPts: 2 - i, avgUnderlyingReturn30dPct: i / 5, pctVolDecreased: 30 + i * 10,
    isCurrent: i === (chain === ar ? 4 : 2),
  }));
  return {
    status: 'OK', barsUsed: 750, historyObservations: historySeries.length, pairedObservations: 60,
    currentEvalVolPct: chain.iv * 100, latestRv20Pct: current - 2, latestRv23Pct: current,
    latestRv60Pct: current + 1, vrpVsRv23Pts: chain.iv * 100 - current, ivRank: 71, ivPercentile: 62,
    operativeRegime: { code: 'NEUTRAL_SELECTIVO', label: 'Neutral', rationale: 'Muestra histórica' },
    quantiles, historySeries, buckets, seasonalityMonths,
    extremeSessions: [{ ...historySeries[20], logReturnPct: -8.8, simpleReturnPct: -8.42, zScore: -3.75, direction: 'DOWN' }],
  };
}

function cone(chain, term) {
  const spot = chain.spot;
  const daily = atm(chain, term) / Math.sqrt(252);
  const move = atm(chain, term) * Math.sqrt(term.days / 365);
  const width = move / 100;
  const density = (z, strike) => Math.exp(-0.5 * z * z) / (Math.sqrt(2 * Math.PI) * strike * width);
  return { status: 'OK', dailyMoveAbs: daily * spot / 100, dailyMovePct: daily, horizonMove1SigmaPct: move,
    upper1Sigma: spot * Math.exp(width), lower1Sigma: spot * Math.exp(-width),
    upper2Sigma: spot * Math.exp(2 * width), lower2Sigma: spot * Math.exp(-2 * width),
    probQAboveSpotPct: 52.4, probQBelowMinus10Pct: 8.1,
    comparisonNodes: Array.from({ length: 41 }, (_, i) => {
      const z = (i - 20) / 7;
      const strike = spot * Math.exp(z * width + chain.rate * term.days / 365 - 0.5 * width * width);
      return { strike, densityQ: density(z - 0.2, strike), lognormalDensity: density(z, strike),
        probAboveQ: 1 / (1 + Math.exp(1.7 * (z - 0.2))) };
    }),
  };
}

function parity(chain, term, rate) {
  const iv = atm(chain, term);
  return { status: 'OK', impliedRateStatus: 'OK', daysToExpiry: term.days, benchmarkTeaPct: rate,
    benchmarkLabel: chain === ar ? 'TAMAR' : 'Treasury', medianMidTeaPct: rate, medianTeaTomadoraPct: rate + 1,
    medianTeaColocadoraPct: rate - 1, bestColocadoraStrike: term.quotes[12].strike,
    bestColocadoraTeaPct: rate + 1, bestTomadoraStrike: term.quotes[4].strike, bestTomadoraTeaPct: rate - 1,
    strikes: term.quotes.slice(4, 13).map(({ strike, call, put }, i) => ({
      strike, callIvPct: iv, putIvPct: iv + 1, ivSpreadPp: -1, callBid: call.bid, callAsk: call.ask,
      callMid: call.mid, putBid: put.bid, putAsk: put.ask, putMid: put.mid,
      syntheticForwardMid: strike + call.mid - put.mid, midImpliedTeaPct: rate + i / 2 - 2,
      teaTomadoraPct: rate + i / 2 - 1, teaColocadoraPct: rate + i / 2 - 3,
      canLendAboveBenchmark: i > 6, canBorrowBelowBenchmark: i < 2, edgeColocadoraBps: 50 * i - 300,
      edgeTomadoraBps: 100 - 50 * i,
    })),
  };
}

function structures(chain, term) {
  const [low, left, center, right, high] = term.quotes.slice(6, 11);
  const ratio = (side, q) => {
    const longPrice = center[side].ask, shortPrice = q[side].bid;
    const netCash1x2 = 2 * shortPrice - longPrice;
    return { side: side.toUpperCase(), targetOffsetPct: 5, longStrike: center.strike, longPrice,
      shortStrike: q.strike, shortMoneynessPct: 100 * (q.strike / chain.spot - 1), shortPrice, priceSource: 'BBO',
      otmLotsPerBought: longPrice / shortPrice, netCash1x2,
      outerBreakeven1x2: 2 * q.strike - center.strike + (side === 'call' ? 1 : -1) * netCash1x2 };
  };
  function item(id, name, legs, debit) {
    const strikes = legs.map(q => q.strike);
    const width = Math.abs(strikes[1] - strikes[0]), maxProfit = width - debit;
    return { id, name, strikes, legsLabel: id === 'BEAR_PUT_5' ? '+1 Put ' + center.strike + ' / -1 Put ' + left.strike : strikes.join(' / '), priceSource: 'BBO', width, netDebit: debit,
      maxProfit, maxRisk: debit, costPctOfMaxProfit: debit / maxProfit * 100, costPctOfWidth: debit / width * 100,
      rewardRiskRatio: maxProfit / debit, breakevenLow: id === 'BEAR_PUT_5' ? center.strike - debit : strikes[0] + debit,
      breakevenHigh: legs.length === 3 ? strikes[2] - debit : null, bs2002HistoricalPercentile: 64.3,
      bs2002HistoricalMinPct: 12, bs2002HistoricalMedianPct: 25, bs2002HistoricalMaxPct: 87, bs2002HistoricalObs: 67 };
  }
  return { status: 'OK', callRatios: [ratio('call', high)], putRatios: [ratio('put', low)], structures: [
    item('BULL_CALL_5', 'Bull Call', [center, high], center.call.ask - high.call.bid),
    item('BEAR_PUT_5', 'Bear Put', [left, center], center.put.ask - left.put.bid),
    item('BUTTERFLY_SYM', 'Butterfly', [left, center, right], left.call.ask + right.call.ask - 2 * center.call.bid),
  ] };
}

function dual() {
  return { status: 'OK', arUnderlying: ar.symbol, adrTicker: ar.symbol, adrRatio: 10, bymaSpotArs: ar.spot,
    adrSpotUsd: 40, cclImplicit: 1250, bymaExpiryCode: ar.expirations[0].date,
    bymaDays: 18, opraExpiryDate: ar.expirations[0].date, opraDays: 18,
    cclAnnualVolPct: 15, corrAdrCcl: 0.2, bymaAtmIvPct: 48, opraAtmIvPct: 39,
    theoreticalAtmIvPct: 44.5, atmSpreadBymaVsOpraPp: 9, atmSpreadBymaVsTheoreticalPp: 3.5,
    nodes: [-10, -5, 0, 5, 10].map(x => ({ offsetPct: x, bymaIvPct: wing(48, x), opraAdrIvPct: wing(39, x),
      theoreticalBymaIvPct: wing(44.5, x), spreadBymaMinusOpraPp: 9, spreadBymaMinusTheoreticalPp: 3.5 })),
  };
}

function engines(chain, mode) {
  if (mode === 'empty') return null;
  const rate = Math.expm1(chain.rate) * 100;
  const partial = mode === 'partial';
  const terms = partial ? chain.expirations.slice(0, 1) : chain.expirations;
  const expiriesByCode = Object.fromEntries(terms.map(term => {
    const smileOtmOnly = smile(chain, term, true);
    const priorSmile = { dateKey: '2026-02-23', tradingDaysAgo: 5, atmIvPct: smileOtmOnly.atmIvPct - 2,
      compositeOtmPoints: smileOtmOnly.compositeOtmPoints.map(p => ({ ...p, ivPct: p.ivPct - 2 })) };
    return [term.date, {
      expiryCode: term.date, expirationDate: term.date, daysToExpiry: term.days,
      smileOtmOnly, smileAll: smile(chain, term, false), priorSmile: partial ? null : priorSmile,
      expectedCone: cone(chain, term),
      parity: { ...parity(chain, term, rate), impliedRateStatus: partial ? 'NO_DATA' : 'OK' },
      ratiosAndStructures: structures(chain, term),
    }];
  }));
  return { volAnalyticsSuite: {
    status: 'OK', market: chain === ar ? 'BYMA' : 'US', underlying: chain.symbol, spot: chain.spot,
    rateContinuous: chain.rate, rateTeaPct: rate, benchmarkLabel: chain === ar ? 'TAMAR' : 'Treasury', dividendYield: 0,
    activeExpiryCode: chain.expirations[0].date, hasDualAdr: chain === ar,
    nonDualMessage: chain === ar ? null : 'SPY no tiene ADR dual.', dualSurface: chain === ar ? dual() : null,
    moneynessMatrixOtm: matrix(chain), moneynessMatrixAll: matrix(chain), historicalConditional: history(chain),
    rvWindows: Object.fromEntries(['rv20', 'rv60', 'rv120'].map((key, i) => [key, {
      minPct: 12, p25Pct: 18, medianPct: 26, p75Pct: 47, maxPct: 59, currentPct: (chain === ar ? 39 : 20) + i * 3,
      observations: 64 - 10 * i,
    }])),
    expiriesByCode,
  } };
}

function orats(mode) {
  if (mode !== 'full') return { symbol: us.symbol, status: 'NO_DATA', cacheState: 'UNAVAILABLE', asOfUtcSec,
    stale: false, reason: 'Cobertura ORATS no disponible', surface: null, ivRank: null };
  return {
    status: 'OK', symbol: us.symbol, asOfUtcSec, cacheState: 'HIT', stale: false, reason: null, cacheAgeMs: 0,
    surface: { ticker: us.symbol, status: 'OPERATIONAL', source: 'ORATS_DELAYED_CORE', tradeDate: '2026-03-02',
      stockPrice: us.spot, smvVol: 0.22, iv20d: 0.215, iv30d: 0.234, exErnIv30d: 0.207, impliedMove: 0.036, strikes: [] },
    ivRank: { status: 'OPERATIONAL', source: 'ORATS_IV_RANK', row: {
      ticker: us.symbol, tradeDate: '2026-03-02', iv: us.iv, ivRank1m: 40, ivPct1m: 54,
      ivRank1y: 68.4, ivPct1y: 74.1, updatedAtUtcSec: asOfUtcSec,
    } },
  };
}

function argentina(mode) {
  const empty = mode === 'empty';
  const partial = mode === 'partial';
  const expiries = empty ? [] : ar.expirations.map(exp => ({
    expiryCode: exp.date, expiryLabel: exp.date, expirationDate: exp.date, expiryUtcSec: exp.at,
    days: exp.days, ivAtm: atm(ar, exp) / 100, strikes: exp.quotes.map(q => q.strike), loaded: true,
    calls: contracts(ar, exp, 'call'), puts: partial ? [] : contracts(ar, exp, 'put'),
    riskReversal25: null, butterfly25: null, butterflyArbitrageFree: true,
  }));
  return {
    asOfUtcSec, feedStatus: empty ? 'NO_DATA' : partial ? 'PARTIAL' : 'EOD_CIERRE',
    market: 'AR', underlying: ar.symbol, spot: empty ? null : ar.spot, expiries,
    continuousRate: ar.rate, rateTna: 100 * Math.expm1(ar.rate), dividendYield: 0, lotSize: 100,
    settlement: 'T+0', exerciseCutoffArt: '15:30 ART', providerErrors: [],
    primaryLiquidExpiryCode: expiries[0]?.expiryCode, exposureSummary: null, quantEngines: engines(ar, mode),
    realizedVol20d: partial || empty ? null : 0.39, historicalCloses: partial || empty ? [] : ar.history,
    termStructure: expiries.map(e => ({ atm: e.ivAtm, label: e.expirationDate, days: e.days, expiryCode: e.expiryCode })),
  };
}

function unitedStates(mode) {
  const partial = mode === 'partial', empty = mode === 'empty';
  const expiries = empty ? [] : us.expirations;
  const slices = expiries.map(e => ({
    expirationDate: e.date, expirySec: e.at, timeToExpiryDays: e.days, ivAtm: atm(us, e) / 100,
    rate: us.rate, dividendYield: 0, isButterflyArbitrageFree: true,
  }));
  return {
    asOfUtcSec, symbol: us.symbol, status: empty ? 'NO_DATA' : 'OK',
    feedMode: empty ? 'NO_DATA' : partial ? 'PARTIAL' : 'LIVE', marketContext: { unifiedQuotes: [] },
    terminalEngines: engines(us, mode),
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
  if (mode === 'stale' || mode === 'orats-only') {
    // A cached envelope may still contain dates, prices and ATM quotes after a feed outage.
    assert.ok(arData.expiries[0].calls.length && usData.volSurfaceSummary.contracts.length);
    arData.feedStatus = 'NO_DATA';
    usData.feedMode = 'NO_DATA';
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
    if (path === '/api/us/vol-surface' && symbol === us.symbol) return reply(orats(mode === 'orats-only' ? 'full' : mode));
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

async function openVolatility(page) {
  await button(page, 'Mostrar navegación').click();
  const nav = page.locator('.qot-main-nav:visible');
  await nav.waitFor();
  await nav.getByRole('button', { name: 'Volatilidad', exact: true }).click();
  await button(page, 'Ver gráfico de AR:GGAL').first().waitFor();
  await workspace(page).waitFor();
  await finishFrame(page);
}


const workspace = page => page.getByTestId('vol-workspace');
const panel = (page, tab) => workspace(page).locator('[data-vol-panel="' + tab + '"]');
const expiry = (page, ref) => workspace(page).locator('[data-vol-expiry="' + ref.date + '"]');
const chart = (page, name) => workspace(page).locator('[data-vol-chart="' + name + '"]');
const close = (actual, target, label) => assert.ok(actual !== null && actual !== '' &&
  Math.abs(Number(actual) - target) <= 1e-9, label + ' esperado ' + target + ' obtenido ' + actual);
const clean = text => assert.doesNotMatch(text, /undefined|NaN|Infinity|\bnull\b/);
const painted = async locator => {
  await locator.waitFor();
  const box = await locator.boundingBox();
  assert.ok(box && box.width > 2 && box.height > 2, String(locator));
};

async function layout(page) {
  await finishFrame(page);
  const root = workspace(page);
  clean(await root.innerText());
  const status = await root.evaluate(n => {
    const b = n.getBoundingClientRect();
    return {
      pageOverflow: document.documentElement.scrollWidth - innerWidth,
      sectionOverflow: n.scrollWidth - n.clientWidth,
      left: b.x, right: b.right, width: innerWidth,
      invalid: Array.from(n.querySelectorAll('svg [d], svg [points], svg [cx]'))
        .filter(el => /NaN|Infinity|undefined/.test(el.outerHTML)).length,
    };
  });
  assert.ok(status.pageOverflow <= 1 && status.sectionOverflow <= 1 &&
    status.left >= -1 && status.right <= status.width + 1, JSON.stringify(status));
  assert.equal(status.invalid, 0, 'Coordenadas SVG inválidas');
  assert.equal(await page.getByText('Ticket de Orden Simulada', { exact: true }).count(), 0);
}

async function select(page, tab) {
  const target = workspace(page).locator('[data-vol-tab="' + tab + '"]');
  await target.press('Enter');
  const selected = panel(page, tab);
  await painted(selected);
  assert.equal(await workspace(page).locator('[data-vol-panel]:visible').count(), 1);
  await layout(page);
  return selected;
}

async function metrics(page, ref) {
  await workspace(page).locator('[data-vol-expiry="' + ref.date + '"][aria-pressed=true]').waitFor();
  for (const [field, value] of Object.entries(ref.metrics)) {
    const cell = workspace(page).locator('[data-field="' + field + '"]');
    await painted(cell);
    close(await cell.getAttribute('data-value'), value, field);
    const shown = (await cell.innerText()).replaceAll('−', '-').replaceAll(/\s/g, '');
    assert.match(shown, /\d/, field + ' no se ve');
    if (value < 0) assert.ok(shown.includes('-'), shown);
    if (value === 0) assert.ok(shown.includes('0'), shown);
  }
}

async function plot(page, name) {
  const graph = chart(page, name);
  await painted(graph);
  const box = await graph.boundingBox();
  assert.ok(box.width >= 200 && box.height >= 70, name + ' ' + JSON.stringify(box));
  const ink = await graph.locator('path[d], polyline, polygon').evaluateAll(nodes =>
    nodes.some(n => n.getTotalLength() > 10 && n.getBoundingClientRect().width > 25));
  assert.ok(ink, name + ' sin trazos visibles');
  const overlap = await graph.locator('text').evaluateAll(labels => {
    const boxes = labels.map(l => l.getBoundingClientRect());
    return boxes.some((a,i) => boxes.slice(i + 1).some(b =>
      Math.min(a.bottom,b.bottom) > Math.max(a.top,b.top) && Math.min(a.right,b.right) > Math.max(a.left,b.left)));
  });
  assert.equal(overlap, false, name + ' tiene etiquetas superpuestas');
  assert.equal(await graph.getAttribute('role'), 'slider');
  await graph.evaluate(n => n.scrollIntoView({ block: 'center' }));
  await graph.press('Home');
  assert.equal(await graph.getAttribute('aria-valuenow'), '1');
  const first = await graph.getAttribute('aria-valuetext');
  assert.ok(first && /\d/.test(first), name + ' sin lectura accesible');
  await graph.press('ArrowRight');
  assert.equal(await graph.getAttribute('aria-valuenow'), '2');
  await graph.press('End');
  const last = Number(await graph.getAttribute('aria-valuenow'));
  assert.ok(last > 2);
  assert.notEqual(await graph.getAttribute('aria-valuetext'), first);
  await graph.hover({ position: { x: box.width * 0.5, y: box.height * 0.45 } });
  await finishFrame(page);
  const selected = Number(await graph.getAttribute('aria-valuenow'));
  assert.ok(selected > 1 && selected < last, name + ' puntero');
  return graph;
}

async function snapshot(page, target, label) {
  await target.evaluate(n => n.scrollIntoView({ block: 'center' }));
  await finishFrame(page);
  await take(page, label);
}

async function summary(page, ref) {
  await metrics(page, ref);
  const graph = await plot(page, 'cone');
  close(await graph.getAttribute('data-upper'), ref.upper, 'Límite superior 1σ');
  close(await graph.getAttribute('data-lower'), ref.lower, 'Límite inferior 1σ');
  await plot(page, 'density');
  await layout(page);
  return graph.locator('path[d], polygon').evaluateAll(list => list.map(n =>
    n.getAttribute('d') || n.getAttribute('points')).join('|'));
}

async function smileChecks(page, key, detailed) {
  const [front, second] = expected[key];
  const smile = await select(page, 'sonrisa');
  const graph = page.getByTestId('smile-chart');
  const axis = name => smile.locator('[data-smile-axis="' + name + '"]');
  const points = side => graph.locator('[data-smile-side="' + side + '"]');
  const prior = page.getByTestId('smile-prior');
  const filter = page.getByTestId('smile-otm');
  await painted(graph);
  assert.equal(await points('CALL').count(), front.otmCalls);
  assert.equal(await points('PUT').count(), front.otmPuts);
  const wing = graph.locator('[data-smile-side=PUT][data-strike="' + front.putWing.strike + '"]');
  close(await wing.getAttribute('data-iv'), front.putWing.iv, 'IV ala put');
  await wing.focus();
  const detail = page.getByTestId('smile-detail');
  await painted(detail);
  assert.equal(await wing.getAttribute('aria-pressed'), 'true');
  assert.ok((await detail.innerText()).includes(front.putWing.iv.toFixed(2).replace('.', ',')));
  await wing.press('Home');
  assert.equal(await graph.locator('[data-smile-side]:focus').count(), 1);
  assert.equal(await wing.getAttribute('aria-pressed'), 'false');
  await wing.press('Enter');
  if (detailed) await snapshot(page, graph, 'vol-sonrisa-' + key + '-' + page.viewportSize().width);
  await filter.uncheck();
  assert.equal(await points('CALL').count(), front.pointCount);
  assert.equal(await points('PUT').count(), front.pointCount);
  await filter.check();
  await prior.check();
  await painted(page.getByTestId('smile-prior-path'));
  for (const name of ['STRIKE', 'DELTA', 'MONEYNESS']) {
    await axis(name).press('Enter');
    assert.equal(await axis(name).getAttribute('aria-pressed'), 'true');
    if (name === 'DELTA') {
      assert.ok(await prior.isDisabled());
      assert.equal(await page.getByTestId('smile-prior-path').count(), 0);
    } else await painted(page.getByTestId('smile-prior-path'));
    await layout(page);
  }
  await painted(page.getByTestId('smile-term'));
  await painted(page.getByTestId('smile-forward'));
  const matrix = page.getByTestId('smile-matrix');
  const row = ref => matrix.locator('[data-expiry="' + ref.date + '"]');
  if (detailed) await snapshot(page, matrix, 'vol-matriz-' + key + '-' + page.viewportSize().width);
  await row(second).getByRole('button').press('Enter');
  assert.equal(await row(second).getByRole('button').getAttribute('aria-pressed'), 'true');
  assert.ok((await row(second).locator('td[data-atm=true]').innerText())
    .includes(second.metrics.atmIvPct.toFixed(1).replace('.', ',')));
  await metrics(page, second);
  await painted(panel(page, 'sonrisa'));
  close(await wing.getAttribute('data-iv'), second.putWing.iv, 'IV ala put segunda fecha');
  await page.getByTestId('smile-term').locator('[data-expiry="' + front.date + '"]').press('Space');
  await metrics(page, front);
}

async function historyChecks(page) {
  const section = await select(page, 'historica');
  const history = await plot(page, 'history');
  const shape = () => history.locator('path[d]').evaluateAll(nodes => nodes.map(n => n.getAttribute('d')).join('|'));
  const initial = await shape();
  await button(section, '1M').click();
  assert.notEqual(await shape(), initial, 'La ventana corta no cambió el gráfico');
  for (const horizon of ['3M', '6M', '1A', 'TODO']) await button(section, horizon).click();
  assert.match(await section.innerText(), /Ene/);
  assert.match(await section.innerText(), /3[,.]75/);
  await layout(page);
}

async function planning(page, key) {
  const [first, next] = expected[key];
  await select(page, 'estructuras');
  await expiry(page, next).click();
  await metrics(page, next);
  const bear = workspace(page).locator('[data-structure=BEAR_PUT_5]');
  await button(bear, 'Llevar a Planificación').click();
  await page.getByTestId('planning-qty').first().waitFor();
  assert.ok((await page.getByTestId('planning-expiry').innerText()).includes(next.date));
  const legs = await page.getByTestId('planning-editor').locator('tbody tr').evaluateAll(rows => rows.map(row => {
    const val = name => row.querySelector('[data-field="' + name + '"] select, [data-field="' + name + '"] input').value;
    return { type: val('Tipo'), side: val('Lado'), qty: Number(val('Cantidad')), strike: Number(val('Base')) };
  }));
  assert.deepEqual(legs.sort((a, b) => a.strike - b.strike), next.bearPut);
  assert.equal(await page.getByText('Ticket de Orden Simulada', { exact: true }).count(), 0);
  await button(page, 'Volatilidad').last().click();
  await expiry(page, first).click();
  await metrics(page, first);
}

async function inspectViews(page, key, detailed) {
  const [front, next] = expected[key];
  await select(page, 'resumen');
  const curve = await summary(page, front);
  await expiry(page, next).press('Enter');
  assert.notEqual(await summary(page, next), curve, 'La curva quedó en el primer vencimiento');
  await expiry(page, front).click();
  const sources = page.getByTestId('vol-sources');
  await sources.locator('summary').click();
  if (key === 'us') {
    assert.match(await sources.innerText(), /ORATS/);
    assert.match(await workspace(page).innerText(), /68[,.]4/);
  }
  await layout(page);
  await sources.locator('summary').click();
  await smileChecks(page, key, detailed);
  await historyChecks(page);
  if (detailed && key === 'ar') await snapshot(page, chart(page, 'history'), 'vol-historia-' + page.viewportSize().width);
  const parity = await select(page, 'paridad');
  const table = parity.getByTestId('vol-parity');
  assert.equal(await table.locator('tbody tr[data-strike]').count(), 9);
  assert.match(await table.locator('td[data-rate]').first().innerText(), /[0-9]/);
  await page.getByTestId('vol-parity-book').click();
  assert.equal(await table.locator('td[data-rate]:visible').count(), 0);
  await layout(page);
  await page.getByTestId('vol-parity-rates').click();
  await painted(table.locator('td[data-rate]').first());
  if (detailed && key === 'ar') await snapshot(page, table, 'vol-paridad-' + page.viewportSize().width);
  const structures = await select(page, 'estructuras');
  const bull = structures.locator('[data-structure=BULL_CALL_5]');
  await painted(bull);
  await painted(bull.getByTestId('vol-percentile'));
  for (const side of ['CALL', 'PUT']) await painted(structures.locator('[data-ratio="' + side + '"]'));
  assert.ok((await bull.innerText()).includes(front.cost.toFixed(2).replace('.', ',')), 'Débito de mercado');
  if (detailed && key === 'ar') await snapshot(page, bull, 'vol-estructuras-' + page.viewportSize().width);
  const dual = await select(page, 'dual');
  if (key === 'ar') {
    await plot(page, 'dual');
    if (detailed) await take(page, 'vol-dual-' + page.viewportSize().width);
    assert.ok(await dual.locator('tbody tr').count() >= 5);
  } else {
    assert.match(await dual.innerText(), /ADR/);
    await dual.getByRole('button').click();
    await painted(panel(page, 'sonrisa'));
  }
  if (detailed) await planning(page, key);
}

async function inspectViewport(viewport) {
  const { context, page, calls, errors } = await openWorkspace(viewport);
  const label = viewport.width + 'x' + viewport.height;
  const desktop = viewport.width === 1440;
  try {
    await openVolatility(page);
    await metrics(page, expected.ar[0]);
    await painted(chart(page, 'cone'));
    await finishFrame(page);
    await take(page, label + '-volatilidad');
    await summary(page, expected.ar[0]);
    if (desktop || viewport.width === 390) await snapshot(page, chart(page, 'cone'), 'vol-cono-' + viewport.width);
    if (desktop) {
      await button(page, 'Alternar tema claro u oscuro').click();
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      await summary(page, expected.ar[0]);
      await take(page, 'vol-claro');
      await button(page, 'Alternar tema claro u oscuro').click();
      await page.waitForFunction(() => document.documentElement.dataset.theme !== 'light');
    }
    const detailed = desktop || viewport.width === 390;
    await inspectViews(page, 'ar', detailed);
    if (detailed) {
      const usSurfaceCalls = () => calls.filter(u => u.pathname === '/api/us/vol-surface' && u.searchParams.get('symbol') === us.symbol);
      assert.equal(usSurfaceCalls().length, 0);
      await switchAsset(page, 'US:SPY');
      await inspectViews(page, 'us', true);
      assert.equal(usSurfaceCalls().length, 1, 'Consulta repetida de ORATS para SPY en la misma sesión');
    }
    assert.deepEqual(errors, []);
    console.log(label + ' DPR ' + viewport.deviceScaleFactor + ' | seis vistas, teclado, dos fechas, curvas y matriz OK' +
      (detailed ? ' | GGAL y SPY, ORATS, Bear Put en Planificación OK' : ''));
  } catch (err) {
    await take(page, 'vol-error-' + label);
    console.error(errors, (await workspace(page).allInnerTexts()).join(' ').slice(0, 650));
    throw err;
  } finally { await context.close(); }
}

async function coverage(mode) {
  const { context, page, errors } = await openWorkspace(viewports[0], mode);
  try {
    await openVolatility(page);
    for (const key of ['ar', 'us']) {
      if (key === 'us') await switchAsset(page, 'US:SPY');
      const [front, next] = expected[key];
      if (mode === 'partial') {
        await metrics(page, front);
        await select(page, 'sonrisa');
        assert.ok(await page.getByTestId('smile-prior').isDisabled());
        const parity = await select(page, 'paridad');
        await painted(parity.getByTestId('vol-rate-explanation'));
        const blocked = await parity.locator('td[data-rate]').allInnerTexts();
        assert.ok(blocked.length > 0);
        for (const rate of blocked) assert.doesNotMatch(rate, /[0-9]/, 'Tasa sin cobertura');
        await select(page, 'resumen');
        await expiry(page, next).click();
        await metrics(page, next);
        await painted(page.getByTestId('vol-missing-expiry'));
        assert.equal(await chart(page, 'cone').count(), 0);
        assert.equal(await chart(page, 'density').count(), 0);
        await select(page, 'estructuras');
        assert.equal(await workspace(page).locator('[data-structure]').count(), 0);
      } else {
        await painted(page.getByTestId('vol-empty'));
        assert.equal(await workspace(page).locator('[data-vol-expiry],[data-structure],[data-vol-chart]').count(), 0);
        if (mode === 'orats-only' && key === 'us') {
          const independent = page.getByTestId('vol-independent-orats');
          await independent.getByText(/68[,.]4/).waitFor();
          assert.match(await independent.innerText(), /74[,.]1/);
        }
      }
      await layout(page);
      await take(page, 'vol-' + mode + '-' + key);
    }
    assert.deepEqual(errors, []);
    console.log(mode + ' | GGAL y SPY sin cotizaciones o vencimientos ajenos OK');
  } finally { await context.close(); }
}

try {
  for (const viewport of viewports) await inspectViewport(viewport);
  for (const mode of ['partial', 'empty', 'stale', 'orats-only']) await coverage(mode);
} finally { await browser.close(); }
