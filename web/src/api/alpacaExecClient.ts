import type {
  CollateralPositionViewDto, ComboPositionViewDto, DryRunPreviewResponseDto, EnvMode, LegIntentInput,
  LegQuoteSource, OrderIntentRequestDto, PriceType, UngroupedOptionPositionDto,
} from '../../../src/core/execution/index';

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
  closePreview: (strategyId: string, closePct: 50 | 100, priceMode: 'MID' | 'NATURAL' = 'NATURAL') =>
    write<ExecPreview>('combos/' + encodeURIComponent(strategyId) + '/close-preview', 'POST', { closePct, priceMode }),
  submit: (previewToken: string, confirmEnv: EnvMode) =>
    write<{ readonly orderId: string; readonly status: string }>('submit', 'POST', { previewToken, confirmEnv }),
  metadata: (strategyId: string, patch: { readonly label?: string | null; readonly entryNetPriceSigned?: string | null }) =>
    write<ComboPositionViewDto>('combos/' + encodeURIComponent(strategyId) + '/metadata', 'PATCH', patch),
  cancel: (orderId: string) => write<void>('orders/' + encodeURIComponent(orderId), 'DELETE'),
  kill: () => write<unknown>('kill-switch', 'POST'),
};

export function alpacaExecSocketUrl(location: Pick<Location, 'protocol' | 'host'>): string {
  return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/exec';
}
