/**
 * Primitiva LWC v5 (`ISeriesPrimitive<Time>`) para renderizar bandas horizontales
 * `HVN` / `LVN`, gatillos opcionales OHLCV y el corredor promovido v2-2
 * en `PanoramicPriceChart` sin contribuir jamás al autoescalado del eje derecho
 * (`autoscaleInfo(): null`).
 */

import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  SeriesAttachedParameter,
  SeriesType,
  Time,
  UTCTimestamp,
} from 'lightweight-charts';
import type {
  IntradayTriggerZoneDto,
  LiquiditySweepEventDto,
  VolumeProfileNodeZoneDto,
} from '../../data/liveTypes.js';
import { V22_EMPTY_VALUE, type V22ChartOverlay } from './v22PromotedViewModel.js';

export const HVN_BAND_FILL_COLOR = 'rgba(56, 189, 248, 0.09)';
export const HVN_BAND_BORDER_COLOR = 'rgba(56, 189, 248, 0.28)';
export const LVN_BAND_FILL_COLOR = 'rgba(245, 158, 11, 0.08)';
export const LVN_BAND_BORDER_COLOR = 'rgba(245, 158, 11, 0.26)';

export const FVG_BULLISH_FILL_COLOR = 'rgba(16, 185, 129, 0.11)';
export const FVG_BULLISH_BORDER_COLOR = 'rgba(16, 185, 129, 0.48)';
export const FVG_BEARISH_FILL_COLOR = 'rgba(244, 63, 94, 0.11)';
export const FVG_BEARISH_BORDER_COLOR = 'rgba(244, 63, 94, 0.48)';
export const IFVG_FILL_COLOR = 'rgba(168, 85, 247, 0.13)';
export const IFVG_BORDER_COLOR = 'rgba(168, 85, 247, 0.58)';

export const BAND_LABEL_MIN_VISIBLE_HEIGHT_PX = 14;
export const BAND_LABEL_TOP_PADDING_PX = 11;

/**
 * Clampeo vertical de la etiqueta `HVN`/`LVN` al viewport visible `[0, canvasHeight]`.
 * Devuelve la coordenada baseline `y` dentro de la porción visible siempre que
 * `clippedBottom - clippedTop >= 14` px; en caso contrario devuelve `null`.
 */
export function computeClippedBandLabelY(
  yTop: number,
  yBottom: number,
  canvasHeight: number,
): number | null {
  if (
    !Number.isFinite(yTop) ||
    !Number.isFinite(yBottom) ||
    !Number.isFinite(canvasHeight) ||
    canvasHeight <= 0
  ) {
    return null;
  }
  const clippedTop = Math.max(Math.min(yTop, yBottom), 0);
  const clippedBottom = Math.min(Math.max(yTop, yBottom), canvasHeight);
  if (clippedBottom - clippedTop < BAND_LABEL_MIN_VISIBLE_HEIGHT_PX) {
    return null;
  }
  return Math.min(clippedBottom - 3, clippedTop + BAND_LABEL_TOP_PADDING_PX);
}

const V22_LEVEL_STYLE = {
  p05: { alpha: 0.8, dash: [] },
  p10: { alpha: 0.55, dash: [4, 4] },
  p25: { alpha: 0.7, dash: [] },
  p50: { alpha: 0.9, dash: [1, 3] },
  p75: { alpha: 0.7, dash: [] },
  p90: { alpha: 0.55, dash: [4, 4] },
  p95: { alpha: 0.8, dash: [] },
};

function drawV22Projection(
  target: Parameters<IPrimitivePaneRenderer['draw']>[0],
  series: SeriesAttachedParameter<Time, SeriesType>['series'],
  overlay: V22ChartOverlay,
): void {
  target.useMediaCoordinateSpace(({ context, mediaSize: { width, height } }) => {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 48 || height < 34) return;

    const project = (price: number | null): number | null => {
      if (price === null || !Number.isFinite(price) || price <= 0) return null;
      const y = series.priceToCoordinate(price);
      return y !== null && Number.isFinite(y) ? y : null;
    };
    const quantiles = overlay.quantiles.flatMap(({ label, price }) => {
      if (price === null) return [];
      const y = project(price);
      return y === null ? [] : [{
        label,
        text: `${label} $${price.toFixed(2)}`,
        y,
        color: overlay.regimeColor,
        lineWidth: 1,
        ...V22_LEVEL_STYLE[label],
      }];
    });
    const pct = (value: number | null) => value === null ? V22_EMPTY_VALUE : `${(value * 100).toFixed(2)}%`;
    const barrierPrice = overlay.barrierPrice;
    const barrierY = project(barrierPrice);
    const barrier = barrierPrice !== null && barrierY !== null ? {
      text: `v2-2 ${overlay.horizon}D +1σ BGK ${pct(overlay.pTouch)} ($${barrierPrice.toFixed(2)})`,
      y: barrierY,
      color: '#FDE68A',
      lineWidth: 2,
      alpha: 1,
      dash: [6, 3],
    } : null;
    const levels = barrier === null ? quantiles : [barrier, ...quantiles];
    if (levels.length === 0) return;

    const right = width - 6;
    const left = Math.max(6, right - Math.min(380, Math.max(280, width * 0.38)));
    const boxWidth = right - left;
    const lineEnd = left + boxWidth * 0.36;
    const labelX = lineEnd + 6;
    const clipY = (y: number) => Math.max(0, Math.min(height, y));

    context.save();
    context.fillStyle = overlay.regimeColor;
    for (const [low, high, alpha] of [['p05', 'p95', 0.09], ['p25', 'p75', 0.16]] as const) {
      const lowY = quantiles.find(point => point.label === low)?.y;
      const highY = quantiles.find(point => point.label === high)?.y;
      if (lowY === undefined || highY === undefined) continue;
      const top = clipY(Math.min(lowY, highY));
      const bottom = clipY(Math.max(lowY, highY));
      if (bottom <= top) continue;
      context.globalAlpha = alpha;
      context.fillRect(left, top, boxWidth, bottom - top);
    }

    const firstBaseline = 44;
    const lastBaseline = height - 4;
    const spacing = 14;
    const capacity = Math.max(0, Math.floor((lastBaseline - firstBaseline) / spacing) + 1);
    const labels = levels.slice(0, capacity).sort((a, b) => a.y - b.y);
    const labelBaselines = new Map<(typeof levels)[number], number>();
    let minBaseline = firstBaseline;
    labels.forEach((level, index) => {
      const maxBaseline = lastBaseline - (labels.length - index - 1) * spacing;
      const baseline = Math.min(maxBaseline, Math.max(minBaseline, level.y + 3));
      labelBaselines.set(level, baseline);
      minBaseline = baseline + spacing;
    });

    for (const level of levels) {
      const baseline = labelBaselines.get(level);
      const y = clipY(level.y);
      const visible = y === level.y;
      context.globalAlpha = level.alpha;
      context.strokeStyle = level.color;
      context.lineWidth = level.lineWidth;
      context.setLineDash(level.dash);
      context.beginPath();
      if (visible) {
        context.moveTo(left, y);
        context.lineTo(right, y);
      }
      if (baseline !== undefined) {
        context.moveTo(lineEnd, y);
        context.lineTo(labelX - 2, baseline - 3);
      }
      context.stroke();
    }

    context.globalAlpha = 1;
    context.font = "10px 'Geist Mono', ui-monospace, SFMono-Regular, monospace";
    for (const [level, baseline] of labelBaselines) {
      const direction = level.y < 0 ? ' ↑' : level.y > height ? ' ↓' : '';
      const text = level.text + direction;
      const maxWidth = right - labelX;
      if (maxWidth <= 0) continue;
      context.fillStyle = '#10131E';
      context.fillRect(labelX - 2, baseline - 10, Math.min(maxWidth, context.measureText(text).width) + 4, 13);
      context.fillStyle = level.color;
      context.fillText(text, labelX, baseline, maxWidth);
    }

    context.fillStyle = '#10131E';
    context.fillRect(left, 3, boxWidth, 29);
    context.fillStyle = overlay.regimeColor;
    context.fillText(`v2-2 ${overlay.horizon}D · VRP v2 · ${overlay.regime}`, left + 4, 14, boxWidth - 8);
    context.fillStyle = '#CBD5E1';
    context.fillText(`Vol. an. ${pct(overlay.annualizedVol)} / Sigma H ${pct(overlay.horizonSigma)}`, left + 4, 27, boxWidth - 8);
    context.restore();
  });
}

export interface PanoramicBandsDrawState {
  readonly enabled: boolean;
  readonly tickSize: number | null;
  readonly hvnZones: readonly VolumeProfileNodeZoneDto[];
  readonly lvnZones: readonly VolumeProfileNodeZoneDto[];
  readonly triggersEnabled?: boolean;
  readonly triggerZones?: readonly IntradayTriggerZoneDto[];
  readonly sweepMarkers?: readonly LiquiditySweepEventDto[];
  readonly v22Overlay?: V22ChartOverlay | null;
}

export class PanoramicBandsPrimitive implements ISeriesPrimitive<Time> {
  private param: SeriesAttachedParameter<Time, SeriesType> | null = null;
  private state: PanoramicBandsDrawState;
  private cachedViews: readonly IPrimitivePaneView[] = [];
  private cachedSignature = '';

  public constructor(initial: PanoramicBandsDrawState = {
    enabled: false,
    tickSize: null,
    hvnZones: [],
    lvnZones: [],
    triggersEnabled: false,
    triggerZones: [],
    sweepMarkers: [],
  }) {
    this.state = initial;
  }

  public autoscaleInfo(): null {
    return null;
  }

  public setState(next: PanoramicBandsDrawState): void {
    const nextTriggerZones = next.triggerZones ?? this.state.triggerZones ?? [];
    const nextSweeps = next.sweepMarkers ?? this.state.sweepMarkers ?? [];
    const nextTriggersEnabled = next.triggersEnabled ?? this.state.triggersEnabled ?? false;
    const nextV22Overlay = next.v22Overlay === undefined ? this.state.v22Overlay ?? null : next.v22Overlay;
    if (
      this.state.enabled === next.enabled &&
      this.state.tickSize === next.tickSize &&
      this.state.hvnZones === next.hvnZones &&
      this.state.lvnZones === next.lvnZones &&
      (this.state.triggersEnabled ?? false) === nextTriggersEnabled &&
      (this.state.triggerZones ?? []) === nextTriggerZones &&
      (this.state.sweepMarkers ?? []) === nextSweeps &&
      (this.state.v22Overlay ?? null) === nextV22Overlay
    ) {
      return;
    }
    this.state = {
      ...next,
      triggersEnabled: nextTriggersEnabled,
      triggerZones: nextTriggerZones,
      sweepMarkers: nextSweeps,
      v22Overlay: nextV22Overlay,
    };
    this.cachedSignature = '';
    this.param?.requestUpdate();
  }

  public patchState(partial: Partial<PanoramicBandsDrawState>): void {
    this.setState({
      enabled: partial.enabled ?? this.state.enabled,
      tickSize: partial.tickSize !== undefined ? partial.tickSize : this.state.tickSize,
      hvnZones: partial.hvnZones ?? this.state.hvnZones,
      lvnZones: partial.lvnZones ?? this.state.lvnZones,
      triggersEnabled:
        partial.triggersEnabled !== undefined
          ? partial.triggersEnabled
          : (this.state.triggersEnabled ?? false),
      triggerZones: partial.triggerZones ?? this.state.triggerZones ?? [],
      sweepMarkers: partial.sweepMarkers ?? this.state.sweepMarkers ?? [],
      v22Overlay: partial.v22Overlay === undefined ? this.state.v22Overlay ?? null : partial.v22Overlay,
    });
  }

  public getState(): PanoramicBandsDrawState {
    return this.state;
  }

  public attached(param: SeriesAttachedParameter<Time, SeriesType>): void {
    this.param = param;
    this.cachedSignature = '';
  }

  public detached(): void {
    this.param = null;
    this.cachedViews = [];
    this.cachedSignature = '';
  }

  public paneViews(): readonly IPrimitivePaneView[] {
    const param = this.param;
    const {
      enabled,
      tickSize,
      hvnZones,
      lvnZones,
      triggersEnabled = false,
      triggerZones = [],
      sweepMarkers = [],
      v22Overlay = null,
    } = this.state;
    const hasBands = enabled && (hvnZones.length > 0 || lvnZones.length > 0);
    const hasTriggers = triggersEnabled && (triggerZones.length > 0 || sweepMarkers.length > 0);
    if (param === null || (!hasBands && !hasTriggers && v22Overlay === null)) {
      if (this.cachedViews.length > 0) {
        this.cachedViews = [];
        this.cachedSignature = '';
      }
      return this.cachedViews;
    }

    const sig = `${String(hasBands)}|${String(tickSize)}|${String(hvnZones.length)}|${String(lvnZones.length)}|${String(hasTriggers)}|${String(triggerZones.length)}|${String(sweepMarkers.length)}|${String(v22Overlay !== null)}`;
    if (this.cachedViews.length === 1 && this.cachedSignature === sig) {
      return this.cachedViews;
    }

    const renderer: IPrimitivePaneRenderer = {
      draw: (target) => {
        target.useMediaCoordinateSpace(({ context, mediaSize }) => {
          const { series, chart } = param;
          const width = mediaSize.width;
          const height = mediaSize.height;
          if (width <= 0 || height <= 0) return;

          if (this.state.enabled) {
            const halfTick =
              this.state.tickSize !== null &&
              Number.isFinite(this.state.tickSize) &&
              this.state.tickSize > 0
                ? this.state.tickSize * 0.5
                : 0;

            const drawBand = (zone: VolumeProfileNodeZoneDto): void => {
              if (
                zone.lowPrice === null ||
                zone.highPrice === null ||
                !Number.isFinite(zone.lowPrice) ||
                !Number.isFinite(zone.highPrice)
              ) {
                return;
              }
              const yHigh = series.priceToCoordinate(zone.highPrice + halfTick);
              const yLow = series.priceToCoordinate(zone.lowPrice - halfTick);
              if (yHigh === null || yLow === null) return;
              const rawTop = Math.min(yHigh, yLow);
              const rawHeight = Math.abs(yLow - yHigh);
              const boxH = Math.max(3, rawHeight);
              const top = rawHeight < 3 ? rawTop - (3 - rawHeight) * 0.5 : rawTop;
              const bottom = top + boxH;
              if (top > height || bottom < 0) return;

              const isHvn = zone.kind === 'HVN';
              context.save();
              context.fillStyle = isHvn ? HVN_BAND_FILL_COLOR : LVN_BAND_FILL_COLOR;
              context.fillRect(0, top, width, boxH);

              context.strokeStyle = isHvn ? HVN_BAND_BORDER_COLOR : LVN_BAND_BORDER_COLOR;
              context.lineWidth = 1;
              if (!isHvn && zone.isPriceGap) {
                context.setLineDash([3, 3]);
              }
              context.beginPath();
              context.moveTo(0, top);
              context.lineTo(width, top);
              context.moveTo(0, bottom);
              context.lineTo(width, bottom);
              context.stroke();

              const labelY = computeClippedBandLabelY(top, bottom, height);
              if (labelY !== null) {
                context.fillStyle = isHvn ? 'rgba(56, 189, 248, 0.85)' : 'rgba(245, 158, 11, 0.90)';
                context.font = "9px 'Geist Mono', ui-monospace, SFMono-Regular, monospace";
                const label = isHvn ? 'HVN' : zone.isPriceGap ? 'LVN · GAP' : 'LVN';
                context.fillText(label, 6, labelY);
              }
              context.restore();
            };

            for (const zone of this.state.hvnZones) {
              drawBand(zone);
            }
            for (const zone of this.state.lvnZones) {
              drawBand(zone);
            }
          }

          if (this.state.triggersEnabled === true) {
            const timeScale =
              typeof (chart as { timeScale?: unknown }).timeScale === 'function'
                ? chart.timeScale()
                : null;
            const visibleTriggers = (this.state.triggerZones ?? []).slice(0, 3);
            for (const zone of visibleTriggers) {
              if (!Number.isFinite(zone.gapLow) || !Number.isFinite(zone.gapHigh)) continue;
              const yHigh = series.priceToCoordinate(zone.gapHigh);
              const yLow = series.priceToCoordinate(zone.gapLow);
              if (yHigh === null || yLow === null) continue;
              const rawTop = Math.min(yHigh, yLow);
              const rawHeight = Math.abs(yLow - yHigh);
              const boxH = Math.max(4, rawHeight);
              const top = rawHeight < 4 ? rawTop - (4 - rawHeight) * 0.5 : rawTop;
              if (top > height || top + boxH < 0) continue;

              const rawX =
                timeScale !== null
                  ? timeScale.timeToCoordinate(zone.anchorStartTime as UTCTimestamp) ??
                    timeScale.timeToCoordinate(zone.formedAtTime as UTCTimestamp)
                  : null;
              const startX =
                rawX === null || !Number.isFinite(rawX)
                  ? 0
                  : Math.max(0, Math.min(width - 24, rawX));
              const boxW = Math.max(24, width - startX);

              const fillColor = zone.isInverted
                ? IFVG_FILL_COLOR
                : zone.activeDirection === 'BULLISH'
                  ? FVG_BULLISH_FILL_COLOR
                  : FVG_BEARISH_FILL_COLOR;
              const borderColor = zone.isInverted
                ? IFVG_BORDER_COLOR
                : zone.activeDirection === 'BULLISH'
                  ? FVG_BULLISH_BORDER_COLOR
                  : FVG_BEARISH_BORDER_COLOR;

              context.save();
              context.fillStyle = fillColor;
              context.fillRect(startX, top, boxW, boxH);

              context.strokeStyle = borderColor;
              context.lineWidth = 1;
              if (zone.isInverted || zone.state === 'ACTIVE_PARTIALLY_MITIGATED') {
                context.setLineDash([4, 3]);
              }
              context.strokeRect(startX + 0.5, top + 0.5, Math.max(1, boxW - 1), Math.max(1, boxH - 1));

              if (boxH >= 10) {
                const arrow = zone.activeDirection === 'BULLISH' ? '↑' : '↓';
                const kindTag = zone.isInverted ? 'IFVG' : 'FVG';
                context.fillStyle = zone.isInverted
                  ? 'rgba(216, 180, 254, 0.92)'
                  : zone.activeDirection === 'BULLISH'
                    ? 'rgba(110, 231, 183, 0.90)'
                    : 'rgba(253, 164, 175, 0.90)';
                context.font = "9px 'Geist Mono', ui-monospace, SFMono-Regular, monospace";
                context.fillText(
                  `${kindTag} ${arrow} · OHLCV`,
                  startX + 6,
                  Math.min(top + boxH - 2, top + 10),
                );
              }
              context.restore();
            }

            const sweeps = this.state.sweepMarkers ?? [];
            for (const sweep of sweeps) {
              if (!Number.isFinite(sweep.wickExtreme) || !Number.isFinite(sweep.levelPrice)) continue;
              const xCoord =
                timeScale !== null
                  ? timeScale.timeToCoordinate(sweep.barTime as UTCTimestamp)
                  : null;
              const yCoord = series.priceToCoordinate(sweep.wickExtreme);
              if (xCoord === null || yCoord === null) continue;
              if (xCoord < -8 || xCoord > width + 8 || yCoord < -8 || yCoord > height + 8) continue;

              const isBull = sweep.direction === 'BULLISH';
              const yOffset = isBull ? 7 : -7;
              const yMarker = Math.max(8, Math.min(height - 8, yCoord + yOffset));
              const accent = isBull ? '#34D399' : '#FB7185';
              const shortLevel =
                sweep.levelId === 'CALL_WALL'
                  ? 'CW'
                  : sweep.levelId === 'PUT_WALL'
                    ? 'PW'
                    : sweep.levelId;

              context.save();
              context.fillStyle = accent;
              context.strokeStyle = '#08080D';
              context.lineWidth = 1;
              context.beginPath();
              context.moveTo(xCoord, yMarker - 4);
              context.lineTo(xCoord + 4, yMarker);
              context.lineTo(xCoord, yMarker + 4);
              context.lineTo(xCoord - 4, yMarker);
              context.closePath();
              context.fill();
              context.stroke();

              context.font = "9px 'Geist Mono', ui-monospace, SFMono-Regular, monospace";
              const tag = `SWP ${shortLevel}`;
              const textX = Math.max(4, Math.min(width - 54, xCoord + 6));
              const textY = isBull
                ? Math.min(height - 4, yMarker + 4)
                : Math.max(10, yMarker + 3);
              context.fillText(tag, textX, textY);
              context.restore();
            }
          }
        });
        if (this.state.v22Overlay) drawV22Projection(target, param.series, this.state.v22Overlay);
      },
    };

    this.cachedViews = [{ renderer: () => renderer }];
    this.cachedSignature = sig;
    return this.cachedViews;
  }
}
