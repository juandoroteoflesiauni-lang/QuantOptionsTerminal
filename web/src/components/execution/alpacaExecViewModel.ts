/// <reference lib="es2021.string" />
import type { ExecWsEventDto } from '../../../../src/core/execution/types.js';
import { formatMicrosToDecimal, gcdPositiveInts, parseDecimalToMicros, roundToTickMicros } from '../../../../src/core/execution/decimalMicros.js';
import { formatOccSymbol, parseOccSymbol } from '../../../../src/core/execution/occ.js';
import type { ComboPositionViewDto, LegIntentInput, LegSide, LimitWalkerConfigDto, RuleMode, StrategyType } from '../../../../src/core/execution/types.js';

import type { ExecPreview, ExecRule, ExecRuleFields, RuleBranch, RuleStructure } from '../../api/alpacaExecClient.js';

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

export function createBridgeLegs(underlying: string, candidates: readonly SeedLeg[]):
  { readonly legs: readonly LegIntentInput[]; readonly qty: number } | null {
  if (candidates.length < 2 || candidates.length > 4) return null;
  const qty = gcdPositiveInts(candidates.map(leg => leg.qty));
  if (qty === 0) return null;
  const expiry = candidates[0]?.expiration;
  if (candidates.some(leg => leg.expiration !== expiry)) return null;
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
  readonly tp: string;
  readonly sl: string;
  readonly debounce: string;
  readonly structuralEnabled: boolean;
  readonly anchor: RuleStructure['anchor'];
  readonly timeframe: RuleStructure['timeframe'];
  readonly direction: RuleStructure['direction'];
  readonly level: string;
  readonly confirmAutoExec: boolean;
  readonly walkerStep: string;
  readonly walkerInterval: string;
  readonly maxConcession: string;
  readonly hardCap: string;
  readonly cancelOnCap: boolean;
}

export function storedRuleWalker(rule: ExecRule): LimitWalkerConfigDto | null {
  if (rule.walker_config_json === null) return null;
  return JSON.parse(rule.walker_config_json) as LimitWalkerConfigDto;
}

export function ruleDraft(strategyId: string, rule?: ExecRule): RuleDraft {
  const walker = rule === undefined ? null : storedRuleWalker(rule);
  return {
    strategyId, enabled: rule === undefined || rule.enabled === 1, mode: rule?.mode ?? 'SEMI_AUTO',
    tp: rule?.tp_close_debit_abs ?? '', sl: rule?.sl_close_debit_abs ?? '', debounce: String(rule?.debounce_seconds ?? 10),
    structuralEnabled: rule?.structural_anchor != null, anchor: rule?.structural_anchor ?? 'ZERO_GAMMA',
    timeframe: rule?.structural_timeframe ?? '1h', direction: rule?.structural_direction ?? 'ABOVE',
    level: rule?.structural_level ?? '', confirmAutoExec: false, walkerStep: walker?.stepSize ?? '0.01',
    walkerInterval: String(walker?.intervalSeconds ?? 20), maxConcession: walker?.maxConcessionFromStart ?? '',
    hardCap: walker?.hardPriceCapAbs ?? '', cancelOnCap: walker?.cancelOnCap === true,
  };
}

function positiveMicros(text: string): bigint | null {
  const micros = parseDecimalToMicros(text.trim());
  return micros === null || micros <= 0n ? null : micros;
}

function wholeSeconds(text: string): number | null {
  const value = Number(text);
  return /^\d+$/.test(text.trim()) && Number.isSafeInteger(value * 1000) ? value : null;
}

export function validateRuleDraft(draft: RuleDraft, now: number, existingWalker: LimitWalkerConfigDto | null = null):
  { readonly ok: true; readonly fields: ExecRuleFields } | { readonly ok: false; readonly error: string } {
  const tp = positiveMicros(draft.tp);
  const sl = positiveMicros(draft.sl);
  const debounce = wholeSeconds(draft.debounce);
  const level = draft.structuralEnabled ? positiveMicros(draft.level) : null;
  if (draft.strategyId === '') return { ok: false, error: 'Seleccioná un combo abierto.' };
  if (draft.tp.trim() !== '' && tp === null || draft.sl.trim() !== '' && sl === null) {
    return { ok: false, error: 'Ingresá débitos positivos con hasta seis decimales.' };
  }
  if (tp !== null && sl !== null && tp >= sl) return { ok: false, error: 'El TP debe ser menor que el SL.' };
  if (debounce === null) return { ok: false, error: 'Ingresá el debounce en segundos enteros.' };
  if (draft.structuralEnabled && level === null) return { ok: false, error: 'Ingresá un nivel estructural positivo.' };
  if (tp === null && sl === null && level === null) return { ok: false, error: 'Configurá al menos un TP, SL o nivel estructural.' };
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
  return { ok: true, fields: {
    strategyId: draft.strategyId, enabled: draft.enabled, mode: draft.mode,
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

export function displayRuleTimeframe(timeframe: RuleStructure['timeframe']): string {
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
  const time = row.submitted_at_utc_ms;
  return { underlying, strategy: [row.strategy_id, ...symbols].filter(Boolean).join(' · ') || EMPTY_VALUE, context,
    date: time == null || !Number.isFinite(new Date(time).getTime()) ? EMPTY_VALUE : journalTime.format(time),
    action: row.action ?? EMPTY_VALUE, qty: formatExecValue(row.qty), mid: formatExecValue(row.mid_at_click_signed),
    natural: formatExecValue(row.natural_at_click_signed), fill: formatExecValue(row.avg_fill_price_signed),
    usd: formatExecValue(row.slippage_vs_mid_usd), bps: formatExecValue(row.slippage_vs_mid_bps),
    steps: formatExecValue(row.walker_steps), tone: sign === null || sign === 0n ? 'neutral' : sign > 0n ? 'improvement' : 'concession' };
}
