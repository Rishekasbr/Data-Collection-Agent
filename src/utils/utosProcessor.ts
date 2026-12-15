import JSZip from 'jszip';
import Papa from 'papaparse';
import type {
  UtosSchemaValidation,
  UtosExtractedDataset,
  UtosSkippedOrFailedFile,
  UtosSubmissionPayload,
  UtosSubmissionResult,
  UtosPreparedDatasetItem,
  UtosResultDownload,
  UtosBatch,
  UtosValidationReport,
  UtosEntityValidationSummary,
  UtosConsolidatedResult,
} from '../types/utos';
import {
  resolveWebhookUrl,
  APP_CONFIG,
} from '../config';
import { parseUploadedDatasetFile } from './datasetFileParser';

export function normalizeWorkflowResult(input: unknown): import('../types/utos').WorkflowResultData | null {
  const pending: unknown[] = [input];
  const visited = new Set<unknown>();
  let candidate: Record<string, unknown> | null = null;

  while (pending.length > 0) {
    const value = pending.shift();
    if (value === null || value === undefined || visited.has(value)) continue;
    visited.add(value);

    if (typeof value === 'string') {
      try {
        pending.unshift(JSON.parse(value));
      } catch {
        continue;
      }
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) pending.push(item);
      continue;
    }
    if (typeof value !== 'object') continue;

    const objectValue = value as Record<string, unknown>;
    if (objectValue.tables && typeof objectValue.tables === 'object' && !Array.isArray(objectValue.tables)) {
      candidate = objectValue;
      break;
    }

    for (const key of ['json', 'body', 'data', 'result', 'response', 'output', 'structured_dataset']) {
      if (objectValue[key] !== undefined) pending.push(objectValue[key]);
    }
  }

  if (!candidate) return null;
  const sourceTables = candidate.tables as Record<string, unknown>;
  const tables = Object.fromEntries(
    Object.entries(sourceTables)
      .filter(([entity]) => entity !== '_meta')
      .map(([entity, rows]) => [
        entity,
        Array.isArray(rows) ? rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object' && !Array.isArray(row)) : [],
      ])
  );
  const sourceColumns = candidate.columns && typeof candidate.columns === 'object'
    ? candidate.columns as Record<string, unknown>
    : {};
  const columns = Object.fromEntries(Object.entries(tables).map(([entity, rows]) => [
    entity,
    Array.isArray(sourceColumns[entity])
      ? (sourceColumns[entity] as unknown[]).map(String)
      : [...new Set(rows.flatMap((row) => Object.keys(row)))],
  ]));
  const sourceParts = candidate.parts && typeof candidate.parts === 'object'
    ? candidate.parts as Record<string, unknown>
    : {};
  const parts = Object.fromEntries(Object.entries(tables).map(([entity, rows]) => {
    const providedParts = Array.isArray(sourceParts[entity])
      ? (sourceParts[entity] as unknown[]).filter((part) => part && typeof part === 'object').map((part) => {
          const item = part as Record<string, unknown>;
          return {
            source: String(item.source || entity),
            n: Number.isFinite(Number(item.n)) ? Number(item.n) : 0,
            cols: Array.isArray(item.cols) ? item.cols.map(String) : columns[entity],
          };
        })
      : [];
    return [entity, providedParts.length > 0 ? providedParts : [{ source: entity, n: rows.length, cols: columns[entity] }]];
  }));
  const sourceCounts = candidate.row_counts && typeof candidate.row_counts === 'object'
    ? candidate.row_counts as Record<string, unknown>
    : {};

  return {
    run_id: typeof candidate.run_id === 'string' ? candidate.run_id : undefined,
    schema: candidate.schema && typeof candidate.schema === 'object' ? candidate.schema as Record<string, unknown> : {},
    tables,
    columns,
    parts,
    row_counts: Object.fromEntries(Object.entries(tables).map(([entity, rows]) => [
      entity,
      sourceCounts[entity] !== null && sourceCounts[entity] !== undefined && Number.isFinite(Number(sourceCounts[entity]))
        ? Number(sourceCounts[entity])
        : rows.length,
    ])),
    missing: Array.isArray(candidate.missing) ? candidate.missing : [],
    warnings: Array.isArray(candidate.warnings) ? candidate.warnings : [],
  };
}

function readWorkflowStatus(input: unknown, expected: string): boolean {
  const pending: unknown[] = [input];
  const seen = new Set<unknown>();
  while (pending.length > 0) {
    const value = pending.shift();
    if (value === null || value === undefined || seen.has(value)) continue;
    if (typeof value === 'string') {
      seen.add(value);
      try {
        pending.unshift(JSON.parse(value));
      } catch {
        continue;
      }
      continue;
    }
    if (typeof value !== 'object') continue;
    seen.add(value);
    if (Array.isArray(value)) {
      pending.push(...value);
      continue;
    }
    const node = value as Record<string, unknown>;
    if (node.status === expected) return true;
    for (const key of ['json', 'body', 'data', 'result', 'response', 'output']) {
      if (node[key] !== undefined) pending.push(node[key]);
    }
  }
  return false;
}

export function isWorkflowAccepted(input: unknown): boolean {
  return readWorkflowStatus(input, 'accepted');
}

export function isWorkflowPending(input: unknown): boolean {
  return readWorkflowStatus(input, 'pending');
}

// ─── 1. Validate Schema JSON ────────────────────────────────────────
export function validateSchemaJson(
  fileContent: string,
  fileName: string,
  fileSize: number
): UtosSchemaValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  let parsed: unknown = null;

  try {
    parsed = JSON.parse(fileContent);
  } catch (err) {
    return {
      isValid: false,
      rawSchema: null,
      fileName,
      fileSize,
      entitiesCount: 0,
      relationshipsCount: 0,
      columnsCount: 0,
      hasSourceMappings: false,
      hasUncertainties: false,
      validationErrors: [
        `Invalid JSON syntax: ${err instanceof Error ? err.message : 'Syntax error in JSON file'}`,
      ],
      validationWarnings: [],
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      isValid: false,
      rawSchema: null,
      fileName,
      fileSize,
      entitiesCount: 0,
      relationshipsCount: 0,
      columnsCount: 0,
      hasSourceMappings: false,
      hasUncertainties: false,
      validationErrors: ['Root schema element must be a valid JSON object.'],
      validationWarnings: [],
    };
  }

  const rawObj = parsed as Record<string, unknown>;

  // Check entities section
  let entitiesList: unknown[] = [];
  if (Array.isArray(rawObj.entities)) {
    entitiesList = rawObj.entities;
  } else if (Array.isArray(rawObj.tables)) {
    entitiesList = rawObj.tables;
    warnings.push('Schema uses "tables" key instead of "entities".');
  } else if (rawObj.entities && typeof rawObj.entities === 'object') {
    entitiesList = Object.values(rawObj.entities);
  } else {
    errors.push('Missing "entities" section in consolidated schema.');
  }

  // Count total columns
  let totalColumns = 0;
  entitiesList.forEach((e) => {
    if (e && typeof e === 'object') {
      const ent = e as Record<string, unknown>;
      if (Array.isArray(ent.columns)) {
        totalColumns += ent.columns.length;
      }
    }
  });

  // Check relationships section
  let relationshipsList: unknown[] = [];
  if (Array.isArray(rawObj.relationships)) {
    relationshipsList = rawObj.relationships;
  } else if (Array.isArray(rawObj.links)) {
    relationshipsList = rawObj.links;
    warnings.push('Schema uses "links" key instead of "relationships".');
  } else if (Array.isArray(rawObj.edges)) {
    relationshipsList = rawObj.edges;
    warnings.push('Schema uses "edges" key instead of "relationships".');
  } else {
    warnings.push('No explicit "relationships" array found in schema.');
  }

  // Check other metadata sections
  const hasSourceMappings = Boolean(
    Array.isArray(rawObj.source_mappings) || Array.isArray(rawObj.mappings)
  );
  const hasUncertainties = Boolean(
    Array.isArray(rawObj.uncertainties) || Array.isArray(rawObj.schema_uncertainties)
  );

  if (entitiesList.length === 0 && errors.length === 0) {
    errors.push('Schema contains zero entities.');
  }

  return {
    isValid: errors.length === 0,
    rawSchema: rawObj,
    fileName,
    fileSize,
    entitiesCount: entitiesList.length,
    relationshipsCount: relationshipsList.length,
    columnsCount: totalColumns,
    hasSourceMappings,
    hasUncertainties,
    validationErrors: errors,
    validationWarnings: warnings,
  };
}

// ─── 2. Extract and Prepare Datasets from Uploaded Files ───────────
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]; // PK\x03\x04

export async function isZipArchive(file: File): Promise<boolean> {
  if (file.size < 4) return false;
  const header = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  return ZIP_MAGIC.every((b, i) => header[i] === b);
}

export async function extractAndPrepareZip(
  file: File,
  onProgress?: (msg: string) => void,
  abortSignal?: AbortSignal,
  usedNames?: Set<string>
): Promise<{
  datasets: UtosExtractedDataset[];
  skippedOrFailed: UtosSkippedOrFailedFile[];
}> {
  const parsed = await parseUploadedDatasetFile(file, {
    onProgress,
    abortSignal,
    usedNames,
  });

  const datasets: UtosExtractedDataset[] = parsed.datasets.map((item) => ({
    id: item.id,
    datasetName: item.datasetName,
    archiveFilename: item.archiveFilename,
    relativePath: item.relativePath,
    filename: item.filename,
    format: item.format,
    headers: item.headers,
    totalRecords: item.totalRecords,
    totalColumns: item.totalColumns,
    rawContent: item.rawContent,
    parsedRows: item.parsedRows,
    parseStatus: item.parseStatus,
    errorMessage: item.errorMessage,
  }));

  return {
    datasets,
    skippedOrFailed: parsed.skipped,
  };
}

// ─── 3. Match Datasets to Schema Entities ───────────────────────────
export function matchDatasetsToSchema(
  datasets: UtosExtractedDataset[],
  rawSchema: Record<string, unknown> | null
): UtosExtractedDataset[] {
  if (!rawSchema) return datasets;

  // Extract entities from schema
  const rawEntities: Record<string, unknown>[] = [];
  if (Array.isArray(rawSchema.entities)) {
    rawSchema.entities.forEach((e) => {
      if (e && typeof e === 'object') rawEntities.push(e as Record<string, unknown>);
    });
  } else if (Array.isArray(rawSchema.tables)) {
    rawSchema.tables.forEach((e) => {
      if (e && typeof e === 'object') rawEntities.push(e as Record<string, unknown>);
    });
  }

  return datasets.map((ds) => {
    const baseName = ds.filename.replace(/\.[^/.]+$/, '').toLowerCase();
    let bestMatchEntity = '';
    let bestScore = 0;
    let matchedColumns: string[] = [];

    for (const ent of rawEntities) {
      const entName = String(ent.name || ent.entity_name || ent.id || '').toLowerCase();
      let score = 0;

      // Direct name match or partial name match
      if (entName === baseName) {
        score += 50;
      } else if (entName.includes(baseName) || baseName.includes(entName)) {
        score += 25;
      }

      // Column overlap check
      const entCols: string[] = [];
      if (Array.isArray(ent.columns)) {
        ent.columns.forEach((c) => {
          if (c && typeof c === 'object') {
            const colName = String((c as Record<string, unknown>).name || '').toLowerCase();
            if (colName) entCols.push(colName);
          } else if (typeof c === 'string') {
            entCols.push(c.toLowerCase());
          }
        });
      }

      const commonCols = ds.headers.filter((h) => entCols.includes(h.toLowerCase()));
      score += commonCols.length * 5;

      if (score > bestScore) {
        bestScore = score;
        bestMatchEntity = String(ent.name || ent.entity_name || ent.id || '');
        matchedColumns = commonCols;
      }
    }

    if (bestScore >= 20 && bestMatchEntity) {
      return {
        ...ds,
        schemaMappingHint: {
          entityName: bestMatchEntity,
          confidence: bestScore >= 50 ? 'high' : bestScore >= 30 ? 'medium' : 'low',
          matchedColumns,
        },
      };
    }

    return ds;
  });
}

// ─── 4. Build U-to-S Webhook Payload ────────────────────────────────
export function buildUtosPayload(
  schemaValidation: UtosSchemaValidation,
  datasets: UtosExtractedDataset[]
): UtosSubmissionPayload {
  if (!schemaValidation.rawSchema) {
    throw new Error('Cannot build payload without a valid consolidated schema.');
  }

  const preparedItems: UtosPreparedDatasetItem[] = datasets.map((d) => ({
    archive_filename: d.archiveFilename,
    archiveFilename: d.archiveFilename,
    relative_path: d.relativePath,
    relativePath: d.relativePath,
    filename: d.filename,
    name: d.filename,
    table_name: d.filename.replace(/\.[^/.]+$/, ''),
    format: d.format,
    headers: d.headers,
    columns: d.headers,
    record_count: d.totalRecords,
    total_records: d.totalRecords,
    column_count: d.totalColumns,
    total_columns: d.totalColumns,
    raw_content: d.rawContent, // Complete source data preserved losslessly
    content: d.rawContent,
    file_content: d.rawContent,
    parsed_data: d.parsedRows,
    data: d.parsedRows,
    schema_mapping_hint: d.schemaMappingHint
      ? {
          entity_name: d.schemaMappingHint.entityName,
          confidence: d.schemaMappingHint.confidence,
          matched_columns: d.schemaMappingHint.matchedColumns,
        }
      : undefined,
  }));

  const totalRecords = datasets.reduce((sum, d) => sum + d.totalRecords, 0);
  const uniqueArchives = new Set(datasets.map((d) => d.archiveFilename)).size;

  return {
    schema: schemaValidation.rawSchema, // Original complete schema preserved exactly
    consolidated_schema: schemaValidation.rawSchema,
    datasets: preparedItems,
    source_datasets: preparedItems,
    metadata: {
      total_archives: uniqueArchives,
      total_datasets: preparedItems.length,
      total_records: totalRecords,
      prepared_at: new Date().toISOString(),
      client_version: '2.0.0-utos',
      schema_entities_count: schemaValidation.entitiesCount,
      schema_relationships_count: schemaValidation.relationshipsCount,
    },
    summary: {
      total_archives: uniqueArchives,
      total_datasets: preparedItems.length,
      total_records: totalRecords,
    },
  };
}

function extractReturnedRecordCount(responseBody: unknown): number | undefined {
  if (!responseBody || typeof responseBody !== 'object') return undefined;
  const resp = responseBody as Record<string, unknown>;
  if (typeof resp.record_count === 'number') return resp.record_count;
  if (typeof resp.total_records === 'number') return resp.total_records;
  if (typeof resp.totalRecords === 'number') return resp.totalRecords;
  if (Array.isArray(resp.records)) return resp.records.length;
  if (Array.isArray(resp.rows)) return resp.rows.length;
  if (Array.isArray(resp.data)) return resp.data.length;
  if (resp.dataset && typeof resp.dataset === 'object') {
    const ds = resp.dataset as Record<string, unknown>;
    if (typeof ds.record_count === 'number') return ds.record_count;
    if (typeof ds.total_records === 'number') return ds.total_records;
    if (Array.isArray(ds.records)) return ds.records.length;
    if (Array.isArray(ds.rows)) return ds.rows.length;
    if (Array.isArray(ds.data)) return ds.data.length;
  }
  return undefined;
}

export function formatWebhookErrorMessage(
  status: number | undefined,
  responseBody: unknown,
  rawText: string,
  statusText?: string,
  explicitError?: string
): string {
  if (status === 404) {
    return 'Workflow webhook is not live. Publish the workflow and retry.';
  }
  const text = (explicitError || rawText || '').trim();
  const looksLikeHtml = /<(?:!doctype|html|head|body|title|h1|h2|p|div|pre)\b/i.test(text);
  if (looksLikeHtml) {
    return status !== undefined
      ? `HTTP ${status}${statusText ? ` ${statusText}` : ''}: Server returned an HTML error response.`
      : 'Server returned an HTML error response.';
  }
  let detail = explicitError;
  if (!detail && typeof responseBody === 'object' && responseBody !== null) {
    const obj = responseBody as Record<string, unknown>;
    const msg = obj.message || obj.error || obj.detail;
    detail = typeof msg === 'string' && msg.trim() ? msg.trim() : JSON.stringify(responseBody);
  }
  if (!detail) {
    detail = text || statusText || 'Webhook request failed.';
  }
  const compact = detail.replace(/\s+/g, ' ').trim();
  const clipped = compact.length > 220 ? `${compact.slice(0, 217)}...` : compact;
  return status !== undefined && !clipped.startsWith(`HTTP ${status}`) ? `HTTP ${status}: ${clipped}` : clipped;
}

// ─── 5. Submit to SNS Workbench Webhook ──────────────────────────────
export async function submitUtosPayload(
  payload: UtosSubmissionPayload,
  targetWebhookUrl: string,
  abortSignal?: AbortSignal,
  hooks?: {
    timeoutMs?: number;
    onHttpResponse?: (status: number) => void;
    onResponseBody?: (response: { status: number; rawBody: string; contentType: string; bytes: number }) => void | Promise<void>;
  }
): Promise<UtosSubmissionResult> {
  const resolvedUrl = resolveWebhookUrl(targetWebhookUrl);
  if (!resolvedUrl.trim()) {
    throw new Error('Target webhook URL is empty or unconfigured.');
  }

  // Pre-flight serialization and payload-size limit check
  const serialized = JSON.stringify(payload);
  const payloadBytes = new TextEncoder().encode(serialized).length;
  const payloadMb = payloadBytes / (1024 * 1024);

  // Safe diagnostic logging (size, counts, target endpoint - no sensitive data)
  console.log(
    `[U-to-S Webhook] Preparing submission: ${payload.datasets.length} datasets, ` +
      `${payload.metadata.total_records} records, payload size: ${payloadMb.toFixed(2)} MB (${payloadBytes} bytes)`
  );
  console.log(`[U-to-S Webhook] Target endpoint: ${targetWebhookUrl} (resolved: ${resolvedUrl})`);

  // Reject payloads above the configured transfer ceiling.
  if (payloadBytes > APP_CONFIG.maxPayloadBytes) {
    const maxPayloadMb = APP_CONFIG.maxPayloadBytes / (1024 * 1024);
    console.error(`[U-to-S Webhook] Payload size (${payloadMb.toFixed(2)} MB) exceeds the configured ${maxPayloadMb.toFixed(2)} MB limit.`);
    return {
      status: 'error',
      errorMessage: `Payload size (${payloadMb.toFixed(2)} MB) exceeds the configured ${maxPayloadMb.toFixed(2)} MB webhook transfer limit.`,
      payloadSizeBytes: payloadBytes,
      payloadSizeMb: parseFloat(payloadMb.toFixed(2)),
      submittedRecordCount: payload.metadata.total_records,
      retryable: false,
      receivedAt: new Date().toISOString(),
    };
  }

  const controller = new AbortController();
  const timeoutMs = hooks?.timeoutMs ?? APP_CONFIG.webhookTimeoutMs;
  let timedOut = false;
  let responseStatus: number | undefined;
  let responseText = '';
  let responseBodySize: number | undefined;
  let responseParseMs = 0;
  const requestStartedAt = performance.now();
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const forwardAbort = () => controller.abort();
  abortSignal?.addEventListener('abort', forwardAbort, { once: true });

  try {
    const res = await fetch(resolvedUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: serialized,
      signal: controller.signal,
    });
    responseStatus = res.status;
    hooks?.onHttpResponse?.(res.status);

    const contentType = res.headers.get('content-type') || '';
    responseText = await res.text();
    responseBodySize = new TextEncoder().encode(responseText).byteLength;
    await hooks?.onResponseBody?.({
      status: res.status,
      rawBody: responseText,
      contentType,
      bytes: responseBodySize,
    });
    let responseBody: unknown = responseText;

    if (contentType.toLowerCase().includes('application/json')) {
      const parseStartedAt = performance.now();
      try {
        responseBody = JSON.parse(responseText);
      } catch {
        responseBody = responseText;
      }
      responseParseMs = performance.now() - parseStartedAt;
    }
    console.info(`[U-to-S Webhook] HTTP ${res.status}; content-type: ${contentType || '(none)'}; body: ${responseBodySize} bytes; parse: ${responseParseMs.toFixed(1)} ms`);

    // Inspect actual response contract
    let isSuccess = res.ok;
    let errorMessage: string | undefined;
    let failedNode: string | undefined;

    if (typeof responseBody === 'object' && responseBody !== null) {
      const respObj = responseBody as Record<string, unknown>;

      failedNode =
        String(
          respObj.node ||
            respObj.failedNode ||
            respObj.failed_node ||
            respObj.lastNodeExecuted ||
            respObj.last_node ||
            respObj.errorNode ||
            respObj.error_node ||
            (respObj.errorDetails && typeof respObj.errorDetails === 'object'
              ? (respObj.errorDetails as Record<string, unknown>).node ||
                (respObj.errorDetails as Record<string, unknown>).failedNode ||
                (respObj.errorDetails as Record<string, unknown>).errorNode
              : '') ||
            (respObj.error && typeof respObj.error === 'object'
              ? (respObj.error as Record<string, unknown>).node ||
                (respObj.error as Record<string, unknown>).failedNode
              : '') ||
            ''
        ).trim() || undefined;

      // Check if response explicitly declares failure or error
      if (respObj.success === false) {
        isSuccess = false;
        errorMessage = String(respObj.error || respObj.message || 'Webhook reported execution failure.');
      } else if (respObj.error && !respObj.success) {
        isSuccess = false;
        errorMessage = String(respObj.error);
      } else if (respObj.status === 'failed' || respObj.status === 'error') {
        isSuccess = false;
        errorMessage = String(respObj.error || respObj.message || 'Webhook workflow execution failed.');
      }
    }

    const returnedCount = extractReturnedRecordCount(responseBody);

    if (!isSuccess || !res.ok) {
      const shortMessage = formatWebhookErrorMessage(res.status, responseBody, responseText, res.statusText, errorMessage);
      console.error(`[U-to-S Webhook] Request failed: ${shortMessage}`);
      return {
        status: 'error',
        httpStatus: res.status,
        failedNode,
        executionOutcome: 'failed',
        errorMessage: shortMessage,
        responseBody,
        rawResponseBody: responseText,
        responseReceived: true,
        retryable: APP_CONFIG.batchSending.retryableStatusCodes.includes(res.status),
        responseBytes: responseBodySize,
        responseParseMs,
        responseDurationMs: performance.now() - requestStartedAt,
        payloadSizeBytes: payloadBytes,
        payloadSizeMb: parseFloat(payloadMb.toFixed(2)),
        submittedRecordCount: payload.metadata.total_records,
        returnedRecordCount: returnedCount,
        receivedAt: new Date().toISOString(),
      };
    }

    // Inspect response for execution ID and downloadable result artifacts
    let executionId: string | undefined;
    const downloads: UtosResultDownload[] = [];
    let hasActualOutput = false;

    if (typeof responseBody === 'object' && responseBody !== null) {
      const respObj = responseBody as Record<string, unknown>;
      executionId =
        String(
          respObj.executionId ||
            respObj.execution_id ||
            respObj.job_id ||
            respObj.jobId ||
            respObj.id ||
            ''
        ).trim() || undefined;

      // Check if workflow returned transformation plan/response
      if (respObj.response) {
        downloads.push({
          label: 'Workflow Transformation Plan & Response',
          data: respObj.response,
          filename: 'workflow_plan_output.json',
        });
        hasActualOutput = true;
      }

      if (respObj.tables && typeof respObj.tables === 'object' && !Array.isArray(respObj.tables)) {
        downloads.push({
          label: 'Workflow Structured Dataset',
          data: respObj,
          filename: 'structured_dataset.json',
        });
        hasActualOutput = true;
      }

      // Extract result datasets or download URLs
      if (Array.isArray(respObj.files) && respObj.files.length > 0) {
        respObj.files.forEach((f, idx) => {
          if (f && typeof f === 'object') {
            const item = f as Record<string, unknown>;
            downloads.push({
              label: String(item.name || item.filename || `Dataset Artifact ${idx + 1}`),
              url: typeof item.url === 'string' ? item.url : undefined,
              data: item.data || item.content,
              filename: String(item.filename || item.name || `structured_dataset_${idx + 1}.json`),
            });
            hasActualOutput = true;
          }
        });
      } else if (typeof respObj.download_url === 'string' && respObj.download_url.trim()) {
        downloads.push({
          label: 'Download Structured Dataset',
          url: respObj.download_url,
          filename: 'structured_dataset.zip',
        });
        hasActualOutput = true;
      } else if (respObj.structured_dataset || respObj.dataset || (respObj.result && typeof respObj.result === 'object')) {
        downloads.push({
          label: 'Structured Dataset JSON',
          data: respObj.structured_dataset || respObj.dataset || respObj.result,
          filename: 'structured_dataset.json',
        });
        hasActualOutput = true;
      } else if (respObj.output || respObj.mapping_plan || respObj.status === 'completed' || respObj.success === true) {
        downloads.push({
          label: 'Workflow Execution Result',
          data: respObj,
          filename: 'workflow_result.json',
        });
        hasActualOutput = true;
      }
    }

    if (!hasActualOutput) {
      console.warn(
        `[U-to-S Webhook] Workflow accepted (HTTP ${res.status}), but no structured dataset files or outputs were returned.`
      );
      return {
        status: 'warning',
        httpStatus: res.status,
        executionId,
        isAcceptedWithoutOutput: true,
        executionOutcome: 'accepted_no_output',
        errorMessage: 'Workflow accepted, but final result has not been received.',
        responseBody,
        rawResponseBody: responseText,
        responseReceived: true,
        retryable: false,
        responseBytes: responseBodySize,
        responseParseMs,
        responseDurationMs: performance.now() - requestStartedAt,
        resultDownloads: downloads,
        payloadSizeBytes: payloadBytes,
        payloadSizeMb: parseFloat(payloadMb.toFixed(2)),
        submittedRecordCount: payload.metadata.total_records,
        returnedRecordCount: returnedCount,
        receivedAt: new Date().toISOString(),
      };
    }

    console.log(
      `[U-to-S Webhook] Submission confirmed with output: HTTP ${res.status}, executionId: ${executionId || 'none'}`
    );

    return {
      status: 'success',
      httpStatus: res.status,
      executionId,
      executionOutcome: 'completed_with_output',
      responseBody,
      rawResponseBody: responseText,
      responseReceived: true,
      retryable: false,
      responseBytes: responseBodySize,
      responseParseMs,
      responseDurationMs: performance.now() - requestStartedAt,
      resultDownloads: downloads,
      payloadSizeBytes: payloadBytes,
      payloadSizeMb: parseFloat(payloadMb.toFixed(2)),
      submittedRecordCount: payload.metadata.total_records,
      returnedRecordCount: returnedCount,
      receivedAt: new Date().toISOString(),
    };
  } catch (err) {
    const retryableStatus =
      responseStatus !== undefined &&
      APP_CONFIG.batchSending.retryableStatusCodes.includes(responseStatus);
    if (err instanceof DOMException && err.name === 'AbortError') {
      const userCancelled = Boolean(abortSignal?.aborted && !timedOut);
      console.warn(`[U-to-S Webhook] Request timed out or was interrupted.`);
      return {
        status: 'error',
        isTimeout: timedOut,
        httpStatus: responseStatus,
        responseReceived: responseStatus !== undefined,
        rawResponseBody: responseText,
        retryable: !userCancelled && (retryableStatus || timedOut || responseStatus === undefined),
        cancelled: userCancelled,
        executionOutcome: timedOut ? 'timeout' : 'error',
        errorMessage: timedOut
          ? `Request timed out after ${timeoutMs / 1000}s. The server may still be processing the workflow.`
          : userCancelled
          ? 'Request was cancelled. The server may still be processing the workflow.'
          : 'Interrupted before a response.',
        payloadSizeBytes: payloadBytes,
        payloadSizeMb: parseFloat(payloadMb.toFixed(2)),
        submittedRecordCount: payload.metadata.total_records,
        receivedAt: new Date().toISOString(),
        responseDurationMs: performance.now() - requestStartedAt,
      };
    }
    console.error(`[U-to-S Webhook] Network error:`, err);
    return {
      status: 'error',
      executionOutcome: 'error',
      errorMessage: err instanceof Error ? err.message : 'Network error communicating with U-to-S webhook.',
      httpStatus: responseStatus,
      responseReceived: responseStatus !== undefined,
      rawResponseBody: responseText,
      retryable: retryableStatus || responseStatus === undefined,
      responseBytes: responseBodySize,
      responseParseMs,
      payloadSizeBytes: payloadBytes,
      payloadSizeMb: parseFloat(payloadMb.toFixed(2)),
      submittedRecordCount: payload.metadata.total_records,
      receivedAt: new Date().toISOString(),
      responseDurationMs: performance.now() - requestStartedAt,
    };
  } finally {
    clearTimeout(timeoutId);
    abortSignal?.removeEventListener('abort', forwardAbort);
  }
}

// ─── 6. Intelligent Batch Processing Engine ─────────────────────────

export function planBatches(
  datasets: UtosExtractedDataset[],
  rawSchema: Record<string, unknown> | null,
  targetBatchSize = APP_CONFIG.batchSize
): UtosBatch[] {
  const batches: UtosBatch[] = [];
  let batchIndex = 0;

  // Extract known foreign key / parent-child relationships from schema
  const relationships: Array<{ parentEntity: string; parentCol: string; childEntity: string; childCol: string }> = [];
  if (rawSchema && Array.isArray(rawSchema.relationships)) {
    rawSchema.relationships.forEach((rel) => {
      if (rel && typeof rel === 'object') {
        const r = rel as Record<string, unknown>;
        const parentEntity = String(r.target_entity || r.source_entity || '').toLowerCase();
        const parentCol = String(r.target_column || r.source_column || '').toLowerCase();
        const childEntity = String(r.source_entity || r.target_entity || '').toLowerCase();
        const childCol = String(r.source_column || r.target_column || '').toLowerCase();
        if (parentEntity && parentCol && childEntity && childCol) {
          relationships.push({ parentEntity, parentCol, childEntity, childCol });
        }
      }
    });
  }

  for (let dsIdx = 0; dsIdx < datasets.length; dsIdx++) {
    const ds = datasets[dsIdx];
    const sourceRows = ds.parsedRows || [];
    const sourceTableName = ds.filename;
    const targetEntityName = ds.schemaMappingHint?.entityName || ds.filename.replace(/\.[^/.]+$/, '');

    // Identify candidate grouping/parent key in this table to prevent arbitrary splitting
    let groupKey = '';
    const lowerHeaders = ds.headers.map((h) => h.toLowerCase());

    const matchingRel = relationships.find(
      (r) => r.childEntity === targetEntityName.toLowerCase() || r.parentEntity === targetEntityName.toLowerCase()
    );
    if (matchingRel) {
      const colIdx = lowerHeaders.findIndex((h) => h === matchingRel.childCol || h === matchingRel.parentCol);
      if (colIdx >= 0) groupKey = ds.headers[colIdx];
    }

    if (!groupKey) {
      const idCol = ds.headers.find((h) => /(?:^id$|_id$|id$|code$)/i.test(h));
      if (idCol) groupKey = idCol;
    }

    if (sourceRows.length === 0) {
      batchIndex++;
      const batchId = `batch-${batchIndex}`;
      batches.push({
        id: batchId,
        batchId,
        batchIndex,
        totalBatches: 0,
        sourceTableName,
        targetEntityName,
        recordStart: 0,
        recordEnd: 0,
        totalRecordsInBatch: 0,
        status: 'pending',
        records: [],
        unresolvedCount: 0,
        inferredCount: 0,
        validationIssues: [],
      });
      continue;
    }

    let currentBatchRows: Record<string, unknown>[] = [];
    let startCursor = 0;
    let localBatchNum = 1;

    if (groupKey && sourceRows.length > targetBatchSize) {
      let i = 0;
      while (i < sourceRows.length) {
        const groupVal = sourceRows[i][groupKey];
        const group: Record<string, unknown>[] = [];

        while (i < sourceRows.length && (group.length === 0 || sourceRows[i][groupKey] === groupVal)) {
          group.push(sourceRows[i]);
          i++;
        }

        if (currentBatchRows.length > 0 && currentBatchRows.length + group.length > targetBatchSize) {
          batchIndex++;
          const batchId = `batch-${batchIndex}`;
          batches.push({
            id: batchId,
            batchId,
            batchIndex,
            totalBatches: 0,
            sourceTableName,
            targetEntityName,
            recordStart: startCursor,
            recordEnd: startCursor + currentBatchRows.length,
            totalRecordsInBatch: currentBatchRows.length,
            status: 'pending',
            records: currentBatchRows,
            unresolvedCount: 0,
            inferredCount: 0,
            validationIssues: [],
          });
          startCursor += currentBatchRows.length;
          localBatchNum++;
          currentBatchRows = [];
        }

        currentBatchRows.push(...group);
      }
    } else {
      for (let i = 0; i < sourceRows.length; i += targetBatchSize) {
        const slice = sourceRows.slice(i, i + targetBatchSize);
        batchIndex++;
        const batchId = `batch-${batchIndex}`;
        batches.push({
          id: batchId,
          batchId,
          batchIndex,
          totalBatches: 0,
          sourceTableName,
          targetEntityName,
          recordStart: i,
          recordEnd: i + slice.length,
          totalRecordsInBatch: slice.length,
          status: 'pending',
          records: slice,
          unresolvedCount: 0,
          inferredCount: 0,
          validationIssues: [],
        });
        localBatchNum++;
      }
      currentBatchRows = [];
    }

    if (currentBatchRows.length > 0) {
      batchIndex++;
      const batchId = `batch-${batchIndex}`;
      batches.push({
        id: batchId,
        batchId,
        batchIndex,
        totalBatches: 0,
        sourceTableName,
        targetEntityName,
        recordStart: startCursor,
        recordEnd: startCursor + currentBatchRows.length,
        totalRecordsInBatch: currentBatchRows.length,
        status: 'pending',
        records: currentBatchRows,
        unresolvedCount: 0,
        inferredCount: 0,
        validationIssues: [],
      });
    }
  }

  batches.forEach((b) => {
    b.totalBatches = batches.length;
  });

  return batches;
}

// ─── 7. Build Batch Webhook Payload ──────────────────────────────────

export function buildBatchUtosPayload(
  schemaValidation: UtosSchemaValidation,
  batch: UtosBatch,
  runId: string
): UtosSubmissionPayload {
  if (!schemaValidation.rawSchema) {
    throw new Error('Cannot build payload without a valid consolidated schema.');
  }

  // All actual source records in this batch are included in the webhook request.
  const allBatchRows = batch.records;

  const datasetItem: UtosPreparedDatasetItem = {
    archive_filename: batch.sourceTableName,
    archiveFilename: batch.sourceTableName,
    relative_path: batch.sourceTableName,
    relativePath: batch.sourceTableName,
    filename: batch.sourceTableName,
    name: batch.sourceTableName,
    table_name: batch.targetEntityName,
    format: 'csv',
    headers: allBatchRows.length > 0 ? Object.keys(allBatchRows[0]) : [],
    columns: allBatchRows.length > 0 ? Object.keys(allBatchRows[0]) : [],
    record_count: allBatchRows.length,
    total_records: allBatchRows.length,
    column_count: allBatchRows.length > 0 ? Object.keys(allBatchRows[0]).length : 0,
    total_columns: allBatchRows.length > 0 ? Object.keys(allBatchRows[0]).length : 0,
    rows: allBatchRows,
    schema_mapping_hint: {
      entity_name: batch.targetEntityName,
      confidence: 'high',
      matched_columns: allBatchRows.length > 0 ? Object.keys(allBatchRows[0]) : [],
    },
  };

  return {
    consolidated_schema: schemaValidation.rawSchema,
    datasets: [datasetItem],
    run_id: runId,
    dataset_name: batch.targetEntityName,
    batch_index: batch.batchIndex,
    total_batches: batch.totalBatches,
    is_last: batch.batchIndex === batch.totalBatches,
    metadata: {
      total_archives: 1,
      total_datasets: 1,
      total_records: allBatchRows.length,
      prepared_at: new Date().toISOString(),
      client_version: '2.0.0-utos',
      schema_entities_count: schemaValidation.entitiesCount,
      schema_relationships_count: schemaValidation.relationshipsCount,
    },
    summary: {
      total_archives: 1,
      total_datasets: 1,
      total_records: allBatchRows.length,
    },
  };
}

// ─── 8. Logical Null Handling and Validation ─────────────────────────

export function transformAndValidateBatch(
  batch: UtosBatch,
  rawSchema: Record<string, unknown> | null,
  referenceLookup?: Map<string, Set<unknown>>
): {
  records: Record<string, unknown>[];
  unresolvedCount: number;
  inferredCount: number;
  validationIssues: string[];
} {
  const issues: string[] = [];
  let unresolvedCount = 0;
  let inferredCount = 0;

  let targetColumns: Array<{
    name: string;
    type?: string;
    is_primary_key?: boolean;
    is_foreign_key?: boolean;
    required?: boolean;
  }> = [];

  if (rawSchema) {
    const rawEntities = Array.isArray(rawSchema.entities)
      ? rawSchema.entities
      : Array.isArray(rawSchema.tables)
        ? rawSchema.tables
        : [];
    const ent = rawEntities.find((e) => {
      if (!e || typeof e !== 'object') return false;
      const name = String((e as Record<string, unknown>).name || (e as Record<string, unknown>).table_name || '');
      return name.toLowerCase() === batch.targetEntityName.toLowerCase();
    }) as Record<string, unknown> | undefined;

    if (ent && Array.isArray(ent.columns)) {
      targetColumns = ent.columns.map((c) => {
        if (typeof c === 'string') return { name: c };
        const col = c as Record<string, unknown>;
        return {
          name: String(col.name || col.column_name || ''),
          type: String(col.data_type || col.type || 'string').toLowerCase(),
          is_primary_key: Boolean(col.is_primary_key || col.primary_key),
          is_foreign_key: Boolean(col.is_foreign_key || col.foreign_key),
          required: Boolean(col.required || col.not_null || col.is_primary_key),
        };
      });
    }
  }

  const seenPks = new Set<unknown>();

  const transformedRecords = batch.records.map((rawRow, rowIdx) => {
    const row: Record<string, unknown> = {};

    if (targetColumns.length > 0) {
      for (const colDef of targetColumns) {
        const colName = colDef.name;
        const matchingKey = Object.keys(rawRow).find((k) => k.toLowerCase() === colName.toLowerCase());
        let val = matchingKey !== undefined ? rawRow[matchingKey] : undefined;

        if (val === undefined || val === null || String(val).trim() === '' || String(val).toLowerCase() === 'null') {
          let derivedVal: unknown = undefined;

          // Inference 1: Full name concatenation
          if (colName.toLowerCase() === 'full_name' || colName.toLowerCase() === 'name') {
            const first = rawRow.first_name || rawRow.firstname || rawRow.fname;
            const last = rawRow.last_name || rawRow.lastname || rawRow.lname;
            if (first && last) {
              derivedVal = `${first} ${last}`.trim();
            }
          }
          // Inference 2: Total calculation
          else if (/^(total|total_price|total_amount|amount)$/i.test(colName)) {
            const qty = Number(rawRow.quantity || rawRow.qty || rawRow.order_item_quantity);
            const price = Number(rawRow.unit_price || rawRow.price || rawRow.item_price);
            if (!isNaN(qty) && !isNaN(price) && qty > 0 && price > 0) {
              derivedVal = Number((qty * price).toFixed(2));
            }
          }
          // Inference 3: Year extraction
          else if (/year/i.test(colName)) {
            const dt = String(rawRow.date || rawRow.created_at || rawRow.order_date || '');
            const match = dt.match(/\b(19\d\d|20\d\d)\b/);
            if (match) derivedVal = Number(match[1]);
          }

          if (derivedVal !== undefined) {
            val = derivedVal;
            inferredCount++;
          } else {
            val = null;
            unresolvedCount++;
          }
        }

        if (val !== null && val !== undefined) {
          if (colDef.type?.includes('int')) {
            const parsed = parseInt(String(val).replace(/,/g, ''), 10);
            if (!isNaN(parsed)) val = parsed;
            else issues.push(`Row ${rowIdx + 1}: Column "${colName}" expected integer, got "${val}"`);
          } else if (colDef.type?.includes('float') || colDef.type?.includes('num') || colDef.type?.includes('dec')) {
            const parsed = parseFloat(String(val).replace(/,/g, ''));
            if (!isNaN(parsed)) val = parsed;
            else issues.push(`Row ${rowIdx + 1}: Column "${colName}" expected numeric, got "${val}"`);
          } else if (colDef.type?.includes('bool')) {
            val = /^(true|1|yes|t)$/i.test(String(val).trim());
          }
        }

        if (colDef.is_primary_key && val !== null && val !== undefined) {
          if (seenPks.has(val)) {
            issues.push(`Duplicate primary key "${val}" for entity "${batch.targetEntityName}" at row ${rowIdx + 1}`);
          } else {
            seenPks.add(val);
          }
        }

        if (colDef.is_foreign_key && val !== null && val !== undefined && referenceLookup) {
          const refSet = referenceLookup.get(colName.toLowerCase());
          if (refSet && !refSet.has(val)) {
            issues.push(`Referential integrity: FK "${val}" on "${colName}" not found in parent reference records`);
          }
        }

        row[colName] = val;
      }
    } else {
      for (const [k, v] of Object.entries(rawRow)) {
        if (v === undefined || v === null || String(v).trim() === '' || String(v).toLowerCase() === 'null') {
          row[k] = null;
          unresolvedCount++;
        } else {
          row[k] = v;
        }
      }
    }

    return row;
  });

  return {
    records: transformedRecords,
    unresolvedCount,
    inferredCount,
    validationIssues: issues.slice(0, 100),
  };
}

// ─── 9. Results Consolidation ───────────────────────────────────────

export function consolidateBatches(
  batches: UtosBatch[],
  _rawSchema: Record<string, unknown> | null
): UtosConsolidatedResult {
  const tablesData: Record<string, Record<string, unknown>[]> = {};
  const entitySummaries: Record<string, UtosEntityValidationSummary> = {};
  let totalTargetRecords = 0;
  let totalUnresolvedNulls = 0;
  let totalInferredValues = 0;
  let duplicateKeysCount = 0;
  let referentialViolations = 0;
  let typeErrors = 0;

  batches.forEach((b) => {
    if (b.status !== 'completed') return;

    const tableName = b.targetEntityName;
    if (!tablesData[tableName]) {
      tablesData[tableName] = [];
      entitySummaries[tableName] = {
        entityName: tableName,
        recordCount: 0,
        unresolvedNulls: 0,
        inferredValues: 0,
        issues: [],
      };
    }

    tablesData[tableName].push(...b.records);
    entitySummaries[tableName].recordCount += b.records.length;
    entitySummaries[tableName].unresolvedNulls += b.unresolvedCount;
    entitySummaries[tableName].inferredValues += b.inferredCount;
    entitySummaries[tableName].issues.push(...b.validationIssues);

    totalTargetRecords += b.records.length;
    totalUnresolvedNulls += b.unresolvedCount;
    totalInferredValues += b.inferredCount;

    b.validationIssues.forEach((issue) => {
      if (issue.includes('Duplicate primary key')) duplicateKeysCount++;
      else if (issue.includes('Referential integrity')) referentialViolations++;
      else if (issue.includes('expected')) typeErrors++;
    });
  });

  const completedBatches = batches.filter((b) => b.status === 'completed').length;
  const failedBatches = batches.filter((b) => b.status === 'failed').length;

  let overallStatus: 'idle' | 'processing' | 'completed' | 'failed' | 'partial' = 'completed';
  if (failedBatches > 0 && completedBatches > 0) overallStatus = 'partial';
  else if (failedBatches > 0 && completedBatches === 0) overallStatus = 'failed';
  else if (completedBatches < batches.length) overallStatus = 'processing';

  const validationReport: UtosValidationReport = {
    totalRecordsProcessed: totalTargetRecords,
    totalValidRecords: totalTargetRecords - totalUnresolvedNulls,
    totalUnresolvedNulls,
    totalInferredValues,
    duplicateKeysCount,
    referentialIntegrityViolations: referentialViolations,
    typeErrorsCount: typeErrors,
    entityReports: Object.values(entitySummaries),
  };

  const totalSource = batches.reduce((sum, b) => sum + b.totalRecordsInBatch, 0);
  const jobId = `utos-job-${Date.now()}`;
  return {
    jobId,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: overallStatus,
    totalBatches: batches.length,
    completedBatches,
    failedBatches,
    totalSourceRecords: totalSource,
    totalTargetRecords,
    submittedRecordCount: totalSource,
    returnedRecordCount: totalTargetRecords,
    batches,
    tablesData,
    validationReport,
  };
}

// ─── 10. Persistence & Checkpoint Storage ───────────────────────────

const UTOS_STORAGE_PREFIX = 'utos_job_';
let memoryCachedJob: UtosConsolidatedResult | null = null;

export function getInMemoryUtosJob(): UtosConsolidatedResult | null {
  return memoryCachedJob;
}

export function setInMemoryUtosJob(job: UtosConsolidatedResult | null): void {
  memoryCachedJob = job;
}

export function clearUtosJob(): void {
  try {
    const activeJobId = localStorage.getItem('utos_active_job_id');
    if (activeJobId) localStorage.removeItem(`${UTOS_STORAGE_PREFIX}${activeJobId}`);
    localStorage.removeItem('utos_active_job_id');
  } catch {
    // Storage may be disabled; memory state still clears.
  }
  memoryCachedJob = null;
}

export function persistUtosJob(job: UtosConsolidatedResult): void {
  memoryCachedJob = job;
  try {
    localStorage.setItem(`${UTOS_STORAGE_PREFIX}${job.jobId}`, JSON.stringify(job));
    localStorage.setItem('utos_active_job_id', job.jobId);
  } catch (err) {
    // When large batch datasets (e.g. 50,000 records) exceed localStorage quota (~5MB),
    // retain lightweight checkpoint with schema summaries in localStorage while preserving
    // the 100% full record set in active memory.
    try {
      const lightweightJob: UtosConsolidatedResult = {
        ...job,
        tablesData: Object.fromEntries(
          Object.entries(job.tablesData).map(([tbl, rows]) => [tbl, rows.slice(0, 500)])
        ),
      };
      localStorage.setItem(`${UTOS_STORAGE_PREFIX}${job.jobId}`, JSON.stringify(lightweightJob));
      localStorage.setItem('utos_active_job_id', job.jobId);
    } catch {
      // Ignored
    }
    console.warn('Storage quota reached; complete dataset preserved in memory cache', err);
  }
}

export function loadUtosJob(jobId?: string): UtosConsolidatedResult | null {
  if (memoryCachedJob) {
    if (!jobId || memoryCachedJob.jobId === jobId) {
      return memoryCachedJob;
    }
  }
  try {
    const id = jobId || localStorage.getItem('utos_active_job_id');
    if (!id) return null;
    const raw = localStorage.getItem(`${UTOS_STORAGE_PREFIX}${id}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UtosConsolidatedResult;
    if (!memoryCachedJob) {
      memoryCachedJob = parsed;
    }
    return parsed;
  } catch {
    return null;
  }
}

// ─── 11. CSV & ZIP Export Downloads ──────────────────────────────────

export function downloadTableCsv(tableName: string, records: Record<string, unknown>[]): void {
  const csv = Papa.unparse(records);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${tableName}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export async function downloadConsolidatedZip(job: UtosConsolidatedResult): Promise<void> {
  const zip = new JSZip();
  const folder = zip.folder(`consolidated_datasets_${job.jobId}`);

  for (const [tableName, records] of Object.entries(job.tablesData)) {
    const csv = Papa.unparse(records);
    folder?.file(`${tableName}.csv`, csv);
  }

  folder?.file('validation_summary.json', JSON.stringify(job.validationReport, null, 2));

  const summaryText = [
    `Consolidated Dataset Generation Report - Job ID: ${job.jobId}`,
    `Generated At: ${new Date().toISOString()}`,
    `Status: ${job.status}`,
    `Total Batches Processed: ${job.completedBatches}/${job.totalBatches}`,
    `Total Records: ${job.totalTargetRecords}`,
    `Total Inferred Values: ${job.validationReport.totalInferredValues}`,
    `Total Unresolved Nulls: ${job.validationReport.totalUnresolvedNulls}`,
    `Duplicate Keys Detected: ${job.validationReport.duplicateKeysCount}`,
    `Referential Integrity Violations: ${job.validationReport.referentialIntegrityViolations}`,
    '',
    'Tables in this archive:',
    ...Object.entries(job.tablesData).map(([t, recs]) => `- ${t}: ${recs.length} records`),
  ].join('\n');
  folder?.file('README_SUMMARY.txt', summaryText);

  const zipBlob = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(zipBlob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `structured_datasets_${job.jobId}.zip`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

