import Papa from 'papaparse';
import type { TableInfo } from '../types';
import type { ExtractedFile } from './zipExtractor';
import { SAMPLE_ROW_COUNT } from '../config';

// ─── BOM Detection ──────────────────────────────────────────────

export function stripBOM(text: string): string {
  if (text.charCodeAt(0) === 0xfeff) {
    return text.slice(1);
  }
  return text;
}

// ─── Decode Uint8Array to string ────────────────────────────────

export function decodeTextContent(content: Uint8Array): string {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  return stripBOM(decoder.decode(content));
}

// ─── Delimiter Detection ────────────────────────────────────────

const COMMON_DELIMITERS = [',', '\t', ';', '|'];

export function detectDelimiter(text: string, filename = ''): string {
  const sample = text.slice(0, 8192);
  const lines = sample.split(/\r?\n/).filter((line) => line.trim().length > 0).slice(0, 5);
  const firstLine = lines[0] || '';
  const isTsv = filename.toLowerCase().endsWith('.tsv');
  let bestDelimiter = isTsv ? '\t' : ',';
  let bestScore = -1;

  for (const delim of COMMON_DELIMITERS) {
    const count = lines.reduce((sum, line) => sum + (line.split(delim).length - 1), 0);
    const firstLineCount = firstLine.split(delim).length - 1;
    const score = count * 10 + firstLineCount;
    if (score > bestScore && (count > 0 || !isTsv || delim === '\t')) {
      bestScore = score;
      bestDelimiter = delim;
    }
  }

  if (bestScore <= 0 && isTsv) return '\t';
  return bestDelimiter;
}

function normalizeCell(cell: string): string {
  const trimmed = cell.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/""/g, '"').trim();
  }
  return trimmed;
}

function isLiteralDataCell(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  if (/^-?[$€£₹]?\s*\d[\d,]*(?:\.\d+)?%?$/.test(v)) return true;
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?.*)?$/.test(v)) return true;
  if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(v)) return true;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return true;
  if (/^https?:\/\//i.test(v)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return true;
  if (/^(?:true|false)$/i.test(v)) return true;
  return false;
}

function isPivotYearHeaderRow(row0: string[]): boolean {
  if (row0.length < 2) return false;
  const firstIsIdentifier = /^[a-zA-Z_][a-zA-Z0-9_\s-]*$/.test(row0[0].trim());
  if (!firstIsIdentifier) return false;
  const restAreYearsOrIdentifiers = row0.slice(1).every((cell) => {
    const trimmed = cell.trim();
    if (/^(?:19|20)\d{2}$/.test(trimmed)) return true;
    return !isLiteralDataCell(trimmed);
  });
  return restAreYearsOrIdentifiers;
}

function looksLikeHeaderlessRows(allRows: string[][]): boolean {
  if (allRows.length === 0) return false;
  const row0 = allRows[0];
  if (row0.length === 0 || isPivotYearHeaderRow(row0)) return false;
  return row0.some((cell) => isLiteralDataCell(cell));
}

/** Flatten any `__parsed_extra` arrays on object rows into `extra_1`, `extra_2`, ... */
export function stripParsedExtraFromRows(
  rows: Record<string, unknown>[]
): { rows: Record<string, unknown>[]; extraColumns: string[]; hadExtra: boolean } {
  let maxExtra = 0;
  for (const row of rows) {
    const extra = row.__parsed_extra;
    if (Array.isArray(extra) && extra.length > maxExtra) {
      maxExtra = extra.length;
    }
  }
  if (maxExtra === 0) {
    return { rows, extraColumns: [], hadExtra: false };
  }
  const extraColumns = Array.from({ length: maxExtra }, (_, i) => `extra_${i + 1}`);
  const normalizedRows = rows.map((row) => {
    const { __parsed_extra, ...rest } = row;
    if (Array.isArray(__parsed_extra)) {
      extraColumns.forEach((colName, idx) => {
        if (idx < __parsed_extra.length) {
          rest[colName] = __parsed_extra[idx];
        }
      });
    }
    return rest;
  });
  return { rows: normalizedRows, extraColumns, hadExtra: true };
}

export function buildTableInfoFromRecords(params: {
  tableName: string;
  filename: string;
  relativePath: string;
  columns: string[];
  headerRow?: string[];
  rows: Record<string, unknown>[];
  detectedDelimiter?: string;
  warnings?: string[];
  duplicateHeaderNames?: string[];
}): TableInfo {
  const {
    tableName,
    filename,
    relativePath,
    columns,
    rows,
    detectedDelimiter = ',',
    warnings = [],
    duplicateHeaderNames = [],
  } = params;
  const headerRow = params.headerRow ? [...params.headerRow] : [...columns];
  const hasDuplicateHeaders = duplicateHeaderNames.length > 0;
  const sampleRows = rows.slice(0, SAMPLE_ROW_COUNT).map((row) => {
    const obj: Record<string, string> = {};
    for (const col of columns) {
      const val = row[col];
      obj[col] = val === null || val === undefined ? '' : String(val);
    }
    return obj;
  });

  return {
    table_name: tableName,
    original_filename: filename,
    relative_path: relativePath,
    column_count: columns.length,
    columns: [...columns],
    header_row: headerRow,
    sample_rows: sampleRows,
    sample_row_representation: 'object',
    total_data_rows: rows.length,
    parse_status: warnings.length > 0 ? 'warning' : 'success',
    warnings: [...warnings],
    excluded: false,
    detected_delimiter: detectedDelimiter,
    has_duplicate_headers: hasDuplicateHeaders,
    duplicate_header_names: [...duplicateHeaderNames],
  };
}

export interface DelimitedParseResult {
  tableInfo: TableInfo;
  rowObjects: Record<string, string>[];
  rawText: string;
  isEmpty: boolean;
  format: 'csv' | 'tsv' | 'txt';
}

// ─── Parse a single delimited file (.csv / .tsv / .txt) ─────────

export function parseDelimitedContent(
  content: Uint8Array,
  filename: string,
  relativePath: string,
  tableNameOverride?: string
): DelimitedParseResult {
  const lowerName = filename.toLowerCase();
  const format: 'csv' | 'tsv' | 'txt' = lowerName.endsWith('.tsv')
    ? 'tsv'
    : lowerName.endsWith('.txt')
    ? 'txt'
    : 'csv';

  // Derive table name from filename without extension unless overridden
  const tableName = tableNameOverride || filename.replace(/\.(csv|tsv|txt)$/i, '');

  const text = decodeTextContent(content);
  const warnings: string[] = [];

  // Handle empty files
  if (text.trim().length === 0) {
    return {
      isEmpty: true,
      format,
      rawText: text,
      rowObjects: [],
      tableInfo: {
        table_name: tableName,
        original_filename: filename,
        relative_path: relativePath,
        column_count: 0,
        columns: [],
        header_row: [],
        sample_rows: [],
        total_data_rows: 0,
        parse_status: 'warning',
        warnings: ['File is empty — no headers or data found.'],
        excluded: false,
        detected_delimiter: format === 'tsv' ? '\t' : ',',
        has_duplicate_headers: false,
        duplicate_header_names: [],
      },
    };
  }

  // Detect delimiter (comma, tab, semicolon, pipe)
  const detectedDelimiter = detectDelimiter(text, filename);
  const delimiterPattern = detectedDelimiter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const normalizedText = text.replace(new RegExp(`${delimiterPattern}[ \\t]+(?=")`, 'g'), detectedDelimiter);

  // Parse with Papa Parse (header: false preserves duplicate headers and allows clean headerless/ragged handling)
  const parseResult = Papa.parse(normalizedText, {
    delimiter: detectedDelimiter,
    header: false,
    skipEmptyLines: false,
    quoteChar: '"',
    escapeChar: '"',
    preview: 0,
  });

  if (parseResult.errors && parseResult.errors.length > 0) {
    for (const err of parseResult.errors) {
      const loc = err.row !== undefined ? ` (row ${err.row + 1})` : '';
      warnings.push(`${err.type}: ${err.message}${loc}`);
    }
  }

  const allRows = (parseResult.data as string[][])
    .map((row) => row.map(normalizeCell))
    .filter((row) => row.some((cell) => cell !== ''));

  if (allRows.length === 0) {
    return {
      isEmpty: true,
      format,
      rawText: text,
      rowObjects: [],
      tableInfo: {
        table_name: tableName,
        original_filename: filename,
        relative_path: relativePath,
        column_count: 0,
        columns: [],
        header_row: [],
        sample_rows: [],
        total_data_rows: 0,
        parse_status: 'warning',
        warnings: ['File contains no parseable data.'],
        excluded: false,
        detected_delimiter: detectedDelimiter,
        has_duplicate_headers: false,
        duplicate_header_names: [],
      },
    };
  }

  const isHeaderless = looksLikeHeaderlessRows(allRows);
  let headerRow: string[];
  let dataRows: string[][];

  if (isHeaderless) {
    const maxCols = Math.max(...allRows.map((r) => r.length));
    headerRow = Array.from({ length: maxCols }, (_, idx) => `col_${idx + 1}`);
    dataRows = allRows;
    warnings.push(`No header row detected; generated ${maxCols} column name(s).`);
  } else {
    headerRow = [...allRows[0]];
    dataRows = allRows.slice(1);
    const maxNonEmptyWidth = dataRows.reduce((max, row) => {
      if (row.length > max && row.slice(headerRow.length).some((cell) => cell !== '')) {
        return row.length;
      }
      return max;
    }, headerRow.length);
    if (maxNonEmptyWidth > headerRow.length) {
      for (let idx = headerRow.length; idx < maxNonEmptyWidth; idx++) {
        headerRow.push(`extra_${idx - headerRow.length + 1}`);
      }
    }
  }

  const columns = [...headerRow];
  const columnCount = columns.length;

  // Detect duplicate headers
  const headerCounts = new Map<string, number>();
  const duplicateHeaderNames: string[] = [];
  for (const col of columns) {
    const count = (headerCounts.get(col) || 0) + 1;
    headerCounts.set(col, count);
    if (count === 2) {
      duplicateHeaderNames.push(col);
    }
  }
  const hasDuplicateHeaders = duplicateHeaderNames.length > 0;
  if (hasDuplicateHeaders) {
    warnings.push(
      `Duplicate header names detected: ${duplicateHeaderNames.map((n) => `"${n}"`).join(', ')}. Sample rows will use array representation to avoid ambiguity.`
    );
  }

  const totalDataRows = dataRows.length;

  // Check for mismatched column counts in data rows
  const mismatchedRows: number[] = [];
  for (let i = 0; i < Math.min(dataRows.length, 100); i++) {
    if (dataRows[i].length !== columnCount) {
      mismatchedRows.push(isHeaderless ? i + 1 : i + 2);
    }
  }
  if (mismatchedRows.length > 0) {
    const shown = mismatchedRows.slice(0, 5).join(', ');
    const more = mismatchedRows.length > 5 ? ` and ${mismatchedRows.length - 5} more` : '';
    warnings.push(
      `${mismatchedRows.length} row(s) have a different column count than the header (${columnCount} columns). Affected rows: ${shown}${more}.`
    );
  }

  const rowObjects: Record<string, string>[] = dataRows.map((row) => {
    const obj: Record<string, string> = {};
    for (let i = 0; i < columnCount; i++) {
      obj[columns[i]] = row[i] !== undefined ? row[i] : '';
    }
    return obj;
  });

  // Sample rows: first SAMPLE_ROW_COUNT data rows
  const sampleDataRows = dataRows.slice(0, SAMPLE_ROW_COUNT);

  let sampleRows: Record<string, string>[] | string[][];
  let sampleRowRepresentation: 'object' | 'array' | undefined;

  if (hasDuplicateHeaders) {
    sampleRows = sampleDataRows.map((row) => {
      const normalizedRow = [...row];
      while (normalizedRow.length < columnCount) normalizedRow.push('');
      return normalizedRow.slice(0, columnCount);
    });
    sampleRowRepresentation = 'array';
  } else {
    sampleRows = sampleDataRows.map((row) => {
      const obj: Record<string, string> = {};
      for (let i = 0; i < columnCount; i++) {
        obj[columns[i]] = row[i] !== undefined ? row[i] : '';
      }
      return obj;
    });
    sampleRowRepresentation = 'object';
  }

  const parseStatus = warnings.length > 0 ? 'warning' : 'success';

  return {
    isEmpty: false,
    format,
    rawText: text,
    rowObjects,
    tableInfo: {
      table_name: tableName,
      original_filename: filename,
      relative_path: relativePath,
      column_count: columnCount,
      columns,
      header_row: [...headerRow],
      sample_rows: sampleRows,
      sample_row_representation: sampleRowRepresentation,
      total_data_rows: totalDataRows,
      parse_status: parseStatus,
      warnings,
      excluded: false,
      detected_delimiter: detectedDelimiter,
      has_duplicate_headers: hasDuplicateHeaders,
      duplicate_header_names: duplicateHeaderNames,
    },
  };
}

export function parseCsvFile(extractedFile: ExtractedFile): TableInfo {
  return parseDelimitedContent(
    extractedFile.content,
    extractedFile.filename,
    extractedFile.relativePath
  ).tableInfo;
}
