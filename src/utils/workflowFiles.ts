import type {
  WorkflowDoneResponse,
  WorkflowResultData,
  WorkflowResultEnvelope,
  WorkflowResultPart,
} from '../types/utos';

function parseJsonIfString(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

/**
 * Finds the manifest object containing `files` across any n8n Webhook Response shape:
 * a) { status:"done", run_id, expires_in, files:[{entity,url}] }
 * b) { _respondWith, _responseCode, _responseData:{...}, items:[{json:{...}}] }
 * c) nested under items[0].json, items[0].json._responseData, body, data, result, response, output
 */
export function extractWorkflowManifest(input: unknown): WorkflowDoneResponse | null {
  const queue: unknown[] = [parseJsonIfString(input)];
  const visited = new Set<unknown>();

  while (queue.length > 0) {
    const current = parseJsonIfString(queue.shift());
    if (current === null || current === undefined || typeof current !== 'object') continue;
    if (visited.has(current)) continue;
    visited.add(current);

    if (Array.isArray(current)) {
      for (const item of current) queue.push(item);
      continue;
    }

    const obj = current as Record<string, unknown>;
    if (Array.isArray(obj.files)) {
      const validFiles = obj.files.filter(
        (f): f is WorkflowDoneResponse['files'][number] =>
          Boolean(f && typeof f === 'object' && typeof (f as Record<string, unknown>).entity === 'string' && typeof (f as Record<string, unknown>).url === 'string')
      );
      if (validFiles.length > 0 || obj.status === 'done') {
        return {
          status: 'done',
          run_id: typeof obj.run_id === 'string' ? obj.run_id : undefined,
          expires_in: obj.expires_in !== undefined ? Number(obj.expires_in) : undefined,
          files: validFiles,
        };
      }
    }

    for (const key of ['_responseData', 'json', 'body', 'data', 'result', 'response', 'output']) {
      if (obj[key] !== undefined) queue.push(obj[key]);
    }
    if (Array.isArray(obj.items)) {
      for (const item of obj.items) queue.push(item);
    }
  }

  return null;
}

export function extractWorkflowStatus(input: unknown): { kind: 'processing' | 'failed' | 'unexpected'; message?: string } {
  const queue: unknown[] = [parseJsonIfString(input)];
  const visited = new Set<unknown>();

  while (queue.length > 0) {
    const current = parseJsonIfString(queue.shift());
    if (current === null || current === undefined || typeof current !== 'object') continue;
    if (visited.has(current)) continue;
    visited.add(current);

    if (Array.isArray(current)) {
      for (const item of current) queue.push(item);
      continue;
    }

    const obj = current as Record<string, unknown>;
    if (obj.status === 'processing') return { kind: 'processing' };
    if (obj.status === 'failed' || obj.status === 'error' || obj.success === false) {
      const msg = typeof obj.error === 'string' ? obj.error : typeof obj.message === 'string' ? obj.message : undefined;
      return { kind: 'failed', message: msg };
    }

    for (const key of ['_responseData', 'json', 'body', 'data', 'result', 'response', 'output']) {
      if (obj[key] !== undefined) queue.push(obj[key]);
    }
    if (Array.isArray(obj.items)) {
      for (const item of obj.items) queue.push(item);
    }
  }

  return { kind: 'unexpected' };
}

interface FetchedTable {
  columns: string[];
  row_count?: number;
  rows: Record<string, unknown>[];
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function entityList(schema: Record<string, unknown>): Record<string, unknown>[] {
  if (Array.isArray(schema.entities)) return schema.entities.map(object).filter((item): item is Record<string, unknown> => Boolean(item));
  if (Array.isArray(schema.tables)) return schema.tables.map(object).filter((item): item is Record<string, unknown> => Boolean(item));
  const entityMap = object(schema.entities);
  return entityMap ? Object.values(entityMap).map(object).filter((item): item is Record<string, unknown> => Boolean(item)) : [];
}

function entitySchema(schema: Record<string, unknown>, entity: string): Record<string, unknown> | undefined {
  return entityList(schema).find((item) =>
    String(item.name || item.entity || item.entity_name || item.table_name || '').toLowerCase() === entity.toLowerCase()
  );
}

function schemaColumns(schema: Record<string, unknown>, entity: string): string[] {
  const columns = entitySchema(schema, entity)?.columns;
  if (!Array.isArray(columns)) return [];
  return columns.map((column) => {
    if (typeof column === 'string') return column;
    const item = object(column);
    return String(item?.name || item?.column_name || item?.field || '');
  }).filter(Boolean);
}

async function fetchFileJson(
  file: WorkflowDoneResponse['files'][number],
  expiresAt: number,
  onRefreshSignedUrl?: (entity: string) => Promise<string | null>,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  let lastError = 'Unknown file fetch error';
  let currentUrl = file.url;
  let linkExpiredAt = expiresAt;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (Date.now() >= linkExpiredAt) {
      if (attempt === 0 && onRefreshSignedUrl) {
        const refreshed = await onRefreshSignedUrl(file.entity);
        if (refreshed) {
          currentUrl = refreshed;
          linkExpiredAt = Infinity;
        } else {
          throw new Error('Signed link expired before the file could be fetched.');
        }
      } else {
        throw new Error('Signed link expired before the file could be fetched.');
      }
    }
    try {
      const response = await fetch(currentUrl, { method: 'GET', credentials: 'omit', signal });
      if (!response.ok) {
        if ([401, 403, 410].includes(response.status)) {
          if (attempt === 0 && onRefreshSignedUrl) {
            const refreshed = await onRefreshSignedUrl(file.entity);
            if (refreshed) {
              currentUrl = refreshed;
              linkExpiredAt = Infinity;
              continue;
            }
          }
          throw new Error(`Signed link expired or is no longer authorized (HTTP ${response.status}).`);
        }
        throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
      }
      const parsed: unknown = await response.json();
      const body = object(parsed);
      if (!body) throw new Error('File response must be a JSON object.');
      return body;
    } catch (error) {
      if ((error instanceof DOMException && error.name === 'AbortError') || signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      lastError = error instanceof Error ? error.message : 'Network error';
      if (attempt === 1 || /Signed link expired/.test(lastError)) break;
    }
  }
  throw new Error(lastError);
}

function parseMetaBody(body: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(body.rows)) {
    const first = object(body.rows[0]);
    if (first) return first;
  }
  return body;
}

function parseTableBody(body: Record<string, unknown>): FetchedTable {
  if (!Array.isArray(body.rows)) throw new Error('File response must contain a rows array.');
  return {
    columns: Array.isArray(body.columns) ? body.columns.map(String) : [],
    row_count: Number.isFinite(Number(body.row_count)) ? Number(body.row_count) : undefined,
    rows: body.rows.filter((row): row is Record<string, unknown> => Boolean(object(row))),
  };
}

export async function fetchWorkflowFiles(
  manifest: WorkflowDoneResponse,
  schema: Record<string, unknown>,
  sourceCounts: Record<string, number>,
  fallbackRunId?: string,
  onTableLoaded?: (partialEnvelope: WorkflowResultEnvelope) => void,
  onRefreshSignedUrl?: (entity: string) => Promise<string | null>,
  signal?: AbortSignal,
): Promise<WorkflowResultEnvelope> {
  const runId = manifest.run_id || fallbackRunId;
  if (!runId || !Array.isArray(manifest.files)) throw new Error('Final response is missing run_id or files.');
  if (manifest.run_id && fallbackRunId && manifest.run_id !== fallbackRunId) {
    throw new Error(`Response run_id (${manifest.run_id}) does not match active run_id (${fallbackRunId}).`);
  }
  const expiresInSec = Number(manifest.expires_in);
  const expiresAt = Number.isFinite(expiresInSec) && expiresInSec > 0 ? Date.now() + expiresInSec * 1000 : Infinity;
  const warnings: string[] = [];
  const fetchedTables = new Map<string, FetchedTable>();
  let meta: Record<string, unknown> = {};
  const files = manifest.files.filter((file) => file && typeof file.entity === 'string' && typeof file.url === 'string');
  manifest.files.forEach((file) => {
    if (!file || typeof file.entity !== 'string' || typeof file.url !== 'string') {
      warnings.push('A result manifest entry was missing its table name or signed URL.');
    }
  });

  const buildEnvelope = (): WorkflowResultEnvelope => {
    const effectiveSchema = entityList(schema).length > 0 ? schema : (object(meta.schema) || schema);
    const tables: WorkflowResultData['tables'] = {};
    const columns: WorkflowResultData['columns'] = {};
    const parts: Record<string, WorkflowResultPart[]> = {};
    const rowCounts: Record<string, number> = {};

    fetchedTables.forEach((table, entity) => {
      const schemaCols = schemaColumns(effectiveSchema, entity);
      const outputColumns = table.columns.length ? table.columns : schemaCols;
      const lookup = new Map(table.columns.map((column) => [column.toLowerCase(), column]));
      const assembledRows = table.rows.map((row) => {
        const rowKeys = new Map(Object.keys(row).map((key) => [key.toLowerCase(), key]));
        return Object.fromEntries(outputColumns.map((column) => {
          const sourceKey = rowKeys.get(column.toLowerCase()) || lookup.get(column.toLowerCase());
          const val = sourceKey === undefined ? null : row[sourceKey];
          return [column, val === undefined ? null : val];
        }));
      });
      tables[entity] = assembledRows;
      columns[entity] = outputColumns;
      rowCounts[entity] = table.row_count ?? assembledRows.length;
      const rawParts = object(meta.parts)?.[entity];
      const normalizedParts = Array.isArray(rawParts) ? rawParts.map(object).filter(Boolean).map((part) => ({
        source: String(part?.source || entity),
        n: Number(part?.n) || 0,
        cols: Array.isArray(part?.cols) ? part.cols.map(String) : outputColumns,
      })) : [];
      parts[entity] = normalizedParts.length ? normalizedParts : [{ source: entity, n: assembledRows.length, cols: outputColumns }];
    });

    const metaRowCounts = object(meta.row_counts);
    Object.keys(tables).forEach((entity) => {
      const count = Number(metaRowCounts?.[entity]);
      if (Number.isFinite(count)) rowCounts[entity] = count;
    });
    const metaMissing = Array.isArray(meta.missing) ? meta.missing : [];
    const result: WorkflowResultData = {
      run_id: runId,
      schema: effectiveSchema,
      tables,
      columns,
      parts,
      row_counts: rowCounts,
      missing: [...metaMissing, ...warnings],
      warnings: [...warnings],
      workflowMeta: meta,
    };
    return { result, sourceCounts, rawResponse: manifest, fillOutput: undefined };
  };

  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < files.length && !signal?.aborted) {
      const file = files[nextIndex++];
      try {
        const body = await fetchFileJson(file, expiresAt, onRefreshSignedUrl, signal);
        if (signal?.aborted) return;
        if (file.entity === '_meta') {
          const parsedMeta = parseMetaBody(body);
          if (parsedMeta.run_id !== undefined && String(parsedMeta.run_id) !== runId) {
            throw new Error(`Metadata run_id (${String(parsedMeta.run_id)}) does not match active run_id (${runId}).`);
          }
          meta = parsedMeta;
          continue;
        }
        fetchedTables.set(file.entity, parseTableBody(body));
        onTableLoaded?.(buildEnvelope());
      } catch (error) {
        if ((error instanceof DOMException && error.name === 'AbortError') || signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        warnings.push(`${file.entity}: ${error instanceof Error ? error.message : 'File fetch failed.'}`);
        onTableLoaded?.(buildEnvelope());
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(4, files.length) }, () => worker()));
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  return buildEnvelope();
}