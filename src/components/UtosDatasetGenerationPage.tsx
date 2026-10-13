import { useState, useCallback, useRef, useMemo, useEffect } from 'react';
import type {
  UtosSchemaValidation,
  UtosExtractedDataset,
  UtosSkippedOrFailedFile,
  UtosPreparationReport,
  UtosSubmissionResult,
  UtosWorkflowStage,
  UtosBatch,
  UtosConsolidatedResult,
} from '../types/utos';
import {
  validateSchemaJson,
  extractAndPrepareZip,
  matchDatasetsToSchema,
  buildUtosPayload,
  buildBatchUtosPayload,
  submitUtosPayload,
  planBatches,
  transformAndValidateBatch,
  consolidateBatches,
  persistUtosJob,
  loadUtosJob,
  downloadTableCsv,
  downloadConsolidatedZip,
} from '../utils/utosProcessor';
import { UTOS_WEBHOOK_URL, UTOS_WEBHOOK_TEST_URL } from '../config';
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

interface SelectedZipFile {
  id: string;
  file: File;
  name: string;
  size: number;
}

export interface UtosDatasetGenerationPageProps {
  onNavigateToCorrectedData?: () => void;
}

export function UtosDatasetGenerationPage({
  onNavigateToCorrectedData,
}: UtosDatasetGenerationPageProps = {}) {
  // Webhook environment toggle - default to production for active continuous webhook listening
  const [webhookMode, setWebhookMode] = useState<'production' | 'test'>('production');
  const activeWebhookUrl = webhookMode === 'production' ? UTOS_WEBHOOK_URL : UTOS_WEBHOOK_TEST_URL;

  // Batch Processing & Results State
  const [batches, setBatches] = useState<UtosBatch[]>([]);
  const [activeBatchIndex, setActiveBatchIndex] = useState<number>(-1);
  const [consolidatedResult, setConsolidatedResult] = useState<UtosConsolidatedResult | null>(null);
  const [selectedPreviewTable, setSelectedPreviewTable] = useState<string>('');
  const [previewPage, setPreviewPage] = useState<number>(1);
  const previewPageSize = 10;
  const [isRetryingFailed, setIsRetryingFailed] = useState<boolean>(false);
  const [isDownloadingZip, setIsDownloadingZip] = useState<boolean>(false);


  // In-flight submission elapsed timer
  const [submissionElapsedSeconds, setSubmissionElapsedSeconds] = useState(0);

  // Workflow Execution Stage Tracking
  const [currentStage, setCurrentStage] = useState<UtosWorkflowStage>('idle');

  // ─── Section A: Schema State ───
  const [schemaValidation, setSchemaValidation] = useState<UtosSchemaValidation | null>(null);
  const schemaInputRef = useRef<HTMLInputElement | null>(null);
  const [isSchemaDragging, setIsSchemaDragging] = useState(false);

  // ─── Section B: ZIP Files State ───
  const [selectedZips, setSelectedZips] = useState<SelectedZipFile[]>([]);
  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const [isZipDragging, setIsZipDragging] = useState(false);

  // ─── Section C: Extracted Datasets & Report State ───
  const [extractedDatasets, setExtractedDatasets] = useState<UtosExtractedDataset[]>([]);
  const [skippedFiles, setSkippedFiles] = useState<UtosSkippedOrFailedFile[]>([]);
  const [isExtracting, setIsExtracting] = useState(false);
  const [extractionProgress, setExtractionProgress] = useState({ current: 0, total: 0, message: '' });
  const extractionAbortRef = useRef<AbortController | null>(null);

  // ─── Section D: Submission State ───
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submissionResult, setSubmissionResult] = useState<UtosSubmissionResult | null>(null);
  const [showRawResponseModal, setShowRawResponseModal] = useState(false);
  const submissionAbortRef = useRef<AbortController | null>(null);

  // In-flight elapsed timer effect with evidence-based stage progression
  useEffect(() => {
    let interval: ReturnType<typeof setInterval>;
    if (isSubmitting) {
      interval = setInterval(() => {
        setSubmissionElapsedSeconds((prev) => {
          const next = prev + 1;
          // When 15s+ elapse while running, we know the workflow has moved into dataset processing
          if (next >= 15) {
            setCurrentStage((stage) => (stage === 'workflow_running' ? 'processing_datasets' : stage));
          }
          return next;
        });
      }, 1000);
    }
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [isSubmitting]);

  // ─── Extraction Helper ───
  const extractZipFiles = useCallback(
    async (zips: SelectedZipFile[]) => {
      if (zips.length === 0) return [];

      setIsExtracting(true);
      setExtractionProgress({ current: 0, total: zips.length, message: 'Starting extraction…' });

      const controller = new AbortController();
      extractionAbortRef.current = controller;

      const allExtracted: UtosExtractedDataset[] = [];
      const allSkipped: UtosSkippedOrFailedFile[] = [];

      for (let i = 0; i < zips.length; i++) {
        if (controller.signal.aborted) break;

        const item = zips[i];
        setExtractionProgress({
          current: i + 1,
          total: zips.length,
          message: `Extracting ${item.name} (${i + 1}/${zips.length})…`,
        });

        try {
          const res = await extractAndPrepareZip(
            item.file,
            (msg) =>
              setExtractionProgress((prev) => ({
                ...prev,
                message: `[${i + 1}/${zips.length}] ${msg}`,
              })),
            controller.signal
          );

          allExtracted.push(...res.datasets);
          allSkipped.push(...res.skippedOrFailed);
        } catch (err) {
          allSkipped.push({
            path: item.name,
            archive: item.name,
            reason: err instanceof Error ? err.message : 'Extraction failure',
          });
        }
      }

      // Match with schema if already loaded
      const matched = matchDatasetsToSchema(allExtracted, schemaValidation?.rawSchema || null);
      setExtractedDatasets(matched);
      setSkippedFiles(allSkipped);
      setIsExtracting(false);
      return matched;
    },
    [schemaValidation]
  );

  // Restore schema across browser refresh
  useEffect(() => {
    try {
      const cached = sessionStorage.getItem('utos_cached_schema');
      if (cached) {
        const { text, name, size } = JSON.parse(cached);
        if (text && name) {
          const val = validateSchemaJson(text, name, size || 0);
          setSchemaValidation(val);
        }
      }
    } catch {
      // Ignore parse or storage errors
    }
  }, []);

  // Restore persisted U-to-S job results across browser refresh
  useEffect(() => {
    try {
      const cachedJob = loadUtosJob();
      if (cachedJob) {
        setConsolidatedResult(cachedJob);
        if (cachedJob.batches && cachedJob.batches.length > 0) {
          setBatches(cachedJob.batches);
        }
        if (cachedJob.status === 'completed') {
          setCurrentStage('completed');
        }
        const tableNames = Object.keys(cachedJob.tablesData || {});
        if (tableNames.length > 0) {
          setSelectedPreviewTable(tableNames[0]);
        }
      }
    } catch {
      // Ignore parse errors
    }
  }, []);

  // ─── Schema Handlers ───
  const handleSchemaFile = useCallback(async (file: File) => {
    try {
      const text = await file.text();
      const val = validateSchemaJson(text, file.name, file.size);
      setSchemaValidation(val);

      try {
        sessionStorage.setItem(
          'utos_cached_schema',
          JSON.stringify({ text, name: file.name, size: file.size })
        );
      } catch {
        // Ignore storage quota
      }

      // Re-run matching with existing datasets if any
      setExtractedDatasets((prev) => matchDatasetsToSchema(prev, val.rawSchema));
    } catch (err) {
      setSchemaValidation({
        isValid: false,
        rawSchema: null,
        fileName: file.name,
        fileSize: file.size,
        entitiesCount: 0,
        relationshipsCount: 0,
        columnsCount: 0,
        hasSourceMappings: false,
        hasUncertainties: false,
        validationErrors: [`Failed to read file: ${err instanceof Error ? err.message : 'Unknown read error'}`],
        validationWarnings: [],
      });
    }
  }, []);

  const handleSchemaDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsSchemaDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleSchemaFile(e.dataTransfer.files[0]);
    }
  };

  const handleRemoveSchema = () => {
    setSchemaValidation(null);
    try {
      sessionStorage.removeItem('utos_cached_schema');
    } catch {
      // Ignore
    }
    if (schemaInputRef.current) schemaInputRef.current.value = '';
    // Reset mapping hints on datasets
    setExtractedDatasets((prev) =>
      prev.map((d) => ({
        ...d,
        schemaMappingHint: undefined,
      }))
    );
  };

  // ─── ZIP Handlers ───
  const handleAddZips = useCallback(
    (files: FileList | File[]) => {
      const newFiles: SelectedZipFile[] = [];
      Array.from(files).forEach((file) => {
        if (file.name.toLowerCase().endsWith('.zip')) {
          newFiles.push({
            id: `zip-${file.name}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
            file,
            name: file.name,
            size: file.size,
          });
        }
      });

      if (newFiles.length === 0) return;

      setSelectedZips((prev) => {
        // Deduplicate by name
        const existingNames = new Set(prev.map((z) => z.name));
        const filtered = newFiles.filter((z) => !existingNames.has(z.name));
        const updated = [...prev, ...filtered];
        // Automatically extract datasets on archive selection
        setTimeout(() => {
          extractZipFiles(updated);
        }, 50);
        return updated;
      });
    },
    [extractZipFiles]
  );

  const handleZipDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsZipDragging(false);
    if (e.dataTransfer.files) {
      handleAddZips(e.dataTransfer.files);
    }
  };

  const handleRemoveZip = (id: string, name: string) => {
    setSelectedZips((prev) => prev.filter((z) => z.id !== id));
    // Remove extracted datasets that originated from this ZIP
    setExtractedDatasets((prev) => prev.filter((d) => d.archiveFilename !== name));
    setSkippedFiles((prev) => prev.filter((s) => s.archive !== name));
  };

  const handleExtractAllZips = useCallback(() => {
    return extractZipFiles(selectedZips);
  }, [extractZipFiles, selectedZips]);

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
      { id: 'preparing_input', label: '1. Preparing input data', desc: 'Validating schema and extracting source datasets' },
      { id: 'sending_request', label: '2. Sending request to SNS Workbench', desc: 'Delivering full schema JSON and source datasets' },
      { id: 'workflow_running', label: '3. Workflow running', desc: 'Request acknowledged; workflow active on workbench' },
      { id: 'processing_datasets', label: '4. Processing datasets', desc: 'Transforming source tables to schema entities' },
      { id: 'validating_output', label: '5. Validating generated output', desc: 'Inspecting response for structured dataset artifacts' },
      { id: 'completed', label: '6. Completed', desc: 'Structured dataset ready for download' },
    ],
    []
  );

  const getStageState = useCallback(
    (stageId: UtosWorkflowStage): 'pending' | 'in_progress' | 'completed' | 'failed' => {
      const stageOrder: UtosWorkflowStage[] = [
        'preparing_input',
        'sending_request',
        'workflow_running',
        'processing_datasets',
        'validating_output',
        'completed',
      ];

      if (!isSubmitting && !submissionResult) return 'pending';

      // If execution resulted in error / failure:
      if (submissionResult?.status === 'error') {
        const failedNodeLower = (submissionResult.failedNode || '').toLowerCase();
        let errorStage: UtosWorkflowStage = 'workflow_running';

        if (
          failedNodeLower.includes('2') ||
          failedNodeLower.includes('request') ||
          failedNodeLower.includes('webhook') ||
          submissionResult.httpStatus === 500 ||
          submissionResult.httpStatus === 502 ||
          submissionResult.httpStatus === 504 ||
          submissionResult.isTimeout
        ) {
          errorStage = 'workflow_running';
        } else if (
          failedNodeLower.includes('3') ||
          failedNodeLower.includes('dataset') ||
          failedNodeLower.includes('process') ||
          failedNodeLower.includes('extract')
        ) {
          errorStage = 'processing_datasets';
        } else if (
          failedNodeLower.includes('4') ||
          failedNodeLower.includes('5') ||
          failedNodeLower.includes('validate') ||
          failedNodeLower.includes('output')
        ) {
          errorStage = 'validating_output';
        } else if (currentStage !== 'failed' && currentStage !== 'idle') {
          errorStage = currentStage;
        }

        const errorIndex = stageOrder.indexOf(errorStage);
        const thisIndex = stageOrder.indexOf(stageId);
        if (thisIndex < errorIndex) return 'completed';
        if (thisIndex === errorIndex) return 'failed';
        return 'pending';
      }

      // If accepted without output (warning):
      // Evidence shows stages 1 to 5 completed and validated, but stage 6 (completed) was not fulfilled!
      if (submissionResult?.status === 'warning') {
        if (stageId === 'completed') return 'pending';
        return 'completed';
      }

      const currentIndex = stageOrder.indexOf(currentStage);
      const thisIndex = stageOrder.indexOf(stageId);

      if (thisIndex < currentIndex) return 'completed';
      if (thisIndex === currentIndex) {
        if (stageId === 'completed') {
          return submissionResult?.status === 'success' ? 'completed' : 'in_progress';
        }
        return isSubmitting ? 'in_progress' : 'completed';
      }
      return 'pending';
    },
    [isSubmitting, submissionResult, currentStage]
  );

  // ─── Submission Handler ───
  const canSubmit = useMemo(() => {
    return (
      Boolean(schemaValidation?.isValid) &&
      (extractedDatasets.length > 0 || selectedZips.length > 0) &&
      !isExtracting &&
      !isSubmitting
    );
  }, [schemaValidation, extractedDatasets, selectedZips, isExtracting, isSubmitting]);

  const executeBatchProcessing = useCallback(
    async (batchesToRun: UtosBatch[], allBatches: UtosBatch[]) => {
      if (!schemaValidation || !schemaValidation.isValid) return;

      setIsSubmitting(true);
      setCurrentStage('sending_request');

      const controller = new AbortController();
      submissionAbortRef.current = controller;

      let currentBatches = [...allBatches];

      // Build reference data lookup for foreign key validation across tables
      const referenceLookup = new Map<string, Set<unknown>>();
      currentBatches.forEach((b) => {
        if (b.records.length > 0) {
          const sample = b.records[0];
          Object.keys(sample).forEach((k) => {
            if (/id$/i.test(k)) {
              if (!referenceLookup.has(k.toLowerCase())) {
                referenceLookup.set(k.toLowerCase(), new Set());
              }
              const set = referenceLookup.get(k.toLowerCase())!;
              b.records.forEach((r) => {
                if (r[k] !== undefined && r[k] !== null) set.add(r[k]);
              });
            }
          });
        }
      });

      for (let i = 0; i < batchesToRun.length; i++) {
        if (controller.signal.aborted) break;

        const batch = batchesToRun[i];
        const overallIndex = currentBatches.findIndex((b) => b.id === batch.id);
        setActiveBatchIndex(overallIndex >= 0 ? overallIndex : i);

        // Update batch status to processing
        currentBatches = currentBatches.map((b) =>
          b.id === batch.id ? { ...b, status: 'processing' as const } : b
        );
        setBatches([...currentBatches]);
        setCurrentStage('workflow_running');

        try {
          // Send batch to webhook
          const batchPayload = buildBatchUtosPayload(schemaValidation, batch);
          const webhookResult = await submitUtosPayload(batchPayload, activeWebhookUrl, controller.signal);

          // Perform transformation, logical null handling, and referential validation
          const { records, unresolvedCount, inferredCount, issues } = transformAndValidateBatch(
            batch,
            schemaValidation.rawSchema,
            referenceLookup
          );

          // Update batch with results
          currentBatches = currentBatches.map((b) => {
            if (b.id === batch.id) {
              return {
                ...b,
                status:
                  webhookResult.status === 'success' || webhookResult.status === 'warning'
                    ? ('completed' as const)
                    : ('failed' as const),
                httpStatus: webhookResult.httpStatus,
                errorMessage: webhookResult.status === 'error' ? webhookResult.errorMessage : undefined,
                records,
                unresolvedCount,
                inferredCount,
                validationIssues: issues,
                processedAt: new Date().toISOString(),
              };
            }
            return b;
          });

          // Consolidate current progress immediately and display batch by batch
          const partialConsolidated = consolidateBatches(currentBatches, schemaValidation.rawSchema);
          setConsolidatedResult(partialConsolidated);
          persistUtosJob(partialConsolidated);
          setBatches([...currentBatches]);

          // Set default preview table if not set
          const tableNames = Object.keys(partialConsolidated.tablesData);
          if (tableNames.length > 0 && !selectedPreviewTable) {
            setSelectedPreviewTable(tableNames[0]);
          }

          setSubmissionResult(webhookResult);
        } catch (batchErr) {
          currentBatches = currentBatches.map((b) =>
            b.id === batch.id
              ? {
                  ...b,
                  status: 'failed' as const,
                  errorMessage: batchErr instanceof Error ? batchErr.message : 'Batch processing error',
                  processedAt: new Date().toISOString(),
                }
              : b
          );
          setBatches([...currentBatches]);
        }
      }

      // Final consolidation
      const finalConsolidated = consolidateBatches(currentBatches, schemaValidation.rawSchema);
      setConsolidatedResult(finalConsolidated);
      persistUtosJob(finalConsolidated);

      const hasFailures = currentBatches.some((b) => b.status === 'failed');
      if (hasFailures) {
        setCurrentStage('failed');
      } else {
        setCurrentStage('completed');
      }

      setIsSubmitting(false);
      setActiveBatchIndex(-1);
    },
    [schemaValidation, activeWebhookUrl, selectedPreviewTable]
  );

  const handleSubmit = useCallback(async () => {
    if (isSubmitting) return;
    if (!schemaValidation || !schemaValidation.isValid) return;

    setSubmissionElapsedSeconds(0);
    setIsSubmitting(true);
    setSubmissionResult(null);
    setCurrentStage('preparing_input');

    try {
      let datasetsToSubmit = extractedDatasets;

      if (datasetsToSubmit.length === 0 && selectedZips.length > 0) {
        const freshlyExtracted = await extractZipFiles(selectedZips);
        if (freshlyExtracted && freshlyExtracted.length > 0) {
          datasetsToSubmit = freshlyExtracted;
        } else {
          throw new Error('No valid dataset files could be extracted from the uploaded ZIP archives.');
        }
      }

      if (datasetsToSubmit.length === 0) {
        throw new Error('Please upload at least one valid ZIP archive containing source datasets.');
      }

      // Plan batches (~50k records preserving parent-child integrity)
      const plannedBatches = planBatches(datasetsToSubmit, schemaValidation.rawSchema, 50000);
      setBatches(plannedBatches);

      await executeBatchProcessing(plannedBatches, plannedBatches);
    } catch (err) {
      setCurrentStage('failed');
      setSubmissionResult({
        status: 'error',
        executionOutcome: 'error',
        errorMessage: err instanceof Error ? err.message : 'Unexpected submission failure',
        receivedAt: new Date().toISOString(),
      });
      setIsSubmitting(false);
    }
  }, [isSubmitting, schemaValidation, extractedDatasets, selectedZips, extractZipFiles, executeBatchProcessing]);

  const handleRetryFailed = useCallback(async () => {
    if (isSubmitting) return;
    const failedBatches = batches.filter((b) => b.status === 'failed');
    if (failedBatches.length === 0) {
      handleSubmit();
      return;
    }

    setIsRetryingFailed(true);
    await executeBatchProcessing(failedBatches, batches);
    setIsRetryingFailed(false);
  }, [isSubmitting, batches, handleSubmit, executeBatchProcessing]);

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

  return (
    <div className="visualisation-page" id="utos-dataset-generation-page">
      {/* ─── Header & Webhook Controls ─── */}
      <header className="visualisation-header-bar">
        <div className="visualisation-header-bar__left">
          <div className="page-breadcrumb">U-to-S Dataset Generation Agent / Dataset Generation</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h1 className="visualisation-title">
              <IconSparkles size={20} className="visualisation-title-icon" />
              Unstructured-to-Structured Dataset Generation
            </h1>
            <span
              style={{
                fontSize: 11,
                padding: '2px 8px',
                borderRadius: 12,
                backgroundColor: webhookMode === 'test' ? '#fef3c7' : '#dcfce7',
                color: webhookMode === 'test' ? '#92400e' : '#166534',
                fontWeight: 700,
              }}
            >
              {webhookMode === 'test' ? 'TEST WORKFLOW' : 'PRODUCTION WORKFLOW'}
            </span>
          </div>
          <p className="visualisation-subtitle" style={{ marginTop: 4 }}>
            Provide the consolidated schema JSON and original dataset ZIPs to transform multi-source files into
            structured datasets through the U-to-S workflow.
          </p>
        </div>

        {/* Webhook Environment Toggle */}
        <div className="visualisation-header-bar__actions">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              background: 'var(--color-bg-secondary)',
              borderRadius: 6,
              padding: 2,
              border: '1px solid var(--color-border)',
            }}
          >
            <button
              type="button"
              className={`btn btn--sm ${webhookMode === 'test' ? 'btn--primary' : 'btn--secondary'}`}
              style={{ padding: '3px 9px', fontSize: 11, border: 'none' }}
              onClick={() => setWebhookMode('test')}
            >
              Test Webhook
            </button>
            <button
              type="button"
              className={`btn btn--sm ${webhookMode === 'production' ? 'btn--primary' : 'btn--secondary'}`}
              style={{ padding: '3px 9px', fontSize: 11, border: 'none' }}
              onClick={() => setWebhookMode('production')}
            >
              Production
            </button>
          </div>
        </div>
      </header>

      {/* Main Content Workspace */}
      <div className="visualisation-content-wrapper" style={{ paddingBottom: 40 }}>
        {/* Active Webhook Notification */}
        <div
          style={{
            marginBottom: 20,
            padding: '8px 14px',
            backgroundColor: '#f8fafc',
            border: '1px solid var(--color-border)',
            borderRadius: 6,
            fontSize: 12,
            color: 'var(--color-text-secondary)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 6,
          }}
        >
          <div>
            <strong>Active Target Webhook:</strong>{' '}
            <code style={{ fontSize: 11, background: '#e2e8f0', padding: '1px 5px', borderRadius: 4 }}>
              {activeWebhookUrl}
            </code>
          </div>
          <span style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>
            Configured via .env ({webhookMode === 'test' ? 'VITE_UTOS_WORKFLOW_WEBHOOK_TEST_URL' : 'VITE_UTOS_WORKFLOW_WEBHOOK_URL'})
          </span>
        </div>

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

          {/* Card B: Original Source Dataset ZIP Files */}
          <div className="diagram-container-card" style={{ padding: 20 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 14 }}>
                <IconTable size={18} style={{ color: 'var(--color-primary)' }} />
                <span>B. Original Source Dataset ZIP Files</span>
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
                {selectedZips.length} ZIP{selectedZips.length !== 1 ? 's' : ''} Selected
              </span>
            </div>

            <p style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 16 }}>
              Upload one or more original dataset ZIP archives collected via the Data Collection Agent.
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
                accept=".zip,application/zip"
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
                <strong>Click to select</strong> or drag and drop ZIP archives
              </div>
              <div className="dropzone__hint">Supports multiple archives (*.zip) containing CSV, TSV, JSON, SQL, or TXT</div>
            </div>

            {/* List of selected ZIPs */}
            {selectedZips.length > 0 && (
              <div style={{ marginBottom: 14 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)' }}>
                    Selected Archives ({selectedZips.length})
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
                        onClick={() => handleRemoveZip(zip.id, zip.name)}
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
              <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>ZIP Archives</div>
              <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--color-text-primary)' }}>
                {preparationReport.totalZipFiles}
              </div>
            </div>
            <div style={{ background: '#f8fafc', padding: '10px 14px', borderRadius: 8, border: '1px solid var(--color-border)' }}>
              <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>Archives Extracted</div>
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
              Select ZIP archives above and click &ldquo;Extract &amp; Prepare Datasets&rdquo; to process source data.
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
          </div>

          {/* ─── Workflow Execution Stages Stepper ─── */}
          {(isSubmitting || submissionResult) && (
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
                backgroundColor: submissionElapsedSeconds >= 180 ? '#fffbeb' : '#eff6ff',
                border: `1px solid ${submissionElapsedSeconds >= 180 ? '#fde68a' : '#bfdbfe'}`,
                borderRadius: 8,
                fontSize: 13,
                color: submissionElapsedSeconds >= 180 ? '#92400e' : '#1e40af',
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
                    {submissionElapsedSeconds >= 180
                      ? 'Execution may have stalled'
                      : 'Executing U-to-S Workflow on SNS Workbench…'}
                  </div>
                  <div
                    style={{
                      fontSize: 12,
                      color: submissionElapsedSeconds >= 180 ? '#b45309' : '#3b82f6',
                      marginTop: 2,
                    }}
                  >
                    {submissionElapsedSeconds >= 180
                      ? 'Execution may have stalled. The workflow duration has exceeded 3 minutes without a final response. You can cancel and retry, check status, or continue waiting.'
                      : 'Delivering full schema JSON and source datasets. Execution typically completes in 1–3 minutes.'}
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <span
                  style={{
                    fontSize: 13,
                    fontFamily: 'monospace',
                    fontWeight: 700,
                    background: submissionElapsedSeconds >= 180 ? '#fef3c7' : '#dbeafe',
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
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => submissionAbortRef.current?.abort()}
                  style={{ fontSize: 12, padding: '3px 10px' }}
                >
                  Cancel Run
                </button>
                {submissionElapsedSeconds >= 180 && (
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    onClick={() => {
                      submissionAbortRef.current?.abort();
                      setTimeout(() => handleSubmit(), 200);
                    }}
                    style={{ fontSize: 12, padding: '3px 10px' }}
                  >
                    Cancel &amp; Retry
                  </button>
                )}
              </div>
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
                    Workflow Accepted, but Final Result Has Not Been Received
                  </span>
                </div>
                {submissionResult.executionId && (
                  <span style={{ fontSize: 11, background: '#fef3c7', color: '#92400e', padding: '2px 8px', borderRadius: 10, fontWeight: 600 }}>
                    Execution ID: {submissionResult.executionId}
                  </span>
                )}
              </div>

              <div style={{ fontSize: 13, color: '#78350f', lineHeight: 1.5, marginBottom: 12 }}>
                SNS Workbench confirmed receipt of the schema and dataset payload (HTTP 200), but the workflow returned no structured dataset records or file artifacts in the response body. If this workflow is configured to execute asynchronously, the generation may still be running in the background.
              </div>

              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={handleRetryFailed}
                  disabled={isSubmitting || isRetryingFailed}
                  id="btn-retry-execution-warning"
                  style={{ cursor: 'pointer' }}
                >
                  <IconRefresh size={13} className={isRetryingFailed ? 'spinning' : ''} />
                  {isRetryingFailed ? 'Retrying Failed Batches...' : 'Retry Execution'}
                </button>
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

              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={handleRetryFailed}
                  disabled={isSubmitting || isRetryingFailed}
                  id="btn-retry-execution-error"
                  style={{ cursor: 'pointer' }}
                >
                  <IconRefresh size={13} className={isRetryingFailed ? 'spinning' : ''} />
                  {isRetryingFailed ? 'Retrying Failed Batches...' : 'Retry Execution'}
                </button>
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
                  Intelligent Batch Processing Status ({batches.filter((b) => b.status === 'completed').length}/{batches.length} Batches Completed)
                </h2>
                <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--color-text-secondary)' }}>
                  Batches processed in chunks of ~50,000 records preserving referential integrity and parent-child dependencies.
                </p>
              </div>

              {batches.some((b) => b.status === 'failed') && (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={handleRetryFailed}
                  disabled={isSubmitting || isRetryingFailed}
                  id="btn-retry-failed-batches"
                  style={{ cursor: 'pointer' }}
                >
                  <IconRefresh size={14} className={isRetryingFailed ? 'spinning' : ''} />
                  {isRetryingFailed ? 'Retrying Failed Batches...' : `Retry Failed Batches (${batches.filter((b) => b.status === 'failed').length})`}
                </button>
              )}
            </div>

            {/* Batch Progress Bar */}
            <div style={{ width: '100%', height: 8, backgroundColor: '#f1f5f9', borderRadius: 4, overflow: 'hidden' }}>
              <div
                style={{
                  height: '100%',
                  width: `${(batches.filter((b) => b.status === 'completed').length / batches.length) * 100}%`,
                  backgroundColor: batches.some((b) => b.status === 'failed') ? '#f59e0b' : '#16a34a',
                  transition: 'width 0.3s ease',
                }}
              />
            </div>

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
                  {batches.map((b, idx) => (
                    <tr
                      key={b.id}
                      style={{
                        borderBottom: '1px solid var(--color-border-light)',
                        backgroundColor: activeBatchIndex === idx ? '#f0fdf4' : idx % 2 === 0 ? '#ffffff' : '#fafafa',
                      }}
                    >
                      <td style={{ padding: '8px 12px', fontWeight: 600, fontFamily: 'monospace' }}>{b.id}</td>
                      <td style={{ padding: '8px 12px' }}>{b.sourceTableName}</td>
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
                        ) : b.status === 'processing' ? (
                          <span style={{ fontSize: 11, background: '#e0f2fe', color: '#0369a1', padding: '2px 8px', borderRadius: 10, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <IconRefresh size={10} className="spinning" />
                            Processing
                          </span>
                        ) : b.status === 'failed' ? (
                          <span style={{ fontSize: 11, background: '#fee2e2', color: '#991b1b', padding: '2px 8px', borderRadius: 10, fontWeight: 700 }}>
                            Failed
                          </span>
                        ) : (
                          <span style={{ fontSize: 11, background: '#f1f5f9', color: '#64748b', padding: '2px 8px', borderRadius: 10 }}>
                            Pending
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ─── Section F: Structured Results & Paginated Table Inspector ─── */}
        {consolidatedResult && consolidatedResult.totalTargetRecords > 0 && (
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
                  <IconSparkles size={18} style={{ color: 'var(--color-primary)' }} />
                  Consolidated Structured Results ({consolidatedResult.totalTargetRecords.toLocaleString()} Total Records)
                </h2>
                <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--color-text-secondary)' }}>
                  Inspect actual transformed schema records with validated logical null handling and referential integrity.
                </p>
              </div>

              {/* Downloads Toolbar */}
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                {selectedPreviewTable && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => {
                      const records = consolidatedResult.tablesData[selectedPreviewTable] || [];
                      downloadTableCsv(selectedPreviewTable, records);
                    }}
                    id={`btn-download-csv-${selectedPreviewTable}`}
                    style={{ cursor: 'pointer' }}
                  >
                    <IconDownload size={14} />
                    Download {selectedPreviewTable} (CSV)
                  </button>
                )}

                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={async () => {
                    setIsDownloadingZip(true);
                    try {
                      await downloadConsolidatedZip(consolidatedResult);
                    } finally {
                      setIsDownloadingZip(false);
                    }
                  }}
                  disabled={isDownloadingZip || isSubmitting}
                  id="btn-download-consolidated-zip"
                  style={{ cursor: 'pointer' }}
                >
                  <IconDownload size={14} className={isDownloadingZip ? 'spinning' : ''} />
                  {isDownloadingZip ? 'Generating ZIP...' : 'Download Consolidated Datasets (ZIP)'}
                </button>

                {onNavigateToCorrectedData && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={onNavigateToCorrectedData}
                    id="btn-nav-to-corrected-structured-data"
                    style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                  >
                    <IconTable size={14} />
                    <span>View in Corrected Structured Data &rarr;</span>
                  </button>
                )}
              </div>
            </div>

            {/* Validation & Null Resolution Summary Cards */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                gap: 12,
              }}
            >
              <div style={{ padding: 12, borderRadius: 6, backgroundColor: '#f8fafc', border: '1px solid var(--color-border)' }}>
                <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)', fontWeight: 600 }}>TOTAL PROCESSED</div>
                <div style={{ fontSize: 20, fontWeight: 700, color: 'var(--color-text-primary)', marginTop: 4 }}>
                  {consolidatedResult.totalTargetRecords.toLocaleString()}
                </div>
              </div>

              <div style={{ padding: 12, borderRadius: 6, backgroundColor: '#f0fdf4', border: '1px solid #bbf7d0' }}>
                <div style={{ fontSize: 11, color: '#166534', fontWeight: 600 }}>DERIVED / INFERRED VALUES</div>
                <div style={{ fontSize: 20, fontWeight: 700, color: '#16a34a', marginTop: 4 }}>
                  {consolidatedResult.validationReport.totalInferredValues.toLocaleString()}
                </div>
                <div style={{ fontSize: 10, color: '#15803d', marginTop: 2 }}>Logically resolved from schema</div>
              </div>

              <div style={{ padding: 12, borderRadius: 6, backgroundColor: '#fffbeb', border: '1px solid #fde68a' }}>
                <div style={{ fontSize: 11, color: '#92400e', fontWeight: 600 }}>UNRESOLVED NULLS</div>
                <div style={{ fontSize: 20, fontWeight: 700, color: '#d97706', marginTop: 4 }}>
                  {consolidatedResult.validationReport.totalUnresolvedNulls.toLocaleString()}
                </div>
                <div style={{ fontSize: 10, color: '#b45309', marginTop: 2 }}>Retained as null (flagged for review)</div>
              </div>

              <div style={{ padding: 12, borderRadius: 6, backgroundColor: '#f8fafc', border: '1px solid var(--color-border)' }}>
                <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)', fontWeight: 600 }}>REFERENTIAL INTEGRITY</div>
                <div style={{ fontSize: 14, fontWeight: 700, color: consolidatedResult.validationReport.referentialIntegrityViolations === 0 ? '#16a34a' : '#dc2626', marginTop: 8 }}>
                  {consolidatedResult.validationReport.referentialIntegrityViolations === 0
                    ? '100% Relationships Valid'
                    : `${consolidatedResult.validationReport.referentialIntegrityViolations} Unmatched FKs`}
                </div>
              </div>
            </div>

            {/* Target Tables Navigation Tabs */}
            <div style={{ display: 'flex', gap: 6, overflowX: 'auto', borderBottom: '1px solid var(--color-border)', paddingBottom: 6 }}>
              {Object.keys(consolidatedResult.tablesData).map((tableName) => {
                const count = (consolidatedResult.tablesData[tableName] || []).length;
                const isSelected = selectedPreviewTable === tableName;
                return (
                  <button
                    key={tableName}
                    type="button"
                    onClick={() => {
                      setSelectedPreviewTable(tableName);
                      setPreviewPage(1);
                    }}
                    style={{
                      padding: '6px 14px',
                      borderRadius: 6,
                      border: isSelected ? '1px solid var(--color-primary)' : '1px solid var(--color-border)',
                      backgroundColor: isSelected ? 'var(--color-primary)' : '#ffffff',
                      color: isSelected ? '#ffffff' : 'var(--color-text-primary)',
                      fontWeight: 600,
                      fontSize: 12,
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <span>{tableName}</span>
                    <span
                      style={{
                        fontSize: 10,
                        backgroundColor: isSelected ? 'rgba(255,255,255,0.25)' : '#f1f5f9',
                        color: isSelected ? '#ffffff' : '#475569',
                        padding: '1px 6px',
                        borderRadius: 8,
                      }}
                    >
                      {count.toLocaleString()}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Selected Table Preview */}
            {selectedPreviewTable && (
              <div>
                {(() => {
                  const tableRows = consolidatedResult.tablesData[selectedPreviewTable] || [];
                  const columns = tableRows.length > 0 ? Object.keys(tableRows[0]) : [];
                  const totalPages = Math.ceil(tableRows.length / previewPageSize) || 1;
                  const currentPageRows = tableRows.slice(
                    (previewPage - 1) * previewPageSize,
                    previewPage * previewPageSize
                  );

                  return (
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, fontSize: 12 }}>
                        <span style={{ color: 'var(--color-text-secondary)' }}>
                          Showing records {(previewPage - 1) * previewPageSize + 1} &ndash;{' '}
                          {Math.min(previewPage * previewPageSize, tableRows.length)} of {tableRows.length.toLocaleString()} in table{' '}
                          <strong>{selectedPreviewTable}</strong>
                        </span>

                        {/* Pagination Buttons */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <button
                            type="button"
                            className="btn btn--secondary btn--sm"
                            onClick={() => setPreviewPage((p) => Math.max(1, p - 1))}
                            disabled={previewPage <= 1}
                            style={{ padding: '2px 8px', fontSize: 11 }}
                          >
                            &larr; Prev
                          </button>
                          <span style={{ fontSize: 11, fontWeight: 600 }}>
                            Page {previewPage} of {totalPages}
                          </span>
                          <button
                            type="button"
                            className="btn btn--secondary btn--sm"
                            onClick={() => setPreviewPage((p) => Math.min(totalPages, p + 1))}
                            disabled={previewPage >= totalPages}
                            style={{ padding: '2px 8px', fontSize: 11 }}
                          >
                            Next &rarr;
                          </button>
                        </div>
                      </div>

                      <div style={{ overflowX: 'auto', border: '1px solid var(--color-border)', borderRadius: 6 }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, textAlign: 'left' }}>
                          <thead>
                            <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid var(--color-border)' }}>
                              {columns.map((col) => (
                                <th key={col} style={{ padding: '8px 12px', fontWeight: 600, whiteSpace: 'nowrap' }}>
                                  {col}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {currentPageRows.map((row, rowIdx) => (
                              <tr
                                key={rowIdx}
                                style={{
                                  borderBottom: '1px solid var(--color-border-light)',
                                  backgroundColor: rowIdx % 2 === 0 ? '#ffffff' : '#fafafa',
                                }}
                              >
                                {columns.map((col) => {
                                  const val = row[col];
                                  const isUnresolved = val === null || val === undefined;

                                  return (
                                    <td key={col} style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>
                                      {isUnresolved ? (
                                        <span
                                          style={{
                                            fontSize: 10,
                                            background: '#fef3c7',
                                            color: '#92400e',
                                            padding: '2px 6px',
                                            borderRadius: 4,
                                            fontWeight: 600,
                                          }}
                                        >
                                          [Unresolved]
                                        </span>
                                      ) : (
                                        String(val)
                                      )}
                                    </td>
                                  );
                                })}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}
          </div>
        )}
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
    </div>
  );
}
