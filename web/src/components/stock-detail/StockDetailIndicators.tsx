import React, { memo, useEffect, useId, useRef, useState } from 'react';
import { ArrowUpRight, ChevronDown, X } from 'lucide-react';
import { stockDetailIndicators, type StockIndicator, type StockIndicatorInput } from '../../presentation/stockDetailIndicators';
import './stockDetailIndicators.css';

type Props = StockIndicatorInput & {
  readonly instrumentKey: string;
  readonly onOpenPanel: (id: NonNullable<StockIndicator['panel']>) => void;
};

const panelLabels = {
  dr1: 'Ver volatilidad y conos',
  dr7: 'Ver familias y niveles',
  instit: 'Ver niveles institucionales',
  ticket: 'Ver liquidez y controles',
};

export const StockDetailIndicators = memo(function StockDetailIndicators(props: Props) {
  const rows = stockDetailIndicators(props);
  const panelId = useId();
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [selected, setSelected] = useState<StockIndicator['id'] | null>(null);
  const active = rows.find(row => row.id === selected);
  const tab = active?.panel;

  useEffect(() => { setSelected(null); }, [props.instrumentKey]);
  useEffect(() => {
    if (!selected) return;
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) setSelected(null);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [selected]);

  const close = () => {
    setSelected(null);
    trigger.current?.focus({ preventScroll: true });
  };

  return (
    <div className="qot-detail-indicators" ref={wrapper} onKeyDown={event => {
      if (selected && event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }}>
      <div role="group" aria-label="Indicadores de mercado" className="qot-reading-strip">
        {rows.map(row => (
          <button key={row.id} type="button" data-indicator={row.id} data-tone={row.tone}
            aria-expanded={row.id === selected} aria-controls={row.id === selected ? panelId : undefined}
            aria-label={row.label + ' · ' + row.value + ' · ' + row.status}
            onClick={event => {
              trigger.current = event.currentTarget;
              setSelected(selected === row.id ? null : row.id);
            }}>
            <span>{row.label}</span>
            <strong>{row.value}</strong>
            {row.id === 'premium' && row.status === 'Cargando' && <span>{row.status}</span>}
            <ChevronDown size={11} aria-hidden />
          </button>
        ))}
      </div>
      {active && (
        <section className="qot-reading-panel" id={panelId} aria-label={active.label}
          data-indicator-detail={active.id} data-tone={active.tone}>
          <header>
            <h3>{active.label}</h3>
            <button type="button" onClick={close} aria-label="Cerrar interpretación"><X size={15} aria-hidden /></button>
          </header>
          <div className="qot-reading-state"><strong>{active.value}</strong><span>{active.status}</span></div>
          <p>{active.detail}</p>
          <dl>
            <dt>Fuente</dt><dd>{active.source}</dd>
            <dt>Unidad</dt><dd>{active.unit}</dd>
            <dt>Actualizado</dt><dd data-numeric>{active.updated}</dd>
          </dl>
          <p className="qot-reading-limit">{active.limitation}</p>
          {tab && <button type="button" className="qot-reading-link" onClick={() => {
            close();
            props.onOpenPanel(tab);
          }}>
            {panelLabels[tab]}<ArrowUpRight size={14} aria-hidden />
          </button>}
        </section>
      )}
    </div>
  );
});
