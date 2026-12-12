import type { EnvMode } from '../../core/execution/index.js';

export interface AlpacaProfile {
  readonly keyId: string;
  readonly secretKey: string;
  readonly baseUrl: string;
  readonly wsUrl: string;
}

export interface AlpacaConfig {
  readonly activeMode: 'PAPER';
  readonly profiles: Readonly<Record<EnvMode, AlpacaProfile>>;
  readonly allowLiveEnv: boolean;
  readonly maxRiskPctPaper: number;
  readonly maxRiskPctLive: number;
  readonly minBpBufferPctWarn: 10;
  readonly maxComboSpreadWarnUsd: '0.15';
  readonly sqlitePath: string;
}

const PAPER_HOST = 'paper-api.alpaca.markets';
const LIVE_HOST = 'api.alpaca.markets';

function value(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const result = env[name]?.trim();
  return result === '' ? undefined : result;
}

function riskLimit(env: NodeJS.ProcessEnv, name: string, defaultValue: number): number {
  const raw = value(env, name);
  if (raw === undefined) return defaultValue;
  const percent = Number(raw);
  if (!/^[0-9]+(?:\.[0-9]{1,6})?$/.test(raw) || !Number.isFinite(percent) || percent <= 0 || percent > 100) {
    throw new Error('INVALID_EXEC_RISK_LIMIT');
  }
  return percent;
}

export function loadAlpacaConfig(env: NodeJS.ProcessEnv): AlpacaConfig {
  const profile = (mode: EnvMode, host: string): AlpacaProfile => ({
    keyId: value(env, 'ALPACA_' + mode + '_KEY_ID') ?? '',
    secretKey: value(env, 'ALPACA_' + mode + '_SECRET_KEY') ?? '',
    baseUrl: value(env, 'ALPACA_' + mode + '_BASE_URL') ?? 'https://' + host,
    wsUrl: value(env, 'ALPACA_' + mode + '_WS_URL') ?? 'wss://' + host + '/stream',
  });
  return {
    activeMode: 'PAPER', profiles: { PAPER: profile('PAPER', PAPER_HOST), LIVE: profile('LIVE', LIVE_HOST) },
    allowLiveEnv: env['EXEC_ALLOW_LIVE']?.trim().toLowerCase() === 'true',
    maxRiskPctPaper: riskLimit(env, 'EXEC_MAX_RISK_PCT_PAPER', 5),
    maxRiskPctLive: riskLimit(env, 'EXEC_MAX_RISK_PCT_LIVE', 2),
    minBpBufferPctWarn: 10, maxComboSpreadWarnUsd: '0.15',
    sqlitePath: value(env, 'EXEC_SQLITE_PATH') ?? (env['VITEST'] === 'true' ? ':memory:' : 'data/execution/alpaca_exec.sqlite'),
  };
}

export function collectAlpacaSecrets(cfg: AlpacaConfig): readonly string[] {
  return [...new Set(Object.values(cfg.profiles).flatMap(item => [item.keyId, item.secretKey])
    .filter(item => item !== ''))];
}

function validateEndpoint(raw: string, protocol: string, otherHost: string): URL {
  const url = URL.parse(raw);
  if (url === null || url.protocol !== protocol || url.username !== '' || url.password !== ''
      || url.search !== '' || url.hash !== '' || url.hostname.replace(/\.$/, '') === otherHost) {
    throw new Error('INVALID_ALPACA_ENDPOINT');
  }
  return url;
}

export function requireAlpacaProfile(cfg: AlpacaConfig, mode: EnvMode): AlpacaProfile {
  if (!['PAPER', 'LIVE'].includes(mode)) throw new Error('INVALID_ALPACA_MODE');
  const profile = cfg.profiles[mode];
  if (mode === 'LIVE') {
    if (!cfg.allowLiveEnv) throw new Error('ALPACA_LIVE_DISABLED');
    if (profile.keyId === '' || profile.secretKey === '') throw new Error('ALPACA_CREDENTIALS_MISSING');
    if (profile.keyId === cfg.profiles.PAPER.keyId || profile.keyId.startsWith('PK')
        || cfg.profiles.PAPER.baseUrl.toLowerCase().includes('//api.alpaca.markets')) {
      throw new Error('ALPACA_PROFILE_CROSSOVER');
    }
  }
  if (profile.keyId === '' || profile.secretKey === '') throw new Error('ALPACA_CREDENTIALS_MISSING');
  const otherHost = mode === 'PAPER' ? LIVE_HOST : PAPER_HOST;
  validateEndpoint(profile.baseUrl, 'https:', otherHost);
  validateEndpoint(profile.wsUrl, 'wss:', otherHost);
  return profile;
}
