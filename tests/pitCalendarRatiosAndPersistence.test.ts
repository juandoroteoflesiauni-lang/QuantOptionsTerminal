/**
 * Suite dedicada Pieza P1-4 — Calendarios causales BYMA/US, ratios Point-in-Time ADR/CEDEAR
 * y persistencia resiliente JSONL de Anexo B IAMC, ivOnly y Kappa OU.
 *
 * Cubre íntegramente las Secciones 26.1 a 26.8:
 *  - 26.1 Paridad 100 % contra el oráculo independiente Python (`fixtures/pit_calendar_ratios_reference.json`).
 *  - 26.2 Guardas causales y anti-look-ahead en `evaluateCclContemporaneity`.
 *  - 26.3 Ratios PIT (vigencias, fracciones, cero retroproyección, validación de tablas e integración `ArgentinaMarketRuntime`).
 *  - 26.4 Ciclo completo de persistencia Anexo B en `GgalSpecialistRuntime` (9 pasos deterministas en `os.tmpdir()`).
 *  - 26.5 Ledger histórico `ivOnly` (fórmula exacta, `null` en 0/0, deduplicación por bucket y reinicio, aislamiento I/O HTTP 200).
 *  - 26.6 Ledger histórico `Kappa OU` (calibraciones finitas, exclusión de `NaN`, deduplicación y fórmulas OU intactas).
 *  - 26.7 Robustez de persistencia (archivo ausente, línea corrupta, truncamiento parcial final, concurrencia FIFO, `storageDir: null`).
 *  - 26.8 Aislamiento estricto (100 % offline, sin reloj del sistema, sin depender de TZ local, sin escribir en `data/pit_ledgers/`).
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  calibrateCausalOuAr1,
  classifySessionRegime,
  type CausalSpreadObservation,
} from '../src/core/ggal/parityGap.js';
import * as conversionRatiosModule from '../src/core/instruments/conversionRatiosPit.js';
import {
  CANONICAL_CONVERSION_RATIOS_PIT,
  createConversionRatioPitResolver,
  parseEffectiveConversionDateArt,
  resolveConversionRatioPit,
  validateConversionRatioPitTable,
  type ConversionRatioDiagnosticReason,
  type ConversionRatioPitEntry,
  type ConversionRatioPitStatus,
} from '../src/core/instruments/conversionRatiosPit.js';
import { priceBsm } from '../src/core/options/blackScholes.js';
import {
  DEFAULT_SETTLEMENT_TERM,
  evaluatePitMarketCalendar,
  resolveBymaScheduleWindow,
  type BymaCalendarDayStatus,
  type BymaScheduleEra,
  type MarketClosedReason,
  type PitSessionRegime,
  type SettlementTerm,
} from '../src/core/pitCalendar.js';
import { evaluateCclContemporaneity } from '../src/core/temporalFeedIntegrity.js';
import {
  isUsEarlyCloseDay,
  resolveUsExchangeCalendarDay,
  type UsCalendarDayStatus,
} from '../src/core/usHistorical.js';
import type { FetchFn } from '../src/data/types.js';
import {
  ArgentinaMarketRuntime,
  parseBymaOptionSymbol,
  type ArHttpFn,
  type ArOptionsResponse,
  type ArOverviewResponse,
  type ArStockDetailResponse,
} from '../src/server/argentinaMarketLoader.js';
import {
  GgalSpecialistRuntime,
  type AnexoBStoredRecord,
  type GgalParityGapResponse,
  type GgalStructurePinningResponse,
} from '../src/server/ggalSpecialistRuntime.js';
import { createHttpWsServer, type HttpWsServerHandle } from '../src/server/httpWsServer.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import {
  ANEXO_B_HISTORY_FILENAME,
  computeAndValidateIvOnlyEntry,
  DEFAULT_PIT_LEDGERS_REL_DIR,
  IV_ONLY_LEDGER_FILENAME,
  KAPPA_OU_LEDGER_FILENAME,
  PIT_LEDGER_SCHEMA_VERSION,
  PitLedgersStore,
  resolvePitLedgersStorageDir,
  type IvOnlyLedgerInput,
  type IvOnlyValidationCode,
  type PitLedgersFsOps,
} from '../src/server/pitLedgersStore.js';

const JSON_FORBIDDEN_TOKEN = /(?<=[:,[])\s*(?:NaN|-?Infinity|undefined)\b/;
const FAKE_SECRET = 'PIT_P1_4_TEST_SECRET';

interface OracleCalendarCase {
  readonly caseId: string;
  readonly scenarioKind: string;
  readonly note: string;
  readonly input: {
    readonly asOfUtcSec: number;
    readonly isoUtc: string;
    readonly localArt: string;
    readonly localNy: string;
    readonly settlementTerm: SettlementTerm | null;
    readonly arHolidays: readonly string[];
    readonly usHolidays: readonly string[];
    readonly assumeValidSessionWhenUnverified: boolean;
  };
  readonly expected: {
    readonly sessionRegime: PitSessionRegime;
    readonly bymaScheduleEra: BymaScheduleEra;
    readonly settlementTerm: SettlementTerm;
    readonly dstMode: 'EDT' | 'EST';
    readonly arDateKey: string;
    readonly nyDateKey: string;
    readonly bymaOpen: boolean;
    readonly nyOpen: boolean;
    readonly hasEffectiveOverlap: boolean;
    readonly inBymaPreMarket: boolean;
    readonly isArTradingDay: boolean;
    readonly isUsTradingDay: boolean;
    readonly isUsEarlyCloseDay: boolean;
    readonly bymaOpenMinutesArt: number;
    readonly bymaCloseMinutesArt: number;
    readonly usOpenMinutesEt: number;
    readonly usEffectiveCloseMinutesEt: number | null;
    readonly bymaCalendarStatus: BymaCalendarDayStatus;
    readonly usCalendarStatus: UsCalendarDayStatus;
    readonly bymaClosedReason: MarketClosedReason;
    readonly usClosedReason: MarketClosedReason;
    readonly isVerifiedSession: boolean;
  };
}

interface OracleRatioCase {
  readonly caseId: string;
  readonly scenarioKind: string;
  readonly input: {
    readonly symbol: string;
    readonly asOfDateUtcIso: string;
  };
  readonly expected: {
    readonly status: ConversionRatioPitStatus;
    readonly dtoConversionRatio: number | null;
    readonly exactRational: { readonly numerator: number; readonly denominator: number } | null;
    readonly validFrom: string | null;
    readonly validTo: string | null;
    readonly effectiveDateArt: string | null;
    readonly diagnosticReason: ConversionRatioDiagnosticReason | null;
    readonly cclDimensionalCheck: {
      readonly localArs: number;
      readonly usUsd: number;
      readonly expectedImpliedCcl: number;
    } | null;
  };
}

interface OracleInvalidTableCase {
  readonly caseId: string;
  readonly scenarioKind: string;
  readonly expectedIssueCode: string;
  readonly entries: readonly ConversionRatioPitEntry[];
}

interface OracleIvOnlyValidCase {
  readonly caseId: string;
  readonly input: IvOnlyLedgerInput;
  readonly expected: {
    readonly ok: true;
    readonly bucketTs: number;
    readonly ivOnlyShare: number | null;
    readonly exactRational: { readonly numerator: number; readonly denominator: number } | null;
  };
}

interface OracleIvOnlyInvalidCase {
  readonly caseId: string;
  readonly input: {
    readonly asOfUtcSec: number;
    readonly totalContracts: number | 'NaN' | 'Infinity';
    readonly ownSolvedIvContracts: number;
    readonly providerFallbackIvContracts: number;
  };
  readonly expectedCode: IvOnlyValidationCode;
}

interface PitOracleFixture {
  readonly meta: {
    readonly schemaVersion: number;
    readonly piece: string;
    readonly counts: {
      readonly calendarCases: number;
      readonly canonicalRatioCases: number;
      readonly syntheticRatioQueries: number;
      readonly invalidRatioTableCases: number;
      readonly ivOnlyValidCases: number;
      readonly ivOnlyInvalidCases: number;
    };
  };
  readonly calendarCases: readonly OracleCalendarCase[];
  readonly ratioReference: {
    readonly canonicalCases: readonly OracleRatioCase[];
    readonly syntheticTable: {
      readonly entries: readonly ConversionRatioPitEntry[];
      readonly queries: readonly OracleRatioCase[];
    };
    readonly invalidTableCases: readonly OracleInvalidTableCase[];
  };
  readonly ivOnlyReference: {
    readonly validCases: readonly OracleIvOnlyValidCase[];
    readonly invalidCases: readonly OracleIvOnlyInvalidCase[];
  };
}

const FIXTURE_URL = new URL('../fixtures/pit_calendar_ratios_reference.json', import.meta.url);
const FIXTURE_RAW = readFileSync(FIXTURE_URL, 'utf8');
const FIXTURE: PitOracleFixture = JSON.parse(FIXTURE_RAW) as PitOracleFixture;

function artWallToUtcSec(dateIso: string, timeWall: string): number {
  const ms = Date.parse(`${dateIso}T${timeWall}-03:00`);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ART wall timestamp: ${dateIso} ${timeWall}`);
  }
  return Math.floor(ms / 1_000);
}

function buildDailyArBars(params: {
  readonly count: number;
  readonly endUtcSec: number;
  readonly startClose: number;
  readonly drift: number;
  readonly amp: number;
  readonly freq: number;
}): readonly Record<string, unknown>[] {
  const endDayMs = Math.floor(params.endUtcSec / 86_400) * 86_400_000;
  const rows: Record<string, unknown>[] = [];
  for (let i = params.count - 1; i >= 0; i -= 1) {
    const idx = params.count - 1 - i;
    const d = new Date(endDayMs - (i + 1) * 86_400_000);
    const close = Number(
      (params.startClose + idx * params.drift + Math.sin(idx * params.freq) * params.amp).toFixed(4),
    );
    rows.push({
      date: d.toISOString().slice(0, 10),
      o: Number((close * 0.996).toFixed(4)),
      h: Number((close * 1.008).toFixed(4)),
      l: Number((close * 0.992).toFixed(4)),
      c: close,
      v: 900_000 + idx * 1_200,
    });
  }
  return rows;
}

function buildCerHistory(endUtcSec: number, count: number): readonly Record<string, unknown>[] {
  const endDayMs = Math.floor(endUtcSec / 86_400) * 86_400_000;
  const rows: Record<string, unknown>[] = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    const idx = count - 1 - i;
    const d = new Date(endDayMs - (i + 1) * 86_400_000);
    const val = Number((540 * Math.exp(0.00085 * idx + Math.sin(idx * 0.17) * 0.002)).toFixed(4));
    rows.push({
      fecha: d.toISOString().slice(0, 10),
      valor: val,
    });
  }
  return rows;
}

function createOfflineSpecialistMocks(params: {
  readonly asOfUtcSec: number;
  readonly historyCount?: number;
  readonly ggalSpotArs?: number;
  readonly ggalAdrUsd?: number;
}): { readonly arFetch: ArHttpFn; readonly usFetch: FetchFn } {
  const {
    asOfUtcSec,
    historyCount = 85,
    ggalSpotArs = 6_400,
    ggalAdrUsd = 53.0,
  } = params;
  const arsContRate = 0.295;
  const usdContRate = 0.043;
  const isoDate = new Date(asOfUtcSec * 1_000).toISOString().slice(0, 10);
  const isoTs = new Date(asOfUtcSec * 1_000).toISOString().replace('.000Z', 'Z');

  const jsonRes = (payload: unknown, status = 200) =>
    Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      text: JSON.stringify(payload),
      headers: {},
    });

  const frontExpSec = Math.floor(Date.UTC(2026, 11, 18, 18, 30, 0) / 1_000);
  const tFront = Math.max(0.05, (frontExpSec - asOfUtcSec) / (365 * 86_400));
  const bymaStrikes = [6000, 6400, 6800];
  const argOptionsRows: Record<string, unknown>[] = [];
  for (const strike of bymaStrikes) {
    const iv = 0.54;
    for (const ct of ['call', 'put'] as const) {
      const ticker = `GFG${ct === 'call' ? 'C' : 'V'}${String(strike)}DI`;
      const fair = priceBsm({
        spot: ggalSpotArs,
        strike,
        timeToExpiry: tFront,
        rate: arsContRate,
        dividendYield: 0,
        volatility: iv,
        contractType: ct,
      });
      const px = Number(Math.max(12, fair).toFixed(2));
      argOptionsRows.push({
        symbol: ticker,
        c: px,
        px_bid: Number((px * 0.985).toFixed(2)),
        px_ask: Number((px * 1.015).toFixed(2)),
        v: 150_000,
        v_ars: 150_000 * px,
        open_interest: 150_000,
      });
    }
  }

  const arByDate = buildDailyArBars({
    count: historyCount,
    endUtcSec: asOfUtcSec,
    startClose: 5_950,
    drift: 5.3,
    amp: 110,
    freq: 0.24,
  });
  const adrByDate = buildDailyArBars({
    count: historyCount,
    endUtcSec: asOfUtcSec,
    startClose: 49.4,
    drift: 0.042,
    amp: 0.85,
    freq: 0.21,
  });
  const al30ByDate = buildDailyArBars({
    count: historyCount,
    endUtcSec: asOfUtcSec,
    startClose: 75_500,
    drift: 48,
    amp: 420,
    freq: 0.19,
  });
  const al30cByDate = buildDailyArBars({
    count: historyCount,
    endUtcSec: asOfUtcSec,
    startClose: 63.2,
    drift: 0.03,
    amp: 0.35,
    freq: 0.16,
  });
  const cerSeries = buildCerHistory(asOfUtcSec, 95);

  const arFetch: ArHttpFn = (url: string) => {
    const parsed = new URL(url);
    const { hostname, pathname } = parsed;
    if (hostname.includes('data912')) {
      if (pathname === '/live/mep') {
        return jsonRes([{ symbol: 'AL30', mark: 1185.0, ars_bid: 80950, usd_ask: 68.3, date: asOfUtcSec }]);
      }
      if (pathname === '/live/ccl') {
        return jsonRes([{ symbol: 'GD30', mark: 1208.0, ars_bid: 83950, usd_ask: 69.5, date: asOfUtcSec }]);
      }
      if (pathname === '/live/arg_stocks') {
        return jsonRes([
          { symbol: 'GGAL', c: ggalSpotArs, px_bid: ggalSpotArs - 5, px_ask: ggalSpotArs + 5, prev_close: ggalSpotArs - 80, v: 1_200_000, v_ars: 7_680_000_000, date: asOfUtcSec },
          { symbol: 'YPFD', c: 41200, px_bid: 41150, px_ask: 41250, prev_close: 40800, v: 140_000, v_ars: 5_768_000_000, date: asOfUtcSec },
        ]);
      }
      if (pathname === '/live/usa_adrs') {
        return jsonRes([
          { symbol: 'GGAL', c: ggalAdrUsd, px_bid: ggalAdrUsd - 0.04, px_ask: ggalAdrUsd + 0.04, prev_close: ggalAdrUsd - 0.5, pct_change: 0.95, date: asOfUtcSec },
          { symbol: 'YPF', c: 34.0, px_bid: 33.95, px_ask: 34.05, prev_close: 33.5, pct_change: 1.49, date: asOfUtcSec },
        ]);
      }
      if (pathname === '/live/arg_cedears') {
        return jsonRes([
          { symbol: 'AAPL', c: 14100, px_bid: 14080, px_ask: 14120, prev_close: 13950, v_ars: 1_500_000_000, date: asOfUtcSec },
          { symbol: 'SPY', c: 36146, px_bid: 36100, px_ask: 36180, prev_close: 35900, v_ars: 2_300_000_000, date: asOfUtcSec },
          { symbol: 'NVDA', c: 28800, px_bid: 28750, px_ask: 28850, prev_close: 28500, v_ars: 1_100_000_000, date: asOfUtcSec },
        ]);
      }
      if (pathname === '/live/usa_stocks') {
        return jsonRes([
          { symbol: 'AAPL', c: 232.0, prev_close: 230.0, pct_change: 0.87, date: asOfUtcSec },
          { symbol: 'SPY', c: 595.0, prev_close: 592.5, pct_change: 0.42, date: asOfUtcSec },
          { symbol: 'NVDA', c: 120.0, prev_close: 118.0, pct_change: 1.69, date: asOfUtcSec },
        ]);
      }
      if (pathname === '/live/arg_bonds') {
        return jsonRes([
          { symbol: 'AL30', c: 77025, px_bid: 77000, px_ask: 77050, prev_close: 76300, v_ars: 18_500_000_000, date: asOfUtcSec },
          { symbol: 'AL30D', c: 65.0, px_bid: 64.95, px_ask: 65.05, prev_close: 64.4, v_ars: 14_200_000_000, date: asOfUtcSec },
          { symbol: 'AL30C', c: 63.8, px_bid: 63.75, px_ask: 63.85, prev_close: 63.2, v_ars: 4_100_000_000, date: asOfUtcSec },
          { symbol: 'GD30', c: 82240, px_bid: 82200, px_ask: 82280, prev_close: 81600, v_ars: 9_800_000_000, date: asOfUtcSec },
          { symbol: 'GD30D', c: 69.4, px_bid: 69.35, px_ask: 69.45, prev_close: 68.8, v_ars: 7_400_000_000, date: asOfUtcSec },
          { symbol: 'GD30C', c: 68.1, px_bid: 68.05, px_ask: 68.15, prev_close: 67.5, v_ars: 2_600_000_000, date: asOfUtcSec },
        ]);
      }
      if (pathname === '/live/arg_notes') {
        return jsonRes([{ symbol: 'S31O6', c: 124.5, px_bid: 124.4, px_ask: 124.6, prev_close: 124.1, v_ars: 4_500_000_000, date: asOfUtcSec }]);
      }
      if (pathname === '/live/arg_corp') {
        return jsonRes([{ symbol: 'YMCQO', c: 103.2, px_bid: 102.9, px_ask: 103.5, prev_close: 103.0, v_ars: 820_000_000, date: asOfUtcSec }]);
      }
      if (pathname === '/live/arg_options') {
        const abParsed = parseBymaOptionSymbol('GFGC6400AB', ggalSpotArs, asOfUtcSec);
        if (asOfUtcSec < artWallToUtcSec('2026-01-01', '00:00:00') && abParsed !== null) {
          const histRows = [6000, 6400, 6800].flatMap((k) =>
            (['call', 'put'] as const).map((ct) => ({
              symbol: `GFG${ct === 'call' ? 'C' : 'V'}${String(k)}AB`,
              c: 240,
              px_bid: 235,
              px_ask: 245,
              v: 20_000,
              v_ars: 20_000 * 240,
              open_interest: 20_000,
            })),
          );
          return jsonRes(histRows);
        }
        return jsonRes(argOptionsRows);
      }
      if (pathname.startsWith('/historical/stocks/')) return jsonRes(arByDate);
      if (pathname === '/historical/bonds/AL30' || pathname === '/historical/bonds/GD30') return jsonRes(al30ByDate);
      if (pathname.startsWith('/historical/bonds/')) return jsonRes(al30cByDate);
      if (pathname.startsWith('/historical/cedears/')) return jsonRes(arByDate);
    }
    if (hostname.includes('open.bymadata')) {
      return jsonRes({ data: [] });
    }
    if (hostname.includes('bcra.gob.ar')) {
      if (pathname === '/estadisticas/v4.0/Monetarias/30') {
        return jsonRes({ results: cerSeries });
      }
      return jsonRes({
        results: [
          { idVariable: 1, descripcion: 'Reservas Internacionales', valor: 29_500, fecha: isoDate },
          { idVariable: 5, descripcion: 'Tipo de Cambio Mayorista A3500', valor: 1095.0, fecha: isoDate },
          { idVariable: 6, descripcion: 'Tasa de Política Monetaria', valor: 30.0, fecha: isoDate },
          { idVariable: 7, descripcion: 'BADLAR Bancos Privados TNA', valor: 34.5, fecha: isoDate },
          { idVariable: 30, descripcion: 'CER', valor: 582.4, fecha: isoDate },
          { idVariable: 44, descripcion: 'TAMAR TNA', valor: 35.2, fecha: isoDate },
        ],
      });
    }
    if (hostname.includes('argentinadatos.com')) {
      if (pathname.includes('/cotizaciones/dolares')) {
        return jsonRes([
          { casa: 'oficial', nombre: 'Oficial', compra: 1080, venta: 1120, fechaActualizacion: isoTs },
          { casa: 'bolsa', nombre: 'MEP', compra: 1183, venta: 1187, fechaActualizacion: isoTs },
          { casa: 'contadoconliqui', nombre: 'CCL', compra: 1204, venta: 1210, fechaActualizacion: isoTs },
        ]);
      }
      if (pathname.includes('/indices/inflacionInteranual')) return jsonRes([{ fecha: isoDate, valor: 42.5 }]);
      if (pathname.includes('/indices/inflacion')) return jsonRes([{ fecha: isoDate, valor: 2.3 }]);
      if (pathname.includes('/indices/riesgo-pais')) return jsonRes([{ fecha: isoDate, valor: 680 }]);
      if (pathname.includes('/tasas/plazoFijo')) return jsonRes([{ fecha: isoDate, tnaClientes: 33.5 }]);
    }
    if (hostname.includes('newyorkfed.org')) {
      return jsonRes({ refRates: [{ percentRate: 4.3, effectiveDate: isoDate }] });
    }
    return jsonRes({ error: `Unhandled AR mock URL: ${url}` }, 404);
  };

  const opraStrikes = [48, 50, 52, 54, 56, 58];
  const expCompact = '261218';
  const expDate = '2026-12-18';
  const makeOcc = (ct: 'call' | 'put', k: number): string =>
    `O:GGAL${expCompact}${ct === 'call' ? 'C' : 'P'}${String(Math.round(k * 1_000)).padStart(8, '0')}`;

  const usFetch: FetchFn = (url: string) => {
    const path = new URL(url).pathname;
    if (path.startsWith('/v2/aggs/ticker/')) {
      const segs = path.split('/');
      const ticker = decodeURIComponent(segs[4] ?? 'GGAL');
      const mult = Number(segs[6] ?? '1') || 1;
      const span = segs[7] ?? 'day';
      const barSec = span === 'day' ? 86_400 : span === 'hour' ? 3_600 : mult * 60;
      if (span === 'day' && ticker === 'GGAL') {
        const results = adrByDate.map((row) => ({
          t: Date.parse(`${String(row['date'])}T04:00:00Z`),
          o: row['o'],
          h: row['h'],
          l: row['l'],
          c: row['c'],
          v: row['v'],
          vw: row['c'],
        }));
        return jsonRes({ status: 'OK', ticker, resultsCount: results.length, results });
      }
      const endOpenSec = Math.floor((asOfUtcSec - barSec) / barSec) * barSec;
      const base = ticker === 'I:VIX' ? 16.5 : ticker === 'QQQ' ? 510 : ticker === 'SPY' ? 595 : ticker === 'AAPL' ? 232 : ggalAdrUsd;
      const results: Record<string, unknown>[] = [];
      for (let i = 120; i >= 0; i -= 1) {
        results.push({
          t: (endOpenSec - i * barSec) * 1_000,
          o: base,
          h: Number((base * 1.004).toFixed(4)),
          l: Number((base * 0.996).toFixed(4)),
          c: base,
          v: 50_000,
          vw: base,
        });
      }
      return jsonRes({ status: 'OK', ticker, resultsCount: results.length, results });
    }
    if (path === '/fed/v1/treasury-yields') {
      return jsonRes({
        status: 'OK',
        results: [{
          date: isoDate,
          yield_1_month: 4.3,
          yield_3_month: 4.3,
          yield_6_month: 4.3,
          yield_1_year: 4.3,
          yield_2_year: 4.3,
          yield_3_year: 4.3,
          yield_5_year: 4.3,
          yield_7_year: 4.3,
          yield_10_year: 4.3,
          yield_20_year: 4.3,
          yield_30_year: 4.3,
        }],
      });
    }
    if (path === '/fed/v1/funding-conditions') {
      return jsonRes({
        status: 'OK',
        results: [{ date: isoDate, effective_fed_funds_rate: 4.3, sofr: 4.3 }],
      });
    }
    if (path === '/v3/snapshot') {
      return jsonRes({
        status: 'OK',
        results: [
          {
            ticker: 'GGAL',
            type: 'stocks',
            market_status: 'open',
            session: { price: ggalAdrUsd, close: ggalAdrUsd, previous_close: ggalAdrUsd - 0.5, change: 0.5, change_percent: 0.95, volume: 1_500_000 },
            last_trade: { price: ggalAdrUsd, size: 100, sip_timestamp: String(asOfUtcSec * 1_000_000_000) },
            last_quote: { bid: ggalAdrUsd - 0.04, ask: ggalAdrUsd + 0.04, midpoint: ggalAdrUsd, last_updated: asOfUtcSec * 1_000_000_000 },
          },
          { ticker: 'SPY', type: 'stocks', market_status: 'open', session: { price: 595, previous_close: 592.5, change_percent: 0.42 } },
          { ticker: 'AAPL', type: 'stocks', market_status: 'open', session: { price: 232, previous_close: 230, change_percent: 0.87 } },
          { ticker: 'QQQ', type: 'stocks', market_status: 'open', session: { price: 510, previous_close: 508, change_percent: 0.39 } },
          { ticker: 'I:VIX', type: 'indices', market_status: 'open', value: 16.5, session: { price: 16.5, previous_close: 16.9, change_percent: -2.3 } },
          { ticker: 'I:SKEW', type: 'indices', market_status: 'open', value: 136, session: { price: 136, previous_close: 135 } },
        ],
      });
    }
    if (path === '/v3/reference/options/contracts') {
      const results = opraStrikes.flatMap((k) =>
        (['call', 'put'] as const).map((ct) => ({
          ticker: makeOcc(ct, k),
          underlying_ticker: 'GGAL',
          contract_type: ct,
          strike_price: k,
          expiration_date: expDate,
          shares_per_contract: 100,
        })),
      );
      return jsonRes({ status: 'OK', results });
    }
    if (path.startsWith('/v3/snapshot/options/')) {
      const results = opraStrikes.flatMap((k, idx) =>
        (['call', 'put'] as const).map((ct) => {
          const iv = 0.44;
          const fair = priceBsm({
            spot: ggalAdrUsd,
            strike: k,
            timeToExpiry: tFront,
            rate: usdContRate,
            dividendYield: 0,
            volatility: iv,
            contractType: ct,
          });
          // Dejar el último strike sin BBO para que ejercite también contratos provider-IV fallback si aplica
          const forceNoBbo = idx === opraStrikes.length - 1 && ct === 'put';
          const bid = forceNoBbo ? 0 : Number(Math.max(0.05, fair * 0.98).toFixed(2));
          const ask = forceNoBbo ? 0 : Number(Math.max(0.10, fair * 1.02).toFixed(2));
          const mid = forceNoBbo ? Number(Math.max(0.08, fair).toFixed(2)) : Number((0.5 * (bid + ask)).toFixed(2));
          return {
            details: {
              ticker: makeOcc(ct, k),
              contract_type: ct,
              strike_price: k,
              expiration_date: expDate,
              shares_per_contract: 100,
            },
            day: { volume: 400 },
            open_interest: 1_100,
            implied_volatility: iv,
            last_quote: { bid, ask, midpoint: mid },
            last_trade: { price: mid, sip_timestamp: String(asOfUtcSec * 1_000_000_000) },
            underlying_asset: { ticker: 'GGAL', price: ggalAdrUsd },
          };
        }),
      );
      return jsonRes({ status: 'OK', results });
    }
    if (path.startsWith('/v3/trades/')) {
      return jsonRes({ status: 'OK', results: [] });
    }
    return jsonRes({ error: `Unhandled US mock URL: ${url}` }, 404);
  };

  return { arFetch, usFetch };
}

describe('Pieza P1-4 — Calendarios causales, ratios PIT y persistencia histórica', () => {
  const handles: HttpWsServerHandle[] = [];
  const tempDirs: string[] = [];

  async function makeIsolatedTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), `qot-p1-4-${prefix}-`));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (handles.length > 0) {
      const handle = handles.pop();
      if (handle !== undefined) {
        await handle.stop();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  // =========================================================================
  // 26.1. PARIDAD 100 % CONTRA EL ORÁCULO INDEPENDIENTE PYTHON
  // =========================================================================
  describe('26.1 Paridad exacta contra fixtures/pit_calendar_ratios_reference.json', () => {
    it('valida integridad estructural del fixture JSON (UTF-8, LF, cero NaN/Infinity y conteos exactos)', () => {
      expect(FIXTURE_RAW.includes('\r\n')).toBe(false);
      expect(JSON_FORBIDDEN_TOKEN.test(FIXTURE_RAW)).toBe(false);
      expect(FIXTURE.meta.schemaVersion).toBe(1);
      expect(FIXTURE.meta.piece).toBe('P1-4');
      expect(FIXTURE.calendarCases.length).toBe(FIXTURE.meta.counts.calendarCases);
      expect(FIXTURE.calendarCases.length).toBeGreaterThanOrEqual(45);
      expect(FIXTURE.ratioReference.canonicalCases.length).toBe(FIXTURE.meta.counts.canonicalRatioCases);
      expect(FIXTURE.ratioReference.syntheticTable.queries.length).toBe(FIXTURE.meta.counts.syntheticRatioQueries);
      expect(FIXTURE.ratioReference.invalidTableCases.length).toBe(FIXTURE.meta.counts.invalidRatioTableCases);
      expect(FIXTURE.ivOnlyReference.validCases.length).toBe(FIXTURE.meta.counts.ivOnlyValidCases);
      expect(FIXTURE.ivOnlyReference.invalidCases.length).toBe(FIXTURE.meta.counts.ivOnlyInvalidCases);

      const sha256 = createHash('sha256').update(Buffer.from(FIXTURE_RAW, 'utf8')).digest('hex').toUpperCase();
      expect(sha256).toHaveLength(64);
    });

    it('verifica el 100 % de calendarCases (eras BYMA, T1/T0, DST IANA, feriados, EARLY y bordes al segundo)', () => {
      for (const c of FIXTURE.calendarCases) {
        const actual = evaluatePitMarketCalendar(c.input.asOfUtcSec, {
          arHolidays: c.input.arHolidays,
          usHolidays: c.input.usHolidays,
          assumeValidSessionWhenUnverified: c.input.assumeValidSessionWhenUnverified,
          ...(c.input.settlementTerm !== null ? { settlementTerm: c.input.settlementTerm } : {}),
        });

        expect(actual.sessionRegime, c.caseId).toBe(c.expected.sessionRegime);
        expect(actual.bymaScheduleEra, c.caseId).toBe(c.expected.bymaScheduleEra);
        expect(actual.settlementTerm, c.caseId).toBe(c.expected.settlementTerm);
        expect(actual.dstMode, c.caseId).toBe(c.expected.dstMode);
        expect(actual.arDateKey, c.caseId).toBe(c.expected.arDateKey);
        expect(actual.nyDateKey, c.caseId).toBe(c.expected.nyDateKey);
        expect(actual.bymaOpen, c.caseId).toBe(c.expected.bymaOpen);
        expect(actual.nyOpen, c.caseId).toBe(c.expected.nyOpen);
        expect(actual.hasEffectiveOverlap, c.caseId).toBe(c.expected.hasEffectiveOverlap);
        expect(actual.inBymaPreMarket, c.caseId).toBe(c.expected.inBymaPreMarket);
        expect(actual.isArTradingDay, c.caseId).toBe(c.expected.isArTradingDay);
        expect(actual.isUsTradingDay, c.caseId).toBe(c.expected.isUsTradingDay);
        expect(actual.isUsEarlyCloseDay, c.caseId).toBe(c.expected.isUsEarlyCloseDay);
        expect(actual.bymaOpenMinutesArt, c.caseId).toBe(c.expected.bymaOpenMinutesArt);
        expect(actual.bymaCloseMinutesArt, c.caseId).toBe(c.expected.bymaCloseMinutesArt);
        expect(actual.usOpenMinutesEt, c.caseId).toBe(c.expected.usOpenMinutesEt);
        expect(actual.usEffectiveCloseMinutesEt, c.caseId).toBe(c.expected.usEffectiveCloseMinutesEt);
        expect(actual.bymaCalendarStatus, c.caseId).toBe(c.expected.bymaCalendarStatus);
        expect(actual.usCalendarStatus, c.caseId).toBe(c.expected.usCalendarStatus);
        expect(actual.bymaClosedReason, c.caseId).toBe(c.expected.bymaClosedReason);
        expect(actual.usClosedReason, c.caseId).toBe(c.expected.usClosedReason);
        expect(actual.isVerifiedSession, c.caseId).toBe(c.expected.isVerifiedSession);

        // Paridad adicional contra el wrapper compatible `classifySessionRegime` en casos verificados
        if (!c.input.assumeValidSessionWhenUnverified) {
          const compat = classifySessionRegime(
            c.input.asOfUtcSec,
            c.input.arHolidays,
            c.input.usHolidays,
            c.input.settlementTerm ?? DEFAULT_SETTLEMENT_TERM,
          );
          expect(compat.sessionRegime, `${c.caseId}:compat.sessionRegime`).toBe(c.expected.sessionRegime);
          expect(compat.bymaOpen, `${c.caseId}:compat.bymaOpen`).toBe(c.expected.bymaOpen);
          expect(compat.nyOpen, `${c.caseId}:compat.nyOpen`).toBe(c.expected.nyOpen);
          expect(compat.bymaScheduleEra, `${c.caseId}:compat.bymaScheduleEra`).toBe(c.expected.bymaScheduleEra);
          expect(compat.settlementTerm, `${c.caseId}:compat.settlementTerm`).toBe(c.expected.settlementTerm);
          expect(compat.isUsEarlyCloseDay, `${c.caseId}:compat.isUsEarlyCloseDay`).toBe(c.expected.isUsEarlyCloseDay);
        }
      }

      // Verificación explícita de precedencia feriado completo > cierre anticipado en `isUsEarlyCloseDay`
      expect(isUsEarlyCloseDay('2026-07-03')).toBe(false);
      expect(resolveUsExchangeCalendarDay('2026-07-03').status).toBe('FULL_HOLIDAY');
      expect(isUsEarlyCloseDay('2025-07-03')).toBe(true);
      expect(isUsEarlyCloseDay('2026-11-27')).toBe(true);
      expect(isUsEarlyCloseDay('2026-12-24')).toBe(true);
    });

    it('verifica el 100 % de ratioReference (canonicalCases, syntheticTable.queries e invalidTableCases)', () => {
      const checkCase = (
        c: OracleRatioCase,
        fn: (sym: string, asOf: string) => ReturnType<typeof resolveConversionRatioPit>,
      ): void => {
        const res = fn(c.input.symbol, c.input.asOfDateUtcIso);
        expect(res.status, c.caseId).toBe(c.expected.status);
        expect(res.validFrom, c.caseId).toBe(c.expected.validFrom);
        expect(res.validTo, c.caseId).toBe(c.expected.validTo);
        expect(res.effectiveDateArt, c.caseId).toBe(c.expected.effectiveDateArt);
        expect(res.diagnosticReason, c.caseId).toBe(c.expected.diagnosticReason);

        if (c.expected.status === 'VERIFIED_PIT' && c.expected.exactRational !== null) {
          const { numerator, denominator } = c.expected.exactRational;
          const exactRatio = numerator / denominator;
          expect(Number.isFinite(res.conversionRatio), c.caseId).toBe(true);
          expect(res.dtoConversionRatio, c.caseId).not.toBeNull();
          if (denominator === 1) {
            expect(res.conversionRatio, c.caseId).toBe(numerator);
            expect(res.dtoConversionRatio, c.caseId).toBe(numerator);
          } else {
            // Tolerancia IEEE-754 explícita 1e-12 para fracciones racionales periódicas como 1/3
            expect(Math.abs(res.conversionRatio - exactRatio), c.caseId).toBeLessThanOrEqual(1e-12);
            expect(Math.abs((res.dtoConversionRatio ?? 0) - exactRatio), c.caseId).toBeLessThanOrEqual(1e-12);
          }
          if (c.expected.cclDimensionalCheck !== null) {
            const { localArs, usUsd, expectedImpliedCcl } = c.expected.cclDimensionalCheck;
            const impliedCcl = (localArs * res.conversionRatio) / usUsd;
            expect(Math.abs(impliedCcl - expectedImpliedCcl), `${c.caseId}:ccl`).toBeLessThanOrEqual(1e-9);
          }
        } else {
          expect(Number.isNaN(res.conversionRatio), `${c.caseId}:NaN`).toBe(true);
          expect(res.dtoConversionRatio, `${c.caseId}:null`).toBeNull();
        }
      };

      for (const c of FIXTURE.ratioReference.canonicalCases) {
        checkCase(c, resolveConversionRatioPit);
      }

      const syntheticResolver = createConversionRatioPitResolver(FIXTURE.ratioReference.syntheticTable.entries);
      for (const q of FIXTURE.ratioReference.syntheticTable.queries) {
        checkCase(q, syntheticResolver.resolve);
      }

      for (const inv of FIXTURE.ratioReference.invalidTableCases) {
        const validation = validateConversionRatioPitTable(inv.entries);
        expect(validation.valid, inv.caseId).toBe(false);
        expect(
          validation.issues.some((iss) => iss.code === inv.expectedIssueCode),
          `${inv.caseId}:${inv.expectedIssueCode}`,
        ).toBe(true);
        expect(() => createConversionRatioPitResolver(inv.entries), inv.caseId).toThrow();
      }
    });

    it('verifica el 100 % de ivOnlyReference (validCases e invalidCases)', () => {
      for (const vc of FIXTURE.ivOnlyReference.validCases) {
        const res = computeAndValidateIvOnlyEntry(vc.input);
        expect(res.ok, vc.caseId).toBe(true);
        if (res.ok) {
          expect(res.entry.bucketTs, vc.caseId).toBe(vc.expected.bucketTs);
          expect(res.entry.totalContracts, vc.caseId).toBe(vc.input.totalContracts);
          expect(res.entry.ownSolvedIvContracts, vc.caseId).toBe(vc.input.ownSolvedIvContracts);
          expect(res.entry.providerFallbackIvContracts, vc.caseId).toBe(vc.input.providerFallbackIvContracts);
          if (vc.expected.exactRational === null) {
            expect(res.entry.ivOnlyShare, vc.caseId).toBeNull();
          } else {
            const { numerator, denominator } = vc.expected.exactRational;
            const exact = numerator / denominator;
            expect(res.entry.ivOnlyShare, vc.caseId).not.toBeNull();
            expect(Math.abs((res.entry.ivOnlyShare ?? 0) - exact), vc.caseId).toBeLessThanOrEqual(1e-12);
          }
        }
      }

      for (const ic of FIXTURE.ivOnlyReference.invalidCases) {
        const rawTotal =
          ic.input.totalContracts === 'NaN'
            ? Number.NaN
            : ic.input.totalContracts === 'Infinity'
              ? Number.POSITIVE_INFINITY
              : ic.input.totalContracts;
        const res = computeAndValidateIvOnlyEntry({
          asOfUtcSec: ic.input.asOfUtcSec,
          symbol: 'GGAL',
          market: 'US',
          sessionRegime: 'OVERLAP',
          bymaScheduleEra: 'BYMA_NOV2026_PLUS',
          settlementTerm: 'T1_24H',
          totalContracts: rawTotal,
          ownSolvedIvContracts: ic.input.ownSolvedIvContracts,
          providerFallbackIvContracts: ic.input.providerFallbackIvContracts,
        });
        expect(res.ok, ic.caseId).toBe(false);
        if (!res.ok) {
          expect(res.code, ic.caseId).toBe(ic.expectedCode);
        }
      }
    });
  });

  // =========================================================================
  // 26.2. CONTEMPORANEIDAD Y GUARDAS ANTI-LOOK-AHEAD
  // =========================================================================
  describe('26.2 Guardas causales y anti-look-ahead en evaluateCclContemporaneity', () => {
    it('rechaza CONTEMPORANEOUS fuera de solapamiento causal real aunque el llamador declare OVERLAP', () => {
      const nonOverlapScenarios: readonly {
        readonly label: string;
        readonly evalSec: number;
        readonly settlementTerm?: SettlementTerm;
      }[] = [
        {
          label: 'Post cierre EARLY EST 2026-11-27 15:00:00 ART exacto (13:00 EST)',
          evalSec: artWallToUtcSec('2026-11-27', '15:00:00'),
        },
        {
          label: 'Post cierre EARLY EST 2026-11-27 15:15:00 ART',
          evalSec: artWallToUtcSec('2026-11-27', '15:15:00'),
        },
        {
          label: 'Post cierre EARLY EDT 2025-07-03 14:00:00 ART exacto (13:00 EDT)',
          evalSec: artWallToUtcSec('2025-07-03', '14:00:00'),
        },
        {
          label: 'Feriado completo US 2026-07-03 13:00:00 ART (Independence Day Observed)',
          evalSec: artWallToUtcSec('2026-07-03', '13:00:00'),
        },
        {
          label: 'Feriado BYMA 2026-03-24 13:00:00 ART',
          evalSec: artWallToUtcSec('2026-03-24', '13:00:00'),
        },
        {
          label: 'BYMA aún no abrió (2025-07-24 10:45:00 ART en BYMA_PRE_JUL2025 aunque NY EDT esté abierto)',
          evalSec: artWallToUtcSec('2025-07-24', '10:45:00'),
        },
        {
          label: 'BYMA cerró a las 17:00 ART en era BYMA_JUL2025_OCT2026 (2025-11-12 17:30:00 ART)',
          evalSec: artWallToUtcSec('2025-11-12', '17:30:00'),
        },
        {
          label: 'BYMA T0_CI cerró a las 17:00 ART en era BYMA_NOV2026_PLUS (2026-11-12 17:30:00 ART)',
          evalSec: artWallToUtcSec('2026-11-12', '17:30:00'),
          settlementTerm: 'T0_CI',
        },
        {
          label: 'Cierre exacto 18:00:00 ART en era BYMA_NOV2026_PLUS T1_24H [apertura, cierre)',
          evalSec: artWallToUtcSec('2026-11-12', '18:00:00'),
          settlementTerm: 'T1_24H',
        },
        {
          label: 'Fecha fuera de cobertura certificada BYMA sin condicionamiento explícito (2027-06-15 13:00:00 ART)',
          evalSec: artWallToUtcSec('2027-06-15', '13:00:00'),
        },
      ];

      for (const sc of nonOverlapScenarios) {
        const res = evaluateCclContemporaneity({
          byma: { price: 6_400, timeSec: sc.evalSec - 5, receivedAtSec: sc.evalSec - 4 },
          adr: { price: 53.0, timeSec: sc.evalSec - 5, receivedAtSec: sc.evalSec - 4 },
          evaluationNowSec: sc.evalSec,
          marketRegime: 'OVERLAP',
          isEodMode: false,
          ...(sc.settlementTerm !== undefined ? { settlementTerm: sc.settlementTerm } : {}),
        });
        expect(res.cclQuality, sc.label).not.toBe('CONTEMPORANEOUS');
        expect(res.livePublishable, sc.label).toBe(false);
        expect(res.rejectReason, sc.label).toBe('NON_OVERLAP_REGIME');
      }
    });

    it('rechaza cualquier observación o recepción futura respecto de evaluationNowSec (anti-look-ahead)', () => {
      const evalSec = artWallToUtcSec('2026-11-12', '13:00:00');

      const futureBymaTrade = evaluateCclContemporaneity({
        byma: { price: 6_400, timeSec: evalSec + 1 },
        adr: { price: 53.0, timeSec: evalSec - 2 },
        evaluationNowSec: evalSec,
        marketRegime: 'OVERLAP',
      });
      expect(futureBymaTrade.cclQuality).toBe('STALE_LEG');
      expect(futureBymaTrade.rejectReason).toBe('FUTURE_CLOCK_SKEW');
      expect(futureBymaTrade.livePublishable).toBe(false);

      const futureAdrTrade = evaluateCclContemporaneity({
        byma: { price: 6_400, timeSec: evalSec - 2 },
        adr: { price: 53.0, timeSec: evalSec + 30 },
        evaluationNowSec: evalSec,
        marketRegime: 'OVERLAP',
      });
      expect(futureAdrTrade.cclQuality).toBe('STALE_LEG');
      expect(futureAdrTrade.rejectReason).toBe('FUTURE_CLOCK_SKEW');

      const futureReceivedAt = evaluateCclContemporaneity({
        byma: { price: 6_400, timeSec: evalSec - 3, receivedAtSec: evalSec + 1 },
        adr: { price: 53.0, timeSec: evalSec - 3, receivedAtSec: evalSec - 2 },
        evaluationNowSec: evalSec,
        marketRegime: 'OVERLAP',
      });
      expect(futureReceivedAt.cclQuality).toBe('STALE_LEG');
      expect(futureReceivedAt.rejectReason).toBe('FUTURE_CLOCK_SKEW');
      expect(futureReceivedAt.livePublishable).toBe(false);
    });

    it('preserva CONTEMPORANEOUS durante solapamientos causales legítimos en las 3 eras', () => {
      const validOverlaps: readonly { readonly label: string; readonly evalSec: number }[] = [
        {
          label: 'BYMA_PRE_JUL2025 EDT 2025-07-24 12:00:00 ART',
          evalSec: artWallToUtcSec('2025-07-24', '12:00:00'),
        },
        {
          label: 'BYMA_JUL2025_OCT2026 EDT nuevo tramo 10:30–11:00 ART (2025-07-28 10:45:00 ART)',
          evalSec: artWallToUtcSec('2025-07-28', '10:45:00'),
        },
        {
          label: 'BYMA_NOV2026_PLUS EST nuevo tramo 17:00–18:00 ART T1_24H (2026-11-12 17:30:00 ART)',
          evalSec: artWallToUtcSec('2026-11-12', '17:30:00'),
        },
        {
          label: 'Un segundo antes del cierre EARLY EST (2026-11-27 14:59:59 ART)',
          evalSec: artWallToUtcSec('2026-11-27', '14:59:59'),
        },
      ];

      for (const sc of validOverlaps) {
        const res = evaluateCclContemporaneity({
          byma: { price: 6_400, timeSec: sc.evalSec - 10, receivedAtSec: sc.evalSec - 9 },
          adr: { price: 53.0, timeSec: sc.evalSec - 8, receivedAtSec: sc.evalSec - 7 },
          evaluationNowSec: sc.evalSec,
          marketRegime: 'OVERLAP',
        });
        expect(res.cclQuality, sc.label).toBe('CONTEMPORANEOUS');
        expect(res.livePublishable, sc.label).toBe(true);
        expect(res.rejectReason, sc.label).toBeNull();
      }
    });
  });

  // =========================================================================
  // 26.3. RATIOS POINT-IN-TIME E INTEGRACIÓN ARGENTINAMARKETRUNTIME
  // =========================================================================
  describe('26.3 Resolución PIT de ratios ADR/CEDEAR e integración sin fallback estático', () => {
    it('valida toda la tabla canónica, respeta nomenclatura (sin kappa) y resuelve bordes UTC/ART', () => {
      const tableValidation = validateConversionRatioPitTable(CANONICAL_CONVERSION_RATIOS_PIT);
      expect(tableValidation.valid).toBe(true);
      expect(tableValidation.issues).toHaveLength(0);

      for (const exportedKey of Object.keys(conversionRatiosModule)) {
        expect(exportedKey.toLowerCase()).not.toContain('kappa');
      }

      // Frontera nocturna UTC vs America/Argentina/Buenos_Aires (-03:00)
      const parsed0130Z = parseEffectiveConversionDateArt('2024-01-24T01:30:00Z');
      expect(parsed0130Z).toEqual({
        ok: true,
        effectiveDateArt: '2024-01-23',
        queryEpochMs: Date.parse('2024-01-24T01:30:00Z'),
      });
      const parsed0300Z = parseEffectiveConversionDateArt('2024-01-24T03:00:00Z');
      expect(parsed0300Z).toEqual({
        ok: true,
        effectiveDateArt: '2024-01-24',
        queryEpochMs: Date.parse('2024-01-24T03:00:00Z'),
      });

      // SPY: antes de listado -> no resuelto; 2022-01-18..2026-05-28 -> 20:1; desde 2026-05-29 -> 60:1
      expect(resolveConversionRatioPit('SPY', '2022-01-17').status).toBe('UNRESOLVED_BEFORE_COVERAGE');
      expect(resolveConversionRatioPit('SPY', '2024-08-15').conversionRatio).toBe(20);
      expect(resolveConversionRatioPit('SPY', '2026-05-28').conversionRatio).toBe(20);
      expect(resolveConversionRatioPit('SPY', '2026-05-29').conversionRatio).toBe(60);

      // NVDA: antes de 2024-06-10 -> no resuelto (sin deducir tramo dudoso); desde 2024-06-10 -> 24:1
      const nvdaPre = resolveConversionRatioPit('NVDA', '2024-06-09');
      expect(nvdaPre.status).toBe('UNRESOLVED_BEFORE_COVERAGE');
      expect(Number.isNaN(nvdaPre.conversionRatio)).toBe(true);
      expect(nvdaPre.dtoConversionRatio).toBeNull();
      expect(resolveConversionRatioPit('NVDA', '2024-06-10').conversionRatio).toBe(24);
    });

    it('ArgentinaMarketRuntime resuelve ratios históricos por asOfUtcSec y anula CCL cuando el ratio no está cubierto', async () => {
      const spinArAt = async (asOfUtcSec: number) => {
        const mocks = createOfflineSpecialistMocks({ asOfUtcSec });
        const arRuntime = new ArgentinaMarketRuntime({
          fetchFn: mocks.arFetch,
          secrets: [FAKE_SECRET],
          nowMsFn: () => asOfUtcSec * 1_000,
          minData912IntervalMs: 0,
          storageDir: null,
        });
        const runtime = new MarketRuntime({
          apiKey: FAKE_SECRET,
          secrets: [FAKE_SECRET],
          fetchFn: mocks.usFetch,
          nowMsFn: () => asOfUtcSec * 1_000,
          storageDir: null,
        });
        const server = createHttpWsServer({
          runtime,
          arRuntime,
          secrets: [FAKE_SECRET],
          port: 0,
        });
        handles.push(server);
        const addr = await server.start();
        const baseUrl = `http://${addr.host}:${String(addr.port)}`;
        const ovRes = await fetch(`${baseUrl}/api/ar/overview`);
        expect(ovRes.status).toBe(200);
        const ovRaw = await ovRes.text();
        expect(JSON_FORBIDDEN_TOKEN.test(ovRaw)).toBe(false);
        const ov = JSON.parse(ovRaw) as ArOverviewResponse;

        const detailRes = await fetch(`${baseUrl}/api/ar/stock?symbol=AAPL`);
        expect(detailRes.status).toBe(200);
        const detailRaw = await detailRes.text();
        expect(JSON_FORBIDDEN_TOKEN.test(detailRaw)).toBe(false);
        const detail = JSON.parse(detailRaw) as ArStockDetailResponse;
        return { ov, detail };
      };

      // 1) 2023-06-15 15:00:00Z -> AAPL ratio=10, SPY ratio=20, NVDA pre-split no resuelto (null)
      const hist2023 = await spinArAt(Math.floor(Date.parse('2023-06-15T15:00:00Z') / 1_000));
      const aapl2023 = hist2023.ov.cedears.find((c) => c.ticker === 'AAPL');
      const spy2023 = hist2023.ov.cedears.find((c) => c.ticker === 'SPY');
      const nvda2023 = hist2023.ov.cedears.find((c) => c.ticker === 'NVDA');
      expect(aapl2023?.conversionRatioPit).toBe(10);
      expect(aapl2023?.cclImplicit).toBeCloseTo((14_100 * 10) / 232, 6);
      expect(hist2023.detail.stock?.conversionRatioPit).toBe(10);
      expect(spy2023?.conversionRatioPit).toBe(20);
      expect(spy2023?.cclImplicit).toBeCloseTo((36_146 * 20) / 595, 6);
      expect(nvda2023?.conversionRatioPit).toBeNull();
      expect(nvda2023?.conversionRatioStatus).toBe('UNRESOLVED_BEFORE_COVERAGE');
      expect(nvda2023?.cclImplicit).toBeNull();

      // 2) 2026-11-18 15:00:00Z -> AAPL ratio=20, SPY ratio=60, NVDA ratio=24
      const post2026 = await spinArAt(Math.floor(Date.parse('2026-11-18T15:00:00Z') / 1_000));
      const aapl2026 = post2026.ov.cedears.find((c) => c.ticker === 'AAPL');
      const spy2026 = post2026.ov.cedears.find((c) => c.ticker === 'SPY');
      const nvda2026 = post2026.ov.cedears.find((c) => c.ticker === 'NVDA');
      expect(aapl2026?.conversionRatioPit).toBe(20);
      expect(aapl2026?.cclImplicit).toBeCloseTo((14_100 * 20) / 232, 6);
      expect(post2026.detail.stock?.conversionRatioPit).toBe(20);
      expect(spy2026?.conversionRatioPit).toBe(60);
      expect(spy2026?.cclImplicit).toBeCloseTo((36_146 * 60) / 595, 6);
      expect(nvda2026?.conversionRatioPit).toBe(24);
      expect(nvda2026?.cclImplicit).toBeCloseTo((28_800 * 24) / 120, 6);

      // 3) 2020-05-15 15:00:00Z (antes de AAPL 2020-08-31 y SPY 2022-01-18) -> cero fallback al ratio actual
      const pre2020 = await spinArAt(Math.floor(Date.parse('2020-05-15T15:00:00Z') / 1_000));
      const aapl2020 = pre2020.ov.cedears.find((c) => c.ticker === 'AAPL');
      const spy2020 = pre2020.ov.cedears.find((c) => c.ticker === 'SPY');
      expect(aapl2020?.conversionRatioPit).toBeNull();
      expect(aapl2020?.cclImplicit).toBeNull();
      expect(pre2020.detail.stock?.conversionRatioPit).toBeNull();
      expect(pre2020.detail.stock?.cclImplicit).toBeNull();
      expect(spy2020?.conversionRatioPit).toBeNull();
      expect(spy2020?.cclImplicit).toBeNull();
    });
  });

  // =========================================================================
  // 26.4. PERSISTENCIA ANEXO B EN GGALSPECIALISTRUNTIME (SECUENCIA DE 9 PASOS)
  // =========================================================================
  describe('26.4 Persistencia Anexo B IAMC multi-día, hidratación tras reinicio y causalidad PIT', () => {
    it('ejecuta la secuencia completa de 9 pasos con hidratación exacta, CARRY_FORWARD_NO_TRADE y anti-look-ahead', async () => {
      const storageDir = await makeIsolatedTempDir('anexo-b');

      const buildRuntimeAt = (asOfUtcSec: number): GgalSpecialistRuntime => {
        const mocks = createOfflineSpecialistMocks({ asOfUtcSec });
        const runtime = new MarketRuntime({
          apiKey: FAKE_SECRET,
          secrets: [FAKE_SECRET],
          fetchFn: mocks.usFetch,
          nowMsFn: () => asOfUtcSec * 1_000,
          storageDir: null,
        });
        const arRuntime = new ArgentinaMarketRuntime({
          fetchFn: mocks.arFetch,
          secrets: [FAKE_SECRET],
          nowMsFn: () => asOfUtcSec * 1_000,
          minData912IntervalMs: 0,
          storageDir: null,
        });
        return new GgalSpecialistRuntime({
          runtime,
          arRuntime,
          fetchFn: mocks.arFetch,
          secrets: [FAKE_SECRET],
          nowMsFn: () => asOfUtcSec * 1_000,
          storageDir,
        });
      };

      // Paso 1: Crear primera instancia del runtime (miércoles 2026-10-14 15:00 ART)
      const day1Sec = artWallToUtcSec('2026-10-14', '15:00:00');
      const ggal1 = buildRuntimeAt(day1Sec);

      // Paso 2: Guardar un snapshot válido de Anexo B IAMC
      const rawDay1 = [
        'Fecha 2026-10-14',
        'GFGC6000DI  85.000  140.000  32.000  8.000',
        'GFGV6000DI  12.000  95.000   22.000  4.000',
        'GFGC6400DI  110.000 180.000  45.000  12.000',
        'GFGV6400DI  18.000  130.000  28.000  6.000',
        'GFGC6800DI  160.000 210.000  38.000  10.000',
        'GFGV6800DI  5.000   70.000   15.000  2.000',
      ].join('\n');
      const ingest1 = ggal1.ingestAnexoB({
        rawText: rawDay1,
        availableFromUtcSec: day1Sec,
      });
      expect(ingest1.record.asOfDate).toBe('2026-10-14');
      expect(ingest1.record.totals.callUncoveredNom).toBe(530_000);

      // Paso 3: Esperar flush determinista y verificar escritura JSONL en disco
      await ggal1.flushPersistence();
      const anexoFile = join(storageDir, ANEXO_B_HISTORY_FILENAME);
      expect(existsSync(anexoFile)).toBe(true);
      const rawJsonl1 = await readFile(anexoFile, 'utf8');
      expect(JSON_FORBIDDEN_TOKEN.test(rawJsonl1)).toBe(false);
      expect(rawJsonl1.trim().split('\n')).toHaveLength(1);

      // Paso 4: Cerrar/destruir la primera instancia
      ggal1.stop();

      // Paso 5: Crear una nueva instancia apuntando al mismo storageDir varios días hábiles después (lunes 2026-10-19)
      const dayMultiSec = artWallToUtcSec('2026-10-19', '13:00:00');
      const ggal2 = buildRuntimeAt(dayMultiSec);

      // Paso 6: Verificar hidratación exacta desde disco
      const hydrated = ggal2.getAnexoBState('2026-10-14');
      expect(hydrated).not.toBeNull();
      expect(hydrated?.asOfDate).toBe('2026-10-14');
      expect(hydrated?.totals.strikesCount).toBe(3);
      expect(hydrated?.totals.callUncoveredNom).toBe(530_000);
      expect(hydrated?.totals.putUncoveredNom).toBe(295_000);
      expect(hydrated?.rows).toHaveLength(3);

      // Paso 7: Verificar CARRY_FORWARD_NO_TRADE tras múltiples días hábiles sin nuevo Anexo B
      const clearingCarry = await ggal2.getClearingRisk();
      expect(clearingCarry.clearingRisk.status).toBe('OPERATIONAL');
      if (clearingCarry.clearingRisk.status === 'OPERATIONAL') {
        expect(clearingCarry.clearingRisk.anexoBStatus).toBe('CARRY_FORWARD_NO_TRADE');
        expect(clearingCarry.clearingRisk.anexoBTradeDate).toBe('2026-10-14');
      }
      expect(clearingCarry.clearingRisk.totalUncoveredNom).toBe(530_000 + 295_000);

      const structCarry: GgalStructurePinningResponse = await ggal2.getStructurePinning();
      expect(structCarry.telemetry.anexoBStatus).toBe('T-1 ANEXO B');
      expect(structCarry.telemetry.anexoBAsOfDate).toBe('2026-10-14');
      expect((structCarry.telemetry.anexoBLagTradingDays ?? 0) >= 3).toBe(true);

      // Paso 8: Ingestar un snapshot futuro (2026-10-20) y verificar que consultas históricas del 2026-10-15 NO lo usen
      const futureDaySec = artWallToUtcSec('2026-10-20', '16:00:00');
      const rawFuture = [
        'Fecha 2026-10-20',
        'GFGC6000DI  300.000 500.000  32.000  8.000',
        'GFGV6000DI  12.000  95.000   22.000  4.000',
        'GFGC6400DI  300.000 500.000  45.000  12.000',
        'GFGV6400DI  18.000  130.000  28.000  6.000',
        'GFGC6800DI  300.000 500.000  38.000  10.000',
        'GFGV6800DI  5.000   70.000   15.000  2.000',
      ].join('\n');
      ggal2.ingestAnexoB({
        rawText: rawFuture,
        availableFromUtcSec: futureDaySec,
      });
      await ggal2.flushPersistence();
      ggal2.stop();

      // Rehidratar en una 3ra instancia posicionada históricamente el jueves 2026-10-15 14:00 ART
      const histQuerySec = artWallToUtcSec('2026-10-15', '14:00:00');
      const ggalHist = buildRuntimeAt(histQuerySec);
      const causal1015: AnexoBStoredRecord | null = ggalHist.getAnexoBCausalState('2026-10-15', histQuerySec);
      expect(causal1015?.asOfDate).toBe('2026-10-14');
      expect(causal1015?.totals.callUncoveredNom).toBe(530_000);

      const structHist = await ggalHist.getStructurePinning();
      expect(structHist.telemetry.anexoBAsOfDate).toBe('2026-10-14');
      const clearingHist = await ggalHist.getClearingRisk();
      expect(clearingHist.clearingRisk.status).toBe('OPERATIONAL');
      if (clearingHist.clearingRisk.status === 'OPERATIONAL') {
        expect(clearingHist.clearingRisk.anexoBTradeDate).toBe('2026-10-14');
      }
      expect(clearingHist.clearingRisk.totalUncoveredNom).toBe(530_000 + 295_000);
      ggalHist.stop();

      // Verificar también causalidad intra-día por availableFromUtcSec y retención de revisiones
      const revStore = new PitLedgersStore({ storageDir });
      const beforeAvail = revStore.resolveCausalAnexoB('2026-10-20', {
        evaluationUtcSec: futureDaySec - 1,
      });
      expect(beforeAvail?.asOfDate).toBe('2026-10-14');
      const atAvail = revStore.resolveCausalAnexoB('2026-10-20', {
        evaluationUtcSec: futureDaySec,
      });
      expect(atAvail?.asOfDate).toBe('2026-10-20');
      expect(atAvail?.totals.callUncoveredNom).toBe(1_500_000);

      // Paso 9: Limpieza determinista y verificación de eliminación física
      await rm(storageDir, { recursive: true, force: true });
      expect(existsSync(storageDir)).toBe(false);
    });
  });

  // =========================================================================
  // 26.5. PERSISTENCIA LEDGER IVONLY
  // =========================================================================
  describe('26.5 Persistencia ivOnly, deduplicación por bucket/reinicio y aislamiento de errores I/O', () => {
    it('escribe JSONL válido, calcula ivOnlyShare exacto (null en 0/0), deduplica tras reinicio y conserva observaciones distintas', async () => {
      const storageDir = await makeIsolatedTempDir('iv-only');
      const store1 = new PitLedgersStore({ storageDir });
      const ts1 = artWallToUtcSec('2026-11-12', '12:00:10');

      // 1) Escritura efectiva y fórmula exacta
      const r1 = store1.recordIvOnlyObservation({
        asOfUtcSec: ts1,
        symbol: 'GGAL',
        market: 'US',
        sessionRegime: 'OVERLAP',
        bymaScheduleEra: 'BYMA_NOV2026_PLUS',
        settlementTerm: 'T1_24H',
        totalContracts: 12,
        ownSolvedIvContracts: 9,
        providerFallbackIvContracts: 3,
      });
      expect(r1.accepted).toBe(true);
      expect(r1.deduplicated).toBe(false);
      expect(r1.entry?.ivOnlyShare).toBe(0.25);

      // 2) Deduplicación dentro del mismo bucket de 60s con mismos contadores
      const rDup = store1.recordIvOnlyObservation({
        asOfUtcSec: ts1 + 25,
        symbol: 'GGAL',
        market: 'US',
        sessionRegime: 'OVERLAP',
        bymaScheduleEra: 'BYMA_NOV2026_PLUS',
        settlementTerm: 'T1_24H',
        totalContracts: 12,
        ownSolvedIvContracts: 9,
        providerFallbackIvContracts: 3,
      });
      expect(rDup.accepted).toBe(true);
      expect(rDup.deduplicated).toBe(true);

      // 3) `null` cuando totalContracts === 0
      const rZero = store1.recordIvOnlyObservation({
        asOfUtcSec: ts1 + 65,
        symbol: 'GGAL',
        market: 'BYMA',
        sessionRegime: 'OVERLAP',
        bymaScheduleEra: 'BYMA_NOV2026_PLUS',
        settlementTerm: 'T1_24H',
        totalContracts: 0,
        ownSolvedIvContracts: 0,
        providerFallbackIvContracts: 0,
      });
      expect(rZero.accepted).toBe(true);
      expect(rZero.deduplicated).toBe(false);
      expect(rZero.entry?.ivOnlyShare).toBeNull();

      // 4) Conservación de observación materialmente distinta dentro del mismo bucket
      const rDistinct = store1.recordIvOnlyObservation({
        asOfUtcSec: ts1 + 30,
        symbol: 'GGAL',
        market: 'US',
        sessionRegime: 'OVERLAP',
        bymaScheduleEra: 'BYMA_NOV2026_PLUS',
        settlementTerm: 'T1_24H',
        totalContracts: 12,
        ownSolvedIvContracts: 8,
        providerFallbackIvContracts: 4,
      });
      expect(rDistinct.accepted).toBe(true);
      expect(rDistinct.deduplicated).toBe(false);

      await store1.flushPersistence();
      const ivPath = join(storageDir, IV_ONLY_LEDGER_FILENAME);
      const rawLines = (await readFile(ivPath, 'utf8')).trim().split('\n');
      expect(rawLines).toHaveLength(3);
      for (const line of rawLines) {
        expect(JSON_FORBIDDEN_TOKEN.test(line)).toBe(false);
        const parsed = JSON.parse(line) as Record<string, unknown>;
        expect(parsed['schemaVersion']).toBe(PIT_LEDGER_SCHEMA_VERSION);
      }

      // 5) Deduplicación tras reinicio en una nueva instancia
      const store2 = new PitLedgersStore({ storageDir });
      expect(store2.getIvOnlyEntries()).toHaveLength(3);
      const rAfterRestart = store2.recordIvOnlyObservation({
        asOfUtcSec: ts1 + 40,
        symbol: 'GGAL',
        market: 'US',
        sessionRegime: 'OVERLAP',
        bymaScheduleEra: 'BYMA_NOV2026_PLUS',
        settlementTerm: 'T1_24H',
        totalContracts: 12,
        ownSolvedIvContracts: 9,
        providerFallbackIvContracts: 3,
      });
      expect(rAfterRestart.deduplicated).toBe(true);
      await store2.flushPersistence();
      const linesAfterRestart = (await readFile(ivPath, 'utf8')).trim().split('\n');
      expect(linesAfterRestart).toHaveLength(3);
    });

    it('evita duplicar por múltiples consumidores de caché y aísla fallos de I/O manteniendo HTTP 200', async () => {
      const storageDir = await makeIsolatedTempDir('iv-only-http');
      const asOfUtcSec = artWallToUtcSec('2026-11-12', '13:15:00');
      const mocks = createOfflineSpecialistMocks({ asOfUtcSec });

      const failingFsOps: PitLedgersFsOps = {
        mkdir: () => Promise.resolve(),
        appendFile: () =>
          Promise.reject(new Error('Simulated EIO disk full token=PIT_P1_4_TEST_SECRET')),
        writeFile: () => Promise.reject(new Error('Simulated EIO writeFile')),
        rename: () => Promise.reject(new Error('Simulated EIO rename')),
      };
      const sharedStore = new PitLedgersStore({
        storageDir,
        fsOps: failingFsOps,
      });

      const runtime = new MarketRuntime({
        apiKey: FAKE_SECRET,
        secrets: [FAKE_SECRET],
        fetchFn: mocks.usFetch,
        nowMsFn: () => asOfUtcSec * 1_000,
        pitLedgers: sharedStore,
      });
      const arRuntime = new ArgentinaMarketRuntime({
        fetchFn: mocks.arFetch,
        secrets: [FAKE_SECRET],
        nowMsFn: () => asOfUtcSec * 1_000,
        minData912IntervalMs: 0,
        pitLedgers: sharedStore,
      });
      const server = createHttpWsServer({
        runtime,
        arRuntime,
        secrets: [FAKE_SECRET],
        port: 0,
      });
      handles.push(server);
      const addr = await server.start();
      const baseUrl = `http://${addr.host}:${String(addr.port)}`;

      // Múltiples lecturas concurrentes/secuenciales sobre el mismo snapshot cacheado -> 1 sola observación por mercado
      const [arOpt1, arOpt2, arOpt3] = await Promise.all([
        fetch(`${baseUrl}/api/ar/options?underlying=GGAL`),
        fetch(`${baseUrl}/api/ar/options?underlying=GGAL`),
        fetch(`${baseUrl}/api/ar/options?underlying=GGAL`),
      ]);
      expect(arOpt1.status).toBe(200);
      expect(arOpt2.status).toBe(200);
      expect(arOpt3.status).toBe(200);
      const arOptJson = (await arOpt1.json()) as ArOptionsResponse;
      expect(arOptJson.underlying).toBe('GGAL');

      const [usSnap1, usSnap2] = await Promise.all([
        runtime.getSnapshot('GGAL', { forceRefresh: false }),
        runtime.getSnapshot('GGAL', { forceRefresh: false }),
      ]);
      expect(usSnap1.symbol).toBe('GGAL');
      expect(usSnap2.symbol).toBe('GGAL');

      await Promise.all([runtime.flushPersistence(), arRuntime.flushPersistence()]);

      const entries = sharedStore.getIvOnlyEntries();
      const bymaEntries = entries.filter((e) => e.market === 'AR' && e.symbol === 'GGAL');
      const usEntries = entries.filter((e) => e.market === 'US' && e.symbol === 'GGAL');
      expect(bymaEntries).toHaveLength(1);
      expect(usEntries).toHaveLength(1);

      const diag = sharedStore.getDiagnostics();
      expect(diag.writeErrors.length).toBeGreaterThanOrEqual(2);
      for (const errMsg of diag.writeErrors) {
        expect(errMsg).not.toContain(FAKE_SECRET);
      }
    });
  });

  // =========================================================================
  // 26.6. PERSISTENCIA LEDGER KAPPA OU
  // =========================================================================
  describe('26.6 Persistencia Kappa OU sin alterar fórmulas de calibración', () => {
    it('persiste calibraciones finitas en GgalSpecialistRuntime, excluye NaN, deduplica tras reinicio y preserva fórmulas OU', async () => {
      const storageDir = await makeIsolatedTempDir('kappa-ou');
      const asOfUtcSec = artWallToUtcSec('2026-11-12', '13:30:00');

      const createSpecialist = (opts: { readonly sec: number; readonly historyCount?: number }) => {
        const mocks = createOfflineSpecialistMocks({
          asOfUtcSec: opts.sec,
          ...(opts.historyCount !== undefined ? { historyCount: opts.historyCount } : {}),
        });
        const runtime = new MarketRuntime({
          apiKey: FAKE_SECRET,
          secrets: [FAKE_SECRET],
          fetchFn: mocks.usFetch,
          nowMsFn: () => opts.sec * 1_000,
          storageDir: null,
        });
        const arRuntime = new ArgentinaMarketRuntime({
          fetchFn: mocks.arFetch,
          secrets: [FAKE_SECRET],
          nowMsFn: () => opts.sec * 1_000,
          minData912IntervalMs: 0,
          storageDir: null,
        });
        return new GgalSpecialistRuntime({
          runtime,
          arRuntime,
          fetchFn: mocks.arFetch,
          secrets: [FAKE_SECRET],
          nowMsFn: () => opts.sec * 1_000,
          storageDir,
        });
      };

      // 1) Historia insuficiente (<30 puntos) -> kappaPerDay = NaN -> NO se persiste
      const shortRuntime = createSpecialist({ sec: asOfUtcSec, historyCount: 10 });
      const shortParity: GgalParityGapResponse = await shortRuntime.getParityGap(true);
      expect(shortParity.result.ouCalibration.kappaPerDay).toBeNull();
      await shortRuntime.flushPersistence();
      expect(shortRuntime.getKappaOuLedgerEntries()).toHaveLength(0);
      shortRuntime.stop();

      // 2) Historia suficiente (85 puntos) -> calibración finita persistida con era BYMA_NOV2026_PLUS
      const fullRuntime1 = createSpecialist({ sec: asOfUtcSec, historyCount: 85 });
      const parity1 = await fullRuntime1.getParityGap(true);
      expect(parity1.result.ouCalibration.status).toBe('OK');
      const observedKappa = parity1.result.ouCalibration.kappaPerDay;
      expect(observedKappa).not.toBeNull();
      expect(Number.isFinite(observedKappa)).toBe(true);

      // Llamada repetida con los mismos datos -> deduplicada
      await fullRuntime1.getParityGap(true);
      await fullRuntime1.flushPersistence();
      expect(fullRuntime1.getKappaOuLedgerEntries()).toHaveLength(1);
      expect(fullRuntime1.getKappaOuLedgerEntries()[0]?.bymaScheduleEra).toBe('BYMA_NOV2026_PLUS');
      expect(fullRuntime1.getKappaOuLedgerEntries()[0]?.kappaPerDay).toBe(observedKappa);
      fullRuntime1.stop();

      // 3) Reinicio sobre el mismo directorio -> hidratación + deduplicación de idéntica + conservación de fecha distinta
      const fullRuntime2 = createSpecialist({ sec: asOfUtcSec, historyCount: 85 });
      expect(fullRuntime2.getKappaOuLedgerEntries()).toHaveLength(1);
      await fullRuntime2.getParityGap(true);
      await fullRuntime2.flushPersistence();
      expect(fullRuntime2.getKappaOuLedgerEntries()).toHaveLength(1);
      fullRuntime2.stop();

      const nextDaySec = artWallToUtcSec('2026-11-13', '13:30:00');
      const fullRuntime3 = createSpecialist({ sec: nextDaySec, historyCount: 85 });
      await fullRuntime3.getParityGap(true);
      await fullRuntime3.flushPersistence();
      expect(fullRuntime3.getKappaOuLedgerEntries()).toHaveLength(2);
      fullRuntime3.stop();

      const rawKappaJsonl = await readFile(join(storageDir, KAPPA_OU_LEDGER_FILENAME), 'utf8');
      expect(JSON_FORBIDDEN_TOKEN.test(rawKappaJsonl)).toBe(false);
      expect(rawKappaJsonl.trim().split('\n')).toHaveLength(2);

      // 4) Serialización segura de campos opcionales no finitos (halfLifeDays/phiHat -> null)
      const directStore = new PitLedgersStore({ storageDir: null });
      const optRes = directStore.recordKappaOuCalibration({
        asOfUtcSec,
        tradeDate: '2026-11-12',
        sessionRegime: 'OVERLAP',
        bymaScheduleEra: 'BYMA_NOV2026_PLUS',
        kappaPerDay: 0.42,
        halfLifeDays: Number.NaN,
        sampleSize: 60,
        phiHat: Number.POSITIVE_INFINITY,
        cclBenchmarkSource: 'AL30',
      });
      expect(optRes.accepted).toBe(true);
      expect(optRes.entry?.halfLifeDays).toBeNull();
      expect(optRes.entry?.phiHat).toBeNull();

      // 5) Verificación algebraica directa: `calibrateCausalOuAr1` conserva exactamente su matemática AR(1)
      const baseDaySec = artWallToUtcSec('2026-09-01', '17:00:00');
      const syntheticObs: CausalSpreadObservation[] = [];
      let sPrev = 0.018;
      for (let i = 0; i < 45; i += 1) {
        const shock = ((i % 5) - 2) * 0.0004;
        sPrev = 0.002 + 0.65 * sPrev + shock;
        syntheticObs.push({
          time: baseDaySec + i * 86_400,
          cclGgal24h: 1_200 * Math.exp(sPrev),
          cclSovereign: 1_200,
        });
      }
      const evalCut = baseDaySec + 50 * 86_400;
      const ou = calibrateCausalOuAr1(syntheticObs, evalCut);
      expect(ou.status).toBe('OK');
      expect(Math.abs(ou.kappaPerDay - (-Math.log(ou.phi)))).toBeLessThanOrEqual(1e-12);
      expect(Math.abs(ou.halfLifeDays - Math.LN2 / ou.kappaPerDay)).toBeLessThanOrEqual(1e-12);
    });
  });

  // =========================================================================
  // 26.7 & 26.8. ROBUSTEZ DE JSONL, CONCURRENCIA FIFO Y AISLAMIENTO
  // =========================================================================
  describe('26.7 & 26.8 Robustez ante corrupción/truncamiento, concurrencia FIFO y aislamiento de workspace', () => {
    it('recupera líneas válidas ante corrupción interior, registros inválidos y última línea parcial/truncada', async () => {
      const storageDir = await makeIsolatedTempDir('robustness');

      // 1) Arranque sobre directorio vacío / archivos inexistentes
      const emptyStore = new PitLedgersStore({ storageDir });
      expect(emptyStore.getDiagnostics().hydrationCompleted).toBe(true);
      expect(emptyStore.getDiagnostics().hydrationErrors).toHaveLength(0);

      // 2) Preparar archivo con: línea válida 1 + línea JSON corrupta + registro con schema inválido + línea válida 2 + última línea truncada a mitad de JSON
      const tsBase = artWallToUtcSec('2026-11-12', '14:00:00');
      const validLine1 = JSON.stringify({
        schemaVersion: 1,
        asOfUtcSec: tsBase,
        bucketTs: Math.floor(tsBase / 60) * 60,
        symbol: 'GGAL',
        market: 'US',
        sessionRegime: 'OVERLAP',
        bymaScheduleEra: 'BYMA_NOV2026_PLUS',
        settlementTerm: 'T1_24H',
        totalContracts: 10,
        ownSolvedIvContracts: 8,
        providerFallbackIvContracts: 2,
        ivOnlyShare: 0.2,
      });
      const invalidSchemaLine = JSON.stringify({
        schemaVersion: 999,
        asOfUtcSec: tsBase + 60,
        symbol: 'GGAL',
      });
      const validLine2 = JSON.stringify({
        schemaVersion: 1,
        asOfUtcSec: tsBase + 120,
        bucketTs: Math.floor((tsBase + 120) / 60) * 60,
        symbol: 'YPFD',
        market: 'BYMA',
        sessionRegime: 'OVERLAP',
        bymaScheduleEra: 'BYMA_NOV2026_PLUS',
        settlementTerm: 'T1_24H',
        totalContracts: 6,
        ownSolvedIvContracts: 6,
        providerFallbackIvContracts: 0,
        ivOnlyShare: 0,
      });
      const truncatedFinalLine = '{"schemaVersion":1,"asOfUtcSec":1762969999,"symbol":"TRUNC';

      await writeFile(
        join(storageDir, IV_ONLY_LEDGER_FILENAME),
        [validLine1, '{broken_interior_json', invalidSchemaLine, validLine2, truncatedFinalLine].join('\n'),
        'utf8',
      );

      // También probar última línea JSONL válida pero sin newline final en kappa_ou_ledger.jsonl
      const validKappaNoTrailingNewline = JSON.stringify({
        schemaVersion: 1,
        asOfUtcSec: tsBase,
        tradeDate: '2026-11-12',
        sessionRegime: 'OVERLAP',
        bymaScheduleEra: 'BYMA_NOV2026_PLUS',
        kappaPerDay: 0.35,
        halfLifeDays: Math.LN2 / 0.35,
        sampleSize: 60,
        phiHat: Math.exp(-0.35),
        cclBenchmarkSource: 'AL30',
      });
      await writeFile(join(storageDir, KAPPA_OU_LEDGER_FILENAME), validKappaNoTrailingNewline, 'utf8');

      const warnings: string[] = [];
      const recovered = new PitLedgersStore({
        storageDir,
        onWarning: (w) => warnings.push(w),
      });

      expect(recovered.getIvOnlyEntries()).toHaveLength(2);
      expect(recovered.getIvOnlyEntries().map((e) => e.symbol)).toEqual(['GGAL', 'YPFD']);
      expect(recovered.getKappaOuEntries()).toHaveLength(1);
      expect(recovered.getKappaOuEntries()[0]?.kappaPerDay).toBe(0.35);
      expect(recovered.getDiagnostics().warnings.length).toBeGreaterThanOrEqual(3);
      expect(warnings.length).toBeGreaterThanOrEqual(3);
    });

    it('soporta escrituras concurrentes FIFO en un proceso, modo en memoria storageDir: null y precedencia de configuración', async () => {
      // Precedencia: constructor -> PIT_LEDGERS_DIR -> default
      const explicitDir = await makeIsolatedTempDir('fifo');
      expect(resolvePitLedgersStorageDir(null, { PIT_LEDGERS_DIR: explicitDir })).toBeNull();
      expect(resolvePitLedgersStorageDir(explicitDir, { PIT_LEDGERS_DIR: '/otro/path' })).toBe(resolve(explicitDir));
      expect(resolvePitLedgersStorageDir(undefined, { PIT_LEDGERS_DIR: explicitDir })).toBe(resolve(explicitDir));
      expect(resolvePitLedgersStorageDir(undefined, {})).toBe(resolve(DEFAULT_PIT_LEDGERS_REL_DIR));

      // Modo explícito en memoria `storageDir: null`
      let diskCalls = 0;
      const memStore = new PitLedgersStore({
        storageDir: null,
        fsOps: {
          mkdir: () => {
            diskCalls += 1;
            return Promise.resolve();
          },
          appendFile: () => {
            diskCalls += 1;
            return Promise.resolve();
          },
          writeFile: () => {
            diskCalls += 1;
            return Promise.resolve();
          },
          rename: () => {
            diskCalls += 1;
            return Promise.resolve();
          },
        },
      });
      expect(memStore.getDiagnostics().mode).toBe('IN_MEMORY');
      memStore.recordKappaOuCalibration({
        asOfUtcSec: artWallToUtcSec('2026-11-12', '15:00:00'),
        tradeDate: '2026-11-12',
        sessionRegime: 'OVERLAP',
        bymaScheduleEra: 'BYMA_NOV2026_PLUS',
        kappaPerDay: 0.25,
        sampleSize: 40,
        cclBenchmarkSource: 'GD30',
      });
      await memStore.flushPersistence();
      expect(diskCalls).toBe(0);

      // Ráfaga concurrente de 20 escrituras dentro del modelo single-process FIFO
      const fifoStore = new PitLedgersStore({ storageDir: explicitDir });
      const baseTs = artWallToUtcSec('2026-11-12', '12:00:00');
      for (let i = 0; i < 20; i += 1) {
        fifoStore.recordIvOnlyObservation({
          asOfUtcSec: baseTs + i * 60,
          symbol: 'GGAL',
          market: 'US',
          sessionRegime: 'OVERLAP',
          bymaScheduleEra: 'BYMA_NOV2026_PLUS',
          settlementTerm: 'T1_24H',
          totalContracts: 20,
          ownSolvedIvContracts: 20 - (i % 10),
          providerFallbackIvContracts: i % 10,
        });
      }
      await fifoStore.flushPersistence();

      const lines = (await readFile(join(explicitDir, IV_ONLY_LEDGER_FILENAME), 'utf8')).trim().split('\n');
      expect(lines).toHaveLength(20);
      const bucketSequence = lines.map((l) => (JSON.parse(l) as { readonly bucketTs: number }).bucketTs);
      for (let i = 1; i < bucketSequence.length; i += 1) {
        const prev = bucketSequence[i - 1] ?? 0;
        const curr = bucketSequence[i] ?? 0;
        expect(curr).toBeGreaterThan(prev);
      }

      // Validación de funciones auxiliares de eras y ausencia de escritura en `data/pit_ledgers/` del repositorio
      expect(resolveBymaScheduleWindow('2025-07-25').bymaScheduleEra).toBe('BYMA_PRE_JUL2025');
      expect(resolveBymaScheduleWindow('2025-07-28').bymaScheduleEra).toBe('BYMA_JUL2025_OCT2026');
      expect(resolveBymaScheduleWindow('2026-11-02', 'T1_24H').closeMinutesArt).toBe(1080);
      expect(resolveBymaScheduleWindow('2026-11-02', 'T0_CI').closeMinutesArt).toBe(1020);
      expect(existsSync(resolve(DEFAULT_PIT_LEDGERS_REL_DIR))).toBe(false);
    });
  });
});
