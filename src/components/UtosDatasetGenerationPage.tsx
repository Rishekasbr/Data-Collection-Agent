import { useState, useCallback, useRef, useMemo, useEffect } from 'react';
import type {
  UtosPreparationReport,
  UtosWorkflowStage,
  WorkflowResultEnvelope,
} from '../types/utos';
import { APP_CONFIG, DATASET_FILE_ACCEPT, UTOS_WEBHOOK_URL, UTOS_WEBHOOK_TEST_URL } from '../config';
import {
  cancelUtosRun,
  checkUtosSupabaseResult,
  getUtosRunSnapshot,
  retryFailedUtosBatches,
  setUtosRunResultSink,
  subscribeUtosRun,
  subscribeWorkflowResult,
  type UtosRunSnapshot,
} from '../utils/workflowResultStore';
import {
  addUtosZipFiles,
  clearUtosSelection,
  extractUtosZips,
  getUtosSelectionSnapshot,
  hydrateUtosSelection,
  removeUtosSchema,
  removeUtosZip,
  setUtosSchemaFile,
  startUtosRun,
  subscribeUtosSelection,
  type UtosSelectionSnapshot,
} from '../utils/utosSelectionStore';
import {
  IconSparkles,
  IconUpload,
  IconFile,
  IconCheck,
  IconWarning,
  IconX,
  IconTrash,
  IconRefresh,
  IconSend,
  IconCode,
  IconDownload,
  IconTable,
  IconLink,
  IconInfo,
} from './Icons';
import { PageContainer } from './PageContainer';
import { PageHeader } from './PageHeader';

export interface UtosDatasetGenerationPageProps {
  onNavigateToCorrectedData?: () => void;
  onWorkflowResult?: (envelope: WorkflowResultEnvelope | null) => Promise<void>;
}

export function UtosDatasetGenerationPage({
  onNavigateToCorrectedData,
  onWorkflowResult,
}: UtosDatasetGenerationPageProps = {}) {
  // Webhook environment toggle - default to production for active continuous webhook listening
  const [webhookMode, setWebhookMode] = useState<'production' | 'test'>('production');
  const activeWebhookUrl = webhookMode === 'production' ? UTOS_WEBHOOK_URL : UTOS_WEBHOOK_TEST_URL;

  const [runSnapshot, setRunSnapshot] = useState<UtosRunSnapshot | null>(() => getUtosRunSnapshot());
  const [isFillActive, setIsFillActive] = useState(false);
  const cancellingRef = useRef(false);
  const [showRunLog, setShowRunLog] = useState(false);
  const [submissionElapsedSeconds, setSubmissionElapsedSeconds] = useState(0);

  useEffect(() => {
    if (onWorkflowResult) setUtosRunResultSink(onWorkflowResult);
  }, [onWorkflowResult]);

  useEffect(() => subscribeUtosRun(setRunSnapshot), []);
  useEffect(
    () =>
      subscribeWorkflowResult(({ fillProgress }) => {
        if (fillProgress !== undefined) setIsFillActive(Boolean(fillProgress.isFilling));
      }),
    []
  );

  // ─── Selection state (module store, survives navigation & refresh) ───
  const [selection, setSelection] = useState<UtosSelectionSnapshot>(() => getUtosSelectionSnapshot());
  useEffect(() => subscribeUtosSelection(setSelection), []);
  useEffect(() => {
    void hydrateUtosSelection();
  }, []);
  const schemaValidation = selection.schema;
  const selectedZips = selection.zips;
  const extractedDatasets = selection.datasets;
  const skippedFiles = selection.skipped;
  const preparationResult = selection.preparationResult;
  const isPreparing = selection.isPreparing;
  const isExtracting = selection.isExtracting;
  const extractionProgress = selection.extractionProgress;

  const batches = runSnapshot?.batches ?? [];
  const batchAttemptLog = runSnapshot?.logs ?? [];
  const orderedBatches = useMemo(
    () => [...batches].sort((a, b) => a.batchIndex - b.batchIndex),
    [batches]
  );
  const activeBatchIndex = orderedBatches.findIndex((batch) => batch.batchId === runSnapshot?.activeBatchId);
  const rawWorkflowResponse = runSnapshot?.rawWorkflowResponse ?? null;
  const showUnrecognizedResponse = Boolean(runSnapshot?.showUnrecognized);
  const hasWorkflowResult = Boolean(runSnapshot?.hasWorkflowResult);
  const retryNotice = runSnapshot?.notice ?? '';
  const isRetryingFailed = Boolean(runSnapshot?.retrying);
  const isCheckingResult = Boolean(runSnapshot?.checkingResult);
  const isPollTimedOut = runSnapshot?.phase === 'poll_timeout';
  const isRunActive =
    runSnapshot?.phase === 'sending_batches' ||
    runSnapshot?.phase === 'workflow_processing' ||
    runSnapshot?.phase === 'fetching_results' ||
    isFillActive;
  const isSubmitting = isPreparing ||
    runSnapshot?.phase === 'sending_batches' ||
    runSnapshot?.phase === 'workflow_processing' ||
    runSnapshot?.phase === 'fetching_results';
  const submissionResult = runSnapshot?.submissionResult ?? preparationResult;
  const currentStage: UtosWorkflowStage = runSnapshot?.stage ?? (preparationResult ? 'failed' : 'idle');
  const finalBatch = orderedBatches.find((batch) => batch.batchIndex === batch.totalBatches);

  // ─── Section A: Schema State (state lives in the persistent store) ───
  const schemaInputRef = useRef<HTMLInputElement | null>(null);
  const [isSchemaDragging, setIsSchemaDragging] = useState(false);

  // ─── Section B: ZIP Files State (state lives in the persistent store) ───
  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const [isZipDragging, setIsZipDragging] = useState(false);

  const [showRawResponseModal, setShowRawResponseModal] = useState(false);

  const runClock = isSubmitting;
  useEffect(() => {
    if (!runClock) return;
    const startedAt = runSnapshot?.startedAtMs ?? Date.now();
    const tick = () => {
      setSubmissionElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / APP_CONFIG.submissionTimerTickMs)));
    };
    tick();
    const interval = setInterval(tick, APP_CONFIG.submissionTimerTickMs);
    return () => clearInterval(interval);
  }, [runClock, runSnapshot?.startedAtMs]);

  // ─── Schema Handlers (delegated to the persistent selection store) ───
  const handleSchemaFile = useCallback((file: File) => {
    void setUtosSchemaFile(file);
  }, []);

  const handleSchemaDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsSchemaDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleSchemaFile(e.dataTransfer.files[0]);
    }
  };

  const handleRemoveSchema = () => {
    removeUtosSchema();
    if (schemaInputRef.current) schemaInputRef.current.value = '';
  };

  // ─── ZIP Handlers (delegated to the persistent selection store) ───
  const handleAddZips = useCallback((files: FileList | File[]) => {
    void addUtosZipFiles(files);
  }, []);

  const handleZipDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsZipDragging(false);
    if (e.dataTransfer.files) {
      handleAddZips(e.dataTransfer.files);
    }
  };

  const handleRemoveZip = useCallback((id: string) => {
    void removeUtosZip(id);
  }, []);

  const handleExtractAllZips = useCallback(() => {
    return extractUtosZips();
  }, []);

  const handleStartNewRun = () => {
    if (
      !window.confirm(
        'Start a new run? This clears the selected schema, source files, extracted datasets and the current run.'
      )
    ) {
      return;
    }
    clearUtosSelection();
    if (schemaInputRef.current) schemaInputRef.current.value = '';
  };

  // ─── Preparation Report Summary ───
  const preparationReport: UtosPreparationReport = useMemo(() => {
    const totalRecords = extractedDatasets.reduce((sum, d) => sum + d.totalRecords, 0);
    const uniqueArchives = new Set(extractedDatasets.map((d) => d.archiveFilename)).size;

    return {
      totalZipFiles: selectedZips.length,
      extractedArchives: uniqueArchives,
      discoveredDatasets: extractedDatasets.length + skippedFiles.length,
      preparedDatasets: extractedDatasets.length,
      failedOrUnsupportedFiles: skippedFiles,
      totalRecords,
      allDatasetsPreparedSuccessfully:
        extractedDatasets.length > 0 && skippedFiles.filter((s) => !s.reason.includes('Unsupported')).length === 0,
    };
  }, [selectedZips, extractedDatasets, skippedFiles]);

  // ─── Workflow Stages & State Helper ───
  const workflowStages: { id: UtosWorkflowStage; label: string; desc: string }[] = useMemo(
    () => [
      { id: 'sending_request', label: '1. Sending batches', desc: 'Delivering schema and source batches to webhook' },
      { id: 'workflow_running', label: '2. Waiting for workflow', desc: 'Waiting for workflow response or Storage fallback' },
      { id: 'fetching_results', label: '3. Fetching tables', desc: 'Downloading generated table files' },
      { id: 'completed', label: '4. Done', desc: 'Structured dataset is ready' },
    ],
    []
  );

  const getStageState = useCallback(
    (stageId: UtosWorkflowStage): 'pending' | 'in_progress' | 'completed' | 'failed' => {
      const stageOrder: UtosWorkflowStage[] = [
        'sending_request',
        'workflow_running',
        'fetching_results',
        'completed',
      ];

      if (!isSubmitting && !isPollTimedOut && !submissionResult && !runSnapshot) return 'pending';

      const phase = runSnapshot?.phase;
      if (phase === 'cancelled') {
        if (finalBatch?.status === 'completed') {
          return stageId === 'sending_request' ? 'completed' : 'pending';
        }
        return 'pending';
      }
      if (phase === 'failed' || submissionResult?.status === 'error') {
        let errorStage: UtosWorkflowStage = 'workflow_running';
        if (finalBatch?.status === 'completed') {
          errorStage = currentStage === 'fetching_results' ? 'fetching_results' : 'workflow_running';
        } else if (batches.some((b) => b.status === 'failed' && b.batchIndex !== b.totalBatches) || submissionResult?.httpStatus === 404) {
          errorStage = 'sending_request';
        }

        const errorIndex = stageOrder.indexOf(errorStage);
        const thisIndex = stageOrder.indexOf(stageId);
        if (thisIndex < errorIndex) return 'completed';
        if (thisIndex === errorIndex) return 'failed';
        return 'pending';
      }

      if (submissionResult?.status === 'warning') {
        if (stageId === 'completed') return 'pending';
        return 'completed';
      }

      const activeStage: UtosWorkflowStage =
        phase === 'completed' ? 'completed'
          : phase === 'fetching_results' ? 'fetching_results'
            : phase === 'workflow_processing' || phase === 'poll_timeout' ? 'workflow_running'
              : phase === 'sending_batches' || isPreparing ? 'sending_request'
                : currentStage;

      const currentIndex = stageOrder.indexOf(activeStage);
      const thisIndex = stageOrder.indexOf(stageId);

      if (thisIndex < currentIndex) return 'completed';
      if (thisIndex === currentIndex) {
        if (stageId === 'completed') return 'completed';
        return isSubmitting || isPollTimedOut ? 'in_progress' : 'completed';
      }
      return 'pending';
    },
    [isSubmitting, isPollTimedOut, isPreparing, submissionResult, runSnapshot, finalBatch?.status, batches, currentStage]
  );

  // ─── Submission Handler ───

  const canSubmit = useMemo(() => {
    return (
      Boolean(schemaValidation?.isValid) &&
      (extractedDatasets.length > 0 || selectedZips.length > 0) &&
      !isExtracting &&
      !isSubmitting &&
      (!runSnapshot || runSnapshot.phase === 'cancelled')
    );
  }, [schemaValidation, extractedDatasets, selectedZips, isExtracting, isSubmitting, runSnapshot]);

  const handleSubmit = useCallback(() => {
    void startUtosRun(activeWebhookUrl);
  }, [activeWebhookUrl]);

  const handleCancelRun = useCallback(() => {
    if (cancellingRef.current || !isRunActive) return;
    cancellingRef.current = true;
    try {
      if (!window.confirm('Stop this run? Batches already sent will stay in storage')) {
        return;
      }
      cancelUtosRun();
    } finally {
      cancellingRef.current = false;
    }
  }, [isRunActive]);

  const handleRetryFailed = useCallback(() => {
    void retryFailedUtosBatches();
  }, []);

  const handleDownloadResultJson = (data: unknown, filename = 'structured_dataset.json') => {
    try {
      const jsonStr = JSON.stringify(data, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch {
      // Ignored
    }
  };

  const downloadRawWorkflowResponse = () => {
    if (rawWorkflowResponse === null) return;
    const blob = new Blob([rawWorkflowResponse], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'workflow-response.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const completedBatchCount = batches.filter((batch) =>
    batch.status === 'completed' || batch.status === 'completed_unrecognized'
  ).length;
  const retryableFailedBatchCount = batches.filter((batch) => batch.status === 'failed' && batch.batchIndex !== batch.totalBatches).length;
  const isSubmissionSlow =
    runSnapshot?.phase === 'sending_batches' &&
    submissionElapsedSeconds * APP_CONFIG.submissionTimerTickMs >= APP_CONFIG.submissionWarningAfterMs;

  return (
    <PageContainer id="utos-dataset-generation-page">
      <PageHeader
        icon={<IconSparkles size={20} />}
        title="Dataset Generation"
        subtitle="Provide the consolidated schema JSON and original dataset ZIP, CSV, JSON or Excel files to transform multi-source files into structured datasets through the U-to-S workflow."
        actions={
          <div className="webhook-mode-toggle">
            <button
              type="button"
              className={`webhook-mode-btn ${webhookMode === 'test' ? 'webhook-mode-btn--active' : ''}`}
              onClick={() => setWebhookMode('test')}
            >
              Test Webhook
            </button>
            <button
              type="button"
              className={`webhook-mode-btn ${webhookMode === 'production' ? 'webhook-mode-btn--active' : ''}`}
              onClick={() => setWebhookMode('production')}
            >
              Production
            </button>
          </div>
        }
      />

      {/* Main Content Workspace */}
      <div>
        {/* ─── Two-Column Upload Workspace ─── */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: 20, marginBottom: 24 }}>
          {/* Card A: Consolidated Schema JSON */}
          <div className="diagram-container-card" style={{ padding: 20 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 14 }}>
                <IconCode size={18} style={{ color: 'var(--color-primary)' }} />
                <span>A. Consolidated Schema JSON</span>
              </div>
              {schemaValidation?.isValid && (
                <span
                  style={{
                    fontSize: 11,
                    padding: '2px 8px',
                    borderRadius: 12,
                    backgroundColor: '#dcfce7',
                    color: '#166534',
                    fontWeight: 700,
                  }}
                >
                  <IconCheck size={11} style={{ display: 'inline', marginRight: 3 }} />
                  VALID SCHEMA
                </span>
              )}
            </div>

            <p style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 16 }}>
              Upload the JSON downloaded from <strong>Schema Generation Agent → Visualisation</strong>. Contains full
              entities, relationships, columns, and mappings.
            </p>

            {!schemaValidation ? (
              <div
                className={`dropzone ${isSchemaDragging ? 'dropzone--active' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsSchemaDragging(true);
                }}
                onDragLeave={() => setIsSchemaDragging(false)}
                onDrop={handleSchemaDrop}
                onClick={() => schemaInputRef.current?.click()}
                style={{ padding: '28px 16px', cursor: 'pointer' }}
              >
                <input
                  ref={schemaInputRef}
                  type="file"
                  accept=".json,application/json"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    if (e.target.files && e.target.files[0]) {
                      handleSchemaFile(e.target.files[0]);
                    }
                  }}
                />
                <IconUpload className="dropzone__icon" size={32} />
                <div className="dropzone__text">
                  <strong>Click to select</strong> or drag and drop consolidated_schema.json
                </div>
                <div className="dropzone__hint">Supports valid JSON schema files (*.json)</div>
              </div>
            ) : (
              <div
                style={{
                  border: '1px solid var(--color-border)',
                  borderRadius: 8,
                  padding: 14,
                  backgroundColor: schemaValidation.isValid ? '#f8fafc' : '#fef2f2',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <IconFile size={22} style={{ color: 'var(--color-primary)' }} />
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>{schemaValidation.fileName}</div>
                      <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>
                        {(schemaValidation.fileSize / 1024).toFixed(1)} KB
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={handleRemoveSchema}
                    style={{ fontSize: 11, padding: '3px 8px' }}
                    title="Remove and upload different schema"
                  >
                    <IconTrash size={12} /> Replace
                  </button>
                </div>

                {/* Schema validation details */}
                {schemaValidation.isValid ? (
                  <div
                    style={{
                      marginTop: 12,
                      paddingTop: 10,
                      borderTop: '1px solid var(--color-border)',
                      display: 'flex',
                      gap: 16,
                      fontSize: 12,
                    }}
                  >
                    <div>
                      <span style={{ color: 'var(--color-text-tertiary)' }}>Entities:</span>{' '}
                      <strong>{schemaValidation.entitiesCount}</strong>
                    </div>
                    <div>
                      <span style={{ color: 'var(--color-text-tertiary)' }}>Relationships:</span>{' '}
                      <strong>{schemaValidation.relationshipsCount}</strong>
                    </div>
                    <div>
                      <span style={{ color: 'var(--color-text-tertiary)' }}>Columns:</span>{' '}
                      <strong>{schemaValidation.columnsCount}</strong>
                    </div>
                  </div>
                ) : (
                  <div style={{ marginTop: 10, color: '#dc2626', fontSize: 12 }}>
                    {schemaValidation.validationErrors.map((err, idx) => (
                      <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <IconWarning size={13} /> {err}
                      </div>
                    ))}
                  </div>
                )}

                {schemaValidation.validationWarnings.length > 0 && (
                  <div style={{ marginTop: 8, color: '#b45309', fontSize: 11 }}>
                    {schemaValidation.validationWarnings.map((warn, idx) => (
                      <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <IconInfo size={12} /> {warn}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Card B: Original Source Dataset Files */}
          <div className="diagram-container-card" style={{ padding: 20 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 14 }}>
                <IconTable size={18} style={{ color: 'var(--color-primary)' }} />
                <span>B. Original Source Dataset ZIP, CSV, JSON or Excel files</span>
              </div>
              <span
                style={{
                  fontSize: 11,
                  padding: '2px 8px',
                  borderRadius: 12,
                  backgroundColor: 'var(--color-bg-secondary)',
                  color: 'var(--color-text-secondary)',
                  fontWeight: 600,
                }}
              >
                {selectedZips.length} File{selectedZips.length !== 1 ? 's' : ''} Selected
              </span>
            </div>

            <p style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 16 }}>
              Upload one or more original dataset ZIP, CSV, JSON or Excel files collected via the Data Collection Agent.
            </p>

            <div
              className={`dropzone ${isZipDragging ? 'dropzone--active' : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                setIsZipDragging(true);
              }}
              onDragLeave={() => setIsZipDragging(false)}
              onDrop={handleZipDrop}
              onClick={() => zipInputRef.current?.click()}
              style={{ padding: '22px 16px', cursor: 'pointer', marginBottom: 14 }}
            >
              <input
                ref={zipInputRef}
                type="file"
                accept={DATASET_FILE_ACCEPT}
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files) {
                    handleAddZips(e.target.files);
                  }
                }}
              />
              <IconUpload className="dropzone__icon" size={28} />
              <div className="dropzone__text">
                <strong>Click to select</strong> or drag and drop ZIP, CSV, JSON or Excel files
              </div>
              <div className="dropzone__hint">Supports multiple ZIP, CSV, TSV, TXT, JSON, JSONL, NDJSON, XLSX or XLS files</div>
            </div>

            {/* List of selected source files */}
            {selectedZips.length > 0 && (
              <div style={{ marginBottom: 14 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)' }}>
                    Selected Files ({selectedZips.length})
                  </span>
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    onClick={handleExtractAllZips}
                    disabled={isExtracting}
                    style={{ fontSize: 11, padding: '3px 10px' }}
                  >
                    {isExtracting ? (
                      <>
                        <IconRefresh size={12} className="spinning" />
                        Extracting…
                      </>
                    ) : (
                      <>
                        <IconRefresh size={12} />
                        Extract &amp; Prepare Datasets
                      </>
                    )}
                  </button>
                </div>

                <div style={{ maxHeight: '160px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {selectedZips.map((zip) => (
                    <div
                      key={zip.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '6px 10px',
                        background: '#f8fafc',
                        border: '1px solid var(--color-border)',
                        borderRadius: 6,
                        fontSize: 12,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, overflow: 'hidden' }}>
                        <IconFile size={16} style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
                        <span style={{ fontWeight: 500, textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }}>
                          {zip.name}
                        </span>
                        <span style={{ fontSize: 11, color: 'var(--color-text-tertiary)', flexShrink: 0 }}>
                          ({(zip.size / 1024 / 1024).toFixed(2)} MB)
                        </span>
                      </div>
                      <button
                        type="button"
                        className="modal__close"
                        style={{ padding: 2 }}
                        onClick={() => handleRemoveZip(zip.id)}
                        title="Remove archive"
                      >
                        <IconX size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Extraction progress indicator */}
            {isExtracting && (
              <div
                style={{
                  padding: 10,
                  backgroundColor: '#eff6ff',
                  border: '1px solid #bfdbfe',
                  borderRadius: 6,
                  fontSize: 12,
                  color: '#1e40af',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                  <IconRefresh size={14} className="spinning" />
                  <strong>{extractionProgress.message}</strong>
                </div>
                <div style={{ width: '100%', height: 4, background: '#dbeafe', borderRadius: 2, overflow: 'hidden' }}>
                  <div
                    style={{
                      height: '100%',
                      background: 'var(--color-primary)',
                      width: `${(extractionProgress.current / Math.max(1, extractionProgress.total)) * 100}%`,
                      transition: 'width 0.2s',
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {/* ─── Section C: Preparation & Validation Report ─── */}
        <div className="diagram-container-card" style={{ padding: 20, marginBottom: 24 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14, flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 14 }}>
              <IconTable size={18} style={{ color: 'var(--color-primary)' }} />
              <span>C. Source Data Preparation Report</span>
            </div>
            {extractedDatasets.length > 0 && (
              <span
                style={{
                  fontSize: 11,
                  padding: '2px 8px',
                  borderRadius: 12,
                  backgroundColor: preparationReport.allDatasetsPreparedSuccessfully ? '#dcfce7' : '#fef3c7',
                  color: preparationReport.allDatasetsPreparedSuccessfully ? '#166534' : '#92400e',
                  fontWeight: 700,
                }}
              >
                {preparationReport.allDatasetsPreparedSuccessfully
                  ? 'ALL DATASETS PREPARED (100% PRESERVED)'
                  : 'PREPARATION COMPLETE WITH WARNINGS'}
              </span>
            )}
          </div>

          {/* Metrics summary cards */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
              gap: 12,
              marginBottom: 16,
            }}
          >
            <div style={{ background: '#f8fafc', padding: '10px 14px', borderRadius: 8, border: '1px solid var(--color-border)' }}>
              <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>Uploaded Files</div>
              <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--color-text-primary)' }}>
                {preparationReport.totalZipFiles}
              </div>
            </div>
            <div style={{ background: '#f8fafc', padding: '10px 14px', borderRadius: 8, border: '1px solid var(--color-border)' }}>
              <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>Sources Processed</div>
              <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--color-text-primary)' }}>
                {preparationReport.extractedArchives}
              </div>
            </div>
            <div style={{ background: '#f8fafc', padding: '10px 14px', borderRadius: 8, border: '1px solid var(--color-border)' }}>
              <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>Datasets Discovered</div>
              <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--color-text-primary)' }}>
                {preparationReport.discoveredDatasets}
              </div>
            </div>
            <div style={{ background: '#f8fafc', padding: '10px 14px', borderRadius: 8, border: '1px solid var(--color-border)' }}>
              <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>Datasets Prepared</div>
              <div style={{ fontSize: 18, fontWeight: 700, color: '#16a34a' }}>
                {preparationReport.preparedDatasets}
              </div>
            </div>
            <div style={{ background: '#f8fafc', padding: '10px 14px', borderRadius: 8, border: '1px solid var(--color-border)' }}>
              <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>Total Source Records</div>
              <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--color-text-primary)' }}>
                {preparationReport.totalRecords.toLocaleString()}
              </div>
            </div>
          </div>

          {/* Prepared Datasets Table */}
          {extractedDatasets.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '32px 16px', color: 'var(--color-text-tertiary)', fontSize: 13 }}>
              Select ZIP, CSV, JSON or Excel files above and click &ldquo;Extract &amp; Prepare Datasets&rdquo; to process source data.
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, textAlign: 'left' }}>
                <thead>
                  <tr style={{ background: '#f1f5f9', borderBottom: '2px solid var(--color-border)' }}>
                    <th style={{ padding: '8px 10px', fontWeight: 600 }}>Source Dataset</th>
                    <th style={{ padding: '8px 10px', fontWeight: 600 }}>Archive &amp; Path</th>
                    <th style={{ padding: '8px 10px', fontWeight: 600 }}>Format</th>
                    <th style={{ padding: '8px 10px', fontWeight: 600, textAlign: 'right' }}>Records</th>
                    <th style={{ padding: '8px 10px', fontWeight: 600, textAlign: 'right' }}>Columns</th>
                    <th style={{ padding: '8px 10px', fontWeight: 600 }}>Schema Mapping Hint</th>
                    <th style={{ padding: '8px 10px', fontWeight: 600 }}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {extractedDatasets.map((ds) => (
                    <tr key={ds.id} style={{ borderBottom: '1px solid var(--color-border)' }}>
                      <td style={{ padding: '8px 10px', fontWeight: 600 }}>{ds.filename}</td>
                      <td style={{ padding: '8px 10px', color: 'var(--color-text-secondary)', fontSize: 11 }}>
                        <div>{ds.archiveFilename}</div>
                        <div style={{ color: 'var(--color-text-tertiary)' }}>{ds.relativePath}</div>
                      </td>
                      <td style={{ padding: '8px 10px' }}>
                        <span
                          style={{
                            fontSize: 10,
                            padding: '1px 6px',
                            borderRadius: 4,
                            backgroundColor: '#e2e8f0',
                            fontWeight: 700,
                            textTransform: 'uppercase',
                          }}
                        >
                          {ds.format}
                        </span>
                      </td>
                      <td style={{ padding: '8px 10px', textAlign: 'right', fontWeight: 600 }}>
                        {ds.totalRecords.toLocaleString()}
                      </td>
                      <td style={{ padding: '8px 10px', textAlign: 'right' }}>{ds.totalColumns}</td>
                      <td style={{ padding: '8px 10px' }}>
                        {ds.schemaMappingHint ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <IconLink size={12} style={{ color: '#7c3aed' }} />
                            <strong style={{ color: '#5b21b6' }}>{ds.schemaMappingHint.entityName}</strong>
                            <span
                              style={{
                                fontSize: 9,
                                padding: '1px 5px',
                                borderRadius: 8,
                                backgroundColor:
                                  ds.schemaMappingHint.confidence === 'high'
                                    ? '#dcfce7'
                                    : ds.schemaMappingHint.confidence === 'medium'
                                      ? '#fef3c7'
                                      : '#f1f5f9',
                                color:
                                  ds.schemaMappingHint.confidence === 'high'
                                    ? '#166534'
                                    : ds.schemaMappingHint.confidence === 'medium'
                                      ? '#92400e'
                                      : '#475569',
                                fontWeight: 700,
                              }}
                            >
                              {ds.schemaMappingHint.confidence.toUpperCase()}
                            </span>
                          </div>
                        ) : (
                          <span style={{ color: 'var(--color-text-tertiary)', fontSize: 11 }}>Unmatched</span>
                        )}
                      </td>
                      <td style={{ padding: '8px 10px' }}>
                        <span
                          style={{
                            fontSize: 10,
                            padding: '1px 6px',
                            borderRadius: 10,
                            backgroundColor: ds.parseStatus === 'valid' ? '#dcfce7' : '#fef3c7',
                            color: ds.parseStatus === 'valid' ? '#166534' : '#92400e',
                            fontWeight: 700,
                          }}
                        >
                          {ds.parseStatus === 'valid' ? 'READY' : 'WARNING'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Skipped or Failed files alert */}
          {skippedFiles.length > 0 && (
            <div
              style={{
                marginTop: 16,
                padding: 12,
                backgroundColor: '#fffbeb',
                border: '1px solid #fde68a',
                borderRadius: 6,
                fontSize: 12,
              }}
            >
              <div style={{ fontWeight: 600, color: '#92400e', marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6 }}>
                <IconWarning size={14} />
                Skipped or Unsupported Files ({skippedFiles.length})
              </div>
              <ul style={{ margin: 0, paddingLeft: 18, color: '#78350f' }}>
                {skippedFiles.map((item, idx) => (
                  <li key={idx} style={{ marginBottom: 2 }}>
                    <strong>{item.archive}</strong> &rarr; {item.path}: {item.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {/* ─── Section D: Generate Structured Dataset Action ─── */}
        <div
          className="diagram-container-card"
          style={{
            padding: 24,
            display: 'flex',
            flexDirection: 'column',
            gap: 16,
            background: 'linear-gradient(180deg, #ffffff 0%, #f8fafc 100%)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
            <div>
              <h2 style={{ fontSize: 16, fontWeight: 700, margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
                <IconSend size={18} style={{ color: 'var(--color-primary)' }} />
                Execute U-to-S Workflow
              </h2>
              <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--color-text-secondary)' }}>
                Submits the complete consolidated schema and all extracted source datasets to the SNS Workbench U-to-S webhook.
              </p>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn--primary"
                onClick={handleSubmit}
                disabled={!canSubmit || isSubmitting}
                id="btn-generate-structured-dataset"
                style={{ padding: '10px 24px', fontSize: 14, fontWeight: 700 }}
              >
                {isSubmitting ? (
                  <>
                    <IconRefresh size={16} className="spinning" />
                    Generating Structured Dataset...
                  </>
                ) : (
                  <>
                    <IconSparkles size={16} />
                    Generate Structured Dataset
                  </>
                )}
              </button>
              <button
                type="button"
                className="btn btn--secondary"
                onClick={handleCancelRun}
                disabled={!isRunActive}
                id="btn-cancel-utos-run"
              >
                Cancel run
              </button>
              <button
                type="button"
                className="btn btn--secondary"
                onClick={handleStartNewRun}
                id="btn-start-new-run"
              >
                Start new run
              </button>
            </div>
          </div>

          {/* ─── Workflow Execution Stages Stepper ─── */}
          {(isSubmitting || isPollTimedOut || submissionResult || Boolean(runSnapshot)) && (
            <div
              style={{
                marginTop: 6,
                padding: '16px 20px',
                backgroundColor: '#ffffff',
                border: '1px solid var(--color-border)',
                borderRadius: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--color-text-primary)' }}>
                  Workflow Execution Stages
                </span>
                <span style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>
                  Current Status:{' '}
                  <strong style={{ color: currentStage === 'failed' ? '#dc2626' : currentStage === 'completed' ? '#16a34a' : 'var(--color-primary)' }}>
                    {currentStage.replace(/_/g, ' ').toUpperCase()}
                  </strong>
                </span>
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                  gap: 10,
                }}
              >
                {workflowStages.map((stage, idx) => {
                  const state = getStageState(stage.id);
                  const isCurrent = currentStage === stage.id && isSubmitting;
                  return (
                    <div
                      key={stage.id}
                      style={{
                        padding: '10px 12px',
                        borderRadius: 6,
                        border: isCurrent
                          ? '1px solid var(--color-primary)'
                          : state === 'completed'
                            ? '1px solid #bbf7d0'
                            : state === 'failed'
                              ? '1px solid #fecaca'
                              : '1px solid var(--color-border-light)',
                        backgroundColor: isCurrent
                          ? '#eff6ff'
                          : state === 'completed'
                            ? '#f0fdf4'
                            : state === 'failed'
                              ? '#fef2f2'
                              : '#f8fafc',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <span
                          style={{
                            fontSize: 10,
                            fontWeight: 700,
                            color: isCurrent
                              ? 'var(--color-primary)'
                              : state === 'completed'
                                ? '#166534'
                                : state === 'failed'
                                  ? '#dc2626'
                                  : 'var(--color-text-tertiary)',
                          }}
                        >
                          STAGE {idx + 1}
                        </span>
                        {state === 'completed' ? (
                          <IconCheck size={14} style={{ color: '#16a34a' }} />
                        ) : state === 'failed' ? (
                          <IconX size={14} style={{ color: '#dc2626' }} />
                        ) : isCurrent ? (
                          <IconRefresh size={14} className="spinning" style={{ color: 'var(--color-primary)' }} />
                        ) : (
                          <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#cbd5e1' }} />
                        )}
                      </div>
                      <div
                        style={{
                          fontSize: 12,
                          fontWeight: 600,
                          color: state === 'failed' ? '#991b1b' : 'var(--color-text-primary)',
                        }}
                      >
                        {stage.label}
                      </div>
                      <div style={{ fontSize: 10, color: 'var(--color-text-tertiary)', lineHeight: 1.3 }}>
                        {stage.desc}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* In-Flight Execution Progress & Timer */}
          {isSubmitting && (
            <div
              style={{
                marginTop: 6,
                padding: '14px 18px',
                backgroundColor: isSubmissionSlow ? '#fffbeb' : '#eff6ff',
                border: `1px solid ${isSubmissionSlow ? '#fde68a' : '#bfdbfe'}`,
                borderRadius: 8,
                fontSize: 13,
                color: isSubmissionSlow ? '#92400e' : '#1e40af',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <IconRefresh size={18} className="spinning" />
                <div>
                  <div style={{ fontWeight: 600 }}>
                    {runSnapshot?.phase === 'workflow_processing'
                      ? 'Waiting for workflow — results will appear automatically…'
                      : runSnapshot?.phase === 'fetching_results'
                        ? 'Fetching tables…'
                        : isSubmissionSlow
                          ? 'Sending batches (taking longer than expected)'
                          : 'Sending batches to SNS Workbench…'}
                  </div>
                  <div
                    style={{
                      fontSize: 12,
                      color: isSubmissionSlow ? '#b45309' : '#3b82f6',
                      marginTop: 2,
                    }}
                  >
                    {runSnapshot?.phase === 'workflow_processing'
                      ? 'All batches have been dispatched. Waiting for workflow response or Supabase Storage fallback after 90s.'
                      : runSnapshot?.phase === 'fetching_results'
                        ? (runSnapshot.stageMessage || 'Downloading generated table files…')
                        : isSubmissionSlow
                          ? `The request has been running for longer than ${Math.round(APP_CONFIG.submissionWarningAfterMs / 1000)} seconds. You can cancel remaining batches or continue waiting.`
                          : `Waiting for batch responses. Request timeout: ${Math.round(APP_CONFIG.batchRequestTimeoutMs / 1000)} seconds per batch.`}
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <span
                  style={{
                    fontSize: 13,
                    fontFamily: 'monospace',
                    fontWeight: 700,
                    background: isSubmissionSlow ? '#fef3c7' : '#dbeafe',
                    padding: '3px 9px',
                    borderRadius: 4,
                  }}
                >
                  {Math.floor(submissionElapsedSeconds / 60)
                    .toString()
                    .padStart(2, '0')}
                  :
                  {(submissionElapsedSeconds % 60).toString().padStart(2, '0')}
                </span>
                {runSnapshot?.phase === 'workflow_processing' && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    disabled={isCheckingResult}
                    onClick={() => void checkUtosSupabaseResult()}
                    style={{ fontSize: 12, padding: '3px 10px' }}
                  >
                    <IconRefresh size={12} className={isCheckingResult ? 'spinning' : ''} />
                    {isCheckingResult ? 'Checking…' : 'Check again'}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={handleCancelRun}
                  disabled={!isRunActive}
                  style={{ fontSize: 12, padding: '3px 10px' }}
                >
                  Cancel run
                </button>
              </div>
            </div>
          )}

          {isPollTimedOut && (
            <div
              role="status"
              style={{
                marginTop: 6,
                padding: '14px 18px',
                backgroundColor: '#fffbeb',
                border: '1px solid #fde68a',
                borderRadius: 8,
                fontSize: 13,
                color: '#92400e',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div>
                <div style={{ fontWeight: 700 }}>Workflow still processing</div>
                <div style={{ fontSize: 12, marginTop: 2 }}>
                  {runSnapshot?.stageMessage || 'Result files are not ready yet after 10 minutes. Click "Check again" to check Supabase Storage (no batch will be resent).'}
                </div>
              </div>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={isCheckingResult}
                onClick={() => void checkUtosSupabaseResult()}
                id="btn-check-utos-result"
              >
                <IconRefresh size={14} className={isCheckingResult ? 'spinning' : ''} />
                {isCheckingResult ? 'Checking…' : 'Check again'}
              </button>
            </div>
          )}

          {/* Validation Checklist before submit */}
          {!canSubmit && !isSubmitting && (
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12, color: 'var(--color-text-secondary)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {schemaValidation?.isValid ? (
                  <IconCheck size={14} style={{ color: '#16a34a' }} />
                ) : (
                  <IconX size={14} style={{ color: '#dc2626' }} />
                )}
                <span>Consolidated schema JSON uploaded and validated</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {extractedDatasets.length > 0 || selectedZips.length > 0 ? (
                  <IconCheck size={14} style={{ color: '#16a34a' }} />
                ) : (
                  <IconX size={14} style={{ color: '#dc2626' }} />
                )}
                <span>At least one source dataset archive uploaded</span>
              </div>
            </div>
          )}

          {/* ─── Case 0: Cancelled by user ─── */}
          {runSnapshot?.phase === 'cancelled' && !submissionResult && (
            <div
              role="status"
              style={{
                marginTop: 10,
                padding: 16,
                borderRadius: 8,
                backgroundColor: '#fffbeb',
                border: '1px solid #fde68a',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <IconWarning size={18} style={{ color: '#d97706' }} />
                <span style={{ fontWeight: 700, fontSize: 14, color: '#92400e' }}>
                  Run cancelled
                </span>
              </div>
              <div style={{ fontSize: 13, color: '#78350f', lineHeight: 1.5 }}>
                Batches already sent remain in storage. No further batches or result checks will run for this run.
              </div>
            </div>
          )}

          {/* ─── Case 1: Warning — Workflow Accepted Without Final Output ─── */}
          {submissionResult && submissionResult.status === 'warning' && (
            <div
              style={{
                marginTop: 10,
                padding: 16,
                borderRadius: 8,
                backgroundColor: '#fffbeb',
                border: '1px solid #fde68a',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <IconWarning size={18} style={{ color: '#d97706' }} />
                  <span style={{ fontWeight: 700, fontSize: 14, color: '#92400e' }}>
                    HTTP response received; result structure was not recognized
                  </span>
                </div>
                {submissionResult.executionId && (
                  <span style={{ fontSize: 11, background: '#fef3c7', color: '#92400e', padding: '2px 8px', borderRadius: 10, fontWeight: 600 }}>
                    Execution ID: {submissionResult.executionId}
                  </span>
                )}
              </div>

              <div style={{ fontSize: 13, color: '#78350f', lineHeight: 1.5, marginBottom: 12 }}>
                The final batch received an HTTP response. It will not be resent automatically; inspect or download the raw response below.
              </div>

              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                {Boolean(submissionResult.responseBody) && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => setShowRawResponseModal(true)}
                  >
                    <IconCode size={13} />
                    View Webhook Response JSON
                  </button>
                )}
              </div>
            </div>
          )}

          {/* ─── Case 2: Error — Workflow or Node Execution Failed ─── */}
          {submissionResult && submissionResult.status === 'error' && (
            <div
              style={{
                marginTop: 10,
                padding: 16,
                borderRadius: 8,
                backgroundColor: '#fef2f2',
                border: '1px solid #fecaca',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <IconWarning size={18} style={{ color: '#dc2626' }} />
                  <span style={{ fontWeight: 700, fontSize: 14, color: '#991b1b' }}>
                    Workflow Execution Failed
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {submissionResult.failedNode && (
                    <span style={{ fontSize: 11, background: '#fee2e2', color: '#991b1b', padding: '2px 8px', borderRadius: 10, fontWeight: 700 }}>
                      Failed Node: {submissionResult.failedNode}
                    </span>
                  )}
                  {submissionResult.httpStatus && (
                    <span style={{ fontSize: 11, background: '#fee2e2', color: '#991b1b', padding: '2px 8px', borderRadius: 10, fontWeight: 600 }}>
                      HTTP {submissionResult.httpStatus}
                    </span>
                  )}
                  {submissionResult.executionId && (
                    <span style={{ fontSize: 11, background: '#fee2e2', color: '#991b1b', padding: '2px 8px', borderRadius: 10 }}>
                      Execution ID: {submissionResult.executionId}
                    </span>
                  )}
                </div>
              </div>

              <div style={{ fontSize: 13, color: '#7f1d1d', marginBottom: 12, lineHeight: 1.5 }}>
                {submissionResult.errorMessage || 'An error occurred during workflow execution.'}
              </div>

              {(submissionResult.rawResponseBody || submissionResult.responseBody) ? (
                <details style={{ marginBottom: 10 }}>
                  <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600, color: '#991b1b' }}>
                    Response body
                  </summary>
                  <pre style={{ marginTop: 8, maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', background: '#fff', padding: 10, borderRadius: 6, border: '1px solid #fecaca', fontSize: 11 }}>
                    {typeof submissionResult.rawResponseBody === 'string' && submissionResult.rawResponseBody
                      ? submissionResult.rawResponseBody
                      : JSON.stringify(submissionResult.responseBody, null, 2)}
                  </pre>
                </details>
              ) : null}

              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                {Boolean(submissionResult.responseBody) && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => setShowRawResponseModal(true)}
                  >
                    <IconCode size={13} />
                    View Webhook Response JSON
                  </button>
                )}
              </div>
            </div>
          )}

          {/* ─── Case 3: Success — Output Ready ─── */}
          {submissionResult && submissionResult.status === 'success' && (
            <div
              style={{
                marginTop: 10,
                padding: 16,
                borderRadius: 8,
                backgroundColor: '#f0fdf4',
                border: '1px solid #bbf7d0',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <IconCheck size={18} style={{ color: '#16a34a' }} />
                  <span style={{ fontWeight: 700, fontSize: 14, color: '#166534' }}>
                    U-to-S Workflow Execution Succeeded
                  </span>
                </div>
                {submissionResult.executionId && (
                  <span style={{ fontSize: 11, background: '#dcfce7', color: '#166534', padding: '2px 8px', borderRadius: 10, fontWeight: 600 }}>
                    Execution ID: {submissionResult.executionId}
                  </span>
                )}
              </div>

              <div style={{ fontSize: 13, color: '#15803d', marginBottom: 12 }}>
                Structured dataset generated successfully according to the consolidated schema.
              </div>

              {hasWorkflowResult && onNavigateToCorrectedData && (
                <button type="button" className="btn btn--primary btn--sm" onClick={onNavigateToCorrectedData}>
                  <IconTable size={14} /> Result ready
                </button>
              )}

              {/* Result downloads */}
              {Boolean(submissionResult.resultDownloads && submissionResult.resultDownloads.length > 0) && (
                <div style={{ marginBottom: 12, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  {submissionResult.resultDownloads?.map((dl, idx) => (
                    <div key={idx}>
                      {dl.url ? (
                        <a
                          href={dl.url}
                          target="_blank"
                          rel="noreferrer"
                          className="btn btn--primary btn--sm"
                        >
                          <IconDownload size={14} />
                          {dl.label}
                        </a>
                      ) : dl.data !== undefined ? (
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          onClick={() => handleDownloadResultJson(dl.data, dl.filename)}
                        >
                          <IconDownload size={14} />
                          {dl.label}
                        </button>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}

              {/* View Raw Response JSON Button */}
              {Boolean(submissionResult.responseBody) && (
                <div>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => setShowRawResponseModal(true)}
                    style={{ fontSize: 11 }}
                  >
                    <IconCode size={12} />
                    View Webhook Response JSON
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {showUnrecognizedResponse && rawWorkflowResponse !== null && (
          <details open style={{ marginTop: 12, padding: 12, border: '1px solid var(--color-border)', borderRadius: 6 }}>
            <summary style={{ cursor: 'pointer', fontWeight: 700 }}>Raw final response (unrecognized)</summary>
            <button type="button" className="btn btn--secondary btn--sm" onClick={downloadRawWorkflowResponse} style={{ margin: '10px 0' }}>
              <IconDownload size={14} /> Download raw response
            </button>
            <pre style={{ maxHeight: 420, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{rawWorkflowResponse}</pre>
          </details>
        )}

        {/* ─── Section E: Batch Processing Status & Recovery ─── */}
        {batches.length > 0 && (
          <div
            className="diagram-container-card"
            style={{
              padding: 24,
              display: 'flex',
              flexDirection: 'column',
              gap: 16,
              background: '#ffffff',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
              <div>
                <h2 style={{ fontSize: 16, fontWeight: 700, margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <IconTable size={18} style={{ color: 'var(--color-primary)' }} />
                  Intelligent Batch Processing Status ({completedBatchCount}/{batches.length} Completed)
                </h2>
                <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--color-text-secondary)' }}>
                  Batches processed in chunks of up to {APP_CONFIG.batchSize.toLocaleString()} records while preserving parent-child dependencies.
                </p>
              </div>

              {retryableFailedBatchCount > 0 && (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={handleRetryFailed}
                  disabled={isSubmitting || isRetryingFailed}
                  id="btn-retry-failed-batches"
                  style={{ cursor: 'pointer' }}
                >
                  <IconRefresh size={14} className={isRetryingFailed ? 'spinning' : ''} />
                  {isRetryingFailed ? 'Retrying Failed Batches...' : `Retry Failed Batches (${retryableFailedBatchCount})`}
                </button>
              )}
            </div>

            {/* Batch Progress Bar */}
            <div style={{ width: '100%', height: 8, backgroundColor: '#f1f5f9', borderRadius: 4, overflow: 'hidden' }}>
              <div
                style={{
                  height: '100%',
                  width: `${(completedBatchCount / batches.length) * 100}%`,
                  backgroundColor: batches.some((b) => b.status === 'failed') ? '#f59e0b' : '#16a34a',
                  transition: 'width 0.3s ease',
                }}
              />
            </div>

            {retryNotice && <div role="status" style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>{retryNotice}</div>}

            {/* Batch List Table */}
            <div style={{ overflowX: 'auto', border: '1px solid var(--color-border)', borderRadius: 6 }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, textAlign: 'left' }}>
                <thead>
                  <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid var(--color-border)' }}>
                    <th style={{ padding: '8px 12px', fontWeight: 600 }}>Batch ID</th>
                    <th style={{ padding: '8px 12px', fontWeight: 600 }}>Source Table</th>
                    <th style={{ padding: '8px 12px', fontWeight: 600 }}>Target Entity</th>
                    <th style={{ padding: '8px 12px', fontWeight: 600 }}>Record Range</th>
                    <th style={{ padding: '8px 12px', fontWeight: 600 }}>Records</th>
                    <th style={{ padding: '8px 12px', fontWeight: 600 }}>Inferred</th>
                    <th style={{ padding: '8px 12px', fontWeight: 600 }}>Unresolved</th>
                    <th style={{ padding: '8px 12px', fontWeight: 600 }}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {orderedBatches.map((b, idx) => (
                    <tr
                      key={b.batchId}
                      style={{
                        borderBottom: '1px solid var(--color-border-light)',
                        backgroundColor: activeBatchIndex === idx ? '#f0fdf4' : idx % 2 === 0 ? '#ffffff' : '#fafafa',
                      }}
                    >
                      <td style={{ padding: '8px 12px', fontWeight: 600, fontFamily: 'monospace' }}>{b.id}</td>
                      <td style={{ padding: '8px 12px' }}>
                        {b.sourceTableName}
                        {b.totalRecordsInBatch === 0 && <div style={{ color: 'var(--color-text-tertiary)', fontSize: 11 }}>No records</div>}
                      </td>
                      <td style={{ padding: '8px 12px', color: 'var(--color-primary)', fontWeight: 600 }}>{b.targetEntityName}</td>
                      <td style={{ padding: '8px 12px', color: 'var(--color-text-secondary)' }}>
                        {b.recordStart.toLocaleString()} &ndash; {b.recordEnd.toLocaleString()}
                      </td>
                      <td style={{ padding: '8px 12px', fontWeight: 600 }}>{b.totalRecordsInBatch.toLocaleString()}</td>
                      <td style={{ padding: '8px 12px', color: '#059669', fontWeight: 600 }}>
                        {b.inferredCount > 0 ? `+${b.inferredCount}` : '0'}
                      </td>
                      <td style={{ padding: '8px 12px', color: b.unresolvedCount > 0 ? '#d97706' : 'var(--color-text-tertiary)' }}>
                        {b.unresolvedCount > 0 ? `${b.unresolvedCount} nulls` : '0'}
                      </td>
                      <td style={{ padding: '8px 12px' }}>
                        {b.status === 'completed' ? (
                          <span style={{ fontSize: 11, background: '#dcfce7', color: '#166534', padding: '2px 8px', borderRadius: 10, fontWeight: 700 }}>
                            Completed
                          </span>
                        ) : b.status === 'completed_unrecognized' ? (
                          <span style={{ fontSize: 11, background: '#fffbeb', color: '#92400e', padding: '2px 8px', borderRadius: 10, fontWeight: 700 }}>
                            Completed with unrecognized response
                          </span>
                        ) : b.status === 'processing' ? (
                          <span style={{ fontSize: 11, background: '#e0f2fe', color: '#0369a1', padding: '2px 8px', borderRadius: 10, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <IconRefresh size={10} className="spinning" />
                            Processing
                          </span>
                        ) : b.status === 'failed' ? (
                          <span style={{ fontSize: 11, background: '#fee2e2', color: '#991b1b', padding: '2px 8px', borderRadius: 10, fontWeight: 700 }}>
                            Failed
                          </span>
                        ) : b.status === 'cancelled' ? (
                          <span style={{ fontSize: 11, background: '#f1f5f9', color: '#475569', padding: '2px 8px', borderRadius: 10, fontWeight: 700 }}>
                            Cancelled
                          </span>
                        ) : (
                          <span style={{ fontSize: 11, background: '#f1f5f9', color: '#64748b', padding: '2px 8px', borderRadius: 10 }}>
                            Pending
                          </span>
                        )}
                        {b.errorMessage && <div style={{ marginTop: 4, maxWidth: 420, color: b.status === 'failed' ? '#991b1b' : 'var(--color-text-secondary)', whiteSpace: 'normal' }}>{b.errorMessage}</div>}
                        {b.status === 'failed' && b.responseBody && (
                          <details style={{ marginTop: 5 }}>
                            <summary style={{ cursor: 'pointer' }}>HTTP response body</summary>
                            <pre style={{ maxWidth: 520, maxHeight: 180, overflow: 'auto', whiteSpace: 'pre-wrap' }}>{b.responseBody}</pre>
                          </details>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div>
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setShowRunLog((open) => !open)}>
                {showRunLog ? 'Hide run log' : `Run log (${batchAttemptLog.length} entries)`}
              </button>
              {showRunLog && orderedBatches.map((batch) => {
                const entries = batchAttemptLog.filter((entry) => entry.batchId === batch.batchId);
                return (
                  <details key={batch.batchId} open style={{ marginTop: 8 }}>
                    <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{batch.batchId} ({entries.length})</summary>
                    <div style={{ overflowX: 'auto', marginTop: 8 }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11, textAlign: 'left' }}>
                        <thead><tr>{['Attempt', 'Start time', 'Duration', 'HTTP status', 'Response bytes', 'Outcome'].map((heading) => <th key={heading} style={{ padding: 6, borderBottom: '1px solid var(--color-border)' }}>{heading}</th>)}</tr></thead>
                        <tbody>
                          {entries.map((entry, index) => (
                            <tr key={`${entry.kind}-${entry.attempt}-${index}`}>
                              <td style={{ padding: 6 }}>{entry.kind === 'storage' ? `Storage ${entry.attempt}` : entry.attempt}</td>
                              <td style={{ padding: 6 }}>{entry.startedAt}</td>
                              <td style={{ padding: 6 }}>{entry.durationMs === undefined ? 'In progress' : `${entry.durationMs.toFixed(0)} ms`}</td>
                              <td style={{ padding: 6 }}>{entry.statusCode ?? '—'}</td>
                              <td style={{ padding: 6 }}>{entry.responseBytes?.toLocaleString() ?? '—'}</td>
                              <td style={{ padding: 6 }}>{entry.outcome}</td>
                            </tr>
                          ))}
                          {entries.length === 0 && <tr><td colSpan={6} style={{ padding: 6 }}>No requests yet.</td></tr>}
                        </tbody>
                      </table>
                    </div>
                  </details>
                );
              })}
            </div>
          </div>
        )}

        {/* ─── Section E end ─── */}
      </div>

      {/* Raw Response JSON Modal */}
      {showRawResponseModal && Boolean(submissionResult?.responseBody) && (
        <div className="modal-overlay" onClick={() => setShowRawResponseModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '840px', width: '90%' }}>
            <div className="modal__header">
              <span className="modal__title">
                <IconCode size={16} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 6 }} />
                U-to-S Workflow Response JSON
              </span>
              <button className="modal__close" onClick={() => setShowRawResponseModal(false)}>
                <IconX size={18} />
              </button>
            </div>
            <div className="modal__body">
              <pre className="json-preview" style={{ maxHeight: '60vh' }}>
                {JSON.stringify(submissionResult?.responseBody, null, 2)}
              </pre>
            </div>
            <div className="modal__footer">
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => {
                  navigator.clipboard.writeText(JSON.stringify(submissionResult?.responseBody, null, 2));
                }}
              >
                Copy to Clipboard
              </button>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => setShowRawResponseModal(false)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </PageContainer>
  );
}
