/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SCHEMA_WORKFLOW_WEBHOOK_URL: string;
  readonly VITE_SCHEMA_WORKFLOW_WEBHOOK_TEST_URL: string;
  readonly VITE_UTOS_WORKFLOW_WEBHOOK_URL: string;
  readonly VITE_UTOS_WORKFLOW_WEBHOOK_TEST_URL: string;
  readonly VITE_UTOS_STORAGE_BUCKET: string;
  readonly VITE_UTOS_BATCH_TIMEOUT_MS: string;
  readonly VITE_WEBHOOK_TIMEOUT_MS: string;
  readonly VITE_UTOS_BATCH_CONCURRENCY: string;
  readonly VITE_UTOS_BATCH_RETRY_LIMIT: string;
  readonly VITE_UTOS_RETRY_BACKOFF_INITIAL_MS: string;
  readonly VITE_UTOS_RETRY_BACKOFF_MAX_MS: string;
  readonly VITE_UTOS_BATCH_SIZE: string;
  readonly VITE_UTOS_MAX_PAYLOAD_BYTES: string;
  readonly VITE_UTOS_WARNING_AFTER_MS: string;
  readonly VITE_UTOS_TIMER_TICK_MS: string;
  readonly VITE_TABLE_PAGE_SIZES: string;
  readonly VITE_DEFAULT_TABLE_PAGE_SIZE: string;
  readonly VITE_MAX_ARCHIVE_SIZE_MB: string;
  readonly VITE_MAX_EXTRACTED_SIZE_MB: string;
  readonly VITE_MAX_EXTRACTED_FILES: string;
  readonly VITE_MAX_COMPRESSION_RATIO: string;
  readonly VITE_MAX_UPLOAD_FILES: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare const __GROQ_CONFIG__:
  | {
      configured: boolean;
      model: string;
      maxCells: number;
    }
  | undefined;
