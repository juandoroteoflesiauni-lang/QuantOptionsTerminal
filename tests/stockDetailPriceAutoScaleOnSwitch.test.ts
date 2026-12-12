import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import {
  computeInitialVisibleLogicalRange,
  resolveChartFitKey,
  resolveChartViewportTransition,
} from '../src/core/stockDetailChartNavigation.js';

interface ExtractedEffect {
  readonly callbackJs: string;
  readonly deps: readonly string[];
}

function extractUseEffect(source: string, fileName: string, marker: string): ExtractedEffect {
  const ast = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let found: ExtractedEffect | undefined;

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect') {
      const callbackArg = node.arguments[0];
      const depsArg = node.arguments[1];
      if (callbackArg !== undefined && callbackArg.getText(ast).includes(marker)) {
        if (found !== undefined) {
          throw new Error(`Ambiguous useEffect marker "${marker}" in ${fileName}`);
        }
        const deps =
          depsArg !== undefined && ts.isArrayLiteralExpression(depsArg)
            ? depsArg.elements.map((el) => el.getText(ast))
            : [];
        found = {
          callbackJs: ts.transpileModule(`(${callbackArg.getText(ast)})`, {
            compilerOptions: { target: ts.ScriptTarget.ES2023 },
          }).outputText,
          deps,
        };
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(ast);
  if (found === undefined) {
    throw new Error(`Expected useEffect matching "${marker}" in ${fileName}`);
  }
  return found;
}

describe('Chart Y-axis autoScale on symbol, market, and timeframe changes', () => {
  const stockDetailSrc = readFileSync('web/src/components/StockDetailView.tsx', 'utf8');
  const lowerPaneSrc = readFileSync('web/src/components/stock-detail/SyncedLowerPaneChart.tsx', 'utf8');

  it('re-enables right priceScale autoScale on symbol switch (GLD $350 -> NVDA $126) while keeping manual Y zoom across live updates', () => {
    const autoScaleEffect = extractUseEffect(
      stockDetailSrc,
      'StockDetailView.tsx',
      "priceScale('right').applyOptions({ autoScale: true })",
    );
    const hydrationEffect = extractUseEffect(
      stockDetailSrc,
      'StockDetailView.tsx',
      'const nextKey = resolveChartFitKey',
    );

    expect(autoScaleEffect.deps).toEqual(['ticker', 'timeframe', 'bundle.barsAvailable']);

    let rightAutoScale = true;
    let lockedYRange: { min: number; max: number } = { min: 0, max: 0 };
    const callOrder: string[] = [];

    const mockChart = {
      priceScale: (id: string) => ({
        applyOptions: (opts: { readonly autoScale?: boolean }) => {
          if (id === 'right' && opts.autoScale !== undefined) {
            rightAutoScale = opts.autoScale;
            callOrder.push(`autoScale:${String(opts.autoScale)}`);
          }
        },
      }),
      timeScale: () => ({
        setVisibleLogicalRange: (range: { readonly from: number; readonly to: number }) => {
          callOrder.push(`logicalRange:${String(range.from)}-${String(range.to)}`);
        },
      }),
    };

    const setCandles = (bars: readonly { readonly low: number; readonly high: number }[]) => {
      callOrder.push(`setData:${String(bars.length)}`);
      if (rightAutoScale && bars.length > 0) {
        lockedYRange = {
          min: Math.min(...bars.map((b) => b.low)),
          max: Math.max(...bars.map((b) => b.high)),
        };
      }
    };

    const ctx: Record<string, unknown> = {
      chartRef: { current: mockChart },
      candleRef: { current: { setData: setCandles } },
      ticker: 'US:GLD',
      timeframe: '1D',
      bundle: {
        barsAvailable: true,
        bars: [],
        ema9: [],
        ema21: [],
        ema50: [],
        ema200: [],
        sessionVwap: [],
        autoAvwapLines: [],
        isAutoAvwapMode: false,
      },
      market: 'US',
      maPreset: { fastType: 'EMA', slowType: 'EMA' },
      lastFitStateRef: { current: { key: null, barCount: 0, firstBarTime: null, lastBarTime: null } },
      initialViewportKeyRef: { current: null },
      lastRenderedBarsRef: { current: [] },
      formingBarRef: { current: null },
      emaBaseBeforeFormingRef: { current: {} },
      emaEndOfFormingRef: { current: {} },
      emaRefs: { current: [] },
      vwapRef: { current: null },
      avwapRefs: { current: {} },
      computeInitialVisibleLogicalRange,
      resolveChartFitKey,
      resolveChartViewportTransition,
    };

    const runAutoScale = runInNewContext(autoScaleEffect.callbackJs, ctx) as () => void;
    const runHydration = runInNewContext(hydrationEffect.callbackJs, ctx) as () => void;

    let prevAutoScaleDeps: readonly unknown[] | null = null;
    const render = (next: {
      readonly ticker: string;
      readonly timeframe: string;
      readonly bars: readonly { readonly time: number; readonly open: number; readonly high: number; readonly low: number; readonly close: number; readonly volume: number }[];
    }): void => {
      ctx['ticker'] = next.ticker;
      ctx['timeframe'] = next.timeframe;
      const barsAvailable = next.bars.length > 0;
      ctx['bundle'] = {
        ...(ctx['bundle'] as Record<string, unknown>),
        barsAvailable,
        bars: next.bars,
      };
      const deps = [next.ticker, next.timeframe, barsAvailable];
      if (prevAutoScaleDeps === null || deps.some((d, i) => !Object.is(d, prevAutoScaleDeps?.[i]))) {
        runAutoScale();
        prevAutoScaleDeps = deps;
      }
      runHydration();
    };

    const makeSeries = (count: number, price: number, startTime = 1_700_000_000) =>
      Array.from({ length: count }, (_, i) => ({
        time: startTime + i * 86_400,
        open: price,
        high: price + 2,
        low: price - 2,
        close: price,
        volume: 1_000,
      }));

    // 1. Load GLD around $350, then user drags the price axis (disabling autoScale).
    render({ ticker: 'US:GLD', timeframe: '1D', bars: makeSeries(20, 350) });
    expect(lockedYRange).toEqual({ min: 348, max: 352 });
    rightAutoScale = false;
    lockedYRange = { min: 340, max: 360 };

    // Live updates on the same asset/timeframe must NOT override the user's manual Y-axis zoom.
    render({ ticker: 'US:GLD', timeframe: '1D', bars: makeSeries(21, 351) });
    expect(rightAutoScale).toBe(false);
    expect(lockedYRange).toEqual({ min: 340, max: 360 });

    // 2. Switch GLD ($350) -> uncached NVDA (empty loading state first, then $126 arrives).
    callOrder.length = 0;
    render({ ticker: 'US:NVDA', timeframe: '1D', bars: [] });
    expect(rightAutoScale).toBe(true);
    expect(ctx['initialViewportKeyRef']).toEqual({ current: null });

    // Simulate the user even nudging empty scale before NVDA payload returns; arrival re-enables autoScale.
    rightAutoScale = false;
    render({ ticker: 'US:NVDA', timeframe: '1D', bars: makeSeries(20, 126, 1_700_100_000) });
    expect(rightAutoScale).toBe(true);
    expect(lockedYRange).toEqual({ min: 124, max: 128 });
    expect(callOrder.indexOf('autoScale:true')).toBeLessThan(callOrder.indexOf('setData:20'));

    // 3. Cached switch back NVDA ($126, manually zoomed) -> GLD ($350 already cached so barsAvailable stays true).
    rightAutoScale = false;
    lockedYRange = { min: 120, max: 130 };
    callOrder.length = 0;
    render({ ticker: 'US:GLD', timeframe: '1D', bars: makeSeries(20, 350) });
    expect(rightAutoScale).toBe(true);
    expect(lockedYRange).toEqual({ min: 348, max: 352 });
    expect(callOrder[0]).toBe('autoScale:true');

    // 4. Timeframe switch & cross-market switch (US:GGAL USD -> AR:GGAL ARS).
    rightAutoScale = false;
    render({ ticker: 'US:GLD', timeframe: '5m', bars: makeSeries(20, 350, 1_700_200_000) });
    expect(rightAutoScale).toBe(true);

    rightAutoScale = false;
    render({ ticker: 'AR:GGAL', timeframe: '5m', bars: makeSeries(20, 8_200, 1_700_200_000) });
    expect(rightAutoScale).toBe(true);
    expect(lockedYRange).toEqual({ min: 8_198, max: 8_202 });
  });

  it('SyncedLowerPaneChart resets right priceScale autoScale on ticker, timeframe, mode, and hydration transitions', () => {
    const lowerAutoScaleEffect = extractUseEffect(
      lowerPaneSrc,
      'SyncedLowerPaneChart.tsx',
      "priceScale('right').applyOptions({ autoScale: true })",
    );
    expect(lowerAutoScaleEffect.deps).toEqual(['ticker', 'timeframe', 'mode', 'bundle.barsAvailable']);

    const applyOptions = vi.fn<(id: string, opts: unknown) => void>();
    const ctx = {
      chartRef: {
        current: {
          priceScale: (id: string) => ({
            applyOptions: (opts: unknown): void => {
              applyOptions(id, opts);
            },
          }),
        },
      },
    };
    const runEffect = runInNewContext(lowerAutoScaleEffect.callbackJs, ctx) as () => void;
    runEffect();
    expect(applyOptions).toHaveBeenCalledTimes(1);
    expect(applyOptions).toHaveBeenCalledWith('right', { autoScale: true });
  });

  it('verifies Lightweight Charts honors autoScale:true by clearing the early-return guard in recalculatePriceRange', () => {
    const lwc = readFileSync('web/node_modules/lightweight-charts/dist/lightweight-charts.development.mjs', 'utf8');
    expect(lwc.includes('if (this._internal_isCustomPriceRange() && !this._internal_isAutoScale()) {')).toBe(true);
    expect(lwc.includes('priceScale._internal_recalculatePriceRange(visibleBars);')).toBe(true);
  });
});
