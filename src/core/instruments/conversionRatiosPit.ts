/**
 * Pieza P1-4 — Registro versionado Point-in-Time (PIT) de ratios de conversión ADR y CEDEAR.
 *
 * Convención dimensional única:
 *   conversionRatio = unidades locales BYMA equivalentes a 1 unidad del instrumento US.
 *   CCL implícito   = precioLocal * conversionRatio / precioUS
 *   Precio ARS par  = precioUS * CCL / conversionRatio
 *
 * Reglas estrictas:
 * - Intervalos semiabiertos `[validFrom, validTo)` en fechas civiles locales de vigencia (`America/Argentina/Buenos_Aires`).
 * - Cero retroproyección silenciosa antes de `validFrom` o en huecos de cobertura (`NaN` interno, `null` en DTO).
 * - Rechazo explícito de entradas temporales ambiguas (sin zona horaria en timestamps ISO) o inválidas.
 * - Prohibido utilizar el identificador reservado de Ornstein-Uhlenbeck para ratios de instrumentos.
 */

import { getBuenosAiresParts, parseCivilDateKey } from '../ggal/types.js';

export type InstrumentConversionType = 'ADR' | 'CEDEAR';

export interface ConversionRatioPitEntry {
  readonly symbol: string;
  readonly instrumentType: InstrumentConversionType;
  readonly usSymbol: string;
  readonly conversionRatio: number;
  readonly validFrom: string;
  readonly validTo: string | null;
  readonly sourceRef: string;
  readonly corporateActionNote: string;
  readonly knownFromUtcIso?: string;
}

export type ConversionRatioPitStatus =
  | 'VERIFIED_PIT'
  | 'UNRESOLVED_BEFORE_COVERAGE'
  | 'UNKNOWN_SYMBOL';

export type ConversionRatioDiagnosticReason =
  | 'INVALID_SYMBOL'
  | 'UNKNOWN_SYMBOL'
  | 'INVALID_AS_OF_DATE'
  | 'AMBIGUOUS_TIMESTAMP_NO_TZ'
  | 'BEFORE_VERIFIED_COVERAGE'
  | 'COVERAGE_GAP'
  | 'AFTER_COVERAGE_ENDED'
  | 'KNOWN_FROM_NOT_YET_AVAILABLE';

export interface ConversionRatioPitResolution {
  readonly symbol: string;
  readonly usSymbol: string | null;
  readonly instrumentType: InstrumentConversionType | null;
  /** Valor numérico interno (`NaN` cuando `status !== 'VERIFIED_PIT'`). */
  readonly conversionRatio: number;
  /** Proyección segura para DTOs JSON (`null` cuando `status !== 'VERIFIED_PIT'`). */
  readonly dtoConversionRatio: number | null;
  readonly status: ConversionRatioPitStatus;
  readonly validFrom: string | null;
  readonly validTo: string | null;
  readonly effectiveDateArt: string | null;
  readonly sourceRef: string | null;
  readonly corporateActionNote: string | null;
  readonly knownFromUtcIso: string | null;
  readonly publicationTimeVerified: boolean;
  readonly diagnosticReason: ConversionRatioDiagnosticReason | null;
}

export interface ConversionRatioTableValidationIssue {
  readonly index: number;
  readonly symbol: string;
  readonly code:
    | 'EMPTY_METADATA'
    | 'INVALID_RATIO'
    | 'INVALID_VALID_FROM'
    | 'INVALID_VALID_TO'
    | 'INVALID_KNOWN_FROM'
    | 'INVERTED_OR_EMPTY_INTERVAL'
    | 'OVERLAPPING_INTERVAL'
    | 'MULTIPLE_OPEN_INTERVALS';
  readonly message: string;
}

export interface ConversionRatioTableValidationResult {
  readonly valid: boolean;
  readonly issues: readonly ConversionRatioTableValidationIssue[];
}

const CIVIL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const EXPLICIT_TZ_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function isValidCivilDate(dateStr: string): boolean {
  return CIVIL_DATE_RE.test(dateStr) && Number.isFinite(parseCivilDateKey(dateStr));
}

interface ParsedEffectiveInput {
  readonly ok: true;
  readonly effectiveDateArt: string;
  readonly queryEpochMs: number | null;
}

interface RejectedEffectiveInput {
  readonly ok: false;
  readonly reason: 'INVALID_AS_OF_DATE' | 'AMBIGUOUS_TIMESTAMP_NO_TZ';
}

/**
 * Distingue explícitamente:
 * 1) Fecha civil `YYYY-MM-DD` (interpretada directamente como fecha de vigencia local).
 * 2) Timestamp ISO-8601 con `Z` u offset explícito `±HH:MM`, derivando la fecha local en `America/Argentina/Buenos_Aires`.
 * Rechaza cualquier cadena ambigua o inválida sin recurrir al reloj del sistema ni a `.toISOString().slice(0, 10)`.
 */
export function parseEffectiveConversionDateArt(
  asOfDateUtcIso: string,
): ParsedEffectiveInput | RejectedEffectiveInput {
  if (typeof asOfDateUtcIso !== 'string') {
    return { ok: false, reason: 'INVALID_AS_OF_DATE' };
  }
  const trimmed = asOfDateUtcIso.trim();
  if (trimmed === '') {
    return { ok: false, reason: 'INVALID_AS_OF_DATE' };
  }

  if (CIVIL_DATE_RE.test(trimmed)) {
    if (!isValidCivilDate(trimmed)) {
      return { ok: false, reason: 'INVALID_AS_OF_DATE' };
    }
    return { ok: true, effectiveDateArt: trimmed, queryEpochMs: null };
  }

  // Si parece timestamp con `T` o espacio pero carece de `Z` u offset explícito `±HH:MM` -> ambiguo
  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(trimmed) && !EXPLICIT_TZ_ISO_RE.test(trimmed)) {
    return { ok: false, reason: 'AMBIGUOUS_TIMESTAMP_NO_TZ' };
  }

  const isoMatch = EXPLICIT_TZ_ISO_RE.exec(trimmed);
  if (isoMatch === null) {
    return { ok: false, reason: 'INVALID_AS_OF_DATE' };
  }

  const datePart = `${isoMatch[1] ?? ''}-${isoMatch[2] ?? ''}-${isoMatch[3] ?? ''}`;
  if (!isValidCivilDate(datePart)) {
    return { ok: false, reason: 'INVALID_AS_OF_DATE' };
  }

  const hh = Number(isoMatch[4]);
  const mm = Number(isoMatch[5]);
  const ss = Number(isoMatch[6]);
  const tzToken = isoMatch[8] ?? '';
  const offH = isoMatch[10] !== undefined ? Number(isoMatch[10]) : 0;
  const offM = isoMatch[11] !== undefined ? Number(isoMatch[11]) : 0;
  if (hh > 23 || mm > 59 || ss > 59 || offH > 23 || offM > 59) {
    return { ok: false, reason: 'INVALID_AS_OF_DATE' };
  }
  if (tzToken === '-00:00') {
    return { ok: false, reason: 'AMBIGUOUS_TIMESTAMP_NO_TZ' };
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    return { ok: false, reason: 'INVALID_AS_OF_DATE' };
  }
  const utcSec = Math.floor(parsedMs / 1_000);
  if (utcSec < 0) {
    return { ok: false, reason: 'INVALID_AS_OF_DATE' };
  }

  const artParts = getBuenosAiresParts(utcSec);
  return {
    ok: true,
    effectiveDateArt: artParts.dateKey,
    queryEpochMs: parsedMs,
  };
}

/**
 * Valida la integridad estructural y temporal de una tabla de `ConversionRatioPitEntry`:
 * rechaza fechas inválidas, ratios no positivos o no finitos, intervalos invertidos/vacíos,
 * intervalos solapados y múltiples tramos abiertos para un mismo símbolo.
 */
export function validateConversionRatioPitTable(
  entries: readonly ConversionRatioPitEntry[],
): ConversionRatioTableValidationResult {
  const issues: ConversionRatioTableValidationIssue[] = [];
  const bySymbol = new Map<string, Array<{ readonly index: number; readonly entry: ConversionRatioPitEntry }>>();

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry === undefined) continue;
    const sym = entry.symbol.trim().toUpperCase();

    const rawInstType: string = entry.instrumentType;
    if (
      sym === '' ||
      entry.usSymbol.trim() === '' ||
      entry.sourceRef.trim() === '' ||
      entry.corporateActionNote.trim() === '' ||
      (rawInstType !== 'ADR' && rawInstType !== 'CEDEAR')
    ) {
      issues.push({
        index: i,
        symbol: sym || '<EMPTY>',
        code: 'EMPTY_METADATA',
        message: `Entry #${String(i)} has missing or invalid metadata fields`,
      });
    }

    if (!Number.isFinite(entry.conversionRatio) || entry.conversionRatio <= 0) {
      issues.push({
        index: i,
        symbol: sym,
        code: 'INVALID_RATIO',
        message: `Entry #${String(i)} (${sym}) has non-positive or non-finite conversionRatio=${String(entry.conversionRatio)}`,
      });
    }

    const validFromOk = isValidCivilDate(entry.validFrom);
    if (!validFromOk) {
      issues.push({
        index: i,
        symbol: sym,
        code: 'INVALID_VALID_FROM',
        message: `Entry #${String(i)} (${sym}) has invalid validFrom=${entry.validFrom}`,
      });
    }

    const validToOk = entry.validTo === null || isValidCivilDate(entry.validTo);
    if (!validToOk) {
      issues.push({
        index: i,
        symbol: sym,
        code: 'INVALID_VALID_TO',
        message: `Entry #${String(i)} (${sym}) has invalid validTo=${entry.validTo}`,
      });
    }

    if (entry.knownFromUtcIso !== undefined) {
      const kf = parseEffectiveConversionDateArt(entry.knownFromUtcIso);
      if (!kf.ok || kf.queryEpochMs === null) {
        issues.push({
          index: i,
          symbol: sym,
          code: 'INVALID_KNOWN_FROM',
          message: `Entry #${String(i)} (${sym}) has invalid knownFromUtcIso=${entry.knownFromUtcIso}`,
        });
      }
    }

    if (validFromOk && entry.validTo !== null && validToOk && entry.validTo <= entry.validFrom) {
      issues.push({
        index: i,
        symbol: sym,
        code: 'INVERTED_OR_EMPTY_INTERVAL',
        message: `Entry #${String(i)} (${sym}) has inverted or empty interval [${entry.validFrom}, ${entry.validTo})`,
      });
    }

    if (sym !== '' && validFromOk && validToOk) {
      const list = bySymbol.get(sym) ?? [];
      list.push({ index: i, entry });
      bySymbol.set(sym, list);
    }
  }

  for (const [sym, rawList] of bySymbol.entries()) {
    const sorted = [...rawList].sort((a, b) => {
      const cmp = a.entry.validFrom.localeCompare(b.entry.validFrom);
      if (cmp !== 0) return cmp;
      const aTo = a.entry.validTo ?? '9999-99-99';
      const bTo = b.entry.validTo ?? '9999-99-99';
      return aTo.localeCompare(bTo);
    });

    let openCount = 0;
    for (let j = 0; j < sorted.length; j += 1) {
      const curr = sorted[j];
      if (curr === undefined) continue;
      if (curr.entry.validTo === null) {
        openCount += 1;
        if (openCount > 1) {
          issues.push({
            index: curr.index,
            symbol: sym,
            code: 'MULTIPLE_OPEN_INTERVALS',
            message: `Symbol ${sym} has multiple open-ended intervals (validTo = null)`,
          });
        }
      }
      if (j > 0) {
        const prev = sorted[j - 1];
        if (prev !== undefined) {
          if (prev.entry.validTo === null || prev.entry.validTo > curr.entry.validFrom) {
            issues.push({
              index: curr.index,
              symbol: sym,
              code: 'OVERLAPPING_INTERVAL',
              message: `Symbol ${sym} has overlapping intervals [${prev.entry.validFrom}, ${String(prev.entry.validTo)}) and [${curr.entry.validFrom}, ${String(curr.entry.validTo)})`,
            });
          }
        }
      }
    }
  }

  return {
    valid: issues.length === 0,
    issues,
  };
}

/**
 * Crea un resolver PIT determinista a partir de una tabla validada de `ConversionRatioPitEntry`.
 * Lanza excepción en construcción si la tabla viola invariantes estructurales o de intervalos.
 */
export function createConversionRatioPitResolver(entries: readonly ConversionRatioPitEntry[]): {
  readonly resolve: (symbol: string, asOfDateUtcIso: string) => ConversionRatioPitResolution;
  readonly getEntriesForSymbol: (symbol: string) => readonly ConversionRatioPitEntry[];
  readonly entries: readonly ConversionRatioPitEntry[];
} {
  const validation = validateConversionRatioPitTable(entries);
  if (!validation.valid) {
    const summary = validation.issues.map((iss) => `${iss.code}: ${iss.message}`).join('; ');
    throw new Error(`Invalid ConversionRatioPitEntry table: ${summary}`);
  }

  const bySymbol = new Map<string, readonly ConversionRatioPitEntry[]>();
  const grouped = new Map<string, ConversionRatioPitEntry[]>();
  for (const entry of entries) {
    const sym = entry.symbol.trim().toUpperCase();
    const list = grouped.get(sym) ?? [];
    list.push({
      ...entry,
      symbol: sym,
      usSymbol: entry.usSymbol.trim().toUpperCase(),
    });
    grouped.set(sym, list);
  }
  for (const [sym, list] of grouped.entries()) {
    list.sort((a, b) => a.validFrom.localeCompare(b.validFrom));
    bySymbol.set(sym, list);
  }

  const unresolved = (
    symbol: string,
    status: ConversionRatioPitStatus,
    diagnosticReason: ConversionRatioDiagnosticReason,
    effectiveDateArt: string | null,
    sampleEntry?: ConversionRatioPitEntry,
  ): ConversionRatioPitResolution => ({
    symbol,
    usSymbol: sampleEntry?.usSymbol ?? null,
    instrumentType: sampleEntry?.instrumentType ?? null,
    conversionRatio: Number.NaN,
    dtoConversionRatio: null,
    status,
    validFrom: null,
    validTo: null,
    effectiveDateArt,
    sourceRef: null,
    corporateActionNote: null,
    knownFromUtcIso: null,
    publicationTimeVerified: false,
    diagnosticReason,
  });

  const resolve = (symbol: string, asOfDateUtcIso: string): ConversionRatioPitResolution => {
    if (typeof symbol !== 'string' || symbol.trim() === '') {
      return unresolved('', 'UNKNOWN_SYMBOL', 'INVALID_SYMBOL', null);
    }
    const normSymbol = symbol.trim().toUpperCase();
    const tranches = bySymbol.get(normSymbol);
    const parsedDate = parseEffectiveConversionDateArt(asOfDateUtcIso);

    if (tranches === undefined || tranches.length === 0) {
      return unresolved(
        normSymbol,
        'UNKNOWN_SYMBOL',
        'UNKNOWN_SYMBOL',
        parsedDate.ok ? parsedDate.effectiveDateArt : null,
      );
    }

    const firstTranche = tranches[0];
    if (!parsedDate.ok) {
      return unresolved(
        normSymbol,
        'UNRESOLVED_BEFORE_COVERAGE',
        parsedDate.reason,
        null,
        firstTranche,
      );
    }

    const { effectiveDateArt, queryEpochMs } = parsedDate;

    for (const tranche of tranches) {
      const inRange =
        effectiveDateArt >= tranche.validFrom &&
        (tranche.validTo === null || effectiveDateArt < tranche.validTo);
      if (!inRange) {
        continue;
      }

      if (tranche.knownFromUtcIso !== undefined && queryEpochMs !== null) {
        const knownParsed = Date.parse(tranche.knownFromUtcIso);
        if (Number.isFinite(knownParsed) && queryEpochMs < knownParsed) {
          return unresolved(
            normSymbol,
            'UNRESOLVED_BEFORE_COVERAGE',
            'KNOWN_FROM_NOT_YET_AVAILABLE',
            effectiveDateArt,
            tranche,
          );
        }
      }

      return {
        symbol: normSymbol,
        usSymbol: tranche.usSymbol,
        instrumentType: tranche.instrumentType,
        conversionRatio: tranche.conversionRatio,
        dtoConversionRatio: tranche.conversionRatio,
        status: 'VERIFIED_PIT',
        validFrom: tranche.validFrom,
        validTo: tranche.validTo,
        effectiveDateArt,
        sourceRef: tranche.sourceRef,
        corporateActionNote: tranche.corporateActionNote,
        knownFromUtcIso: tranche.knownFromUtcIso ?? null,
        publicationTimeVerified: tranche.knownFromUtcIso !== undefined,
        diagnosticReason: null,
      };
    }

    if (firstTranche !== undefined && effectiveDateArt < firstTranche.validFrom) {
      return unresolved(
        normSymbol,
        'UNRESOLVED_BEFORE_COVERAGE',
        'BEFORE_VERIFIED_COVERAGE',
        effectiveDateArt,
        firstTranche,
      );
    }

    const lastTranche = tranches[tranches.length - 1];
    if (
      lastTranche !== undefined &&
      lastTranche.validTo !== null &&
      effectiveDateArt >= lastTranche.validTo
    ) {
      return unresolved(
        normSymbol,
        'UNRESOLVED_BEFORE_COVERAGE',
        'AFTER_COVERAGE_ENDED',
        effectiveDateArt,
        lastTranche,
      );
    }

    return unresolved(
      normSymbol,
      'UNRESOLVED_BEFORE_COVERAGE',
      'COVERAGE_GAP',
      effectiveDateArt,
      firstTranche,
    );
  };

  return {
    resolve,
    getEntriesForSymbol: (symbol: string): readonly ConversionRatioPitEntry[] =>
      bySymbol.get(symbol.trim().toUpperCase()) ?? [],
    entries: [...entries],
  };
}

const COMAFI_JAN2024_REF =
  'Banco Comafi / CNV Resolución modificación de ratios de 30 programas de CEDEARs (ex-date 2024-01-24) y tabla oficial de programas CEDEAR';

const COMAFI_PADRON_2024_REF =
  'Banco Comafi — Tabla oficial de Programas de CEDEARs vigentes (verificado desde corte 2024-01-24)';

/**
 * Tabla canónica versionada de ratios de conversión ADR (BYMA/NYSE-Nasdaq) y CEDEAR (Banco Comafi/BYMA).
 *
 * Notas documentales clave:
 * - `AAPL`: `10:1` en `[2020-08-31, 2024-01-24)` (post-split 4:1 Apple con emisión proporcional Comafi) y `20:1` desde `2024-01-24`.
 * - `MELI`: `60:1` en `[2020-08-18, 2024-01-24)` y `120:1` desde `2024-01-24`.
 * - `NVDA`: `24:1` verificado desde `2024-06-10` (ajuste Banco Comafi ISIN ARBCOM460184 tras split 10:1 de NVIDIA Corp.); fechas previas no se deducen sin aviso primario completo.
 * - `SPY`: lanzado en BYMA el `2022-01-18` con ratio `20:1` (`[2022-01-18, 2026-05-29)`) y actualizado a `60:1` desde `2026-05-29` (split 3x1 CEDEAR SPY dispuesto por BYMA / Banco Comafi).
 * - `ABEV` (`1/3`), `ARCO` (`1/2`), `AXIAY` (`1/4`): ratios fraccionarios exactos en punto flotante IEEE-754 sin redondeo artificial.
 */
export const CANONICAL_CONVERSION_RATIOS_PIT: readonly ConversionRatioPitEntry[] = [
  // ======================== ADRs Argentinos (BYMA <-> NYSE / Nasdaq) ========================
  {
    symbol: 'GGAL',
    instrumentType: 'ADR',
    usSymbol: 'GGAL',
    conversionRatio: 10,
    validFrom: '2000-07-25',
    validTo: null,
    sourceRef: 'SEC Form F-1 / Bank of New York Mellon Deposit Agreement — Grupo Financiero Galicia ADS (1 ADS = 10 acciones Clase B)',
    corporateActionNote: 'Programa ADR original sin cambios de ratio (10 acciones ordinarias BYMA por 1 ADS Nasdaq)',
  },
  {
    symbol: 'YPFD',
    instrumentType: 'ADR',
    usSymbol: 'YPF',
    conversionRatio: 1,
    validFrom: '1993-06-29',
    validTo: null,
    sourceRef: 'SEC Form F-1 / Bank of New York Mellon Deposit Agreement — YPF S.A. ADS (1 ADS = 1 acción Clase D)',
    corporateActionNote: 'Paridad directa 1 acción Clase D BYMA por 1 ADS NYSE',
  },
  {
    symbol: 'PAMP',
    instrumentType: 'ADR',
    usSymbol: 'PAM',
    conversionRatio: 25,
    validFrom: '2009-10-09',
    validTo: null,
    sourceRef: 'SEC Form 20-F / The Bank of New York Mellon — Pampa Energía S.A. ADS (1 ADS = 25 acciones ordinarias)',
    corporateActionNote: 'Listado NYSE 2009-10-09 con equivalencia constante de 25 acciones BYMA por 1 ADS',
  },
  {
    symbol: 'BMA',
    instrumentType: 'ADR',
    usSymbol: 'BMA',
    conversionRatio: 10,
    validFrom: '2006-03-24',
    validTo: null,
    sourceRef: 'SEC Form 20-F / Bank of New York Mellon — Banco Macro S.A. ADS (1 ADS = 10 acciones Clase B)',
    corporateActionNote: 'Listado NYSE 2006-03-24 con equivalencia constante de 10 acciones BYMA por 1 ADS',
  },
  {
    symbol: 'SUPV',
    instrumentType: 'ADR',
    usSymbol: 'SUPV',
    conversionRatio: 5,
    validFrom: '2016-05-19',
    validTo: null,
    sourceRef: 'SEC Form F-1 / Bank of New York Mellon — Grupo Supervielle S.A. ADS (1 ADS = 5 acciones Clase B)',
    corporateActionNote: 'IPO NYSE 2016-05-19 con equivalencia constante de 5 acciones BYMA por 1 ADS',
  },
  {
    symbol: 'BBAR',
    instrumentType: 'ADR',
    usSymbol: 'BBAR',
    conversionRatio: 3,
    validFrom: '1993-12-13',
    validTo: null,
    sourceRef: 'SEC Form 20-F / Bank of New York Mellon — BBVA Argentina S.A. ADS (1 ADS = 3 acciones ordinarias)',
    corporateActionNote: 'Programa ADS NYSE (ex-BFR, cambio de ticker a BBAR sin alteración del ratio 3:1)',
  },
  {
    symbol: 'CEPU',
    instrumentType: 'ADR',
    usSymbol: 'CEPU',
    conversionRatio: 10,
    validFrom: '2018-02-02',
    validTo: null,
    sourceRef: 'SEC Form F-1 / JPMorgan Chase Bank Deposit Agreement — Central Puerto S.A. ADS (1 ADS = 10 acciones)',
    corporateActionNote: 'IPO NYSE 2018-02-02 con equivalencia constante de 10 acciones BYMA por 1 ADS',
  },
  {
    symbol: 'TGSU2',
    instrumentType: 'ADR',
    usSymbol: 'TGS',
    conversionRatio: 5,
    validFrom: '1994-11-17',
    validTo: null,
    sourceRef: 'SEC Form 20-F / Bank of New York Mellon — Transportadora de Gas del Sur S.A. ADS (1 ADS = 5 acciones Clase B)',
    corporateActionNote: 'Programa ADS NYSE con equivalencia constante de 5 acciones Clase B BYMA por 1 ADS',
  },
  {
    symbol: 'EDN',
    instrumentType: 'ADR',
    usSymbol: 'EDN',
    conversionRatio: 20,
    validFrom: '2007-04-26',
    validTo: null,
    sourceRef: 'SEC Form F-1 / Bank of New York Mellon — Empresa Distribuidora y Comercializadora Norte S.A. ADS (1 ADS = 20 acciones Clase B)',
    corporateActionNote: 'IPO NYSE 2007-04-26 con equivalencia constante de 20 acciones BYMA por 1 ADS',
  },
  {
    symbol: 'TECO2',
    instrumentType: 'ADR',
    usSymbol: 'TEO',
    conversionRatio: 5,
    validFrom: '1994-12-09',
    validTo: null,
    sourceRef: 'SEC Form 20-F / JPMorgan Chase Bank — Telecom Argentina S.A. ADS (1 ADS = 5 acciones Clase B)',
    corporateActionNote: 'Programa ADS NYSE con equivalencia constante de 5 acciones Clase B BYMA por 1 ADS',
  },
  {
    symbol: 'LOMA',
    instrumentType: 'ADR',
    usSymbol: 'LOMA',
    conversionRatio: 5,
    validFrom: '2017-11-01',
    validTo: null,
    sourceRef: 'SEC Form F-1 / Citibank N.A. Deposit Agreement — Loma Negra CIASA ADS (1 ADS = 5 acciones ordinarias)',
    corporateActionNote: 'IPO NYSE 2017-11-01 con equivalencia constante de 5 acciones BYMA por 1 ADS',
  },
  {
    symbol: 'CRES',
    instrumentType: 'ADR',
    usSymbol: 'CRESY',
    conversionRatio: 10,
    validFrom: '1997-03-19',
    validTo: null,
    sourceRef: 'SEC Form 20-F / Bank of New York Mellon — Cresud SACIF y A ADS (1 ADS = 10 acciones ordinarias)',
    corporateActionNote: 'Programa ADS Nasdaq con equivalencia de 10 acciones BYMA por 1 ADS',
  },
  {
    symbol: 'IRSA',
    instrumentType: 'ADR',
    usSymbol: 'IRS',
    conversionRatio: 10,
    validFrom: '2024-01-01',
    validTo: null,
    sourceRef: 'SEC Form 20-F / Bank of New York Mellon — IRSA Inversiones y Representaciones S.A. GDS (1 GDS = 10 acciones ordinarias vigente desde corte 2024)',
    corporateActionNote: 'Cobertura verificada post-reestructuración societaria IRSA/IRCP (10 acciones BYMA por 1 GDS NYSE)',
  },

  // ======================== CEDEARs Multi-Tramo y Fraccionarios Clave ========================
  {
    symbol: 'AAPL',
    instrumentType: 'CEDEAR',
    usSymbol: 'AAPL',
    conversionRatio: 10,
    validFrom: '2020-08-31',
    validTo: '2024-01-24',
    sourceRef: 'Banco Comafi — Programa CEDEAR Apple Inc. (US0378331005) vigente tras split 4:1 del 2020-08-31 hasta 2024-01-23',
    corporateActionNote: 'Tramo previo 10 CEDEARs = 1 acción AAPL antes del cambio de ratio del 2024-01-24',
  },
  {
    symbol: 'AAPL',
    instrumentType: 'CEDEAR',
    usSymbol: 'AAPL',
    conversionRatio: 20,
    validFrom: '2024-01-24',
    validTo: null,
    sourceRef: COMAFI_JAN2024_REF,
    corporateActionNote: 'Duplicación de ratio CEDEAR 10:1 -> 20:1 efectiva ex-date 2024-01-24',
  },
  {
    symbol: 'SPY',
    instrumentType: 'CEDEAR',
    usSymbol: 'SPY',
    conversionRatio: 20,
    validFrom: '2022-01-18',
    validTo: '2026-05-29',
    sourceRef: 'BYMA / Banco Comafi — Lanzamiento CEDEARs de ETFs (2022-01-18) SPDR S&P 500 ETF Trust (ISIN US78462F1030) ratio inicial 20:1',
    corporateActionNote: 'Tramo inicial 20 CEDEARs = 1 cuotaparte SPY vigente desde listado hasta 2026-05-28',
  },
  {
    symbol: 'SPY',
    instrumentType: 'CEDEAR',
    usSymbol: 'SPY',
    conversionRatio: 60,
    validFrom: '2026-05-29',
    validTo: null,
    sourceRef: 'BYMA / Banco Comafi — Split 3x1 del programa CEDEAR SPY (20:1 -> 60:1) efectivo desde 2026-05-29',
    corporateActionNote: 'Modificación de ratio 20:1 -> 60:1 (acreditación de 2 CEDEARs adicionales por cada 1 previo)',
  },
  {
    symbol: 'NVDA',
    instrumentType: 'CEDEAR',
    usSymbol: 'NVDA',
    conversionRatio: 24,
    validFrom: '2024-06-10',
    validTo: null,
    sourceRef: 'Banco Comafi / CNV — Programa CEDEAR NVIDIA Corp. (ISIN US67066G1040 / ARBCOM460184) vigente tras split 10:1 efectivo 2024-06-10',
    corporateActionNote: 'Ratio verificado 24 CEDEARs = 1 acción NVDA post-split 10:1 del 2024-06-10 (tramo previo excluido por discrepancias secundarias sin aviso primario completo)',
  },
  {
    symbol: 'AMZN',
    instrumentType: 'CEDEAR',
    usSymbol: 'AMZN',
    conversionRatio: 144,
    validFrom: '2022-06-06',
    validTo: null,
    sourceRef: 'Banco Comafi — Programa CEDEAR Amazon.com Inc. (ratio 144:1 vigente post-split 20:1 del 2022-06-06 y ratificado en 2024–2026)',
    corporateActionNote: '144 CEDEARs = 1 acción ordinaria AMZN',
  },
  {
    symbol: 'MELI',
    instrumentType: 'CEDEAR',
    usSymbol: 'MELI',
    conversionRatio: 60,
    validFrom: '2020-08-18',
    validTo: '2024-01-24',
    sourceRef: 'Banco Comafi — Programa CEDEAR MercadoLibre Inc. tramo 60:1 previo al 2024-01-24',
    corporateActionNote: '60 CEDEARs = 1 acción ordinaria MELI hasta 2024-01-23',
  },
  {
    symbol: 'MELI',
    instrumentType: 'CEDEAR',
    usSymbol: 'MELI',
    conversionRatio: 120,
    validFrom: '2024-01-24',
    validTo: null,
    sourceRef: COMAFI_JAN2024_REF,
    corporateActionNote: 'Duplicación de ratio CEDEAR 60:1 -> 120:1 efectiva ex-date 2024-01-24',
  },
  {
    symbol: 'ABEV',
    instrumentType: 'CEDEAR',
    usSymbol: 'ABEV',
    conversionRatio: 1 / 3,
    validFrom: '2024-01-24',
    validTo: null,
    sourceRef: 'Banco Comafi — Tabla oficial Programa CEDEAR Ambev S.A. ADR (relación 1 CEDEAR = 3 ADRs => conversionRatio = 1/3)',
    corporateActionNote: 'Ratio fraccionario exacto: 1/3 CEDEAR local equivale a 1 ADR ABEV en NYSE',
  },
  {
    symbol: 'ARCO',
    instrumentType: 'CEDEAR',
    usSymbol: 'ARCO',
    conversionRatio: 1 / 2,
    validFrom: '2024-01-24',
    validTo: null,
    sourceRef: 'Banco Comafi — Tabla oficial Programa CEDEAR Arcos Dorados Holdings Inc. (relación 1 CEDEAR = 2 acciones => conversionRatio = 1/2)',
    corporateActionNote: 'Ratio fraccionario exacto: 1/2 CEDEAR local equivale a 1 acción ARCO en NYSE',
  },
  {
    symbol: 'AXIAY',
    instrumentType: 'CEDEAR',
    usSymbol: 'AXIAY',
    conversionRatio: 1 / 4,
    validFrom: '2024-01-24',
    validTo: null,
    sourceRef: 'Banco Comafi — Tabla oficial Programa CEDEAR Eletrobras / Axia Energia ADR (relación 1 CEDEAR = 4 ADRs => conversionRatio = 1/4)',
    corporateActionNote: 'Ratio fraccionario exacto: 1/4 CEDEAR local equivale a 1 ADR AXIAY',
  },

  // ======================== Resto del padrón CEDEARs en ArgentinaMarketLoader ========================
  { symbol: 'QQQ', instrumentType: 'CEDEAR', usSymbol: 'QQQ', conversionRatio: 20, validFrom: '2022-01-18', validTo: null, sourceRef: 'BYMA / Banco Comafi — Programa CEDEAR Invesco QQQ Trust (20:1 desde lanzamiento 2022-01-18)', corporateActionNote: '20 CEDEARs = 1 cuotaparte QQQ' },
  { symbol: 'KO', instrumentType: 'CEDEAR', usSymbol: 'KO', conversionRatio: 5, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '5 CEDEARs = 1 acción KO' },
  { symbol: 'TSLA', instrumentType: 'CEDEAR', usSymbol: 'TSLA', conversionRatio: 15, validFrom: '2022-08-25', validTo: null, sourceRef: 'Banco Comafi — Programa CEDEAR Tesla Inc. (15:1 vigente post-split 3:1 del 2022-08-25)', corporateActionNote: '15 CEDEARs = 1 acción TSLA' },
  { symbol: 'MSFT', instrumentType: 'CEDEAR', usSymbol: 'MSFT', conversionRatio: 30, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: 'Ratio 30:1 vigente desde ex-date 2024-01-24' },
  { symbol: 'GOOGL', instrumentType: 'CEDEAR', usSymbol: 'GOOGL', conversionRatio: 58, validFrom: '2022-07-18', validTo: null, sourceRef: 'Banco Comafi — Programa CEDEAR Alphabet Inc. (58:1 vigente post-split 20:1 del 2022-07-18)', corporateActionNote: '58 CEDEARs = 1 acción GOOGL' },
  { symbol: 'META', instrumentType: 'CEDEAR', usSymbol: 'META', conversionRatio: 24, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '24 CEDEARs = 1 acción META' },
  { symbol: 'BRKB', instrumentType: 'CEDEAR', usSymbol: 'BRK.B', conversionRatio: 22, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: 'Ratio 22:1 vigente desde ex-date 2024-01-24' },
  { symbol: 'VISTA', instrumentType: 'CEDEAR', usSymbol: 'VIST', conversionRatio: 3, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: 'Ratio 3:1 vigente desde ex-date 2024-01-24 (alias local VISTA)' },
  { symbol: 'VIST', instrumentType: 'CEDEAR', usSymbol: 'VIST', conversionRatio: 3, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: 'Ratio 3:1 vigente desde ex-date 2024-01-24' },
  { symbol: 'XOM', instrumentType: 'CEDEAR', usSymbol: 'XOM', conversionRatio: 10, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '10 CEDEARs = 1 acción XOM desde 2024-01-24' },
  { symbol: 'SLB', instrumentType: 'CEDEAR', usSymbol: 'SLB', conversionRatio: 3, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '3 CEDEARs = 1 acción SLB' },
  { symbol: 'JPM', instrumentType: 'CEDEAR', usSymbol: 'JPM', conversionRatio: 15, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '15 CEDEARs = 1 acción JPM' },
  { symbol: 'BAC', instrumentType: 'CEDEAR', usSymbol: 'BAC', conversionRatio: 4, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '4 CEDEARs = 1 acción BAC desde 2024-01-24' },
  { symbol: 'AMD', instrumentType: 'CEDEAR', usSymbol: 'AMD', conversionRatio: 10, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '10 CEDEARs = 1 acción AMD' },
  { symbol: 'NFLX', instrumentType: 'CEDEAR', usSymbol: 'NFLX', conversionRatio: 48, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '48 CEDEARs = 1 acción NFLX desde 2024-01-24' },
  { symbol: 'GLOB', instrumentType: 'CEDEAR', usSymbol: 'GLOB', conversionRatio: 18, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '18 CEDEARs = 1 acción GLOB' },
  { symbol: 'BABA', instrumentType: 'CEDEAR', usSymbol: 'BABA', conversionRatio: 9, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '9 CEDEARs = 1 ADS BABA' },
  { symbol: 'WMT', instrumentType: 'CEDEAR', usSymbol: 'WMT', conversionRatio: 18, validFrom: '2024-02-26', validTo: null, sourceRef: 'Banco Comafi — Programa CEDEAR Walmart Inc. (18:1 vigente tras split 3:1 del 2024-02-26)', corporateActionNote: '18 CEDEARs = 1 acción WMT post-split 3:1' },
  { symbol: 'DIS', instrumentType: 'CEDEAR', usSymbol: 'DIS', conversionRatio: 12, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '12 CEDEARs = 1 acción DIS desde 2024-01-24' },
  { symbol: 'XLE', instrumentType: 'CEDEAR', usSymbol: 'XLE', conversionRatio: 2, validFrom: '2022-01-18', validTo: null, sourceRef: 'BYMA / Banco Comafi — Programa CEDEAR Energy Select Sector SPDR Fund (2:1)', corporateActionNote: '2 CEDEARs = 1 cuotaparte XLE' },
  { symbol: 'XLF', instrumentType: 'CEDEAR', usSymbol: 'XLF', conversionRatio: 2, validFrom: '2022-01-18', validTo: null, sourceRef: 'BYMA / Banco Comafi — Programa CEDEAR Financial Select Sector SPDR Fund (2:1)', corporateActionNote: '2 CEDEARs = 1 cuotaparte XLF' },
  { symbol: 'EWZ', instrumentType: 'CEDEAR', usSymbol: 'EWZ', conversionRatio: 2, validFrom: '2022-01-18', validTo: null, sourceRef: 'BYMA / Banco Comafi — Programa CEDEAR iShares MSCI Brazil ETF (2:1)', corporateActionNote: '2 CEDEARs = 1 cuotaparte EWZ' },
  { symbol: 'IWM', instrumentType: 'CEDEAR', usSymbol: 'IWM', conversionRatio: 10, validFrom: '2022-01-18', validTo: null, sourceRef: 'BYMA / Banco Comafi — Programa CEDEAR iShares Russell 2000 ETF (10:1)', corporateActionNote: '10 CEDEARs = 1 cuotaparte IWM' },
  { symbol: 'DIA', instrumentType: 'CEDEAR', usSymbol: 'DIA', conversionRatio: 20, validFrom: '2022-01-18', validTo: null, sourceRef: 'BYMA / Banco Comafi — Programa CEDEAR SPDR Dow Jones Industrial Average ETF (20:1)', corporateActionNote: '20 CEDEARs = 1 cuotaparte DIA' },
  { symbol: 'AVGO', instrumentType: 'CEDEAR', usSymbol: 'AVGO', conversionRatio: 39, validFrom: '2024-07-15', validTo: null, sourceRef: 'Banco Comafi — Programa CEDEAR Broadcom Inc. (39:1 vigente post-split 10:1 del 2024-07-15)', corporateActionNote: '39 CEDEARs = 1 acción AVGO post-split' },
  { symbol: 'TSM', instrumentType: 'CEDEAR', usSymbol: 'TSM', conversionRatio: 9, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '9 CEDEARs = 1 ADS TSM' },
  { symbol: 'INTC', instrumentType: 'CEDEAR', usSymbol: 'INTC', conversionRatio: 5, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '5 CEDEARs = 1 acción INTC' },
  { symbol: 'QCOM', instrumentType: 'CEDEAR', usSymbol: 'QCOM', conversionRatio: 11, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '11 CEDEARs = 1 acción QCOM' },
  { symbol: 'MU', instrumentType: 'CEDEAR', usSymbol: 'MU', conversionRatio: 5, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '5 CEDEARs = 1 acción MU' },
  { symbol: 'CRM', instrumentType: 'CEDEAR', usSymbol: 'CRM', conversionRatio: 18, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '18 CEDEARs = 1 acción CRM' },
  { symbol: 'ORCL', instrumentType: 'CEDEAR', usSymbol: 'ORCL', conversionRatio: 3, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '3 CEDEARs = 1 acción ORCL' },
  { symbol: 'WFC', instrumentType: 'CEDEAR', usSymbol: 'WFC', conversionRatio: 5, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '5 CEDEARs = 1 acción WFC' },
  { symbol: 'GS', instrumentType: 'CEDEAR', usSymbol: 'GS', conversionRatio: 13, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '13 CEDEARs = 1 acción GS' },
  { symbol: 'MS', instrumentType: 'CEDEAR', usSymbol: 'MS', conversionRatio: 41, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '41 CEDEARs = 1 acción MS' },
  { symbol: 'V', instrumentType: 'CEDEAR', usSymbol: 'V', conversionRatio: 18, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '18 CEDEARs = 1 acción V desde 2024-01-24' },
  { symbol: 'MA', instrumentType: 'CEDEAR', usSymbol: 'MA', conversionRatio: 33, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '33 CEDEARs = 1 acción MA' },
  { symbol: 'BLK', instrumentType: 'CEDEAR', usSymbol: 'BLK', conversionRatio: 30, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '30 CEDEARs = 1 acción BLK' },
  { symbol: 'COST', instrumentType: 'CEDEAR', usSymbol: 'COST', conversionRatio: 48, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '48 CEDEARs = 1 acción COST desde 2024-01-24' },
  { symbol: 'PEP', instrumentType: 'CEDEAR', usSymbol: 'PEP', conversionRatio: 18, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '18 CEDEARs = 1 acción PEP desde 2024-01-24' },
  { symbol: 'MCD', instrumentType: 'CEDEAR', usSymbol: 'MCD', conversionRatio: 24, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '24 CEDEARs = 1 acción MCD desde 2024-01-24' },
  { symbol: 'NKE', instrumentType: 'CEDEAR', usSymbol: 'NKE', conversionRatio: 12, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '12 CEDEARs = 1 acción NKE desde 2024-01-24' },
  { symbol: 'HD', instrumentType: 'CEDEAR', usSymbol: 'HD', conversionRatio: 32, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '32 CEDEARs = 1 acción HD desde 2024-01-24' },
  { symbol: 'PG', instrumentType: 'CEDEAR', usSymbol: 'PG', conversionRatio: 15, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '15 CEDEARs = 1 acción PG desde 2024-01-24' },
  { symbol: 'CVX', instrumentType: 'CEDEAR', usSymbol: 'CVX', conversionRatio: 16, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '16 CEDEARs = 1 acción CVX desde 2024-01-24' },
  { symbol: 'COP', instrumentType: 'CEDEAR', usSymbol: 'COP', conversionRatio: 25, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '25 CEDEARs = 1 acción COP' },
  { symbol: 'OXY', instrumentType: 'CEDEAR', usSymbol: 'OXY', conversionRatio: 5, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '5 CEDEARs = 1 acción OXY' },
  { symbol: 'LLY', instrumentType: 'CEDEAR', usSymbol: 'LLY', conversionRatio: 56, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '56 CEDEARs = 1 acción LLY' },
  { symbol: 'UNH', instrumentType: 'CEDEAR', usSymbol: 'UNH', conversionRatio: 33, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '33 CEDEARs = 1 acción UNH' },
  { symbol: 'JNJ', instrumentType: 'CEDEAR', usSymbol: 'JNJ', conversionRatio: 15, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '15 CEDEARs = 1 acción JNJ' },
  { symbol: 'PFE', instrumentType: 'CEDEAR', usSymbol: 'PFE', conversionRatio: 4, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '4 CEDEARs = 1 acción PFE desde 2024-01-24' },
  { symbol: 'ABBV', instrumentType: 'CEDEAR', usSymbol: 'ABBV', conversionRatio: 10, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '10 CEDEARs = 1 acción ABBV' },
  { symbol: 'MRK', instrumentType: 'CEDEAR', usSymbol: 'MRK', conversionRatio: 5, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '5 CEDEARs = 1 acción MRK' },
  { symbol: 'CAT', instrumentType: 'CEDEAR', usSymbol: 'CAT', conversionRatio: 20, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '20 CEDEARs = 1 acción CAT' },
  { symbol: 'BA', instrumentType: 'CEDEAR', usSymbol: 'BA', conversionRatio: 24, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '24 CEDEARs = 1 acción BA desde 2024-01-24' },
  { symbol: 'GE', instrumentType: 'CEDEAR', usSymbol: 'GE', conversionRatio: 8, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '8 CEDEARs = 1 acción GE' },
  { symbol: 'HON', instrumentType: 'CEDEAR', usSymbol: 'HON', conversionRatio: 4, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '4 CEDEARs = 1 acción HON' },
  { symbol: 'DE', instrumentType: 'CEDEAR', usSymbol: 'DE', conversionRatio: 40, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_JAN2024_REF, corporateActionNote: '40 CEDEARs = 1 acción DE desde 2024-01-24' },
  { symbol: 'LMT', instrumentType: 'CEDEAR', usSymbol: 'LMT', conversionRatio: 20, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '20 CEDEARs = 1 acción LMT' },
  { symbol: 'GLD', instrumentType: 'CEDEAR', usSymbol: 'GLD', conversionRatio: 50, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '50 CEDEARs = 1 cuotaparte GLD' },
  { symbol: 'SLV', instrumentType: 'CEDEAR', usSymbol: 'SLV', conversionRatio: 6, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '6 CEDEARs = 1 cuotaparte SLV' },
  { symbol: 'NU', instrumentType: 'CEDEAR', usSymbol: 'NU', conversionRatio: 2, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '2 CEDEARs = 1 acción NU' },
  { symbol: 'PBR', instrumentType: 'CEDEAR', usSymbol: 'PBR', conversionRatio: 1, validFrom: '2024-01-24', validTo: null, sourceRef: COMAFI_PADRON_2024_REF, corporateActionNote: '1 CEDEAR = 1 ADR PBR' },
];

const CANONICAL_RESOLVER = createConversionRatioPitResolver(CANONICAL_CONVERSION_RATIOS_PIT);

/**
 * Resuelve Point-in-Time el ratio de conversión ADR/CEDEAR aplicable a `symbol` en `asOfDateUtcIso`.
 */
export function resolveConversionRatioPit(
  symbol: string,
  asOfDateUtcIso: string,
): ConversionRatioPitResolution {
  return CANONICAL_RESOLVER.resolve(symbol, asOfDateUtcIso);
}

/**
 * Formatea un timestamp entero en segundos UTC como ISO-8601 explícito (`YYYY-MM-DDTHH:MM:SSZ`).
 */
export function formatUtcSecForPitRatio(utcSec: number): string {
  if (!Number.isInteger(utcSec) || utcSec < 0) {
    return '';
  }
  return new Date(utcSec * 1_000).toISOString().replace('.000Z', 'Z');
}
