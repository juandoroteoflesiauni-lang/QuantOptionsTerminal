import React, { useState } from 'react';
import { BYMA_ONLY_LOGOS, DARK_TILE_LOGOS, FUND_SPONSORS, LOCAL_LOGOS } from './companyLogoRegistry';

export type CompanyLogoSize = 'xs' | 'sm' | 'md' | 'lg';

export interface CompanyLogoProps {
  ticker: string;
  name?: string | null;
  size?: CompanyLogoSize;
  className?: string;
}

interface SizeToken {
  readonly boxClass: string;
  readonly textClass: string;
  readonly imgPadClass: string;
}

const SIZE_TOKENS: Readonly<Record<CompanyLogoSize, SizeToken>> = {
  xs: { boxClass: 'w-4 h-4', textClass: 'text-[7px]', imgPadClass: 'p-[1.5px]' },
  sm: { boxClass: 'w-5 h-5', textClass: 'text-[8px]', imgPadClass: 'p-[2px]' },
  md: { boxClass: 'w-[26px] h-[26px]', textClass: 'text-[9.5px]', imgPadClass: 'p-[2.5px]' },
  lg: { boxClass: 'w-[34px] h-[34px]', textClass: 'text-[11.5px]', imgPadClass: 'p-[3.5px]' },
};

const SYMBOL_ALIASES: Readonly<Record<string, string>> = {
  BRKB: 'BRK.B',
  VISTA: 'VIST',
  GOOG: 'GOOGL',
  'BRK-B': 'BRK.B',
  YPF: 'YPFD',
  PAM: 'PAMP',
  XYZ: 'SQ',
  'I:VIX': 'VIX',
  'DÓLAR MEP': 'MEP',
  'DOLAR MEP': 'MEP',
  'DÓLAR CCL': 'CCL',
  'DOLAR CCL': 'CCL',
  'RIESGO PAÍS': 'EMBI',
  'RIESGO PAIS': 'EMBI',
  TGS: 'TGSU2',
  TEO: 'TECO2',
  CRESY: 'CRES',
  IRS: 'IRSA',
};

const BYMA_OPTION_PREFIX_TO_UNDERLYING: Readonly<Record<string, string>> = {
  GFG: 'GGAL',
  YPF: 'YPFD',
  PAM: 'PAMP',
  BMA: 'BMA',
  SUP: 'SUPV',
  BBR: 'BBAR',
  CEP: 'CEPU',
  EDN: 'EDN',
  TGS: 'TGSU2',
  ALU: 'ALUA',
  TXA: 'TXAR',
  COM: 'COME',
  LOM: 'LOMA',
  BYM: 'BYMA',
  VAL: 'VALO',
  TEC: 'TECO2',
};

/**
 * Normaliza un símbolo arbitrario (BYMA, NYSE, índice, opción o par macro) al ticker canónico
 * del emisor. Se conserva la clave de mercado para decidir si su logo corresponde.
 */
export function normalizeLogoTicker(rawTicker: string): string {
  const upper = rawTicker.trim().toUpperCase();
  if (!upper) return '';

  const withoutPrefix = upper.replace(/^(?:AR|US|BYMA|NYSE|NASDAQ):/, '').replace(/^I:/, '')
    .replace(/:(?:CI|24HS)$/, '').trim();
  const withoutSuffix = withoutPrefix.endsWith('.BA')
    ? withoutPrefix.slice(0, -3)
    : withoutPrefix;

  const directAlias = SYMBOL_ALIASES[upper] ?? SYMBOL_ALIASES[withoutSuffix];
  if (directAlias !== undefined) {
    return directAlias;
  }

  // Opciones BYMA (ej. GFGC5000AB / YPFV42000D) -> mapear a su subyacente
  const optMatch = /^([A-Z]{3})[CV]\d/.exec(withoutSuffix);
  if (optMatch !== null) {
    const mapped = BYMA_OPTION_PREFIX_TO_UNDERLYING[optMatch[1] ?? ''];
    if (mapped !== undefined) {
      return mapped;
    }
  }

  return withoutSuffix;
}

type SvgRenderer = () => React.ReactNode;

const vixSvg: SvgRenderer = () => (
  <svg viewBox="0 0 24 24" className="w-full h-full" aria-hidden="true">
    <rect width="24" height="24" rx="12" fill="#281C0C" />
    <path d="M4.8 8.5c2.2 6.8 5.2 8 7.2 8s5-1.2 7.2-8" fill="none" stroke="#F5B544" strokeWidth="2.1" strokeLinecap="round" />
    <circle cx="12" cy="16.2" r="1.4" fill="#FDE68A" />
  </svg>
);

const fxUsdSvg: SvgRenderer = () => (
  <svg viewBox="0 0 24 24" className="w-full h-full" aria-hidden="true">
    <rect width="24" height="24" rx="12" fill="#0D251C" />
    <path d="M12 5.2v13.6M15.2 8.4c0-1.1-1.3-1.8-3.2-1.8s-3 .7-3 1.9c0 2.5 6.4 1.6 6.4 4.7 0 1.3-1.4 2.1-3.4 2.1s-3.3-.7-3.4-1.9" fill="none" stroke="#2EDC7E" strokeWidth="1.9" strokeLinecap="round" />
  </svg>
);

const embiSvg: SvgRenderer = () => (
  <svg viewBox="0 0 24 24" className="w-full h-full" aria-hidden="true">
    <rect width="24" height="24" rx="12" fill="#29141C" />
    <path d="M5.5 16l3.5-4 3 2.5 5.5-6.5" fill="none" stroke="#FF5468" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="17.5" cy="8" r="1.6" fill="#FF8A9B" />
  </svg>
);

const MACRO_ICONS: Readonly<Record<string, SvgRenderer>> = {
  VIX: vixSvg,
  MEP: fxUsdSvg,
  CCL: fxUsdSvg,
  EMBI: embiSvg,
};

interface DeterministicPalette {
  readonly bgHex: string;
  readonly borderHex: string;
  readonly textHex: string;
}

const MONOGRAM_PALETTES: readonly DeterministicPalette[] = [
  { bgHex: '#1D1838', borderHex: '#4C3D8F', textHex: '#C4B5FD' },
  { bgHex: '#102438', borderHex: '#255B8C', textHex: '#7DD3FC' },
  { bgHex: '#0E281E', borderHex: '#1F6347', textHex: '#6EE7B7' },
  { bgHex: '#2C200E', borderHex: '#6E4C1B', textHex: '#FCD34D' },
  { bgHex: '#2D1520', borderHex: '#6E2B48', textHex: '#FDA4AF' },
  { bgHex: '#142238', borderHex: '#2D528A', textHex: '#93C5FD' },
  { bgHex: '#122929', borderHex: '#246666', textHex: '#5EEAD4' },
  { bgHex: '#251736', borderHex: '#5A3286', textHex: '#D8B4FE' },
];

function getDeterministicPalette(symbol: string): DeterministicPalette {
  let hash = 2166136261;
  for (let i = 0; i < symbol.length; i += 1) {
    hash ^= symbol.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const idx = Math.abs(hash) % MONOGRAM_PALETTES.length;
  return MONOGRAM_PALETTES[idx] ?? MONOGRAM_PALETTES[0]!;
}

const MACRO_MONOGRAM_OVERRIDES: Readonly<Record<string, string>> = {
  'BANCOS AR': 'BNC',
  'ENERGÍA AR': 'ENE',
  'ENERGIA AR': 'ENE',
  'REGULADAS AR': 'REG',
  'PANEL LÍDER': 'MRV',
  'PANEL LIDER': 'MRV',
};

function formatMonogramChars(rawTicker: string, normalizedTicker: string): string {
  const upperRaw = rawTicker.trim().toUpperCase();
  const macroAbbr = MACRO_MONOGRAM_OVERRIDES[upperRaw];
  if (macroAbbr !== undefined) {
    return macroAbbr;
  }
  const compact = normalizedTicker.replace(/[^A-Z0-9]/g, '');
  if (compact.length === 0) {
    return '?';
  }
  if (compact.length <= 3) {
    return compact;
  }
  return compact.slice(0, 3);
}

// Only names in the reviewed manifest may form a path. Unknown symbols never request a remote icon.
export function resolveCompanyLogo(ticker: string, normalized = normalizeLogoTicker(ticker)): string | null {
  if (/^(?:US|NYSE|NASDAQ):/i.test(ticker.trim()) && BYMA_ONLY_LOGOS.has(normalized)) return null;
  const asset = FUND_SPONSORS[normalized] ?? normalized;
  return LOCAL_LOGOS.has(asset) ? asset : null;
}

export const CompanyLogo: React.FC<CompanyLogoProps> = ({
  ticker,
  name,
  size = 'sm',
  className = '',
}) => {
  const [failed, setFailed] = useState<string | null>(null);
  const normalized = normalizeLogoTicker(ticker);
  const asset = resolveCompanyLogo(ticker, normalized);
  const token = SIZE_TOKENS[size];
  const baseBoxClass = `rounded-full border border-[var(--qot-line)] overflow-hidden shrink-0 flex items-center justify-center select-none ${token.boxClass}`;
  const altLabel = name ? `${ticker} (${name})` : ticker;

  const vectorRenderer = MACRO_ICONS[normalized];
  if (vectorRenderer !== undefined) {
    return (
      <span
        className={`${baseBoxClass} ${className}`}
        title={altLabel}
        aria-label={altLabel}
      >
        {vectorRenderer()}
      </span>
    );
  }

  if (asset && failed !== asset) {
    const source = '/assets/qot-logo-' + asset.toLowerCase() + '.png';
    const label = FUND_SPONSORS[normalized] ? altLabel + ' · Emisor ' + asset : altLabel;
    return (
      <span
        className={`${baseBoxClass} ${DARK_TILE_LOGOS.has(asset) ? 'bg-[#161616]' : 'bg-white'} ${className}`}
        title={label}
      >
        <img
          key={asset}
          src={source}
          alt={ticker}
          loading="lazy"
          decoding="async"
          className={`w-full h-full object-contain ${token.imgPadClass}`}
          onError={() => setFailed(asset)}
        />
      </span>
    );
  }

  // Símbolo nuevo sin identidad verificada o recurso local no disponible.
  const monoChars = formatMonogramChars(ticker, normalized);
  const palette = getDeterministicPalette(normalized || ticker);

  return (
    <span
      className={`${baseBoxClass} font-mono-num font-bold tracking-tight leading-none ${token.textClass} ${className}`}
      style={{
        backgroundColor: palette.bgHex,
        borderColor: palette.borderHex,
        color: palette.textHex,
      }}
      title={altLabel}
      aria-label={altLabel}
    >
      {monoChars}
    </span>
  );
};

export default CompanyLogo;
