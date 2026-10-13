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
  MAX_ARCHIVE_SIZE,
  MAX_EXTRACTED_SIZE,
  MAX_EXTRACTED_FILES,
  MAX_COMPRESSION_RATIO,
  resolveWebhookUrl,
  WEBHOOK_TIMEOUT_MS,
} from '../config';

// ─── Utility: Decode Uint8Array to string with BOM handling ─────────
function decodeText(content: Uint8Array): string {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let text = decoder.decode(content);
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  return text;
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

// ─── 2. Extract and Prepare Datasets from ZIP ────────────────────────
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]; // PK\x03\x04

export async function isZipArchive(file: File): Promise<boolean> {
  if (file.size < 4) return false;
  const header = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  return ZIP_MAGIC.every((b, i) => header[i] === b);
}

export async function extractAndPrepareZip(
  file: File,
  onProgress?: (msg: string) => void,
  abortSignal?: AbortSignal
): Promise<{
  datasets: UtosExtractedDataset[];
  skippedOrFailed: UtosSkippedOrFailedFile[];
}> {
  if (file.size > MAX_ARCHIVE_SIZE) {
    throw new Error(
      `Archive "${file.name}" exceeds the maximum allowed size limit of ${(MAX_ARCHIVE_SIZE / 1024 / 1024).toFixed(0)} MB.`
    );
  }

  if (!(await isZipArchive(file))) {
    throw new Error(
      `"${file.name}" is not a valid ZIP file. Header does not match PK zip signature.`
    );
  }

  onProgress?.(`Reading ZIP archive "${file.name}"…`);

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(file);
  } catch (err) {
    throw new Error(
      `Failed to decompress "${file.name}": ${err instanceof Error ? err.message : 'Corrupted or encrypted ZIP archive.'}`
    );
  }

  const entries = Object.entries(zip.files);
  if (entries.length === 0) {
    throw new Error(`Archive "${file.name}" is empty.`);
  }

  const datasets: UtosExtractedDataset[] = [];
  const skippedOrFailed: UtosSkippedOrFailedFile[] = [];
  let totalExtractedBytes = 0;
  let fileCount = 0;

  for (const [path, entry] of entries) {
    if (abortSignal?.aborted) {
      throw new Error('Extraction cancelled by user.');
    }

    if (entry.dir) continue;

    // Skip macOS metadata and hidden system files
    if (path.startsWith('__MACOSX/') || path.includes('/._') || path.startsWith('._') || path.endsWith('.DS_Store')) {
      continue;
    }

    const filename = path.split('/').pop() || path;
    const ext = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : '';

    fileCount++;
    if (fileCount > MAX_EXTRACTED_FILES) {
      throw new Error(
        `Archive "${file.name}" contains more than ${MAX_EXTRACTED_FILES} files. Extraction halted for safety.`
      );
    }

    onProgress?.(`Extracting ${filename}…`);

    let contentBytes: Uint8Array;
    try {
      contentBytes = await entry.async('uint8array');
    } catch {
      skippedOrFailed.push({
        path,
        archive: file.name,
        reason: 'Failed to decompress file entry from archive',
      });
      continue;
    }

    totalExtractedBytes += contentBytes.byteLength;
    if (totalExtractedBytes > MAX_EXTRACTED_SIZE) {
      throw new Error(
        `Total extracted content exceeds the ${(MAX_EXTRACTED_SIZE / 1024 / 1024).toFixed(0)} MB safety limit.`
      );
    }

    if (file.size > 0 && contentBytes.byteLength / file.size > MAX_COMPRESSION_RATIO) {
      throw new Error(
        `Suspicious compression ratio on "${path}". Potential ZIP bomb detected.`
      );
    }

    const textContent = decodeText(contentBytes);
    const uniqueId = `utos-${file.name}-${path}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

    // Parse according to detected file format
    if (ext === 'csv' || ext === 'tsv' || ext === 'txt') {
      try {
        const delimiter = ext === 'tsv' ? '\t' : undefined;
        const parsed = Papa.parse(textContent, {
          delimiter,
          header: true,
          skipEmptyLines: false, // MANDATORY: preserve empty rows/values
          dynamicTyping: false,  // preserve raw values losslessly
        });

        const headers = parsed.meta.fields || [];
        const rows = (parsed.data as Record<string, unknown>[]) || [];

        datasets.push({
          id: uniqueId,
          archiveFilename: file.name,
          relativePath: path,
          filename,
          format: ext === 'tsv' ? 'tsv' : ext === 'txt' ? 'txt' : 'csv',
          headers,
          totalRecords: rows.length,
          totalColumns: headers.length,
          rawContent: textContent,
          parsedRows: rows,
          parseStatus: parsed.errors && parsed.errors.length > 0 ? 'warning' : 'valid',
          errorMessage:
            parsed.errors && parsed.errors.length > 0
              ? parsed.errors.map((e) => e.message).slice(0, 3).join('; ')
              : undefined,
        });
      } catch (parseErr) {
        skippedOrFailed.push({
          path,
          archive: file.name,
          reason: `CSV parsing failed: ${parseErr instanceof Error ? parseErr.message : 'Unknown error'}`,
        });
      }
    } else if (ext === 'json') {
      try {
        const parsedJson = JSON.parse(textContent);
        let rowCount = 0;
        let headers: string[] = [];
        let rows: Record<string, unknown>[] | undefined;

        if (Array.isArray(parsedJson)) {
          rowCount = parsedJson.length;
          if (rowCount > 0 && typeof parsedJson[0] === 'object' && parsedJson[0] !== null) {
            headers = Object.keys(parsedJson[0]);
            rows = parsedJson as Record<string, unknown>[];
          }
        } else if (typeof parsedJson === 'object' && parsedJson !== null) {
          headers = Object.keys(parsedJson);
          rowCount = 1;
        }

        datasets.push({
          id: uniqueId,
          archiveFilename: file.name,
          relativePath: path,
          filename,
          format: 'json',
          headers,
          totalRecords: rowCount,
          totalColumns: headers.length,
          rawContent: textContent,
          parsedRows: rows,
          parseStatus: 'valid',
        });
      } catch (jsonErr) {
        skippedOrFailed.push({
          path,
          archive: file.name,
          reason: `JSON parsing failed: ${jsonErr instanceof Error ? jsonErr.message : 'Malformed JSON'}`,
        });
      }
    } else if (ext === 'sql') {
      // SQL dump file: count statement lines and preserve complete content
      const lines = textContent.split('\n');
      datasets.push({
        id: uniqueId,
        archiveFilename: file.name,
        relativePath: path,
        filename,
        format: 'sql',
        headers: ['sql_statement'],
        totalRecords: lines.length,
        totalColumns: 1,
        rawContent: textContent,
        parseStatus: 'valid',
      });
    } else {
      skippedOrFailed.push({
        path,
        archive: file.name,
        reason: `Unsupported file extension ".${ext}". Supported formats: CSV, TSV, JSON, SQL, TXT.`,
      });
    }
  }

  return { datasets, skippedOrFailed };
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

// ─── 5. Submit to SNS Workbench Webhook ──────────────────────────────
export async function submitUtosPayload(
  payload: UtosSubmissionPayload,
  targetWebhookUrl: string,
  abortSignal?: AbortSignal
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

  // Max payload limit check (100 MB generous limit to support full 50,000 records)
  if (payloadBytes > 100 * 1024 * 1024) {
    console.error(`[U-to-S Webhook] Payload size (${payloadMb.toFixed(2)} MB) exceeds 100 MB limit.`);
    return {
      status: 'error',
      errorMessage: `Payload size (${payloadMb.toFixed(2)} MB) exceeds the 100 MB webhook transfer limit.`,
      payloadSizeBytes: payloadBytes,
      payloadSizeMb: parseFloat(payloadMb.toFixed(2)),
      submittedRecordCount: payload.metadata.total_records,
      receivedAt: new Date().toISOString(),
    };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, WEBHOOK_TIMEOUT_MS);

  if (abortSignal) {
    abortSignal.addEventListener('abort', () => controller.abort());
  }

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

    clearTimeout(timeoutId);

    const contentType = res.headers.get('content-type') || '';
    let responseBody: unknown = null;

    if (contentType.includes('application/json')) {
      try {
        responseBody = await res.json();
      } catch {
        responseBody = await res.text();
      }
    } else {
      responseBody = await res.text();
    }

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
      const errDetail =
        errorMessage ||
        (typeof responseBody === 'object' && responseBody !== null
          ? JSON.stringify(responseBody)
          : String(responseBody || res.statusText));
      console.error(`[U-to-S Webhook] Request failed: HTTP ${res.status}: ${errDetail}`);
      return {
        status: 'error',
        httpStatus: res.status,
        failedNode,
        executionOutcome: 'failed',
        errorMessage: `HTTP ${res.status}: ${errDetail}`,
        responseBody,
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
        let parsedResp: unknown = respObj.response;
        if (typeof parsedResp === 'string') {
          try {
            parsedResp = JSON.parse(
              parsedResp.replace(/```(?:json)?\s*/g, '').replace(/```\s*$/g, '').trim()
            );
          } catch {
            // Keep as string
          }
        }
        downloads.push({
          label: 'Workflow Transformation Plan & Response',
          data: parsedResp,
          filename: 'workflow_plan_output.json',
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
      resultDownloads: downloads,
      payloadSizeBytes: payloadBytes,
      payloadSizeMb: parseFloat(payloadMb.toFixed(2)),
      submittedRecordCount: payload.metadata.total_records,
      returnedRecordCount: returnedCount,
      receivedAt: new Date().toISOString(),
    };
  } catch (err) {
    clearTimeout(timeoutId);
    if (err instanceof DOMException && err.name === 'AbortError') {
      console.warn(`[U-to-S Webhook] Request timed out or was cancelled.`);
      return {
        status: 'error',
        isTimeout: true,
        executionOutcome: 'timeout',
        errorMessage: `Request timed out or was cancelled after ${WEBHOOK_TIMEOUT_MS / 1000}s. The server may still be processing the workflow.`,
        payloadSizeBytes: payloadBytes,
        payloadSizeMb: parseFloat(payloadMb.toFixed(2)),
        submittedRecordCount: payload.metadata.total_records,
        receivedAt: new Date().toISOString(),
      };
    }
    console.error(`[U-to-S Webhook] Network error:`, err);
    return {
      status: 'error',
      executionOutcome: 'error',
      errorMessage: err instanceof Error ? err.message : 'Network error communicating with U-to-S webhook.',
      payloadSizeBytes: payloadBytes,
      payloadSizeMb: parseFloat(payloadMb.toFixed(2)),
      submittedRecordCount: payload.metadata.total_records,
      receivedAt: new Date().toISOString(),
    };
  }
}

// ─── 6. Intelligent Batch Processing Engine ─────────────────────────

export function planBatches(
  datasets: UtosExtractedDataset[],
  rawSchema: Record<string, unknown> | null,
  targetBatchSize = 50000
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
      batches.push({
        id: `batch-${dsIdx + 1}-1`,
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
          batches.push({
            id: `batch-${dsIdx + 1}-${localBatchNum}`,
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
        batches.push({
          id: `batch-${dsIdx + 1}-${localBatchNum}`,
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
      batches.push({
        id: `batch-${dsIdx + 1}-${localBatchNum}`,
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
  batch: UtosBatch
): UtosSubmissionPayload {
  if (!schemaValidation.rawSchema) {
    throw new Error('Cannot build payload without a valid consolidated schema.');
  }

  // All actual source records in this batch (up to 50,000) are included in the webhook request.
  // 100-row slicing is strictly restricted to UI previews, never in the outgoing payload.
  const allBatchRows = batch.records;
  const fullCsvContent = Papa.unparse(allBatchRows);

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
    raw_content: fullCsvContent,
    content: fullCsvContent,
    file_content: fullCsvContent,
    parsed_data: allBatchRows,
    data: allBatchRows,
    rows: allBatchRows,
    schema_mapping_hint: {
      entity_name: batch.targetEntityName,
      confidence: 'high',
      matched_columns: allBatchRows.length > 0 ? Object.keys(allBatchRows[0]) : [],
    },
  };

  return {
    schema: schemaValidation.rawSchema,
    consolidated_schema: schemaValidation.rawSchema,
    datasets: [datasetItem],
    source_datasets: [datasetItem],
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
    issues: issues.slice(0, 100),
  };
}

// ─── 9. Results Consolidation ───────────────────────────────────────

export function consolidateBatches(
  batches: UtosBatch[],
  rawSchema: Record<string, unknown> | null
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

