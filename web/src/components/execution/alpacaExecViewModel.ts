/// <reference lib="es2021.string" />
import { formatMicrosToDecimal, gcdPositiveInts, parseDecimalToMicros } from '../../../../src/core/execution/decimalMicros.js';
import { formatOccSymbol, parseOccSymbol } from '../../../../src/core/execution/occ.js';
import type { ComboPositionViewDto, LegIntentInput, LegSide, StrategyType } from '../../../../src/core/execution/types.js';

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
