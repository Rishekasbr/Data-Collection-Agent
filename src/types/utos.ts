// ─── U-to-S (Unstructured-to-Structured) Dataset Generation Types ───

export interface UtosSchemaValidation {
  isValid: boolean;
  rawSchema: Record<string, unknown> | null;
  fileName: string;
  fileSize: number;
  entitiesCount: number;
  relationshipsCount: number;
  columnsCount: number;
  hasSourceMappings: boolean;
  hasUncertainties: boolean;
  validationErrors: string[];
  validationWarnings: string[];
}

export interface UtosExtractedDataset {
  id: string;
  datasetName?: string;
  archiveFilename: string;
  relativePath: string;
  filename: string;
  format: 'csv' | 'tsv' | 'txt' | 'json' | 'jsonl' | 'ndjson' | 'xlsx' | 'xls' | 'sql' | 'other';
  headers: string[];
  totalRecords: number;
  totalColumns: number;
  rawContent: string;
  parsedRows?: Record<string, unknown>[];
  parseStatus: 'valid' | 'warning' | 'error';
  errorMessage?: string;
  schemaMappingHint?: {
    entityName: string;
    confidence: 'high' | 'medium' | 'low';
    matchedColumns: string[];
  };
}

export interface UtosSkippedOrFailedFile {
  path: string;
  archive: string;
  reason: string;
}

export interface UtosPreparationReport {
  totalZipFiles: number;
  extractedArchives: number;
  discoveredDatasets: number;
  preparedDatasets: number;
  failedOrUnsupportedFiles: UtosSkippedOrFailedFile[];
  totalRecords: number;
  allDatasetsPreparedSuccessfully: boolean;
}

export interface UtosPreparedDatasetItem {
  archive_filename: string;
  archiveFilename?: string;
  relative_path: string;
  relativePath?: string;
  filename: string;
  name?: string;
  table_name?: string;
  format: string;
  headers: string[];
  columns?: string[];
  record_count: number;
  total_records?: number;
  column_count: number;
  total_columns?: number;
  raw_content?: string;
  content?: string;
  file_content?: string;
  parsed_data?: Record<string, unknown>[];
  data?: Record<string, unknown>[];
  rows?: Record<string, unknown>[];
  schema_mapping_hint?: {
    entity_name: string;
    confidence: string;
    matched_columns: string[];
  };
}

export interface UtosSubmissionPayload {
  schema?: Record<string, unknown>;
  consolidated_schema?: Record<string, unknown>;
  datasets: UtosPreparedDatasetItem[];
  source_datasets?: UtosPreparedDatasetItem[];
  run_id?: string;
  dataset_name?: string;
  batch_index?: number;
  total_batches?: number;
  is_last?: boolean;
  metadata: {
    total_archives: number;
    total_datasets: number;
    total_records: number;
    prepared_at: string;
    client_version: string;
    schema_entities_count: number;
    schema_relationships_count: number;
  };
  summary?: {
    total_archives: number;
    total_datasets: number;
    total_records: number;
  };
}

export interface UtosResultDownload {
  label: string;
  url?: string;
  data?: unknown;
  filename?: string;
}

export type UtosWorkflowStage =
  | 'idle'
  | 'preparing_input'
  | 'sending_request'
  | 'workflow_running'
  | 'processing_datasets'
  | 'fetching_results'
  | 'filling_values'
  | 'validating_output'
  | 'completed'
  | 'failed';

export interface UtosWorkflowStageInfo {
  id: UtosWorkflowStage;
  label: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  detail?: string;
  timestamp?: string;
}

export interface UtosSubmissionResult {
  status: 'idle' | 'preparing' | 'submitting' | 'success' | 'warning' | 'error';
  executionId?: string;
  httpStatus?: number;
  failedNode?: string;
  responseBody?: unknown;
  errorMessage?: string;
  resultDownloads?: UtosResultDownload[];
  receivedAt?: string;
  isAcceptedWithoutOutput?: boolean;
  isTimeout?: boolean;
  executionOutcome?: 'completed_with_output' | 'accepted_no_output' | 'failed' | 'timeout' | 'error';
  payloadSizeBytes?: number;
  payloadSizeMb?: number;
  submittedRecordCount?: number;
  returnedRecordCount?: number;
  responseReceived?: boolean;
  rawResponseBody?: string;
  retryable?: boolean;
  cancelled?: boolean;
  responseBytes?: number;
  responseParseMs?: number;
  responseDurationMs?: number;
}

export interface UtosBatch {
  id: string;
  batchId: string;
  batchIndex: number;
  totalBatches: number;
  sourceTableName: string;
  targetEntityName: string;
  recordStart: number;
  recordEnd: number;
  totalRecordsInBatch: number;
  status: 'pending' | 'processing' | 'completed' | 'completed_unrecognized' | 'failed' | 'cancelled';
  errorMessage?: string;
  httpStatus?: number;
  responseBody?: string;
  records: Record<string, unknown>[];
  unresolvedCount: number;
  inferredCount: number;
  validationIssues: string[];
  processedAt?: string;
}

export interface UtosEntityValidationSummary {
  entityName: string;
  recordCount: number;
  unresolvedNulls: number;
  inferredValues: number;
  issues: string[];
}

export interface UtosValidationReport {
  totalRecordsProcessed: number;
  totalValidRecords: number;
  totalUnresolvedNulls: number;
  totalInferredValues: number;
  duplicateKeysCount: number;
  referentialIntegrityViolations: number;
  typeErrorsCount: number;
  entityReports: UtosEntityValidationSummary[];
}

export interface UtosConsolidatedResult {
  jobId: string;
  createdAt: string;
  updatedAt: string;
  status: 'idle' | 'processing' | 'completed' | 'failed' | 'partial';
  totalBatches: number;
  completedBatches: number;
  failedBatches: number;
  totalSourceRecords: number;
  totalTargetRecords: number;
  submittedRecordCount?: number;
  returnedRecordCount?: number;
  payloadSizeBytes?: number;
  payloadSizeMb?: number;
  executionId?: string;
  batches: UtosBatch[];
  tablesData: Record<string, Record<string, unknown>[]>;
  validationReport: UtosValidationReport;
}

export interface WorkflowResultPart {
  source: string;
  n: number;
  cols: string[];
}

export interface WorkflowResultData {
  run_id?: string;
  schema: Record<string, unknown>;
  tables: Record<string, Record<string, unknown>[]>;
  columns: Record<string, string[]>;
  parts: Record<string, WorkflowResultPart[]>;
  row_counts: Record<string, number>;
  missing: unknown[];
  warnings: unknown[];
  workflowMeta?: Record<string, unknown>;
}

export interface WorkflowResultFile {
  entity: string;
  url: string;
}

export interface WorkflowDoneResponse {
  status: 'done';
  run_id?: string;
  expires_in?: number;
  files: WorkflowResultFile[];
}

export interface WorkflowResultEnvelope {
  result: WorkflowResultData | null;
  sourceCounts: Record<string, number>;
  rawResponse?: unknown;
  fillOutput?: NullFillOutput;
}

export type FillDomain = 'procurement/finance' | 'medical/health' | 'general';

export type FillMethod = 'rule' | 'LLM' | 'fallback';

export type FillRuleMethod =
  | 'empty column'
  | 'structural'
  | 'sequence'
  | 'foreign key'
  | 'derived'
  | 'lookup'
  | 'date step'
  | 'neighbor range'
  | 'mode'
  | 'LLM'
  | 'fallback';

export interface FillCellEntry {
  table: string;
  row: number;
  column: string;
  originalValue: string;
  newValue: unknown;
  methodCategory: FillMethod;
  method: FillRuleMethod;
}

export interface FillReportRow {
  entity: string;
  part: string;
  column: string;
  nullsFound: number;
  filled: number;
  ruleFilled: number;
  llmFilled: number;
  fallbackFilled: number;
  percent: number;
  method: FillMethod;
  detail?: string;
  value_used: string;
}

export interface NullFillOutput {
  run_id?: string;
  tables: WorkflowResultData['tables'];
  fillReport: FillReportRow[];
  fillEntries: FillCellEntry[];
  domains: Record<string, FillDomain>;
  filledCellMethods: Record<string, FillMethod>;
  filledCellReasons?: Record<string, string>;
  completedEntities: string[];
  cancelled?: boolean;
  nullsBefore: number;
  nullsAfter: number;
  llmCellsSent?: number;
  llmCellsCapped?: number;
  llmRequestsTotal?: number;
  llmRequestsDone?: number;
  rulesDurationMs?: number;
  totalDurationMs?: number;
  remainingEmptyColumns: Record<string, number>;
  warnings?: string[];
  completedAt?: string;
}


