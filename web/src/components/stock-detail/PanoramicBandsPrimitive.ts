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
  p05: { alpha: 0.62, dash: [] },
  p10: { alpha: 0.42, dash: [4, 4] },
  p25: { alpha: 0.56, dash: [] },
  p50: { alpha: 0.78, dash: [1, 3] },
  p75: { alpha: 0.56, dash: [] },
  p90: { alpha: 0.42, dash: [4, 4] },
  p95: { alpha: 0.62, dash: [] },
};

const V22_BAND_STYLE = [
  { low: 'p05', high: 'p95', fillAlpha: 0.045, spineAlpha: 0.28, spineWidth: 2 },
  { low: 'p25', high: 'p75', fillAlpha: 0.085, spineAlpha: 0.45, spineWidth: 4 },
] as const;

const V22_LABEL_PRIORITY: Readonly<Record<string, number>> = {
  BGK: 0,
  p50: 1,
  p25: 2,
  p75: 3,
  p05: 4,
  p95: 5,
  p10: 6,
  p90: 7,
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
        kind: 'quantile' as const,
        label,
        price,
        text: `${label} $${price.toFixed(2)}`,
        shortText: `${label} $${price.toFixed(2)}`,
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
      kind: 'barrier' as const,
      label: 'BGK',
      price: barrierPrice,
      text: `v2-2 ${overlay.horizon}D +1σ BGK ${pct(overlay.pTouch)} ($${barrierPrice.toFixed(2)})`,
      shortText: `+1σ BGK ${pct(overlay.pTouch)} ($${barrierPrice.toFixed(2)})`,
      y: barrierY,
      color: '#FDE68A',
      lineWidth: 1.5,
      alpha: 0.92,
      dash: [6, 3],
    } : null;
    const levels = barrier === null ? quantiles : [barrier, ...quantiles];
    if (levels.length === 0) return;

    const right = width - 4;
    const ribbonWidth = Math.min(84, Math.max(18, Math.round(width * 0.11)));
    const ribbonLeft = Math.max(4, right - ribbonWidth);
    const rawGuideWidth = Math.min(
      240,
      Math.max(76, Math.round(width * (width < 520 ? 0.34 : 0.28))),
    );
    const guideWidth = Math.min(rawGuideWidth, Math.max(32, right - 6));
    const zoneLeft = Math.max(6, right - guideWidth);
    const clipY = (y: number) => Math.max(0, Math.min(height, y));

    context.save();
    context.font = "10px 'Geist Mono', ui-monospace, SFMono-Regular, monospace";

    const fitText = (candidates: readonly string[], maxTextWidth: number): string => {
      for (const candidate of candidates) {
        if (context.measureText(candidate).width <= maxTextWidth) return candidate;
      }
      return candidates[candidates.length - 1] ?? '';
    };

    const drawPill = (
      x: number,
      top: number,
      pillWidth: number,
      pillHeight: number,
      accentColor: string,
      text: string,
      textColor: string,
      textMaxWidth: number,
    ): void => {
      if (pillWidth <= 6 || textMaxWidth <= 0) return;
      context.globalAlpha = 0.88;
      context.fillStyle = '#0B0E17';
      context.fillRect(x, top, pillWidth, pillHeight);
      context.globalAlpha = 0.22;
      context.fillStyle = '#94A3B8';
      context.fillRect(x, top, pillWidth, 1);
      context.fillRect(x, top + pillHeight - 1, pillWidth, 1);
      context.globalAlpha = 0.95;
      context.fillStyle = accentColor;
      context.fillRect(x, top, 2, pillHeight);
      context.globalAlpha = 1;
      context.fillStyle = textColor;
      context.fillText(text, x + 6, top + pillHeight - 4, textMaxWidth);
    };

    // 1. Banda de probabilidad esbelta en el margen derecho + riel vertical (sin cortina completa al hacer zoom).
    context.fillStyle = overlay.regimeColor;
    for (const spec of V22_BAND_STYLE) {
      const lowY = quantiles.find(point => point.label === spec.low)?.y;
      const highY = quantiles.find(point => point.label === spec.high)?.y;
      if (lowY === undefined || highY === undefined) continue;
      const rawTop = Math.min(lowY, highY);
      const rawBottom = Math.max(lowY, highY);
      const top = clipY(rawTop);
      const bottom = clipY(rawBottom);
      if (bottom <= top) continue;
      const fullySpansViewport = rawTop < 0 && rawBottom > height;
      if (!fullySpansViewport) {
        context.globalAlpha = spec.fillAlpha;
        context.fillRect(ribbonLeft, top, ribbonWidth, bottom - top);
      }
      context.globalAlpha = spec.spineAlpha;
      context.fillRect(right - spec.spineWidth, top, spec.spineWidth, bottom - top);
    }

    // 2. Separar estrictamente niveles visibles de niveles fuera de pantalla (cero conectores diagonales).
    const aboveLevels: (typeof levels)[number][] = [];
    const belowLevels: (typeof levels)[number][] = [];
    const visibleLevels: (typeof levels)[number][] = [];
    for (const level of levels) {
      if (level.y < 0) aboveLevels.push(level);
      else if (level.y > height) belowLevels.push(level);
      else visibleLevels.push(level);
    }

    const lineRight = Math.max(zoneLeft, right - 4);
    for (const level of visibleLevels) {
      context.globalAlpha = level.alpha;
      context.strokeStyle = level.color;
      context.lineWidth = level.lineWidth;
      context.setLineDash(level.dash);
      context.beginPath();
      context.moveTo(zoneLeft, level.y);
      context.lineTo(lineRight, level.y);
      context.stroke();
    }

    // 3. Cabecera compacta de una línea debajo de la fila superior (evita colisión con CALL WALL / AVWAP parcial).
    const headerTop = height >= 110 ? 24 : 4;
    const headerHeight = 17;
    const maxHeaderWidth = Math.max(40, Math.min(370, width - 16));
    const headerText = fitText(
      [
        `v2-2 ${overlay.horizon}D · VRP v2 · ${overlay.regime} · Vol ${pct(overlay.annualizedVol)} / σ ${pct(overlay.horizonSigma)}`,
        `v2-2 ${overlay.horizon}D · ${overlay.regime} · σ ${pct(overlay.horizonSigma)} (${pct(overlay.annualizedVol)})`,
        `v2-2 ${overlay.horizon}D · σ ${pct(overlay.horizonSigma)}`,
      ],
      Math.max(24, maxHeaderWidth - 12),
    );
    const headerTextW = Math.min(maxHeaderWidth - 12, context.measureText(headerText).width);
    const headerBoxW = Math.min(maxHeaderWidth, Math.ceil(headerTextW) + 12);
    const headerX = Math.max(6, right - 6 - headerBoxW);
    drawPill(
      headerX,
      headerTop,
      headerBoxW,
      headerHeight,
      overlay.regimeColor,
      headerText,
      '#E2E8F0',
      Math.max(1, headerBoxW - 10),
    );

    // 4. Como máximo 1 chip resumen arriba (↑) y 1 abajo (↓) para niveles fuera del viewport.
    const buildOffscreenSummary = (
      group: readonly (typeof levels)[number][],
      arrow: '↑' | '↓',
      maxTextW: number,
    ): { text: string; accent: string } | null => {
      if (group.length === 0) return null;
      const groupBarrier = group.find(item => item.kind === 'barrier') ?? null;
      const groupQuantiles = group
        .filter(item => item.kind === 'quantile')
        .sort((a, b) => a.price - b.price);
      const firstQ = groupQuantiles[0] ?? null;
      const lastQ = groupQuantiles[groupQuantiles.length - 1] ?? null;
      const quantPart =
        firstQ === null
          ? null
          : groupQuantiles.length === 1 || lastQ === null
            ? `${firstQ.label} $${firstQ.price.toFixed(2)}`
            : `${firstQ.label}–${lastQ.label} $${firstQ.price.toFixed(2)}–$${lastQ.price.toFixed(2)}`;
      const candidates: string[] = [];
      if (groupBarrier !== null && quantPart !== null) {
        candidates.push(
          `${arrow} +1σ BGK ${pct(overlay.pTouch)} ($${groupBarrier.price.toFixed(2)}) · ${quantPart}`,
          `${arrow} +1σ $${groupBarrier.price.toFixed(2)} · ${quantPart}`,
          `${arrow} +1σ $${groupBarrier.price.toFixed(2)} · +${groupQuantiles.length}`,
        );
      } else if (groupBarrier !== null) {
        candidates.push(
          `${arrow} +1σ BGK ${pct(overlay.pTouch)} ($${groupBarrier.price.toFixed(2)})`,
          `${arrow} +1σ $${groupBarrier.price.toFixed(2)}`,
        );
      } else if (quantPart !== null) {
        candidates.push(
          `${arrow} ${quantPart}`,
          `${arrow} ${groupQuantiles.length} niveles`,
        );
      }
      if (candidates.length === 0) return null;
      return {
        text: fitText(candidates, maxTextW),
        accent: groupBarrier !== null ? '#FDE68A' : overlay.regimeColor,
      };
    };

    const chipHeight = 15;
    const maxChipWidth = Math.max(40, Math.min(340, width - 16));
    const aboveSummary = buildOffscreenSummary(aboveLevels, '↑', Math.max(24, maxChipWidth - 12));
    const aboveChipTop = headerTop + headerHeight + 3;
    const drawAboveChip = aboveSummary !== null && aboveChipTop + chipHeight <= height - 4;
    if (drawAboveChip) {
      const chipTextW = Math.min(maxChipWidth - 12, context.measureText(aboveSummary.text).width);
      const chipW = Math.min(maxChipWidth, Math.ceil(chipTextW) + 12);
      const chipX = Math.max(6, right - 6 - chipW);
      drawPill(
        chipX,
        aboveChipTop,
        chipW,
        chipHeight,
        aboveSummary.accent,
        aboveSummary.text,
        aboveSummary.accent,
        Math.max(1, chipW - 10),
      );
    }

    const belowSummary = buildOffscreenSummary(belowLevels, '↓', Math.max(24, maxChipWidth - 12));
    const belowChipTop = height - chipHeight - 4;
    const drawBelowChip =
      belowSummary !== null &&
      belowChipTop >= (drawAboveChip ? aboveChipTop + chipHeight + 3 : headerTop + headerHeight + 3);
    if (drawBelowChip) {
      const chipTextW = Math.min(maxChipWidth - 12, context.measureText(belowSummary.text).width);
      const chipW = Math.min(maxChipWidth, Math.ceil(chipTextW) + 12);
      const chipX = Math.max(6, right - 6 - chipW);
      drawPill(
        chipX,
        belowChipTop,
        chipW,
        chipHeight,
        belowSummary.accent,
        belowSummary.text,
        belowSummary.accent,
        Math.max(1, chipW - 10),
      );
    }

    // 5. Etiquetas limpias solo para niveles visibles, apiladas sin solapamiento dentro del corredor.
    const pillHeight = 14;
    const spacing = 15;
    const firstBaseline = (drawAboveChip ? aboveChipTop + chipHeight : headerTop + headerHeight) + 13;
    const lastBaseline = drawBelowChip ? belowChipTop - 6 : height - 6;
    const capacity = lastBaseline >= firstBaseline
      ? Math.floor((lastBaseline - firstBaseline) / spacing) + 1
      : 0;
    const selectedVisible = [...visibleLevels]
      .sort((a, b) => (V22_LABEL_PRIORITY[a.label] ?? 99) - (V22_LABEL_PRIORITY[b.label] ?? 99))
      .slice(0, capacity)
      .sort((a, b) => a.y - b.y);

    let minBaseline = firstBaseline;
    selectedVisible.forEach((level, index) => {
      const maxBaseline = lastBaseline - (selectedVisible.length - index - 1) * spacing;
      const baseline = Math.min(maxBaseline, Math.max(minBaseline, level.y + 3));
      minBaseline = baseline + spacing;
      const maxPillWidth = Math.max(40, right - 6 - zoneLeft);
      const labelText = fitText(
        level.kind === 'barrier' ? [level.text, level.shortText] : [level.text],
        Math.max(24, maxPillWidth - 10),
      );
      const textW = Math.min(maxPillWidth - 10, context.measureText(labelText).width);
      const pillW = Math.min(maxPillWidth, Math.ceil(textW) + 10);
      const pillX = Math.max(6, Math.min(zoneLeft, right - 6 - pillW));
      drawPill(
        pillX,
        baseline - 10,
        pillW,
        pillHeight,
        level.color,
        labelText,
        level.color,
        Math.max(1, pillW - 10),
      );
    });

    context.restore();
  });
}

export type ExecutionOverlayLevelKind =
  | 'SHORT_STRIKE'
  | 'LONG_STRIKE'
  | 'BREAKEVEN'
  | 'OCO_TP'
  | 'OCO_SL'
  | 'SPOT_TRIGGER';

export interface ExecutionChartOverlayLevel {
  readonly id: string;
  readonly price: number;
  readonly kind: ExecutionOverlayLevelKind;
  readonly label: string;
  readonly sigmaDistance?: number | null;
}

export interface ExecutionChartOverlay {
  readonly enabled: boolean;
  readonly ticker: string;
  readonly levels: readonly ExecutionChartOverlayLevel[];
}

function executionLevelStyle(kind: ExecutionOverlayLevelKind): {
  readonly color: string;
  readonly dash: number[];
  readonly lineWidth: number;
} {
  switch (kind) {
    case 'SHORT_STRIKE':
      return { color: '#F43F5E', dash: [6, 3], lineWidth: 1.4 };
    case 'LONG_STRIKE':
      return { color: '#38BDF8', dash: [3, 3], lineWidth: 1.2 };
    case 'BREAKEVEN':
      return { color: '#F59E0B', dash: [2, 4], lineWidth: 1.2 };
    case 'OCO_TP':
      return { color: '#10B981', dash: [5, 3], lineWidth: 1.2 };
    case 'OCO_SL':
      return { color: '#EF4444', dash: [5, 3], lineWidth: 1.2 };
    case 'SPOT_TRIGGER':
      return { color: '#C084FC', dash: [], lineWidth: 1.4 };
  }
}

function drawExecutionOverlay(
  target: Parameters<IPrimitivePaneRenderer['draw']>[0],
  series: SeriesAttachedParameter<Time, SeriesType>['series'],
  overlay: ExecutionChartOverlay,
): void {
  if (!overlay.enabled || overlay.levels.length === 0) return;
  target.useMediaCoordinateSpace(({ context, mediaSize: { width, height } }) => {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 48 || height < 24) return;
    context.save();
    context.font = "9.5px 'Geist Mono', ui-monospace, SFMono-Regular, monospace";
    const lineLeft = Math.round(width * 0.62);
    const lineRight = Math.max(lineLeft + 16, width - 8);
    const placedY: number[] = [];

    for (const lvl of overlay.levels) {
      if (!Number.isFinite(lvl.price) || lvl.price <= 0) continue;
      const y = series.priceToCoordinate(lvl.price);
      if (y === null || !Number.isFinite(y) || y < 6 || y > height - 6) continue;
      const style = executionLevelStyle(lvl.kind);
      context.strokeStyle = style.color;
      context.lineWidth = style.lineWidth;
      context.globalAlpha = 0.85;
      context.setLineDash(style.dash);
      context.beginPath();
      context.moveTo(lineLeft, y);
      context.lineTo(lineRight, y);
      context.stroke();

      let labelY = y - 3;
      for (const prevY of placedY) {
        if (Math.abs(labelY - prevY) < 12) {
          labelY = prevY + 12;
        }
      }
      if (labelY >= 10 && labelY <= height - 4) {
        placedY.push(labelY);
        const textW = context.measureText(lvl.label).width;
        const boxW = Math.min(width - 16, Math.ceil(textW) + 10);
        const boxX = Math.max(8, lineLeft - boxW - 6);
        context.setLineDash([]);
        context.globalAlpha = 0.88;
        context.fillStyle = '#090D16';
        context.fillRect(boxX, labelY - 10, boxW, 13);
        context.strokeStyle = style.color;
        context.lineWidth = 0.8;
        context.strokeRect(boxX + 0.5, labelY - 9.5, boxW - 1, 12);
        context.fillStyle = style.color;
        context.fillText(lvl.label, boxX + 5, labelY);
      }
    }
    context.restore();
  });
}

export interface PanoramicBandsDrawState {
  readonly nakedPocs?: readonly { readonly time: number; readonly price: number }[];
  readonly enabled: boolean;
  readonly tickSize: number | null;
  readonly hvnZones: readonly VolumeProfileNodeZoneDto[];
  readonly lvnZones: readonly VolumeProfileNodeZoneDto[];
  readonly triggersEnabled?: boolean;
  readonly triggerZones?: readonly IntradayTriggerZoneDto[];
  readonly sweepMarkers?: readonly LiquiditySweepEventDto[];
  readonly v22Overlay?: V22ChartOverlay | null;
  readonly executionOverlay?: ExecutionChartOverlay | null;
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
    const nextExecutionOverlay =
      next.executionOverlay === undefined ? this.state.executionOverlay ?? null : next.executionOverlay;
    if (
      this.state.enabled === next.enabled &&
      this.state.nakedPocs === next.nakedPocs &&
      this.state.tickSize === next.tickSize &&
      this.state.hvnZones === next.hvnZones &&
      this.state.lvnZones === next.lvnZones &&
      (this.state.triggersEnabled ?? false) === nextTriggersEnabled &&
      (this.state.triggerZones ?? []) === nextTriggerZones &&
      (this.state.sweepMarkers ?? []) === nextSweeps &&
      (this.state.v22Overlay ?? null) === nextV22Overlay &&
      (this.state.executionOverlay ?? null) === nextExecutionOverlay
    ) {
      return;
    }
    this.state = {
      ...next,
      triggersEnabled: nextTriggersEnabled,
      triggerZones: nextTriggerZones,
      sweepMarkers: nextSweeps,
      v22Overlay: nextV22Overlay,
      executionOverlay: nextExecutionOverlay,
    };
    this.cachedSignature = '';
    this.param?.requestUpdate();
  }

  public patchState(partial: Partial<PanoramicBandsDrawState>): void {
    this.setState({
      enabled: partial.enabled ?? this.state.enabled,
      nakedPocs: partial.nakedPocs ?? this.state.nakedPocs ?? [],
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
      executionOverlay:
        partial.executionOverlay === undefined
          ? this.state.executionOverlay ?? null
          : partial.executionOverlay,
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
      executionOverlay = null,
    } = this.state;
    const hasBands = enabled && (hvnZones.length > 0 || lvnZones.length > 0);
    const hasTriggers = triggersEnabled && (triggerZones.length > 0 || sweepMarkers.length > 0);
    const hasExecution = executionOverlay !== null && executionOverlay.enabled && executionOverlay.levels.length > 0;
    const pocs = this.state.nakedPocs ?? [];
    if (param === null || (!hasBands && !hasTriggers && v22Overlay === null && !hasExecution && !pocs.length)) {
      if (this.cachedViews.length > 0) {
        this.cachedViews = [];
        this.cachedSignature = '';
      }
      return this.cachedViews;
    }

    const v22Sig =
      v22Overlay === null
        ? 'none'
        : `${String(v22Overlay.horizon)}|${v22Overlay.regime}|${v22Overlay.status}|${String(v22Overlay.barrierPrice)}|${String(v22Overlay.pTouch)}|${String(v22Overlay.annualizedVol)}|${String(v22Overlay.horizonSigma)}|${v22Overlay.quantiles.map(q => String(q.price)).join(',')}`;
    const execSig = !hasExecution
      ? 'exec:none'
      : `${executionOverlay.ticker}:${executionOverlay.levels.map(l => `${l.id}@${l.price}:${l.label}`).join(',')}`;
    const pocSig = `${String(pocs.length)}:${pocs.map(p => `${String(p.time)}@${String(p.price)}`).join(',')}`;
    const sig = `${pocSig}|${String(hasBands)}|${String(tickSize)}|${String(hvnZones.length)}|${String(lvnZones.length)}|${String(hasTriggers)}|${String(triggerZones.length)}|${String(sweepMarkers.length)}|${v22Sig}|${execSig}`;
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

          if (pocs.length) {
            const scale = chart.timeScale();
            context.save();
            context.strokeStyle = '#F5B544';
            context.setLineDash([2, 3]);
            context.lineWidth = 1;
            context.font = '10px monospace';
            context.fillStyle = '#F5B544';
            context.textAlign = 'left';
            for (const poc of pocs) {
              if (!Number.isFinite(poc.price) || !Number.isFinite(poc.time)) continue;
              const y = series.priceToCoordinate(poc.price);
              if (y === null || !Number.isFinite(y) || y < 0 || y > height) continue;
              const x = scale.timeToCoordinate(poc.time as UTCTimestamp);
              if (x === null) {
                const lastVisibleBarTime = scale.getVisibleRange()?.to;
                if (typeof lastVisibleBarTime !== 'number' || !Number.isFinite(lastVisibleBarTime) ||
                    poc.time > lastVisibleBarTime) continue;
              } else if (!Number.isFinite(x) || x >= width) continue;
              const startX = x === null ? 0 : Math.max(0, x);
              context.beginPath();
              context.moveTo(startX, y);
              context.lineTo(width, y);
              context.stroke();
              if (width - startX >= 90 && height >= 24) {
                context.fillText(`nPOC · ${poc.price.toFixed(2)}`, startX + 5, y < 14 ? y + 12 : y - 3);
              }
            }
            context.restore();
          }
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
        if (this.state.executionOverlay) {
          drawExecutionOverlay(target, param.series, this.state.executionOverlay);
        }
      },
    };

    this.cachedViews = [{ renderer: () => renderer }];
    this.cachedSignature = sig;
    return this.cachedViews;
  }
}
