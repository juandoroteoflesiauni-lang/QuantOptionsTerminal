import { isValidVolatilityUtcSec, toDtoNullable } from '../../src/core/volatility/types.js';
import { V22_GAUSS_QUANTILES } from '../../src/core/volatility/v22PromotedEngine.js';
import type { V22GaussCones, V22VolForecast, V22VrpRegime } from '../../src/core/volatility/v22PromotedEngine.js';
import type { V22PromotedSnapshot } from '../../src/core/volatility/v22PromotedSnapshots.js';

export type V22SampleQualityBadge = string;

export interface V22PromotedDtoInput {
  readonly forecast: V22VolForecast;
  readonly cones: V22GaussCones;
  readonly bgkZeroEodTouch: number;
  readonly regimeLabel: V22VrpRegime;
  readonly asOfUtc: number;
  readonly stalenessFlag: boolean;
  readonly sampleQualityBadge: V22SampleQualityBadge;
  readonly snapshot: V22PromotedSnapshot;
}

export interface V22PromotedDto {
  /** Forecast in unannualized variance per trading session. */
  readonly value: number | null;
  /** GAUSS p05 and p95 in the spot's price units. */
  readonly uncertainty_band: readonly [number, number] | null;
  readonly gauss_quantiles: readonly {
    readonly probability: number;
    readonly log_return: number | null;
    readonly price: number | null;
  }[];
  /** Unit-interval probability of a one-sided EOD barrier touch. */
  readonly bgk_zero_eod_p_touch: number | null;
  readonly regime_label: V22VrpRegime;
  readonly as_of_utc: number;
  readonly pit_lag_policy: 'NEXT_SESSION_OPEN_T_LAG1';
  readonly staleness_flag: boolean;
  readonly sample_quality_badge: V22SampleQualityBadge;
  readonly model_version: string;
  readonly governance: {
    readonly stage: 'PROMOTED_SEALED_HOLDOUT';
    readonly reportSha256: string;
    readonly manifestSha256: string;
  };
}

export function toV22PromotedDto(input: V22PromotedDtoInput): V22PromotedDto {
  if (!isValidVolatilityUtcSec(input.asOfUtc)) throw new RangeError('Expected integer UTC seconds');
  if (!isValidVolatilityUtcSec(input.snapshot.calibratedThroughUtcSec)
      || input.asOfUtc < input.snapshot.calibratedThroughUtcSec) {
    throw new RangeError('Snapshot is outside the requested PIT vintage');
  }
  const quantiles = V22_GAUSS_QUANTILES.map(probability => {
    const index = input.cones.quantiles.indexOf(probability);
    return {
      probability, log_return: toDtoNullable(input.cones.logReturnQuantiles[index] ?? Number.NaN),
      price: toDtoNullable(input.cones.priceLevels[index] ?? Number.NaN),
    };
  });
  const low = quantiles[0]?.price;
  const high = quantiles.at(-1)?.price;
  return {
    value: toDtoNullable(input.forecast.dailyVarianceForecast),
    uncertainty_band: typeof low === 'number' && typeof high === 'number' ? [low, high] : null,
    gauss_quantiles: quantiles,
    bgk_zero_eod_p_touch: toDtoNullable(input.bgkZeroEodTouch),
    regime_label: input.regimeLabel,
    as_of_utc: input.asOfUtc,
    pit_lag_policy: 'NEXT_SESSION_OPEN_T_LAG1',
    staleness_flag: input.stalenessFlag,
    sample_quality_badge: input.sampleQualityBadge,
    model_version: input.snapshot.modelVersion,
    governance: {
      stage: 'PROMOTED_SEALED_HOLDOUT',
      reportSha256: input.snapshot.reportSha256,
      manifestSha256: input.snapshot.manifestSha256,
    },
  };
}
