import { APP_CONFIG } from '../config';
import type {
  FillCellEntry,
  FillMethod,
  FillReportRow,
  FillRuleMethod,
  NullFillOutput,
  WorkflowResultData,
} from '../types/utos';
import {
  generateRealisticColumnValue,
  isBannedFillValue,
  isNullValue,
  isUniqueRequiredForProfile,
  serializeOriginalValue,
  validateCandidateCell,
  type ColumnProfile,
} from './fillGenerators';
import {
  runLocalRulesOnDataset,
  type LocalRulesRunOutput,
} from './nullFillRules';

export { BANNED_FILL_VALUES, isBannedFillValue, isNullValue, type ColumnProfile } from './fillGenerators';

export interface NullFillProgress {
  message: string;
  rulesDurationMs: number;
  llmRequestsDone: number;
  llmRequestsTotal: number;
  filledCells: number;
  totalNullCells: number;
}

export interface FillWorkflowNullsOptions {
  model?: string;
  maxCellsPerRun?: number;
  abortSignal?: AbortSignal;
  schemaOverride?: Record<string, unknown> | null;
  fetchFn?: typeof fetch;
  useWorker?: boolean;
  onProgress?: (progress: NullFillProgress) => void;
}

const GROQ_ENDPOINT = '/groq/chat/completions';
const LLM_BATCH_CELLS = 100;
const LLM_CONCURRENCY = 4;
const MAX_429_ATTEMPTS = 5;
const MAX_5XX_RETRIES = 2;

function runRulesInWorker(
  data: WorkflowResultData,
  schemaOverride: Record<string, unknown> | null | undefined,
  abortSignal?: AbortSignal
): Promise<LocalRulesRunOutput> {
  if (typeof Worker === 'undefined') {
    return Promise.resolve(runLocalRulesOnDataset(data, schemaOverride));
  }

  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }

    const worker = new Worker(new URL('../workers/nullFillRules.worker.ts', import.meta.url), {
      type: 'module',
    });

    const cleanup = () => {
      abortSignal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      cleanup();
      worker.terminate();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    worker.onmessage = (event: MessageEvent<{ type: 'complete' | 'error'; output?: LocalRulesRunOutput; error?: string }>) => {
      cleanup();
      worker.terminate();
      if (event.data.type === 'complete' && event.data.output) {
        resolve(event.data.output);
      } else {
        reject(new Error(event.data.error || 'Local null-fill worker failed.'));
      }
    };

    worker.onerror = (err) => {
      cleanup();
      worker.terminate();
      reject(new Error(err.message || 'Local null-fill worker error.'));
    };

    worker.postMessage({
      type: 'run_rules',
      data,
      schemaOverride: schemaOverride ?? null,
    });
  });
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000);
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isNaN(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return null;
}

const MAX_VALIDATION_RETRIES = 3;

interface ParsedLlmItem {
  rowId: number;
  column?: string;
  value: unknown;
}

function parseLlmFillsJson(payload: unknown): ParsedLlmItem[] | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const root = payload as Record<string, unknown>;
  const choices = Array.isArray(root.choices) ? root.choices : [];
  const first = choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : null;
  const msg = first?.message && typeof first.message === 'object' ? (first.message as Record<string, unknown>) : null;
  let content: unknown = msg?.content;

  if (typeof content === 'string') {
    let text = content.trim();
    const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fence) text = fence[1];
    try {
      content = JSON.parse(text);
    } catch {
      return null;
    }
  }

  let rawList: unknown[] | null = null;
  if (Array.isArray(content)) {
    rawList = content;
  } else if (content && typeof content === 'object') {
    const parsedObj = content as Record<string, unknown>;
    if (Array.isArray(parsedObj.fills)) {
      rawList = parsedObj.fills;
    }
  }
  if (!rawList) return null;

  const fills: ParsedLlmItem[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const rawId = obj.row_id ?? obj.i;
    const rowId = typeof rawId === 'number' && Number.isInteger(rawId) ? rawId : Number.NaN;
    if (!Number.isInteger(rowId)) continue;
    const column = typeof obj.column === 'string' ? obj.column : typeof obj.c === 'string' ? obj.c : undefined;
    const value = 'value' in obj ? obj.value : obj.v;
    fills.push({ rowId, column, value });
  }
  return fills;
}

interface DeduplicatedLlmGroup {
  index: number;
  entity: string;
  column: string;
  rowIndices: number[];
  rowContext: Record<string, unknown>;
  samples: string[];
  profile: ColumnProfile;
  neighborRows: Record<string, unknown>[];
}

function coerceValueForProfile(value: unknown, profile: ColumnProfile): unknown {
  if (value === null || value === undefined) return value;
  if (profile.inferredKind === 'number') {
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
      const n = Number(value.trim());
      return profile.isStringNumeric ? n.toFixed(profile.decimals) : n;
    }
  }
  if (profile.inferredKind === 'boolean' && typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  if (typeof value === 'string') return value.trim();
  return value;
}

function summarizeProfileForPrompt(profile: ColumnProfile): Record<string, unknown> {
  return {
    table: profile.tableName,
    column: profile.columnName,
    column_meaning_words: profile.columnWords,
    declared_type: profile.declaredType,
    inferred_kind: profile.inferredKind,
    format_pattern: profile.formatPattern,
    max_length: profile.maxLength,
    nullable: profile.nullable,
    unique_required: isUniqueRequiredForProfile(profile),
    primary_key: profile.isPrimaryKey,
    foreign_key: profile.isForeignKey,
    fk_target: profile.fkTarget,
    min_value: profile.minNum ?? profile.minDate,
    max_value: profile.maxNum ?? profile.maxDate,
    related_columns: profile.relatedColumns,
    existing_distinct_samples: profile.distinctSamples.slice(0, 30),
  };
}

async function requestGroqBatch(params: {
  groups: DeduplicatedLlmGroup[];
  model: string;
  abortSignal?: AbortSignal;
  fetchFn: typeof fetch;
  usedValuesMap: Map<string, Set<string>>;
  validParentIdsMap: Map<string, Set<string>>;
}): Promise<{ answers: Map<number, unknown>; warning?: string }> {
  const { groups, model, abortSignal, fetchFn, usedValuesMap, validParentIdsMap } = params;
  const accepted = new Map<number, unknown>();
  let remainingGroups = [...groups];
  let rejectedHints: string[] = [];

  const systemPrompt = [
    'You are a senior data engineer. Fill each null with a realistic, industry-standard value that fits the column name, data type and the other fields in the same row.',
    'NEVER output Not Available, N/A, None, Unknown, TBD, null, empty strings or any placeholder. Every cell must receive a real, plausible value.',
    'Every value you return for the same column must be different. Do not repeat a value.',
    'Return values in the exact format and type of the existing data.',
    'Return ONLY strict JSON: {"fills":[{"row_id":<number>,"column":"<string>","value":<value>}]}.',
  ].join('\n');

  let http429Attempts = 0;
  let http5xxRetries = 0;
  let validationAttempt = 0;
  let lastWarning: string | undefined;

  while (remainingGroups.length > 0 && validationAttempt <= MAX_VALIDATION_RETRIES) {
    if (abortSignal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const profilesByKey: Record<string, Record<string, unknown>> = {};
    const neighborsByTable: Record<string, Record<string, unknown>[]> = {};
    for (const g of remainingGroups) {
      const pKey = `${g.entity}.${g.column}`;
      if (!profilesByKey[pKey]) {
        profilesByKey[pKey] = summarizeProfileForPrompt(g.profile);
      }
      if (!neighborsByTable[g.entity] && g.neighborRows.length > 0) {
        neighborsByTable[g.entity] = g.neighborRows.slice(0, 10);
      }
    }

    const userPayload: Record<string, unknown> = {
      column_profiles: profilesByKey,
      neighbor_rows: neighborsByTable,
      targets: remainingGroups.map((g) => ({
        row_id: g.index,
        table: g.entity,
        column: g.column,
        value: null,
        row_context: g.rowContext,
      })),
    };
    if (rejectedHints.length > 0) {
      userPayload.strict_retry_feedback = `Your previous output had invalid, banned, or duplicate values (${rejectedHints.slice(0, 8).join('; ')}). Replace ONLY the requested targets with unique, valid, domain-realistic values that are NOT in BANNED_VALUES and NOT already used.`;
    }

    let response: Response;
    try {
      response = await fetchFn(GROQ_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(userPayload) },
          ],
          temperature: validationAttempt === 0 ? 0 : 0.25,
          response_format: { type: 'json_object' },
          reasoning_effort: 'low',
          max_completion_tokens: 4096,
        }),
        signal: abortSignal,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      lastWarning = error instanceof Error ? error.message : 'Network error calling Groq';
      if (http5xxRetries < MAX_5XX_RETRIES) {
        http5xxRetries += 1;
        await sleepWithAbort(400 * http5xxRetries, abortSignal);
        continue;
      }
      return { answers: accepted, warning: `${lastWarning}; fallback used.` };
    }

    if (response.status === 429) {
      http429Attempts += 1;
      lastWarning = 'Groq rate-limited (HTTP 429)';
      if (http429Attempts >= MAX_429_ATTEMPTS) {
        return { answers: accepted, warning: `${lastWarning} after ${MAX_429_ATTEMPTS} attempts; fallback used.` };
      }
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      const expMs = Math.min(30000, 1000 * 2 ** (http429Attempts - 1));
      await sleepWithAbort(retryAfterMs ?? expMs, abortSignal);
      continue;
    }

    if (response.status >= 500) {
      lastWarning = `Groq HTTP ${response.status}`;
      if (http5xxRetries < MAX_5XX_RETRIES) {
        http5xxRetries += 1;
        await sleepWithAbort(400 * http5xxRetries, abortSignal);
        continue;
      }
      return { answers: accepted, warning: `${lastWarning}; fallback used.` };
    }

    if (!response.ok) {
      return { answers: accepted, warning: `Groq HTTP ${response.status}; fallback used.` };
    }

    let bodyJson: unknown;
    try {
      bodyJson = await response.json();
    } catch {
      bodyJson = null;
    }

    const parsedFills = parseLlmFillsJson(bodyJson);
    if (!parsedFills) {
      rejectedHints = ['Response was not valid JSON matching {"fills":[{"row_id","column","value"}]}'];
      validationAttempt += 1;
      continue;
    }

    const pendingById = new Map<number, DeduplicatedLlmGroup>(remainingGroups.map((g) => [g.index, g]));
    const nextRejected: string[] = [];

    for (const item of parsedFills) {
      const group = pendingById.get(item.rowId);
      if (!group) continue;
      if (item.column && item.column.trim().toLowerCase() !== group.column.trim().toLowerCase()) {
        nextRejected.push(`row_id ${item.rowId}: column mismatch (${item.column} != ${group.column})`);
        continue;
      }

      const coerced = coerceValueForProfile(item.value, group.profile);
      const colKey = `${group.entity}|${group.column}`;
      let usedSet = usedValuesMap.get(colKey);
      if (!usedSet) {
        usedSet = new Set<string>();
        usedValuesMap.set(colKey, usedSet);
      }
      const validParentIds = validParentIdsMap.get(colKey);

      const enforceUniqueness =
        isUniqueRequiredForProfile(group.profile) ||
        (group.profile.inferredKind !== 'category' && group.profile.inferredKind !== 'boolean' && group.profile.inferredKind !== 'fk_id' && group.profile.inferredKind !== 'number');

      const check = validateCandidateCell({
        value: coerced,
        profile: group.profile,
        usedValues: usedSet,
        validParentIds,
        enforceUniqueness,
      });

      if (!check.valid) {
        nextRejected.push(`row_id ${item.rowId} (${group.column}): rejected "${String(coerced)}" (${check.reason})`);
        continue;
      }

      usedSet.add(String(coerced).trim().toLowerCase());
      accepted.set(group.index, coerced);
      pendingById.delete(group.index);
    }

    remainingGroups = [...pendingById.values()];
    if (remainingGroups.length === 0) break;

    if (nextRejected.length === 0) {
      nextRejected.push(`${remainingGroups.length} requested row_id(s) were omitted from fills`);
    }
    rejectedHints = nextRejected;
    validationAttempt += 1;
  }

  return { answers: accepted, warning: lastWarning };
}

async function runLimited<T>(
  items: T[],
  concurrency: number,
  fn: (item: T, idx: number) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  let cursor = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        if (signal?.aborted) return;
        const idx = cursor++;
        await fn(items[idx], idx);
      }
    })
  );
}

/**
 * Fast null-filling coordinator:
 * - Steps 1–7 run locally inside a Web Worker in a single fast pass per table.
 * - Step 8 runs Groq LLM in parallel ONLY for remaining word-based / empty semantic columns.
 * - Step 9 runs final validation & zero-null check while keeping existing 0 / "0" / "NONE" intact.
 */
export async function fillWorkflowNulls(
  data: WorkflowResultData,
  options: FillWorkflowNullsOptions = {}
): Promise<NullFillOutput> {
  const totalStartMs = performance.now();
  const model = options.model || APP_CONFIG.groqModel || 'openai/gpt-oss-20b';
  const maxCellsPerRun = options.maxCellsPerRun ?? APP_CONFIG.groqMaxCellsPerRun ?? 5000;
  const abortSignal = options.abortSignal;
  const fetchFn = options.fetchFn || globalThis.fetch.bind(globalThis);
  const useWorker = options.useWorker !== false;

  const entityNames = Object.keys(data.tables).filter((name) => name !== '_meta');
  const originalTables: WorkflowResultData['tables'] = Object.fromEntries(
    entityNames.map((entity) => [entity, (data.tables[entity] || []).map((row) => ({ ...row }))])
  );

  let rulesOut: LocalRulesRunOutput;
  let cancelled = false;

  try {
    rulesOut = useWorker
      ? await runRulesInWorker(data, options.schemaOverride, abortSignal)
      : runLocalRulesOnDataset(data, options.schemaOverride);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return {
        run_id: data.run_id,
        tables: originalTables,
        fillReport: [],
        fillEntries: [],
        domains: {},
        filledCellMethods: {},
        completedEntities: [],
        cancelled: true,
        nullsBefore: 0,
        nullsAfter: 0,
        remainingEmptyColumns: {},
        rulesDurationMs: 0,
        totalDurationMs: performance.now() - totalStartMs,
        completedAt: new Date().toISOString(),
      };
    }
    throw err;
  }

  const rulesSec = (rulesOut.rulesDurationMs / 1000).toFixed(2);
  const committedTables: WorkflowResultData['tables'] = { ...originalTables };
  const completedEntities = new Set<string>(rulesOut.completedEntities);

  // Immediately commit entities that finished completely in Steps 1–7!
  for (const entity of rulesOut.completedEntities) {
    committedTables[entity] = rulesOut.tables[entity];
  }

  const workingTables = rulesOut.tables;
  const columnsByEntity = rulesOut.columnsByEntity;
  const fillEntries: FillCellEntry[] = [...rulesOut.fillEntries];
  const filledCellMethods: Record<string, FillMethod> = { ...rulesOut.filledCellMethods };
  const filledCellReasons: Record<string, string> = { ...rulesOut.filledCellReasons };
  const warnings: string[] = [];

  // Rehydrate per-column used sets, valid parent ID sets, and ColumnProfiles
  const usedValuesMap = new Map<string, Set<string>>();
  for (const [k, arr] of Object.entries(rulesOut.usedValuesByCol || {})) {
    usedValuesMap.set(k, new Set(arr));
  }
  const validParentIdsMap = new Map<string, Set<string>>();
  for (const [k, arr] of Object.entries(rulesOut.validParentIdsByCol || {})) {
    validParentIdsMap.set(k, new Set(arr.map((v) => String(v))));
  }

  const getUsedSetForCol = (entity: string, col: string): Set<string> => {
    const colKey = `${entity}|${col}`;
    let set = usedValuesMap.get(colKey);
    if (!set) {
      set = new Set<string>();
      const rows = workingTables[entity] || [];
      for (let r = 0; r < rows.length; r++) {
        const v = rows[r]?.[col];
        if (!isNullValue(v) && !isBannedFillValue(v)) {
          set.add(String(v).trim().toLowerCase());
        }
      }
      usedValuesMap.set(colKey, set);
    }
    return set;
  };

  // Build LLM targets across ALL tables (do NOT deduplicate unique-required columns so every row gets a unique value)
  const dedupGroups: DeduplicatedLlmGroup[] = [];
  const dedupMap = new Map<string, DeduplicatedLlmGroup>();
  const pendingEntities = new Set<string>();

  for (const task of rulesOut.pendingLlmTasks) {
    pendingEntities.add(task.entity);
    const rows = workingTables[task.entity] || [];
    const mustBeUnique = isUniqueRequiredForProfile(task.profile);

    for (const rowIndex of task.rowIndices) {
      const row = rows[rowIndex] || {};
      const rowContext: Record<string, unknown> = {};
      for (const c of task.contextCols) {
        const v = row[c];
        if (!isNullValue(v) && !isBannedFillValue(v)) {
          rowContext[c] = v;
        }
      }

      const dedupKey = mustBeUnique
        ? `${task.entity}::${task.column}::row:${rowIndex}`
        : `${task.entity}::${task.column}::${JSON.stringify(rowContext)}`;

      const existing = dedupMap.get(dedupKey);
      if (existing) {
        existing.rowIndices.push(rowIndex);
      } else {
        const group: DeduplicatedLlmGroup = {
          index: dedupGroups.length,
          entity: task.entity,
          column: task.column,
          rowIndices: [rowIndex],
          rowContext,
          samples: task.samples,
          profile: task.profile,
          neighborRows: task.neighborRows,
        };
        dedupMap.set(dedupKey, group);
        dedupGroups.push(group);
      }
    }
  }

  // Enforce GROQ_MAX_CELLS_PER_RUN cap
  const llmGroupsToSend = dedupGroups.slice(0, maxCellsPerRun);
  const cappedGroups = dedupGroups.slice(maxCellsPerRun);
  const llmCellsSent = llmGroupsToSend.length;
  const llmCellsCapped = cappedGroups.reduce((sum, g) => sum + g.rowIndices.length, 0);

  if (llmCellsCapped > 0) {
    warnings.push(
      `Reached GROQ_MAX_CELLS_PER_RUN cap (${maxCellsPerRun.toLocaleString()} LLM calls); ${llmCellsCapped.toLocaleString()} cell(s) filled via realistic column generators.`
    );
  }

  const llmBatches: DeduplicatedLlmGroup[][] = [];
  for (let i = 0; i < llmGroupsToSend.length; i += LLM_BATCH_CELLS) {
    llmBatches.push(llmGroupsToSend.slice(i, i + LLM_BATCH_CELLS));
  }

  const totalLlmRequests = llmBatches.length;
  let llmRequestsDone = 0;
  let filledCount = fillEntries.length;

  options.onProgress?.({
    message:
      totalLlmRequests > 0
        ? `Rules: ${rulesOut.totalRowsProcessed.toLocaleString()} rows done in ${rulesSec}s - LLM: 0 of ${totalLlmRequests} requests`
        : `Rules: ${rulesOut.totalRowsProcessed.toLocaleString()} rows done in ${rulesSec}s`,
    rulesDurationMs: rulesOut.rulesDurationMs,
    llmRequestsDone: 0,
    llmRequestsTotal: totalLlmRequests,
    filledCells: filledCount,
    totalNullCells: rulesOut.nullsBefore,
  });

  const applyEntry = (
    entity: string,
    rowIndex: number,
    column: string,
    newVal: unknown,
    methodCategory: FillMethod,
    method: FillRuleMethod
  ) => {
    const rows = workingTables[entity];
    const existing = rows[rowIndex][column];
    if (!isNullValue(existing) || isNullValue(newVal) || isBannedFillValue(newVal)) return;
    rows[rowIndex][column] = newVal;
    getUsedSetForCol(entity, column).add(String(newVal).trim().toLowerCase());
    const key = `${entity}|${rowIndex}|${column}`;
    filledCellMethods[key] = methodCategory;
    filledCellReasons[key] = method;
    fillEntries.push({
      table: entity,
      row: rowIndex + 1,
      column,
      originalValue: serializeOriginalValue(existing),
      newValue: newVal,
      methodCategory,
      method,
    });
    filledCount += 1;
  };

  // Run ALL LLM batches in parallel across all tables (concurrency 4)
  if (llmBatches.length > 0) {
    const batchAnswers = new Array<Map<number, unknown>>(llmBatches.length);
    try {
      await runLimited(
        llmBatches,
        LLM_CONCURRENCY,
        async (batch, idx) => {
          const res = await requestGroqBatch({
            groups: batch,
            model,
            abortSignal,
            fetchFn,
            usedValuesMap,
            validParentIdsMap,
          });
          if (res.warning) warnings.push(res.warning);
          batchAnswers[idx] = res.answers;
          llmRequestsDone += 1;
          options.onProgress?.({
            message: `Rules: ${rulesOut.totalRowsProcessed.toLocaleString()} rows done in ${rulesSec}s - LLM: ${llmRequestsDone} of ${totalLlmRequests} requests`,
            rulesDurationMs: rulesOut.rulesDurationMs,
            llmRequestsDone,
            llmRequestsTotal: totalLlmRequests,
            filledCells: filledCount,
            totalNullCells: rulesOut.nullsBefore,
          });
        },
        abortSignal
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        cancelled = true;
      } else {
        throw err;
      }
    }

    if (!cancelled && !abortSignal?.aborted) {
      for (let bIdx = 0; bIdx < llmBatches.length; bIdx++) {
        const answers = batchAnswers[bIdx] || new Map<number, unknown>();
        for (const group of llmBatches[bIdx]) {
          const usedSet = getUsedSetForCol(group.entity, group.column);
          const colKey = `${group.entity}|${group.column}`;
          const validParentList = rulesOut.validParentIdsByCol?.[colKey];
          const llmVal = answers.get(group.index);
          const rows = workingTables[group.entity] || [];

          for (let rIdxPos = 0; rIdxPos < group.rowIndices.length; rIdxPos++) {
            const rowIndex = group.rowIndices[rIdxPos];
            const canReuseLlmForExtraRow = rIdxPos === 0 && llmVal !== undefined && !isBannedFillValue(llmVal);
            if (canReuseLlmForExtraRow) {
              applyEntry(group.entity, rowIndex, group.column, llmVal, 'LLM', 'LLM');
            } else {
              const fallbackVal = generateRealisticColumnValue(
                group.profile,
                rows[rowIndex] || {},
                rowIndex,
                usedSet,
                validParentList
              );
              applyEntry(group.entity, rowIndex, group.column, fallbackVal, 'fallback', 'fallback');
            }
          }
        }
      }

      // Apply realistic column-type fallback to capped groups
      for (const group of cappedGroups) {
        const usedSet = getUsedSetForCol(group.entity, group.column);
        const colKey = `${group.entity}|${group.column}`;
        const validParentList = rulesOut.validParentIdsByCol?.[colKey];
        const rows = workingTables[group.entity] || [];
        for (const rowIndex of group.rowIndices) {
          const fallbackVal = generateRealisticColumnValue(
            group.profile,
            rows[rowIndex] || {},
            rowIndex,
            usedSet,
            validParentList
          );
          applyEntry(group.entity, rowIndex, group.column, fallbackVal, 'fallback', 'fallback');
        }
      }

      for (const entity of pendingEntities) {
        committedTables[entity] = workingTables[entity];
        completedEntities.add(entity);
      }
    }
  } else {
    for (const entity of pendingEntities) {
      committedTables[entity] = workingTables[entity];
      completedEntities.add(entity);
    }
  }

  // Filter fillEntries & maps strictly to committed entities so mid-run cancel preserves finished tables cleanly
  const finalFillEntries = fillEntries.filter((entry) => completedEntities.has(entry.table));
  const finalCellMethods: Record<string, FillMethod> = {};
  const finalCellReasons: Record<string, string> = {};
  const entryIndexByKey = new Map<string, number>();

  for (let i = 0; i < finalFillEntries.length; i++) {
    const e = finalFillEntries[i];
    entryIndexByKey.set(`${e.table}|${e.row - 1}|${e.column}`, i);
  }
  for (const [k, v] of Object.entries(filledCellMethods)) {
    const entity = k.split('|')[0];
    if (completedEntities.has(entity)) {
      finalCellMethods[k] = v;
      finalCellReasons[k] = filledCellReasons[k];
    }
  }

  // Validation Pass (Rule 7): verify ZERO nulls, ZERO banned values, valid types/FKs/uniqueness across all filled/null cells
  let nullsAfter = 0;
  const remainingEmptyColumns: Record<string, number> = {};

  for (const entity of completedEntities) {
    const rows = committedTables[entity] || [];
    const cols = columnsByEntity[entity] || [];

    for (const col of cols) {
      const colKey = `${entity}|${col}`;
      const profile = rulesOut.columnProfiles[colKey];
      const usedSet = getUsedSetForCol(entity, col);
      const validParentSet = validParentIdsMap.get(colKey);
      const validParentList = rulesOut.validParentIdsByCol?.[colKey];

      // Track distinct seen values inside THIS pass for uniqueness enforcement on filled unique columns
      const seenFilledUnique = new Set<string>();
      const mustBeUnique = profile ? isUniqueRequiredForProfile(profile) : false;
      if (mustBeUnique) {
        for (let r = 0; r < rows.length; r++) {
          const key = `${entity}|${r}|${col}`;
          const val = rows[r][col];
          if (!finalCellMethods[key] && !isNullValue(val) && !isBannedFillValue(val)) {
            seenFilledUnique.add(String(val).trim().toLowerCase());
          }
        }
      }

      for (let r = 0; r < rows.length; r++) {
        const cellKey = `${entity}|${r}|${col}`;
        const curVal = rows[r][col];
        const wasFilled = Boolean(finalCellMethods[cellKey]);

        let needsRepair = isNullValue(curVal);
        if (!needsRepair && wasFilled) {
          if (isBannedFillValue(curVal)) {
            needsRepair = true;
          } else if (profile) {
            const check = validateCandidateCell({
              value: curVal,
              profile,
              usedValues: seenFilledUnique,
              validParentIds: validParentSet,
              enforceUniqueness: mustBeUnique,
            });
            if (!check.valid) {
              needsRepair = true;
            } else if (mustBeUnique) {
              seenFilledUnique.add(String(curVal).trim().toLowerCase());
            }
          }
        }

        if (!needsRepair) continue;

        const repairedVal = profile
          ? generateRealisticColumnValue(profile, rows[r], r, usedSet, validParentList)
          : `Record-${entity.slice(0, 4)}-${r + 1}`;
        if (mustBeUnique) {
          seenFilledUnique.add(String(repairedVal).trim().toLowerCase());
        }
        usedSet.add(String(repairedVal).trim().toLowerCase());
        rows[r][col] = repairedVal;

        const existingEntryIdx = entryIndexByKey.get(cellKey);
        if (existingEntryIdx !== undefined) {
          finalFillEntries[existingEntryIdx].newValue = repairedVal;
          finalFillEntries[existingEntryIdx].methodCategory = 'fallback';
          finalFillEntries[existingEntryIdx].method = 'fallback';
        } else {
          entryIndexByKey.set(cellKey, finalFillEntries.length);
          finalFillEntries.push({
            table: entity,
            row: r + 1,
            column: col,
            originalValue: serializeOriginalValue(curVal),
            newValue: repairedVal,
            methodCategory: 'fallback',
            method: 'fallback',
          });
        }
        finalCellMethods[cellKey] = 'fallback';
        finalCellReasons[cellKey] = 'fallback';
      }

      for (let r = 0; r < rows.length; r++) {
        const v = rows[r][col];
        if (isNullValue(v) || (finalCellMethods[`${entity}|${r}|${col}`] && isBannedFillValue(v))) {
          nullsAfter += 1;
          const k = `${entity}.${col}`;
          remainingEmptyColumns[k] = (remainingEmptyColumns[k] || 0) + 1;
        }
      }
    }
  }

  // Build per-(table, column) summary from finalFillEntries
  const summaryStats = new Map<string, { nullsFound: number; rule: number; LLM: number; fallback: number; reasons: Set<string>; lastVal: unknown }>();
  for (const entry of finalFillEntries) {
    const k = `${entry.table}|${entry.column}`;
    const s = summaryStats.get(k) || { nullsFound: 0, rule: 0, LLM: 0, fallback: 0, reasons: new Set(), lastVal: '' };
    s.nullsFound += 1;
    s[entry.methodCategory] += 1;
    s.reasons.add(entry.method);
    s.lastVal = entry.newValue;
    summaryStats.set(k, s);
  }

  const fillReport: FillReportRow[] = [];
  for (const entity of entityNames) {
    for (const col of columnsByEntity[entity] || []) {
      const s = summaryStats.get(`${entity}|${col}`);
      const filled = s ? s.rule + s.LLM + s.fallback : 0;
      const dom: FillMethod =
        !s || filled === 0
          ? 'rule'
          : s.LLM >= s.rule && s.LLM >= s.fallback
          ? 'LLM'
          : s.rule >= s.fallback
          ? 'rule'
          : 'fallback';
      fillReport.push({
        entity,
        part: entity,
        column: col,
        nullsFound: s?.nullsFound || 0,
        filled,
        ruleFilled: s?.rule || 0,
        llmFilled: s?.LLM || 0,
        fallbackFilled: s?.fallback || 0,
        percent: filled > 0 ? 100 : 0,
        method: dom,
        detail: s ? [...s.reasons].join(', ') : 'No nulls',
        value_used: s ? String(s.lastVal ?? '') : '',
      });
    }
  }

  const totalDurationMs = performance.now() - totalStartMs;

  return {
    run_id: data.run_id,
    tables: committedTables,
    fillReport,
    fillEntries: finalFillEntries,
    domains: rulesOut.domains,
    filledCellMethods: finalCellMethods,
    filledCellReasons: finalCellReasons,
    completedEntities: [...completedEntities],
    cancelled,
    nullsBefore: rulesOut.nullsBefore,
    nullsAfter,
    llmCellsSent,
    llmCellsCapped,
    llmRequestsTotal: totalLlmRequests,
    llmRequestsDone,
    rulesDurationMs: rulesOut.rulesDurationMs,
    totalDurationMs,
    remainingEmptyColumns,
    warnings: [...new Set(warnings)],
    completedAt: new Date().toISOString(),
  };
}
