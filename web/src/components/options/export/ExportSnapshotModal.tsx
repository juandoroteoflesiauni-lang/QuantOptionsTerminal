import React, { useEffect, useRef, useState } from 'react';
import { Copy, Download, FileText, X } from 'lucide-react';
import type {
  ExportUsOptionsSnapshotRequest,
  ChainProfile, SnapshotFormat, SnapshotDraft,
} from '../../../../../src/core/options/usOptionsIntelligenceExportTypes.js';
import { formatDteLabel } from '../../../../../src/core/options/zeroDteFixes.js';
import {
  exportUsOptionsSnapshot,
} from './usOptionsSnapshotCollector';

export interface ExportSnapshotExpiryOption {
  readonly expirationDate: string;
  readonly daysToExpiry: number;
  readonly isLoaded: boolean;
}

export interface ExportSnapshotModalProps {
  readonly portfolioGreeks?: ExportUsOptionsSnapshotRequest['portfolioGreeks'];
  readonly drafts?: readonly SnapshotDraft[];
  readonly open: boolean;
  readonly onClose: () => void;
  readonly ticker: string;
  readonly activeExpiryDate: string | null;
  readonly availableExpirations: readonly ExportSnapshotExpiryOption[];
  readonly initialChartTimeframe?: '15m' | '1h';
}

const ranges = [
  ['Todos', 0, Infinity], ['0–7 DTE', 0, 7], ['8–30 DTE', 8, 30],
  ['31–90 DTE', 31, 90], ['90+ DTE', 90, Infinity],
] as const;
const profiles: Readonly<Record<ChainProfile,string>> = {
  FULL: 'Cadena completa (todos los strikes)', DELTA_005_055: 'Delta 0.05–0.55',
  DELTA_045_085: 'Delta Intraday 0.45–0.85', SIGMA_1_5: 'Banda ±1.5σ', SIGMA_2_0: 'Banda ±2.0σ',
};
const control = 'rounded-md border border-[var(--qot-line)] bg-[var(--qot-panel)] px-2 py-1.5 hover:bg-[var(--qot-raised)] aria-pressed:bg-[var(--qot-selected)] aria-pressed:text-[var(--qot-on-selected)] disabled:opacity-50';

export default function ExportSnapshotModal({
  open, onClose, ticker, activeExpiryDate, availableExpirations, initialChartTimeframe, drafts, portfolioGreeks,
}: ExportSnapshotModalProps) {
  const [dates, select] = useState<readonly string[]>(() => {
    const first = availableExpirations.find(e => e.expirationDate === activeExpiryDate) ?? availableExpirations[0];
    return first ? [first.expirationDate] : [];
  });
  const [range, setRange] = useState(0);
  const [filter, setFilter] = useState<ChainProfile>('FULL');
  const [invalid, setInvalid] = useState(false);
  const [format, setFormat] = useState<SnapshotFormat>('markdown');
  const [min, setMin] = useState('1');
  const [max, setMax] = useState('25');
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState('');
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), [ticker, open]);
  if (!open) return null;
  const [, low, high] = ranges[range]!;
  const visible = availableExpirations.filter(e => range === 0 || (e.daysToExpiry >= low && e.daysToExpiry <= high));
  const selected = availableExpirations.filter(e => dates.includes(e.expirationDate));
  const widthOk = Number.isFinite(Number(max)) && Number(min) > 0 && Number(max) >= Number(min);
  const disabled = !selected.length || !widthOk || running;
  const run = async (copy: boolean) => {
    if (disabled || abort.current) return;
    const controller = new AbortController();
    abort.current = controller;
    setRunning(true);
    setStatus('Recopilando datos…');
    const request: ExportUsOptionsSnapshotRequest = {
      ticker, expirations: selected.map(e => e.expirationDate), format: copy ? 'markdown' : format,
      mode: filter === 'DELTA_045_085' ? 'intraday' : 'swing', includeCharts: false,
      chainFilter: filter, includeInvalidBooks: invalid, spreadWidth: { min: Number(min), max: Number(max) },
      ...(initialChartTimeframe ? {chartTimeframes:[initialChartTimeframe]} : {}),
      ...(drafts ? {drafts} : {}),
      ...(portfolioGreeks ? {portfolioGreeks} : {}),
    };
    try {
      const result = await exportUsOptionsSnapshot(request, controller.signal, undefined, setStatus);
      if (controller.signal.aborted) return;
      if (copy) await navigator.clipboard.writeText(result.markdown);
      else {
        const blob = result.pdfBlob ?? new Blob([result.markdown], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `${result.snapshotId}.${result.pdfBlob ? 'pdf' : 'md'}`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      setStatus(`${copy ? 'Copiado' : 'Descargado'} · ${result.additionalRequestsCount} req · ${Math.round(result.timingsMs.totalMs)} ms`);
    } catch (error) {
      setStatus(controller.signal.aborted ? 'Exportación cancelada.' : error instanceof Error ? error.message : 'Error de exportación');
    } finally {
      abort.current = null;
      setRunning(false);
    }
  };
  const close = () => { abort.current?.abort(); onClose(); };
  return <div role="dialog" aria-modal="true" aria-label={`Exportar Snapshot ${ticker}`} data-qot-export-modal={ticker}
    onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }}
    className="qot-terminal fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 font-mono-num tabular-nums">
    <div className="max-h-[95dvh] w-full max-w-[700px] overflow-y-auto rounded-xl border border-[var(--qot-line)] bg-[var(--qot-bg)] p-4 text-xs text-[var(--qot-fg)] shadow-xl">
      <header className="mb-4 flex items-center gap-2">
        <FileText size={17}/><h2 className="grow text-sm font-bold">Exportar Snapshot · {ticker} / USD</h2>
        <button className={control} type="button" aria-label="Cerrar exportador" onClick={close}><X size={16}/></button>
      </header>
      <fieldset disabled={running} className="space-y-3" onChange={() => setStatus('')}>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid grow gap-1">Perfil de análisis
            <select className={control} value={filter} onChange={e => setFilter(e.target.value as ChainProfile)}>
              {Object.entries(profiles).map(([id,label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          {(['markdown','pdf'] as const).map(f => <button type="button" key={f} aria-pressed={format === f}
            className={control} onClick={() => setFormat(f)}>{f === 'pdf' ? 'PDF (.pdf)' : 'Markdown (.md)'}</button>)}
        </div>
        <label className="flex items-center gap-2"><input type="checkbox" checked={invalid} onChange={e => setInvalid(e.target.checked)}/>
          Incluir contratos sin libro bilateral válido (marcados con motivo)</label>
        <div className="flex flex-wrap items-center gap-2">Ancho de spreads (USD)
          <input type="number" step="any" aria-label="Ancho mínimo" className={control+' w-20'} value={min} onChange={e=>setMin(e.target.value)}/> a
          <input type="number" step="any" aria-label="Ancho máximo" className={control+' w-20'} value={max} onChange={e=>setMax(e.target.value)}/>
        </div>
        <div className="flex flex-wrap gap-1">{ranges.map(([label],i) =>
          <button key={label} type="button" className={control} aria-pressed={range===i} onClick={() => setRange(i)}>{label}</button>)}</div>
        <div className="flex flex-wrap gap-1">
          <button type="button" className={control} onClick={() => select(availableExpirations.filter(e=>e.isLoaded).map(e=>e.expirationDate))}>Seleccionar cargados</button>
          <button type="button" className={control} onClick={() => select([...new Set([...dates,...visible.map(e=>e.expirationDate)])])}>Seleccionar visibles</button>
          <button type="button" className={control} onClick={() => select([])}>Limpiar</button>
        </div>
        <div className="h-[28dvh] overflow-y-scroll rounded-lg border border-[var(--qot-line)]">
          {!visible.length && <p className="p-3">Sin vencimientos en este rango.</p>}
          {visible.map(({expirationDate: date,daysToExpiry,isLoaded}) =>
            <label key={date} className="flex min-h-9 cursor-pointer items-center gap-3 border-b border-[var(--qot-line)] px-3 hover:bg-[var(--qot-raised)]">
              <input type="checkbox" checked={dates.includes(date)} onChange={e => select(e.target.checked ? [...dates,date] : dates.filter(d=>d!==date))}/>
              <span>{date}</span><span className="grow">{formatDteLabel(daysToExpiry)}</span>
              <span className="text-[var(--qot-muted)]">{isLoaded ? 'En memoria (0 req)' : '1 req puntual'}</span>
            </label>)}
        </div>
      </fieldset>
      <div className="mt-2">{selected.length} seleccionados · {selected.filter(e=>!e.isLoaded).length} cadenas por cargar</div>
      <p role="status" className="h-10 overflow-auto py-1 text-[var(--qot-muted)]">{!widthOk ? 'Revisá el rango de anchos.' : !selected.length ? 'Seleccioná al menos un vencimiento.' : status}</p>
      <footer className="flex flex-wrap justify-end gap-2">
        <button type="button" className={control} disabled={!running} onClick={() => abort.current?.abort()}>Cancelar</button>
        <button type="button" className={control} disabled={disabled} onClick={() => void run(true)}><Copy className="inline" size={14}/> Copiar MD</button>
        <button type="button" className={control} disabled={disabled} onClick={() => void run(false)}><Download className="inline" size={14}/> Descargar</button>
      </footer>
    </div>
  </div>;
}
