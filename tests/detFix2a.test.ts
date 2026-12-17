import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const viewPath = '../web/src/components/StockDetailView.tsx';
const { resolveVpWindowTag, resolveVpWindowTooltip } = await import(viewPath) as {
  resolveVpWindowTag: (levels: { vpCoverageStatus: string }, horizon: string, coverage: string) => string;
  resolveVpWindowTooltip: (levels: { vpMethodology: string; vpCoverageStatus: string; volumeProfileWindowBars: number | null },
    horizon: string, rthOnly: boolean) => { methodology: string; tag: string; tooltip: string };
};
const view = readFileSync('web/src/components/StockDetailView.tsx', 'utf8');
const panel = readFileSync('web/src/components/stock-detail/InstitutionalAvwapContextPanel.tsx', 'utf8');
const vm = readFileSync('web/src/components/stock-detail/avwapContextViewModel.ts', 'utf8');
const pane = readFileSync('web/src/components/stock-detail/SyncedLowerPaneChart.tsx', 'utf8');
const indicators = readFileSync('web/src/presentation/stockDetailIndicators.ts', 'utf8');

describe('DET-FIX-2a · Volume Profile', () => {
  it.each([
    ['OHLCV_UNIFORM_BIN', 'VP (OHLCV uniforme)'],
    ['OHLCV_TRIANGULAR_VW_HYBRID', 'VP (OHLCV híbrido)'],
  ] as const)('usa %s independientemente del horizonte', (vpMethodology, label) => {
    for (const horizon of ['1D', '5D', '20D', '252R']) {
      for (const rthOnly of [true, false]) {
        for (const [vpCoverageStatus, suffix] of [['COMPLETE', ''], ['PARTIAL', ' · parcial'], ['UNAVAILABLE', ' · n/d']] as const) {
          const daily = horizon === '252R';
          const volumeProfileWindowBars = vpCoverageStatus === 'UNAVAILABLE' ? null
            : daily ? vpCoverageStatus === 'PARTIAL' ? 120 : 252 : 1;
          const result = resolveVpWindowTooltip({ vpMethodology, vpCoverageStatus, volumeProfileWindowBars }, horizon, rthOnly);
          const windowLabel = daily && volumeProfileWindowBars ? volumeProfileWindowBars === 252 ? '1Y · 252R' : '120R' : horizon;
          expect(result.methodology).toBe(label);
          expect(result.tag).toBe(windowLabel + suffix);
          expect(result.tooltip).toContain(label + ' · ' + result.tag);
          expect(result.tooltip.split(' · ')).toContain(daily ? 'barras diarias 1D cerradas' : rthOnly ? 'RTH' : 'RTH+ETH');
          if (daily) expect(result.tooltip).not.toContain('RTH');
        }
      }
    }
  });

  it('conecta menú, POC, selector y referencia nPOC', () => {
    expect(view).toContain('{vpMethodLabel}');
    expect(view).toContain('const vpTag = resolveVpWindowTag(keyLevels, vpHorizon, useOverride ? override.coverageStatus : keyLevels.vpCoverageStatus)');
    expect(resolveVpWindowTag({ vpCoverageStatus: 'UNAVAILABLE' }, '5D', 'PARTIAL')).toBe('5D · parcial');
    expect(resolveVpWindowTag({ vpCoverageStatus: 'PARTIAL' }, '5D', 'COMPLETE')).toBe('5D');
    expect(view).toContain('252R se calcula sobre barras diarias 1D');
    expect(view).toContain('Referencia descriptiva: hasta 3 POC de sesión 5m RTH sin mitigar (sin señal operativa)');
  });
});

describe('DET-FIX-2a · referencias descriptivas', () => {
  it('distingue proximidad espacial, gamma teórica y bandas sin calibración', () => {
    expect(panel).toContain('Índice Espacial Estructural (0–100, No Calibrado)');
    expect(panel).toContain('Afinidad Soporte / Absorción (espacial)');
    expect(panel).toContain('Afinidad Ruptura / Expansión (espacial)');
    expect(panel).toContain('{vm.gammaBadge.detail}');
    for (const sign of ['negativa', 'positiva']) {
      expect(vm).toContain(`Gamma ${sign} teórica (modelo teórico, no calibrado)`);
    }
    expect(vm).toContain('Mayor proximidad espacial a niveles de soporte/absorción');
    expect(vm).toContain('Mayor proximidad espacial a niveles de ruptura/expansión');
    expect(vm).toContain('Proximidad espacial equilibrada');
    expect(vm).toContain('Banda teórica ±2.5σ (~p95 browniano, no calibrada)');
    expect(indicators).toContain('Familias con lectura positiva');
    expect(indicators).toContain('Índice espacial ruptura/rebote (no calibrado)');
    expect(indicators).toContain('Gamma negativa teórica');
  });

  it('identifica el proxy de CVD y evita lenguaje prescriptivo', () => {
    expect(pane).toContain('CVD (proxy CLV sobre velas del gráfico)');
    expect(view).toContain('Marcadores estructurales causales OHLCV sobre velas cerradas (Sweeps + FVG/IFVG · referencia descriptiva)');
    expect([view, vm, panel, indicators, pane].join('\n')).not.toMatch(
      /rebotes degradados|Extremo calibrado|Gatillos|amortiguación\/absorción favorecida|Riesgo de amplificación|Señales alcistas/i,
    );
  });
});
