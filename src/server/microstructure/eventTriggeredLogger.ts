/**
 * Pieza F2-3 — Event-Triggered Microstructure Logger (Shadow Mode DR-8).
 *
 * Características:
 *  - Ring buffer causal pre-evento en RAM (120 s por `(providerId, symbol)` con evicción estricta).
 *  - Captura estratificada de 5 clases de disparo (`ZONE_TOUCH_CONFIRMED`, `ZONE_TOUCH_UNCONFIRMED`,
 *    `OUT_OF_ZONE_CONTROL`, `REGIME_STRATIFIED_SAMPLE`, `FEED_ANOMALY_EVENT`).
 *  - Guarda causal ex-ante obligatoria (`zoneCreatedAtUtcMs < triggerUtcMs - 300_000`) para toques de zona.
 *  - Deduplicación de ventanas superpuestas (`parentEpisodeId`, `touchOrdinal` 1, 2, ...) con cero
 *    duplicación de frames en disco por clave primaria `(providerId, symbol, receiveTimeUtcMs, localSeq)`.
 *  - Persistencia asíncrona en cola FIFO con aislamiento de errores de I/O:
 *      - `raw_events/dt=YYYY-MM-DD/universe=<UNIVERSE>/frames.jsonl.gz` (NDJSON + gzip RFC 1952 multi-member)
 *      - `episodes/episodes.jsonl` (`schemaVersion: 1`, sin `NaN`)
 *      - `markouts/markouts.jsonl` (`schemaVersion: 1`, sin `NaN`)
 *  - Aislamiento automático en memoria cuando `storageDir === null` o bajo `VITEST=true` sin `storageDir` explícito.
 *  - Regla de gobernanza Nivel 3: todo registro emitido mantiene `regimeTag: 'EXPERIMENT_ONLY'` y `executionAuthorized: false`.
 */

import { appendFile, mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  computeDeterministicEventId,
  isEligibleExAnteZoneTouch,
  type ExAnteZoneRejectionReason,
} from '../../core/microstructure/executionEvaluation.js';
import {
  toDtoNullable,
  type ExecutionMarkout,
  type FeedState,
  type IntendedSide,
  type MarketDataEventEnvelope,
  type MicrostructureExperimentEvent,
  type MicrostructureMetricValidity,
  type ProviderId,
  type TriggerClass,
  type UniverseId,
} from '../../core/microstructure/types.js';

export const MICROSTRUCTURE_LOGGER_SCHEMA_VERSION = 1;
export const DEFAULT_PRE_WINDOW_SEC = 120;
export const DEFAULT_POST_WINDOW_SEC = 300;
export const DEFAULT_PRE_WINDOW_MS = DEFAULT_PRE_WINDOW_SEC * 1_000;
export const DEFAULT_POST_WINDOW_MS = DEFAULT_POST_WINDOW_SEC * 1_000;
export const DEFAULT_MAX_EVENTS_PER_BUFFER = 25_000;
export const DEFAULT_MICROSTRUCTURE_LOGGER_REL_DIR = path.join('data', 'microstructure_logger');

export interface LoggerFsOps {
  mkdir(dirPath: string, options: { readonly recursive: boolean }): Promise<string | undefined>;
  appendFile(filePath: string, data: string | Uint8Array): Promise<void>;
}

const DEFAULT_FS_OPS: LoggerFsOps = {
  mkdir: (dirPath, options) => mkdir(dirPath, options),
  appendFile: (filePath, data) => appendFile(filePath, data),
};

export interface LoggedRawFrame {
  readonly schemaVersion: 1;
  readonly key: string;
  readonly providerId: ProviderId;
  readonly universeId: UniverseId;
  readonly symbol: string;
  readonly receiveTimeUtcMs: number;
  readonly localSeq: number;
  readonly feedState: FeedState;
  readonly envelope: MarketDataEventEnvelope;
}

export interface PersistedEpisodeRecord extends MicrostructureExperimentEvent {
  readonly schemaVersion: 1;
}

export interface PersistedMarkoutRecord extends ExecutionMarkout {
  readonly schemaVersion: 1;
}

export interface EventTriggeredLoggerOptions {
  /**
   * Directorio raíz de persistencia.
   *  - `null`: solo memoria (cero I/O).
   *  - `undefined`: usa `null` bajo `VITEST=true`, o `data/microstructure_logger/` en ejecución normal.
   *  - `string`: ruta explícita de disco (e.g. `os.tmpdir()` en tests).
   */
  readonly storageDir?: string | null;
  readonly maxEventsPerBuffer?: number;
  readonly fsOps?: LoggerFsOps;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

export interface TriggerExperimentEventInput {
  readonly universe: UniverseId;
  readonly symbol: string;
  readonly providerId: ProviderId;
  readonly triggerClass: TriggerClass;
  readonly intendedSide: IntendedSide;
  readonly zoneId: string | null;
  readonly zoneCreatedAtUtcMs: number | null;
  readonly triggerUtcMs: number;
  readonly feedStateAtTrigger: FeedState;
  readonly refMidPrice?: number;
  readonly refSpreadBps?: number;
  readonly unclassifiedVolumeShare?: number;
  readonly metricsSnapshot?: Readonly<Record<string, number>>;
  readonly validityFlags?: readonly MicrostructureMetricValidity[];
}

export interface TriggerExperimentEventResult {
  readonly accepted: boolean;
  readonly rejectionReason: ExAnteZoneRejectionReason | null;
  readonly event: MicrostructureExperimentEvent | null;
  readonly persistedPrefixFrameCount: number;
  readonly extendedExistingEpisode: boolean;
}

export interface LoggerDiagnostics {
  readonly storageDir: string | null;
  readonly bufferedChannelCount: number;
  readonly totalBufferedFrames: number;
  readonly persistedFrameCount: number;
  readonly persistedEpisodeCount: number;
  readonly persistedMarkoutCount: number;
  readonly ioErrorCount: number;
  readonly lastIoErrorMessage: string | null;
}

export interface RawFrameReplayFilter {
  readonly providerId?: ProviderId;
  readonly symbol?: string;
  readonly universeId?: UniverseId;
  readonly dateIso?: string;
  readonly fromUtcMs?: number;
  readonly toUtcMs?: number;
}

interface CaptureWindow {
  readonly startUtcMs: number;
  endUtcMs: number;
}

interface ChannelBufferState {
  readonly key: string;
  readonly frames: LoggedRawFrame[];
  latestReceiveTimeUtcMs: number;
  nextLocalSeq: number;
  readonly captureWindows: CaptureWindow[];
  readonly persistedFrameKeys: Set<string>;
}

interface ActiveEpisodeState {
  readonly parentEpisodeId: string;
  touchCount: number;
  readonly windowStartUtcMs: number;
  windowEndUtcMs: number;
}

export function resolveMicrostructureLoggerStorageDir(
  explicitDir?: string | null,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string | null {
  if (explicitDir === null) {
    return null;
  }
  if (typeof explicitDir === 'string') {
    const trimmed = explicitDir.trim();
    return trimmed.length === 0 ? null : path.resolve(cwd, trimmed);
  }
  if (env['VITEST'] === 'true') {
    return null;
  }
  return path.resolve(cwd, DEFAULT_MICROSTRUCTURE_LOGGER_REL_DIR);
}

function channelKey(providerId: ProviderId, symbol: string): string {
  return `${providerId}:${symbol}`;
}

function framePrimaryKey(
  providerId: ProviderId,
  symbol: string,
  receiveTimeUtcMs: number,
  localSeq: number,
): string {
  return `${providerId}|${symbol}|${String(receiveTimeUtcMs)}|${String(localSeq)}`;
}

function utcDateIsoFromMs(utcMs: number): string {
  return new Date(utcMs).toISOString().slice(0, 10);
}

function jsonSafeReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'number') {
    return toDtoNullable(value);
  }
  return value;
}

function serializeJsonLine(record: unknown): string {
  return `${JSON.stringify(record, jsonSafeReplacer)}\n`;
}

function sanitizeMetricsSnapshot(
  raw: Readonly<Record<string, number>> | undefined,
): Readonly<Record<string, number | null>> {
  const out: Record<string, number | null> = {};
  if (raw === undefined) {
    return out;
  }
  const keys = Object.keys(raw).sort((a, b) => a.localeCompare(b));
  for (const k of keys) {
    const val = raw[k];
    if (val !== undefined) {
      out[k] = toDtoNullable(val);
    }
  }
  return out;
}

function sanitizeValidityFlags(
  flags: readonly MicrostructureMetricValidity[] | undefined,
): readonly MicrostructureMetricValidity[] {
  if (flags === undefined) {
    return [];
  }
  return flags.map((f) => ({
    ...f,
    evaluatedAtUtcMs: Number.isFinite(f.evaluatedAtUtcMs) ? f.evaluatedAtUtcMs : 0,
  }));
}

export class EventTriggeredMicrostructureLogger {
  private readonly storageDir: string | null;
  private readonly maxEventsPerBuffer: number;
  private readonly fsOps: LoggerFsOps;
  private readonly channels = new Map<string, ChannelBufferState>();
  private readonly activeEpisodes = new Map<string, ActiveEpisodeState>();
  private readonly episodesInMemory: PersistedEpisodeRecord[] = [];
  private readonly markoutsInMemory: PersistedMarkoutRecord[] = [];
  private readonly persistedFramesInMemory: LoggedRawFrame[] = [];

  private writeQueue: Promise<void> = Promise.resolve();
  private persistedFrameCount = 0;
  private persistedEpisodeCount = 0;
  private persistedMarkoutCount = 0;
  private ioErrorCount = 0;
  private lastIoErrorMessage: string | null = null;

  public constructor(options: EventTriggeredLoggerOptions = {}) {
    this.storageDir = resolveMicrostructureLoggerStorageDir(
      options.storageDir,
      options.env,
      options.cwd,
    );
    this.maxEventsPerBuffer =
      options.maxEventsPerBuffer !== undefined &&
      Number.isInteger(options.maxEventsPerBuffer) &&
      options.maxEventsPerBuffer > 0
        ? options.maxEventsPerBuffer
        : DEFAULT_MAX_EVENTS_PER_BUFFER;
    this.fsOps = options.fsOps ?? DEFAULT_FS_OPS;
  }

  public getStorageDir(): string | null {
    return this.storageDir;
  }

  private getOrCreateChannel(providerId: ProviderId, symbol: string): ChannelBufferState {
    const key = channelKey(providerId, symbol);
    const existing = this.channels.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const created: ChannelBufferState = {
      key,
      frames: [],
      latestReceiveTimeUtcMs: Number.NEGATIVE_INFINITY,
      nextLocalSeq: 1,
      captureWindows: [],
      persistedFrameKeys: new Set<string>(),
    };
    this.channels.set(key, created);
    return created;
  }

  private enqueueWrite(task: () => Promise<void>): void {
    this.writeQueue = this.writeQueue.then(async () => {
      try {
        await task();
      } catch (err: unknown) {
        this.ioErrorCount += 1;
        this.lastIoErrorMessage = err instanceof Error ? err.message : String(err);
      }
    });
  }

  private persistFramesBatch(frames: readonly LoggedRawFrame[]): void {
    if (frames.length === 0) {
      return;
    }
    for (const f of frames) {
      this.persistedFramesInMemory.push(f);
      this.persistedFrameCount += 1;
    }

    const dir = this.storageDir;
    if (dir === null) {
      return;
    }

    // Particionamiento por dt=YYYY-MM-DD y universe=<UNIVERSE>
    const byPartition = new Map<string, { readonly dt: string; readonly universe: UniverseId; readonly lines: string[] }>();
    for (const frame of frames) {
      const dt = utcDateIsoFromMs(frame.receiveTimeUtcMs);
      const partKey = `${dt}|${frame.universeId}`;
      let bucket = byPartition.get(partKey);
      if (bucket === undefined) {
        bucket = { dt, universe: frame.universeId, lines: [] };
        byPartition.set(partKey, bucket);
      }
      bucket.lines.push(serializeJsonLine(frame));
    }

    for (const part of byPartition.values()) {
      const partDir = path.join(
        dir,
        'raw_events',
        `dt=${part.dt}`,
        `universe=${part.universe}`,
      );
      const filePath = path.join(partDir, 'frames.jsonl.gz');
      const payloadText = part.lines.join('');
      const gzBuffer = gzipSync(Buffer.from(payloadText, 'utf8'));

      this.enqueueWrite(async () => {
        await this.fsOps.mkdir(partDir, { recursive: true });
        await this.fsOps.appendFile(filePath, gzBuffer);
      });
    }
  }

  private isCoveredByCaptureWindow(channel: ChannelBufferState, receiveTimeUtcMs: number): boolean {
    for (const win of channel.captureWindows) {
      if (receiveTimeUtcMs >= win.startUtcMs && receiveTimeUtcMs <= win.endUtcMs) {
        return true;
      }
    }
    return false;
  }

  private registerCaptureWindow(
    channel: ChannelBufferState,
    startUtcMs: number,
    endUtcMs: number,
  ): void {
    for (const win of channel.captureWindows) {
      if (startUtcMs <= win.endUtcMs && endUtcMs >= win.startUtcMs) {
        win.endUtcMs = Math.max(win.endUtcMs, endUtcMs);
        return;
      }
    }
    channel.captureWindows.push({ startUtcMs, endUtcMs });
  }

  /**
   * Registra una trama en el ring buffer causal de 120 s por `(providerId, symbol)`.
   * Evicta estrictamente frames más antiguos que `latestReceiveTimeUtcMs - 120_000`.
   * Si cae dentro de una ventana de captura post-evento activa, persiste sin duplicar.
   */
  public recordFrame(
    envelope: MarketDataEventEnvelope,
    feedState: FeedState,
  ): LoggedRawFrame | null {
    if (!Number.isFinite(envelope.receiveTimeUtcMs) || !Number.isFinite(envelope.eventTimeUtcMs)) {
      return null;
    }

    const channel = this.getOrCreateChannel(envelope.providerId, envelope.symbol);
    const localSeq = channel.nextLocalSeq;
    channel.nextLocalSeq += 1;

    const frame: LoggedRawFrame = {
      schemaVersion: MICROSTRUCTURE_LOGGER_SCHEMA_VERSION,
      key: channel.key,
      providerId: envelope.providerId,
      universeId: envelope.universeId,
      symbol: envelope.symbol,
      receiveTimeUtcMs: envelope.receiveTimeUtcMs,
      localSeq,
      feedState,
      envelope,
    };

    if (envelope.receiveTimeUtcMs > channel.latestReceiveTimeUtcMs) {
      channel.latestReceiveTimeUtcMs = envelope.receiveTimeUtcMs;
    }
    channel.frames.push(frame);

    // Evicción estricta del ring buffer pre-evento (> 120 s) y cota de seguridad
    const cutoffUtcMs = channel.latestReceiveTimeUtcMs - DEFAULT_PRE_WINDOW_MS;
    while (channel.frames.length > 0) {
      const oldest = channel.frames[0];
      if (oldest === undefined || oldest.receiveTimeUtcMs >= cutoffUtcMs) {
        break;
      }
      channel.frames.shift();
    }
    while (channel.frames.length > this.maxEventsPerBuffer) {
      channel.frames.shift();
    }

    // Si pertenece a una ventana post-evento activa, persiste de forma deduplicada
    if (this.isCoveredByCaptureWindow(channel, frame.receiveTimeUtcMs)) {
      const pk = framePrimaryKey(
        frame.providerId,
        frame.symbol,
        frame.receiveTimeUtcMs,
        frame.localSeq,
      );
      if (!channel.persistedFrameKeys.has(pk)) {
        channel.persistedFrameKeys.add(pk);
        this.persistFramesBatch([frame]);
      }
    }

    return frame;
  }

  /**
   * Dispara un episodio experimental estratificado en `t0 = triggerUtcMs`:
   *  - Aplica guarda causal ex-ante (`zoneCreatedAtUtcMs < t0 - 300_000`) en toques de zona.
   *  - Congela el prefijo causal `[t0 - 120_000, t0]` y abre/extiende captura hasta `t0 + 300_000`.
   *  - Deduplica frames solapados y mantiene `parentEpisodeId` y `touchOrdinal` (1, 2, ...).
   */
  public triggerEvent(input: TriggerExperimentEventInput): TriggerExperimentEventResult {
    const eligibility = isEligibleExAnteZoneTouch(
      input.triggerClass,
      input.zoneId,
      input.zoneCreatedAtUtcMs,
      input.triggerUtcMs,
    );
    if (!eligibility.eligible) {
      return {
        accepted: false,
        rejectionReason: eligibility.reason,
        event: null,
        persistedPrefixFrameCount: 0,
        extendedExistingEpisode: false,
      };
    }

    const eventId = computeDeterministicEventId({
      universe: input.universe,
      symbol: input.symbol,
      providerId: input.providerId,
      triggerClass: input.triggerClass,
      triggerUtcMs: input.triggerUtcMs,
      zoneId: input.zoneId,
    });

    const isZoneTrigger =
      input.zoneId !== null &&
      (input.triggerClass === 'ZONE_TOUCH_CONFIRMED' ||
        input.triggerClass === 'ZONE_TOUCH_UNCONFIRMED');
    const episodeKey = isZoneTrigger
      ? `${input.providerId}|${input.symbol}|ZONE:${input.zoneId}`
      : `${input.providerId}|${input.symbol}|CLASS:${input.triggerClass}`;

    const windowStartUtcMs = input.triggerUtcMs - DEFAULT_PRE_WINDOW_MS;
    const windowEndUtcMs = input.triggerUtcMs + DEFAULT_POST_WINDOW_MS;

    let parentEpisodeId = eventId;
    let touchOrdinal = 1;
    let extendedExistingEpisode = false;

    const existingEpisode = this.activeEpisodes.get(episodeKey);
    if (existingEpisode !== undefined && input.triggerUtcMs <= existingEpisode.windowEndUtcMs) {
      existingEpisode.touchCount += 1;
      existingEpisode.windowEndUtcMs = Math.max(existingEpisode.windowEndUtcMs, windowEndUtcMs);
      parentEpisodeId = existingEpisode.parentEpisodeId;
      touchOrdinal = existingEpisode.touchCount;
      extendedExistingEpisode = true;
    } else {
      this.activeEpisodes.set(episodeKey, {
        parentEpisodeId: eventId,
        touchCount: 1,
        windowStartUtcMs,
        windowEndUtcMs,
      });
    }

    // Abre o extiende la ventana de captura en el canal `(providerId, symbol)`
    const channel = this.getOrCreateChannel(input.providerId, input.symbol);
    this.registerCaptureWindow(channel, windowStartUtcMs, windowEndUtcMs);

    // Congela copia inmutable del prefijo [t0 - 120s, t0] sin duplicar frames ya persistidos
    const prefixToPersist: LoggedRawFrame[] = [];
    for (const frame of channel.frames) {
      if (
        frame.receiveTimeUtcMs >= windowStartUtcMs &&
        frame.receiveTimeUtcMs <= input.triggerUtcMs
      ) {
        const pk = framePrimaryKey(
          frame.providerId,
          frame.symbol,
          frame.receiveTimeUtcMs,
          frame.localSeq,
        );
        if (!channel.persistedFrameKeys.has(pk)) {
          channel.persistedFrameKeys.add(pk);
          prefixToPersist.push(frame);
        }
      }
    }
    this.persistFramesBatch(prefixToPersist);

    const event: MicrostructureExperimentEvent = {
      eventId,
      parentEpisodeId,
      touchOrdinal,
      universe: input.universe,
      symbol: input.symbol,
      providerId: input.providerId,
      triggerClass: input.triggerClass,
      intendedSide: input.intendedSide,
      zoneId: input.zoneId,
      zoneCreatedAtUtcMs:
        input.zoneCreatedAtUtcMs !== null ? toDtoNullable(input.zoneCreatedAtUtcMs) : null,
      triggerUtcMs: input.triggerUtcMs,
      preWindowSec: DEFAULT_PRE_WINDOW_SEC,
      postWindowSec: DEFAULT_POST_WINDOW_SEC,
      feedStateAtTrigger: input.feedStateAtTrigger,
      refMidPrice: input.refMidPrice !== undefined ? toDtoNullable(input.refMidPrice) : null,
      refSpreadBps: input.refSpreadBps !== undefined ? toDtoNullable(input.refSpreadBps) : null,
      unclassifiedVolumeShare:
        input.unclassifiedVolumeShare !== undefined
          ? toDtoNullable(input.unclassifiedVolumeShare)
          : null,
      metricsSnapshot: sanitizeMetricsSnapshot(input.metricsSnapshot),
      validityFlags: sanitizeValidityFlags(input.validityFlags),
      regimeTag: 'EXPERIMENT_ONLY',
      executionAuthorized: false,
    };

    const persistedRecord: PersistedEpisodeRecord = {
      schemaVersion: MICROSTRUCTURE_LOGGER_SCHEMA_VERSION,
      ...event,
    };
    this.episodesInMemory.push(persistedRecord);
    this.persistedEpisodeCount += 1;

    const dir = this.storageDir;
    if (dir !== null) {
      const episodesDir = path.join(dir, 'episodes');
      const episodesFile = path.join(episodesDir, 'episodes.jsonl');
      const line = serializeJsonLine(persistedRecord);
      this.enqueueWrite(async () => {
        await this.fsOps.mkdir(episodesDir, { recursive: true });
        await this.fsOps.appendFile(episodesFile, line);
      });
    }

    return {
      accepted: true,
      rejectionReason: null,
      event,
      persistedPrefixFrameCount: prefixToPersist.length,
      extendedExistingEpisode,
    };
  }

  /**
   * Registra un markout contrafactual en `markouts/markouts.jsonl` preservando gobernanza Nivel 3.
   */
  public recordMarkout(markout: ExecutionMarkout): PersistedMarkoutRecord {
    const persisted: PersistedMarkoutRecord = {
      ...markout,
      schemaVersion: MICROSTRUCTURE_LOGGER_SCHEMA_VERSION,
      regimeTag: 'EXPERIMENT_ONLY',
      executionAuthorized: false,
    };
    this.markoutsInMemory.push(persisted);
    this.persistedMarkoutCount += 1;

    const dir = this.storageDir;
    if (dir !== null) {
      const markoutsDir = path.join(dir, 'markouts');
      const markoutsFile = path.join(markoutsDir, 'markouts.jsonl');
      const line = serializeJsonLine(persisted);
      this.enqueueWrite(async () => {
        await this.fsOps.mkdir(markoutsDir, { recursive: true });
        await this.fsOps.appendFile(markoutsFile, line);
      });
    }
    return persisted;
  }

  /**
   * Espera a que la cola FIFO de escrituras a disco se vacíe por completo.
   */
  public async flush(): Promise<void> {
    await this.writeQueue;
  }

  /**
   * Devuelve una copia inmutable del ring buffer actual para `(providerId, symbol)`.
   */
  public getBufferedFrames(providerId: ProviderId, symbol: string): readonly LoggedRawFrame[] {
    const channel = this.channels.get(channelKey(providerId, symbol));
    return channel === undefined ? [] : [...channel.frames];
  }

  public getEpisodesInMemory(): readonly PersistedEpisodeRecord[] {
    return [...this.episodesInMemory];
  }

  public getMarkoutsInMemory(): readonly PersistedMarkoutRecord[] {
    return [...this.markoutsInMemory];
  }

  public getPersistedFramesInMemory(): readonly LoggedRawFrame[] {
    return [...this.persistedFramesInMemory];
  }

  public getDiagnostics(): LoggerDiagnostics {
    let totalBufferedFrames = 0;
    for (const ch of this.channels.values()) {
      totalBufferedFrames += ch.frames.length;
    }
    return {
      storageDir: this.storageDir,
      bufferedChannelCount: this.channels.size,
      totalBufferedFrames,
      persistedFrameCount: this.persistedFrameCount,
      persistedEpisodeCount: this.persistedEpisodeCount,
      persistedMarkoutCount: this.persistedMarkoutCount,
      ioErrorCount: this.ioErrorCount,
      lastIoErrorMessage: this.lastIoErrorMessage,
    };
  }
}

async function listPartitionGzipFiles(rawEventsRoot: string): Promise<readonly string[]> {
  let dtEntries: string[];
  try {
    dtEntries = await readdir(rawEventsRoot);
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const dtName of [...dtEntries].sort((a, b) => a.localeCompare(b))) {
    if (!dtName.startsWith('dt=')) {
      continue;
    }
    const dtDir = path.join(rawEventsRoot, dtName);
    let universeEntries: string[];
    try {
      universeEntries = await readdir(dtDir);
    } catch {
      continue;
    }
    for (const univName of [...universeEntries].sort((a, b) => a.localeCompare(b))) {
      if (!univName.startsWith('universe=')) {
        continue;
      }
      files.push(path.join(dtDir, univName, 'frames.jsonl.gz'));
    }
  }
  return files;
}

/**
 * Reconstruye desde disco (`raw_events/dt=YYYY-MM-DD/universe=<UNIVERSE>/frames.jsonl.gz`)
 * la secuencia exacta de `LoggedRawFrame` ordenada por `(receiveTimeUtcMs, localSeq)`.
 */
export async function replayRawFramesFromDisk(
  storageDir: string,
  filter: RawFrameReplayFilter = {},
): Promise<readonly LoggedRawFrame[]> {
  const rawEventsRoot = path.join(storageDir, 'raw_events');
  const gzFiles = await listPartitionGzipFiles(rawEventsRoot);

  const seenKeys = new Set<string>();
  const frames: LoggedRawFrame[] = [];

  for (const filePath of gzFiles) {
    if (filter.dateIso !== undefined && !filePath.includes(`dt=${filter.dateIso}`)) {
      continue;
    }
    if (filter.universeId !== undefined && !filePath.includes(`universe=${filter.universeId}`)) {
      continue;
    }

    let compressed: Buffer;
    try {
      compressed = await readFile(filePath);
    } catch {
      continue;
    }
    if (compressed.length === 0) {
      continue;
    }

    const decompressed = gunzipSync(compressed).toString('utf8');
    const lines = decompressed.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      const parsed = JSON.parse(trimmed) as LoggedRawFrame;
      if (filter.providerId !== undefined && parsed.providerId !== filter.providerId) {
        continue;
      }
      if (filter.symbol !== undefined && parsed.symbol !== filter.symbol) {
        continue;
      }
      if (filter.universeId !== undefined && parsed.universeId !== filter.universeId) {
        continue;
      }
      if (filter.fromUtcMs !== undefined && parsed.receiveTimeUtcMs < filter.fromUtcMs) {
        continue;
      }
      if (filter.toUtcMs !== undefined && parsed.receiveTimeUtcMs > filter.toUtcMs) {
        continue;
      }

      const pk = framePrimaryKey(
        parsed.providerId,
        parsed.symbol,
        parsed.receiveTimeUtcMs,
        parsed.localSeq,
      );
      if (seenKeys.has(pk)) {
        continue;
      }
      seenKeys.add(pk);
      frames.push(parsed);
    }
  }

  frames.sort((a, b) => {
    if (a.receiveTimeUtcMs !== b.receiveTimeUtcMs) {
      return a.receiveTimeUtcMs - b.receiveTimeUtcMs;
    }
    if (a.localSeq !== b.localSeq) {
      return a.localSeq - b.localSeq;
    }
    return a.key.localeCompare(b.key);
  });

  return frames;
}

/**
 * Lee episodios persistidos en `episodes/episodes.jsonl`.
 */
export async function readEpisodesFromDisk(
  storageDir: string,
): Promise<readonly PersistedEpisodeRecord[]> {
  const filePath = path.join(storageDir, 'episodes', 'episodes.jsonl');
  let content: string;
  try {
    content = await readFile(filePath, 'utf8');
  } catch {
    return [];
  }
  const out: PersistedEpisodeRecord[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    out.push(JSON.parse(trimmed) as PersistedEpisodeRecord);
  }
  return out;
}

/**
 * Lee markouts persistidos en `markouts/markouts.jsonl`.
 */
export async function readMarkoutsFromDisk(
  storageDir: string,
): Promise<readonly PersistedMarkoutRecord[]> {
  const filePath = path.join(storageDir, 'markouts', 'markouts.jsonl');
  let content: string;
  try {
    content = await readFile(filePath, 'utf8');
  } catch {
    return [];
  }
  const out: PersistedMarkoutRecord[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    out.push(JSON.parse(trimmed) as PersistedMarkoutRecord);
  }
  return out;
}
