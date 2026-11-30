/**
 * Pieza F2-5 — Coordinador Runtime Determinista DR-7 (US y BYMA/GGAL).
 *
 * Responsabilidades acotadas:
 *  - Mantiene memoria LRU acotada de `prevSelectedZoneIds` por clave
 *    `(marketProfile, symbol, timeframe)` para la histéresis anti-parpadeo (`0.08`).
 *  - Invoca únicamente funciones puras de `src/core/confluence/` (F2-4/F2-5),
 *    controles Nivel 1 de `src/core/microstructure/` (F2-1) y compuerta `BYMA_LITE`
 *    de `src/core/econometrics/` (F2-2).
 *  - Cero escritura a disco (no instancia loggers de microestructura F2-3),
 *    cero señales `EXPERIMENT_ONLY` en `F7`, cero síntesis de matriz histórica `N_eff`.
 */

import {
  evaluateDr7ConfluenceSnapshot,
  toDr7ConfluenceSnapshotDto,
  type Dr7ConfluenceBridgeInput,
  type Dr7ConfluenceSnapshotDto,
  type Dr7MarketProfile,
  type PitBarRecord,
} from '../../core/confluence/index.js';
import {
  evaluateBymaLiteIlliquidityGate,
  type BymaLiteBarInput,
  type BymaLiteIlliquiditySnapshot,
} from '../../core/econometrics/index.js';
import type { FeedState } from '../../core/microstructure/types.js';
import { assertJsonSafeSerialized } from '../../core/terminal/serializer.js';

export const DEFAULT_DR7_HYSTERESIS_LRU_MAX_KEYS = 512;

export interface Dr7ConfluenceRuntimeOptions {
  readonly maxHysteresisKeys?: number;
}

export interface Dr7RuntimeOhlcvBarLike {
  readonly time: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
}

/**
 * Calcula un puntaje determinista de alineación EMA/SMA en `[-1, +1]` a partir de
 * `(spot, maFast, ..., maSlow)` ordenados de más rápido a más lento.
 * Devuelve `null` si hay menos de 2 referencias finitas positivas.
 */
export function computeEmaRibbonSignedScore(
  spot: number | null | undefined,
  orderedFastToSlowMas: readonly (number | null | undefined)[],
): number | null {
  const validLevels: number[] = [];
  if (typeof spot === 'number' && Number.isFinite(spot) && spot > 0) {
    validLevels.push(spot);
  }
  for (const ma of orderedFastToSlowMas) {
    if (typeof ma === 'number' && Number.isFinite(ma) && ma > 0) {
      validLevels.push(ma);
    }
  }
  if (validLevels.length < 3) {
    return null;
  }

  let pairs = 0;
  let scoreSum = 0;
  for (let i = 0; i < validLevels.length; i += 1) {
    const fast = validLevels[i];
    if (fast === undefined) {
      continue;
    }
    for (let j = i + 1; j < validLevels.length; j += 1) {
      const slow = validLevels[j];
      if (slow === undefined) {
        continue;
      }
      pairs += 1;
      if (fast > slow) {
        scoreSum += 1;
      } else if (fast < slow) {
        scoreSum -= 1;
      }
    }
  }
  return pairs > 0 ? scoreSum / pairs : null;
}

/**
 * Traduce modos de feed de los runtimes HTTP (`MarketRuntime`, `ArgentinaMarketRuntime`,
 * `GgalSpecialistRuntime`) al estado tipado Nivel 1 `FeedState` de Pieza F2-1.
 */
export function mapRuntimeFeedStatusToF21FeedState(
  mode: string | null | undefined,
  options: { readonly isStale?: boolean } = {},
): FeedState {
  if (options.isStale === true) {
    return 'STALE';
  }
  const norm = (mode ?? '').trim().toUpperCase();
  if (norm === 'LIVE' || norm === 'OPERATIONAL') {
    return 'HEALTHY';
  }
  if (norm === 'STALE_DATA_LOCK' || norm === 'STALE') {
    return 'STALE';
  }
  if (norm === 'PARTIAL' || norm === 'DEGRADED' || norm === 'EOD_CIERRE') {
    return 'DEGRADED';
  }
  if (norm === 'OFFLINE' || norm === 'NO_DATA' || norm === 'DISCONNECTED') {
    return 'DISCONNECTED';
  }
  return 'DEGRADED';
}

/**
 * Construye registros `PitBarRecord` a partir de las últimas barras cerradas reales
 * en segundos UTC (`effectiveAvailUtc = bar.time`, `emitUtc = emitUtcSec`).
 */
export function buildPitBarsFromClosedOhlcv(
  bars: readonly Dr7RuntimeOhlcvBarLike[],
  emitUtcSec: number,
  maxBars = 5,
): readonly PitBarRecord[] {
  if (bars.length === 0 || maxBars <= 0) {
    return [];
  }
  const tail = bars.slice(-maxBars);
  const records: PitBarRecord[] = [];
  for (const bar of tail) {
    records.push({
      time: bar.time,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
      barClosed: true,
      effectiveAvailUtc: bar.time,
      emitUtc: emitUtcSec,
    });
  }
  return records;
}

/**
 * Evalúa la compuerta de iliquidez `BYMA_LITE` (F2-2) sobre barras diarias reales en ARS
 * y un tipo de cambio CCL positivo finito. Devuelve `null` si no hay barras o CCL válido.
 */
export function evaluateBymaLiteGateFromArBars(
  bars: readonly Dr7RuntimeOhlcvBarLike[],
  cclRate: number | null | undefined,
): BymaLiteIlliquiditySnapshot | null {
  if (
    bars.length === 0 ||
    typeof cclRate !== 'number' ||
    !Number.isFinite(cclRate) ||
    cclRate <= 0
  ) {
    return null;
  }

  const inputs: BymaLiteBarInput[] = [];
  for (const b of bars.slice(-60)) {
    if (
      !Number.isFinite(b.time) ||
      !Number.isFinite(b.open) ||
      !Number.isFinite(b.high) ||
      !Number.isFinite(b.low) ||
      !Number.isFinite(b.close) ||
      !Number.isFinite(b.volume) ||
      b.close <= 0 ||
      b.volume < 0
    ) {
      continue;
    }
    const dateIso = new Date(b.time * 1_000).toISOString().slice(0, 10);
    inputs.push({
      dateIso,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      notionalVolumeArs: b.volume * b.close,
      cclRate,
      isOfficialTradingDay: true,
      isMissingBar: false,
    });
  }

  if (inputs.length === 0) {
    return null;
  }
  return evaluateBymaLiteIlliquidityGate(inputs);
}

/**
 * Coordinador en memoria de snapshots DR-7 con caché LRU acotada de histéresis (`0.08`)
 * por clave `(marketProfile, symbol, timeframe)`.
 */
export class Dr7ConfluenceRuntime {
  private readonly maxKeys: number;
  private readonly prevZoneIdsByKey = new Map<string, readonly string[]>();

  public constructor(options: Dr7ConfluenceRuntimeOptions = {}) {
    const requested = options.maxHysteresisKeys ?? DEFAULT_DR7_HYSTERESIS_LRU_MAX_KEYS;
    this.maxKeys =
      Number.isInteger(requested) && requested >= 1
        ? requested
        : DEFAULT_DR7_HYSTERESIS_LRU_MAX_KEYS;
  }

  private buildKey(marketProfile: Dr7MarketProfile, symbol: string, timeframe: string): string {
    return `${marketProfile}:${symbol.trim().toUpperCase()}:${timeframe.trim().toUpperCase()}`;
  }

  public getPrevSelectedZoneIds(
    marketProfile: Dr7MarketProfile,
    symbol: string,
    timeframe: string,
  ): readonly string[] {
    const key = this.buildKey(marketProfile, symbol, timeframe);
    return this.prevZoneIdsByKey.get(key) ?? [];
  }

  public getTrackedKeyCount(): number {
    return this.prevZoneIdsByKey.size;
  }

  public reset(): void {
    this.prevZoneIdsByKey.clear();
  }

  public evaluate(input: Dr7ConfluenceBridgeInput): Dr7ConfluenceSnapshotDto {
    const key = this.buildKey(input.marketProfile, input.symbol, input.timeframe);
    const prevIds =
      input.prevSelectedZoneIds !== undefined
        ? input.prevSelectedZoneIds
        : (this.prevZoneIdsByKey.get(key) ?? []);

    const snapshot = evaluateDr7ConfluenceSnapshot({
      ...input,
      prevSelectedZoneIds: prevIds,
    });
    const dto = toDr7ConfluenceSnapshotDto(snapshot);

    if (dto.pitValid && dto.dagValid && dto.visualZones.status === 'VALID') {
      const selectedIds = dto.visualZones.allSelectedZones.map((z) => z.zoneId);
      // Actualización LRU (delete + set mantiene orden de uso reciente)
      this.prevZoneIdsByKey.delete(key);
      this.prevZoneIdsByKey.set(key, selectedIds);
      if (this.prevZoneIdsByKey.size > this.maxKeys) {
        const oldest = this.prevZoneIdsByKey.keys().next().value;
        if (oldest !== undefined) {
          this.prevZoneIdsByKey.delete(oldest);
        }
      }
    }

    assertJsonSafeSerialized(dto);
    return dto;
  }
}
