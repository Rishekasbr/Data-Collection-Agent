import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import type { UploadedFile, DatasetInfo, SubmissionResult, CollectionRunContext } from './types';
import { allocateDatasetName, parseUploadedDatasetFile, stripFileExtension } from './utils/datasetFileParser';
import { Navbar } from './components/Navbar';
import { Sidebar, type ActiveNavPage } from './components/Sidebar';
import { DataGenerationChatPage } from './components/DataGenerationChatPage';
import { CollectedDatasetsPage } from './components/CollectedDatasetsPage';
import { SchemaUploadPage } from './components/SchemaUploadPage';
import { SchemaVisualisationPage } from './components/SchemaVisualisationPage';
import { SchemaExplorerPage } from './components/SchemaExplorerPage';
import { UtosDatasetGenerationPage } from './components/UtosDatasetGenerationPage';
import { CorrectedStructuredDataPage } from './components/CorrectedStructuredDataPage.tsx';
import {
  clearLegacySchemaCacheOnce,
  fetchSchemaRunsWithStatus,
  saveSchemaRun,
  type SchemaRunRecord,
} from './utils/supabaseClient';
import { describeResponseTopLevelKeys, normalizeConsolidatedSchema } from './utils/schemaNormalizer';
import type { WorkflowResultEnvelope } from './types/utos';
import {
  clearWorkflowResult,
  loadWorkflowResult,
  restoreLatestWorkflowResult,
  restoreUtosRun,
  saveWorkflowResult,
  setUtosRunResultSink,
  subscribeUtosRun,
  subscribeWorkflowResult,
} from './utils/workflowResultStore';

let datasetIdCounter = 1;

const VALID_NAV_PAGES: readonly ActiveNavPage[] = [
  'data_gen_chat',
  'data_gen_datasets',
  'schema_gen_upload',
  'schema_gen_visualisation',
  'schema_gen_explorer',
  'utos_dataset_generation',
  'corrected_structured_data',
];

function isValidNavPage(value: string | null): value is ActiveNavPage {
  return Boolean(value && (VALID_NAV_PAGES as readonly string[]).includes(value));
}

function readInitialRouteState(): {
  page: ActiveNavPage;
  runContext: CollectionRunContext | null;
} {
  if (typeof window === 'undefined') {
    return { page: 'data_gen_chat', runContext: null };
  }
  const params = new URLSearchParams(window.location.search);
  const runParam = params.get('run')?.trim() || '';
  const pageParam = params.get('page');

  if (runParam) {
    return {
      page: 'data_gen_datasets',
      runContext: {
        runId: runParam,
        topic: '',
        timestamp: '',
      },
    };
  }

  return {
    page: isValidNavPage(pageParam) ? pageParam : 'data_gen_chat',
    runContext: null,
  };
}

function App() {
  const initialRoute = useMemo(() => readInitialRouteState(), []);
  const [activePage, setActivePage] = useState<ActiveNavPage>(initialRoute.page);
  const [focusedDiagramEntity, setFocusedDiagramEntity] = useState<string | null>(null);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [topicFilterForDatasets, setTopicFilterForDatasets] = useState<string>('');
  const [activeCollectionRun, setActiveCollectionRun] = useState<CollectionRunContext | null>(
    initialRoute.runContext
  );

  // Sync active page and ?run=... query parameter in URL so refresh preserves state
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    params.set('page', activePage);
    if (activePage === 'data_gen_datasets' && activeCollectionRun?.runId) {
      params.set('run', activeCollectionRun.runId);
    } else {
      params.delete('run');
    }
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`;
    if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
      window.history.replaceState(null, '', nextUrl);
    }
  }, [activePage, activeCollectionRun]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      const route = readInitialRouteState();
      setActivePage(route.page);
      setActiveCollectionRun(route.runContext);
      setTopicFilterForDatasets('');
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // ─── Manual Dataset Upload State (Preserved across all navigation) ─
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFile[]>([]);
  const [datasets, setDatasets] = useState<DatasetInfo[]>([]);

  // Ensure previously persisted schema goals are never restored
  useEffect(() => {
    try {
      localStorage.removeItem('dc_agent_user_requirements');
    } catch {
      // Ignored
    }
  }, []);
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingMessage, setProcessingMessage] = useState('');
  const [processingProgress, setProcessingProgress] = useState(0);
  const [submissionResult, setSubmissionResult] = useState<SubmissionResult | null>(null);
  const [historyRuns, setHistoryRuns] = useState<SchemaRunRecord[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [isLoadingHistory, setIsLoadingHistory] = useState<boolean>(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [workflowResult, setWorkflowResult] = useState<WorkflowResultEnvelope | null>(null);
  const [workflowPersistenceError, setWorkflowPersistenceError] = useState<string | null>(null);
  const workflowRevisionRef = useRef(0);
  const lastAutoNavigatedRunIdRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const handleWorkflowResult = useCallback(async (envelope: WorkflowResultEnvelope | null) => {
    workflowRevisionRef.current++;
    setWorkflowPersistenceError(null);
    if (!envelope) {
      setWorkflowResult(null);
      await clearWorkflowResult();
      return;
    }
    setWorkflowResult(envelope);
    try {
      await saveWorkflowResult(envelope);
      const verified = await loadWorkflowResult(envelope.result?.run_id);
      const expectedEntities = Object.keys(envelope.result?.tables || {}).sort();
      const storedEntities = Object.keys(verified?.result?.tables || {}).sort();
      const verifiedResult = verified && JSON.stringify(expectedEntities) === JSON.stringify(storedEntities) &&
        (envelope.result === null || expectedEntities.every((entity) =>
          verified.result?.tables[entity]?.length === envelope.result?.tables[entity]?.length
        ));
      const verifiedRaw = envelope.rawResponse === undefined || verified?.rawResponse !== undefined;
      if (!verified || !verifiedResult || !verifiedRaw) {
        throw new Error('IndexedDB read-back did not match the saved workflow response.');
      }
      setWorkflowPersistenceError(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not persist the workflow result to IndexedDB.';
      setWorkflowPersistenceError(message);
      console.error('Workflow result remains available in memory but IndexedDB persistence failed.', error);
    }
  }, []);

  useEffect(() => {
    setUtosRunResultSink(handleWorkflowResult);
    void restoreUtosRun();
    void restoreLatestWorkflowResult();
    const unsubResult = subscribeWorkflowResult(({ envelope, persistenceError }) => {
      if (envelope !== undefined) setWorkflowResult(envelope);
      if (persistenceError !== undefined) setWorkflowPersistenceError(persistenceError);
    });
    let isInitialRunEvent = true;
    const unsubRun = subscribeUtosRun((snap) => {
      if (!snap) {
        lastAutoNavigatedRunIdRef.current = null;
        isInitialRunEvent = false;
        return;
      }
      if (isInitialRunEvent && snap.phase === 'completed' && snap.hasWorkflowResult) {
        lastAutoNavigatedRunIdRef.current = snap.runId;
        isInitialRunEvent = false;
        return;
      }
      isInitialRunEvent = false;
      const allSubmitted = snap.phase !== 'cancelled' && snap.batches.length > 0 && snap.batches.every(
        (batch) => batch.status === 'completed' || batch.status === 'completed_unrecognized'
      );
      if (allSubmitted && lastAutoNavigatedRunIdRef.current !== snap.runId) {
        lastAutoNavigatedRunIdRef.current = snap.runId;
        setActivePage('corrected_structured_data');
      }
    });
    return () => {
      unsubResult();
      unsubRun();
    };
  }, [handleWorkflowResult]);

  const loadHistory = useCallback(async () => {
    setIsLoadingHistory(true);
    setHistoryError(null);
    try {
      const res = await fetchSchemaRunsWithStatus();
      setHistoryRuns(res.runs);
      if (res.error) setHistoryError(res.error);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'Failed to load run history');
    } finally {
      setIsLoadingHistory(false);
    }
  }, []);

  useEffect(() => {
    clearLegacySchemaCacheOnce();
    loadHistory();
  }, [loadHistory]);

  // ─── File management ──────────────────────────────────────
  const handleFilesChange = useCallback((files: UploadedFile[]) => {
    setUploadedFiles(files);
  }, []);

  // ─── Processing ───────────────────────────────────────────
  const handleProcess = useCallback(async () => {
    const validFiles = uploadedFiles.filter((f) => f.status === 'valid');
    if (validFiles.length === 0) return;

    const completedZipNames = new Set(
      datasets
        .filter((d) => d.processing_status === 'complete')
        .map((d) => d.original_zip_filename)
    );

    const unprocessedFiles = validFiles.filter(
      (f) => !completedZipNames.has(f.name)
    );

    const filesToProcess =
      unprocessedFiles.length > 0 ? unprocessedFiles : validFiles;

    setIsProcessing(true);
    setProcessingProgress(0);

    const controller = new AbortController();
    abortRef.current = controller;
    const total = filesToProcess.length;
    const usedDatasetNames = new Set<string>(
      datasets
        .filter((d) => !filesToProcess.some((f) => f.name === d.original_zip_filename))
        .map((d) => d.dataset_name)
    );
    const usedTableNames = new Set<string>();

    for (let i = 0; i < filesToProcess.length; i++) {
      if (controller.signal.aborted) break;

      const uploadedFile = filesToProcess[i];
      const datasetName = allocateDatasetName(
        stripFileExtension(uploadedFile.name),
        usedDatasetNames
      );

      setProcessingMessage(
        `Processing ${i + 1} of ${total}: ${uploadedFile.name}…`
      );
      setProcessingProgress((i / total) * 100);

      const datasetInfo: DatasetInfo = {
        id: `ds-${datasetIdCounter++}`,
        dataset_name: datasetName,
        original_zip_filename: uploadedFile.name,
        table_count: 0,
        tables: [],
        skipped_files: [],
        nested_archives: [],
        processing_status: 'extracting',
        excluded: false,
      };

      try {
        const parsed = await parseUploadedDatasetFile(uploadedFile.file, {
          onProgress: (msg) => setProcessingMessage(`[${i + 1}/${total}] ${msg}`),
          abortSignal: controller.signal,
          usedNames: usedTableNames,
        });

        if (controller.signal.aborted) break;

        datasetInfo.skipped_files = parsed.skippedFiles;
        datasetInfo.nested_archives = parsed.nestedArchives;
        datasetInfo.tables = parsed.datasets.map((item) => item.tableInfo);
        datasetInfo.table_count = datasetInfo.tables.length;

        if (parsed.errors.length > 0 && datasetInfo.tables.length === 0) {
          datasetInfo.processing_status = 'error';
          datasetInfo.processing_error = parsed.errors[0];
        } else {
          datasetInfo.processing_status = 'complete';
          if (parsed.errors.length > 0) {
            datasetInfo.processing_error = parsed.errors.join(' | ');
          }
        }
      } catch (err) {
        if (controller.signal.aborted) {
          datasetInfo.processing_status = 'cancelled';
          datasetInfo.processing_error = 'Processing cancelled by user.';
        } else {
          datasetInfo.processing_status = 'error';
          datasetInfo.processing_error =
            err instanceof Error ? err.message : 'Unknown error during extraction.';
        }
      }

      setDatasets((prev) => {
        const existingIndex = prev.findIndex(
          (d) => d.original_zip_filename === datasetInfo.original_zip_filename
        );
        if (existingIndex >= 0) {
          const updated = [...prev];
          updated[existingIndex] = datasetInfo;
          return updated;
        }
        return [...prev, datasetInfo];
      });

      setProcessingProgress(((i + 1) / total) * 100);
    }

    setIsProcessing(false);
    setProcessingMessage('');
    abortRef.current = null;
  }, [uploadedFiles, datasets]);

  const handleToggleDatasetSelect = useCallback((id: string) => {
    setDatasets((prev) =>
      prev.map((ds) => (ds.id === id ? { ...ds, excluded: !ds.excluded } : ds))
    );
  }, []);

  const handleSelectAllDatasets = useCallback(() => {
    setDatasets((prev) => prev.map((ds) => ({ ...ds, excluded: false })));
  }, []);

  const handleDeselectAllDatasets = useCallback(() => {
    setDatasets((prev) => prev.map((ds) => ({ ...ds, excluded: true })));
  }, []);

  const handleUpdateDataset = useCallback(
    (id: string, updates: Partial<DatasetInfo>) => {
      setDatasets((prev) =>
        prev.map((ds) => (ds.id === id ? { ...ds, ...updates } : ds))
      );
    },
    []
  );

  const handleToggleTableExclude = useCallback(
    (datasetId: string, relativePath: string) => {
      setDatasets((prev) =>
        prev.map((ds) => {
          if (ds.id !== datasetId) return ds;
          return {
            ...ds,
            tables: ds.tables.map((t) =>
              t.relative_path === relativePath
                ? { ...t, excluded: !t.excluded }
                : t
            ),
          };
        })
      );
    },
    []
  );

  const handleRemoveDataset = useCallback((id: string) => {
    setDatasets((prev) => {
      const dsToRemove = prev.find((d) => d.id === id);
      if (dsToRemove) {
        setUploadedFiles((files) =>
          files.filter((f) => f.name !== dsToRemove.original_zip_filename)
        );
      }
      return prev.filter((ds) => ds.id !== id);
    });
  }, []);

  const handleCancel = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const handleSubmissionStart = useCallback(() => { }, []);

  const lastSavedExecutionRef = useRef<string | null>(null);

  const handleSubmissionComplete = useCallback(
    async (result: SubmissionResult) => {
      if (result.status === 'success') {
        const normalized = normalizeConsolidatedSchema(result.responseBody, undefined, datasets);
        if (!normalized || normalized.entities.length === 0) {
          const topKeys = describeResponseTopLevelKeys(result.responseBody);
          const emptyErrResult: SubmissionResult = {
            ...result,
            status: 'error',
            errorMessage: `Workflow completed, but no entities were found in the response. Top-level keys: ${topKeys}`,
          };
          setSubmissionResult(emptyErrResult);
          return;
        }

        setSubmissionResult(result);

        // Extract workflow execution ID or fallback to executionId/id
        const bodyObj =
          result.responseBody && typeof result.responseBody === 'object'
            ? (result.responseBody as Record<string, unknown>)
            : {};
        const executionId = String(
          bodyObj.executionId ||
            bodyObj.execution_id ||
            bodyObj.workflow_execution_id ||
            bodyObj.id ||
            result.executionId ||
            `exec-${Date.now()}`
        );

        // Prevent duplicate saves on retries or re-renders
        if (lastSavedExecutionRef.current && lastSavedExecutionRef.current === executionId) {
          return;
        }
        lastSavedExecutionRef.current = executionId;

        const existingSuccessRuns = historyRuns.filter((r) => r.status === 'success').length;
        const runNumber = existingSuccessRuns + 1;
        const runId = `run-${Date.now()}`;

        const newRecord: SchemaRunRecord = {
          id: runId,
          workflow_execution_id: executionId,
          schema_name: `Consolidated Schema — Run ${String(runNumber).padStart(3, '0')}`,
          source_dataset_names: datasets.map((d) => d.dataset_name),
          source_table_count: normalized.entities.length,
          consolidated_entity_count: normalized.summary.total_entities,
          column_count: normalized.summary.total_columns,
          relationship_count: normalized.summary.total_relationships,
          schema_json: result.responseBody,
          status: 'success',
          created_at: new Date().toISOString(),
        };

        await saveSchemaRun(newRecord);
        setSelectedRunId(runId);
        loadHistory();
      } else if (result.status === 'error') {
        setSubmissionResult(result);
        const runId = `run-${Date.now()}`;
        const newRecord: SchemaRunRecord = {
          id: runId,
          schema_name: `Failed Run (${new Date().toLocaleDateString([], {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })})`,
          source_dataset_names: datasets.map((d) => d.dataset_name),
          source_table_count: 0,
          consolidated_entity_count: 0,
          column_count: 0,
          relationship_count: 0,
          schema_json: null,
          status: 'failed',
          error_message: result.errorMessage || 'Workflow run failed',
          created_at: new Date().toISOString(),
        };
        await saveSchemaRun(newRecord);
        loadHistory();
      }
    },
    [datasets, loadHistory, historyRuns]
  );

  const processedZipNames = new Set(
    datasets
      .filter((d) => d.processing_status === 'complete')
      .map((d) => d.original_zip_filename)
  );

  const hasResults = datasets.length > 0;

  // Active schema: selected historical run, or current submission result, or latest available run
  const activeRawData = useMemo(() => {
    if (selectedRunId) {
      const found = historyRuns.find((r) => r.id === selectedRunId);
      if (found && found.schema_json) return found.schema_json;
    }
    if (submissionResult && submissionResult.status === 'success') {
      return submissionResult.responseBody;
    }
    const firstValidRun = historyRuns.find((r) => r.status === 'success' && r.schema_json);
    if (firstValidRun) return firstValidRun.schema_json;
    return null;
  }, [selectedRunId, submissionResult, historyRuns]);

  // Page title for Navbar
  const getPageTitle = () => {
    switch (activePage) {
      case 'data_gen_chat':
        return 'Data Generation Agent / Chat & History';
      case 'data_gen_datasets':
        return 'Data Generation Agent / Collected Datasets';
      case 'schema_gen_upload':
        return 'Schema Generation Agent / Upload Dataset';
      case 'schema_gen_visualisation':
        return 'Schema Generation Agent / Visualisation';
      case 'schema_gen_explorer':
        return 'Schema Generation Agent / Schema Explorer';
      case 'utos_dataset_generation':
        return 'U-to-S Dataset Generation Agent / Dataset Generation';
      case 'corrected_structured_data':
        return 'Corrected Structured Data / Verified Records';
    }
  };

  return (
    <div className="app-layout">
      {/* ─── Persistent Left Sidebar ─── */}
      <Sidebar
        activePage={activePage}
        onNavigate={(page) => {
          if (page !== 'schema_gen_visualisation') {
            setFocusedDiagramEntity(null);
          }
          // Always clear run/topic filters on sidebar navigation so Collected Datasets shows all records.
          setActiveCollectionRun(null);
          setTopicFilterForDatasets('');
          setActivePage(page);
        }}
        schemaReady={Boolean(activeRawData)}
        uploadedDatasetCount={datasets.filter((d) => !d.excluded).length}
        isOpenMobile={isMobileSidebarOpen}
        onCloseMobile={() => setIsMobileSidebarOpen(false)}
      />

      {/* ─── App Main Content Wrapper ─── */}
      <div className="app-main-wrapper">
        <Navbar
          onToggleMobileSidebar={() => setIsMobileSidebarOpen(!isMobileSidebarOpen)}
          activeTitle={getPageTitle()}
        />

        <main className="main-content">
          {/* Subpage 1: Data Generation Agent → Chat & History */}
          {activePage === 'data_gen_chat' && (
            <DataGenerationChatPage
              onNavigateToDatasets={(ctx) => {
                if (typeof ctx === 'string') {
                  setTopicFilterForDatasets(ctx);
                  setActiveCollectionRun(null);
                } else if (ctx && ctx.runId) {
                  setActiveCollectionRun({ ...ctx, topic: '' });
                  setTopicFilterForDatasets('');
                } else {
                  setActiveCollectionRun(null);
                  setTopicFilterForDatasets('');
                }
                setActivePage('data_gen_datasets');
              }}
              onNavigateToSchemaUpload={() => setActivePage('schema_gen_upload')}
            />
          )}

          {/* Subpage 2: Data Generation Agent → Collected Datasets */}
          {activePage === 'data_gen_datasets' && (
            <CollectedDatasetsPage
              initialTopicFilter={topicFilterForDatasets}
              onClearTopicFilter={() => setTopicFilterForDatasets('')}
              activeRunContext={activeCollectionRun}
              onClearRunContext={() => setActiveCollectionRun(null)}
            />
          )}

          {/* Subpage 3: Schema Generation Agent → Upload Dataset */}
          {activePage === 'schema_gen_upload' && (
            <SchemaUploadPage
              uploadedFiles={uploadedFiles}
              onFilesChange={handleFilesChange}
              onProcess={handleProcess}
              isProcessing={isProcessing}
              processingMessage={processingMessage}
              processingProgress={processingProgress}
              onCancel={handleCancel}
              hasResults={hasResults}
              processedZipNames={processedZipNames}
              datasets={datasets}
              onToggleDatasetSelect={handleToggleDatasetSelect}
              onSelectAllDatasets={handleSelectAllDatasets}
              onDeselectAllDatasets={handleDeselectAllDatasets}
              onUpdateDataset={handleUpdateDataset}
              onToggleTableExclude={handleToggleTableExclude}
              onRemoveDataset={handleRemoveDataset}
              onSubmissionStart={handleSubmissionStart}
              onSubmissionComplete={handleSubmissionComplete}
              submissionResult={submissionResult}
              onNavigateToVisualisation={() => setActivePage('schema_gen_visualisation')}
            />
          )}

          {/* Subpage 4: Schema Generation Agent → Visualisation */}
          {activePage === 'schema_gen_visualisation' && (
            <SchemaVisualisationPage
              activeRawData={activeRawData}
              sourceDatasetNames={datasets.map((d) => d.dataset_name)}
              uploadedDatasets={datasets}
              historyRuns={historyRuns}
              selectedRunId={selectedRunId}
              onSelectRunId={setSelectedRunId}
              isLoadingHistory={isLoadingHistory}
              historyError={historyError}
              onRetryLoadHistory={loadHistory}
              onNavigateToUpload={() => setActivePage('schema_gen_upload')}
              focusedEntityName={focusedDiagramEntity}
            />
          )}

          {/* Subpage 5: Schema Generation Agent → Schema Explorer */}
          {activePage === 'schema_gen_explorer' && (
            <SchemaExplorerPage
              activeRawData={activeRawData}
              sourceDatasetNames={datasets.map((d) => d.dataset_name)}
              uploadedDatasets={datasets}
              historyRuns={historyRuns}
              selectedRunId={selectedRunId}
              onSelectRunId={setSelectedRunId}
              isLoadingHistory={isLoadingHistory}
              historyError={historyError}
              onRetryLoadHistory={loadHistory}
              onNavigateToUpload={() => setActivePage('schema_gen_upload')}
              onOpenDiagram={(entityName) => {
                setFocusedDiagramEntity(entityName);
                setActivePage('schema_gen_visualisation');
              }}
            />
          )}

          {/* Subpage 6: U-to-S Dataset Generation Agent → Dataset Generation */}
          {activePage === 'utos_dataset_generation' && (
            <UtosDatasetGenerationPage
              onNavigateToCorrectedData={() => setActivePage('corrected_structured_data')}
              onWorkflowResult={handleWorkflowResult}
            />
          )}

          {/* Subpage 7: Standalone Top-Level Section → Corrected Structured Data */}
          {activePage === 'corrected_structured_data' && (
            <CorrectedStructuredDataPage
              onNavigateToUtos={() => setActivePage('utos_dataset_generation')}
              workflowEnvelope={workflowResult}
              onWorkflowResult={handleWorkflowResult}
              persistenceError={workflowPersistenceError}
            />
          )}
        </main>
      </div>
    </div>
  );
}

export default App;
