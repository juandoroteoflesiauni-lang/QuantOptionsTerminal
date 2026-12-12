import React, { useState } from 'react';
import './companyLogo.css';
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
}

const SIZE_TOKENS: Readonly<Record<CompanyLogoSize, SizeToken>> = {
  xs: { boxClass: 'w-4 h-4', textClass: 'text-[7px]' },
  sm: { boxClass: 'w-5 h-5', textClass: 'text-[8px]' },
  md: { boxClass: 'w-[26px] h-[26px]', textClass: 'text-[9.5px]' },
  lg: { boxClass: 'w-[34px] h-[34px]', textClass: 'text-[11.5px]' },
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
    <path d="M4.8 8.5c2.2 6.8 5.2 8 7.2 8s5-1.2 7.2-8" fill="none" stroke="#F5B544" strokeWidth="2.1" strokeLinecap="round" />
    <circle cx="12" cy="16.2" r="1.4" fill="#FDE68A" />
  </svg>
);

const fxUsdSvg: SvgRenderer = () => (
  <svg viewBox="0 0 24 24" className="w-full h-full" aria-hidden="true">
    <path d="M12 5.2v13.6M15.2 8.4c0-1.1-1.3-1.8-3.2-1.8s-3 .7-3 1.9c0 2.5 6.4 1.6 6.4 4.7 0 1.3-1.4 2.1-3.4 2.1s-3.3-.7-3.4-1.9" fill="none" stroke="#2EDC7E" strokeWidth="1.9" strokeLinecap="round" />
  </svg>
);

const embiSvg: SvgRenderer = () => (
  <svg viewBox="0 0 24 24" className="w-full h-full" aria-hidden="true">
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

// Only reviewed PNGs with an embedded plate need a knockout. Keep original
// transparency for every other mark, including intrinsically circular logos.
const MATTE: Readonly<Record<string, string>> = {
  ASML: 'paper', BMA: 'paper', BYMA: 'paper', CEPU: 'paper', CRWV: 'paper', DUOL: 'paper',
  ETN: 'paper', GEV: 'paper', GGAL: 'paper', GILD: 'paper',
  LEDE: 'paper', LRCX: 'paper', METR: 'paper', RXRX: 'paper', SMR: 'paper',
  SUPV: 'paper', TGNO4: 'paper', TXAR: 'paper', VALO: 'paper', VIXY: 'paper',
  VKTX: 'paper', VST: 'paper',
  AAPL: 'black', GS: 'black', QBTS: 'black', U: 'black', FCX: 'cyan',
  ARM: 'blue', BBAR: 'blue', BPAT: 'blue', 'BRK.B': 'blue', COME: 'blue', CRES: 'blue',
  EDN: 'blue', LUNR: 'blue', MIRG: 'blue', NOC: 'blue', TEM: 'blue', TRAN: 'blue', YPFD: 'blue',
  AGRO: 'yellow', LOMA: 'red', VRT: 'red', WFC: 'red',
  ALUA: 'gray', VIST: 'violet', WULF: 'night', HIMS: 'beige', ISHARES: 'green',
  NBIS: 'lime', AI: 'cutout', PATH: 'path', PAMP: 'pampa', HARG: 'holcim',
};

// Neutral artwork uses the opposite ink on contrasting surfaces. A few
// transparent multicolor files need just their black or white lettering lifted.
const MONO_MARKS = new Set(['black', 'blue', 'red', 'yellow', 'gray', 'violet', 'green', 'beige', 'lime']);
const DARK_INK = new Set(['CRWV', 'GLOB', 'HARG', 'INTC', 'MS', 'PLTR', 'RKLB']);
const LIGHT_INK = new Set([...DARK_TILE_LOGOS, 'AI', 'CORZ', 'PAMP', 'WULF']);
const NAVY_MARKS = new Set(['AA', 'ABBV', 'ANET', 'ASML', 'BA', 'BMA', 'C', 'GD', 'ISRG',
  'LRCX', 'NUE', 'NVO', 'SMR', 'TECO2', 'V']);

// The first three rows are identity. The fourth extracts coverage from a
// channel that separates the mark from its own baked-in background.
const ALPHA_ROWS = {
  paper: '-.84 -.84 -.84 0 2.39',
  black: '-.4 -.4 -.4 0 1.14',
  yellow: '0 0 1.35 0 -.35',
  cyan: '0 0 1.14 0 0',
  blue: '1.35 0 0 0 -0.34',
  red: '0 0 1.23 0 -0.23',
  gray: '2.32 0 0 0 -1.32',
  violet: '0 1.44 0 0 -0.44',
  night: '1.5 1.5 1.5 0 -0.67',
  beige: '0 -1.17 0 0 1',
  green: '0 -1.25 0 0 1',
  lime: '0 -1.21 0 0 1.21',
};

export const CompanyLogoFilters = React.memo(function CompanyLogoFilters() {
  return (
    <svg aria-hidden="true" width="0" height="0" className="absolute pointer-events-none" focusable="false">
      <defs colorInterpolationFilters="sRGB">
        {Object.entries(ALPHA_ROWS).map(([id, alpha]) => (
          <filter key={id} id={'qot-mark-' + id} x="0" y="0" width="100%" height="100%">
            <feColorMatrix values={'1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  ' + alpha} />
          </filter>
        ))}
        {/* Two source files encode the glyph as negative space. */}
        <filter id="qot-mark-cutout" x="0" y="0" width="100%" height="100%">
          <feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 -1 1" />
        </filter>
        <filter id="qot-mark-path" x="0" y="0" width="100%" height="100%">
          <feColorMatrix values="0 0 0 0 .98  0 0 0 0 .27  0 0 0 0 .055  0 0 0 -1 1" />
        </filter>
        {/* Preserve both light and dark strokes on a flat chromatic plate. */}
        {Object.entries({ pampa: '#00a7f3', holcim: '#f2353b' }).map(([id, color]) => (
          <filter key={id} id={'qot-mark-' + id} x="0" y="0" width="100%" height="100%">
            <feFlood floodColor={color} />
            <feBlend in2="SourceGraphic" mode="difference" />
            <feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  1.4 1.4 1.4 0 -.035" result="coverage" />
            <feComposite in="SourceGraphic" in2="coverage" operator="in" />
          </filter>
        ))}
        <filter id="qot-mark-on-dark">
          <feColorMatrix values="0 0 0 0 .95  0 0 0 0 .95  0 0 0 0 .95  -1.25 -1.25 -1.25 1 0.48" />
          <feComposite in2="SourceGraphic" operator="atop" />
        </filter>
        <filter id="qot-mark-on-light">
          <feColorMatrix values="0 0 0 0 .08  0 0 0 0 .11  0 0 0 0 .15  2 2 2 1 -6" />
          <feComposite in2="SourceGraphic" operator="atop" />
        </filter>
      </defs>
    </svg>
  );
});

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
  const baseBoxClass = `qot-company-logo shrink-0 flex items-center justify-center select-none ${token.boxClass}`;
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
    const matte = MATTE[asset];
    const tone = matte && MONO_MARKS.has(matte) ? 'mono'
      : DARK_INK.has(asset) ? 'ink'
      : LIGHT_INK.has(asset) ? 'reverse'
      : NAVY_MARKS.has(asset) ? 'navy' : undefined;
    const source = '/assets/qot-logo-' + asset.toLowerCase() + '.png';
    const label = FUND_SPONSORS[normalized] ? altLabel + ' · Emisor ' + asset : altLabel;
    return (
      <span
        className={`${baseBoxClass} ${className}`}
        title={label}
      >
        <img
          key={asset}
          src={source}
          alt={ticker}
          loading="lazy"
          decoding="async"
          className="w-full h-full object-contain"
          data-ink={tone}
          style={matte ? { '--qot-matte': `url(#qot-mark-${matte})` } as React.CSSProperties : undefined}
          onError={() => setFailed(asset)}
        />
      </span>
    );
  }

  // Símbolo nuevo sin identidad verificada o recurso local no disponible.
  const monoChars = formatMonogramChars(ticker, normalized);

  return (
    <span
      className={`${baseBoxClass} font-mono-num font-bold tracking-tight leading-none ${token.textClass} ${className}`}
      title={altLabel}
      aria-label={altLabel}
    >
      {monoChars}
    </span>
  );
};

export default CompanyLogo;
