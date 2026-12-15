import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import type { SkippedFileInfo, TableInfo } from '../types';
import type { UtosExtractedDataset, UtosSkippedOrFailedFile } from '../types/utos';
import {
  DATASET_FILE_EXTENSIONS,
  MAX_ARCHIVE_SIZE,
  MAX_COMPRESSION_RATIO,
  MAX_EXTRACTED_FILES,
  MAX_EXTRACTED_SIZE,
  MAX_NESTING_DEPTH,
} from '../config';
import {
  buildTableInfoFromRecords,
  decodeTextContent,
  parseDelimitedContent,
  stripParsedExtraFromRows,
} from './csvParser';

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]; // PK\x03\x04

export type DatasetFileFormat = UtosExtractedDataset['format'];

export interface ParsedDatasetItem {
  id: string;
  datasetName: string;
  archiveFilename: string;
  relativePath: string;
  filename: string;
  format: DatasetFileFormat;
  headers: string[];
  totalRecords: number;
  totalColumns: number;
  rawContent: string;
  parsedRows: Record<string, unknown>[];
  parseStatus: 'valid' | 'warning' | 'error';
  errorMessage?: string;
  tableInfo: TableInfo;
}

export interface ParsedUploadResult {
  datasets: ParsedDatasetItem[];
  skipped: UtosSkippedOrFailedFile[];
  skippedFiles: SkippedFileInfo[];
  nestedArchives: string[];
  errors: string[];
  totalFilesInArchive: number;
}

export function getFileExtension(filename: string): string {
  const base = filename.split('/').pop() || filename;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

export function stripFileExtension(filename: string): string {
  const base = filename.split('/').pop() || filename;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

export function isSupportedDatasetExtension(filename: string): boolean {
  return DATASET_FILE_EXTENSIONS.has(getFileExtension(filename));
}

export function isIgnoredUploadEntry(pathOrName: string): boolean {
  const normalized = pathOrName.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return true;
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return true;
  if (segments.some((seg) => seg === '__MACOSX' || seg.startsWith('._'))) return true;
  const basename = segments[segments.length - 1];
  const lowerBase = basename.toLowerCase();
  if (lowerBase === '.ds_store' || lowerBase === 'thumbs.db' || lowerBase === 'desktop.ini') {
    return true;
  }
  if (basename.startsWith('.')) return true;
  return false;
}

export function hasZipSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  return ZIP_MAGIC.every((b, i) => bytes[i] === b);
}

export function allocateDatasetName(baseName: string, usedNames: Set<string>): string {
  const cleanBase = baseName.trim() || 'dataset';
  const lowerUsed = new Set(Array.from(usedNames, (name) => name.toLowerCase()));
  if (!lowerUsed.has(cleanBase.toLowerCase())) {
    usedNames.add(cleanBase);
    return cleanBase;
  }
  let suffix = 2;
  while (lowerUsed.has(`${cleanBase}_${suffix}`.toLowerCase())) {
    suffix += 1;
  }
  const uniqueName = `${cleanBase}_${suffix}`;
  usedNames.add(uniqueName);
  return uniqueName;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function collectObjectColumns(
  rows: Record<string, unknown>[],
  preferredColumns?: string[]
): string[] {
  const cols: string[] = [];
  const seen = new Set<string>();
  const add = (col: string) => {
    if (!col || seen.has(col)) return;
    seen.add(col);
    cols.push(col);
  };
  if (preferredColumns) preferredColumns.forEach(add);
  for (const row of rows) {
    Object.keys(row).forEach(add);
  }
  return cols;
}

function makeDatasetId(archiveFilename: string, relativePath: string, datasetName: string): string {
  const rand = Math.random().toString(36).substring(2, 6);
  return `utos-${archiveFilename}-${relativePath}-${datasetName}-${Date.now()}-${rand}`;
}

function normalizeJsonRows(
  rawRows: Record<string, unknown>[],
  preferredColumns?: string[]
): { rows: Record<string, unknown>[]; columns: string[]; warnings: string[] } {
  const warnings: string[] = [];
  const stripped = stripParsedExtraFromRows(rawRows);
  if (stripped.hadExtra) {
    warnings.push(`Flattened ragged row fields into ${stripped.extraColumns.join(', ')}.`);
  }
  const nonEmptyRows = stripped.rows.filter((row) =>
    Object.values(row).some((v) => v !== null && v !== undefined && String(v).trim() !== '')
  );
  const columns = collectObjectColumns(
    nonEmptyRows,
    preferredColumns ? [...preferredColumns, ...stripped.extraColumns] : undefined
  );
  return { rows: nonEmptyRows, columns, warnings };
}

function buildObjectDatasetItem(params: {
  baseDatasetName: string;
  ext: string;
  format: DatasetFileFormat;
  archiveFilename: string;
  relativePath: string;
  rawContent: string;
  rawRows: Record<string, unknown>[];
  preferredColumns?: string[];
  extraWarnings?: string[];
  usedNames: Set<string>;
}): ParsedDatasetItem | null {
  const { rows, columns, warnings } = normalizeJsonRows(params.rawRows, params.preferredColumns);
  if (rows.length === 0 || columns.length === 0) return null;

  const allWarnings = [...(params.extraWarnings || []), ...warnings];
  const datasetName = allocateDatasetName(params.baseDatasetName, params.usedNames);
  const effectiveFilename = `${datasetName}${params.ext}`;
  const tableInfo = buildTableInfoFromRecords({
    tableName: datasetName,
    filename: effectiveFilename,
    relativePath: params.relativePath,
    columns,
    rows,
    detectedDelimiter: params.format,
    warnings: allWarnings,
  });

  return {
    id: makeDatasetId(params.archiveFilename, params.relativePath, datasetName),
    datasetName,
    archiveFilename: params.archiveFilename,
    relativePath: params.relativePath,
    filename: effectiveFilename,
    format: params.format,
    headers: columns,
    totalRecords: rows.length,
    totalColumns: columns.length,
    rawContent: params.rawContent,
    parsedRows: rows,
    parseStatus: allWarnings.length > 0 ? 'warning' : 'valid',
    errorMessage: allWarnings.length > 0 ? allWarnings.slice(0, 3).join('; ') : undefined,
    tableInfo,
  };
}

function parseJsonBytes(
  bytes: Uint8Array,
  filename: string,
  relativePath: string,
  archiveFilename: string,
  usedNames: Set<string>
): { items: ParsedDatasetItem[]; error?: string } {
  const text = decodeTextContent(bytes);
  if (text.trim().length === 0) return { items: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      items: [],
      error: `Invalid JSON in "${filename}": ${err instanceof Error ? err.message : 'Malformed JSON'}`,
    };
  }

  const baseName = stripFileExtension(filename);
  const items: ParsedDatasetItem[] = [];

  if (Array.isArray(parsed)) {
    const objRows = parsed.filter(isPlainObject);
    const item = buildObjectDatasetItem({
      baseDatasetName: baseName,
      ext: '.json',
      format: 'json',
      archiveFilename,
      relativePath,
      rawContent: text,
      rawRows: objRows,
      usedNames,
    });
    if (item) items.push(item);
    return { items };
  }

  if (isPlainObject(parsed)) {
    const arrayEntries = Object.entries(parsed).filter(
      ([, value]) => Array.isArray(value) && value.some(isPlainObject)
    );
    const otherArrayKeys = (targetKey: string) =>
      arrayEntries.filter(([key]) => key !== targetKey);

    if (Array.isArray(parsed.rows) && otherArrayKeys('rows').length === 0) {
      const preferredCols = Array.isArray(parsed.columns)
        ? parsed.columns.map(String)
        : undefined;
      const objRows = parsed.rows.filter(isPlainObject);
      const item = buildObjectDatasetItem({
        baseDatasetName: baseName,
        ext: '.json',
        format: 'json',
        archiveFilename,
        relativePath,
        rawContent: text,
        rawRows: objRows,
        preferredColumns: preferredCols,
        usedNames,
      });
      if (item) items.push(item);
      return { items };
    }

    if (Array.isArray(parsed.data) && otherArrayKeys('data').length === 0) {
      const preferredCols = Array.isArray(parsed.columns)
        ? parsed.columns.map(String)
        : undefined;
      const objRows = parsed.data.filter(isPlainObject);
      const item = buildObjectDatasetItem({
        baseDatasetName: baseName,
        ext: '.json',
        format: 'json',
        archiveFilename,
        relativePath,
        rawContent: text,
        rawRows: objRows,
        preferredColumns: preferredCols,
        usedNames,
      });
      if (item) items.push(item);
      return { items };
    }

    if (arrayEntries.length === 1) {
      const [, singleArr] = arrayEntries[0];
      const objRows = (singleArr as unknown[]).filter(isPlainObject);
      const item = buildObjectDatasetItem({
        baseDatasetName: baseName,
        ext: '.json',
        format: 'json',
        archiveFilename,
        relativePath,
        rawContent: text,
        rawRows: objRows,
        usedNames,
      });
      if (item) items.push(item);
      return { items };
    }

    if (arrayEntries.length > 1) {
      for (const [key, arrVal] of arrayEntries) {
        const objRows = (arrVal as unknown[]).filter(isPlainObject);
        const item = buildObjectDatasetItem({
          baseDatasetName: `${baseName}__${key}`,
          ext: '.json',
          format: 'json',
          archiveFilename,
          relativePath,
          rawContent: JSON.stringify(objRows),
          rawRows: objRows,
          usedNames,
        });
        if (item) items.push(item);
      }
      return { items };
    }

    if (Object.keys(parsed).length > 0) {
      const item = buildObjectDatasetItem({
        baseDatasetName: baseName,
        ext: '.json',
        format: 'json',
        archiveFilename,
        relativePath,
        rawContent: text,
        rawRows: [parsed],
        usedNames,
      });
      if (item) items.push(item);
    }
    return { items };
  }

  return {
    items: [],
    error: `Invalid JSON in "${filename}": expected an object or array of objects.`,
  };
}

function parseJsonlBytes(
  bytes: Uint8Array,
  filename: string,
  relativePath: string,
  archiveFilename: string,
  usedNames: Set<string>
): { items: ParsedDatasetItem[]; error?: string } {
  const ext = getFileExtension(filename);
  const format: DatasetFileFormat = ext === '.ndjson' ? 'ndjson' : 'jsonl';
  const text = decodeTextContent(bytes);
  const rawLines = text.split(/\r?\n/);
  const rows: Record<string, unknown>[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed);
      if (!isPlainObject(value)) {
        return {
          items: [],
          error: `Invalid ${format.toUpperCase()} at line ${i + 1} in "${filename}": expected a JSON object.`,
        };
      }
      rows.push(value);
    } catch (err) {
      return {
        items: [],
        error: `Invalid ${format.toUpperCase()} at line ${i + 1} in "${filename}": ${err instanceof Error ? err.message : 'Malformed JSON line'}`,
      };
    }
  }

  if (rows.length === 0) return { items: [] };

  const item = buildObjectDatasetItem({
    baseDatasetName: stripFileExtension(filename),
    ext: ext || '.jsonl',
    format,
    archiveFilename,
    relativePath,
    rawContent: text,
    rawRows: rows,
    usedNames,
  });

  return { items: item ? [item] : [] };
}

function normalizeExcelCell(value: unknown): unknown {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  }
  return value;
}

function parseExcelBytes(
  bytes: Uint8Array,
  filename: string,
  relativePath: string,
  archiveFilename: string,
  usedNames: Set<string>
): { items: ParsedDatasetItem[]; error?: string } {
  const ext = getFileExtension(filename);
  const format: DatasetFileFormat = ext === '.xls' ? 'xls' : 'xlsx';
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(bytes, {
      type: 'array',
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
      cellDates: true,
    });
  } catch (err) {
    return {
      items: [],
      error: `Failed to read Excel file "${filename}": ${err instanceof Error ? err.message : 'Corrupted spreadsheet'}`,
    };
  }

  const nonEmptySheets: Array<{ sheetName: string; rows: unknown[][] }> = [];
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet || !sheet['!ref']) continue;
    const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
      header: 1,
      blankrows: false,
      defval: '',
    });
    const nonEmptyRows = matrix
      .map((row) => (Array.isArray(row) ? row.map(normalizeExcelCell) : []))
      .filter((row) => row.some((cell) => String(cell).trim() !== ''));
    if (nonEmptyRows.length > 0) {
      nonEmptySheets.push({ sheetName, rows: nonEmptyRows });
    }
  }

  if (nonEmptySheets.length === 0) return { items: [] };

  const fileBaseName = stripFileExtension(filename);
  const items: ParsedDatasetItem[] = [];

  for (const sheetEntry of nonEmptySheets) {
    const rawHeader = sheetEntry.rows[0];
    const dataRows = sheetEntry.rows.slice(1);
    const maxCols = Math.max(
      rawHeader.length,
      ...dataRows.map((row) => row.length)
    );
    if (maxCols === 0) continue;

    const headerCounts = new Map<string, number>();
    const duplicateHeaderNames: string[] = [];
    const headers: string[] = [];
    for (let i = 0; i < maxCols; i++) {
      const rawCell = rawHeader[i] !== undefined ? String(rawHeader[i]).trim() : '';
      const colName = rawCell || `col_${i + 1}`;
      const count = (headerCounts.get(colName) || 0) + 1;
      headerCounts.set(colName, count);
      if (count === 2) duplicateHeaderNames.push(colName);
      headers.push(colName);
    }

    const rowObjects: Record<string, unknown>[] = dataRows.map((row) => {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < maxCols; i++) {
        obj[headers[i]] = row[i] !== undefined ? row[i] : '';
      }
      return obj;
    });

    const rawDatasetName =
      nonEmptySheets.length === 1
        ? fileBaseName
        : `${fileBaseName}__${sheetEntry.sheetName}`;
    const datasetName = allocateDatasetName(rawDatasetName, usedNames);
    const effectiveFilename = `${datasetName}${ext || '.xlsx'}`;

    const warnings: string[] = [];
    if (duplicateHeaderNames.length > 0) {
      warnings.push(
        `Duplicate header names detected in sheet "${sheetEntry.sheetName}": ${duplicateHeaderNames.map((n) => `"${n}"`).join(', ')}.`
      );
    }

    const tableInfo = buildTableInfoFromRecords({
      tableName: datasetName,
      filename: effectiveFilename,
      relativePath: nonEmptySheets.length === 1 ? relativePath : `${relativePath}#${sheetEntry.sheetName}`,
      columns: headers,
      rows: rowObjects,
      detectedDelimiter: format,
      warnings,
      duplicateHeaderNames,
    });

    items.push({
      id: makeDatasetId(archiveFilename, relativePath, datasetName),
      datasetName,
      archiveFilename,
      relativePath: tableInfo.relative_path,
      filename: effectiveFilename,
      format,
      headers,
      totalRecords: rowObjects.length,
      totalColumns: headers.length,
      rawContent: '',
      parsedRows: rowObjects,
      parseStatus: warnings.length > 0 ? 'warning' : 'valid',
      errorMessage: warnings.length > 0 ? warnings.join('; ') : undefined,
      tableInfo,
    });
  }

  return { items };
}

function parseDelimitedBytes(
  bytes: Uint8Array,
  filename: string,
  relativePath: string,
  archiveFilename: string,
  usedNames: Set<string>
): ParsedDatasetItem | null {
  const baseName = stripFileExtension(filename);
  const ext = getFileExtension(filename) || '.csv';
  const prelim = parseDelimitedContent(bytes, filename, relativePath, baseName);
  if (prelim.isEmpty) return null;

  const datasetName = allocateDatasetName(baseName, usedNames);
  const finalResult =
    datasetName === baseName
      ? prelim
      : parseDelimitedContent(bytes, `${datasetName}${ext}`, relativePath, datasetName);

  const effectiveFilename = `${datasetName}${ext}`;
  const tableInfo: TableInfo = {
    ...finalResult.tableInfo,
    table_name: datasetName,
    original_filename: effectiveFilename,
    relative_path: relativePath,
  };

  return {
    id: makeDatasetId(archiveFilename, relativePath, datasetName),
    datasetName,
    archiveFilename,
    relativePath,
    filename: effectiveFilename,
    format: finalResult.format,
    headers: tableInfo.columns,
    totalRecords: finalResult.rowObjects.length,
    totalColumns: tableInfo.column_count,
    rawContent: finalResult.rawText,
    parsedRows: finalResult.rowObjects,
    parseStatus: tableInfo.parse_status === 'warning' ? 'warning' : 'valid',
    errorMessage:
      tableInfo.warnings.length > 0 ? tableInfo.warnings.slice(0, 3).join('; ') : undefined,
    tableInfo,
  };
}

/**
 * Shared parser used by both Schema Generation and U-to-S upload flows.
 * Supports .zip (up to 3 nested levels), .csv, .tsv, .txt, .json, .jsonl, .ndjson, .xlsx, .xls.
 */
export async function parseUploadedDatasetFile(
  file: File,
  options?: {
    onProgress?: (msg: string) => void;
    abortSignal?: AbortSignal;
    usedNames?: Set<string>;
  }
): Promise<ParsedUploadResult> {
  const usedNames = options?.usedNames ?? new Set<string>();
  const onProgress = options?.onProgress;
  const abortSignal = options?.abortSignal;

  const result: ParsedUploadResult = {
    datasets: [],
    skipped: [],
    skippedFiles: [],
    nestedArchives: [],
    errors: [],
    totalFilesInArchive: 0,
  };

  if (isIgnoredUploadEntry(file.name)) {
    return result;
  }

  if (file.size === 0) {
    return result;
  }

  if (file.size > MAX_ARCHIVE_SIZE) {
    const reason = `File "${file.name}" exceeds the maximum allowed size of ${(MAX_ARCHIVE_SIZE / 1024 / 1024).toFixed(0)} MB.`;
    result.skipped.push({ path: file.name, archive: file.name, reason });
    result.skippedFiles.push({ path: file.name, reason });
    result.errors.push(reason);
    return result;
  }

  const state = {
    extractedFileCount: 0,
    totalExtractedBytes: 0,
  };

  const recordSkip = (archive: string, path: string, reason: string, isError = false) => {
    result.skipped.push({ path, archive, reason });
    result.skippedFiles.push({ path, reason });
    if (isError) result.errors.push(reason);
  };

  const processBytes = async (
    bytes: Uint8Array,
    filename: string,
    relativePath: string,
    archiveFilename: string,
    depth: number
  ): Promise<void> => {
    if (abortSignal?.aborted) {
      throw new Error('Processing cancelled by user.');
    }

    if (isIgnoredUploadEntry(relativePath) || isIgnoredUploadEntry(filename)) {
      return;
    }

    if (bytes.byteLength === 0) {
      return;
    }

    const ext = getFileExtension(filename);

    if (ext === '.zip') {
      if (depth > MAX_NESTING_DEPTH) {
        const reason = `Nested ZIP "${relativePath}" exceeds max nesting depth (${MAX_NESTING_DEPTH} levels) and was skipped.`;
        result.nestedArchives.push(relativePath);
        recordSkip(archiveFilename, relativePath, reason, false);
        return;
      }

      if (!hasZipSignature(bytes)) {
        const reason = `"${relativePath}" is not a valid ZIP archive. The file header does not match the ZIP format.`;
        recordSkip(archiveFilename, relativePath, reason, true);
        return;
      }

      onProgress?.(depth === 0 ? `Reading archive "${filename}"…` : `Inspecting nested archive "${relativePath}"…`);

      let zip: JSZip;
      try {
        zip = await JSZip.loadAsync(bytes);
      } catch (err) {
        const reason = `Failed to read "${relativePath}": ${err instanceof Error ? err.message : 'Corrupted or unsupported ZIP archive.'}`;
        recordSkip(archiveFilename, relativePath, reason, true);
        return;
      }

      const entries = Object.entries(zip.files);
      if (depth === 0) {
        result.totalFilesInArchive = entries.length;
      }
      if (entries.length === 0) {
        const reason = `"${relativePath}" is an empty ZIP archive with no entries.`;
        recordSkip(archiveFilename, relativePath, reason, depth === 0);
        return;
      }

      const containerSize = bytes.byteLength;
      for (const [entryPath, entry] of entries) {
        if (abortSignal?.aborted) {
          throw new Error('Processing cancelled by user.');
        }
        if (entry.dir) continue;
        if (isIgnoredUploadEntry(entryPath)) continue;

        const entryFilename = entryPath.split('/').pop() || entryPath;
        const entryDisplayPath = depth === 0 ? entryPath : `${relativePath}/${entryPath}`;

        state.extractedFileCount += 1;
        if (state.extractedFileCount > MAX_EXTRACTED_FILES) {
          throw new Error(
            `Archive "${archiveFilename}" contains more than ${MAX_EXTRACTED_FILES} extractable files. Processing stopped for safety.`
          );
        }

        onProgress?.(`Extracting ${entryFilename}…`);

        let entryBytes: Uint8Array;
        try {
          entryBytes = await entry.async('uint8array');
        } catch {
          recordSkip(archiveFilename, entryDisplayPath, `Failed to decompress "${entryFilename}"`, true);
          continue;
        }

        state.totalExtractedBytes += entryBytes.byteLength;
        if (state.totalExtractedBytes > MAX_EXTRACTED_SIZE) {
          throw new Error(
            `Total extracted size exceeds the ${(MAX_EXTRACTED_SIZE / 1024 / 1024).toFixed(0)} MB safety limit.`
          );
        }

        if (containerSize > 0 && entryBytes.byteLength / containerSize > MAX_COMPRESSION_RATIO) {
          throw new Error(
            `File "${entryDisplayPath}" has a suspicious compression ratio (${(entryBytes.byteLength / containerSize).toFixed(0)}:1). Potential ZIP bomb detected.`
          );
        }

        await processBytes(entryBytes, entryFilename, entryDisplayPath, archiveFilename, depth + 1);
      }
      return;
    }

    if (!DATASET_FILE_EXTENSIONS.has(ext)) {
      const reason = `Unsupported file type "${ext || 'no extension'}".`;
      recordSkip(archiveFilename, relativePath, reason, false);
      return;
    }

    onProgress?.(`Parsing ${filename}…`);

    if (ext === '.csv' || ext === '.tsv' || ext === '.txt') {
      try {
        const item = parseDelimitedBytes(bytes, filename, relativePath, archiveFilename, usedNames);
        if (item) result.datasets.push(item);
      } catch (err) {
        const reason = `Failed to parse "${filename}": ${err instanceof Error ? err.message : 'Unknown delimited parse error'}`;
        recordSkip(archiveFilename, relativePath, reason, true);
      }
      return;
    }

    if (ext === '.json') {
      const jsonOut = parseJsonBytes(bytes, filename, relativePath, archiveFilename, usedNames);
      if (jsonOut.error) {
        recordSkip(archiveFilename, relativePath, jsonOut.error, true);
      } else {
        result.datasets.push(...jsonOut.items);
      }
      return;
    }

    if (ext === '.jsonl' || ext === '.ndjson') {
      const jsonlOut = parseJsonlBytes(bytes, filename, relativePath, archiveFilename, usedNames);
      if (jsonlOut.error) {
        recordSkip(archiveFilename, relativePath, jsonlOut.error, true);
      } else {
        result.datasets.push(...jsonlOut.items);
      }
      return;
    }

    if (ext === '.xlsx' || ext === '.xls') {
      const excelOut = parseExcelBytes(bytes, filename, relativePath, archiveFilename, usedNames);
      if (excelOut.error) {
        recordSkip(archiveFilename, relativePath, excelOut.error, true);
      } else {
        result.datasets.push(...excelOut.items);
      }
    }
  };

  const fileBytes = new Uint8Array(await file.arrayBuffer());
  const topExt = getFileExtension(file.name);
  if (topExt !== '.zip') {
    result.totalFilesInArchive = 1;
  }

  await processBytes(fileBytes, file.name, file.name, file.name, 0);
  return result;
}
