/// <reference lib="es2021.string" />
import type { BrokerVenue } from '../../../../src/core/execution/brokerContract.js';
import type { CobTelemetryDto, ExecWsEventDto, LotEfficiencyDto } from '../../../../src/core/execution/types.js';
import { formatMicrosToDecimal, gcdPositiveInts, parseDecimalToMicros, roundToTickMicros } from '../../../../src/core/execution/decimalMicros.js';
import { formatOccSymbol, parseOccSymbol } from '../../../../src/core/execution/occ.js';
import type { ComboPositionViewDto, LegIntentInput, LegSide, LimitWalkerConfigDto, ResolvedLegDto, RuleMode, StrategyType } from '../../../../src/core/execution/types.js';

import type {
  ExecAccount, ExecFeeBreakdown, ExecLegQuote, ExecPortfolioGreeks, ExecPreview, ExecRiskAlert, ExecRule, ExecRuleFields,
  RuleBranch, RuleKind, RuleStructure, RuleTimeframe, RuleTriggerMode,
} from '../../api/alpacaExecClient.js';

import type { ExecPositions } from '../../api/alpacaExecClient.js';
import type { ArOptionsResponse, ArOptionContractDto } from '../../data/liveTypes.js';
import type { ExecutionContextSnapshot } from '../../../../src/core/execution/types.js';

import { predictV22BgkEodTouch } from '../../../../src/core/volatility/v22PromotedEngine.js';
import type { V22PromotedBundleDto } from '../../../../src/core/volatility/context/v22PromotedBridge.js';

export function independentZone(ids: readonly string[]) {
  return ids.some(id => !id.includes('avwap') && !id.startsWith('f4b_'));
}

export interface ProtectionContext {
  spot: number;
  atr: number;
  zones: readonly number[];
  avwap: readonly number[];
  callWall: number;
  putWall: number;
  forecasts: V22PromotedBundleDto | null;
}
interface ProtectionLeg {
  strike: number; contractType: 'call' | 'put'; quantity: number; expiry?: string;
}
export function protectionScore(legs: readonly ProtectionLeg[], ctx: ProtectionContext) {
  const { spot, atr, forecasts } = ctx;
  const net = new Map<string, ProtectionLeg>();
  for (const leg of legs) {
    const key = [leg.contractType, leg.strike, leg.expiry].join('/');
    net.set(key, { ...leg, quantity: (net.get(key)?.quantity ?? 0) + leg.quantity });
  }
  const shorts = [...net.values()].filter(l => l.quantity < 0);
  const longs = [...net.values()].filter(l => l.quantity > 0).sort((a,b) => (a.expiry ?? '').localeCompare(b.expiry ?? ''));
  const details = shorts.sort((a,b) => (b.expiry ?? '').localeCompare(a.expiry ?? '')).map(leg => {
    const { strike, contractType } = leg;
    const call = contractType === 'call';
    const side = call ? 1 : -1;
    let pending = -leg.quantity;
    for (const hedge of longs) {
      if (hedge.contractType !== contractType || (hedge.expiry ?? '') < (leg.expiry ?? '')
          || (hedge.strike === strike && hedge.expiry === leg.expiry) || !(hedge.strike > 0)) continue;
      const used = Math.min(pending, hedge.quantity);
      hedge.quantity -= used;
      pending -= used;
    }
    const wall = call ? ctx.callWall : ctx.putWall;
    const groups = [ctx.zones, ctx.avwap, [wall]].map(levels => levels.filter(p => Number.isFinite(p) && p > 0));
    let distance = Infinity;
    for (let i = 0; i < groups.length; i++) {
      for (const a of groups[i] ?? []) for (const others of groups.slice(i+1)) for (const b of others) {
        if (Math.abs(a-b) >= 0.25*atr || side*(a-spot) <= 0 || side*(b-spot) <= 0
            || side*(strike-a) < 0 || side*(strike-b) < 0) continue;
        distance = Math.min(distance, Math.abs(strike-(a+b)/2)/atr);
      }
    }
    const valid = [spot, atr, strike].every(v => Number.isFinite(v) && v > 0)
      && groups.filter(g => g.length).length >= 2;
    const bonus = !valid ? NaN : pending === 0 && distance < 0.25 ? 10*(1-4*distance) : 0;
    const touch = (n: 2 | 5) => {
      if (!forecasts || !['VALID','DEGRADED'].includes(forecasts.status)) return NaN;
      const f = n === 2 ? forecasts.h2 : forecasts.h5;
      return f.staleness_flag || f.value == null || !(f.value > 0) ? NaN
        : predictV22BgkEodTouch(spot, strike, Math.sqrt(n*f.value), n);
    };
    return { strike, bonus, distanceAtr: Number.isFinite(distance) && valid ? distance : NaN, h2: touch(2), h5: touch(5) };
  });
  const bonus = details.length ? details.reduce((sum, l) => sum + l.bonus, 0) / details.length : NaN;
  return { bonus, details };
}

export function protectionSummary(reading: ReturnType<typeof protectionScore>, credit: boolean) {
  const fmt = (v: number, suffix = '') => Number.isFinite(v) ? v.toFixed(2) + suffix : '—';
  return reading.details.map(l => 'K ' + fmt(l.strike) + ' · DR-7 / AVWAP / Walls ' + fmt(l.distanceAtr, ' ATR')
    + ' · Protección ' + fmt(l.bonus, '/10') + (credit ? ' · BGK_ZERO P(touch) cierre 2R ' + fmt(l.h2*100, '%')
      + ' · 5R ' + fmt(l.h5*100, '%') : '')).join(' | ');
}

export const EMPTY_VALUE = '—';
export interface FloatingPosition { readonly x: number; readonly y: number }
export interface FloatingSize { readonly width: number; readonly height: number }

export function clampFloatingWindowPosition(pos: FloatingPosition, winSize: FloatingSize, viewport: FloatingSize): FloatingPosition {
  const bound = (v: number, size: number, max: number): number =>
    Math.min(Math.max(0, Number.isFinite(v) ? v : 0), Math.max(0, max - size));
  return { x: bound(pos.x, winSize.width, viewport.width), y: bound(pos.y, winSize.height, viewport.height) };
}

export function formatExecValue(value: string | number | null | undefined, suffix = ''): string {
  if (typeof value === 'number') return Number.isFinite(value) ? value.toLocaleString('en-US', { maximumFractionDigits: 2 }) + suffix : EMPTY_VALUE;
  const parsed = typeof value === 'string' ? parseDecimalToMicros(value) : null;
  return parsed === null ? EMPTY_VALUE : formatMicrosToDecimal(parsed) + suffix;
}

export function readGammaRegime(snapshot: unknown): string | null {
  if (typeof snapshot !== 'object' || snapshot === null || !('gammaRegime' in snapshot)) return null;
  return typeof snapshot.gammaRegime === 'string' && snapshot.gammaRegime !== '' ? snapshot.gammaRegime : null;
}

export function contextDecimal(value: number | string | null | undefined): string | null {
  const raw = typeof value === 'number' && Number.isFinite(value) ? value.toFixed(6) : value;
  const amount = typeof raw === 'string' ? parseDecimalToMicros(raw) : null;
  return amount === null ? null : formatMicrosToDecimal(amount);
}

export function totalNaturalPnl(combos: readonly ComboPositionViewDto[] | null): string | null {
  if (combos === null) return null;
  let sum = 0n;
  for (const combo of combos) {
    const amount = combo.unrealizedPnlNatural == null ? null : parseDecimalToMicros(combo.unrealizedPnlNatural);
    if (amount === null) return null;
    sum += amount;
  }
  return formatMicrosToDecimal(sum);
}

export function previewSeconds(expires: number | null, now: number): number | null {
  return expires === null || !Number.isFinite(expires) || !Number.isFinite(now) ? null
    : Math.max(0, Math.ceil((expires - now) / 1000));
}

import { definedTimeSpread } from '../../../../src/core/execution/riskGate.js';

type OptionKind = 'C' | 'P';
export interface SeedLeg {
  readonly symbol?: string;
  readonly expiration: string;
  readonly strike: number;
  readonly optionType: OptionKind;
  readonly side: LegSide;
  readonly qty: number;
}

export function canonicalOptionSymbol(raw: string): string | null {
  return parseOccSymbol(raw.startsWith('O:') ? raw.slice(2) : raw)?.compactSymbol ?? null;
}

export function createBridgeLegs(underlying: string, candidates: readonly SeedLeg[], minLegs = 2):
  { readonly legs: readonly LegIntentInput[]; readonly qty: number } | null {
  if (candidates.length < minLegs || candidates.length > 4) return null;
  const qty = gcdPositiveInts(candidates.map(leg => leg.qty));
  if (qty === 0) return null;
  const expiry = candidates[0]?.expiration;
  const legs: LegIntentInput[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const strike = contextDecimal(candidate.strike);
    const strikeMicros = strike === null ? null : parseDecimalToMicros(strike);
    const generated = strikeMicros === null ? null : formatOccSymbol({
      underlying, expiration: candidate.expiration, optionType: candidate.optionType, strikeMicros,
    });
    const symbol = generated?.compactSymbol;
    if (symbol === undefined || (candidate.symbol !== undefined && canonicalOptionSymbol(candidate.symbol) !== symbol)
        || seen.has(symbol)) return null;
    seen.add(symbol);
    legs.push({ symbol, side: candidate.side, ratioQty: candidate.qty / qty });
  }
  if (candidates.some(leg => leg.expiration !== expiry) && !definedTimeSpread(legs)) return null;
  return { legs, qty };
}

type Slot = readonly [kind: OptionKind, side: LegSide];
const TEMPLATE: Readonly<Record<Exclude<StrategyType, 'CUSTOM_DEFINED'>, readonly Slot[]>> = {
  BULL_PUT_CREDIT: [['P', 'buy'], ['P', 'sell']],
  BEAR_CALL_CREDIT: [['C', 'sell'], ['C', 'buy']],
  BULL_CALL_DEBIT: [['C', 'buy'], ['C', 'sell']],
  BEAR_PUT_DEBIT: [['P', 'sell'], ['P', 'buy']],
  IRON_CONDOR: [['P', 'buy'], ['P', 'sell'], ['C', 'sell'], ['C', 'buy']],
};
export function templateSlots(template: StrategyType): readonly Slot[] {
  return template === 'CUSTOM_DEFINED' ? [] : TEMPLATE[template];
}

const ET_DATE = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });

export function brokenWingStrike(call: boolean, long: number, short: number, strikes: readonly number[]) {
  const sign = call ? 1 : -1;
  if (!(sign * (short - long) > 0)) return NaN;
  const valid = strikes.filter(k => Number.isFinite(k) && k > 0 && sign * (k - short) > 0
    && Math.abs(k - 2 * short + long) > 1e-9);
  return valid.sort((a, b) => sign * (a - b))[0] ?? NaN;
}

export interface PositionLeg { symbol: string; quantity: number }

export function portfolioLots(positions: ExecPositions | null, underlying: string): Map<string, number> | null {
  if (!positions) return null;
  const lots = new Map<string, number>();
  const add = (raw: string, qty: number) => {
    const symbol = canonicalOptionSymbol(raw);
    if (!symbol || !Number.isSafeInteger(qty)) return false;
    if (parseOccSymbol(symbol)?.underlying === underlying) lots.set(symbol, (lots.get(symbol) ?? 0) + qty);
    return true;
  };
  for (const combo of positions.combos) {
    for (const leg of combo.legs) {
      if (!add(leg.symbol, combo.openQty * leg.ratioQty * (leg.side === 'buy' ? 1 : -1))) return null;
    }
  }
  for (const leg of positions.ungroupedOptions) if (!add(leg.symbol, leg.signedQty)) return null;
  for (const asset of positions.collateral) {
    if (asset.symbol === underlying) lots.set(underlying, asset.signedQty.trim() ? Number(asset.signedQty) : NaN);
  }
  return lots;
}

export function chainHoldings(lots: ReadonlyMap<string, number> | null, options: ArOptionsResponse | undefined) {
  const result = new Map<string, number>();
  for (const expiry of options?.expiries ?? []) {
    for (const contract of [...expiry.calls, ...expiry.puts]) {
      const key = contract.symbol.trim().toUpperCase();
      const occ = canonicalOptionSymbol(key);
      result.set(key, !lots || !occ ? NaN : lots.get(occ) ?? 0);
    }
  }
  return result;
}

export function portfolioGreeks(underlying: string, options: ArOptionsResponse | undefined,
  lots: ReadonlyMap<string, number> | null, candidate: readonly PositionLeg[]) {
  const quotes = new Map<string, ArOptionContractDto>();
  if (options && options.feedStatus !== 'NO_DATA') {
    for (const exp of options.expiries) for (const c of [...exp.calls, ...exp.puts]) {
      const occ = canonicalOptionSymbol(c.symbol);
      if (occ) quotes.set(occ, c);
    }
  }
  const sum = (positions: readonly PositionLeg[] | null) => {
    const total = (field: 'delta' | 'gamma' | 'thetaDaily' | 'vegaPer1Pct') => {
      if (!positions) return NaN;
      let value = 0;
      for (const { symbol, quantity } of positions) {
        if (quantity === 0) continue;
        if (!Number.isFinite(quantity)) return NaN;
        if (symbol === underlying) {
          if (field === 'delta') value += quantity;
          continue;
        }
        const quote = quotes.get(canonicalOptionSymbol(symbol) ?? '');
        const unit = quote?.contractMultiplier ?? options?.lotSize;
        const greek = quote?.[field];
        if (unit == null || !Number.isFinite(unit) || unit <= 0 || greek == null || !Number.isFinite(greek)) return NaN;
        value += quantity * unit * greek;
      }
      return value;
    };
    return { delta: total('delta'), gamma: total('gamma'), thetaDaily: total('thetaDaily'), vegaPer1Pct: total('vegaPer1Pct') };
  };
  const current = lots ? Array.from(lots, ([symbol, quantity]) => ({ symbol, quantity })) : null;
  return { current: sum(current), candidate: sum(candidate), combined: sum(current && [...current, ...candidate]) };
}

export function greekSummary(g: ReturnType<typeof portfolioGreeks>['combined']) {
  const format = (n: number) => Number.isFinite(n) ? n.toFixed(3) : '—';
  return 'Δ ' + format(g.delta) + ' · Γ ' + format(g.gamma) + ' · Θ/d ' + format(g.thetaDaily) + ' · Vega/pp ' + format(g.vegaPer1Pct);
}

export interface OcoSuggestion {
  anchor: RuleStructure['anchor']; direction: RuleStructure['direction']; level: string; label: string;
}
export function suggestOco(legs: readonly LegIntentInput[], context: ExecutionContextSnapshot | null) {
  const suggestions: OcoSuggestion[] = [];
  if (!context) return suggestions;
  const add = (anchor: OcoSuggestion['anchor'], level: string | null, label: string, direction: OcoSuggestion['direction']) => {
    if (level && positiveMicros(level) !== null) suggestions.push({ anchor, level, label, direction });
  };
  if (context.spot && positiveMicros(context.spot) !== null) {
    add('ZERO_GAMMA', context.zeroGamma, 'Zero-Gamma', Number(context.zeroGamma) > Number(context.spot) ? 'ABOVE' : 'BELOW');
  }
  add('CALL_WALL', context.callWall, 'Call Wall', 'ABOVE');
  add('PUT_WALL', context.putWall, 'Put Wall', 'BELOW');
  for (const leg of legs) {
    const option = parseOccSymbol(leg.symbol);
    if (leg.side === 'sell' && option) add('SHORT_STRIKE', formatMicrosToDecimal(option.strikeMicros),
      'Short Strike ' + option.optionType, option.optionType === 'C' ? 'ABOVE' : 'BELOW');
  }
  return suggestions;
}

export function comboDte(expiration: string, nowMs: number): number | null {
  if (!Number.isFinite(nowMs)) return null;
  const expiry = Date.parse(expiration + 'T00:00:00Z');
  const today = Date.parse(ET_DATE.format(nowMs) + 'T00:00:00Z');
  return Number.isFinite(expiry) && new Date(expiry).toISOString().slice(0, 10) === expiration
    ? Math.round((expiry - today) / 86_400_000) : null;
}

export function shortStrikeDistance(combo: ComboPositionViewDto, spot: number | null | undefined): number | null {
  if (spot == null || !Number.isFinite(spot) || spot <= 0) return null;
  const strikes: number[] = [];
  for (const leg of combo.legs) {
    if (leg.side !== 'sell') continue;
    const parsed = parseOccSymbol(leg.symbol);
    if (parsed === null) return null;
    strikes.push(Math.abs(Number(parsed.strikeMicros) / 1_000_000 - spot) / spot * 100);
  }
  return strikes.length === 0 ? null : Math.min(...strikes);
}

export interface RuleDraft {
  readonly strategyId: string;
  readonly enabled: boolean;
  readonly mode: RuleMode;
  readonly ruleKind: RuleKind;
  readonly triggerMode: RuleTriggerMode;
  readonly ocaGroupId: string;
  readonly tp: string;
  readonly sl: string;
  readonly trailingOffsetUsd: string;
  readonly trailingPctBps: string;
  readonly activationProfitUsd: string;
  readonly debounce: string;
  readonly debounceMs: string;
  readonly hysteresisBps: string;
  readonly structuralEnabled: boolean;
  readonly anchor: RuleStructure['anchor'];
  readonly timeframe: RuleTimeframe;
  readonly direction: RuleStructure['direction'];
  readonly level: string;
  readonly confirmAutoExec: boolean;
  readonly walkerStep: string;
  readonly walkerInterval: string;
  readonly maxConcession: string;
  readonly hardCap: string;
  readonly cancelOnCap: boolean;
}

export function isExecRuleEnabled(rule: Pick<ExecRule, 'enabled'>): boolean {
  return rule.enabled === 1 || rule.enabled === true;
}

export function storedRuleWalker(rule: ExecRule): LimitWalkerConfigDto | null {
  if (rule.walker_config_json === null) return null;
  return JSON.parse(rule.walker_config_json) as LimitWalkerConfigDto;
}

export function ruleDraft(strategyId: string, rule?: ExecRule): RuleDraft {
  const walker = rule === undefined ? null : storedRuleWalker(rule);
  const kind: RuleKind = rule?.ruleKind ?? (rule?.trailingOffsetUsd != null || rule?.trailingPctBps != null
    ? 'TRAILING_TP'
    : rule?.structural_anchor != null && rule.tp_close_debit_abs === null && rule.sl_close_debit_abs === null
      ? 'SPOT_TRIGGER'
      : 'BRACKET');
  const triggerMode: RuleTriggerMode = rule?.triggerMode ?? (kind === 'SPOT_TRIGGER'
    ? (rule?.structural_timeframe == null ? 'TICK_SPOT' : 'BAR_CLOSE')
    : 'COMBO_MARK');
  return {
    strategyId,
    enabled: rule === undefined || isExecRuleEnabled(rule),
    mode: rule?.mode ?? 'SEMI_AUTO',
    ruleKind: kind,
    triggerMode,
    ocaGroupId: rule?.oca_group_id ?? rule?.ocaGroupId ?? '',
    tp: rule?.tp_close_debit_abs ?? '',
    sl: rule?.sl_close_debit_abs ?? '',
    trailingOffsetUsd: rule?.trailingOffsetUsd ?? '',
    trailingPctBps: rule?.trailingPctBps != null ? String(rule.trailingPctBps) : '',
    activationProfitUsd: rule?.activationProfitUsd ?? '',
    debounce: String(rule?.debounce_seconds ?? 10),
    debounceMs: String(rule?.debounceMs ?? 1_500),
    hysteresisBps: String(rule?.hysteresisBps ?? 0),
    structuralEnabled: rule?.structural_anchor != null,
    anchor: rule?.structural_anchor ?? 'ZERO_GAMMA',
    timeframe: rule?.structural_timeframe ?? '1h',
    direction: rule?.structural_direction ?? 'ABOVE',
    level: rule?.structural_level ?? '',
    confirmAutoExec: false,
    walkerStep: walker?.stepSize ?? '0.01',
    walkerInterval: String(walker?.intervalSeconds ?? 20),
    maxConcession: walker?.maxConcessionFromStart ?? '',
    hardCap: walker?.hardPriceCapAbs ?? '',
    cancelOnCap: walker?.cancelOnCap === true,
  };
}

function positiveMicros(text: string): bigint | null {
  const micros = parseDecimalToMicros(text.trim());
  return micros === null || micros <= 0n ? null : micros;
}

function nonNegativeMicros(text: string): bigint | null {
  const micros = parseDecimalToMicros(text.trim());
  return micros === null || micros < 0n ? null : micros;
}

function wholeSeconds(text: string): number | null {
  const value = Number(text);
  return /^\d+$/.test(text.trim()) && Number.isSafeInteger(value * 1000) ? value : null;
}

function wholeNonNegativeInt(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

export function validateRuleDraft(draft: RuleDraft, now: number, existingWalker: LimitWalkerConfigDto | null = null):
  { readonly ok: true; readonly fields: ExecRuleFields } | { readonly ok: false; readonly error: string } {
  if (draft.strategyId === '') return { ok: false, error: 'Seleccioná un combo abierto.' };
  const auto = draft.mode === 'AUTO_EXEC';
  let walkerConfig = existingWalker;
  if (auto) {
    if (!draft.confirmAutoExec || !Number.isSafeInteger(now) || now <= 0) {
      return { ok: false, error: 'Confirmá explícitamente el envío automático.' };
    }
    const step = positiveMicros(draft.walkerStep);
    const interval = wholeSeconds(draft.walkerInterval);
    const concession = positiveMicros(draft.maxConcession);
    const cap = positiveMicros(draft.hardCap);
    if (step === null || step % 10_000n !== 0n || interval === null || interval < 5 || interval > 120
        || concession === null || cap === null) {
      return { ok: false, error: 'Ingresá los dos topes, un paso múltiplo de $0.01 y un intervalo de 5 a 120 s.' };
    }
    walkerConfig = { enabled: true, startAt: 'MID', stepSize: formatMicrosToDecimal(step), intervalSeconds: interval,
      maxConcessionFromStart: formatMicrosToDecimal(concession), hardPriceCapAbs: formatMicrosToDecimal(cap),
      cancelOnCap: draft.cancelOnCap };
  }

  const cleanOca = draft.ocaGroupId.trim() === '' ? null : draft.ocaGroupId.trim();

  if (draft.ruleKind === 'TRAILING_TP') {
    const offRaw = draft.trailingOffsetUsd.trim();
    const pctRaw = draft.trailingPctBps.trim();
    const hasOff = offRaw !== '';
    const hasPct = pctRaw !== '';
    if (hasOff === hasPct) {
      return { ok: false, error: 'Indicá un Trailing Offset USD O un Trailing % (bps), nunca ambos.' };
    }
    const offMicros = hasOff ? positiveMicros(offRaw) : null;
    if (hasOff && offMicros === null) {
      return { ok: false, error: 'El Trailing Offset debe ser positivo.' };
    }
    const pctNum = hasPct ? wholeNonNegativeInt(pctRaw) : null;
    if (hasPct && (pctNum === null || pctNum <= 0 || pctNum >= 10_000)) {
      return { ok: false, error: 'El Trailing bps debe ser un entero entre 1 y 9999.' };
    }
    const actRaw = draft.activationProfitUsd.trim();
    const actMicros = actRaw === '' ? null : nonNegativeMicros(actRaw);
    if (actRaw !== '' && actMicros === null) {
      return { ok: false, error: 'La ganancia de activación debe ser mayor o igual a cero.' };
    }
    return {
      ok: true,
      fields: {
        strategyId: draft.strategyId,
        enabled: draft.enabled,
        mode: draft.mode,
        ruleKind: 'TRAILING_TP',
        triggerMode: 'COMBO_MARK',
        ...(cleanOca !== null ? { ocaGroupId: cleanOca } : {}),
        tpCloseDebitAbs: null,
        slCloseDebitAbs: null,
        trailingOffsetUsd: offMicros === null ? null : formatMicrosToDecimal(offMicros),
        trailingPctBps: pctNum,
        activationProfitUsd: actMicros === null ? null : formatMicrosToDecimal(actMicros),
        debounceSeconds: 0,
        structural: null,
        walkerConfig,
        autoExecConfirmedAtUtcMs: auto ? now : null,
        ...(auto ? { confirmAutoExec: true } : {}),
      },
    };
  }

  if (draft.ruleKind === 'SPOT_TRIGGER') {
    const level = positiveMicros(draft.level);
    if (level === null) {
      return { ok: false, error: 'Ingresá un nivel estructural positivo para el Spot Trigger.' };
    }
    const isTick = draft.triggerMode === 'TICK_SPOT';
    const debounceMs = wholeNonNegativeInt(draft.debounceMs);
    const hysteresisBps = wholeNonNegativeInt(draft.hysteresisBps);
    if (debounceMs === null || hysteresisBps === null || hysteresisBps > 9_999) {
      return { ok: false, error: 'Ingresá debounce (ms) >= 0 e histéresis (bps) entre 0 y 9999.' };
    }
    return {
      ok: true,
      fields: {
        strategyId: draft.strategyId,
        enabled: draft.enabled,
        mode: draft.mode,
        ruleKind: 'SPOT_TRIGGER',
        triggerMode: isTick ? 'TICK_SPOT' : 'BAR_CLOSE',
        ...(cleanOca !== null ? { ocaGroupId: cleanOca } : {}),
        tpCloseDebitAbs: null,
        slCloseDebitAbs: null,
        debounceSeconds: Math.round(debounceMs / 1_000),
        debounceMs,
        hysteresisBps,
        structural: {
          anchor: draft.anchor,
          timeframe: isTick ? null : draft.timeframe,
          direction: draft.direction,
          level: formatMicrosToDecimal(level),
        },
        walkerConfig,
        autoExecConfirmedAtUtcMs: auto ? now : null,
        ...(auto ? { confirmAutoExec: true } : {}),
      },
    };
  }

  const tp = positiveMicros(draft.tp);
  const sl = positiveMicros(draft.sl);
  const debounce = wholeSeconds(draft.debounce);
  const level = draft.structuralEnabled ? positiveMicros(draft.level) : null;
  if (draft.tp.trim() !== '' && tp === null || draft.sl.trim() !== '' && sl === null) {
    return { ok: false, error: 'Ingresá débitos positivos con hasta seis decimales.' };
  }
  if (tp !== null && sl !== null && tp >= sl) return { ok: false, error: 'El TP debe ser menor que el SL.' };
  if (debounce === null) return { ok: false, error: 'Ingresá el debounce en segundos enteros.' };
  if (draft.structuralEnabled && level === null) return { ok: false, error: 'Ingresá un nivel estructural positivo.' };
  if (tp === null && sl === null && level === null) return { ok: false, error: 'Configurá al menos un TP, SL o nivel estructural.' };
  return { ok: true, fields: {
    strategyId: draft.strategyId, enabled: draft.enabled, mode: draft.mode,
    ...(cleanOca !== null ? { ocaGroupId: cleanOca } : {}),
    tpCloseDebitAbs: tp === null ? null : formatMicrosToDecimal(tp),
    slCloseDebitAbs: sl === null ? null : formatMicrosToDecimal(sl), debounceSeconds: debounce,
    structural: level === null ? null : { anchor: draft.anchor, timeframe: draft.timeframe, direction: draft.direction,
      level: formatMicrosToDecimal(level) },
    walkerConfig, autoExecConfirmedAtUtcMs: auto ? now : null, ...(auto ? { confirmAutoExec: true } : {}),
  } };
}

export function creditPreset(credit: string | null | undefined, percent: 50 | 200): string | null {
  const micros = credit == null ? null : positiveMicros(credit);
  if (micros === null) return null;
  const value = percent === 200 ? 2n * micros : roundToTickMicros(micros, 2n, 'NEAREST_HALF_EVEN') / 2n;
  return value > 0n ? formatMicrosToDecimal(value) : null;
}

const ruleAnchors = [
  ['ZERO_GAMMA', 'Zero-Gamma'], ['CALL_WALL', 'Call Wall'], ['PUT_WALL', 'Put Wall'], ['SMA_200', 'SMA 200'],
] as const;

export function structuralChips(levels: Partial<Record<RuleStructure['anchor'], number | string | null>>) {
  return ruleAnchors.map(([anchor, label]) => {
    const decimal = contextDecimal(levels[anchor]);
    const amount = decimal === null ? null : positiveMicros(decimal);
    const value = amount === null ? null : formatMicrosToDecimal(amount);
    return { anchor, label, value, display: value ?? EMPTY_VALUE, disabled: value === null };
  });
}

export function triggerBranchLabel(branch: RuleBranch, timeframe?: RuleStructure['timeframe'] | null): string {
  return branch === 'STRUCTURAL' ? ('ESTRUCTURAL' + (timeframe == null ? '' : ' ' + displayRuleTimeframe(timeframe))) : branch;
}

export function displayRuleTimeframe(timeframe: NonNullable<RuleStructure['timeframe']>): string {
  return timeframe === '1h' ? '1H' : timeframe;
}

export function semiAutoPreviewAction(preview: ExecPreview | null, now: number, uncertain = false) {
  if (preview === null || !preview.isValid || preview.previewToken === null) return null;
  if (uncertain) return { kind: 'retry', label: 'Reintentar mismo envío', seconds: null } as const;
  const seconds = previewSeconds(preview.expiresAtUtcMs, now);
  if (seconds === null) return null;
  return seconds > 0
    ? { kind: 'submit', label: 'Ejecutar Cierre Precargado', seconds } as const
    : { kind: 'renew', label: 'Renovar Preview & Ejecutar', seconds: 0 } as const;
}

type WalkerTick = Extract<ExecWsEventDto, { type: 'walker_tick' }>;
export function walkerView(tick: WalkerTick, now: number) {
  const start = parseDecimalToMicros(tick.startPriceAbs ?? '');
  const current = parseDecimalToMicros(tick.currentLimitPriceAbs);
  const cap = parseDecimalToMicros(tick.hardPriceCapAbs ?? '');
  const progress = start === null || current === null || cap === null ? null : cap === start
    ? tick.status === 'MAX_CAP_REACHED' ? 100 : 0
    : Math.max(0, Math.min(100, 100 * Number(current - start) / Number(cap - start)));
  return { progress, status: tick.status ?? EMPTY_VALUE, start: formatExecValue(tick.startPriceAbs),
    current: formatExecValue(tick.currentLimitPriceAbs), cap: formatExecValue(tick.hardPriceCapAbs),
    countdown: formatExecValue(previewSeconds(tick.nextStepAtUtcMs, now), ' s'),
    fills: formatExecValue(tick.filledQty) + ' / ' + formatExecValue(tick.totalQty) };
}

export interface JournalRow {
  readonly order_id: string;
  readonly strategy_id?: string | null;
  readonly venue?: BrokerVenue | string | null;
  readonly raw_legs_json?: string | null;
  readonly context_json?: string | null;
  readonly submitted_at_utc_ms?: number | null;
  readonly action?: string | null;
  readonly qty?: number | null;
  readonly mid_at_click_signed?: string | null;
  readonly natural_at_click_signed?: string | null;
  readonly avg_fill_price_signed?: string | null;
  readonly slippage_vs_mid_usd?: string | null;
  readonly slippage_vs_mid_bps?: string | null;
  readonly walker_steps?: number | null;
  readonly feesMicros?: string | null;
  readonly feeBreakdown?: ExecFeeBreakdown | null;
}
function jsonValue(raw?: string | null): unknown {
  try { return raw == null ? null : JSON.parse(raw) as unknown; } catch { return null; }
}
const journalTime = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
  dateStyle: 'short', timeStyle: 'medium' });
const contextFields = [['Spot', 'spot'], ['Zero-Gamma', 'zeroGamma'], ['Put Wall', 'putWall'],
  ['Call Wall', 'callWall'], ['SMA 200', 'sma200_1h'], ['DR-1 VRP', 'dr1VrpSpreadPts'], ['Régimen v2-2', 'v22VrpRegime']] as const;
export function journalView(row: JournalRow) {
  const legs = jsonValue(row.raw_legs_json);
  const symbols: string[] = Array.isArray(legs) ? legs.flatMap((leg: unknown) =>
    typeof leg === 'object' && leg !== null && 'symbol' in leg && typeof leg.symbol === 'string' ? [leg.symbol] : []) : [];
  const underlying = parseOccSymbol(symbols[0] ?? '')?.underlying ?? '';
  const snapshot = jsonValue(row.context_json);
  const context = contextFields.map(([label, key]) => {
    const value: unknown = typeof snapshot === 'object' && snapshot !== null ? (snapshot as Record<string, unknown>)[key] : null;
    return [label, key === 'v22VrpRegime' ? typeof value === 'string' && value !== '' ? value : EMPTY_VALUE
      : formatExecValue(typeof value === 'number' || typeof value === 'string' ? value : null)] as const;
  });
  const sign = parseDecimalToMicros(row.slippage_vs_mid_usd ?? '');
  const isCostSignVenue = row.venue === 'LOCAL_SIM' || row.venue === 'IBKR_PAPER' || row.venue === 'IBKR_LIVE';
  const tone = sign === null || sign === 0n
    ? 'neutral'
    : isCostSignVenue
      ? (sign < 0n ? 'improvement' : 'concession')
      : (sign > 0n ? 'improvement' : 'concession');
  const time = row.submitted_at_utc_ms;
  return { underlying, strategy: [row.strategy_id, ...symbols].filter(Boolean).join(' · ') || EMPTY_VALUE, context,
    date: time == null || !Number.isFinite(new Date(time).getTime()) ? EMPTY_VALUE : journalTime.format(time),
    action: row.action ?? EMPTY_VALUE, qty: formatExecValue(row.qty), mid: formatExecValue(row.mid_at_click_signed),
    natural: formatExecValue(row.natural_at_click_signed), fill: formatExecValue(row.avg_fill_price_signed),
    usd: formatExecValue(row.slippage_vs_mid_usd), bps: formatExecValue(row.slippage_vs_mid_bps),
    steps: formatExecValue(row.walker_steps), tone };
}

export function journalV2Meta(row: JournalRow) {
  const snapshot = jsonValue(row.context_json);
  const regimeRaw =
    typeof snapshot === 'object' && snapshot !== null && 'v22VrpRegime' in snapshot
      ? (snapshot as Record<string, unknown>)['v22VrpRegime']
      : null;
  const v22VrpRegime = typeof regimeRaw === 'string' && regimeRaw.trim() !== '' ? regimeRaw.trim() : EMPTY_VALUE;
  const venueLabel = typeof row.venue === 'string' && row.venue.trim() !== '' ? row.venue.trim() : EMPTY_VALUE;
  const totalFeeUsd = row.feeBreakdown?.totalFeeUsd != null
    ? formatExecValue(row.feeBreakdown.totalFeeUsd)
    : row.feesMicros != null && /^-?\d+$/.test(row.feesMicros)
      ? formatExecValue(formatMicrosToDecimal(BigInt(row.feesMicros)))
      : EMPTY_VALUE;
  return { venue: venueLabel, totalFeeUsd, feeBreakdown: row.feeBreakdown ?? null, v22VrpRegime };
}

export function supportsMultiVenueSingleLeg(venue: BrokerVenue | null | undefined): boolean {
  return venue === 'LOCAL_SIM' || venue === 'IBKR_PAPER' || venue === 'IBKR_LIVE';
}

export function formatLocalDateTimeInput(epochMs: number | null | undefined): string {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) return '';
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function legQuoteQualityBadge(
  quote: Pick<ExecLegQuote, 'quoteQuality'> | Pick<ResolvedLegDto, 'quoteQuality'> | null | undefined,
): { readonly label: string; readonly tone: 'warn' | 'error' } | null {
  const quality = quote?.quoteQuality;
  if (quality == null || quality === '' || quality === 'VALID_TWO_SIDED') return null;
  if (quality === 'ONE_SIDED_ZERO_BID') return { label: 'Bid $0.00 · Ala OTM', tone: 'warn' };
  if (quality === 'LOCKED_QUOTE') return { label: 'LOCKED · Bloqueado', tone: 'error' };
  if (quality === 'CROSSED_QUOTE') return { label: 'CROSSED · Cruzado', tone: 'error' };
  return { label: quality.replace(/_/g, ' '), tone: 'error' };
}

export function formatCobScalar(value: number | null | undefined, digits = 3, suffix = ''): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return EMPTY_VALUE;
  return value.toFixed(digits) + suffix;
}

export function formatQueueStateLabel(queueState: CobTelemetryDto['queueState'] | null | undefined): string {
  if (queueState == null) return EMPTY_VALUE;
  switch (queueState) {
    case 'QUEUED_LATENCY': return 'Latencia cola';
    case 'AWAITING_WS_ACTIVITY': return 'Esperando WS ν60';
    case 'NBBO_UNAVAILABLE': return 'Sin NBBO OPRA';
    case 'STRICT_NATURAL_WAITING': return 'Strict Natural esperando';
    case 'COB_EVALUATED': return 'COB evaluando';
    case 'COB_COOLDOWN': return 'COB cooldown';
  }
}

export function walkerTelemetryView(
  tick: WalkerTick,
  fallbackCob: CobTelemetryDto | null | undefined,
  now: number,
) {
  const base = walkerView(tick, now);
  const cob = tick.cobTelemetry ?? fallbackCob ?? null;
  return {
    ...base,
    cobAlpha: formatCobScalar(cob?.alpha, 3),
    cobAlphaEff: formatCobScalar(cob?.alphaEff, 3),
    cobX0: formatCobScalar(cob?.x0, 3),
    cobPFill: cob?.pFill == null || !Number.isFinite(cob.pFill) ? EMPTY_VALUE : (cob.pFill * 100).toFixed(1) + '%',
    cobQAvail: cob?.qAvail == null || !Number.isFinite(cob.qAvail) ? EMPTY_VALUE : String(cob.qAvail),
    cobAttempt: cob?.attemptCount == null || !Number.isFinite(cob.attemptCount) ? EMPTY_VALUE : String(cob.attemptCount),
    cobRevision: cob?.revision == null || !Number.isFinite(cob.revision) ? EMPTY_VALUE : String(cob.revision),
    cobQueueState: formatQueueStateLabel(cob?.queueState),
  };
}

export function projectRegTMetrics(account: ExecAccount | null) {
  const imdMicros = account?.intradayMarginDeficitUsd == null ? null : parseDecimalToMicros(account.intradayMarginDeficitUsd);
  return {
    nlv: formatExecValue(account?.netLiquidationUsd ?? account?.equity),
    elv: formatExecValue(account?.equityWithLoanUsd),
    availableFunds: formatExecValue(account?.availableFundsUsd ?? account?.buyingPower),
    excessLiquidity: formatExecValue(account?.excessLiquidityUsd),
    initMarginReq: formatExecValue(account?.initialMarginReqUsd),
    maintMarginReq: formatExecValue(account?.maintenanceMarginReqUsd),
    openOrderReserve: formatExecValue(account?.openOrderReserveUsd),
    imdUsd: formatExecValue(account?.intradayMarginDeficitUsd),
    hasImd: imdMicros !== null && imdMicros > 0n,
  };
}

export function projectPortfolioGreeksSummary(greeks: ExecPortfolioGreeks | null) {
  const fmt = (val: number | null | undefined, digits = 2): string =>
    typeof val === 'number' && Number.isFinite(val) ? val.toFixed(digits) : EMPTY_VALUE;
  return {
    netDelta: fmt(greeks?.netDeltaShares, 2),
    spyBetaDelta: fmt(greeks?.spyBetaWeightedDelta, 2),
    gamma1Pct: fmt(greeks?.netGammaDollarsPer1Pct, 2),
    thetaDay: fmt(greeks?.netThetaDollarsPerDay, 2),
    vega1Pt: fmt(greeks?.netVegaDollarsPer1VolPt, 2),
    coverageText: greeks == null ? EMPTY_VALUE : `${String(greeks.coveredLegs)}/${String(greeks.totalLegs)} patas`,
    status: greeks?.summaryStatus ?? null,
  };
}

export function projectFeeBreakdown(
  oneWay: ExecFeeBreakdown | null | undefined,
  roundTrip: ExecFeeBreakdown | null | undefined,
) {
  return {
    baseUsd: formatExecValue(oneWay?.commissionBaseUsd),
    exchangeUsd: formatExecValue(oneWay?.exchangeFeeUsd),
    occUsd: formatExecValue(oneWay?.occFeeUsd),
    orfUsd: formatExecValue(oneWay?.orfFeeUsd),
    catUsd: formatExecValue(oneWay?.catFeeUsd),
    tafUsd: formatExecValue(oneWay?.tafFeeUsd),
    sec31Usd: formatExecValue(oneWay?.sec31FeeUsd),
    regulatoryUsd: formatExecValue(oneWay?.regulatoryFeeUsd),
    oneWayTotalUsd: formatExecValue(oneWay?.totalFeeUsd),
    roundTripTotalUsd: formatExecValue(roundTrip?.totalFeeUsd),
  };
}

export function projectLotEfficiency(lotEfficiency: LotEfficiencyDto | null | undefined) {
  if (lotEfficiency == null) return null;
  const pct1 = lotEfficiency.lots1PctOfCredit;
  const pct2 = lotEfficiency.lots2PctOfCredit;
  const fmtPct = (v: number | null) => v !== null && Number.isFinite(v) ? v.toFixed(1) + '%' : EMPTY_VALUE;
  return {
    lots1FeeUsd: formatExecValue(lotEfficiency.lots1RoundTripFeeUsd),
    lots2PerLotFeeUsd: formatExecValue(lotEfficiency.lots2PerLotRoundTripFeeUsd),
    lots1PctText: fmtPct(pct1),
    lots2PctText: fmtPct(pct2),
    warnAbove12Pct: lotEfficiency.warnAbove12Pct && pct1 !== null && Number.isFinite(pct1),
  };
}

export function projectRiskAlertItems(alerts: readonly ExecRiskAlert[] | null | undefined) {
  if (alerts == null || alerts.length === 0) return [];
  return [...alerts]
    .sort((a, b) => {
      if (a.severity !== b.severity) return a.severity === 'CRITICAL' ? -1 : 1;
      return b.occurredAtUtcMs - a.occurredAtUtcMs;
    })
    .map(alert => ({
      alert,
      tone: alert.severity === 'CRITICAL' ? ('critical' as const) : ('warn' as const),
      canPreloadClose: typeof alert.strategyId === 'string' && alert.strategyId !== '',
      actionLabel: alert.kind === 'PIN_RISK_CRITICAL'
        ? 'Pre-cargar cierre Pin Risk'
        : alert.kind.startsWith('EARLY_ASSIGNMENT')
          ? 'Pre-cargar cierre Ex-Div T-1'
          : 'Revisar cuenta',
    }));
}
