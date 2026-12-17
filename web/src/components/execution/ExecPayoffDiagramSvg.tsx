import type { ExecPayoffCurvesResult, StructuralContextReading } from './execWorkstationViewModel';

export interface ExecPayoffDiagramSvgProps {
  readonly curves: ExecPayoffCurvesResult | null;
  readonly structuralContext?: StructuralContextReading | null;
}

const WIDTH = 560;
const HEIGHT = 200;
const PAD_L = 54;
const PAD_R = 16;
const PAD_T = 18;
const PAD_B = 26;
const PLOT_W = WIDTH - PAD_L - PAD_R;
const PLOT_H = HEIGHT - PAD_T - PAD_B;

function fmtUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  return `${sign}$${Math.abs(v).toFixed(0)}`;
}

function fmtSpot(v: number | null | undefined): string {
  return v !== null && v !== undefined && Number.isFinite(v) ? `$${v.toFixed(2)}` : '—';
}

export function ExecPayoffDiagramSvg({ curves, structuralContext }: ExecPayoffDiagramSvgProps) {
  if (curves === null || !curves.ok || curves.points.length < 2) {
    return (
      <div
        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 text-center text-[11px] text-[var(--text-secondary)]"
        aria-label="Curva de Payoff T+0 y Vencimiento"
      >
        Seleccioná patas con cotización e IV válidas para proyectar la curva de Payoff T+0 vs. Vencimiento.
      </div>
    );
  }

  const spotSpan = Math.max(1e-6, curves.maxSpot - curves.minSpot);
  const rawPnlSpan = Math.max(1, curves.maxPnl - curves.minPnl);
  const pnlMin = curves.minPnl - rawPnlSpan * 0.1;
  const pnlMax = curves.maxPnl + rawPnlSpan * 0.1;
  const pnlSpan = Math.max(1, pnlMax - pnlMin);

  const mapX = (s: number): number =>
    PAD_L + ((Math.min(Math.max(s, curves.minSpot), curves.maxSpot) - curves.minSpot) / spotSpan) * PLOT_W;
  const mapY = (pnl: number): number =>
    PAD_T + ((pnlMax - Math.min(Math.max(pnl, pnlMin), pnlMax)) / pnlSpan) * PLOT_H;

  const expiryPath = curves.points
    .map((pt, i) => `${i === 0 ? 'M' : 'L'}${mapX(pt.spot).toFixed(1)},${mapY(pt.pnlExpiry).toFixed(1)}`)
    .join(' ');
  const t0Path = curves.points
    .map((pt, i) => `${i === 0 ? 'M' : 'L'}${mapX(pt.spot).toFixed(1)},${mapY(pt.pnlT0).toFixed(1)}`)
    .join(' ');

  const zeroY = mapY(0);
  const spotX = mapX(curves.spot);
  const tpY = curves.tpPnlUsd !== null ? mapY(curves.tpPnlUsd) : null;
  const slY = curves.slPnlUsd !== null ? mapY(curves.slPnlUsd) : null;

  const coneP05 = structuralContext?.coneP05 ?? null;
  const coneP95 = structuralContext?.coneP95 ?? null;
  const hasCone =
    coneP05 !== null &&
    coneP95 !== null &&
    Number.isFinite(coneP05) &&
    Number.isFinite(coneP95) &&
    coneP95 > coneP05;
  const coneX1 = hasCone ? mapX(coneP05) : 0;
  const coneX2 = hasCone ? mapX(coneP95) : 0;

  const inRange = (s: number | null | undefined): s is number =>
    s !== null && s !== undefined && Number.isFinite(s) && s >= curves.minSpot && s <= curves.maxSpot;

  const tpSpotText = [curves.tpSpotLow, curves.tpSpotHigh]
    .filter((v): v is number => v !== null && Number.isFinite(v))
    .map((v) => `$${v.toFixed(2)}`)
    .join(' / ');
  const slSpotText = [curves.slSpotLow, curves.slSpotHigh]
    .filter((v): v is number => v !== null && Number.isFinite(v))
    .map((v) => `$${v.toFixed(2)}`)
    .join(' / ');

  return (
    <div className="grid gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-[var(--text-secondary)]">
        <span className="font-semibold text-[var(--text-primary)]">Payoff Hoy (T+0) vs. Vencimiento</span>
        <div className="flex flex-wrap items-center gap-2.5 font-mono-num tabular-nums">
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-0.5 w-3 bg-sky-400" aria-hidden="true" /> T+0
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-0.5 w-3 border-t border-dashed border-slate-300" aria-hidden="true" /> Vto
          </span>
          {tpY !== null && <span className="text-emerald-300">TP {fmtUsd(curves.tpPnlUsd)}</span>}
          {slY !== null && <span className="text-rose-300">SL {fmtUsd(curves.slPnlUsd)}</span>}
        </div>
      </div>

      <svg
        viewBox={`0 0 ${String(WIDTH)} ${String(HEIGHT)}`}
        className="h-44 w-full select-none"
        role="img"
        aria-label="Gráfico de curva de Payoff T+0 y al vencimiento con líneas TP y SL"
      >
        {/* Physical v2-2 [p05, p95] Cone Shaded Band */}
        {hasCone && (
          <rect
            x={Math.min(coneX1, coneX2)}
            y={PAD_T}
            width={Math.max(1, Math.abs(coneX2 - coneX1))}
            height={PLOT_H}
            fill="rgba(56, 189, 248, 0.08)"
          />
        )}

        {/* Zero P&L Axis */}
        <line
          x1={PAD_L}
          x2={WIDTH - PAD_R}
          y1={zeroY}
          y2={zeroY}
          stroke="rgba(148, 163, 184, 0.4)"
          strokeWidth="1"
        />

        {/* Structural Walls */}
        {inRange(structuralContext?.putWall) && (
          <line
            x1={mapX(structuralContext.putWall)}
            x2={mapX(structuralContext.putWall)}
            y1={PAD_T}
            y2={HEIGHT - PAD_B}
            stroke="rgba(52, 211, 153, 0.45)"
            strokeDasharray="2 3"
            strokeWidth="1"
          />
        )}
        {inRange(structuralContext?.callWall) && (
          <line
            x1={mapX(structuralContext.callWall)}
            x2={mapX(structuralContext.callWall)}
            y1={PAD_T}
            y2={HEIGHT - PAD_B}
            stroke="rgba(251, 113, 133, 0.45)"
            strokeDasharray="2 3"
            strokeWidth="1"
          />
        )}

        {/* Spot Vertical Marker */}
        <line
          x1={spotX}
          x2={spotX}
          y1={PAD_T}
          y2={HEIGHT - PAD_B}
          stroke="rgba(248, 250, 252, 0.55)"
          strokeDasharray="3 3"
          strokeWidth="1"
        />

        {/* TP & SL Horizontal Target Lines */}
        {tpY !== null && (
          <g>
            <line
              x1={PAD_L}
              x2={WIDTH - PAD_R}
              y1={tpY}
              y2={tpY}
              stroke="#34d399"
              strokeDasharray="4 3"
              strokeWidth="1.2"
            />
            <text x={WIDTH - PAD_R - 2} y={Math.max(PAD_T + 9, tpY - 3)} textAnchor="end" fill="#34d399" fontSize="9">
              TP {fmtUsd(curves.tpPnlUsd)}
            </text>
          </g>
        )}
        {slY !== null && (
          <g>
            <line
              x1={PAD_L}
              x2={WIDTH - PAD_R}
              y1={slY}
              y2={slY}
              stroke="#fb7185"
              strokeDasharray="4 3"
              strokeWidth="1.2"
            />
            <text x={WIDTH - PAD_R - 2} y={Math.min(HEIGHT - PAD_B - 3, slY + 10)} textAnchor="end" fill="#fb7185" fontSize="9">
              SL {fmtUsd(curves.slPnlUsd)}
            </text>
          </g>
        )}

        {/* Expiry Payoff Curve (Dashed) */}
        <path
          d={expiryPath}
          fill="none"
          stroke="rgba(226, 232, 240, 0.72)"
          strokeWidth="1.5"
          strokeDasharray="5 3"
        />

        {/* T+0 Payoff Curve (Solid Sky) */}
        <path d={t0Path} fill="none" stroke="#38bdf8" strokeWidth="2" />

        {/* Breakeven Dots */}
        {curves.breakevens.map((be, idx) => (
          <circle
            key={`be-${String(idx)}`}
            cx={mapX(be)}
            cy={zeroY}
            r="3"
            fill="#fbbf24"
          />
        ))}

        {/* Y-Axis Labels */}
        <text x={PAD_L - 5} y={PAD_T + 8} textAnchor="end" fill="rgba(148,163,184,0.85)" fontSize="9">
          {fmtUsd(pnlMax)}
        </text>
        <text x={PAD_L - 5} y={zeroY + 3} textAnchor="end" fill="rgba(148,163,184,0.85)" fontSize="9">
          $0
        </text>
        <text x={PAD_L - 5} y={HEIGHT - PAD_B} textAnchor="end" fill="rgba(148,163,184,0.85)" fontSize="9">
          {fmtUsd(pnlMin)}
        </text>

        {/* X-Axis Labels */}
        <text x={PAD_L} y={HEIGHT - 8} textAnchor="start" fill="rgba(148,163,184,0.85)" fontSize="9">
          {fmtSpot(curves.minSpot)}
        </text>
        <text x={spotX} y={HEIGHT - 8} textAnchor="middle" fill="rgba(248,250,252,0.9)" fontSize="9" fontWeight="600">
          Spot {fmtSpot(curves.spot)}
        </text>
        <text x={WIDTH - PAD_R} y={HEIGHT - 8} textAnchor="end" fill="rgba(148,163,184,0.85)" fontSize="9">
          {fmtSpot(curves.maxSpot)}
        </text>
      </svg>

      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 border-t border-[var(--border-subtle)] pt-1.5 font-mono-num text-[10px] tabular-nums sm:grid-cols-4">
        <div>
          <dt className="text-[var(--text-secondary)]">Max Gan. / Pérd. Vto</dt>
          <dd className="font-semibold">
            <span className="text-emerald-300">{fmtUsd(curves.maxProfitExpiry)}</span> /{' '}
            <span className="text-rose-300">{fmtUsd(curves.maxLossExpiry)}</span>
          </dd>
        </div>
        <div>
          <dt className="text-[var(--text-secondary)]">Equilibrios</dt>
          <dd className="font-semibold">
            {curves.breakevens.length > 0 ? curves.breakevens.map((b) => `$${b.toFixed(2)}`).join(' / ') : '—'}
          </dd>
        </div>
        <div>
          <dt className="text-[var(--text-secondary)]">Spot Implicado T+0 TP</dt>
          <dd className="font-semibold text-emerald-300">{tpSpotText || '—'}</dd>
        </div>
        <div>
          <dt className="text-[var(--text-secondary)]">Spot Implicado T+0 SL</dt>
          <dd className="font-semibold text-rose-300">{slSpotText || '—'}</dd>
        </div>
      </dl>
    </div>
  );
}
