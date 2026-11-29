/**
 * Pieza P1-4 — Persistencia local resiliente Point-in-Time (`data/pit_ledgers/`):
 * 1) Store histórico Anexo B IAMC (`anexo_b_history.jsonl`) indexado por `tradeDate` con revisiones y consulta causal.
 * 2) Ledger histórico de `ivOnly` (`iv_only_ledger.jsonl`) con validación entera estricta y deduplicación por bucket/snapshot.
 * 3) Ledger histórico de `Kappa OU` (`kappa_ou_ledger.jsonl`) deduplicando calibraciones idénticas sin alterar fórmulas OU.
 *
 * Garantías y modelo de concurrencia:
 * - Cero dependencias externas (`node:fs`, `node:fs/promises`, `node:path`, `node:crypto`).
 * - Modelo de escritor único dentro de un proceso Node.js mediante cola serializada FIFO (`writeQueue`) + `flushPersistence()`.
 *   No garantiza exclusión mutua multiproceso sobre el mismo directorio físico (documentado explícitamente).
 * - Hidratación validada en arranque: recupera líneas previas válidas ante truncamiento parcial de última línea o registros corruptos.
 * - Aislamiento estricto: cualquier fallo de I/O se registra en diagnósticos/warnings y jamás rechaza promesas HTTP ni fabrica valores financieros.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseCivilDateKey } from '../core/ggal/types.js';
import { DEFAULT_SETTLEMENT_TERM, type SettlementTerm } from '../core/pitCalendar.js';
import type { AnexoBStoredRecord } from './ggalSpecialistRuntime.js';

export const PIT_LEDGER_SCHEMA_VERSION = 1 as const;
export const DEFAULT_PIT_LEDGERS_REL_DIR = 'data/pit_ledgers';
export const IV_ONLY_BUCKET_SECONDS = 60;

export const ANEXO_B_HISTORY_FILENAME = 'anexo_b_history.jsonl';
export const IV_ONLY_LEDGER_FILENAME = 'iv_only_ledger.jsonl';
export const KAPPA_OU_LEDGER_FILENAME = 'kappa_ou_ledger.jsonl';

export interface PitLedgersFsOps {
  readonly mkdir: (dirPath: string) => Promise<void>;
  readonly appendFile: (filePath: string, data: string) => Promise<void>;
  readonly writeFile: (filePath: string, data: string) => Promise<void>;
  readonly rename: (oldPath: string, newPath: string) => Promise<void>;
}

const DEFAULT_FS_OPS: PitLedgersFsOps = {
  mkdir: async (dirPath: string) => {
    await mkdir(dirPath, { recursive: true });
  },
  appendFile: async (filePath: string, data: string) => {
    await appendFile(filePath, data, { encoding: 'utf8' });
  },
  writeFile: async (filePath: string, data: string) => {
    await writeFile(filePath, data, { encoding: 'utf8' });
  },
  rename: async (oldPath: string, newPath: string) => {
    await rename(oldPath, newPath);
  },
};

export interface PitLedgersStoreConfig {
  /**
   * Precedencia:
   * - `null`: modo explícito en memoria (sin lectura ni escritura en disco).
   * - `string`: directorio explícito.
   * - `undefined`: consulta `env.PIT_LEDGERS_DIR` -> directorio por defecto `'data/pit_ledgers'`
   *   (en ejecuciones Vitest sin `storageDir` ni `PIT_LEDGERS_DIR` explícitos usa memoria para aislar suites existentes).
   */
  readonly storageDir?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly fsOps?: PitLedgersFsOps;
  readonly onWarning?: (warning: string) => void;
}

export interface AnexoBPersistedEnvelope {
  readonly schemaVersion: typeof PIT_LEDGER_SCHEMA_VERSION;
  readonly recordType: 'ANEXO_B_SNAPSHOT';
  readonly tradeDate: string;
  readonly revisionSeq: number;
  readonly contentHash: string;
  readonly ingestedAtUtcSec: number;
  readonly availableFromUtcSec: number | null;
  readonly snapshot: AnexoBStoredRecord;
}

export interface IvOnlyLedgerInput {
  readonly asOfUtcSec: number;
  readonly symbol: string;
  readonly market: string;
  readonly sessionRegime: string;
  readonly bymaScheduleEra: string;
  readonly settlementTerm?: SettlementTerm;
  readonly totalContracts: number;
  readonly ownSolvedIvContracts: number;
  readonly providerFallbackIvContracts: number;
}

export interface IvOnlyLedgerEntry {
  readonly schemaVersion: typeof PIT_LEDGER_SCHEMA_VERSION;
  readonly asOfUtcSec: number;
  readonly bucketTs: number;
  readonly symbol: string;
  readonly market: string;
  readonly sessionRegime: string;
  readonly bymaScheduleEra: string;
  readonly settlementTerm: SettlementTerm;
  readonly totalContracts: number;
  readonly ownSolvedIvContracts: number;
  readonly providerFallbackIvContracts: number;
  readonly ivOnlyShare: number | null;
}

export type IvOnlyValidationCode =
  | 'INVALID_TIMESTAMP'
  | 'EMPTY_DIMENSION'
  | 'INVALID_SETTLEMENT_TERM'
  | 'NON_FINITE_OR_NON_INTEGER_COUNTER'
  | 'NEGATIVE_COUNTER'
  | 'FALLBACK_EXCEEDS_TOTAL'
  | 'OWN_SOLVED_EXCEEDS_TOTAL'
  | 'MUTUALLY_EXCLUSIVE_SUM_EXCEEDS_TOTAL';

export type IvOnlyValidationResult =
  | { readonly ok: true; readonly entry: IvOnlyLedgerEntry; readonly dedupKey: string }
  | { readonly ok: false; readonly code: IvOnlyValidationCode; readonly message: string };

export interface KappaOuLedgerInput {
  readonly asOfUtcSec: number;
  readonly tradeDate: string;
  readonly sessionRegime: string;
  readonly bymaScheduleEra: string;
  readonly kappaPerDay: number;
  readonly halfLifeDays?: number | null;
  readonly sampleSize: number;
  readonly phiHat?: number | null;
  readonly cclBenchmarkSource: string;
}

export interface KappaOuLedgerEntry {
  readonly schemaVersion: typeof PIT_LEDGER_SCHEMA_VERSION;
  readonly asOfUtcSec: number;
  readonly tradeDate: string;
  readonly sessionRegime: string;
  readonly bymaScheduleEra: string;
  readonly kappaPerDay: number;
  readonly halfLifeDays: number | null;
  readonly sampleSize: number;
  readonly phiHat: number | null;
  readonly cclBenchmarkSource: string;
}

export interface PitLedgersDiagnostics {
  readonly mode: 'DISK' | 'IN_MEMORY';
  readonly storageDir: string | null;
  readonly hydrationCompleted: boolean;
  readonly hydrationErrors: readonly string[];
  readonly warnings: readonly string[];
  readonly writeErrors: readonly string[];
  readonly persistedCounts: {
    readonly anexoB: number;
    readonly ivOnly: number;
    readonly kappaOu: number;
  };
}

const CIVIL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidCivilDate(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    CIVIL_DATE_RE.test(value) &&
    Number.isFinite(parseCivilDateKey(value))
  );
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(value) && value > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasNoNonFiniteNumbersDeep(value: unknown): boolean {
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every(hasNoNonFiniteNumbersDeep);
  }
  if (isPlainObject(value)) {
    return Object.values(value).every(hasNoNonFiniteNumbersDeep);
  }
  return true;
}

function canonicalJsonString(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJsonString).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJsonString(obj[k])}`)
    .join(',')}}`;
}

function sanitizeErrorMsg(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/(^|[?&\s])(token|apikey|api_key|key|password|secret)=[^&\s]+/gi, '$1$2=[REDACTED]');
}

/**
 * Resuelve el directorio efectivo de `PitLedgersStore` siguiendo:
 * `storageDir` explícito -> `env.PIT_LEDGERS_DIR` -> `'data/pit_ledgers'`.
 * `storageDir: null` activa explícitamente el modo en memoria.
 */
export function resolvePitLedgersStorageDir(
  explicitStorageDir?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (explicitStorageDir === null) {
    return null;
  }
  if (typeof explicitStorageDir === 'string') {
    const trimmed = explicitStorageDir.trim();
    return trimmed === '' ? null : resolve(trimmed);
  }
  const envDir = env['PIT_LEDGERS_DIR'];
  if (typeof envDir === 'string') {
    const trimmed = envDir.trim();
    if (trimmed === '' || trimmed.toLowerCase() === 'memory' || trimmed.toLowerCase() === 'null') {
      return null;
    }
    return resolve(trimmed);
  }
  if (env['VITEST'] === 'true' || env['NODE_ENV'] === 'test') {
    return null;
  }
  return resolve(DEFAULT_PIT_LEDGERS_REL_DIR);
}

/**
 * Calcula y valida estrictamente un registro `IvOnlyLedgerEntry` (Sección 19.2–19.4).
 */
export function computeAndValidateIvOnlyEntry(input: IvOnlyLedgerInput): IvOnlyValidationResult {
  if (!isPositiveSafeInt(input.asOfUtcSec)) {
    return {
      ok: false,
      code: 'INVALID_TIMESTAMP',
      message: `asOfUtcSec must be positive integer UTC seconds (got ${String(input.asOfUtcSec)})`,
    };
  }
  const symbol = typeof input.symbol === 'string' ? input.symbol.trim().toUpperCase() : '';
  const market = typeof input.market === 'string' ? input.market.trim().toUpperCase() : '';
  const sessionRegime = typeof input.sessionRegime === 'string' ? input.sessionRegime.trim() : '';
  const bymaScheduleEra = typeof input.bymaScheduleEra === 'string' ? input.bymaScheduleEra.trim() : '';
  if (symbol === '' || market === '' || sessionRegime === '' || bymaScheduleEra === '') {
    return {
      ok: false,
      code: 'EMPTY_DIMENSION',
      message: 'symbol, market, sessionRegime and bymaScheduleEra must be non-empty strings',
    };
  }

  const settlementTerm: SettlementTerm = input.settlementTerm ?? DEFAULT_SETTLEMENT_TERM;
  const rawTerm: string = settlementTerm;
  if (rawTerm !== 'T1_24H' && rawTerm !== 'T0_CI') {
    return {
      ok: false,
      code: 'INVALID_SETTLEMENT_TERM',
      message: `Invalid settlementTerm=${rawTerm}`,
    };
  }

  const { totalContracts, ownSolvedIvContracts, providerFallbackIvContracts } = input;
  if (
    !Number.isFinite(totalContracts) ||
    !Number.isFinite(ownSolvedIvContracts) ||
    !Number.isFinite(providerFallbackIvContracts) ||
    !Number.isSafeInteger(totalContracts) ||
    !Number.isSafeInteger(ownSolvedIvContracts) ||
    !Number.isSafeInteger(providerFallbackIvContracts)
  ) {
    return {
      ok: false,
      code: 'NON_FINITE_OR_NON_INTEGER_COUNTER',
      message: 'Contract counters must be finite safe integers',
    };
  }

  if (totalContracts < 0 || ownSolvedIvContracts < 0 || providerFallbackIvContracts < 0) {
    return {
      ok: false,
      code: 'NEGATIVE_COUNTER',
      message: 'Contract counters must be non-negative',
    };
  }

  if (providerFallbackIvContracts > totalContracts) {
    return {
      ok: false,
      code: 'FALLBACK_EXCEEDS_TOTAL',
      message: `providerFallbackIvContracts (${String(providerFallbackIvContracts)}) > totalContracts (${String(totalContracts)})`,
    };
  }

  if (ownSolvedIvContracts > totalContracts) {
    return {
      ok: false,
      code: 'OWN_SOLVED_EXCEEDS_TOTAL',
      message: `ownSolvedIvContracts (${String(ownSolvedIvContracts)}) > totalContracts (${String(totalContracts)})`,
    };
  }

  if (ownSolvedIvContracts + providerFallbackIvContracts > totalContracts) {
    return {
      ok: false,
      code: 'MUTUALLY_EXCLUSIVE_SUM_EXCEEDS_TOTAL',
      message: `ownSolvedIvContracts (${String(ownSolvedIvContracts)}) + providerFallbackIvContracts (${String(providerFallbackIvContracts)}) > totalContracts (${String(totalContracts)})`,
    };
  }

  const ivOnlyShare = totalContracts > 0 ? providerFallbackIvContracts / totalContracts : null;
  const bucketTs = Math.floor(input.asOfUtcSec / IV_ONLY_BUCKET_SECONDS) * IV_ONLY_BUCKET_SECONDS;

  const entry: IvOnlyLedgerEntry = {
    schemaVersion: PIT_LEDGER_SCHEMA_VERSION,
    asOfUtcSec: input.asOfUtcSec,
    bucketTs,
    symbol,
    market,
    sessionRegime,
    bymaScheduleEra,
    settlementTerm,
    totalContracts,
    ownSolvedIvContracts,
    providerFallbackIvContracts,
    ivOnlyShare,
  };

  const dedupKey = [
    symbol,
    market,
    sessionRegime,
    settlementTerm,
    String(bucketTs),
    String(totalContracts),
    String(ownSolvedIvContracts),
    String(providerFallbackIvContracts),
  ].join('|');

  return { ok: true, entry, dedupKey };
}

export function buildIvOnlyDedupKey(entry: IvOnlyLedgerEntry): string {
  return [
    entry.symbol,
    entry.market,
    entry.sessionRegime,
    entry.settlementTerm,
    String(entry.bucketTs),
    String(entry.totalContracts),
    String(entry.ownSolvedIvContracts),
    String(entry.providerFallbackIvContracts),
  ].join('|');
}

export function buildKappaOuDedupKey(entry: KappaOuLedgerEntry): string {
  return [
    entry.tradeDate,
    entry.sessionRegime,
    entry.bymaScheduleEra,
    entry.cclBenchmarkSource,
    String(entry.sampleSize),
    entry.kappaPerDay.toPrecision(17),
    entry.phiHat === null ? 'null' : entry.phiHat.toPrecision(17),
    entry.halfLifeDays === null ? 'null' : entry.halfLifeDays.toPrecision(17),
  ].join('|');
}

export function computeAnexoBContentHash(snapshot: AnexoBStoredRecord): string {
  const payload = {
    asOfDate: snapshot.asOfDate,
    contractualExpiry: snapshot.contractualExpiry,
    expiryCode: snapshot.expiryCode,
    reportDateSource: snapshot.reportDateSource,
    targetExpiryMatchStatus: snapshot.targetExpiryMatchStatus,
    totals: snapshot.totals,
    rows: snapshot.rows,
    byExpiry: snapshot.byExpiry,
    byExpiryCode: snapshot.byExpiryCode,
  };
  return createHash('sha256').update(canonicalJsonString(payload), 'utf8').digest('hex');
}

function isValidAnexoBSnapshot(value: unknown): value is AnexoBStoredRecord {
  if (!isPlainObject(value)) return false;
  if (!isValidCivilDate(value['asOfDate'])) return false;
  if (!isPositiveSafeInt(value['ingestedAtUtcSec'])) return false;
  if (typeof value['sourceLabel'] !== 'string' || value['sourceLabel'].trim() === '') return false;
  if (!Array.isArray(value['rows'])) return false;
  if (!isPlainObject(value['byExpiry']) || !isPlainObject(value['byExpiryCode'])) return false;
  if (!isPlainObject(value['totals'])) return false;
  return hasNoNonFiniteNumbersDeep(value);
}

function parseValidatedIvOnlyLine(raw: unknown): IvOnlyLedgerEntry | null {
  if (!isPlainObject(raw)) return null;
  if (raw['schemaVersion'] !== undefined && raw['schemaVersion'] !== PIT_LEDGER_SCHEMA_VERSION) {
    return null;
  }
  const settlementRaw = raw['settlementTerm'];
  const settlementTerm: SettlementTerm =
    settlementRaw === 'T0_CI' ? 'T0_CI' : 'T1_24H';
  if (
    settlementRaw !== undefined &&
    settlementRaw !== 'T1_24H' &&
    settlementRaw !== 'T0_CI'
  ) {
    return null;
  }
  const validated = computeAndValidateIvOnlyEntry({
    asOfUtcSec: Number(raw['asOfUtcSec']),
    symbol: typeof raw['symbol'] === 'string' ? raw['symbol'] : '',
    market: typeof raw['market'] === 'string' ? raw['market'] : '',
    sessionRegime: typeof raw['sessionRegime'] === 'string' ? raw['sessionRegime'] : '',
    bymaScheduleEra: typeof raw['bymaScheduleEra'] === 'string' ? raw['bymaScheduleEra'] : '',
    settlementTerm,
    totalContracts: Number(raw['totalContracts']),
    ownSolvedIvContracts: Number(raw['ownSolvedIvContracts']),
    providerFallbackIvContracts: Number(raw['providerFallbackIvContracts']),
  });
  if (!validated.ok) return null;
  const storedShare = raw['ivOnlyShare'];
  if (validated.entry.ivOnlyShare === null) {
    if (storedShare !== null) return null;
  } else {
    if (
      typeof storedShare !== 'number' ||
      !Number.isFinite(storedShare) ||
      Math.abs(storedShare - validated.entry.ivOnlyShare) > 1e-12
    ) {
      return null;
    }
  }
  return validated.entry;
}

function parseValidatedKappaOuLine(raw: unknown): KappaOuLedgerEntry | null {
  if (!isPlainObject(raw)) return null;
  if (raw['schemaVersion'] !== undefined && raw['schemaVersion'] !== PIT_LEDGER_SCHEMA_VERSION) {
    return null;
  }
  const asOfUtcSec = raw['asOfUtcSec'];
  const tradeDate = raw['tradeDate'];
  const sessionRegime = raw['sessionRegime'];
  const bymaScheduleEra = raw['bymaScheduleEra'];
  const kappaPerDay = raw['kappaPerDay'];
  const halfLifeDays = raw['halfLifeDays'];
  const sampleSize = raw['sampleSize'];
  const phiHat = raw['phiHat'];
  const cclBenchmarkSource = raw['cclBenchmarkSource'];

  if (!isPositiveSafeInt(asOfUtcSec)) return null;
  if (!isValidCivilDate(tradeDate)) return null;
  if (typeof sessionRegime !== 'string' || sessionRegime.trim() === '') return null;
  if (typeof bymaScheduleEra !== 'string' || bymaScheduleEra.trim() === '') return null;
  if (typeof cclBenchmarkSource !== 'string' || cclBenchmarkSource.trim() === '') return null;
  if (typeof kappaPerDay !== 'number' || !Number.isFinite(kappaPerDay)) return null;
  if (!isNonNegativeSafeInt(sampleSize)) return null;
  if (halfLifeDays !== null && (typeof halfLifeDays !== 'number' || !Number.isFinite(halfLifeDays))) {
    return null;
  }
  if (phiHat !== null && (typeof phiHat !== 'number' || !Number.isFinite(phiHat))) {
    return null;
  }

  return {
    schemaVersion: PIT_LEDGER_SCHEMA_VERSION,
    asOfUtcSec,
    tradeDate,
    sessionRegime: sessionRegime.trim(),
    bymaScheduleEra: bymaScheduleEra.trim(),
    kappaPerDay,
    halfLifeDays,
    sampleSize,
    phiHat,
    cclBenchmarkSource: cclBenchmarkSource.trim(),
  };
}

export class PitLedgersStore {
  public readonly storageDir: string | null;
  private readonly fsOps: PitLedgersFsOps;
  private readonly onWarning: ((warning: string) => void) | undefined;

  private readonly warnings: string[] = [];
  private readonly hydrationErrors: string[] = [];
  private readonly writeErrors: string[] = [];
  private hydrationCompleted = false;
  private dirEnsured = false;
  private writeQueue: Promise<void> = Promise.resolve();
  private tmpSeq = 0;

  // Anexo B state (tradeDate -> ordered revisions)
  private readonly anexoBRevisionsByDate = new Map<string, AnexoBPersistedEnvelope[]>();
  private readonly anexoBDedupKeys = new Set<string>();
  private persistedAnexoBCount = 0;

  // ivOnly ledger state
  private readonly ivOnlyEntries: IvOnlyLedgerEntry[] = [];
  private readonly ivOnlyDedupKeys = new Set<string>();
  private persistedIvOnlyCount = 0;

  // Kappa OU ledger state
  private readonly kappaOuEntries: KappaOuLedgerEntry[] = [];
  private readonly kappaOuByDateRegime = new Map<string, KappaOuLedgerEntry[]>();
  private readonly kappaOuDedupKeys = new Set<string>();
  private persistedKappaOuCount = 0;

  public constructor(config: PitLedgersStoreConfig = {}) {
    this.storageDir = resolvePitLedgersStorageDir(config.storageDir, config.env);
    this.fsOps = config.fsOps ?? DEFAULT_FS_OPS;
    this.onWarning = config.onWarning;
    this.hydrateFromDiskSync();
  }

  private recordWarning(msg: string): void {
    const clean = sanitizeErrorMsg(msg);
    this.warnings.push(clean);
    this.onWarning?.(clean);
  }

  private readJsonlLinesResilient(filePath: string, label: string): readonly unknown[] {
    if (!existsSync(filePath)) {
      return [];
    }
    let rawText: string;
    try {
      rawText = readFileSync(filePath, 'utf8');
    } catch (err: unknown) {
      const msg = `${label}: failed to read file (${sanitizeErrorMsg(err)})`;
      this.hydrationErrors.push(msg);
      this.recordWarning(msg);
      return [];
    }

    if (rawText === '') {
      return [];
    }

    const endsWithNewline = rawText.endsWith('\n');
    const rawLines = rawText.split(/\r?\n/);
    if (endsWithNewline && rawLines[rawLines.length - 1] === '') {
      rawLines.pop();
    }

    const parsedItems: unknown[] = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      const line = rawLines[i] ?? '';
      const trimmed = line.trim();
      if (trimmed === '') {
        continue;
      }
      const isLastLine = i === rawLines.length - 1;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        parsedItems.push(parsed);
      } catch {
        if (isLastLine && !endsWithNewline) {
          this.recordWarning(
            `${label}: recovered from partially written final JSONL line #${String(i + 1)}`,
          );
        } else {
          this.recordWarning(
            `${label}: skipped corrupt JSONL line #${String(i + 1)}`,
          );
        }
      }
    }
    return parsedItems;
  }

  private hydrateFromDiskSync(): void {
    if (this.storageDir === null) {
      this.hydrationCompleted = true;
      return;
    }

    // 1) Anexo B
    const anexoPath = join(this.storageDir, ANEXO_B_HISTORY_FILENAME);
    const anexoRawItems = this.readJsonlLinesResilient(anexoPath, ANEXO_B_HISTORY_FILENAME);
    for (let idx = 0; idx < anexoRawItems.length; idx += 1) {
      const item = anexoRawItems[idx];
      if (!isPlainObject(item)) {
        this.recordWarning(`${ANEXO_B_HISTORY_FILENAME}: skipped non-object record #${String(idx + 1)}`);
        continue;
      }
      const snap = item['snapshot'];
      const tradeDate = item['tradeDate'];
      const availableRaw = item['availableFromUtcSec'];
      if (
        item['schemaVersion'] !== PIT_LEDGER_SCHEMA_VERSION ||
        item['recordType'] !== 'ANEXO_B_SNAPSHOT' ||
        !isValidCivilDate(tradeDate) ||
        !isValidAnexoBSnapshot(snap) ||
        snap.asOfDate !== tradeDate ||
        (availableRaw !== null && availableRaw !== undefined && !isPositiveSafeInt(availableRaw))
      ) {
        this.recordWarning(`${ANEXO_B_HISTORY_FILENAME}: skipped invalid schema record #${String(idx + 1)}`);
        continue;
      }
      const contentHash = computeAnexoBContentHash(snap);
      const dedupKey = `${tradeDate}|${contentHash}`;
      if (this.anexoBDedupKeys.has(dedupKey)) {
        continue;
      }
      const existingList = this.anexoBRevisionsByDate.get(tradeDate) ?? [];
      const envelope: AnexoBPersistedEnvelope = {
        schemaVersion: PIT_LEDGER_SCHEMA_VERSION,
        recordType: 'ANEXO_B_SNAPSHOT',
        tradeDate,
        revisionSeq: existingList.length + 1,
        contentHash,
        ingestedAtUtcSec: snap.ingestedAtUtcSec,
        availableFromUtcSec: typeof availableRaw === 'number' ? availableRaw : null,
        snapshot: snap,
      };
      existingList.push(envelope);
      this.anexoBRevisionsByDate.set(tradeDate, existingList);
      this.anexoBDedupKeys.add(dedupKey);
      this.persistedAnexoBCount += 1;
    }

    // 2) ivOnly
    const ivPath = join(this.storageDir, IV_ONLY_LEDGER_FILENAME);
    const ivRawItems = this.readJsonlLinesResilient(ivPath, IV_ONLY_LEDGER_FILENAME);
    for (let idx = 0; idx < ivRawItems.length; idx += 1) {
      const parsed = parseValidatedIvOnlyLine(ivRawItems[idx]);
      if (parsed === null) {
        this.recordWarning(`${IV_ONLY_LEDGER_FILENAME}: skipped invalid record #${String(idx + 1)}`);
        continue;
      }
      const key = buildIvOnlyDedupKey(parsed);
      if (this.ivOnlyDedupKeys.has(key)) {
        continue;
      }
      this.ivOnlyDedupKeys.add(key);
      this.ivOnlyEntries.push(parsed);
      this.persistedIvOnlyCount += 1;
    }

    // 3) Kappa OU
    const kappaPath = join(this.storageDir, KAPPA_OU_LEDGER_FILENAME);
    const kappaRawItems = this.readJsonlLinesResilient(kappaPath, KAPPA_OU_LEDGER_FILENAME);
    for (let idx = 0; idx < kappaRawItems.length; idx += 1) {
      const parsed = parseValidatedKappaOuLine(kappaRawItems[idx]);
      if (parsed === null) {
        this.recordWarning(`${KAPPA_OU_LEDGER_FILENAME}: skipped invalid record #${String(idx + 1)}`);
        continue;
      }
      const key = buildKappaOuDedupKey(parsed);
      if (this.kappaOuDedupKeys.has(key)) {
        continue;
      }
      this.kappaOuDedupKeys.add(key);
      this.kappaOuEntries.push(parsed);
      const groupKey = `${parsed.tradeDate}|${parsed.sessionRegime}`;
      const group = this.kappaOuByDateRegime.get(groupKey) ?? [];
      group.push(parsed);
      this.kappaOuByDateRegime.set(groupKey, group);
      this.persistedKappaOuCount += 1;
    }

    this.hydrationCompleted = true;
  }

  private enqueueDiskTask(
    label: string,
    task: (dir: string) => Promise<void>,
    onSuccess: () => void,
    onFailure?: () => void,
  ): void {
    const dir = this.storageDir;
    if (dir === null) {
      return;
    }
    this.writeQueue = this.writeQueue.then(async () => {
      try {
        if (!this.dirEnsured) {
          await this.fsOps.mkdir(dir);
          this.dirEnsured = true;
        }
        await task(dir);
        onSuccess();
      } catch (err: unknown) {
        this.dirEnsured = false;
        const msg = `${label}: disk write failed (${sanitizeErrorMsg(err)})`;
        this.writeErrors.push(msg);
        this.recordWarning(msg);
        onFailure?.();
      }
    });
  }

  public async writeAtomicSnapshotFile(fileName: string, payload: unknown): Promise<boolean> {
    if (!hasNoNonFiniteNumbersDeep(payload)) {
      this.recordWarning(`${fileName}: rejected atomic write with non-finite number`);
      return false;
    }
    if (this.storageDir === null) {
      return true;
    }
    let succeeded = false;
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    this.enqueueDiskTask(
      fileName,
      async (dir) => {
        this.tmpSeq += 1;
        const targetPath = join(dir, fileName);
        const tmpPath = `${targetPath}.tmp.${String(process.pid)}.${String(this.tmpSeq)}`;
        await this.fsOps.writeFile(tmpPath, serialized);
        await this.fsOps.rename(tmpPath, targetPath);
      },
      () => {
        succeeded = true;
      },
    );
    await this.flushPersistence();
    return succeeded;
  }

  /**
   * Registra un snapshot válido de Anexo B IAMC preservando campos originales e historial multi-día.
   * Deduplica repeticiones exactas y conserva revisiones legítimas bajo la misma `tradeDate`.
   */
  public recordAnexoBSnapshot(
    snapshot: AnexoBStoredRecord,
    options: { readonly availableFromUtcSec?: number | null } = {},
  ): {
    readonly accepted: boolean;
    readonly deduplicated: boolean;
    readonly envelope: AnexoBPersistedEnvelope | null;
    readonly reason: string | null;
  } {
    if (!isValidAnexoBSnapshot(snapshot)) {
      this.recordWarning('Anexo B: rejected invalid or non-finite snapshot before persistence');
      return { accepted: false, deduplicated: false, envelope: null, reason: 'INVALID_ANEXO_B_SNAPSHOT' };
    }
    const availableFromUtcSec =
      options.availableFromUtcSec !== undefined && options.availableFromUtcSec !== null
        ? options.availableFromUtcSec
        : null;
    if (availableFromUtcSec !== null && !isPositiveSafeInt(availableFromUtcSec)) {
      this.recordWarning('Anexo B: rejected invalid availableFromUtcSec');
      return { accepted: false, deduplicated: false, envelope: null, reason: 'INVALID_AVAILABLE_FROM_TIMESTAMP' };
    }

    const tradeDate = snapshot.asOfDate;
    const contentHash = computeAnexoBContentHash(snapshot);
    const dedupKey = `${tradeDate}|${contentHash}`;

    const existingRevisions = this.anexoBRevisionsByDate.get(tradeDate) ?? [];
    const exactMatch = existingRevisions.find((env) => env.contentHash === contentHash);
    if (exactMatch !== undefined) {
      return { accepted: true, deduplicated: true, envelope: exactMatch, reason: 'EXACT_DUPLICATE' };
    }

    const envelope: AnexoBPersistedEnvelope = {
      schemaVersion: PIT_LEDGER_SCHEMA_VERSION,
      recordType: 'ANEXO_B_SNAPSHOT',
      tradeDate,
      revisionSeq: existingRevisions.length + 1,
      contentHash,
      ingestedAtUtcSec: snapshot.ingestedAtUtcSec,
      availableFromUtcSec,
      snapshot,
    };

    const nextList = [...existingRevisions, envelope];
    this.anexoBRevisionsByDate.set(tradeDate, nextList);
    this.anexoBDedupKeys.add(dedupKey);

    if (this.storageDir !== null) {
      const line = `${JSON.stringify(envelope)}\n`;
      this.enqueueDiskTask(
        ANEXO_B_HISTORY_FILENAME,
        async (dir) => {
          await this.fsOps.appendFile(join(dir, ANEXO_B_HISTORY_FILENAME), line);
        },
        () => {
          this.persistedAnexoBCount += 1;
        },
      );
    }

    return { accepted: true, deduplicated: false, envelope, reason: null };
  }

  /**
   * Obtiene el último snapshot válido registrado para una `tradeDate` exacta (o el último global si se omite).
   */
  public getAnexoBByTradeDate(tradeDate?: string | null): AnexoBStoredRecord | null {
    if (tradeDate !== undefined && tradeDate !== null) {
      const list = this.anexoBRevisionsByDate.get(tradeDate);
      const last = list !== undefined && list.length > 0 ? list[list.length - 1] : undefined;
      return last?.snapshot ?? null;
    }
    const dates = [...this.anexoBRevisionsByDate.keys()].sort();
    const latestDate = dates.length > 0 ? dates[dates.length - 1] : undefined;
    if (latestDate === undefined) return null;
    const list = this.anexoBRevisionsByDate.get(latestDate);
    const last = list !== undefined && list.length > 0 ? list[list.length - 1] : undefined;
    return last?.snapshot ?? null;
  }

  /**
   * Selección estrictamente causal para evaluación retrospectiva o en tiempo real:
   * exige `snapshot.tradeDate <= effectiveTradeDate` y, cuando el sobre cuenta con
   * `availableFromUtcSec` explícito y se provee `evaluationUtcSec`, exige `availableFromUtcSec <= evaluationUtcSec`.
   */
  public resolveCausalAnexoB(
    effectiveTradeDate: string,
    options: { readonly evaluationUtcSec?: number } = {},
  ): AnexoBStoredRecord | null {
    if (!isValidCivilDate(effectiveTradeDate)) {
      return null;
    }
    const evalSec = options.evaluationUtcSec;
    const checkAvail = evalSec !== undefined && Number.isFinite(evalSec);

    const eligibleDates = [...this.anexoBRevisionsByDate.keys()]
      .filter((d) => d <= effectiveTradeDate)
      .sort();

    for (let i = eligibleDates.length - 1; i >= 0; i -= 1) {
      const d = eligibleDates[i];
      if (d === undefined) continue;
      const revisions = this.anexoBRevisionsByDate.get(d);
      if (revisions === undefined || revisions.length === 0) continue;
      for (let r = revisions.length - 1; r >= 0; r -= 1) {
        const rev = revisions[r];
        if (rev === undefined) continue;
        if (
          checkAvail &&
          rev.availableFromUtcSec !== null &&
          rev.availableFromUtcSec > evalSec
        ) {
          continue;
        }
        return rev.snapshot;
      }
    }
    return null;
  }

  public getAllLatestAnexoBByDate(): ReadonlyMap<string, AnexoBStoredRecord> {
    const out = new Map<string, AnexoBStoredRecord>();
    const sortedDates = [...this.anexoBRevisionsByDate.keys()].sort();
    for (const d of sortedDates) {
      const list = this.anexoBRevisionsByDate.get(d);
      const last = list !== undefined && list.length > 0 ? list[list.length - 1] : undefined;
      if (last !== undefined) {
        out.set(d, last.snapshot);
      }
    }
    return out;
  }

  public getAnexoBRevisions(tradeDate: string): readonly AnexoBPersistedEnvelope[] {
    return [...(this.anexoBRevisionsByDate.get(tradeDate) ?? [])];
  }

  /**
   * Registra de forma asíncrona y no bloqueante una observación de `ivOnly`.
   */
  public recordIvOnlyObservation(input: IvOnlyLedgerInput): {
    readonly accepted: boolean;
    readonly deduplicated: boolean;
    readonly entry: IvOnlyLedgerEntry | null;
    readonly rejectCode: IvOnlyValidationCode | null;
  } {
    const validated = computeAndValidateIvOnlyEntry(input);
    if (!validated.ok) {
      this.recordWarning(`ivOnly ledger: ${validated.code} — ${validated.message}`);
      return {
        accepted: false,
        deduplicated: false,
        entry: null,
        rejectCode: validated.code,
      };
    }

    const { entry, dedupKey } = validated;
    if (this.ivOnlyDedupKeys.has(dedupKey)) {
      return {
        accepted: true,
        deduplicated: true,
        entry,
        rejectCode: null,
      };
    }

    this.ivOnlyDedupKeys.add(dedupKey);
    this.ivOnlyEntries.push(entry);

    if (this.storageDir !== null) {
      const line = `${JSON.stringify(entry)}\n`;
      this.enqueueDiskTask(
        IV_ONLY_LEDGER_FILENAME,
        async (dir) => {
          await this.fsOps.appendFile(join(dir, IV_ONLY_LEDGER_FILENAME), line);
        },
        () => {
          this.persistedIvOnlyCount += 1;
        },
      );
    }

    return {
      accepted: true,
      deduplicated: false,
      entry,
      rejectCode: null,
    };
  }

  public getIvOnlyEntries(): readonly IvOnlyLedgerEntry[] {
    return [...this.ivOnlyEntries];
  }

  /**
   * Registra de forma asíncrona una calibración `Kappa OU` finita sin alterar fórmulas matemáticas.
   */
  public recordKappaOuCalibration(input: KappaOuLedgerInput): {
    readonly accepted: boolean;
    readonly deduplicated: boolean;
    readonly skippedNonFinite: boolean;
    readonly entry: KappaOuLedgerEntry | null;
    readonly reason: string | null;
  } {
    if (typeof input.kappaPerDay !== 'number' || !Number.isFinite(input.kappaPerDay)) {
      return {
        accepted: false,
        deduplicated: false,
        skippedNonFinite: true,
        entry: null,
        reason: 'NON_FINITE_KAPPA_PER_DAY',
      };
    }

    if (!isPositiveSafeInt(input.asOfUtcSec)) {
      this.recordWarning(`Kappa OU ledger: invalid asOfUtcSec=${String(input.asOfUtcSec)}`);
      return {
        accepted: false,
        deduplicated: false,
        skippedNonFinite: false,
        entry: null,
        reason: 'INVALID_TIMESTAMP',
      };
    }

    if (!isValidCivilDate(input.tradeDate)) {
      this.recordWarning(`Kappa OU ledger: invalid tradeDate=${String(input.tradeDate)}`);
      return {
        accepted: false,
        deduplicated: false,
        skippedNonFinite: false,
        entry: null,
        reason: 'INVALID_TRADE_DATE',
      };
    }

    if (!isNonNegativeSafeInt(input.sampleSize)) {
      this.recordWarning(`Kappa OU ledger: invalid sampleSize=${String(input.sampleSize)}`);
      return {
        accepted: false,
        deduplicated: false,
        skippedNonFinite: false,
        entry: null,
        reason: 'INVALID_SAMPLE_SIZE',
      };
    }

    const sessionRegime = input.sessionRegime.trim();
    const bymaScheduleEra = input.bymaScheduleEra.trim();
    const cclBenchmarkSource = input.cclBenchmarkSource.trim();
    if (sessionRegime === '' || bymaScheduleEra === '' || cclBenchmarkSource === '') {
      this.recordWarning('Kappa OU ledger: empty dimension field');
      return {
        accepted: false,
        deduplicated: false,
        skippedNonFinite: false,
        entry: null,
        reason: 'EMPTY_DIMENSION',
      };
    }

    const halfLifeDays =
      typeof input.halfLifeDays === 'number' && Number.isFinite(input.halfLifeDays)
        ? input.halfLifeDays
        : null;
    const phiHat =
      typeof input.phiHat === 'number' && Number.isFinite(input.phiHat)
        ? input.phiHat
        : null;

    const entry: KappaOuLedgerEntry = {
      schemaVersion: PIT_LEDGER_SCHEMA_VERSION,
      asOfUtcSec: input.asOfUtcSec,
      tradeDate: input.tradeDate,
      sessionRegime,
      bymaScheduleEra,
      kappaPerDay: input.kappaPerDay,
      halfLifeDays,
      sampleSize: input.sampleSize,
      phiHat,
      cclBenchmarkSource,
    };

    const dedupKey = buildKappaOuDedupKey(entry);
    if (this.kappaOuDedupKeys.has(dedupKey)) {
      return {
        accepted: true,
        deduplicated: true,
        skippedNonFinite: false,
        entry,
        reason: 'EXACT_DUPLICATE',
      };
    }

    this.kappaOuDedupKeys.add(dedupKey);
    this.kappaOuEntries.push(entry);
    const groupKey = `${entry.tradeDate}|${entry.sessionRegime}`;
    const group = this.kappaOuByDateRegime.get(groupKey) ?? [];
    group.push(entry);
    this.kappaOuByDateRegime.set(groupKey, group);

    if (this.storageDir !== null) {
      const line = `${JSON.stringify(entry)}\n`;
      this.enqueueDiskTask(
        KAPPA_OU_LEDGER_FILENAME,
        async (dir) => {
          await this.fsOps.appendFile(join(dir, KAPPA_OU_LEDGER_FILENAME), line);
        },
        () => {
          this.persistedKappaOuCount += 1;
        },
      );
    }

    return {
      accepted: true,
      deduplicated: false,
      skippedNonFinite: false,
      entry,
      reason: null,
    };
  }

  public getKappaOuEntries(filter?: {
    readonly tradeDate?: string;
    readonly sessionRegime?: string;
  }): readonly KappaOuLedgerEntry[] {
    if (filter?.tradeDate !== undefined && filter.sessionRegime !== undefined) {
      return [...(this.kappaOuByDateRegime.get(`${filter.tradeDate}|${filter.sessionRegime}`) ?? [])];
    }
    return this.kappaOuEntries.filter((e) => {
      if (filter?.tradeDate !== undefined && e.tradeDate !== filter.tradeDate) return false;
      if (filter?.sessionRegime !== undefined && e.sessionRegime !== filter.sessionRegime) return false;
      return true;
    });
  }

  /**
   * Espera determinísticamente el vaciado completo de todas las operaciones asíncronas de escritura en curso.
   */
  public async flushPersistence(): Promise<void> {
    await this.writeQueue;
  }

  public getDiagnostics(): PitLedgersDiagnostics {
    return {
      mode: this.storageDir === null ? 'IN_MEMORY' : 'DISK',
      storageDir: this.storageDir,
      hydrationCompleted: this.hydrationCompleted,
      hydrationErrors: [...this.hydrationErrors],
      warnings: [...this.warnings],
      writeErrors: [...this.writeErrors],
      persistedCounts: {
        anexoB: this.persistedAnexoBCount,
        ivOnly: this.persistedIvOnlyCount,
        kappaOu: this.persistedKappaOuCount,
      },
    };
  }
}
