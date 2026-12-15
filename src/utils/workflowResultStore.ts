import { APP_CONFIG } from '../config';
import type {
  NullFillOutput,
  UtosBatch,
  UtosSchemaValidation,
  UtosSubmissionResult,
  UtosWorkflowStage,
  WorkflowDoneResponse,
  WorkflowResultEnvelope,
} from '../types/utos';
import { fillWorkflowNulls, type NullFillProgress } from './nullFiller';
import {
  createUtosSignedUrl,
  downloadUtosRunObject,
  listUtosRunObjects,
} from './supabaseClient';
import {
  buildBatchUtosPayload,
  clearUtosJob,
  formatWebhookErrorMessage,
  normalizeWorkflowResult,
  submitUtosPayload,
  transformAndValidateBatch,
} from './utosProcessor';
import {
  extractWorkflowManifest,
  extractWorkflowStatus,
  fetchWorkflowFiles,
} from './workflowFiles';

const DATABASE_NAME = 'dataset-schema-inspector';
const STORE_NAME = 'workflow-results';
const FILLED_STORE = 'workflow-filled-results';
const RUN_STORE = 'utos-runs';
const RESULT_KEY = 'latest';
const LAST_RESULT_RUN_KEY = '__last_run_id__';
const CURRENT_RUN_KEY = 'current-run-id';

function openResultDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in globalThis)) {
      reject(new Error('IndexedDB is unavailable in this browser.'));
      return;
    }

    const request = indexedDB.open(DATABASE_NAME, 3);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME);
      }
      if (!database.objectStoreNames.contains(FILLED_STORE)) {
        database.createObjectStore(FILLED_STORE);
      }
      if (!database.objectStoreNames.contains(RUN_STORE)) {
        database.createObjectStore(RUN_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open result storage.'));
  });
}

export async function saveWorkflowResult(envelope: WorkflowResultEnvelope): Promise<void> {
  const database = await openResultDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite');
      const store = transaction.objectStore(STORE_NAME);
      const runId = envelope.result?.run_id;
      const cleanOriginal: WorkflowResultEnvelope = {
        result: envelope.result,
        sourceCounts: envelope.sourceCounts,
        rawResponse: envelope.rawResponse,
      };
      if (runId) {
        store.put(cleanOriginal, runId);
        store.put(runId, LAST_RESULT_RUN_KEY);
      } else {
        store.put(cleanOriginal, RESULT_KEY);
      }
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('Could not save workflow result.'));
      transaction.onabort = () => reject(transaction.error || new Error('Workflow result save was aborted.'));
    });
  } finally {
    database.close();
  }
}

export async function saveFilledWorkflowResult(
  runId: string | undefined,
  filledOutput: NullFillOutput
): Promise<void> {
  const database = await openResultDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(FILLED_STORE, 'readwrite');
      const store = transaction.objectStore(FILLED_STORE);
      const key = runId || filledOutput.run_id || RESULT_KEY;
      store.put(structuredClone(filledOutput), key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('Could not save filled dataset.'));
      transaction.onabort = () => reject(transaction.error || new Error('Filled dataset save was aborted.'));
    });
  } finally {
    database.close();
  }
}

export async function loadFilledWorkflowResult(runId?: string): Promise<NullFillOutput | null> {
  const database = await openResultDatabase();
  try {
    return await new Promise<NullFillOutput | null>((resolve, reject) => {
      const transaction = database.transaction([STORE_NAME, FILLED_STORE], 'readonly');
      const resultStore = transaction.objectStore(STORE_NAME);
      const filledStore = transaction.objectStore(FILLED_STORE);
      if (runId) {
        const req = filledStore.get(runId);
        req.onsuccess = () => resolve((req.result as NullFillOutput | undefined) || null);
        req.onerror = () => reject(req.error || new Error('Could not load filled dataset.'));
        return;
      }
      const pointer = resultStore.get(LAST_RESULT_RUN_KEY);
      pointer.onerror = () => reject(pointer.error || new Error('Could not load last run pointer.'));
      pointer.onsuccess = () => {
        const lastRunId = pointer.result as string | undefined;
        const targetKey = typeof lastRunId === 'string' && lastRunId ? lastRunId : RESULT_KEY;
        const req = filledStore.get(targetKey);
        req.onsuccess = () => {
          if (req.result) {
            resolve(req.result as NullFillOutput);
            return;
          }
          if (targetKey !== RESULT_KEY) {
            const fallback = filledStore.get(RESULT_KEY);
            fallback.onsuccess = () => resolve((fallback.result as NullFillOutput | undefined) || null);
            fallback.onerror = () => reject(fallback.error || new Error('Could not load filled dataset.'));
          } else {
            resolve(null);
          }
        };
        req.onerror = () => reject(req.error || new Error('Could not load filled dataset.'));
      };
    });
  } finally {
    database.close();
  }
}

export async function clearWorkflowResult(runId?: string): Promise<void> {
  const database = await openResultDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction([STORE_NAME, FILLED_STORE], 'readwrite');
      const store = transaction.objectStore(STORE_NAME);
      const filledStore = transaction.objectStore(FILLED_STORE);
      const pointer = store.get(LAST_RESULT_RUN_KEY);
      pointer.onsuccess = () => {
        const lastRunId = pointer.result as string | undefined;
        if (lastRunId) {
          store.delete(lastRunId);
          filledStore.delete(lastRunId);
        }
        if (runId) {
          store.delete(runId);
          filledStore.delete(runId);
        }
        store.delete(LAST_RESULT_RUN_KEY);
        store.delete(RESULT_KEY);
        filledStore.delete(RESULT_KEY);
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('Could not clear workflow result.'));
      transaction.onabort = () => reject(transaction.error || new Error('Workflow result clear was aborted.'));
    });
  } finally {
    database.close();
  }
}

export async function loadWorkflowResult(runId?: string): Promise<WorkflowResultEnvelope | null> {
  const database = await openResultDatabase();
  try {
    return await new Promise<WorkflowResultEnvelope | null>((resolve, reject) => {
      const store = database.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME);
      if (runId) {
        const request = store.get(runId);
        request.onsuccess = () => resolve((request.result as WorkflowResultEnvelope | undefined) || null);
        request.onerror = () => reject(request.error || new Error('Could not load workflow result.'));
        return;
      }
      const pointer = store.get(LAST_RESULT_RUN_KEY);
      pointer.onerror = () => reject(pointer.error || new Error('Could not load last workflow run ID.'));
      pointer.onsuccess = () => {
        const lastRunId = pointer.result as string | undefined;
        const targetKey = typeof lastRunId === 'string' && lastRunId ? lastRunId : RESULT_KEY;
        const request = store.get(targetKey);
        request.onsuccess = () => {
          if (request.result) {
            resolve(request.result as WorkflowResultEnvelope);
            return;
          }
          if (targetKey !== RESULT_KEY) {
            const fallback = store.get(RESULT_KEY);
            fallback.onsuccess = () => resolve((fallback.result as WorkflowResultEnvelope | undefined) || null);
            fallback.onerror = () => reject(fallback.error || new Error('Could not load workflow result.'));
          } else {
            resolve(null);
          }
        };
        request.onerror = () => reject(request.error || new Error('Could not load workflow result.'));
      };
    });
  } finally {
    database.close();
  }
}

export interface UtosRunLogEntry {
  batchId: string;
  attempt: number;
  startedAt: string;
  durationMs?: number;
  statusCode?: number;
  responseBytes?: number;
  outcome: string;
  kind: 'post' | 'storage';
}

export type UtosRunPhase =
  | 'sending_batches'
  | 'workflow_processing'
  | 'poll_timeout'
  | 'fetching_results'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface UtosRunSnapshot {
  runId: string;
  phase: UtosRunPhase;
  stage: UtosWorkflowStage;
  startedAtMs: number;
  workflowProcessingStartedAtMs?: number;
  route2StartedAtMs?: number;
  schemaKey: string;
  zipKey: string;
  webhookUrl: string;
  schemaValidation: UtosSchemaValidation;
  batches: UtosBatch[];
  logs: UtosRunLogEntry[];
  sourceCounts: Record<string, number>;
  finalPosted: boolean;
  resultObtained: boolean;
  hasWorkflowResult: boolean;
  rawWorkflowResponse: string | null;
  showUnrecognized: boolean;
  submissionResult: UtosSubmissionResult | null;
  notice: string;
  activeBatchId: string | null;
  retrying: boolean;
  checkingResult?: boolean;
  stageMessage?: string;
  stageProgress?: number;
}

type ResultSink = (envelope: WorkflowResultEnvelope | null) => Promise<void> | void;

let current: UtosRunSnapshot | null = null;
let runToken = 0;
let activeRoute2Token = 0;
let route2RunningForToken = 0;
let locked = false;
let isCancellingRun = false;
const cancelledRunIds = new Set<string>();
let runAbortController: AbortController | null = null;
let preFinalAbortController: AbortController | null = null;
let lifecycleAbortController: AbortController | null = null;
let resultSink: ResultSink | null = null;
let restorePromise: Promise<void> | null = null;
let resultRestorePromise: Promise<void> | null = null;
let discardGeneration = 0;
const listeners = new Set<(snapshot: UtosRunSnapshot | null) => void>();
export interface WorkflowFillProgressState {
  isFilling: boolean;
  startedAtMs: number;
  rulesDurationMs: number;
  llmRequestsDone: number;
  llmRequestsTotal: number;
  filledCells: number;
  totalNullCells: number;
  message: string;
}

export interface WorkflowResultStoreState {
  envelope: WorkflowResultEnvelope | null;
  filledOutput: NullFillOutput | null;
  fillProgress: WorkflowFillProgressState;
  fillError: string | null;
  persistenceError: string | null;
}

const INITIAL_FILL_PROGRESS: WorkflowFillProgressState = {
  isFilling: false,
  startedAtMs: 0,
  rulesDurationMs: 0,
  llmRequestsDone: 0,
  llmRequestsTotal: 0,
  filledCells: 0,
  totalNullCells: 0,
  message: '',
};

let storeWorkflowEnvelope: WorkflowResultEnvelope | null = null;
let storeFilledOutput: NullFillOutput | null = null;
let storeFillProgress: WorkflowFillProgressState = { ...INITIAL_FILL_PROGRESS };
let storeFillError: string | null = null;
let nullFillAbortController: AbortController | null = null;
let storePersistenceError: string | null = null;
const resultListeners = new Set<(state: WorkflowResultStoreState) => void>();
let persistQueued: UtosRunSnapshot | null | undefined;
let persisting = false;
let persistWait: Promise<void> = Promise.resolve();

function emitResult() {
  const snapshot = getWorkflowResultState();
  resultListeners.forEach((listener) => listener(snapshot));
}

export function getWorkflowResultState(): WorkflowResultStoreState {
  return {
    envelope: storeWorkflowEnvelope,
    filledOutput: storeFilledOutput,
    fillProgress: { ...storeFillProgress },
    fillError: storeFillError,
    persistenceError: storePersistenceError,
  };
}

export function subscribeWorkflowResult(
  listener: (state: WorkflowResultStoreState) => void
): () => void {
  resultListeners.add(listener);
  listener(getWorkflowResultState());
  return () => resultListeners.delete(listener);
}

export async function restoreLatestWorkflowResult(): Promise<WorkflowResultEnvelope | null> {
  if (!resultRestorePromise) {
    resultRestorePromise = (async () => {
      const generation = discardGeneration;
      try {
        const stored = await loadWorkflowResult();
        if (generation !== discardGeneration) return;
        const targetRunId = stored?.result?.run_id;
        const storedFilled = await loadFilledWorkflowResult(targetRunId).catch(() => null);
        if (generation !== discardGeneration) return;
        if (stored && !storeWorkflowEnvelope) {
          storeWorkflowEnvelope = stored;
          storePersistenceError = null;
        }
        if (storedFilled && !storeFilledOutput) {
          storeFilledOutput = storedFilled;
        }
        if (stored || storedFilled) emitResult();
      } catch (error) {
        console.error('Could not restore the workflow result from IndexedDB.', error);
      }
    })();
  }
  await resultRestorePromise;
  return storeWorkflowEnvelope;
}

export async function reloadWorkflowResultFromStorage(): Promise<WorkflowResultEnvelope | null> {
  const stored = await loadWorkflowResult();
  const storedFilled = await loadFilledWorkflowResult(stored?.result?.run_id).catch(() => null);
  if (stored) {
    storeWorkflowEnvelope = stored;
    storePersistenceError = null;
    if (storedFilled) storeFilledOutput = storedFilled;
    emitResult();
    await resultSink?.(stored);
  }
  return stored;
}

function isActiveRunSnapshot(snapshot: UtosRunSnapshot | null): boolean {
  if (!snapshot) return false;
  return (
    snapshot.phase === 'sending_batches' ||
    snapshot.phase === 'workflow_processing' ||
    snapshot.phase === 'fetching_results'
  );
}

function isRunCancelled(runId?: string | null): boolean {
  if (current?.phase === 'cancelled') return true;
  if (runId && cancelledRunIds.has(runId)) return true;
  if (current?.runId && cancelledRunIds.has(current.runId)) return true;
  return false;
}

export function isUtosRunActive(): boolean {
  return isActiveRunSnapshot(current) || storeFillProgress.isFilling;
}

export function cancelWorkflowNullFill(): void {
  nullFillAbortController?.abort();
}

export async function startWorkflowNullFill(options?: {
  schemaOverride?: Record<string, unknown> | null;
  maxCellsPerRun?: number;
  model?: string;
  fetchFn?: typeof fetch;
}): Promise<NullFillOutput | null> {
  const sourceResult = storeWorkflowEnvelope?.result;
  if (!sourceResult) return null;
  if (isRunCancelled(sourceResult.run_id)) return null;
  if (storeFillProgress.isFilling) return null;

  nullFillAbortController?.abort();
  const controller = new AbortController();
  nullFillAbortController = controller;
  const runSignal = runAbortController?.signal;
  const onRunAbort = () => controller.abort();
  if (runSignal) {
    if (runSignal.aborted) return null;
    runSignal.addEventListener('abort', onRunAbort, { once: true });
  }
  const startedAtMs = Date.now();
  storeFillError = null;
  storeFillProgress = {
    isFilling: true,
    startedAtMs,
    rulesDurationMs: 0,
    llmRequestsDone: 0,
    llmRequestsTotal: 0,
    filledCells: 0,
    totalNullCells: 0,
    message: 'Running local rules in Web Worker…',
  };
  emitResult();

  try {
    const output = await fillWorkflowNulls(sourceResult, {
      model: options?.model,
      maxCellsPerRun: options?.maxCellsPerRun,
      schemaOverride: options?.schemaOverride ?? current?.schemaValidation?.rawSchema ?? null,
      abortSignal: controller.signal,
      fetchFn: options?.fetchFn,
      onProgress: (p: NullFillProgress) => {
        if (controller.signal.aborted || isRunCancelled(sourceResult.run_id)) return;
        storeFillProgress = {
          isFilling: true,
          startedAtMs,
          rulesDurationMs: p.rulesDurationMs,
          llmRequestsDone: p.llmRequestsDone,
          llmRequestsTotal: p.llmRequestsTotal,
          filledCells: p.filledCells,
          totalNullCells: p.totalNullCells,
          message: p.message,
        };
        emitResult();
      },
    });

    // Never persist partial filled output if the whole run was cancelled
    if (isRunCancelled(sourceResult.run_id)) {
      return null;
    }

    if (output.completedEntities.length > 0 || !output.cancelled) {
      storeFilledOutput = output;
      try {
        await saveFilledWorkflowResult(sourceResult.run_id, output);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Could not save filled dataset to IndexedDB.';
        storePersistenceError = msg;
      }
    }
    return output;
  } catch (err) {
    if ((err instanceof DOMException && err.name === 'AbortError') || controller.signal.aborted || isRunCancelled(sourceResult.run_id)) {
      return null;
    }
    storeFillError = err instanceof Error ? err.message : 'Could not complete null filling.';
    return null;
  } finally {
    runSignal?.removeEventListener('abort', onRunAbort);
    if (nullFillAbortController === controller) {
      nullFillAbortController = null;
    }
    storeFillProgress = { ...INITIAL_FILL_PROGRESS };
    emitResult();
  }
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('Run store transaction failed.'));
    transaction.onabort = () => reject(transaction.error || new Error('Run store transaction aborted.'));
  });
}

async function saveUtosRunRecord(snapshot: UtosRunSnapshot): Promise<void> {
  const copy = structuredClone(snapshot);
  const database = await openResultDatabase();
  try {
    const transaction = database.transaction(RUN_STORE, 'readwrite');
    const store = transaction.objectStore(RUN_STORE);
    store.put(copy, copy.runId);
    store.put(copy.runId, CURRENT_RUN_KEY);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

async function deleteUtosRunRecord(): Promise<void> {
  const database = await openResultDatabase();
  try {
    const transaction = database.transaction(RUN_STORE, 'readwrite');
    const store = transaction.objectStore(RUN_STORE);
    const pointer = store.get(CURRENT_RUN_KEY);
    pointer.onsuccess = () => {
      const runId = pointer.result as string | undefined;
      if (runId) store.delete(runId);
      store.delete(CURRENT_RUN_KEY);
    };
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

async function loadUtosRunRecord(): Promise<UtosRunSnapshot | null> {
  const database = await openResultDatabase();
  try {
    return await new Promise<UtosRunSnapshot | null>((resolve, reject) => {
      const transaction = database.transaction(RUN_STORE, 'readonly');
      const store = transaction.objectStore(RUN_STORE);
      const pointer = store.get(CURRENT_RUN_KEY);
      pointer.onerror = () => reject(pointer.error || new Error('Could not load the current run.'));
      pointer.onsuccess = () => {
        const runId = pointer.result as string | undefined;
        if (!runId) {
          resolve(null);
          return;
        }
        const record = store.get(runId);
        record.onerror = () => reject(record.error || new Error('Could not load the run.'));
        record.onsuccess = () => resolve((record.result as UtosRunSnapshot | undefined) || null);
      };
    });
  } finally {
    database.close();
  }
}

function queuePersist(snapshot: UtosRunSnapshot | null) {
  persistQueued = snapshot;
  if (persisting) return;
  persisting = true;
  persistWait = new Promise((resolve) => {
    void (async () => {
      try {
        while (persistQueued !== undefined) {
          const next = persistQueued;
          persistQueued = undefined;
          try {
            if (next) await saveUtosRunRecord(next);
            else await deleteUtosRunRecord();
          } catch (error) {
            console.error('Could not persist the U-to-S run.', error);
          }
        }
      } finally {
        persisting = false;
        if (persistQueued !== undefined) queuePersist(persistQueued);
        resolve();
      }
    })();
  });
}

function emit() {
  const snapshot = current;
  listeners.forEach((listener) => listener(snapshot));
  queuePersist(snapshot);
}

function patch(updates: Partial<UtosRunSnapshot>) {
  if (!current) return;
  current = { ...current, ...updates };
  emit();
}

function updateBatch(batchId: string, updates: Partial<UtosBatch>) {
  if (!current) return;
  current = {
    ...current,
    batches: current.batches.map((batch) => batch.batchId === batchId ? { ...batch, ...updates } : batch),
  };
  emit();
}

function logEntry(entry: UtosRunLogEntry) {
  if (!current) return;
  const logs = [...current.logs];
  const index = logs.findIndex((item) => item.batchId === entry.batchId && item.attempt === entry.attempt && item.kind === entry.kind);
  if (index < 0) logs.push(entry);
  else logs[index] = { ...logs[index], ...entry };
  current = { ...current, logs };
  emit();
}

function responseTextOf(result: UtosSubmissionResult): string {
  if (typeof result.rawResponseBody === 'string') return result.rawResponseBody;
  if (typeof result.responseBody === 'string') return result.responseBody;
  if (result.responseBody === undefined) return '';
  try {
    return JSON.stringify(result.responseBody);
  } catch {
    return String(result.responseBody);
  }
}

function responseValue(result: UtosSubmissionResult): unknown {
  return result.responseBody ?? result.rawResponseBody;
}

function isGatewayOrNetworkTimeout(result: UtosSubmissionResult): boolean {
  const status = result.httpStatus;
  if (status === 504 || status === 502 || status === 524) return true;
  if (result.isTimeout && !result.cancelled) return true;
  return status === undefined && !result.cancelled;
}

function expectedEntitiesFromMeta(meta: Record<string, unknown>): string[] {
  const fromCounts = meta.row_counts && typeof meta.row_counts === 'object' && !Array.isArray(meta.row_counts)
    ? Object.keys(meta.row_counts as Record<string, unknown>).filter((name) => name && name !== '_meta')
    : [];
  if (fromCounts.length > 0) return fromCounts;

  const fromParts = meta.parts && typeof meta.parts === 'object' && !Array.isArray(meta.parts)
    ? Object.keys(meta.parts as Record<string, unknown>).filter((name) => name && name !== '_meta')
    : [];
  if (fromParts.length > 0) return fromParts;

  const schema = meta.schema && typeof meta.schema === 'object' ? meta.schema as Record<string, unknown> : null;
  const rawEntities = schema && Array.isArray(schema.entities)
    ? schema.entities
    : schema && Array.isArray(schema.tables)
    ? schema.tables
    : [];
  return rawEntities
    .map((e) => (e && typeof e === 'object' ? String((e as Record<string, unknown>).name || (e as Record<string, unknown>).entity || '') : ''))
    .filter((name) => Boolean(name) && name !== '_meta');
}

async function fetchAndSaveDoneManifest(
  token: number,
  manifest: WorkflowDoneResponse,
  raw: string,
  httpStatus?: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!current || token !== runToken || signal?.aborted || isRunCancelled(current.runId)) return false;
  const activeRunId = current.runId;
  patch({
    resultObtained: true,
    phase: 'fetching_results',
    stage: 'fetching_results',
    stageMessage: 'Fetching tables',
    stageProgress: 0,
    notice: '',
    submissionResult: {
      ...(current.submissionResult || { status: 'success' }),
      status: 'success',
      httpStatus,
      errorMessage: undefined,
    },
  });
  try {
    const envelope = await fetchWorkflowFiles(
      manifest,
      current.schemaValidation.rawSchema || {},
      current.sourceCounts,
      activeRunId,
      (partialEnvelope) => {
        if (!current || token !== runToken || signal?.aborted || isRunCancelled(activeRunId)) return;
        storeWorkflowEnvelope = partialEnvelope;
        emitResult();
        const loadedCount = Object.keys(partialEnvelope.result?.tables || {}).length;
        patch({
          stageMessage: `Fetching tables (${loadedCount} table${loadedCount === 1 ? '' : 's'} loaded)…`,
        });
      },
      async (entity) => {
        if (signal?.aborted || isRunCancelled(activeRunId)) return null;
        const filename = entity === '_meta' ? 'result__meta.json' : `result_${entity}.json`;
        const signed = await createUtosSignedUrl(activeRunId, filename, 3600, APP_CONFIG.storageBucket, signal);
        return signed.data;
      },
      signal
    );
    if (!current || token !== runToken || signal?.aborted || isRunCancelled(activeRunId)) return false;
    await saveResult(envelope, raw);
    if (envelope.result?.warnings.length && current && token === runToken && !isRunCancelled(activeRunId)) {
      patch({ notice: `Some result files could not be fetched: ${envelope.result.warnings.join(' ')}` });
    }
    return true;
  } catch (error) {
    if ((error instanceof DOMException && error.name === 'AbortError') || signal?.aborted || isRunCancelled(activeRunId)) {
      return false;
    }
    const message = error instanceof Error ? error.message : 'Could not fetch workflow result files.';
    if (current && token === runToken) {
      patch({
        phase: 'failed',
        stage: 'failed',
        stageMessage: message,
        notice: message,
        submissionResult: { status: 'error', httpStatus, rawResponseBody: raw, errorMessage: message },
      });
    }
    return false;
  }
}

async function checkSupabaseOnce(token: number, signal?: AbortSignal): Promise<'done' | 'pending' | 'error'> {
  if (!current || token !== runToken || signal?.aborted || isRunCancelled(current.runId)) return 'error';
  if (current.resultObtained || current.hasWorkflowResult) return 'done';

  const runId = current.runId;
  const finalBatch = current.batches.find((batch) => batch.batchIndex === batch.totalBatches);
  const logBatchId = finalBatch?.batchId || 'supabase-result';
  const attempt = current.logs.filter((entry) => entry.batchId === logBatchId && entry.kind === 'storage').length + 1;
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();

  const listRes = await listUtosRunObjects(runId, APP_CONFIG.storageBucket, signal);
  if (!current || token !== runToken || signal?.aborted || isRunCancelled(runId)) return 'error';

  if (listRes.accessDenied) {
    const msg = listRes.error || 'No read access to the result bucket. Add a Storage read policy for the bucket or use the workflow response.';
    logEntry({ batchId: logBatchId, attempt, startedAt, durationMs: performance.now() - startedMs, statusCode: 403, outcome: msg, kind: 'storage' });
    patch({
      phase: 'failed',
      stage: 'failed',
      stageMessage: msg,
      notice: msg,
      submissionResult: { status: 'error', httpStatus: 403, errorMessage: msg },
    });
    return 'error';
  }
  if (listRes.error || !listRes.data) {
    logEntry({ batchId: logBatchId, attempt, startedAt, durationMs: performance.now() - startedMs, outcome: listRes.error || 'List error', kind: 'storage' });
    return 'pending';
  }

  const names = new Set(listRes.data.map((entry) => entry.name));
  if (!names.has('result__meta.json')) {
    logEntry({ batchId: logBatchId, attempt, startedAt, durationMs: performance.now() - startedMs, statusCode: 200, outcome: `Waiting (${names.size} files, no result__meta.json yet)`, kind: 'storage' });
    return 'pending';
  }

  const metaRes = await downloadUtosRunObject<Record<string, unknown>>(runId, 'result__meta.json', APP_CONFIG.storageBucket, signal);
  if (!current || token !== runToken || signal?.aborted || isRunCancelled(runId)) return 'error';
  if (metaRes.accessDenied) {
    const msg = metaRes.error || 'No read access to the result bucket. Add a Storage read policy for the bucket or use the workflow response.';
    logEntry({ batchId: logBatchId, attempt, startedAt, durationMs: performance.now() - startedMs, statusCode: 403, outcome: msg, kind: 'storage' });
    patch({
      phase: 'failed',
      stage: 'failed',
      stageMessage: msg,
      notice: msg,
      submissionResult: { status: 'error', httpStatus: 403, errorMessage: msg },
    });
    return 'error';
  }
  if (metaRes.error || !metaRes.data || typeof metaRes.data !== 'object') {
    logEntry({ batchId: logBatchId, attempt, startedAt, durationMs: performance.now() - startedMs, outcome: metaRes.error || 'Waiting for result__meta.json', kind: 'storage' });
    return 'pending';
  }

  const meta = metaRes.data;
  if (meta.run_id !== undefined && String(meta.run_id) !== runId) {
    const msg = `Result metadata run_id (${String(meta.run_id)}) does not match active run_id (${runId}); rejected.`;
    logEntry({ batchId: logBatchId, attempt, startedAt, durationMs: performance.now() - startedMs, outcome: msg, kind: 'storage' });
    patch({
      phase: 'failed',
      stage: 'failed',
      stageMessage: msg,
      notice: msg,
      submissionResult: { status: 'error', errorMessage: msg },
    });
    return 'error';
  }

  const expectedEntities = expectedEntitiesFromMeta(meta);
  if (expectedEntities.length === 0) {
    logEntry({ batchId: logBatchId, attempt, startedAt, durationMs: performance.now() - startedMs, outcome: 'result__meta.json has no entities yet', kind: 'storage' });
    return 'pending';
  }

  const missingFiles = expectedEntities.filter((entity) => !names.has(`result_${entity}.json`));
  if (missingFiles.length > 0) {
    logEntry({
      batchId: logBatchId,
      attempt,
      startedAt,
      durationMs: performance.now() - startedMs,
      statusCode: 200,
      outcome: `Waiting for ${missingFiles.length} table file(s)`,
      kind: 'storage',
    });
    return 'pending';
  }

  // All expected files exist in Supabase Storage for this run_id! Stop webhook route immediately.
  patch({ resultObtained: true });
  activeRoute2Token += 1;

  const filesToSign: Array<{ entity: string; filename: string }> = [
    ...expectedEntities.map((entity) => ({ entity, filename: `result_${entity}.json` })),
    { entity: '_meta', filename: 'result__meta.json' },
  ];

  const signedFiles: Array<{ entity: string; url: string }> = [];
  for (const item of filesToSign) {
    const signed = await createUtosSignedUrl(runId, item.filename, 3600, APP_CONFIG.storageBucket, signal);
    if (!current || token !== runToken || signal?.aborted || isRunCancelled(runId)) return 'error';
    if (signed.accessDenied) {
      const msg = signed.error || 'No read access to the result bucket. Add a Storage read policy for the bucket or use the workflow response.';
      patch({
        resultObtained: false,
        phase: 'failed',
        stage: 'failed',
        stageMessage: msg,
        notice: msg,
        submissionResult: { status: 'error', httpStatus: 403, errorMessage: msg },
      });
      return 'error';
    }
    if (!signed.data) {
      const msg = signed.error || `Could not sign ${item.filename}.`;
      patch({
        resultObtained: false,
        phase: 'failed',
        stage: 'failed',
        stageMessage: msg,
        notice: msg,
        submissionResult: { status: 'error', errorMessage: msg },
      });
      return 'error';
    }
    signedFiles.push({ entity: item.entity, url: signed.data });
  }

  logEntry({
    batchId: logBatchId,
    attempt,
    startedAt,
    durationMs: performance.now() - startedMs,
    statusCode: 200,
    outcome: `Found ${expectedEntities.length} result file(s) in Storage`,
    kind: 'storage',
  });

  const manifest: WorkflowDoneResponse = {
    status: 'done',
    run_id: runId,
    expires_in: 3600,
    files: signedFiles,
  };
  const ok = await fetchAndSaveDoneManifest(token, manifest, JSON.stringify(manifest), 200, signal);
  return ok ? 'done' : 'error';
}

async function runSupabaseFallbackPoll(token: number, signal: AbortSignal): Promise<void> {
  if (!current || token !== runToken || signal.aborted || isRunCancelled(current.runId)) return;
  if (route2RunningForToken === token) return;
  if (current.resultObtained || current.hasWorkflowResult) return;

  route2RunningForToken = token;
  const route2Token = ++activeRoute2Token;
  const startMs = current.route2StartedAtMs || Date.now();
  if (!current.route2StartedAtMs) patch({ route2StartedAtMs: startMs });

  try {
    while (
      route2Token === activeRoute2Token &&
      !signal.aborted &&
      token === runToken &&
      current &&
      !isRunCancelled(current.runId) &&
      !current.resultObtained &&
      current.phase === 'workflow_processing'
    ) {
      const status = await checkSupabaseOnce(token, signal);
      if (status === 'done' || status === 'error') return;
      if (
        route2Token !== activeRoute2Token ||
        signal.aborted ||
        token !== runToken ||
        !current ||
        current.resultObtained ||
        current.phase !== 'workflow_processing'
      ) {
        return;
      }
      const elapsed = Date.now() - startMs;
      const remaining = APP_CONFIG.route2PollMaxMs - elapsed;
      if (remaining <= 0) break;
      await delay(Math.min(APP_CONFIG.route2PollIntervalMs, remaining), signal);
    }

    if (
      route2Token === activeRoute2Token &&
      !signal.aborted &&
      token === runToken &&
      current &&
      !current.resultObtained &&
      current.phase === 'workflow_processing'
    ) {
      patch({
        phase: 'poll_timeout',
        stage: 'workflow_running',
        stageMessage: 'Result files are not ready yet after 10 minutes. Click "Check again".',
        notice: 'Result files are not ready yet after 10 minutes. Click "Check again".',
      });
    }
  } finally {
    if (route2RunningForToken === token) route2RunningForToken = 0;
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

function referenceLookupFor(batches: UtosBatch[]): Map<string, Set<unknown>> {
  const lookup = new Map<string, Set<unknown>>();
  batches.forEach((batch) => batch.records.forEach((record) => {
    Object.entries(record).forEach(([column, value]) => {
      if (/id$/i.test(column) && value !== undefined && value !== null) {
        const key = column.toLowerCase();
        if (!lookup.has(key)) lookup.set(key, new Set());
        lookup.get(key)!.add(value);
      }
    });
  }));
  return lookup;
}

async function saveResult(envelope: WorkflowResultEnvelope, raw: string) {
  if (!current || isRunCancelled(current.runId)) return;
  storeWorkflowEnvelope = envelope;
  storeFilledOutput = null;
  storeFillError = null;
  storePersistenceError = null;
  emitResult();
  current = {
    ...current,
    resultObtained: true,
    hasWorkflowResult: true,
    rawWorkflowResponse: raw,
    showUnrecognized: false,
    phase: 'completed',
    stage: 'completed',
    stageMessage: 'Done',
    stageProgress: 100,
    submissionResult: {
      ...(current.submissionResult || { status: 'success' }),
      status: 'success',
      rawResponseBody: raw,
      responseBody: envelope.result,
      executionOutcome: 'completed_with_output',
    },
  };
  emit();
  try {
    await saveWorkflowResult(envelope);
    await resultSink?.(envelope);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not persist workflow result to IndexedDB.';
    storePersistenceError = message;
    emitResult();
    console.error('Workflow result remains available in memory but IndexedDB persistence failed.', error);
  }
}

async function saveNormalized(normalized: NonNullable<ReturnType<typeof normalizeWorkflowResult>>, raw: string) {
  if (!current) return;
  await saveResult({ result: normalized, rawResponse: raw, sourceCounts: current.sourceCounts }, raw);
}

async function postNonFinal(
  token: number,
  signal: AbortSignal,
  batchId: string,
  lookup: Map<string, Set<unknown>>,
  onWebhookInactive: () => void
): Promise<boolean> {
  if (!current || token !== runToken) return false;
  if (signal.aborted) {
    updateBatch(batchId, { status: 'cancelled', errorMessage: 'Cancelled by user.' });
    return false;
  }
  const batch = current.batches.find((item) => item.batchId === batchId);
  if (!batch || batch.status === 'completed' || batch.status === 'completed_unrecognized') return false;
  const alreadySucceeded = current.logs.some(
    (entry) => entry.batchId === batchId && entry.kind === 'post' && entry.statusCode !== undefined && entry.statusCode >= 200 && entry.statusCode < 300
  );
  if (alreadySucceeded) return false;

  const batchConfig = APP_CONFIG.batchSending;
  const maxRetries = batchConfig.gatewayRetryCount;
  let sentAny = false;

  for (let retryIdx = 0; retryIdx <= maxRetries; retryIdx++) {
    if (!current || token !== runToken || isRunCancelled(current.runId)) return sentAny;
    if (signal.aborted) {
      updateBatch(batchId, { status: 'cancelled', errorMessage: 'Cancelled by user.' });
      return sentAny;
    }

    if (retryIdx > 0) {
      const delayMs = batchConfig.gatewayRetryDelayMs;
      updateBatch(batchId, {
        status: 'processing',
        errorMessage: `Retrying (${retryIdx}/${maxRetries}) in ${Math.round(delayMs / 1000)}s…`,
      });
      await delay(delayMs, signal);
      if (!current || token !== runToken || isRunCancelled(current.runId)) return sentAny;
      if (signal.aborted) {
        updateBatch(batchId, { status: 'cancelled', errorMessage: 'Cancelled by user.' });
        return sentAny;
      }
    }

    const latestBatch = current.batches.find((item) => item.batchId === batchId);
    if (!latestBatch || latestBatch.status === 'completed' || latestBatch.status === 'completed_unrecognized') return sentAny;
    const succeededNow = current.logs.some(
      (entry) => entry.batchId === batchId && entry.kind === 'post' && entry.statusCode !== undefined && entry.statusCode >= 200 && entry.statusCode < 300
    );
    if (succeededNow) return sentAny;

    const attempt = current.logs.filter((entry) => entry.batchId === batchId && entry.kind === 'post').length + 1;
    patch({ activeBatchId: batchId, stage: 'sending_request', stageMessage: 'Sending batches' });
    updateBatch(batchId, {
      status: 'processing',
      errorMessage: retryIdx > 0 ? `Retrying (${retryIdx}/${maxRetries})` : undefined,
    });
    const startedAt = new Date().toISOString();
    const startedMs = performance.now();
    sentAny = true;
    logEntry({ batchId, attempt, startedAt, outcome: 'POST sent', kind: 'post' });

    const result = await submitUtosPayload(
      buildBatchUtosPayload(current.schemaValidation, latestBatch, current.runId),
      current.webhookUrl,
      signal,
      { timeoutMs: batchConfig.timeoutMs }
    );
    if (!current || token !== runToken || isRunCancelled(current.runId)) return sentAny;
    if (signal.aborted || result.cancelled) {
      logEntry({
        batchId,
        attempt,
        startedAt,
        durationMs: result.responseDurationMs ?? performance.now() - startedMs,
        statusCode: result.httpStatus,
        responseBytes: result.responseBytes,
        outcome: 'Cancelled',
        kind: 'post',
      });
      updateBatch(batchId, { status: 'cancelled', errorMessage: 'Cancelled by user.' });
      return sentAny;
    }
    const status = result.httpStatus;
    logEntry({
      batchId,
      attempt,
      startedAt,
      durationMs: result.responseDurationMs ?? performance.now() - startedMs,
      statusCode: status,
      responseBytes: result.responseBytes,
      outcome: status !== undefined ? `HTTP ${status}` : (result.errorMessage || 'Network failure'),
      kind: 'post',
    });

    if (status !== undefined && status >= 200 && status < 300 && result.status !== 'error') {
      const sourceBatch = current.batches.find((item) => item.batchId === batchId)!;
      const transformed = transformAndValidateBatch(sourceBatch, current.schemaValidation.rawSchema, lookup);
      updateBatch(batchId, {
        status: 'completed',
        httpStatus: status,
        records: transformed.records,
        unresolvedCount: transformed.unresolvedCount,
        inferredCount: transformed.inferredCount,
        validationIssues: transformed.validationIssues,
        errorMessage: undefined,
        responseBody: undefined,
        processedAt: new Date().toISOString(),
      });
      return sentAny;
    }

    const shortMessage = status === 404
      ? 'Workflow webhook is not live. Publish the workflow and retry.'
      : formatWebhookErrorMessage(status, result.responseBody, responseTextOf(result), undefined, result.errorMessage);

    if (status === 404) {
      updateBatch(batchId, {
        status: 'failed',
        httpStatus: status,
        responseBody: responseTextOf(result),
        errorMessage: shortMessage,
        processedAt: new Date().toISOString(),
      });
      patch({
        phase: 'failed',
        stage: 'failed',
        stageMessage: shortMessage,
        submissionResult: {
          ...result,
          status: 'error',
          httpStatus: 404,
          errorMessage: shortMessage,
          rawResponseBody: responseTextOf(result),
        },
      });
      onWebhookInactive();
      return sentAny;
    }

    const isGatewayRetryable =
      !result.cancelled &&
      !signal.aborted &&
      !isRunCancelled(current.runId) &&
      status !== undefined &&
      batchConfig.gatewayRetryCodes.includes(status);

    if (isGatewayRetryable && retryIdx < maxRetries) {
      continue;
    }

    updateBatch(batchId, {
      status: 'failed',
      httpStatus: status,
      responseBody: responseTextOf(result),
      errorMessage: shortMessage,
      processedAt: new Date().toISOString(),
    });
    return sentAny;
  }
  return sentAny;
}

async function postFinalOnce(token: number, preFinalSignal: AbortSignal, lifecycleSignal: AbortSignal) {
  if (!current || token !== runToken || preFinalSignal.aborted || lifecycleSignal.aborted || isRunCancelled(current.runId)) return;
  const finalBatch = current.batches.find((batch) => batch.batchIndex === batch.totalBatches);
  if (!finalBatch) return;
  if (current.finalPosted) return;
  if (current.logs.some((entry) => entry.batchId === finalBatch.batchId && entry.kind === 'post')) return;
  if (finalBatch.status === 'completed' || finalBatch.status === 'completed_unrecognized') return;

  let payload;
  try {
    payload = buildBatchUtosPayload(current.schemaValidation, finalBatch, current.runId);
  } catch (error) {
    updateBatch(finalBatch.batchId, {
      status: 'failed',
      errorMessage: error instanceof Error ? error.message : 'Could not build the final batch payload.',
    });
    patch({
      phase: 'failed',
      stage: 'failed',
      submissionResult: { status: 'error', errorMessage: error instanceof Error ? error.message : 'Could not build the final batch payload.' },
    });
    return;
  }

  const attempt = current.logs.filter((entry) => entry.batchId === finalBatch.batchId && entry.kind === 'post').length + 1;
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();

  // Dispatch Route 1 (long safety timeout, never cancelled by Cancel Run)
  const route1Promise = submitUtosPayload(payload, current.webhookUrl, lifecycleSignal, {
    timeoutMs: APP_CONFIG.webhookTimeoutMs,
  });

  // Immediately mark final batch Completed on dispatch -> N/N Completed, auto-open Corrected page, waiting state!
  logEntry({ batchId: finalBatch.batchId, attempt, startedAt, outcome: 'POST dispatched', kind: 'post' });
  updateBatch(finalBatch.batchId, {
    status: 'completed',
    errorMessage: undefined,
    responseBody: undefined,
    processedAt: new Date().toISOString(),
  });
  patch({
    finalPosted: true,
    activeBatchId: null,
    phase: 'workflow_processing',
    stage: 'workflow_running',
    stageMessage: 'Waiting for workflow',
    workflowProcessingStartedAtMs: Date.now(),
    submissionResult: null,
    notice: '',
  });

  let route2Promise: Promise<void> | null = null;
  const ensureRoute2Started = () => {
    if (!route2Promise && current && token === runToken && !current.resultObtained && current.phase === 'workflow_processing') {
      route2Promise = runSupabaseFallbackPoll(token, lifecycleSignal);
    }
  };

  // Start Route 2 automatically if no response arrives after 90s
  const fallbackTimer = setTimeout(() => {
    ensureRoute2Started();
  }, APP_CONFIG.route2FallbackDelayMs);
  const cancelFallbackTimer = () => clearTimeout(fallbackTimer);
  lifecycleSignal.addEventListener('abort', cancelFallbackTimer, { once: true });

  try {
    const result = await route1Promise;
    clearTimeout(fallbackTimer);
    if (!current || token !== runToken) return;

    logEntry({
      batchId: finalBatch.batchId,
      attempt,
      startedAt,
      durationMs: result.responseDurationMs ?? performance.now() - startedMs,
      statusCode: result.httpStatus,
      responseBytes: result.responseBytes,
      outcome: result.cancelled ? 'Aborted' : result.httpStatus !== undefined ? `HTTP ${result.httpStatus}` : (result.errorMessage || 'Network error'),
      kind: 'post',
    });

    // STOP RULE: If Route 2 already obtained the files or run completed/cancelled, ignore Route 1 response.
    if (
      current.resultObtained ||
      current.hasWorkflowResult ||
      lifecycleSignal.aborted ||
      result.cancelled ||
      isRunCancelled(current.runId)
    ) {
      if (route2Promise) await route2Promise;
      return;
    }

    const status = result.httpStatus;
    let body = responseValue(result);
    const raw = responseTextOf(result);
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { /* Keep non-JSON text. */ }
    }
    const statusInfo = extractWorkflowStatus(body ?? raw);
    const workflowFailed = statusInfo.kind === 'failed';

    if (status === 404) {
      activeRoute2Token += 1;
      const message = 'Workflow webhook is not live. Publish the workflow and retry.';
      patch({
        phase: 'failed',
        stage: 'failed',
        stageMessage: message,
        submissionResult: { ...result, status: 'error', httpStatus: 404, rawResponseBody: raw, errorMessage: message },
      });
      return;
    }

    if (status !== undefined && status >= 200 && status < 300 && !workflowFailed) {
      const manifest = extractWorkflowManifest(body ?? raw);
      if (manifest) {
        activeRoute2Token += 1;
        await fetchAndSaveDoneManifest(token, manifest, raw, status, lifecycleSignal);
        return;
      }
      const normalized = normalizeWorkflowResult(body);
      if (normalized) {
        activeRoute2Token += 1;
        await saveNormalized(normalized, raw);
        return;
      }
      // 2xx without files -> fall back to Route 2 immediately
      ensureRoute2Started();
      if (route2Promise) await route2Promise;
      return;
    }

    if (isGatewayOrNetworkTimeout(result) && !workflowFailed) {
      // Gateway timeout / dropped / network error / safety timeout -> start Route 2 immediately (not a failure)
      ensureRoute2Started();
      if (route2Promise) await route2Promise;
      return;
    }

    // Explicit non-gateway error ({status:"error", ...} or 4xx/500)
    activeRoute2Token += 1;
    const message = formatWebhookErrorMessage(status, body, raw, undefined, statusInfo.message || result.errorMessage);
    patch({
      phase: 'failed',
      stage: 'failed',
      stageMessage: message,
      submissionResult: { ...result, status: 'error', rawResponseBody: raw, responseBody: body, errorMessage: message },
    });
  } finally {
    clearTimeout(fallbackTimer);
    lifecycleSignal.removeEventListener('abort', cancelFallbackTimer);
  }
}

async function processTargets(
  token: number,
  preFinalSignal: AbortSignal,
  lifecycleSignal: AbortSignal,
  mode: 'new' | 'retry'
) {
  if (!current) return;
  const lookup = referenceLookupFor(current.batches);
  const nonFinal = current.batches.filter((batch) => batch.batchIndex !== batch.totalBatches && (mode === 'new' || batch.status === 'failed'));
  let index = 0;
  let webhookInactive = false;
  const worker = async () => {
    while (
      index < nonFinal.length &&
      !preFinalSignal.aborted &&
      !lifecycleSignal.aborted &&
      !webhookInactive &&
      token === runToken &&
      current &&
      !isRunCancelled(current.runId)
    ) {
      const batch = nonFinal[index];
      index += 1;
      const sent = await postNonFinal(token, preFinalSignal, batch.batchId, lookup, () => {
        webhookInactive = true;
      });
      if (!current || token !== runToken || preFinalSignal.aborted || lifecycleSignal.aborted || webhookInactive || isRunCancelled(current.runId)) {
        break;
      }
      if (sent && index < nonFinal.length && APP_CONFIG.batchSending.batchPauseMs > 0) {
        await delay(APP_CONFIG.batchSending.batchPauseMs, preFinalSignal);
      }
    }
  };
  const workers = Math.min(APP_CONFIG.batchSending.concurrency, nonFinal.length);
  if (workers > 0) await Promise.all(Array.from({ length: workers }, () => worker()));
  if (!current || token !== runToken || lifecycleSignal.aborted || webhookInactive || isRunCancelled(current.runId)) return;

  if (preFinalSignal.aborted && !current.finalPosted) {
    current.batches.forEach((batch) => {
      if (batch.status === 'pending') {
        updateBatch(batch.batchId, { status: 'cancelled', errorMessage: 'Cancelled by user.' });
      }
    });
    return;
  }

  const finalBatch = current.batches.find((batch) => batch.batchIndex === batch.totalBatches);
  const earlier = current.batches.filter((batch) => batch.batchIndex !== batch.totalBatches);
  const earlierOk = earlier.every((batch) => batch.status === 'completed' || batch.status === 'completed_unrecognized');
  const failedEarlier = earlier.find((batch) => batch.status === 'failed');
  if (finalBatch && failedEarlier && finalBatch.status === 'pending') {
    updateBatch(finalBatch.batchId, { errorMessage: `Waiting for failed batch ${failedEarlier.batchId}.` });
  }
  const sendFinal = Boolean(finalBatch) && earlierOk && !preFinalSignal.aborted && !current.finalPosted && finalBatch!.status === 'pending';
  if (sendFinal) {
    await postFinalOnce(token, preFinalSignal, lifecycleSignal);
  } else if (current.phase === 'workflow_processing' && !current.hasWorkflowResult && !current.resultObtained) {
    await runSupabaseFallbackPoll(token, lifecycleSignal);
  }
}

function healRestored(snapshot: UtosRunSnapshot): UtosRunSnapshot {
  const next: UtosRunSnapshot = {
    ...snapshot,
    batches: snapshot.batches.map((batch) => ({ ...batch })),
    logs: [...snapshot.logs],
    retrying: false,
    checkingResult: false,
    activeBatchId: null,
  };
  const savedPhase = String(snapshot.phase);
  if (savedPhase === 'cancelled') {
    next.phase = 'cancelled';
    next.stage = 'idle';
    next.stageMessage = 'Run cancelled';
    next.notice = 'Run cancelled';
    next.submissionResult = null;
    next.hasWorkflowResult = false;
    next.resultObtained = false;
    next.rawWorkflowResponse = null;
    next.batches = next.batches.map((batch) =>
      batch.status === 'pending' || batch.status === 'processing'
        ? { ...batch, status: 'cancelled', errorMessage: 'Cancelled by user.' }
        : batch
    );
    cancelledRunIds.add(next.runId);
    return next;
  }
  if (savedPhase === 'workflow_processing' || savedPhase === 'waiting' || savedPhase === 'result_not_received') {
    next.phase = 'workflow_processing';
    next.stage = 'workflow_running';
    next.stageMessage = 'Waiting for workflow';
    next.workflowProcessingStartedAtMs = snapshot.workflowProcessingStartedAtMs || Date.now();
    next.batches = next.batches.map((batch) => batch.batchIndex === batch.totalBatches && batch.status !== 'completed'
      ? { ...batch, status: 'completed', errorMessage: undefined }
      : batch);
    return next;
  }
  if (next.phase === 'sending_batches' || savedPhase === 'running') {
    if (next.finalPosted) {
      next.phase = 'workflow_processing';
      next.stage = 'workflow_running';
      next.stageMessage = 'Waiting for workflow';
      next.workflowProcessingStartedAtMs = snapshot.workflowProcessingStartedAtMs || Date.now();
      next.batches = next.batches.map((batch) => {
        if (batch.batchIndex === batch.totalBatches) {
          return { ...batch, status: 'completed', errorMessage: undefined };
        }
        if (batch.status === 'processing') {
          return { ...batch, status: 'failed', errorMessage: 'Interrupted before a response (retryable). Use Retry Failed Batches to resend it.' };
        }
        return batch;
      });
    } else {
      next.phase = 'failed';
      next.stage = 'failed';
      next.batches = next.batches.map((batch) => batch.status === 'processing'
        ? { ...batch, status: 'failed', errorMessage: 'Interrupted before a response (retryable). Use Retry Failed Batches to resend it.' }
        : batch);
      const failed = next.batches.find((batch) => batch.batchIndex !== batch.totalBatches && batch.status === 'failed');
      if (failed) {
        next.batches = next.batches.map((batch) => batch.batchIndex === batch.totalBatches && batch.status === 'pending'
          ? { ...batch, errorMessage: `Waiting for failed batch ${failed.batchId}.` }
          : batch);
      }
    }
  }
  if (next.phase === 'fetching_results' && !next.hasWorkflowResult) {
    next.phase = 'poll_timeout';
    next.stage = 'workflow_running';
    next.notice = 'Run interrupted before tables were saved. Click "Check again" to fetch from Storage.';
    next.stageMessage = next.notice;
  }
  return next;
}

export function setUtosRunResultSink(sink: ResultSink | null) {
  resultSink = sink;
}

export function getUtosRunSnapshot(): UtosRunSnapshot | null {
  return current;
}

export function subscribeUtosRun(listener: (snapshot: UtosRunSnapshot | null) => void): () => void {
  listeners.add(listener);
  listener(current);
  return () => listeners.delete(listener);
}

/**
 * Cancels the active run immediately across sending, workflow processing,
 * result polling, file fetching, and null filling.
 *
 * Important limit: Aborting the browser request stops the UI from sending and
 * waiting, but a workflow execution that has already started on the server may
 * still run to the end. We do not send any extra POST to the webhook for
 * cancelling.
 */
export function cancelUtosRun(): void {
  if (isCancellingRun) return;
  if (!isUtosRunActive()) return;

  isCancellingRun = true;
  try {
    const cancelledRunId = current?.runId || storeWorkflowEnvelope?.result?.run_id;
    if (cancelledRunId) {
      cancelledRunIds.add(cancelledRunId);
    }

    runToken += 1;
    activeRoute2Token += 1;
    route2RunningForToken = 0;
    locked = false;

    runAbortController?.abort();
    runAbortController = null;
    preFinalAbortController?.abort();
    preFinalAbortController = null;
    lifecycleAbortController?.abort();
    lifecycleAbortController = null;
    nullFillAbortController?.abort();
    nullFillAbortController = null;

    storeWorkflowEnvelope = null;
    storeFilledOutput = null;
    storeFillError = null;
    storeFillProgress = { ...INITIAL_FILL_PROGRESS };
    storePersistenceError = null;
    emitResult();

    if (current) {
      current = {
        ...current,
        phase: 'cancelled',
        stage: 'idle',
        stageMessage: 'Run cancelled',
        notice: 'Run cancelled',
        submissionResult: null,
        activeBatchId: null,
        retrying: false,
        checkingResult: false,
        hasWorkflowResult: false,
        resultObtained: false,
        rawWorkflowResponse: null,
        showUnrecognized: false,
        batches: current.batches.map((batch) =>
          batch.status === 'completed' || batch.status === 'completed_unrecognized'
            ? batch
            : batch.status === 'pending' || batch.status === 'processing'
            ? { ...batch, status: 'cancelled' as const, errorMessage: 'Cancelled by user.' }
            : batch
        ),
      };
      emit();
    }

    void clearWorkflowResult(cancelledRunId).catch(() => {});
    void resultSink?.(null);
  } finally {
    isCancellingRun = false;
  }
}

export function clearUtosRun() {
  const prevRunId = current?.runId;
  discardGeneration += 1;
  runToken += 1;
  activeRoute2Token += 1;
  route2RunningForToken = 0;
  locked = false;
  isCancellingRun = false;
  restorePromise = null;
  resultRestorePromise = null;
  runAbortController?.abort();
  runAbortController = null;
  preFinalAbortController?.abort();
  preFinalAbortController = null;
  lifecycleAbortController?.abort();
  lifecycleAbortController = null;
  current = null;
  storeWorkflowEnvelope = null;
  storeFilledOutput = null;
  storeFillError = null;
  nullFillAbortController?.abort();
  nullFillAbortController = null;
  storeFillProgress = { ...INITIAL_FILL_PROGRESS };
  storePersistenceError = null;
  emit();
  emitResult();
  clearUtosJob();
  void clearWorkflowResult(prevRunId).catch(() => {});
  void resultSink?.(null);
}

export async function restoreUtosRun(): Promise<void> {
  if (!restorePromise) {
    restorePromise = (async () => {
      const generation = discardGeneration;
      try {
        await persistWait;
        if (generation !== discardGeneration || locked || current) return;
        const stored = await loadUtosRunRecord();
        if (!stored || generation !== discardGeneration || locked || current) return;
        current = healRestored(stored);
        emit();
        if (current.phase === 'workflow_processing' && !current.hasWorkflowResult && !current.resultObtained) {
          const token = ++runToken;
          locked = true;
          runAbortController = new AbortController();
          lifecycleAbortController = runAbortController;
          const signal = runAbortController.signal;
          void runSupabaseFallbackPoll(token, signal).finally(() => {
            releaseUtosRunLock(token);
          });
        }
      } catch (error) {
        console.error('Could not restore the U-to-S run.', error);
      }
    })();
  }
  await restorePromise;
}

export async function prepareUtosSubmission(): Promise<number> {
  await restoreUtosRun();
  if (locked) return 0;
  locked = true;
  runToken += 1;
  return runToken;
}

export function releaseUtosRunLock(token: number) {
  if (token === runToken) locked = false;
}

export async function executeUtosRun(token: number, input: {
  mode: 'new' | 'retry';
  schemaValidation: UtosSchemaValidation;
  webhookUrl: string;
  sourceCounts: Record<string, number>;
  schemaKey: string;
  zipKey: string;
  plannedBatches?: UtosBatch[];
}): Promise<void> {
  if (token !== runToken) return;
  if (input.mode === 'new') {
    isCancellingRun = false;
    storeWorkflowEnvelope = null;
    storeFilledOutput = null;
    storeFillError = null;
    storePersistenceError = null;
    emitResult();
    current = {
      runId: `utos-${Date.now()}-${globalThis.crypto.randomUUID()}`,
      phase: 'sending_batches',
      stage: 'sending_request',
      stageMessage: 'Sending batches',
      startedAtMs: Date.now(),
      schemaKey: input.schemaKey,
      zipKey: input.zipKey,
      webhookUrl: input.webhookUrl,
      schemaValidation: input.schemaValidation,
      batches: input.plannedBatches || [],
      logs: [],
      sourceCounts: input.sourceCounts,
      finalPosted: false,
      resultObtained: false,
      hasWorkflowResult: false,
      rawWorkflowResponse: null,
      showUnrecognized: false,
      submissionResult: null,
      notice: '',
      activeBatchId: null,
      retrying: false,
    };
    emit();
  } else if (current) {
    if (isRunCancelled(current.runId)) {
      return;
    }
    const failed = current.batches.filter((batch) => batch.status === 'failed' && batch.batchIndex !== batch.totalBatches);
    if (failed.length === 0) {
      patch({ notice: 'No failed batches to retry.', retrying: false });
      return;
    }
    patch({ phase: 'sending_batches', stage: 'sending_request', stageMessage: 'Sending batches', retrying: true, notice: '', submissionResult: null });
  } else {
    return;
  }

  runAbortController = new AbortController();
  preFinalAbortController = runAbortController;
  lifecycleAbortController = runAbortController;
  const preSignal = runAbortController.signal;
  const lifeSignal = runAbortController.signal;
  try {
    await processTargets(token, preSignal, lifeSignal, input.mode);
  } finally {
    if (token === runToken && current && !isRunCancelled(current.runId)) {
      if (preSignal.aborted || lifeSignal.aborted) {
        current = {
          ...current,
          phase: 'cancelled',
          stage: 'idle',
          stageMessage: 'Run cancelled',
          notice: 'Run cancelled',
          submissionResult: null,
          retrying: false,
          activeBatchId: null,
          batches: current.batches.map((batch) =>
            batch.status === 'pending' || batch.status === 'processing'
              ? { ...batch, status: 'cancelled' as const, errorMessage: 'Cancelled by user.' }
              : batch
          ),
        };
      } else if (current.phase === 'sending_batches') {
        const unfinished = current.batches.some((batch) => batch.status === 'failed' || batch.status === 'cancelled' || batch.status === 'pending' || batch.status === 'processing');
        current = {
          ...current,
          phase: unfinished ? 'failed' : 'completed',
          stage: unfinished ? 'failed' : 'completed',
          retrying: false,
          activeBatchId: null,
        };
      } else {
        current = { ...current, retrying: false, activeBatchId: null };
      }
      emit();
    }
  }
}

/**
 * Manual Route 2 check (Supabase Storage only; NEVER calls the webhook).
 */
export async function checkUtosSupabaseResult(): Promise<'done' | 'processing' | 'error' | 'unavailable'> {
  await restoreUtosRun();
  if (!current || !current.runId || isRunCancelled(current.runId)) return 'unavailable';
  if (current.hasWorkflowResult) return 'done';
  if (current.phase === 'fetching_results') return 'processing';
  if (current.checkingResult) return 'processing';

  const token = runToken;
  patch({ checkingResult: true, notice: 'Checking Supabase Storage for results…' });
  try {
    const status = await checkSupabaseOnce(token, runAbortController?.signal);
    if (!current || token !== runToken || isRunCancelled(current.runId)) return 'unavailable';
    if (status === 'done') return 'done';
    if (status === 'error') return 'error';
    patch({ notice: 'Result files are not ready yet. Click "Check again" shortly.' });
    return 'processing';
  } finally {
    if (current && token === runToken) patch({ checkingResult: false });
  }
}

export async function retryFailedUtosBatches(): Promise<void> {
  await restoreUtosRun();
  if (!current || locked || isRunCancelled(current.runId)) {
    if (current && !isRunCancelled(current.runId) && current.batches.every((batch) => batch.status !== 'failed')) {
      patch({ notice: 'No failed batches to retry.' });
    }
    return;
  }
  if (current.batches.every((batch) => batch.status !== 'failed' || batch.batchIndex === batch.totalBatches)) {
    patch({ notice: 'No failed batches to retry.' });
    return;
  }
  const token = await prepareUtosSubmission();
  if (!token || !current) return;
  try {
    await executeUtosRun(token, {
      mode: 'retry',
      schemaValidation: current.schemaValidation,
      webhookUrl: current.webhookUrl,
      sourceCounts: current.sourceCounts,
      schemaKey: current.schemaKey,
      zipKey: current.zipKey,
    });
  } finally {
    releaseUtosRunLock(token);
  }
}
