import type {
  CollateralPositionViewDto, ComboPositionViewDto, DryRunPreviewResponseDto, EnvMode, LegIntentInput,
  LegQuoteSource, LimitWalkerConfigDto, OrderIntentRequestDto, PriceType, RuleMode, SyntheticRuleDto, UngroupedOptionPositionDto,
} from '../../../src/core/execution/index.js';

export interface ExecAccount {
  readonly env: EnvMode;
  readonly equity: string | null;
  readonly cash?: string | null;
  readonly buyingPower: string | null;
  readonly openDefinedRiskUsd: string | null;
  readonly openDefinedRiskPct: number | null;
  readonly wsConnected: boolean;
}

export interface ExecPositions {
  readonly env: EnvMode;
  readonly combos: readonly ComboPositionViewDto[];
  readonly collateral: readonly CollateralPositionViewDto[];
  readonly ungroupedOptions: readonly UngroupedOptionPositionDto[];
}

export interface ExecOrder {
  readonly orderId: string;
  readonly symbol?: string;
  readonly qty?: string;
  readonly status?: string;
  readonly filled_qty?: string;
  readonly limit_price?: string | null;
}

export interface ExecLegQuote {
  readonly symbol: string;
  readonly bid: string;
  readonly ask: string;
  readonly quoteSource: LegQuoteSource;
  readonly quoteTimestampSec: number;
}

export interface ExecComboQuote {
  readonly quotes: readonly (ExecLegQuote | null)[];
  readonly pricing: {
    readonly ok: true;
    readonly priceType: PriceType | null;
    readonly comboBidAbs: string | null;
    readonly comboMidAbs: string | null;
    readonly comboAskAbs: string | null;
    readonly comboSpreadAbs: string;
    readonly spreadPctOfMid: number | null;
  } | {
    readonly ok: false;
    readonly reason: string;
  };
}

export interface ExecPreview extends DryRunPreviewResponseDto {
  readonly signedAlpacaLimit: string | null;
}

export type RuleStructure = NonNullable<SyntheticRuleDto['structural']>;
export type RuleBranch = 'TP' | 'SL' | 'STRUCTURAL';

export interface ExecRule {
  readonly env: EnvMode;
  readonly rule_id: string;
  readonly strategy_id: string;
  readonly enabled: 0 | 1;
  readonly mode: RuleMode;
  readonly tp_close_debit_abs: string | null;
  readonly sl_close_debit_abs: string | null;
  readonly debounce_seconds: number;
  readonly structural_anchor: RuleStructure['anchor'] | null;
  readonly structural_timeframe: RuleStructure['timeframe'] | null;
  readonly structural_direction: RuleStructure['direction'] | null;
  readonly structural_level: string | null;
  readonly auto_exec_confirmed_at_utc_ms: number | null;
  readonly walker_config_json: string | null;
  readonly triggered_branch: RuleBranch | null;
  readonly triggered_at_utc_ms: number | null;
  readonly disabled_reason: string | null;
  readonly last_notice_code: string | null;
}

export type ExecRuleFields = Omit<SyntheticRuleDto, 'env' | 'ruleId' | 'structural'> & {
  readonly structural: (RuleStructure & { readonly level: string }) | null;
  readonly walkerConfig: LimitWalkerConfigDto | null;
  readonly confirmAutoExec?: true;
};

export interface ExecChainRow {
  readonly ticker: string;
  readonly strike: number;
  readonly expirationDate: string;
  readonly contractType: 'call' | 'put';
}

export interface ExecUnderlying {
  readonly optionsChain?: { readonly availableExpirations: readonly { readonly expirationDate: string }[] } | null;
  readonly volSurfaceSummary?: { readonly contracts: readonly ExecChainRow[] } | null;
  readonly marketContext?: { readonly spot?: number | null };
  readonly exposureSummary?: {
    readonly gammaFlipStatus?: string | null;
    readonly gammaFlipSpot?: number | null;
    readonly callWallStrike?: number | null;
    readonly putWallStrike?: number | null;
  } | null;
  readonly envelope?: { readonly snapshot?: { readonly metrics?: { readonly spot?: number | null } } };
}

const PREFIX = '/api/v1/exec/';

export class AlpacaExecRequestError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, options);
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { code?: unknown } | null;
    throw new AlpacaExecRequestError(response.status, typeof error?.code === 'string' ? error.code : 'EXECUTION_UNAVAILABLE');
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

function write<T>(path: string, method: 'POST' | 'PATCH' | 'DELETE', body?: object): Promise<T> {
  return request<T>(PREFIX + path, {
    method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
}

export const alpacaExecClient = {
  account: (signal: AbortSignal) => request<ExecAccount>(PREFIX + 'account', { signal }),
  positions: (signal: AbortSignal) => request<ExecPositions>(PREFIX + 'positions/grouped', { signal }),
  activeOrders: (signal: AbortSignal) => request<{ readonly env: EnvMode; readonly orders: readonly ExecOrder[] }>(
    PREFIX + 'orders/active', { signal }),
  quotes: (legs: readonly LegIntentInput[], signal: AbortSignal) =>
    request<ExecComboQuote>(PREFIX + 'quotes/combo?' + new URLSearchParams({ legs: JSON.stringify(legs) }), { signal }),
  underlying: (underlying: string, signal: AbortSignal) =>
    request<ExecUnderlying>('/api/snapshot?' + new URLSearchParams({ symbol: underlying, prefetch: '0' }), { signal }),
  chain: (underlying: string, expiry: string, signal: AbortSignal) =>
    request<{ readonly contracts: readonly ExecChainRow[] }>('/api/options/expiry?' + new URLSearchParams({
      symbol: underlying, expiration: expiry,
    }), { signal }),
  setMode: (env: EnvMode, confirmPhrase?: string) =>
    write<{ readonly env: EnvMode; readonly isLiveArmed: boolean; readonly isKillSwitchActive: boolean }>(
      'session/mode', 'POST', { env, confirmPhrase }),
  preview: (intent: OrderIntentRequestDto) => write<ExecPreview>('preview', 'POST', intent),
  closePreview: (strategyId: string, closePct: 50 | 100, priceMode: 'MID' | 'NATURAL' = 'NATURAL',
    walkerConfig?: LimitWalkerConfigDto | null) =>
    write<ExecPreview>('combos/' + encodeURIComponent(strategyId) + '/close-preview', 'POST', { closePct, priceMode, walkerConfig }),
  rules: () => request<{ readonly env: EnvMode; readonly rules: readonly ExecRule[] }>(PREFIX + 'rules'),
  createRule: (env: EnvMode, ruleId: string, fields: ExecRuleFields) =>
    write<ExecRule>('rules', 'POST', { ...fields, env, ruleId }),
  updateRule: (env: EnvMode, ruleId: string, fields: Partial<ExecRuleFields>) =>
    write<ExecRule>('rules/' + encodeURIComponent(ruleId), 'PATCH', { ...fields, env }),
  deleteRule: (ruleId: string, env: EnvMode) =>
    write<void>('rules/' + encodeURIComponent(ruleId) + '?' + new URLSearchParams({ env }), 'DELETE'),
  submit: (previewToken: string, confirmEnv: EnvMode, idempotencyKey?: string) =>
    write<{ readonly orderId: string; readonly status: string }>('submit', 'POST', { previewToken, confirmEnv, idempotencyKey }),
  metadata: (strategyId: string, patch: { readonly label?: string | null; readonly entryNetPriceSigned?: string | null }) =>
    write<ComboPositionViewDto>('combos/' + encodeURIComponent(strategyId) + '/metadata', 'PATCH', patch),
  cancel: (orderId: string) => write<void>('orders/' + encodeURIComponent(orderId), 'DELETE'),
  kill: () => write<unknown>('kill-switch', 'POST'),
};

export function alpacaExecSocketUrl(location: { readonly protocol: string; readonly host: string }): string {
  return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/exec';
}
