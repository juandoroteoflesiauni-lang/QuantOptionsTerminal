import { ColorType, type IChartApi, type ISeriesApi } from 'lightweight-charts';

/** Resolve CSS colors for the Canvas renderer without recreating chart series on theme changes. */
export function connectChartTheme(
  chart: IChartApi,
  element: HTMLElement,
  candles?: ISeriesApi<'Candlestick'>,
): () => void {
  const applyTheme = () => {
    const style = getComputedStyle(element);
    const token = (name: string) => style.getPropertyValue('--qot-' + name).trim();
    const background = token('bg');
    const muted = token('muted');
    const grid = token('grid');
    const line = token('line');
    const raised = token('raised');
    const up = token('price-up');
    const down = token('price-down');
    chart.applyOptions({
      layout: {
        background: { type: ColorType.Solid, color: background },
        textColor: muted,
        fontFamily: token('font-data'),
      },
      grid: { vertLines: { color: token('grid-vertical') }, horzLines: { color: grid } },
      crosshair: {
        vertLine: { color: muted, labelBackgroundColor: raised },
        horzLine: { color: muted, labelBackgroundColor: raised },
      },
      localization: { locale: 'es-AR' },
      leftPriceScale: { borderColor: line },
      rightPriceScale: { borderColor: line },
      timeScale: { borderColor: line },
    });
    if (candles) {
      candles.applyOptions({
        upColor: up, downColor: down, borderUpColor: up, borderDownColor: down, wickUpColor: up, wickDownColor: down,
      });
    }
  };
  applyTheme();
  const observer = new MutationObserver(applyTheme);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
}
