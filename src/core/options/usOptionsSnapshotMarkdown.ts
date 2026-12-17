import { draftCash, forecastScale, ratio } from './usOptionsSnapshotAnalysis.js';
/**
 * Serializador determinista Markdown UTF-8.
 *
 * Reglas:
 * - Cero NaN, Infinity, undefined ni fallbacks silenciosos -> siempre `N/D`.
 * - Punto decimal `.` para parseo automático.
 * - `OI === 0` se imprime `0`; `OI === null/NaN` se imprime `N/D`.
 * - Cero truncado silencioso: mide bytes UTF-8 exactos e informa si excede 15 KB.
 * - Ejecuta `assertNoSecretsInExportText()` antes de devolver.
 */

import { renderInstitutionalAvwapContextMarkdown } from '../avwap/index.js';
import { assertNoSecretsInExportText } from './usOptionsIntelligenceExport.js';
import {
  PRECISION_POLICY,
  TARGET_MARKDOWN_BUDGET_BYTES,
  type FilteredUsOptionsSnapshotV1,
  type MarkdownRenderOutput,
  type SnapshotIntegrityReport,
  type UnifiedContractCalcResult,
} from './usOptionsIntelligenceExportTypes.js';

export function escapeMarkdownCell(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .replace(/`/g, "'");
}

function fmtNum(value: number, decimals: number, signed = false): string {
  if (!Number.isFinite(value)) return 'N/D';
  const normalized = Object.is(value, -0) ? 0 : value;
  const fixed = normalized.toFixed(decimals);
  if (signed && normalized > 0) return `+${fixed}`;
  return fixed;
}

function fmtPremium(value: number): string {
  if (!Number.isFinite(value)) return 'N/D';
  const dec =
    Math.abs(value) > 0 && Math.abs(value) < PRECISION_POLICY.lowPremiumThreshold
      ? PRECISION_POLICY.lowPremiumUsd
      : PRECISION_POLICY.optionPremiumUsd;
  return fmtNum(value, dec);
}

function fmtGamma(value: number): string {
  if (!Number.isFinite(value)) return 'N/D';
  const dec =
    Math.abs(value) > 0 && Math.abs(value) < PRECISION_POLICY.smallGammaThreshold
      ? PRECISION_POLICY.smallGamma
      : PRECISION_POLICY.gamma;
  return fmtNum(value, dec);
}

function fmtPct(value: number, signed = false): string {
  const s = fmtNum(value, PRECISION_POLICY.percent, signed);
  return s === 'N/D' ? 'N/D' : `${s}%`;
}

function fmtUsd(value: number, decimals: number = PRECISION_POLICY.spotAndLevelUsd, signed = false): string {
  const s = fmtNum(value, decimals, signed);
  return s === 'N/D' ? 'N/D' : `${s} USD`;
}

function fmtCountKnown(value: number, known: boolean): string {
  if (!known || !Number.isFinite(value)) return 'N/D';
  return String(Math.round(value));
}

function renderChainTableRows(rows: readonly UnifiedContractCalcResult[]): string[] {
  if (rows.length === 0) {
    return ['| Sin contratos elegibles |' + ' N/D |'.repeat(19)];
  }
  return rows.map((r) =>
    `| ${fmtNum(r.strike, 2)} | ${fmtPremium(r.bid)} | ${fmtPremium(r.ask)} | ${fmtPremium(r.mid)} | ${fmtPremium(r.spreadUsd)} | ${fmtPct(r.spreadPct)} | ${fmtNum(r.delta, PRECISION_POLICY.delta)} | ${fmtGamma(r.gamma)} | ${fmtNum(r.thetaDaily, PRECISION_POLICY.thetaDaily)} | ${fmtNum(r.vegaPer1Pct, PRECISION_POLICY.vegaPer1Pct)} | ${fmtPct(r.ivPct)} | ${fmtPremium(r.intrinsic)} | ${fmtPremium(r.timeValue)} | ${fmtCountKnown(r.volume, r.volumeKnown)} | ${fmtCountKnown(r.openInterest, r.openInterestKnown)} | ${fmtNum(r.gex, PRECISION_POLICY.exposureUsd, true)} | ${fmtPct(r.distanceSpotPct, true)} | ${fmtNum(r.vanna, 6)} | ${fmtNum(r.charm, 6)} | ${r.validBook ? "OK" : escapeMarkdownCell(r.bookInvalidReason ?? "N/D")} |`,
  );
}

export function renderUsOptionsSnapshotMarkdown(
  filtered: FilteredUsOptionsSnapshotV1,
  integrity: SnapshotIntegrityReport,
): MarkdownRenderOutput {
  const s = filtered.snapshot;
  const tech = s.technical;
  const fg = s.flowGlobal;
  const vol = s.volatility;
  const allWarnings = [
    ...integrity.blockingErrors.map((e) => `ERROR: ${e}`),
    ...integrity.clockSkewWarnings,
    ...integrity.warnings,
  ];

  const lines: string[] = [];

  lines.push(`# SNAPSHOT INSTITUCIONAL OPCIONES US — ${escapeMarkdownCell(s.meta.ticker)}`);
  lines.push('');
  lines.push(`- Snapshot ID: ${escapeMarkdownCell(s.snapshotId)}`);
  lines.push(`- Schema: ${s.schemaVersion}`);
  lines.push(`- Capturado: ${s.meta.capturedAt.artFormatted} / ${s.meta.capturedAt.etFormatted} (UTC: ${s.meta.capturedAt.isoUtc})`);
  lines.push(`- Sesión: ${s.meta.sessionRegime}`);
  lines.push(`- Perfil de cadena: ${s.profile?.chainFilter ?? filtered.swingChainFilter ?? 'DELTA_045_085'}`);
  lines.push(`- Vencimientos: ${s.meta.selectedExpirations.map((e) => {
    const m = s.metadataByExpiry[e];
    return m ? `${e} (${fmtNum(m.daysToExpiry, 0)} DTE)` : e;
  }).join(' | ')}`);
  lines.push(`- Evento en ventana: ${escapeMarkdownCell(s.meta.catalystWindow.badgeLabel)} (${escapeMarkdownCell(s.meta.catalystWindow.detailLabel)})`);
  lines.push(`- Calidad global: ${integrity.globalQuality}`);
  lines.push(`- Advertencias: ${allWarnings.length > 0 ? escapeMarkdownCell(allWarnings.join(' ; ')) : 'Ninguna'}`);
  lines.push('');

  // ## 1. Spot y estructura técnica
  lines.push('## 1. Spot y estructura técnica');
  lines.push('');
  lines.push(`- Spot: ${fmtUsd(tech.valuationSpot)} (valuationSpot anclado${Number.isFinite(tech.spotDriftPct) && Math.abs(tech.spotDriftPct) > 0.01 ? `; live al exportar: ${fmtUsd(tech.liveSpotAtCapture)}, drift ${fmtPct(tech.spotDriftPct, true)}` : ''}; moneda: USD)`);
  lines.push(`- Variación diaria: ${fmtUsd(tech.changeAbs, 2, true)} (${fmtPct(tech.changePct, true)})`);
  lines.push(`- Apertura / cierre previo: ${fmtUsd(tech.dayOpen)} / ${fmtUsd(tech.previousClose)}`);
  lines.push(`- Día H/L: ${fmtUsd(tech.dayHigh)} / ${fmtUsd(tech.dayLow)} (Rango: ${fmtUsd(tech.sessionRangeUsd)})`);
  lines.push(`- Bid / Ask Spot NBBO: ${Number.isFinite(tech.spotBid) && Number.isFinite(tech.spotAsk) ? `${fmtNum(tech.spotBid, 2)} / ${fmtNum(tech.spotAsk, 2)} USD (spread ${fmtPct(tech.spotSpreadPct)})` : 'N/D'}`);
  lines.push(`- ATR(14): ${fmtUsd(tech.atr14d)} (1D Wilder) | % ATR recorrido: ${fmtPct(tech.atrTravelledPct)} [fórmula: ${tech.atrTravelledFormula}]`);
  lines.push(`- EMAs / SMAs por timeframe: ${[
    ...tech.emas.map((e) => `EMA${String(e.period)}[${e.timeframe}]=${fmtUsd(e.value)} (${fmtPct(e.distanceSpotPct, true)})`),
    'EMA20=N/D (no implementado)',
    ...tech.smas.map((m) => `SMA${String(m.period)}[${m.timeframe}]=${fmtUsd(m.value)} (${fmtPct(m.distanceSpotPct, true)})`),
  ].join(' | ')}`);
  lines.push(`- Tendencia / Estructura MTF: 1D=${tech.mtfStructure.regime1d ?? 'N/D'} | 4H aligned=${tech.mtfStructure.aligned4h === null ? 'N/D' : String(tech.mtfStructure.aligned4h)} | Macro=${tech.mtfStructure.effectiveMacroRegime ?? 'N/D'} | Setup=${tech.mtfStructure.setupStatus ?? 'N/D'} | Sesgo=${tech.mtfStructure.directionalBias ?? 'N/D'} (${fmtNum(tech.mtfStructure.confluenceScore, 1)} pts)`);
  lines.push(`- VWAP Sesión (${tech.sessionVwap.timeframe}): ${tech.sessionVwap.supported ? `${fmtUsd(tech.sessionVwap.value)} (${fmtPct(tech.sessionVwap.distanceSpotPct, true)})` : 'N/D (no aplica al timeframe)'}`);
  lines.push(`- AVWAP Inicio Mes: ${tech.avwapMonthStart ? `${fmtUsd(tech.avwapMonthStart.value)} (${fmtPct(tech.avwapMonthStart.distanceSpotPct, true)}, ancla ${tech.avwapMonthStart.anchorDate ?? 'N/D'}, cobertura ${tech.avwapMonthStart.coverage})` : 'N/D'}`);
  lines.push(`- AVWAP SUP / RES / EVT: ${tech.autoAvwaps.length > 0 ? tech.autoAvwaps.map((a) => `${escapeMarkdownCell(a.label)}[${a.anchorDate ?? 'N/D'}]=${fmtUsd(a.value)} (${fmtPct(a.distanceSpotPct, true)})`).join(' | ') : 'N/D'}`);
  lines.push(`- POC / VAH / VAL (Perfil 1Y ${fmtNum(tech.volumeProfile1y.lookbackDays, 0)}R): POC=${fmtUsd(tech.volumeProfile1y.poc)} (${fmtPct(Number.isFinite(tech.volumeProfile1y.poc) ? ((tech.volumeProfile1y.poc - tech.valuationSpot) / tech.valuationSpot) * 100 : Number.NaN, true)}) | VAH=${fmtUsd(tech.volumeProfile1y.vah)} | VAL=${fmtUsd(tech.volumeProfile1y.val)} | Overnight ON_POC=${fmtUsd(tech.overnightProfile.onPoc)} / ON_VAH=${fmtUsd(tech.overnightProfile.onVah)} / ON_VAL=${fmtUsd(tech.overnightProfile.onVal)}`);
  lines.push(`- Naked POC próximos: ${tech.nakedPocs.length > 0 ? tech.nakedPocs.map((n) => `${n.sessionDate}=${fmtUsd(n.price)} (${fmtPct(n.distanceSpotPct, true)})`).join(' | ') : 'N/D'}`);
  lines.push(`- POC 1Y: ${fmtUsd(tech.volumeProfile1y.poc)} (${escapeMarkdownCell(tech.volumeProfile1y.methodology)})`);
  lines.push(`- HVN / LVN relevantes: HVN=[${tech.volumeProfile1y.hvnPrices.length > 0 ? tech.volumeProfile1y.hvnPrices.map((p) => fmtUsd(p)).join(', ') : 'N/D'}] | LVN=[${tech.volumeProfile1y.lvnPrices.length > 0 ? tech.volumeProfile1y.lvnPrices.map((p) => fmtUsd(p)).join(', ') : 'N/D'}]`);
  lines.push(`- PDH / PDL / PMH / PML: PDH=${fmtUsd(tech.keyLevels.pdh)} | PDL=${fmtUsd(tech.keyLevels.pdl)} | PMH=${fmtUsd(tech.keyLevels.pmh)} | PML=${fmtUsd(tech.keyLevels.pml)}`);
  lines.push(`- Opening Range (Initial Balance 09:30–10:30 ET): IBH=${fmtUsd(tech.keyLevels.ibh)} | IBL=${fmtUsd(tech.keyLevels.ibl)} | Ancho=${fmtUsd(tech.keyLevels.ibWidth)} | Clasificación=${escapeMarkdownCell(tech.keyLevels.ibClassification)} (ORB 5m/15m separado: N/D no implementado)`);
  lines.push(`- FVG / IFVG activos: FVG=[${tech.activeFvgs.length > 0 ? tech.activeFvgs.map((f) => `${f.type === 'BULLISH_FVG' ? 'Bull' : 'Bear'} ${fmtNum(f.gapLow, 2)}-${fmtNum(f.gapHigh, 2)} USD (CE ${fmtNum(f.consequentEncroachment, 2)}, ${fmtPct(f.distanceSpotPct, true)})`).join(' | ') : 'Ninguno activo'}] | IFVG: N/D (no implementado) | Liquidity Sweeps: N/D (no implementado)`);
  lines.push(`- CVD aproximado (CLV): ${fmtNum(tech.cvdApprox.value, 0, true)} acc. (${tech.cvdApprox.bias} · ${escapeMarkdownCell(tech.cvdApprox.label)})`);
  const avwapContextMd = renderInstitutionalAvwapContextMarkdown(tech.institutionalAvwapContext);
  if (avwapContextMd !== '') {
    lines.push('');
    lines.push(avwapContextMd);
  }
  lines.push('');

  const promoted = s.v22PromotedVolatility;
  if (promoted) {
    lines.push('### Volatilidad promovida v2-2', '',
      `- ${promoted.status} · ${promoted.reasonCode} · VRP v2 ${promoted.regimeLabel} · PIT ${promoted.vintageKey ?? 'N/D'}`);
    for (const h of [2, 5] as const) {
      const model = h === 2 ? promoted.h2 : promoted.h5;
      lines.push(`- H=${fmtNum(h, 0)}D · Vol anualizada ${fmtPct(forecastScale(model.value, 252))} · Sigma H ${fmtPct(forecastScale(model.value, h))} · Banda 90 % ${fmtUsd(model.uncertainty_band?.[0] ?? Number.NaN)} / ${fmtUsd(model.uncertainty_band?.[1] ?? Number.NaN)} · BGK_ZERO EOD P(touch +1σ) ${fmtPct((model.bgk_zero_eod_p_touch ?? Number.NaN) * 100)}`,
        `- ${model.model_version} · ${model.pit_lag_policy} · ${fmtNum(model.as_of_utc, 0)} UTC s · ${model.sample_quality_badge} · STALE ${String(model.staleness_flag)}`,
        '', '| GAUSS | Retorno log | Precio |', '|---:|---:|---:|');
      for (const q of model.gauss_quantiles) lines.push(`| ${fmtPct(q.probability * 100)} | ${fmtPct((q.log_return ?? Number.NaN) * 100)} | ${fmtUsd(q.price ?? Number.NaN)} |`);
      lines.push('');
    }
  }

  // ## 2. Flujo y régimen GEX
  lines.push('## 2. Flujo y régimen GEX');
  lines.push('');
  lines.push(`- Régimen (Global): ${fg.regimeLabel} (${fg.regime}) | Posición vs Zero Gamma: ${fg.spotVsZeroGamma} (${fmtPct(fg.distanceToZeroGammaPct, true)}) | Señal estructura: ${fg.creditStrategySignal}`);
  lines.push(`- GEX global (${fg.engineExpirationDates.length > 0 ? fg.engineExpirationDates.join(',') : 'universo'}): Net=${fmtNum(fg.netGex, 0, true)} USD/1% | Call=${fmtNum(fg.callGex, 0, true)} USD/1% | Put=${fmtNum(fg.putGex, 0, true)} USD/1% (modelo teórico dealers calls +1 / puts -1 sobre OI T-1; no inventario real observado)`);
  lines.push(`- Net DEX global ${fmtNum(fg.netDex, 2)} USD`);
  const agg = s.aggregate;
  if (agg) {
    lines.push('', '### Exposición agregada multi-vencimiento', '',
      `- Net GEX ${fmtNum(agg.netGex, 2)} · Call GEX ${fmtNum(agg.callGex, 2)} · Put GEX ${fmtNum(agg.putGex, 2)} · Net DEX ${fmtNum(agg.netDex, 2)} · Net VEX ${fmtNum(agg.netVex, 2)} · Net CEX ${fmtNum(agg.netCex, 2)}`,
      `- OI Call/Put ${fmtNum(agg.callOi, 0)} / ${fmtNum(agg.putOi, 0)} · P/C OI ${fmtNum(agg.pcOi, 4)} · Vol Call/Put ${fmtNum(agg.callVolume, 0)} / ${fmtNum(agg.putVolume, 0)} · P/C Vol ${fmtNum(agg.pcVolume, 4)}`,
      `- Call Wall ${fmtUsd(agg.callWall)} · Put Wall ${fmtUsd(agg.putWall)} · Max Pain combinado ${fmtUsd(agg.maxPain)}`, '',
      '| Strike | OI C | OI P | Vol C | Vol P | Call GEX | Put GEX | Net GEX | VEX | CEX |',
      '|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const r of agg.strikes) lines.push(`| ${[r.strike,r.callOi,r.putOi,r.callVolume,r.putVolume,r.callGex,r.putGex,r.netGex,r.vex,r.cex].map((n,i) => fmtNum(n,i > 0 && i < 5 ? 0 : 2)).join(' | ')} |`);
    lines.push('');
  }
  lines.push('### Desglose por vencimiento', '',
    '| Vto | OI Call | OI Put | Vol Call | Vol Put | Call GEX | Put GEX | Net DEX |',
    '|:---|---:|---:|---:|---:|---:|---:|---:|');
  for (const date of s.meta.selectedExpirations) {
    const f = filtered.flowByExpiry[date];
    if (f) lines.push(`| ${date} | ${[f.totalCallOi, f.totalPutOi, f.totalCallVolume, f.totalPutVolume,
      f.callGex, f.putGex, f.netDex].map((n,i) => fmtNum(n, i < 4 ? 0 : 2)).join(' | ')} |`);
  }
  lines.push('');
  lines.push(`- GEX por vencimiento seleccionado: ${s.meta.selectedExpirations.map((e) => {
    const fl = filtered.flowByExpiry[e];
    return `${e}: DEX=${fmtNum(fl?.netDex ?? Number.NaN, 2)} · Net=${fmtNum(fl?.netGex ?? Number.NaN, 0, true)} USD/1% (${fl?.regime ?? 'NO_DATA'})`;
  }).join(' | ')}`);
  lines.push(`- Net VEX (Global): ${fmtNum(fg.netVex, 0, true)} USD delta/1% IV | por vto: ${s.meta.selectedExpirations.map((e) => `${e}=${fmtNum(filtered.flowByExpiry[e]?.netVex ?? Number.NaN, 0, true)}`).join(' | ')}`);
  lines.push(`- Net CEX (Global): ${fmtNum(fg.netCex, 0, true)} USD delta/día | por vto: ${s.meta.selectedExpirations.map((e) => `${e}=${fmtNum(filtered.flowByExpiry[e]?.netCex ?? Number.NaN, 0, true)}`).join(' | ')}`);
  lines.push(`- Call Wall / Put Wall (Global): ${fmtUsd(fg.callWallStrike)} / ${fmtUsd(fg.putWallStrike)} | por vto: ${s.meta.selectedExpirations.map((e) => `${e}=${fmtUsd(filtered.flowByExpiry[e]?.callWallStrike ?? Number.NaN)}/${fmtUsd(filtered.flowByExpiry[e]?.putWallStrike ?? Number.NaN)}`).join(' | ')}`);
  lines.push(`- Zero Gamma (Global): ${fmtUsd(fg.zeroGammaSpot)} (${fg.zeroGammaStatus}) | por vto: ${s.meta.selectedExpirations.map((e) => `${e}=${fmtUsd(filtered.flowByExpiry[e]?.zeroGammaSpot ?? Number.NaN)}`).join(' | ')}`);
  lines.push(`- Max Pain / Pin (Global): MaxPain=${fmtUsd(fg.maxPainStrike)} | CharmPin=${fmtUsd(fg.charmPinStrike)} | GEX/Charm Pin=${fmtUsd(fg.gexCharmPinStrike)} | por vto: ${s.meta.selectedExpirations.map((e) => `${e}=MP ${fmtUsd(filtered.flowByExpiry[e]?.maxPainStrike ?? Number.NaN)} / Pin ${fmtUsd(filtered.flowByExpiry[e]?.charmPinStrike ?? Number.NaN)}`).join(' | ')}`);
  lines.push(`- Ratio P/C Vol / OI (Global universo completo): Vol=${fmtNum(fg.putCallRatioVol, 2)}x | OI=${fmtNum(fg.putCallRatioOi, 2)}x | por vto: ${s.meta.selectedExpirations.map((e) => `${e}=Vol ${fmtNum(filtered.flowByExpiry[e]?.putCallRatioVol ?? Number.NaN, 2)}x / OI ${fmtNum(filtered.flowByExpiry[e]?.putCallRatioOi ?? Number.NaN, 2)}x`).join(' | ')}`);
  lines.push(`- Lotes negociados (Global universo completo): ${fmtNum(fg.totalLots, 0)} contratos | por vto: ${s.meta.selectedExpirations.map((e) => `${e}=${fmtNum(filtered.flowByExpiry[e]?.totalLots ?? Number.NaN, 0)}`).join(' | ')}`);
  lines.push(`- Flujo monetario (aprox. snapshot): ${fmtUsd(fg.netDirectionalPremiumUsd, 0, true)} (no cinta OPRA tick-a-tick)`);
  lines.push(`- Agresión / Delta Flow (aprox. snapshot): ${fg.aggressionDirection} (${fmtPct(fg.aggressionNetBiasPct, true)}, método=${fg.aggressionMethod ?? 'N/D'}) | Delta Flow=${fmtNum(fg.deltaFlowShares, 0, true)} acc. equiv.`);
  lines.push('');

  for (const expDate of s.meta.selectedExpirations) {
    const fl = filtered.flowByExpiry[expDate];
    lines.push(`### Perfil por Strike — ${expDate}`);
    lines.push('');
    if (fl?.windowStats && fl.windowStats.outOfWindowStructuralLevels.length > 0) {
      lines.push(`- Niveles estructurales fuera del recorte tabular: ${escapeMarkdownCell(fl.windowStats.outOfWindowStructuralLevels.join(' | '))}`);
      lines.push('');
    }
    lines.push('| Strike | Tag | Call OI | Put OI | Call Vol | Put Vol | Call GEX | Put GEX | Net GEX | VEX | CEX |');
    lines.push('|---:|:---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    const wRows = fl?.strikesWindow ?? [];
    if (wRows.length === 0) {
      lines.push('| N/D | — | N/D | N/D | N/D | N/D | N/D | N/D | N/D | N/D | N/D |');
    } else {
      for (const r of wRows) {
        lines.push(
          `| ${fmtNum(r.strike, 2)} | ${r.tags.length > 0 ? r.tags.join(',') : '—'} | ${fmtCountKnown(r.callOi, r.callOiKnown)} | ${fmtCountKnown(r.putOi, r.putOiKnown)} | ${fmtCountKnown(r.callVolume, r.callVolKnown)} | ${fmtCountKnown(r.putVolume, r.putVolKnown)} | ${fmtNum(r.callGex, 0, true)} | ${fmtNum(r.putGex, 0, true)} | ${fmtNum(r.netGex, 0, true)} | ${fmtNum(r.vex, 0, true)} | ${fmtNum(r.cex, 0, true)} |`,
        );
      }
    }
    lines.push('');
  }

  // ## 3. Volatilidad, cono y curva temporal
  lines.push('## 3. Volatilidad, cono y curva temporal');
  lines.push('');
  lines.push(`- IV30d global ${fmtPct(vol.iv30dPct)} · RV20 / RV60 / RV120 ${fmtPct(vol.rv20Pct)} / ${fmtPct(vol.rv60Pct)} / ${fmtPct(vol.rv120Pct)}`);
  lines.push(`- Curva temporal ${vol.termRegime} · diferencial largo-corto ${fmtNum(vol.termSpreadPp, 2, true)} pp`);
  lines.push(`- Quintil actual: ${vol.currentQuintile ? `${escapeMarkdownCell(vol.currentQuintile.label)} (${escapeMarkdownCell(vol.currentQuintile.rangeLabel)}, n=${String(vol.currentQuintile.occurrences)}, Δvol+30d=${fmtNum(vol.currentQuintile.avgVolChange30dPts, 2, true)} pts, ret+30d=${fmtPct(vol.currentQuintile.avgUnderlyingReturn30dPct, true)}, prob. caída vol=${fmtPct(vol.currentQuintile.pctVolDecreased)})` : 'N/D'}`);
  lines.push(`- Estacionalidad del mes actual (${vol.currentMonthSeasonality?.monthLabel ?? 'N/D'}): ${vol.currentMonthSeasonality ? `ret. prom=${fmtPct(vol.currentMonthSeasonality.avgMonthlyReturnPct, true)}, vol=${fmtPct(vol.currentMonthSeasonality.annualizedVolPct)}, meses positivos=${fmtPct(vol.currentMonthSeasonality.positiveMonthRatePct)} (${String(vol.currentMonthSeasonality.monthsSampled)} años)` : 'N/D'}`);
  lines.push('- Las densidades precalculadas corresponden exclusivamente al vencimiento `front`. El resto se evalúa con cadena propia e historia diaria disponible.', '');
  for (const date of s.meta.selectedExpirations) {
    const primVol = vol.byExpiry[date];
    if (!primVol) continue;
    const v = primVol, q = v.qAndP;
    lines.push(`### ${date} · ${fmtNum(v.daysToExpiry, 0)} DTE`, '',
      `- IV ATM ${fmtPct(v.ivAtmPct)} (${v.ivAtmSource}) · IV/RV20 ${fmtNum(v.ivRv20Ratio, 3)} · VRP vs ${v.vrpRvRefLabel} ${fmtNum(v.vrpPts, 2)} pts`,
      `- IV Rank ${fmtPct(v.ivRank)} (${v.ivRankSource}) · Percentile ${fmtPct(v.ivPercentile)} (${v.ivPercentileSource})`,
      `- Expected Move ±1σ ${fmtUsd(v.em1SigmaUsd)} (${fmtPct(v.em1SigmaPct)}, ${fmtUsd(v.lower1Sigma)} a ${fmtUsd(v.upper1Sigma)}) · ±2σ ${fmtUsd(v.em2SigmaUsd)} (${fmtPct(v.em2SigmaPct)}, ${fmtUsd(v.lower2Sigma)} a ${fmtUsd(v.upper2Sigma)}) · Straddle ATM ${fmtUsd(v.emStraddleUsd)} · ${v.emMethodology}`,
      `- RR25 (25P − 25C) ${fmtNum(v.skew25PutMinusCallPts, 3)} pts · BF25 ${fmtNum(v.bf25Pts, 3)} pts · Libre de arbitraje butterfly ${v.butterflyStatus}`, '',
      '| Smile OTM | 10Δ Put | 25Δ Put | ATM | 25Δ Call | 10Δ Call |','|:---|---:|---:|---:|---:|---:|',
      `| IV | ${[v.iv10PutPct,v.iv25PutPct,v.ivAtmPct,v.iv25CallPct,v.iv10CallPct].map(n => fmtPct(n)).join(' | ')} |`,'',
      `- Q vs P · Q media ${fmtUsd(q.qMean)} · desvío ${fmtUsd(q.qStdDev)} · asimetría ${fmtNum(q.qSkewness,3)} · P H=${fmtNum(q.pHorizonDays, 0)} ruedas · n=${fmtNum(q.pSamples, 0)} · cola >3σ ${fmtPct(q.pTailFreqPct)} · overnight ${fmtPct(q.pOvernightSharePct)}`,
      q.comparableHorizon ? `- ${q.comparisons.map(r => `${escapeMarkdownCell(r.label)} (${fmtUsd(r.price)}) P=${fmtPct(r.probP*100)} Q=${fmtPct(r.probQ*100)} ${r.classification}`).join(' · ')}` : `- Comparación Q vs P = N/D (${q.note})`);
    lines.push(`- Costo relativo de estructuras (BS2002): ${primVol.relativeStructureCosts.length > 0 ? primVol.relativeStructureCosts.map((c) => `${escapeMarkdownCell(c.name)}=${fmtPct(c.costPctOfMaxProfit)} del máx. beneficio (P${fmtNum(c.historicalPercentile, 0)} vs mediana ${fmtPct(c.historicalMedianPct)}, n=${String(c.obs)})`).join(' | ') : 'N/D'}`);
  lines.push('');
  }
  lines.push('### SVI · Event Vol · P_t condicional v2-2 · Portfolio Greeks');
  for (const slice of s.svi ?? []) {
    const p = slice.params;
    lines.push('- SVI ' + slice.expirationDate + ' (a, b, ρ, m, σ) ' +
      (p ? [p.a,p.b,p.rho,p.m,p.sigma].map(v => fmtNum(v,8)).join(', ') : '—') +
      ' · RMSE ' + fmtNum(slice.rmse,8) + ' · Butterfly ' + String(slice.butterflyFree) + ' · Calendar ' + String(slice.calendarFree));
  }
  for (const point of vol.termStructureTop6) {
    if (point.event) lines.push('- Event Vol ' + point.expirationDate + ' · ' + point.event.status +
      ' · Movimiento implícito ' + fmtPct(point.event.impliedEventMovePct));
  }
  for (const p of s.conditionalPt ?? []) {
    lines.push('- P_t condicional v2-2 ' + String(p.horizon) + 'R · σ ' + fmtPct(100*p.horizonSigma)
      + ' · n ' + String(p.sampleSize) + ' · Masas por intervalo (extremo derecho incluido) ' +
      (p.sampleSize ? p.binMass.map((mass,i) => String(p.strikes[i] ?? '∞') + '=' + fmtNum(mass,6)).join(' | ') : '—'));
  }
  for (const key of ['current','candidate','combined'] as const) {
    const g = s.portfolioGreeks?.[key];
    lines.push('- Portfolio Greeks ' + key + ' (Δ, Γ, Θ/d, Vega/pp) ' +
      (g ? [g.delta,g.gamma,g.thetaDaily,g.vegaPer1Pct].map(v => fmtNum(v,4)).join(', ') : '—'));
  }
  lines.push('');
  lines.push('### Forward IV entre vencimientos', '', '| Corto | Largo | Forward IV % | Estado | Calendario invertido |','|:---|:---|---:|:---|:---|');
  for (const f of s.forwards ?? []) lines.push(`| ${f.nearExpiryCode ?? 'N/D'} | ${f.farExpiryCode ?? 'N/D'} | ${fmtPct((f.forwardIv ?? Number.NaN)*100)} | ${f.status} | ${f.calendarArbFlag ? 'Sí' : 'No'} |`);
  lines.push('', '### Estructura temporal');
  lines.push('');
  lines.push('| Vto | DTE | IV ATM | EM 1σ USD | EM 1σ % | Skew | Calidad |');
  lines.push('|:---|---:|---:|---:|---:|---:|:---|');
  if (vol.termStructureTop6.length === 0) {
    lines.push('| N/D | N/D | N/D | N/D | N/D | N/D | NO_DATA |');
  } else {
    for (const pt of vol.termStructureTop6) {
      lines.push(`| ${pt.expirationDate} | ${fmtNum(pt.daysToExpiry, 0)} | ${fmtPct(pt.ivAtmPct)} | ${fmtUsd(pt.em1SigmaUsd)} | ${fmtPct(pt.em1SigmaPct)} | ${fmtNum(pt.skew25Pts, 2, true)} pts | ${pt.quality} |`);
    }
  }
  lines.push('');

  for (const pt of vol.termStructureTop6) {
    const e = pt.event;
    if (!e || e.status === 'INVALID' || (e.status === 'NORMAL' && !e.events.length)) continue;
    const label = e.status === 'CALENDAR_ARB' ? 'Arbitraje de calendario'
      : e.status === 'EVENT_INVERSION' ? 'Inversión de IV compatible con evento'
      : e.status === 'IV_INVERSION' ? 'Inversión de IV sin atribución' : 'Evento';
    const move = Number.isFinite(e.impliedEventMovePct) ? fmtPct(e.impliedEventMovePct) : '—';
    lines.push(`- ${pt.expirationDate} · ${label} · Movimiento del tramo (RV20): ${move}`);
  }

  // ## 4. Cadena de opciones unificada
  lines.push('## 4. Cadena de opciones unificada');
  lines.push('');
  lines.push(`- Filtro aplicado: ${s.profile?.chainFilter ?? filtered.swingChainFilter ?? 'DELTA_045_085'} · Libros inválidos ${s.profile?.includeInvalidBooks ? 'incluidos con motivo' : 'excluidos'}`, '');
  for (const expDate of s.meta.selectedExpirations) {
    const ch = filtered.chainsByExpiry[expDate];
    const sampleRow = ch?.calls.rows[0] ?? ch?.puts.rows[0] ?? null;
    if (sampleRow) {
      lines.push(`- Metadatos contractuales ${expDate}: OPRA ejemplo=${escapeMarkdownCell(sampleRow.ticker)} | Estilo=${sampleRow.exerciseStyle} (${sampleRow.settlementType}) | Modelo=${sampleRow.valuationModel} | Multiplicador=${sampleRow.sharesPerContractKnown ? String(sampleRow.sharesPerContract) : 'N/D'} | Fuente quote=${sampleRow.quoteSource ?? 'N/D'}`);
      lines.push('');
    }
    lines.push(`### CALLS — ${expDate} (${String(ch?.calls.included ?? 0)}/${String(ch?.calls.totalAvailable ?? 0)})`);
    lines.push('');
    lines.push('| Strike | Bid | Ask | Mid | Spread USD | Spread % | Delta | Gamma | Theta | Vega | IV | Intrínseco | Valor Tiempo | Vol | OI | GEX | Distancia Spot % | Vanna | Charm | Calidad libro |');
    lines.push('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|:---|');
    lines.push(...renderChainTableRows(ch?.calls.rows ?? []));
    lines.push('');
    lines.push(`### PUTS — ${expDate} (${String(ch?.puts.included ?? 0)}/${String(ch?.puts.totalAvailable ?? 0)})`);
    lines.push('');
    lines.push('| Strike | Bid | Ask | Mid | Spread USD | Spread % | Delta | Gamma | Theta | Vega | IV | Intrínseco | Valor Tiempo | Vol | OI | GEX | Distancia Spot % | Vanna | Charm | Calidad libro |');
    lines.push('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|:---|');
    lines.push(...renderChainTableRows(ch?.puts.rows ?? []));
    lines.push('');
  }

  lines.push('## 5. Estrategias por vencimiento y planificación', '');
  for (const draft of s.profile?.drafts ?? []) {
    lines.push(`### Borrador · ${escapeMarkdownCell(draft.name)}`, '',
      `- Neto Mid ${fmtUsd(draftCash(draft, false))} · Conservador ${fmtUsd(draftCash(draft, true))} · Max Profit ${draft.unlimitedGain ? 'Ilimitado' : fmtUsd(draft.maxProfit)} · Max Loss ${draft.unlimitedLoss ? 'Ilimitada' : fmtUsd(draft.maxLoss)} · Breakevens ${draft.breakevens.map(n => fmtUsd(n)).join(' / ') || 'N/D'}`,
      `- Griegas netas ${Object.entries(draft.greeks).map(([name,n]) => `${name} ${fmtNum(n, 5)}`).join(' · ')}`,
      '', '| Vto | Tipo | Strike | Cantidad | Mult. | Bid | Ask |','|:---|:---|---:|---:|---:|---:|---:|');
    for (const l of draft.legs) lines.push(`| ${l.expiry} | ${l.type} | ${fmtUsd(l.strike)} | ${fmtNum(l.quantity,0,true)} | ${fmtNum(l.multiplier,0)} | ${fmtPremium(l.bid)} | ${fmtPremium(l.ask)} |`);
    lines.push('');
  }
  {
    for (const expDate of s.meta.selectedExpirations) {
      const sp = filtered.spreadsByExpiry[expDate];
      if (!sp) continue;
      lines.push(`### ${expDate} · ${fmtNum(sp.daysToExpiry, 0)} DTE`, '');
      if (!sp.enabled) lines.push(`- **${sp.shortPremiumBreakerStatus}** · ${sp.daysToExpiry <= 1 ? 'Alerta 0DTE / 1DTE.' : ''} Solo simulación. Sin autorización operativa.`);
      if (sp.butterflies?.length) {
        lines.push('', 'Butterflies +1 / −2 / +1 por beneficio/riesgo dentro de cada tipo. Débitos por estructura en USD.', '',
          '| Tipo | Ala baja | Centro | Ala alta | Mult. | Mid | Conservador / pérdida | Beneficio máx. | BE bajo | BE alto |',
          '|:---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
        for (const b of sp.butterflies) lines.push(`| ${b.type} | ${[b.low,b.body,b.high,b.lot,b.mid,b.loss,b.gain,b.lower,b.upper].map(n => fmtNum(n,2)).join(' | ')} |`);
        lines.push('');
      }
      lines.push(`- Estrategias habilitadas (${expDate}): ${sp.enabled ? 'Bull Put Spread, Bear Call Spread, Iron Condor' : `BLOQUEADAS (${escapeMarkdownCell(sp.disabledReason ?? sp.shortPremiumBreakerStatus)})`}`);
      lines.push(`- Filtros: anchos monetarios reales ${String(sp.widthFilterUsd.min)}–${String(sp.widthFilterUsd.max)} USD | top ${String(sp.candidates.length)} del ranking existente (sin reordenar ni crear combinaciones nuevas)`);
      lines.push(`- Candidatos evaluados / exportados: ${String(sp.evaluatedCount)} evaluados / ${String(sp.candidates.length)} exportados (excluidos por ancho USD=${String(sp.excludedCount)})`);
      if (sp.zeroGammaOperationalNote !== null) {
        lines.push(`- Aviso Zero Gamma / Short Gamma: ${escapeMarkdownCell(sp.zeroGammaOperationalNote)}`);
      }
      lines.push('');
      lines.push('| Estrategia | Vencimiento | Piernas | Ancho | Crédito Mid | Crédito Conserv. | Max Profit | Max Loss | Breakeven(s) | P(ITM) | R/B | Dist. BE vs EM | Liquidez |');
      lines.push('|:---|:---|:---|---:|---:|---:|---:|---:|:---|---:|---:|---:|:---|');
      if (sp.candidates.length === 0) {
        lines.push(`| Sin candidatos | ${expDate} | — | N/D | N/D | N/D | N/D | N/D | N/D | N/D | N/D | N/D | NO_DATA |`);
      } else {
        for (const c of sp.candidates) {
          lines.push(
            `| ${c.strategy} | ${c.expirationDate} | ${escapeMarkdownCell(c.legsSummary)} (x${String(c.contractMultiplier)}) | ${fmtUsd(c.widthUsd)} | ${fmtPremium(c.midCreditPerShare)} (${fmtUsd(c.midCreditContractUsd)}) | ${fmtPremium(c.conservativeCreditPerShare)} (${fmtUsd(c.conservativeCreditContractUsd)}) | ${fmtUsd(c.maxProfitContractUsd)} | ${fmtUsd(c.maxLossContractUsd)} | ${c.breakevens.length > 0 ? c.breakevens.map((b) => fmtNum(b, 2)).join(' / ') : 'N/D'} | ${fmtPct(c.pItmPct)} | ${fmtNum(c.riskRewardRatio, 2)}x | ${fmtNum(c.distBeVsEmSigma, 2)}σ | ${c.liquiditySemaphore} (${fmtPct(c.bidAskPctOfMid)}) |`,
          );
        }
      }
      lines.push('');
    }
  }

  // ## 6. Comparación de vencimientos — Si corresponde
  lines.push('## 6. Comparación de vencimientos — Si corresponde');
  lines.push('');
  if (filtered.expiryComparison.length < 2) {
    lines.push('- No aplicable (solo se seleccionó 1 vencimiento).');
    lines.push('');
  } else {
    lines.push('| Vencimiento | DTE | IV ATM | EM | Skew | GEX | Max Pain | Theta | Candidatos válidos | Crédito conservador | Riesgo |');
    lines.push('|:---|---:|---:|:---|---:|---:|---:|---:|---:|:---|:---|');
    for (const row of filtered.expiryComparison) {
      lines.push(
        `| ${row.expirationDate} | ${fmtNum(row.daysToExpiry, 0)} | ${fmtPct(row.ivAtmPct)} | ±${fmtUsd(row.em1SigmaUsd)} (±${fmtPct(row.em1SigmaPct)}) | ${fmtNum(row.skew25Pts, 2, true)} pts | ${fmtNum(row.netGex, 0, true)} USD/1% | ${fmtUsd(row.maxPainStrike)} | ${fmtNum(row.atmThetaDaily, 4)} | ${fmtNum(row.validSpreadCandidates, 0)} | ${row.bestSpreadSummary ? `${fmtUsd(row.bestConservativeCreditUsd)} [${escapeMarkdownCell(row.bestSpreadSummary)}, ancho ${fmtUsd(row.bestWidthUsd)}, x${String(row.bestMultiplier)}]` : 'N/D'} | ${row.bestSpreadSummary ? fmtUsd(row.bestRiskUsd) : 'N/D'} |`,
      );
    }
    lines.push('');
  }

  if (s.pairs?.length) {
    lines.push('### Matriz de vencimientos · ATM al strike más cercano, Call en empate de tipo', '',
      '| Vto | RR25 | BF25 | VEX | CEX | Call Wall | Put Wall | Zero Gamma | Theta | Vega | Theta/Vega | Mejor estructura |',
      '|:---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|:---|');
    for (const row of filtered.expiryComparison) {
      const date = row.expirationDate, v = vol.byExpiry[date], f = filtered.flowByExpiry[date];
      if (v && f) lines.push(`| ${date} | ${[v.skew25PutMinusCallPts, v.bf25Pts, f.netVex, f.netCex, f.callWallStrike, f.putWallStrike, f.zeroGammaSpot, v.atmTheta, v.atmVega, ratio(v.atmTheta,v.atmVega)].map(n => fmtNum(n,4)).join(' | ')} | ${escapeMarkdownCell(row.bestSpreadSummary ?? 'N/D')} |`);
    }
    lines.push('', '### Calendars y diagonales', '', 'IV y Theta netos = largo − corto. Ratio Theta = Theta neto / |Theta corto|.', '',
      '| Corto | Largo | Diferencial IV ATM (pts) | Forward IV | Estado | Theta neto | Ratio Theta |','|:---|:---|---:|---:|:---|---:|---:|');
    for (const pair of s.pairs) lines.push(`| ${pair.near} | ${pair.far} | ${fmtNum(pair.ivSpread, 4)} | ${fmtPct(pair.forwardPct)} | ${pair.status} | ${fmtNum(pair.netTheta, 5)} | ${fmtNum(pair.thetaRatio, 5)} |`);
    lines.push('');
  }
  // ## 7. Procedencia y calidad
  lines.push('## 7. Catalizadores, procedencia y calidad PIT', '', escapeMarkdownCell(s.meta.catalystWindow.detailLabel));
  lines.push('');
  for (const [date, window] of Object.entries(s.meta.catalystWindows ?? {})) {
    lines.push(`- ${date} · ${escapeMarkdownCell(window.badgeLabel)} · ${escapeMarkdownCell(window.detailLabel)}`);
  }
  lines.push('');
  lines.push('| Bloque | Fuente | AsOf | Estado | Cobertura |');
  lines.push('|:---|:---|:---|:---|:---|');
  for (const p of integrity.provenanceTable) {
    lines.push(`| ${escapeMarkdownCell(p.block)} | ${escapeMarkdownCell(p.source)} | ${escapeMarkdownCell(p.asOf)} | ${p.status} | ${escapeMarkdownCell(p.coverage)} |`);
  }
  lines.push('');
  lines.push(`- Metodología de GEX: ${escapeMarkdownCell(integrity.gexMethodology)}`);
  lines.push(`- Metodología de volatilidad: ${escapeMarkdownCell(integrity.volatilityMethodology)}`);
  lines.push(`- Campos no disponibles: ${escapeMarkdownCell(integrity.unavailableFields.join(' ; '))}`);
  lines.push(`- Filas excluidas: ${escapeMarkdownCell(filtered.excludedRowsSummary.join(' ; ') || 'Ninguna')}`);
  lines.push(`- Limitaciones relevantes: ${escapeMarkdownCell(integrity.limitations.join(' ; '))}`);
  lines.push('');

  const markdown = lines.join('\n');
  assertNoSecretsInExportText(markdown);

  const byteLengthUtf8 = new TextEncoder().encode(markdown).byteLength;
  return {
    markdown,
    byteLengthUtf8,
    exceedsTargetBudget: byteLengthUtf8 > TARGET_MARKDOWN_BUDGET_BYTES,
    targetBudgetBytes: TARGET_MARKDOWN_BUDGET_BYTES,
    truncationApplied: false,
  };
}
