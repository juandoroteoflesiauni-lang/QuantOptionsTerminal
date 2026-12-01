/**
 * Barrel público Pieza F3-1 — Motor Direccional Swing Causal (DR-3, 2–15 sesiones).
 */

export {
  DIRECTIONAL_HORIZONS,
  isDirectionalHorizon,
  SWING_DIRECTIONAL_GOVERNANCE,
  toDtoNullable,
  type CausalHorizonLabel,
  type CausalHorizonLabelDto,
  type ComputeCausalHorizonLabelsOptions,
  type DirectionalBarInput,
  type DirectionalEntryMode,
  type DirectionalExternalContext,
  type DirectionalGovernanceMeta,
  type DirectionalHorizon,
  type DirectionalReasonCode,
  type DirectionalSide,
  type DirectionalStatus,
  type DirectionalUniverse,
  type SwingComponentBreakdown,
  type SwingComponentBreakdownDto,
  type SwingDirectionalConfig,
  type SwingDirectionalSignal,
  type SwingDirectionalSignalDto,
} from './types.js';

export {
  BYMA_LITE_MIN_TRADED_INTERVALS,
  BYMA_LITE_VOLATILITY_MAX_SESSIONS,
  computeCausalDailyVolatility,
  computeCausalHorizonLabels,
  DEFAULT_TRIPLE_BARRIER_LOWER_MULT,
  DEFAULT_TRIPLE_BARRIER_UPPER_MULT,
  isValidDirectionalUtcSec,
  isValidNonMissingDirectionalBar,
  toCausalHorizonLabelDto,
  US_VOLATILITY_WINDOW_RETURNS,
} from './labels.js';

export {
  BASIS_DEADZONE_BPS,
  BASIS_TANH_SCALE,
  BASIS_UNIT_BPS,
  computeCausalCloseEmaSeries,
  DEFAULT_DEGRADED_COST_MULTIPLIER,
  DEFAULT_EDGE_SCALE_FACTOR,
  evaluateSwingDirectionalSeries,
  evaluateSwingDirectionalSignal,
  MIN_APPLICABLE_COVERAGE,
  MIN_SWING_SIGNAL_BARS,
  OUTLIER_BASIS_PENALTY_UNITS,
  RELATIVE_STRENGTH_TANH_SCALE,
  STRETCH_DEADZONE_SIGMA,
  STRETCH_TANH_SCALE,
  SWING_COMPONENT_WEIGHTS,
  toSwingDirectionalSignalDto,
  TREND_TANH_SCALE,
  VOLUME_PARTICIPATION_TANH_SCALE,
} from './signals.js';
