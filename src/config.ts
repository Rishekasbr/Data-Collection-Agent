// ─── Configurable application limits ────────────────────────────
// All values can be overridden via VITE_ environment variables.

type ConfigEnvironment = Record<string, string | undefined>;

const runtimeEnvironment: ConfigEnvironment =
  (import.meta as ImportMeta & { env?: ConfigEnvironment }).env || {};

function envInt(key: string, fallback: number, environment = runtimeEnvironment): number {
  const v = environment[key];
  if (v !== undefined && v !== '') {
    const parsed = parseInt(v, 10);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

function envNonNegativeInt(key: string, fallback: number, environment = runtimeEnvironment): number {
  const value = Number.parseInt(environment[key] || '', 10);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function envString(key: string, fallback: string, environment = runtimeEnvironment): string {
  const v = environment[key];
  return v && v.trim() !== '' ? v.trim() : fallback;
}

/** Maximum number of ZIP files that can be uploaded in one session. */
export const MAX_UPLOAD_FILES = envInt('VITE_MAX_UPLOAD_FILES', 100);

/** Maximum size of a single archive in bytes. Default: 200 MB. */
export const MAX_ARCHIVE_SIZE = envInt('VITE_MAX_ARCHIVE_SIZE_MB', 200) * 1024 * 1024;

/** Maximum total extracted size in bytes. Default: 500 MB. */
export const MAX_EXTRACTED_SIZE = envInt('VITE_MAX_EXTRACTED_SIZE_MB', 500) * 1024 * 1024;

/** Maximum number of files extracted from a single archive. */
export const MAX_EXTRACTED_FILES = envInt('VITE_MAX_EXTRACTED_FILES', 500);

/** Maximum compression ratio before flagging as potential ZIP bomb. */
export const MAX_COMPRESSION_RATIO = envInt('VITE_MAX_COMPRESSION_RATIO', 100);

/** Maximum nested ZIP depth (up to 3 levels). */
export const MAX_NESTING_DEPTH = 3;

/** Number of sample data rows to retain per table. */
export const SAMPLE_ROW_COUNT = 3;

/** Supabase project URL */
export const SUPABASE_URL = envString(
  'VITE_SUPABASE_URL',
  'https://cdmzouvvhfahvkbihrph.supabase.co'
);

/** Supabase anon/public key */
export const SUPABASE_ANON_KEY = envString(
  'VITE_SUPABASE_ANON_KEY',
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNkbXpvdXZ2aGZhaHZrYmlocnBoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTE0NDA3NTEsImV4cCI6MjEwNzAxNjc1MX0.rA_p8ClOcbS_ymNJvdeEMcvPT-fTuyfRR61T0uShikk'
);

/** Data Collector Agent Webhook URL */
export const DATA_COLLECTOR_WEBHOOK_URL = envString(
  'VITE_DATA_COLLECTOR_WEBHOOK_URL',
  'https://api.agents.snsihub.ai/webhook/cd87e46f-40fa-484d-8e2d-c1b212278a3'
);

/** Data Collector Agent Test Webhook URL */
export const DATA_COLLECTOR_WEBHOOK_TEST_URL = envString(
  'VITE_DATA_COLLECTOR_WEBHOOK_TEST_URL',
  'https://api.agents.snsihub.ai/webhook-test/cd87e46f-40fa-484d-8e2d-c1b212278a3'
);

/** Schema Generation Webhook URL (aliases VITE_SCHEMA_GENERATION_WEBHOOK_URL or VITE_SCHEMA_WORKFLOW_WEBHOOK_URL) */
export const WEBHOOK_URL = envString(
  'VITE_SCHEMA_GENERATION_WEBHOOK_URL',
  envString('VITE_SCHEMA_WORKFLOW_WEBHOOK_URL', '')
);

/** Test webhook URL. */
export const WEBHOOK_TEST_URL = envString(
  'VITE_SCHEMA_WORKFLOW_WEBHOOK_TEST_URL',
  ''
);

/** U-to-S Dataset Generation Webhook URL */
export const UTOS_WEBHOOK_URL = envString(
  'VITE_UTOS_WORKFLOW_WEBHOOK_URL',
  'https://api.agents.snsihub.ai/webhook/6125de50-daa6-443e-b91b-2626cb4a25bf'
);

/** U-to-S Dataset Generation Test Webhook URL */
export const UTOS_WEBHOOK_TEST_URL = envString(
  'VITE_UTOS_WORKFLOW_WEBHOOK_TEST_URL',
  'https://api.agents.snsihub.ai/webhook-test/6125de50-daa6-443e-b91b-2626cb4a25bf'
);

/** U-to-S Supabase Storage bucket name */
export const UTOS_STORAGE_BUCKET = envString('VITE_UTOS_STORAGE_BUCKET', 'utos');

function envIntList(key: string, fallback: number[], environment = runtimeEnvironment): number[] {
  const raw = environment[key];
  if (!raw) return fallback;
  const values = raw.split(',').map((value) => Number.parseInt(value.trim(), 10));
  return values.length > 0 && values.every((value) => Number.isInteger(value) && value > 0)
    ? values
    : fallback;
}

/** Shared U-to-S tuning; override through the corresponding VITE_ variables. */
export function createAppConfig(environment: ConfigEnvironment = runtimeEnvironment) {
  const tablePageSizes = envIntList('VITE_TABLE_PAGE_SIZES', [50, 100, 250, 500], environment);
  const defaultTablePageSize = envInt('VITE_DEFAULT_TABLE_PAGE_SIZE', 100, environment);
  const injectedGroq = (globalThis as { __GROQ_CONFIG__?: { configured?: boolean; model?: string; maxCells?: number } }).__GROQ_CONFIG__;
  const groqConfigured =
    typeof injectedGroq?.configured === 'boolean'
      ? injectedGroq.configured
      : Boolean(environment.GROQ_API_KEY && environment.GROQ_API_KEY.trim() !== '');
  const groqModel =
    (injectedGroq?.model && injectedGroq.model.trim()) ||
    envString('GROQ_MODEL', 'openai/gpt-oss-20b', environment);
  const groqMaxCellsPerRun =
    typeof injectedGroq?.maxCells === 'number' && injectedGroq.maxCells > 0
      ? injectedGroq.maxCells
      : envInt('GROQ_MAX_CELLS_PER_RUN', 5000, environment);
  const gatewayRetryCodes = [502, 503, 504] as readonly number[];
  const gatewayRetryCount = envNonNegativeInt('VITE_UTOS_BATCH_RETRY_LIMIT', 1, environment);
  const gatewayRetryDelayMs = envNonNegativeInt('VITE_UTOS_GATEWAY_RETRY_DELAY_MS', 10000, environment);
  const batchPauseMs = envNonNegativeInt('VITE_UTOS_BATCH_PAUSE_MS', 500, environment);
  const batchSending = {
    batchSize: envInt('VITE_UTOS_BATCH_SIZE', 1000, environment),
    concurrency: Math.max(1, envInt('VITE_UTOS_BATCH_CONCURRENCY', 3, environment)),
    timeoutMs: envInt('VITE_UTOS_BATCH_TIMEOUT_MS', 300000, environment),
    gatewayRetryCodes,
    gatewayRetryCount,
    gatewayRetryDelayMs,
    batchPauseMs,
    maxRetries: gatewayRetryCount,
    retryDelaysMs: [gatewayRetryDelayMs] as readonly number[],
    retryableStatusCodes: gatewayRetryCodes,
  } as const;
  return {
    webhookTimeoutMs: envInt('VITE_WEBHOOK_TIMEOUT_MS', 900000, environment),
    batchSending,
    batchRequestTimeoutMs: batchSending.timeoutMs,
    route2FallbackDelayMs: envInt('VITE_UTOS_FALLBACK_DELAY_MS', 90000, environment),
    route2PollIntervalMs: envInt('VITE_UTOS_POLL_INTERVAL_MS', 5000, environment),
    route2PollMaxMs: envInt('VITE_UTOS_POLL_MAX_MS', 600000, environment),
    storageBucket: envString('VITE_UTOS_STORAGE_BUCKET', 'utos', environment),
    groqConfigured,
    groqModel,
    groqMaxCellsPerRun,
    batchConcurrency: batchSending.concurrency,
    batchRetryLimit: batchSending.maxRetries,
    retryBackoffInitialMs: batchSending.gatewayRetryDelayMs,
    retryBackoffMaxMs: batchSending.gatewayRetryDelayMs,
    batchSize: batchSending.batchSize,
    maxPayloadBytes: envInt('VITE_UTOS_MAX_PAYLOAD_BYTES', 100 * 1024 * 1024, environment),
    submissionWarningAfterMs: envInt('VITE_UTOS_WARNING_AFTER_MS', 180000, environment),
    submissionTimerTickMs: envInt('VITE_UTOS_TIMER_TICK_MS', 1000, environment),
    tablePageSizes,
    defaultTablePageSize: tablePageSizes.includes(defaultTablePageSize) ? defaultTablePageSize : tablePageSizes[0],
  } as const;
}

export const APP_CONFIG = createAppConfig();

/** Single shared config object for non-final batch sending (size, concurrency, timeout, retries, delays). */
export const UTOS_BATCH_SEND_CONFIG = APP_CONFIG.batchSending;

/** Compatibility alias for other webhook clients. */
export const WEBHOOK_TIMEOUT_MS = APP_CONFIG.webhookTimeoutMs;

/**
 * Resolves a webhook URL, routing through the Vite dev proxy if running locally
 * to eliminate CORS errors and enable 15-minute execution timeouts.
 */
export function resolveWebhookUrl(url: string): string {
  if (!url) return '';
  const metaEnv = (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env;
  const host = (globalThis as { location?: { hostname?: string } }).location?.hostname ?? '';
  const isLocalHost = /^(localhost|127\.0\.0\.1)$/i.test(host);
  if ('window' in globalThis && (metaEnv?.DEV || isLocalHost)) {
    if (url.startsWith('https://api.agents.snsihub.ai')) {
      return url.replace('https://api.agents.snsihub.ai', '/api-agents');
    }
  }
  return url;
}

/** Supported CSV file extensions (lowercase). */
export const CSV_EXTENSIONS = new Set(['.csv']);

/** All supported dataset upload extensions (lowercase). */
export const DATASET_FILE_EXTENSIONS = new Set([
  '.zip',
  '.csv',
  '.tsv',
  '.txt',
  '.json',
  '.jsonl',
  '.ndjson',
  '.xlsx',
  '.xls',
]);

/** HTML input accept attribute for dataset uploads. */
export const DATASET_FILE_ACCEPT =
  '.zip,.csv,.tsv,.txt,.json,.jsonl,.ndjson,.xlsx,.xls,application/zip,text/csv,text/tab-separated-values,text/plain,application/json,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel';

/** File extensions known to be non-CSV and should be skipped silently. */
export const KNOWN_SKIP_EXTENSIONS = new Set([
  '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.svg', '.ico',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.txt', '.md', '.log', '.json', '.xml', '.yaml', '.yml',
  '.html', '.htm', '.css', '.js', '.ts',
  '.exe', '.dll', '.so', '.dylib', '.bin',
  '.mp3', '.mp4', '.avi', '.mov', '.wav',
  '.license', '.licence',
]);
