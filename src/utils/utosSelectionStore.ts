import { APP_CONFIG } from '../config';
import type {
  UtosExtractedDataset,
  UtosSchemaValidation,
  UtosSkippedOrFailedFile,
  UtosSubmissionResult,
} from '../types/utos';
import {
  extractAndPrepareZip,
  matchDatasetsToSchema,
  planBatches,
  validateSchemaJson,
} from './utosProcessor';
import {
  clearUtosRun,
  executeUtosRun,
  getUtosRunSnapshot,
  prepareUtosSubmission,
  releaseUtosRunLock,
  restoreUtosRun,
} from './workflowResultStore';

// ─── Persistent U-to-S selection store ─────────────────────────────
// Module-level (lives above page switching) and persisted to IndexedDB
// so the schema, ZIP archives, extracted datasets and preparation
// state survive navigation and browser refreshes.

const SELECTION_DB_NAME = 'utos-selection-store';
const SELECTION_STORE = 'state';
const SELECTION_KEY = 'current';
const PERSIST_DEBOUNCE_MS = 500;

export interface UtosZipEntry {
  id: string;
  name: string;
  size: number;
  blob: Blob;
}

export interface UtosSelectionSnapshot {
  schema: UtosSchemaValidation | null;
  zips: UtosZipEntry[];
  datasets: UtosExtractedDataset[];
  skipped: UtosSkippedOrFailedFile[];
  preparationResult: UtosSubmissionResult | null;
  isPreparing: boolean;
  isExtracting: boolean;
  extractionProgress: { current: number; total: number; message: string };
  restored: boolean;
}

interface PersistedSelection {
  schemaText: string | null;
  schemaFileName: string | null;
  schemaFileSize: number | null;
  zips: UtosZipEntry[];
  datasets: UtosExtractedDataset[];
  skipped: UtosSkippedOrFailedFile[];
  preparationResult: UtosSubmissionResult | null;
}

function schemaKeyOf(fileName: string, fileSize: number): string {
  return `${fileName}:${fileSize}`;
}

function zipKeyOf(zips: Array<{ name: string; size: number }>): string {
  return [...zips].map((zip) => `${zip.name}:${zip.size}`).sort().join('|');
}

function zipFileOf(zip: UtosZipEntry): File {
  return new File([zip.blob], zip.name, zip.blob.type ? { type: zip.blob.type } : undefined);
}

const initial: UtosSelectionSnapshot = {
  schema: null,
  zips: [],
  datasets: [],
  skipped: [],
  preparationResult: null,
  isPreparing: false,
  isExtracting: false,
  extractionProgress: { current: 0, total: 0, message: '' },
  restored: false,
};

let state: UtosSelectionSnapshot = { ...initial };
const listeners = new Set<(snapshot: UtosSelectionSnapshot) => void>();
let hydrationPromise: Promise<void> | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let extractionGeneration = 0;
let extractionAbort: AbortController | null = null;

// ─── IndexedDB plumbing ────────────────────────────────────────────

function openSelectionDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in globalThis)) {
      reject(new Error('IndexedDB is unavailable in this browser.'));
      return;
    }
    const request = indexedDB.open(SELECTION_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(SELECTION_STORE)) {
        database.createObjectStore(SELECTION_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open the selection store.'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('Selection store transaction failed.'));
    transaction.onabort = () => reject(transaction.error || new Error('Selection store transaction was aborted.'));
  });
}

function persistableState(): PersistedSelection {
  return {
    schemaText:
      typeof state.schema?.rawSchema === 'object' && state.schema?.rawSchema !== null
        ? safeStringify(state.schema.rawSchema)
        : null,
    schemaFileName: state.schema?.fileName ?? null,
    schemaFileSize: state.schema?.fileSize ?? null,
    zips: state.zips,
    datasets: state.datasets,
    skipped: state.skipped,
    preparationResult: state.preparationResult,
  };
}

function safeStringify(value: unknown): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

let persisting = false;
let persistQueued: PersistedSelection | null | undefined;

function flushPersist(record: PersistedSelection | null): Promise<void> {
  return (async () => {
    const database = await openSelectionDatabase();
    try {
      const transaction = database.transaction(SELECTION_STORE, 'readwrite');
      const store = transaction.objectStore(SELECTION_STORE);
      if (record) store.put(record, SELECTION_KEY);
      else store.delete(SELECTION_KEY);
      await transactionDone(transaction);
    } finally {
      database.close();
    }
  })();
}

function schedulePersist(clear: boolean) {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistQueued = clear ? null : persistableState();
    if (persisting) return;
    persisting = true;
    void (async () => {
      try {
        while (persistQueued !== undefined) {
          const next = persistQueued;
          persistQueued = undefined;
          try {
            await flushPersist(next);
          } catch (error) {
            console.error('Could not persist the U-to-S selection.', error);
          }
        }
      } finally {
        persisting = false;
      }
    })();
  }, PERSIST_DEBOUNCE_MS);
}

async function readPersisted(): Promise<PersistedSelection | null> {
  const database = await openSelectionDatabase();
  try {
    return await new Promise<PersistedSelection | null>((resolve, reject) => {
      const request = database.transaction(SELECTION_STORE, 'readonly').objectStore(SELECTION_STORE).get(SELECTION_KEY);
      request.onsuccess = () => resolve((request.result as PersistedSelection | undefined) || null);
      request.onerror = () => reject(request.error || new Error('Could not read the persisted selection.'));
    });
  } finally {
    database.close();
  }
}

// ─── Store core ───────────────────────────────────────────────────

function emit(persist = true) {
  const snapshot: UtosSelectionSnapshot = { ...state };
  listeners.forEach((listener) => listener(snapshot));
  if (persist) schedulePersist(false);
}

function patch(updates: Partial<UtosSelectionSnapshot>, persist = true) {
  state = { ...state, ...updates };
  emit(persist);
}

export function getUtosSelectionSnapshot(): UtosSelectionSnapshot {
  return { ...state };
}

export function subscribeUtosSelection(listener: (snapshot: UtosSelectionSnapshot) => void): () => void {
  listeners.add(listener);
  listener({ ...state });
  return () => listeners.delete(listener);
}

/** Restores the selection from IndexedDB. Safe to call repeatedly. */
export function hydrateUtosSelection(): Promise<void> {
  if (!hydrationPromise) {
    hydrationPromise = (async () => {
      try {
        const stored = await readPersisted();
        if (!stored) {
          state = { ...state, restored: true };
          emit(false);
          return;
        }
        const schema =
          stored.schemaText && stored.schemaFileName
            ? validateSchemaJson(stored.schemaText, stored.schemaFileName, stored.schemaFileSize || 0)
            : null;
        state = {
          schema,
          zips: stored.zips || [],
          datasets: stored.datasets || [],
          skipped: stored.skipped || [],
          preparationResult: stored.preparationResult || null,
          isPreparing: false,
          isExtracting: false,
          extractionProgress: { current: 0, total: 0, message: '' },
          restored: true,
        };
        emit(false);
      } catch (error) {
        console.error('Could not restore the U-to-S selection.', error);
        state = { ...state, restored: true };
        emit(false);
      }
    })();
  }
  return hydrationPromise;
}

// ─── Extraction (runs in the store, survives page unmount) ────────

export function stopUtosExtraction() {
  extractionGeneration += 1;
  extractionAbort?.abort();
  extractionAbort = null;
  patch({ isExtracting: false, extractionProgress: { current: 0, total: 0, message: '' } });
}

export async function extractUtosZips(): Promise<UtosExtractedDataset[]> {
  const zips = state.zips;
  if (zips.length === 0) return [];
  const generation = extractionGeneration;

  const controller = new AbortController();
  extractionAbort = controller;
  patch({ isExtracting: true, extractionProgress: { current: 0, total: zips.length, message: 'Starting extraction…' } });

  const allExtracted: UtosExtractedDataset[] = [];
  const allSkipped: UtosSkippedOrFailedFile[] = [];
  const usedNames = new Set<string>();

  for (let i = 0; i < zips.length; i++) {
    if (controller.signal.aborted) break;

    const item = zips[i];
    patch({
      extractionProgress: {
        current: i + 1,
        total: zips.length,
        message: `Processing ${item.name} (${i + 1}/${zips.length})…`,
      },
    });

    try {
      const res = await extractAndPrepareZip(
        zipFileOf(item),
        (msg) => {
          if (generation !== extractionGeneration) return;
          patch({
            extractionProgress: {
              current: i + 1,
              total: zips.length,
              message: `[${i + 1}/${zips.length}] ${msg}`,
            },
          });
        },
        controller.signal,
        usedNames
      );

      allExtracted.push(...res.datasets);
      allSkipped.push(...res.skippedOrFailed);
    } catch (err) {
      allSkipped.push({
        path: item.name,
        archive: item.name,
        reason: err instanceof Error ? err.message : 'Extraction failure',
      });
    }
  }

  const matched = matchDatasetsToSchema(allExtracted, state.schema?.rawSchema || null);
  if (generation !== extractionGeneration) return [];
  patch({ datasets: matched, skipped: allSkipped, isExtracting: false });
  return matched;
}

// ─── Selection actions ────────────────────────────────────────────

export async function setUtosSchemaFile(file: File): Promise<void> {
  const nextKey = schemaKeyOf(file.name, file.size);
  const existingRun = getUtosRunSnapshot();
  if (existingRun && existingRun.schemaKey !== nextKey) clearUtosRun();
  patch({ preparationResult: null });
  stopUtosExtraction();
  try {
    const text = await file.text();
    const val = validateSchemaJson(text, file.name, file.size);
    patch({
      schema: val,
      datasets: matchDatasetsToSchema(state.datasets, val.rawSchema),
    });
  } catch (err) {
    patch({
      schema: {
        isValid: false,
        rawSchema: null,
        fileName: file.name,
        fileSize: file.size,
        entitiesCount: 0,
        relationshipsCount: 0,
        columnsCount: 0,
        hasSourceMappings: false,
        hasUncertainties: false,
        validationErrors: [`Failed to read file: ${err instanceof Error ? err.message : 'Unknown read error'}`],
        validationWarnings: [],
      },
    });
  }
}

export function removeUtosSchema() {
  clearUtosRun();
  stopUtosExtraction();
  try {
    sessionStorage.removeItem('utos_cached_schema');
  } catch {
    // Ignore
  }
  patch({
    schema: null,
    preparationResult: null,
    datasets: state.datasets.map((d) => ({
      ...d,
      schemaMappingHint: undefined,
    })),
  });
}

export async function addUtosZipFiles(files: FileList | File[]): Promise<void> {
  const newZips: UtosZipEntry[] = [];
  Array.from(files).forEach((file) => {
    newZips.push({
      id: `file-${file.name}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      name: file.name,
      size: file.size,
      blob: file,
    });
  });

  if (newZips.length === 0) return;
  clearUtosRun();
  stopUtosExtraction();
  const replacements = new Map(newZips.map((zip) => [zip.name, zip]));
  const retained = state.zips.filter((zip) => !replacements.has(zip.name));
  const updated = [...retained, ...newZips];
  patch({ zips: updated, datasets: [], skipped: [], preparationResult: null });
  await extractUtosZips();
}

export async function removeUtosZip(id: string): Promise<void> {
  clearUtosRun();
  stopUtosExtraction();
  const remainingZips = state.zips.filter((zip) => zip.id !== id);
  patch({ zips: remainingZips, preparationResult: null });
  if (remainingZips.length > 0) {
    await extractUtosZips();
  } else {
    patch({ datasets: [], skipped: [] });
  }
}

/** Clears the stored selection and the current run ("Start new run"). */
export function clearUtosSelection() {
  clearUtosRun();
  stopUtosExtraction();
  try {
    sessionStorage.removeItem('utos_cached_schema');
  } catch {
    // Ignore
  }
  state = { ...initial, restored: state.restored };
  emit(false);
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistQueued = null;
  void flushPersist(null).catch((error) => {
    console.error('Could not clear the U-to-S selection.', error);
  });
}

// ─── Run start (moved out of the page so it survives unmount) ──────

export async function startUtosRun(webhookUrl: string): Promise<void> {
  await hydrateUtosSelection();
  const existingRun = getUtosRunSnapshot();
  if (state.isPreparing || (existingRun && existingRun.phase !== 'cancelled')) return;
  const schemaValidation = state.schema;
  if (!schemaValidation?.isValid) return;

  let token = 0;
  patch({ isPreparing: true, preparationResult: null });
  try {
    token = await prepareUtosSubmission();
    const currentAfterPrep = getUtosRunSnapshot();
    if (!token || (currentAfterPrep && currentAfterPrep.phase !== 'cancelled')) return;

    let datasetsToSubmit = state.datasets;
    if (datasetsToSubmit.length === 0 && state.zips.length > 0) {
      const freshlyExtracted = await extractUtosZips();
      if (freshlyExtracted && freshlyExtracted.length > 0) {
        datasetsToSubmit = freshlyExtracted;
      } else {
        throw new Error('No valid dataset files could be extracted from the uploaded files.');
      }
    }
    if (datasetsToSubmit.length === 0) {
      throw new Error('Please upload at least one valid source dataset file (ZIP, CSV, JSON or Excel).');
    }
    const plannedBatches = planBatches(datasetsToSubmit, schemaValidation.rawSchema, APP_CONFIG.batchSize);
    if (plannedBatches.length === 0) throw new Error('No rows were found in the selected datasets.');
    const sourceCounts = datasetsToSubmit.reduce<Record<string, number>>((counts, dataset) => {
      counts[dataset.filename] = (counts[dataset.filename] || 0) + (dataset.parsedRows?.length || 0);
      return counts;
    }, {});
    await restoreUtosRun();
    await executeUtosRun(token, {
      mode: 'new',
      schemaValidation,
      webhookUrl,
      sourceCounts,
      schemaKey: schemaKeyOf(schemaValidation.fileName, schemaValidation.fileSize),
      zipKey: zipKeyOf(state.zips),
      plannedBatches,
    });
  } catch (err) {
    patch({
      preparationResult: {
        status: 'error',
        executionOutcome: 'error',
        errorMessage: err instanceof Error ? err.message : 'Unexpected submission failure',
        receivedAt: new Date().toISOString(),
      },
    });
  } finally {
    patch({ isPreparing: false });
    if (token) releaseUtosRunLock(token);
  }
}
