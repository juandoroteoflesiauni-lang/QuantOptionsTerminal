import { useMemo } from 'react';
import {
  formatMicrosToDecimal,
  parseDecimalToMicros,
  type ComputeRegimeTpSlResult,
  type Micros,
  type PriceType,
  type RegimeTpSlBucket,
  type RegimeTpSlWarningCode,
  type RuleMode,
  type StagedExitRuleDto,
} from '../../../../src/core/execution/index';
import { action, control } from './AlpacaMlegTicketBuilder';
import {
  buildStagedRulesFromRegimeTpSl,
  convertTpSlTarget,
} from './execWorkstationViewModel';

export interface RegimeTpSlDesignerProps {
  readonly underlying: string;
  readonly venueSupportsAutoArm: boolean;
  readonly priceType: PriceType;
  readonly openLimitAbs: string;
  readonly qty: number;
  readonly roundTripFeesMicros: Micros;
  readonly regimeResult: ComputeRegimeTpSlResult | null;
  readonly autoArmOco: boolean;
  readonly trancheSplitEnabled: boolean;
  readonly ocaGroupId: string;
  readonly stagedExitRules: readonly StagedExitRuleDto[] | null;
  readonly onChangeAutoArm: (enabled: boolean) => void;
  readonly onChangeTrancheSplit: (enabled: boolean) => void;
  readonly onChangeStagedRules: (rules: readonly StagedExitRuleDto[] | null) => void;
}

const BUCKET_LABELS: Readonly<Record<RegimeTpSlBucket, string>> = {
  CREDIT_PIN_RISK_0_2DTE: 'Crédito 0–2 DTE (Pin Risk)',
  CREDIT_NEGATIVE_GAMMA: 'Crédito · Gamma Negativa',
  CREDIT_POSITIVE_GAMMA: 'Crédito · Gamma Positiva',
  CREDIT_NEUTRAL_BASELINE: 'Crédito · Régimen Base',
  DEBIT_PIN_WINDOW_0_2DTE: 'Débito 0–2 DTE',
  DEBIT_NEGATIVE_GAMMA_TREND: 'Débito · Gamma Negativa (Tendencia)',
  DEBIT_POSITIVE_GAMMA_MEAN_REV: 'Débito · Gamma Positiva',
  DEBIT_NEUTRAL_BASELINE: 'Débito · Régimen Base',
  LONG_CONVEXITY_TRAILING: 'Long 1-Leg · Trailing Convexidad',
  TIME_SPREAD_DEBIT: 'Calendar / Diagonal Débito',
};

const WARNING_LABELS: Readonly<Record<RegimeTpSlWarningCode, string>> = {
  PIN_RISK_TIME_EXIT_1530_ET: 'Pin Risk: planificar salida antes de 15:30 ET',
  EVENT_GAP_HAZARD: 'EVENT_GAP_HAZARD: un SL sintético no protege contra un gap overnight de Earnings',
  TP_CONSUMED_BY_FRICTION: 'Fricción IBKR + Spread elevada respecto al TP',
  THETA_HALF_LIFE_HAZARD: 'Semivida Theta (DTE ≤ 3): vigilar decaimiento acelerado',
};

function fmtSignedUsd(micros: Micros | null): string {
  if (micros === null) return '—';
  const num = Number(micros) / 1_000_000;
  return `${num > 0 ? '+' : num < 0 ? '-' : ''}$${Math.abs(num).toFixed(2)}`;
}

export function RegimeTpSlDesigner({
  underlying,
  venueSupportsAutoArm,
  priceType,
  openLimitAbs,
  qty,
  roundTripFeesMicros,
  regimeResult,
  autoArmOco,
  trancheSplitEnabled,
  ocaGroupId,
  stagedExitRules,
  onChangeAutoArm,
  onChangeTrancheSplit,
  onChangeStagedRules,
}: RegimeTpSlDesignerProps) {
  const openAbsMicros = parseDecimalToMicros(openLimitAbs);
  const openNetDebitMicros =
    openAbsMicros !== null && openAbsMicros > 0n
      ? priceType === 'CREDIT'
        ? -openAbsMicros
        : openAbsMicros
      : null;

  const firstRule = stagedExitRules?.[0] ?? null;
  const activeMode: RuleMode = firstRule?.mode ?? 'SEMI_AUTO';
  const activeRuleKind: 'BRACKET' | 'TRAILING_TP' =
    firstRule?.ruleKind === 'TRAILING_TP'
      ? 'TRAILING_TP'
      : regimeResult?.ok === true
        ? regimeResult.recommendedRuleKind
        : 'BRACKET';

  const currentTpMicros = useMemo(() => {
    const raw = firstRule?.tpCloseNetDebit ?? firstRule?.tpCloseDebitAbs ?? null;
    if (raw !== null) {
      const parsed = parseDecimalToMicros(raw);
      if (parsed !== null) return parsed;
    }
    return regimeResult?.ok === true ? regimeResult.tpCloseNetDebitMicros : null;
  }, [firstRule, regimeResult]);

  const currentSlMicros = useMemo(() => {
    const raw = firstRule?.slCloseNetDebit ?? firstRule?.slCloseDebitAbs ?? null;
    if (raw !== null) {
      const parsed = parseDecimalToMicros(raw);
      if (parsed !== null) return parsed;
    }
    return regimeResult?.ok === true ? regimeResult.slCloseNetDebitMicros : null;
  }, [firstRule, regimeResult]);

  const tpConv = useMemo(() => {
    if (openNetDebitMicros === null || currentTpMicros === null || qty < 1) return null;
    const res = convertTpSlTarget({
      mode: 'BY_CLOSE_NET_DEBIT',
      openNetDebitMicros,
      qty,
      roundTripFeesMicros,
      valueMicros: currentTpMicros,
    });
    return res.ok ? res : null;
  }, [openNetDebitMicros, currentTpMicros, qty, roundTripFeesMicros]);

  const slConv = useMemo(() => {
    if (openNetDebitMicros === null || currentSlMicros === null || qty < 1) return null;
    const res = convertTpSlTarget({
      mode: 'BY_CLOSE_NET_DEBIT',
      openNetDebitMicros,
      qty,
      roundTripFeesMicros,
      valueMicros: currentSlMicros,
    });
    return res.ok ? res : null;
  }, [openNetDebitMicros, currentSlMicros, qty, roundTripFeesMicros]);

  const netRr = useMemo(() => {
    if (tpConv === null || slConv === null || slConv.netPnlMicros >= 0n || tpConv.netPnlMicros <= 0n) {
      return null;
    }
    return Number(tpConv.netPnlMicros) / Number(-slConv.netPnlMicros);
  }, [tpConv, slConv]);

  const emitRules = (overrides: {
    readonly tpMicros?: Micros;
    readonly slMicros?: Micros;
    readonly mode?: RuleMode;
    readonly ruleKind?: 'BRACKET' | 'TRAILING_TP';
    readonly split?: boolean;
  }): void => {
    const tp = overrides.tpMicros ?? currentTpMicros;
    const sl = overrides.slMicros ?? currentSlMicros;
    if (tp === null || sl === null) return;
    const nextRules = buildStagedRulesFromRegimeTpSl({
      underlying,
      strategyFamily: priceType === 'CREDIT' ? 'CREDIT_SPREAD' : 'DEBIT_VERTICAL',
      qty: Math.max(1, qty),
      mode: overrides.mode ?? activeMode,
      tpCloseNetDebitMicros: tp,
      slCloseNetDebitMicros: sl,
      ruleKind: overrides.ruleKind ?? activeRuleKind,
      trailingActivationUsd:
        regimeResult?.ok === true
          ? formatMicrosToDecimal(regimeResult.trailingActivationProfitUnitMicros)
          : '0.25',
      trailingPctBps: regimeResult?.ok === true ? regimeResult.trailingPctBps : 1500,
      trancheSplitEnabled: overrides.split ?? trancheSplitEnabled,
      ocaGroupId,
    });
    onChangeStagedRules(nextRules);
  };

  const applyPctChange = (target: 'TP' | 'SL', rawPct: string): void => {
    const num = Number(rawPct);
    if (openNetDebitMicros === null || !Number.isFinite(num)) return;
    const pctValue = target === 'SL' && num > 0 ? -num : num;
    const conv = convertTpSlTarget({
      mode: 'BY_CAPTURE_OR_ROI_PCT',
      openNetDebitMicros,
      qty: Math.max(1, qty),
      roundTripFeesMicros,
      pctValue,
    });
    if (!conv.ok) return;
    emitRules(target === 'TP' ? { tpMicros: conv.closeNetDebitMicros } : { slMicros: conv.closeNetDebitMicros });
  };

  const applyNetUsdChange = (target: 'TP' | 'SL', rawUsd: string): void => {
    const micros = parseDecimalToMicros(rawUsd);
    if (openNetDebitMicros === null || micros === null) return;
    const signedMicros = target === 'SL' && micros > 0n ? -micros : micros;
    const conv = convertTpSlTarget({
      mode: 'BY_TARGET_NET_PNL_USD',
      openNetDebitMicros,
      qty: Math.max(1, qty),
      roundTripFeesMicros,
      valueMicros: signedMicros,
    });
    if (!conv.ok) return;
    emitRules(target === 'TP' ? { tpMicros: conv.closeNetDebitMicros } : { slMicros: conv.closeNetDebitMicros });
  };

  const applyCloseDebitChange = (target: 'TP' | 'SL', rawClose: string): void => {
    const micros = parseDecimalToMicros(rawClose);
    if (micros === null) return;
    emitRules(target === 'TP' ? { tpMicros: micros } : { slMicros: micros });
  };

  return (
    <section
      className="grid gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 text-[11px]"
      aria-label="Diseñador TP/SL Dinámico por Régimen y Auto-Arm OCO"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <strong className="text-[12px] text-[var(--text-primary)]">TP / SL por Régimen</strong>
          {regimeResult?.ok === true ? (
            <span className="rounded border border-sky-500/50 bg-sky-950/40 px-1.5 py-0.5 text-[10px] font-semibold text-sky-200">
              {BUCKET_LABELS[regimeResult.regimeBucket]}
            </span>
          ) : (
            <span className="text-[10px] text-[var(--text-secondary)]">Completá patas y límite para calibrar</span>
          )}
        </div>
        {regimeResult?.ok === true && (
          <button
            type="button"
            className={action + ' text-[10px]'}
            onClick={() => {
              emitRules({
                tpMicros: regimeResult.tpCloseNetDebitMicros,
                slMicros: regimeResult.slCloseNetDebitMicros,
                ruleKind: regimeResult.recommendedRuleKind,
              });
            }}
          >
            Calibrar al régimen
          </button>
        )}
      </div>

      {/* Auto-Arm OCO Toggle + Mode + Tranche Split */}
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1.5 font-semibold text-emerald-300">
          <input
            type="checkbox"
            checked={venueSupportsAutoArm && autoArmOco}
            disabled={!venueSupportsAutoArm}
            onChange={(e) => {
              const checked = e.target.checked;
              onChangeAutoArm(checked);
              if (checked && (stagedExitRules === null || stagedExitRules.length === 0) && regimeResult?.ok === true) {
                emitRules({
                  tpMicros: regimeResult.tpCloseNetDebitMicros,
                  slMicros: regimeResult.slCloseNetDebitMicros,
                  ruleKind: regimeResult.recommendedRuleKind,
                });
              }
            }}
          />
          Armar OCO TP/SL automáticamente al ejecutar
        </label>

        {venueSupportsAutoArm && autoArmOco && (
          <>
            <label className="flex items-center gap-1">
              <span className="text-[var(--text-secondary)]">Tipo</span>
              <select
                className={control + ' py-0.5 text-[10px]'}
                aria-label="Tipo de regla Auto-Arm"
                value={activeRuleKind}
                onChange={(e) => {
                  emitRules({ ruleKind: e.target.value === 'TRAILING_TP' ? 'TRAILING_TP' : 'BRACKET' });
                }}
              >
                <option value="BRACKET">BRACKET TP/SL</option>
                <option value="TRAILING_TP">TRAILING_TP (HWM)</option>
              </select>
            </label>
            <label className="flex items-center gap-1">
              <span className="text-[var(--text-secondary)]">Modo</span>
              <select
                className={control + ' py-0.5 text-[10px]'}
                aria-label="Modo de disparo Auto-Arm"
                value={activeMode}
                onChange={(e) => {
                  const next = e.target.value;
                  emitRules({ mode: next === 'ALERT_ONLY' ? 'ALERT_ONLY' : 'SEMI_AUTO' });
                }}
              >
                <option value="SEMI_AUTO">SEMI_AUTO (1-clic)</option>
                <option value="ALERT_ONLY">ALERT_ONLY</option>
              </select>
            </label>
            {qty >= 2 && (
              <label className="flex items-center gap-1 text-sky-200">
                <input
                  type="checkbox"
                  checked={trancheSplitEnabled}
                  onChange={(e) => {
                    onChangeTrancheSplit(e.target.checked);
                    emitRules({ split: e.target.checked });
                  }}
                />
                Dividir en 2 Tramos (TP1 {Math.floor(qty / 2)}L + Runner {qty - Math.floor(qty / 2)}L)
              </label>
            )}
          </>
        )}
      </div>

      {!venueSupportsAutoArm && (
        <p className="text-[10px] text-amber-300">
          El auto-armado atómico al fill requiere venue LOCAL_SIM o IBKR_PAPER / IBKR_LIVE.
        </p>
      )}

      {/* Triple Equivalence Controls (Prima <-> USD Neto <-> % Objetivo) */}
      {openNetDebitMicros !== null && currentTpMicros !== null && currentSlMicros !== null && (
        <div className="grid gap-1.5 font-mono-num tabular-nums sm:grid-cols-2">
          <div className="grid gap-1 rounded border border-emerald-500/35 bg-emerald-950/15 p-2">
            <div className="flex items-center justify-between text-[10px] font-semibold text-emerald-300">
              <span>Take-Profit (TP)</span>
              <span>Neto {fmtSignedUsd(tpConv?.netPnlMicros ?? null)}</span>
            </div>
            <div className="grid grid-cols-3 gap-1">
              <label className="grid gap-0.5 text-[9px] text-[var(--text-secondary)]">
                Prima cierre
                <input
                  className={control + ' py-0.5 font-mono-num text-[11px]'}
                  aria-label="TP Prima cierre firmada"
                  value={formatMicrosToDecimal(currentTpMicros)}
                  onChange={(e) => {
                    applyCloseDebitChange('TP', e.target.value);
                  }}
                />
              </label>
              <label className="grid gap-0.5 text-[9px] text-[var(--text-secondary)]">
                USD Netos
                <input
                  className={control + ' py-0.5 font-mono-num text-[11px]'}
                  aria-label="TP USD Netos"
                  value={tpConv !== null ? formatMicrosToDecimal(tpConv.netPnlMicros) : ''}
                  onChange={(e) => {
                    applyNetUsdChange('TP', e.target.value);
                  }}
                />
              </label>
              <label className="grid gap-0.5 text-[9px] text-[var(--text-secondary)]">
                {priceType === 'CREDIT' ? '% Crédito' : '% ROI'}
                <input
                  className={control + ' py-0.5 font-mono-num text-[11px]'}
                  aria-label="TP Porcentaje objetivo"
                  value={tpConv !== null && Number.isFinite(tpConv.captureOrRoiPct) ? tpConv.captureOrRoiPct.toFixed(0) : ''}
                  onChange={(e) => {
                    applyPctChange('TP', e.target.value);
                  }}
                />
              </label>
            </div>
          </div>

          <div className="grid gap-1 rounded border border-rose-500/35 bg-rose-950/15 p-2">
            <div className="flex items-center justify-between text-[10px] font-semibold text-rose-300">
              <span>Stop-Loss (SL)</span>
              <span>Neto {fmtSignedUsd(slConv?.netPnlMicros ?? null)}</span>
            </div>
            <div className="grid grid-cols-3 gap-1">
              <label className="grid gap-0.5 text-[9px] text-[var(--text-secondary)]">
                Prima cierre
                <input
                  className={control + ' py-0.5 font-mono-num text-[11px]'}
                  aria-label="SL Prima cierre firmada"
                  value={formatMicrosToDecimal(currentSlMicros)}
                  onChange={(e) => {
                    applyCloseDebitChange('SL', e.target.value);
                  }}
                />
              </label>
              <label className="grid gap-0.5 text-[9px] text-[var(--text-secondary)]">
                USD Netos
                <input
                  className={control + ' py-0.5 font-mono-num text-[11px]'}
                  aria-label="SL USD Netos"
                  value={slConv !== null ? formatMicrosToDecimal(slConv.netPnlMicros) : ''}
                  onChange={(e) => {
                    applyNetUsdChange('SL', e.target.value);
                  }}
                />
              </label>
              <label className="grid gap-0.5 text-[9px] text-[var(--text-secondary)]">
                % Base
                <input
                  className={control + ' py-0.5 font-mono-num text-[11px]'}
                  aria-label="SL Porcentaje base"
                  value={slConv !== null && Number.isFinite(slConv.captureOrRoiPct) ? slConv.captureOrRoiPct.toFixed(0) : ''}
                  onChange={(e) => {
                    applyPctChange('SL', e.target.value);
                  }}
                />
              </label>
            </div>
          </div>
        </div>
      )}

      {/* Reward:Risk + Warnings */}
      <div className="flex flex-wrap items-center justify-between gap-2 font-mono-num text-[10px] text-[var(--text-secondary)] tabular-nums">
        <span>
          R:R Neta (post-fees IBKR):{' '}
          <strong className="text-[var(--text-primary)]">{netRr !== null ? `${netRr.toFixed(2)}×` : '—'}</strong>
        </span>
        {stagedExitRules != null && stagedExitRules.length > 0 && autoArmOco && (
          <span className="text-emerald-300">
            Listo para auto-armar {stagedExitRules.length} {stagedExitRules.length === 1 ? 'regla' : 'reglas'} al fill
          </span>
        )}
      </div>

      {regimeResult?.ok === true && regimeResult.warnings.length > 0 && (
        <div className="grid gap-1">
          {regimeResult.warnings.map((w) => (
            <p
              key={w}
              role="alert"
              className="rounded border border-amber-500/50 bg-amber-950/30 px-2 py-1 text-[10px] text-amber-200"
            >
              {WARNING_LABELS[w]}
            </p>
          ))}
        </div>
      )}
    </section>
  );
}
