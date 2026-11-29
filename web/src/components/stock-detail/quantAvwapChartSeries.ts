import {
  LineSeries,
  LineStyle,
  LineType,
  type IChartApi,
  type ISeriesApi,
  type UTCTimestamp,
} from 'lightweight-charts';
import {
  resolveInstitutionalBarPrice,
  type AvwapTimeframe,
  type WelfordState,
} from '../../../../src/core/avwap/index';
import {
  RTH_END_MINUTES,
  RTH_START_MINUTES,
  getMarketParts,
} from '../../../../src/core/sessions';
import { updateWelford } from '../../../../src/core/welford';
import {
  VISUAL_RTH_SESSION_MINUTES,
  computeSmoothVisualHybridBands,
  getIntradayTfMinutes,
  type AvwapAnchorViewItem,
} from './avwapContextViewModel';

export type QuantBandSlotKey =
  | 'upper1'
  | 'lower1'
  | 'upper2'
  | 'lower2'
  | 'upper2_5'
  | 'lower2_5';

export const QUANT_INSTITUTIONAL_CURVE_SLOTS = 4;

export const QUANT_BAND_SLOT_KEYS: readonly QuantBandSlotKey[] = [
  'upper1',
  'lower1',
  'upper2',
  'lower2',
  'upper2_5',
  'lower2_5',
];

export interface QuantAvwapLinePoint {
  readonly time: UTCTimestamp;
  readonly value: number;
}

export interface QuantAvwapCurveRenderItem {
  readonly anchor: AvwapAnchorViewItem;
  readonly lineData: readonly QuantAvwapLinePoint[];
  readonly effectiveAnchorTimeSec: number | null;
  readonly inWindowStart: boolean;
  readonly stateBeforeLastBar: WelfordState | null;
  readonly stateAtLastBar: WelfordState | null;
  readonly lastBarTimeSec: number | null;
  readonly lastElapsedTradingDays: number;
  readonly isIntraday: boolean;
  readonly timeframe: AvwapTimeframe;
  readonly orIvXern20dDec: number | null;
  readonly bandsData: Readonly<Record<QuantBandSlotKey, readonly QuantAvwapLinePoint[]>>;
}

export const EMPTY_QUANT_AVWAP_CURVES: readonly QuantAvwapCurveRenderItem[] = [];
export const EMPTY_QUANT_CURVE_ENABLED: Readonly<Record<string, boolean>> = {};

export interface QuantAvwapChartSlots {
  readonly curves: readonly ISeriesApi<'Line'>[];
  readonly bands: Readonly<Record<QuantBandSlotKey, ISeriesApi<'Line'>>>;
}

export function createQuantAvwapChartSlots(chart: IChartApi): QuantAvwapChartSlots {
  const curves: ISeriesApi<'Line'>[] = [];
  for (let i = 0; i < QUANT_INSTITUTIONAL_CURVE_SLOTS; i += 1) {
    curves.push(
      chart.addSeries(LineSeries, {
        autoscaleInfoProvider: () => null,
        color: '#38BDF8',
        lineWidth: 2,
        lineStyle: LineStyle.Solid,
        lineType: LineType.Curved,
        visible: false,
        priceLineVisible: false,
        lastValueVisible: false,
      }),
    );
  }
  const bands: Record<QuantBandSlotKey, ISeriesApi<'Line'>> = {
    upper1: chart.addSeries(LineSeries, {
      autoscaleInfoProvider: () => null,
      color: 'rgba(56, 189, 248, 0.22)',
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      lineType: LineType.Curved,
      visible: false,
      priceLineVisible: false,
      lastValueVisible: false,
    }),
    lower1: chart.addSeries(LineSeries, {
      autoscaleInfoProvider: () => null,
      color: 'rgba(56, 189, 248, 0.22)',
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      lineType: LineType.Curved,
      visible: false,
      priceLineVisible: false,
      lastValueVisible: false,
    }),
    upper2: chart.addSeries(LineSeries, {
      autoscaleInfoProvider: () => null,
      color: 'rgba(56, 189, 248, 0.46)',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      lineType: LineType.Curved,
      visible: false,
      priceLineVisible: false,
      lastValueVisible: false,
    }),
    lower2: chart.addSeries(LineSeries, {
      autoscaleInfoProvider: () => null,
      color: 'rgba(56, 189, 248, 0.46)',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      lineType: LineType.Curved,
      visible: false,
      priceLineVisible: false,
      lastValueVisible: false,
    }),
    upper2_5: chart.addSeries(LineSeries, {
      autoscaleInfoProvider: () => null,
      color: 'rgba(245, 158, 11, 0.70)',
      lineWidth: 1,
      lineStyle: LineStyle.SparseDotted,
      lineType: LineType.Curved,
      visible: false,
      priceLineVisible: false,
      lastValueVisible: false,
    }),
    lower2_5: chart.addSeries(LineSeries, {
      autoscaleInfoProvider: () => null,
      color: 'rgba(245, 158, 11, 0.70)',
      lineWidth: 1,
      lineStyle: LineStyle.SparseDotted,
      lineType: LineType.Curved,
      visible: false,
      priceLineVisible: false,
      lastValueVisible: false,
    }),
  };
  return { curves, bands };
}

export function clearQuantAvwapChartSlots(slots: QuantAvwapChartSlots): void {
  for (const s of slots.curves) {
    s.applyOptions({ visible: false });
    s.setData([]);
  }
  for (const key of QUANT_BAND_SLOT_KEYS) {
    const bs = slots.bands[key];
    bs.applyOptions({ visible: false });
    bs.setData([]);
  }
}

export function syncQuantAvwapChartSlots(params: {
  readonly slots: QuantAvwapChartSlots;
  readonly isQuantAvwapMode: boolean;
  readonly barsAvailable: boolean;
  readonly overlayVisible: boolean;
  readonly curves: readonly QuantAvwapCurveRenderItem[];
  readonly focusedAnchorId: string | null;
  readonly bandsVisible: boolean;
  readonly curveEnabled: Readonly<Record<string, boolean>>;
}): void {
  const {
    slots,
    isQuantAvwapMode,
    barsAvailable,
    overlayVisible,
    curves,
    focusedAnchorId,
    bandsVisible,
    curveEnabled,
  } = params;

  if (!isQuantAvwapMode || !barsAvailable) {
    clearQuantAvwapChartSlots(slots);
    return;
  }

  const effectiveFocusedId = focusedAnchorId ?? curves[0]?.anchor.anchorId ?? null;

  for (let i = 0; i < slots.curves.length; i += 1) {
    const slot = slots.curves[i];
    if (slot === undefined) continue;
    const item = curves[i];
    if (item === undefined) {
      slot.applyOptions({ visible: false });
      slot.setData([]);
      continue;
    }
    const isDecaying = item.anchor.lifecycleState === 'DECAYING';
    const isFocused = item.anchor.anchorId === effectiveFocusedId;
    const mappedLineStyle = isDecaying
      ? LineStyle.Dotted
      : item.anchor.style.lineStyle === 'DASHED'
        ? LineStyle.Dashed
        : LineStyle.Solid;
    const lineWidth = isDecaying
      ? 1
      : isFocused || item.anchor.lifecycleState === 'ACTIVE_PRIMARY' || item.anchor.lifecycleState === 'PINCH_PAIR'
        ? 2
        : 1;
    const resolvedColor = isFocused && !isDecaying ? item.anchor.style.color : item.anchor.style.rgbaColor;
    const itemVisible = overlayVisible && curveEnabled[item.anchor.anchorId] !== false;
    slot.applyOptions({
      color: resolvedColor,
      lineWidth,
      lineStyle: mappedLineStyle,
      lineType: LineType.Curved,
      visible: itemVisible,
    });
    slot.setData([...item.lineData]);
  }

  const focusedCurve =
    curves.find((c) => c.anchor.anchorId === effectiveFocusedId) ?? curves[0] ?? null;
  const focusedEnabled =
    focusedCurve !== null && curveEnabled[focusedCurve.anchor.anchorId] !== false;
  const showBands = overlayVisible && bandsVisible && focusedEnabled;
  for (const key of QUANT_BAND_SLOT_KEYS) {
    const bs = slots.bands[key];
    if (focusedCurve === null || !showBands) {
      bs.applyOptions({ visible: false });
      bs.setData([]);
      continue;
    }
    bs.applyOptions({ lineType: LineType.Curved, visible: true });
    bs.setData([...focusedCurve.bandsData[key]]);
  }
}

export function paintQuantAvwapLiveBar(params: {
  readonly slots: QuantAvwapChartSlots | null;
  readonly enabled: boolean;
  readonly overlayVisible: boolean;
  readonly bandsVisible: boolean;
  readonly focusedAnchorId: string | null;
  readonly curves: readonly QuantAvwapCurveRenderItem[];
  readonly curveEnabledMap: Readonly<Record<string, boolean>>;
  readonly bar: {
    readonly timeSec: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly volume: number;
  };
}): void {
  const {
    slots,
    enabled,
    overlayVisible,
    bandsVisible,
    focusedAnchorId,
    curves,
    curveEnabledMap,
    bar,
  } = params;
  if (slots === null || !enabled || !overlayVisible || curves.length === 0 || !(bar.volume > 0)) {
    return;
  }
  const pxLive = resolveInstitutionalBarPrice({
    time: bar.timeSec,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
  });
  if (!Number.isFinite(pxLive) || pxLive <= 0) {
    return;
  }
  const effectiveFocusedId = focusedAnchorId ?? curves[0]?.anchor.anchorId ?? null;
  for (let qi = 0; qi < curves.length; qi += 1) {
    const qItem = curves[qi];
    if (qItem === undefined || curveEnabledMap[qItem.anchor.anchorId] === false) continue;

    if (qItem.isIntraday) {
      const tfMin = getIntradayTfMinutes(qItem.timeframe) ?? 1;
      const parts = getMarketParts(bar.timeSec, 'EQUITY');
      const overlapsRth =
        parts.weekday >= 1 &&
        parts.weekday <= 5 &&
        parts.minutesOfDay < RTH_END_MINUTES &&
        parts.minutesOfDay + tfMin > RTH_START_MINUTES;
      if (!overlapsRth) continue;
    }

    const baseW =
      qItem.lastBarTimeSec !== null && bar.timeSec === qItem.lastBarTimeSec
        ? qItem.stateBeforeLastBar
        : qItem.stateAtLastBar;
    if (baseW === null) continue;
    const liveStep = updateWelford(baseW, pxLive, bar.volume);
    if (!Number.isFinite(liveStep.output.vwap) || liveStep.output.vwap <= 0) continue;
    slots.curves[qi]?.update({
      time: bar.timeSec as UTCTimestamp,
      value: liveStep.output.vwap,
    });
    if (bandsVisible && qItem.anchor.anchorId === effectiveFocusedId) {
      let liveElapsed = qItem.lastElapsedTradingDays;
      if (qItem.isIntraday && qItem.lastBarTimeSec !== null && bar.timeSec > qItem.lastBarTimeSec) {
        const dtSec = Math.max(0, bar.timeSec - qItem.lastBarTimeSec);
        liveElapsed = Math.max(0, liveElapsed + Math.min(1, dtSec / (VISUAL_RTH_SESSION_MINUTES * 60)));
      }
      const liveBands = computeSmoothVisualHybridBands({
        avwapMu: liveStep.output.vwap,
        welfordSd: Number.isFinite(liveStep.output.stdDev) ? liveStep.output.stdDev : 0,
        orIvXern20dDec: qItem.orIvXern20dDec,
        elapsedTradingDays: liveElapsed,
        tau0: 2.0,
      });
      const pairs: readonly [QuantBandSlotKey, number][] = [
        ['upper1', liveBands.upper1],
        ['lower1', liveBands.lower1],
        ['upper2', liveBands.upper2],
        ['lower2', liveBands.lower2],
        ['upper2_5', liveBands.upper2_5],
        ['lower2_5', liveBands.lower2_5],
      ];
      for (const [bKey, bVal] of pairs) {
        if (Number.isFinite(bVal) && bVal > 0) {
          slots.bands[bKey].update({
            time: bar.timeSec as UTCTimestamp,
            value: bVal,
          });
        }
      }
    }
  }
}
