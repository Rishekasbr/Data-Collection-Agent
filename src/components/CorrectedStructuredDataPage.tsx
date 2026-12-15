import { useCallback, useEffect, useMemo, useState } from 'react';
import JSZip from 'jszip';
import type { WorkflowResultEnvelope } from '../types/utos';
import { APP_CONFIG } from '../config';
import {
  cancelWorkflowNullFill,
  checkUtosSupabaseResult,
  getUtosRunSnapshot,
  getWorkflowResultState,
  reloadWorkflowResultFromStorage,
  restoreLatestWorkflowResult,
  restoreUtosRun,
  startWorkflowNullFill,
  subscribeUtosRun,
  subscribeWorkflowResult,
  type UtosRunSnapshot,
} from '../utils/workflowResultStore';
import { getUtosSelectionSnapshot } from '../utils/utosSelectionStore';
import {
  IconTable,
  IconSparkles,
  IconDownload,
  IconRefresh,
  IconSearch,
  IconX,
  IconWarning,
} from './Icons';
import { PageContainer } from './PageContainer';
import { PageHeader } from './PageHeader';

interface CorrectedStructuredDataPageProps {
  onNavigateToUtos?: () => void;
  workflowEnvelope: WorkflowResultEnvelope | null;
  onWorkflowResult: (envelope: WorkflowResultEnvelope | null) => Promise<void>;
  persistenceError: string | null;
}

const emptyRows: Record<string, unknown>[] = [];
const emptyColumns: string[] = [];

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(rows: Record<string, unknown>[], columns: string[]): string {
  const lines = [columns.map(csvCell).join(',')];
  rows.forEach((row) => lines.push(columns.map((column) => csvCell(row[column])).join(',')));
  return `\uFEFF${lines.join('\r\n')}`;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60).toString().padStart(2, '0');
  const secs = (totalSec % 60).toString().padStart(2, '0');
  return `${mins}:${secs}`;
}

export function CorrectedStructuredDataPage({
  onNavigateToUtos,
  workflowEnvelope: propEnvelope,
  onWorkflowResult,
  persistenceError: propPersistenceError,
}: CorrectedStructuredDataPageProps) {
  const [runSnapshot, setRunSnapshot] = useState<UtosRunSnapshot | null>(() => getUtosRunSnapshot());
  const [storeState, setStoreState] = useState(() => getWorkflowResultState());
  const [selectedEntity, setSelectedEntity] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [isZipping, setIsZipping] = useState(false);
  const [zipProgress, setZipProgress] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [viewMode, setViewMode] = useState<'filled' | 'original'>('filled');
  const [showFillReport, setShowFillReport] = useState(false);
  const [fillElapsedMs, setFillElapsedMs] = useState(0);
  const [reportMethodFilter, setReportMethodFilter] = useState<'all' | 'rule' | 'LLM' | 'fallback'>('all');
  const [reportTableFilter, setReportTableFilter] = useState('all');
  const [reportColumnFilter, setReportColumnFilter] = useState('all');
  const [reportSearch, setReportSearch] = useState('');
  const [reportPage, setReportPage] = useState(1);

  useEffect(() => {
    void restoreUtosRun();
    void restoreLatestWorkflowResult();
    const unsubRun = subscribeUtosRun(setRunSnapshot);
    const unsubResult = subscribeWorkflowResult(setStoreState);
    return () => {
      unsubRun();
      unsubResult();
    };
  }, []);

  const workflowEnvelope = storeState.envelope || propEnvelope;
  const filledOutput = storeState.filledOutput;
  const fillProgress = storeState.fillProgress;
  const fillError = storeState.fillError;
  const persistenceError = storeState.persistenceError || propPersistenceError;
  const result = workflowEnvelope?.result || null;
  const groqConfigured = APP_CONFIG.groqConfigured;
  const isFilling = fillProgress.isFilling;
  const showingFilled = Boolean(filledOutput && viewMode === 'filled');

  const isWaitingForResult = Boolean(
    runSnapshot &&
    (runSnapshot.phase === 'workflow_processing' ||
      runSnapshot.phase === 'fetching_results' ||
      (runSnapshot.phase === 'sending_batches' &&
        runSnapshot.batches.length > 0 &&
        runSnapshot.batches.every(
          (b) => b.status === 'completed' || b.status === 'completed_unrecognized'
        )))
  );
  const isPollTimedOut = runSnapshot?.phase === 'poll_timeout';
  const isRunFailed = runSnapshot?.phase === 'failed';
  const isCheckingResult = Boolean(runSnapshot?.checkingResult);

  useEffect(() => {
    if (!isWaitingForResult || !runSnapshot) return;
    const baseMs = runSnapshot.workflowProcessingStartedAtMs || runSnapshot.startedAtMs || Date.now();
    const update = () => setElapsedMs(Math.max(0, Date.now() - baseMs));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [isWaitingForResult, runSnapshot?.workflowProcessingStartedAtMs, runSnapshot?.startedAtMs]);

  const entities = useMemo(
    () => (result ? Object.keys(result.tables).filter((name) => name !== '_meta') : []),
    [result]
  );
  const activeEntity = entities.includes(selectedEntity) ? selectedEntity : entities[0] || '';
  const activeTables = showingFilled && filledOutput ? filledOutput.tables : result?.tables;
  const tableRows = activeTables?.[activeEntity] || emptyRows;
  const columns = useMemo(() => {
    const cols = result?.columns[activeEntity];
    if (cols && cols.length > 0) return cols;
    return tableRows[0] ? Object.keys(tableRows[0]) : emptyColumns;
  }, [result, activeEntity, tableRows]);

  const columnAlignments = useMemo(() => {
    const map: Record<string, 'numeric' | 'date' | 'text'> = {};
    for (const col of columns) {
      const samples: unknown[] = [];
      for (let i = 0; i < tableRows.length && samples.length < 25; i++) {
        const v = tableRows[i]?.[col];
        if (v !== null && v !== undefined && String(v).trim() !== '') samples.push(v);
      }
      if (samples.length === 0) {
        map[col] = 'text';
        continue;
      }
      const isNum = samples.every((v) => {
        if (typeof v === 'number') return Number.isFinite(v);
        const s = String(v).trim();
        return !/^0\d+$/.test(s) && /^-?\d[\d,]*(?:\.\d+)?$/.test(s);
      });
      if (isNum) {
        map[col] = 'numeric';
        continue;
      }
      const isDate = samples.every((v) => {
        const s = String(v).trim();
        return /(^\d{4}[-/]\d{1,2}[-/]\d{1,2})|(^\d{1,2}[/-]\d{1,2}[/-]\d{2,4})/.test(s);
      });
      map[col] = isDate ? 'date' : 'text';
    }
    return map;
  }, [columns, tableRows]);

  useEffect(() => {
    if (!isFilling) return;
    const baseMs = fillProgress.startedAtMs || Date.now();
    const update = () => setFillElapsedMs(Math.max(0, Date.now() - baseMs));
    update();
    const timer = setInterval(update, 250);
    return () => clearInterval(timer);
  }, [isFilling, fillProgress.startedAtMs]);

  const fillEntries = filledOutput?.fillEntries || [];
  const reportTables = useMemo(
    () => [...new Set(fillEntries.map((entry) => entry.table))],
    [fillEntries]
  );
  const reportColumns = useMemo(() => {
    const filteredByTable =
      reportTableFilter === 'all'
        ? fillEntries
        : fillEntries.filter((entry) => entry.table === reportTableFilter);
    return [...new Set(filteredByTable.map((entry) => entry.column))];
  }, [fillEntries, reportTableFilter]);

  const filteredFillEntries = useMemo(() => {
    const q = reportSearch.trim().toLowerCase();
    return fillEntries.filter((entry) => {
      if (reportMethodFilter !== 'all' && entry.methodCategory !== reportMethodFilter) return false;
      if (reportTableFilter !== 'all' && entry.table !== reportTableFilter) return false;
      if (reportColumnFilter !== 'all' && entry.column !== reportColumnFilter) return false;
      if (!q) return true;
      return (
        entry.table.toLowerCase().includes(q) ||
        entry.column.toLowerCase().includes(q) ||
        String(entry.newValue ?? '').toLowerCase().includes(q) ||
        entry.method.toLowerCase().includes(q) ||
        String(entry.row).includes(q)
      );
    });
  }, [fillEntries, reportMethodFilter, reportTableFilter, reportColumnFilter, reportSearch]);

  const REPORT_PAGE_SIZE = 50;
  const reportPageCount = Math.max(1, Math.ceil(filteredFillEntries.length / REPORT_PAGE_SIZE));
  const safeReportPage = Math.min(reportPage, reportPageCount);
  const visibleFillEntries = filteredFillEntries.slice(
    (safeReportPage - 1) * REPORT_PAGE_SIZE,
    safeReportPage * REPORT_PAGE_SIZE
  );

  const downloadFillReportCsv = () => {
    if (!filledOutput) return;
    const cols = ['table', 'row', 'column', 'originalValue', 'newValue', 'methodCategory', 'method'];
    const rows = fillEntries.map((entry) => ({
      table: entry.table,
      row: entry.row,
      column: entry.column,
      originalValue: entry.originalValue,
      newValue: entry.newValue,
      methodCategory: entry.methodCategory,
      method: entry.method,
    }));
    downloadBlob(
      new Blob([toCsv(rows, cols)], { type: 'text/csv;charset=utf-8' }),
      `fill_report_${result?.run_id || 'latest'}.csv`
    );
  };

  const downloadFillReportJson = () => {
    if (!filledOutput) return;
    downloadBlob(
      new Blob(
        [
          JSON.stringify(
            {
              run_id: filledOutput.run_id || result?.run_id,
              rulesDurationMs: filledOutput.rulesDurationMs,
              totalDurationMs: filledOutput.totalDurationMs,
              nullsBefore: filledOutput.nullsBefore,
              nullsAfter: filledOutput.nullsAfter,
              fillReport: filledOutput.fillReport,
              fillEntries: filledOutput.fillEntries,
            },
            null,
            2
          ),
        ],
        { type: 'application/json;charset=utf-8' }
      ),
      `fill_report_${result?.run_id || 'latest'}.json`
    );
  };

  const handleRemoveNulls = useCallback(async () => {
    if (!result || !groqConfigured || isFilling) return;
    setStatusMessage('');
    setErrorMessage('');
    setViewMode('filled');
    const schemaOverride =
      getUtosRunSnapshot()?.schemaValidation?.rawSchema ||
      getUtosSelectionSnapshot()?.schema?.rawSchema ||
      null;
    const output = await startWorkflowNullFill({ schemaOverride });
    if (output) {
      if (output.cancelled) {
        setStatusMessage(
          `Null filling cancelled. ${output.completedEntities.length} completed table(s) kept filled.`
        );
      } else {
        setStatusMessage(
          `Filled ${output.nullsBefore.toLocaleString()} null cell(s). Remaining nulls: ${output.nullsAfter}.`
        );
      }
    }
  }, [result, groqConfigured, isFilling]);

  const handleCancelNullFill = useCallback(() => {
    cancelWorkflowNullFill();
  }, []);

  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true);
    setStatusMessage('');
    setErrorMessage('');
    try {
      const stored = await reloadWorkflowResultFromStorage();
      if (stored?.result && Object.keys(stored.result.tables || {}).length > 0) {
        await onWorkflowResult(stored);
        return;
      }
      if (!getUtosRunSnapshot()?.runId) {
        setStatusMessage('No stored result or active run found.');
        return;
      }
      const outcome = await checkUtosSupabaseResult();
      if (outcome === 'processing') {
        setStatusMessage(getUtosRunSnapshot()?.notice || 'Result files are not ready yet. Click "Check again" shortly.');
      } else if (outcome === 'unavailable') {
        setStatusMessage('No stored result or active run found.');
      } else if (outcome === 'error') {
        setErrorMessage(getUtosRunSnapshot()?.submissionResult?.errorMessage || 'Could not load result from Supabase Storage.');
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Could not load the saved workflow result.');
    } finally {
      setIsRefreshing(false);
    }
  }, [onWorkflowResult]);

  const handleCheckAgain = useCallback(async () => {
    setStatusMessage('');
    setErrorMessage('');
    const outcome = await checkUtosSupabaseResult();
    if (outcome === 'processing') {
      setStatusMessage(getUtosRunSnapshot()?.notice || 'Result files are not ready yet. Click "Check again" shortly.');
    } else if (outcome === 'error') {
      setErrorMessage(getUtosRunSnapshot()?.submissionResult?.errorMessage || 'Could not load result from Supabase Storage.');
    }
  }, []);

  const filteredRows = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return tableRows;
    return tableRows.filter((row) =>
      columns.some((column) => {
        const value = row[column];
        return value !== null && value !== undefined && String(value).toLowerCase().includes(query);
      })
    );
  }, [tableRows, search, columns]);

  const pageCount = Math.max(1, Math.ceil(filteredRows.length / pageSize));
  const safePage = Math.min(page, pageCount);
  const pageStart = (safePage - 1) * pageSize;
  const visibleRows = filteredRows.slice(pageStart, pageStart + pageSize);
  const totalRows = Object.entries(result?.row_counts || {})
    .filter(([entity]) => entity !== '_meta')
    .reduce((sum, [, count]) => sum + count, 0);
  const missingCount = result?.missing.length || 0;
  const warningsCount = result?.warnings.length || 0;

  const downloadCurrentCsv = () => {
    if (!result || !activeEntity) return;
    const rowsToExport = (filledOutput ? filledOutput.tables[activeEntity] : result.tables[activeEntity]) || emptyRows;
    downloadBlob(
      new Blob([toCsv(rowsToExport, columns)], { type: 'text/csv;charset=utf-8' }),
      `${activeEntity}.csv`
    );
  };

  const downloadCurrentJson = () => {
    if (!result || !activeEntity) return;
    const rowsToExport = (filledOutput ? filledOutput.tables[activeEntity] : result.tables[activeEntity]) || emptyRows;
    downloadBlob(
      new Blob([JSON.stringify(rowsToExport, null, 2)], { type: 'application/json;charset=utf-8' }),
      `${activeEntity}.json`
    );
  };

  const downloadAllZip = async () => {
    if (!result) return;
    setIsZipping(true);
    setZipProgress(0);
    try {
      const zip = new JSZip();
      const exportTables = filledOutput ? filledOutput.tables : result.tables;
      for (const entity of entities) {
        const rowsForEntity = exportTables[entity] || [];
        const colsForEntity = result.columns[entity]?.length
          ? result.columns[entity]
          : (rowsForEntity[0] ? Object.keys(rowsForEntity[0]) : []);
        zip.file(`${entity}.csv`, toCsv(rowsForEntity, colsForEntity));
      }
      if (filledOutput) {
        zip.file(
          'fill_report.json',
          JSON.stringify(
            {
              run_id: filledOutput.run_id || result.run_id,
              nullsBefore: filledOutput.nullsBefore,
              nullsAfter: filledOutput.nullsAfter,
              llmCellsSent: filledOutput.llmCellsSent ?? 0,
              llmCellsCapped: filledOutput.llmCellsCapped ?? 0,
              completedEntities: filledOutput.completedEntities,
              cancelled: Boolean(filledOutput.cancelled),
              warnings: filledOutput.warnings || [],
              fillReport: filledOutput.fillReport,
            },
            null,
            2
          )
        );
      }
      const blob = await zip.generateAsync({ type: 'blob' }, (metadata) => setZipProgress(Math.round(metadata.percent)));
      downloadBlob(blob, `workflow_result_${result.run_id || 'latest'}.zip`);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Could not build the ZIP archive.');
    } finally {
      setIsZipping(false);
    }
  };

  const phaseLabel =
    runSnapshot?.phase === 'fetching_results'
      ? 'Fetching tables'
      : 'Waiting for workflow';

  const activeRunId = result?.run_id || runSnapshot?.runId;
  const headerTitleTooltip = activeRunId ? `Run ${activeRunId}` : undefined;
  const headerSubtitle =
    'Review, clean and download your structured data. Fill empty values with realistic data, compare against the original, and export every table as CSV, JSON or ZIP.';

  // Active waiting state with no tables yet
  if (isWaitingForResult && entities.length === 0) {
    return (
      <PageContainer id="corrected-structured-data-page">
        <PageHeader
          icon={<IconTable size={20} />}
          title="Corrected Structured Data"
          subtitle={headerSubtitle}
          titleTooltip={headerTitleTooltip}
        />
        <div className="visualisation-empty-container" style={{ minHeight: 360 }}>
          <div className="visualisation-empty-card" role="status" aria-live="polite">
            <div className="visualisation-empty-icon">
              <IconRefresh size={32} className="spinning" />
            </div>
            <h2 className="visualisation-empty-title">Workflow processing - results will appear here automatically</h2>
            <p className="visualisation-empty-desc">
              Phase: <strong>{phaseLabel}</strong> · Elapsed: <strong style={{ fontFamily: 'monospace' }}>{formatElapsed(elapsedMs)}</strong>
              {runSnapshot?.stageMessage ? ` · ${runSnapshot.stageMessage}` : ''}
            </p>
            <div className="visualisation-empty-actions">
              {onNavigateToUtos && (
                <button className="btn btn--secondary btn--sm" onClick={onNavigateToUtos}>
                  <IconSparkles size={14} /> Dataset Generation
                </button>
              )}
            </div>
          </div>
        </div>
      </PageContainer>
    );
  }

  // Timeout or failure state when no tables are available
  if ((isPollTimedOut || isRunFailed) && entities.length === 0) {
    const errText =
      errorMessage ||
      runSnapshot?.submissionResult?.errorMessage ||
      runSnapshot?.stageMessage ||
      runSnapshot?.notice ||
      'Result files are not ready yet. Click "Check again".';
    const rawBody = runSnapshot?.submissionResult?.rawResponseBody || runSnapshot?.rawWorkflowResponse;
    return (
      <PageContainer id="corrected-structured-data-page">
        <PageHeader
          icon={<IconTable size={20} />}
          title="Corrected Structured Data"
          subtitle={headerSubtitle}
          titleTooltip={headerTitleTooltip}
        />
        <div role="alert" style={{ padding: '2rem 1rem', textAlign: 'center' }}>
          <IconWarning size={32} style={{ color: isRunFailed ? 'var(--color-error)' : 'var(--color-warning)' }} />
          <h2 className="visualisation-empty-title" style={{ marginTop: 12 }}>
            {isRunFailed ? 'Workflow result error' : 'Workflow result pending'}
          </h2>
          <p className="visualisation-empty-desc" style={{ color: isRunFailed ? 'var(--color-error)' : 'var(--color-warning)', margin: '8px auto 16px' }}>
            {errText}
          </p>
          {statusMessage && <p style={{ color: 'var(--color-primary)', fontSize: 13, marginBottom: 12 }}>{statusMessage}</p>}
          <div className="visualisation-empty-actions">
            {runSnapshot?.runId && (
              <button className="btn btn--primary btn--sm" onClick={() => void handleCheckAgain()} disabled={isCheckingResult} id="btn-corrected-check-again">
                <IconRefresh size={14} className={isCheckingResult ? 'spinning' : ''} /> {isCheckingResult ? 'Checking…' : 'Check again'}
              </button>
            )}
            <button className="btn btn--secondary btn--sm" onClick={handleRefresh} disabled={isRefreshing}>
              <IconRefresh size={14} /> Refresh
            </button>
            {onNavigateToUtos && (
              <button className="btn btn--secondary btn--sm" onClick={onNavigateToUtos}>
                <IconSparkles size={14} /> Dataset Generation
              </button>
            )}
          </div>
          {rawBody && (
            <details style={{ marginTop: 16, textAlign: 'left' }}>
              <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--color-text-secondary)' }}>Response body</summary>
              <pre className="json-preview" style={{ maxHeight: '45vh', overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginTop: 8 }}>
                {rawBody}
              </pre>
            </details>
          )}
        </div>
      </PageContainer>
    );
  }

  // Empty state (no stored result and no active run)
  if (!result || entities.length === 0) {
    return (
      <PageContainer id="corrected-structured-data-page">
        <PageHeader
          icon={<IconTable size={20} />}
          title="Corrected Structured Data"
          subtitle={headerSubtitle}
          titleTooltip={headerTitleTooltip}
        />
        <div className="visualisation-empty-container" style={{ minHeight: 360 }}>
          <div className="visualisation-empty-card">
            <div className="visualisation-empty-icon">
              <IconTable size={32} />
            </div>
            <h2 className="visualisation-empty-title">No result yet</h2>
            <p className="visualisation-empty-desc">
              Run Dataset Generation to generate structured tables, or click Refresh to reload the last saved run.
            </p>
            {persistenceError && (
              <p role="alert" style={{ color: 'var(--color-error)', fontSize: 13, marginBottom: 10 }}>
                IndexedDB warning: {persistenceError}
              </p>
            )}
            {statusMessage && <p role="status" style={{ color: 'var(--color-primary)', fontSize: 13, marginBottom: 10 }}>{statusMessage}</p>}
            {errorMessage && <p role="alert" style={{ color: 'var(--color-error)', fontSize: 13, marginBottom: 10 }}>{errorMessage}</p>}
            <div className="visualisation-empty-actions">
              {onNavigateToUtos && (
                <button className="btn btn--primary btn--sm" onClick={onNavigateToUtos}>
                  <IconSparkles size={14} /> Dataset Generation
                </button>
              )}
              <button className="btn btn--secondary btn--sm" onClick={handleRefresh} disabled={isRefreshing}>
                <IconRefresh size={14} className={isRefreshing ? 'spinning' : ''} /> {isRefreshing ? 'Checking…' : 'Refresh'}
              </button>
            </div>
          </div>
        </div>
      </PageContainer>
    );
  }

  return (
    <PageContainer id="corrected-structured-data-page">
      <PageHeader
        icon={<IconTable size={20} />}
        title="Corrected Structured Data"
        subtitle={headerSubtitle}
        titleTooltip={headerTitleTooltip}
        actions={
          <div className="csd-toolbar">
            <button
              className="btn btn--primary btn--sm"
              onClick={() => void handleRemoveNulls()}
              disabled={!groqConfigured || isWaitingForResult || isRefreshing || isFilling}
              id="btn-remove-nulls"
              title={
                !groqConfigured
                  ? 'Groq key not configured. Add GROQ_API_KEY to .env and restart the dev server.'
                  : 'Fill null and empty cells across all tables'
              }
            >
              <IconSparkles size={14} /> {isFilling ? 'Filling nulls…' : 'Remove nulls'}
            </button>
            {filledOutput && (
              <>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setViewMode((mode) => (mode === 'filled' ? 'original' : 'filled'))}
                  id="btn-toggle-filled-view"
                >
                  {viewMode === 'filled' ? 'Show original' : 'Show filled'}
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setShowFillReport((open) => !open)}
                  id="btn-toggle-fill-report"
                  aria-expanded={showFillReport}
                >
                  Fill report
                </button>
              </>
            )}
            <button className="btn btn--secondary btn--sm" onClick={handleRefresh} disabled={isRefreshing}>
              <IconRefresh size={14} className={isRefreshing ? 'spinning' : ''} /> {isRefreshing ? 'Checking…' : 'Refresh'}
            </button>
            <button className="btn btn--secondary btn--sm" onClick={downloadCurrentCsv}>
              <IconDownload size={14} /> Download CSV
            </button>
            <button className="btn btn--secondary btn--sm" onClick={downloadCurrentJson}>
              <IconDownload size={14} /> Download JSON
            </button>
            <button className="btn btn--primary btn--sm" disabled={isZipping} onClick={downloadAllZip}>
              <IconDownload size={14} /> {isZipping ? `Building ZIP ${zipProgress}%` : 'Download All (ZIP)'}
            </button>
          </div>
        }
      />

      {!groqConfigured && (
        <div
          role="status"
          style={{
            padding: '8px 12px',
            marginBottom: 12,
            background: '#fffbeb',
            border: '1px solid #fde68a',
            borderRadius: 6,
            color: '#92400e',
            fontSize: 12,
          }}
        >
          Groq key not configured. Add GROQ_API_KEY to .env and restart the dev server.
        </div>
      )}

      {isFilling && (
        <div
          role="status"
          style={{
            padding: '10px 14px',
            marginBottom: 14,
            background: '#eff6ff',
            border: '1px solid #bfdbfe',
            borderRadius: 6,
            color: '#1e40af',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ flex: 1, minWidth: 240 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontWeight: 600, fontSize: 13 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <IconRefresh size={14} className="spinning" />
                <span>{fillProgress.message || 'Running local rules…'}</span>
              </span>
              <span style={{ fontFamily: 'monospace' }}>{formatElapsed(fillElapsedMs)}</span>
            </div>
            <div style={{ width: '100%', height: 6, background: '#dbeafe', borderRadius: 3, overflow: 'hidden', marginTop: 6 }}>
              <div
                style={{
                  height: '100%',
                  background: 'var(--color-primary)',
                  width: `${
                    fillProgress.llmRequestsTotal > 0
                      ? Math.min(100, Math.round((fillProgress.llmRequestsDone / fillProgress.llmRequestsTotal) * 100))
                      : fillProgress.totalNullCells > 0
                      ? Math.min(100, Math.round((fillProgress.filledCells / fillProgress.totalNullCells) * 100))
                      : 0
                  }%`,
                  transition: 'width 0.2s',
                }}
              />
            </div>
          </div>
          <button type="button" className="btn btn--secondary btn--sm" onClick={handleCancelNullFill} id="btn-cancel-fill">
            <IconX size={13} /> Cancel
          </button>
        </div>
      )}

      {fillError && (
        <div role="alert" style={{ padding: 10, marginBottom: 12, border: '1px solid #fecaca', background: '#fef2f2', color: '#991b1b', borderRadius: 6 }}>
          {fillError}
        </div>
      )}

      {showFillReport && filledOutput && (
        <section
          aria-label="Fill report"
          style={{
            padding: 14,
            marginBottom: 16,
            border: '1px solid var(--color-border)',
            borderRadius: 6,
            background: '#f8fafc',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
            <strong>
              Fill Report · {filledOutput.fillEntries.length.toLocaleString()} filled cells · {filledOutput.nullsAfter.toLocaleString()} remaining · Time:{' '}
              {filledOutput.totalDurationMs !== undefined ? `${(filledOutput.totalDurationMs / 1000).toFixed(2)}s` : '—'}
              {filledOutput.rulesDurationMs !== undefined ? ` (Rules ${(filledOutput.rulesDurationMs / 1000).toFixed(2)}s)` : ''}
              {filledOutput.llmCellsSent ? ` · ${filledOutput.llmCellsSent.toLocaleString()} sent to LLM` : ''}
            </strong>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn--secondary btn--sm" onClick={downloadFillReportCsv} id="btn-download-fill-report-csv">
                <IconDownload size={13} /> Download fill report (CSV)
              </button>
              <button type="button" className="btn btn--secondary btn--sm" onClick={downloadFillReportJson} id="btn-download-fill-report-json">
                <IconDownload size={13} /> Download fill report (JSON)
              </button>
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setShowFillReport(false)}>
                Close
              </button>
            </div>
          </div>

          {filledOutput.warnings && filledOutput.warnings.length > 0 && (
            <ul style={{ margin: '0 0 10px 18px', fontSize: 12, color: '#92400e' }}>
              {filledOutput.warnings.map((w, idx) => (
                <li key={idx}>{w}</li>
              ))}
            </ul>
          )}

          {/* Summary per table & column */}
          <div style={{ overflowX: 'auto', maxHeight: 200, overflowY: 'auto', marginBottom: 12 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, textAlign: 'left', background: '#fff' }}>
              <thead>
                <tr style={{ background: '#f1f5f9', borderBottom: '1px solid var(--color-border)' }}>
                  <th style={{ padding: 6 }}>Table</th>
                  <th style={{ padding: 6 }}>Column</th>
                  <th style={{ padding: 6, textAlign: 'right' }}>Nulls</th>
                  <th style={{ padding: 6, textAlign: 'right' }}>Filled</th>
                  <th style={{ padding: 6, textAlign: 'right' }}>Rule</th>
                  <th style={{ padding: 6, textAlign: 'right' }}>LLM</th>
                  <th style={{ padding: 6, textAlign: 'right' }}>Fallback</th>
                  <th style={{ padding: 6 }}>Methods</th>
                </tr>
              </thead>
              <tbody>
                {filledOutput.fillReport.filter((r) => r.nullsFound > 0).map((r, idx) => (
                  <tr key={`${r.entity}-${r.column}-${idx}`} style={{ borderTop: '1px solid var(--color-border)' }}>
                    <td style={{ padding: 6, fontWeight: 600 }}>{r.entity}</td>
                    <td style={{ padding: 6 }}>{r.column}</td>
                    <td style={{ padding: 6, textAlign: 'right' }}>{r.nullsFound.toLocaleString()}</td>
                    <td style={{ padding: 6, textAlign: 'right' }}>{r.filled.toLocaleString()}</td>
                    <td style={{ padding: 6, textAlign: 'right' }}>{r.ruleFilled.toLocaleString()}</td>
                    <td style={{ padding: 6, textAlign: 'right' }}>{r.llmFilled.toLocaleString()}</td>
                    <td style={{ padding: 6, textAlign: 'right' }}>{r.fallbackFilled.toLocaleString()}</td>
                    <td style={{ padding: 6, color: 'var(--color-text-secondary)' }}>{r.detail || r.method}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Detailed one-row-per-filled-cell report with filters & 50/page pagination */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12 }}>
              <button
                type="button"
                className={`btn btn--sm ${reportMethodFilter === 'all' ? 'btn--primary' : 'btn--secondary'}`}
                onClick={() => {
                  setReportMethodFilter('all');
                  setReportPage(1);
                }}
              >
                ALL
              </button>
              <button
                type="button"
                className={`btn btn--sm ${reportMethodFilter === 'LLM' ? 'btn--primary' : 'btn--secondary'}`}
                onClick={() => {
                  setReportMethodFilter('LLM');
                  setReportPage(1);
                }}
                id="btn-filter-llm-only"
              >
                LLM only ({fillEntries.filter((e) => e.methodCategory === 'LLM').length.toLocaleString()})
              </button>
              <button
                type="button"
                className={`btn btn--sm ${reportMethodFilter === 'rule' ? 'btn--primary' : 'btn--secondary'}`}
                onClick={() => {
                  setReportMethodFilter('rule');
                  setReportPage(1);
                }}
              >
                Rules only
              </button>
              <button
                type="button"
                className={`btn btn--sm ${reportMethodFilter === 'fallback' ? 'btn--primary' : 'btn--secondary'}`}
                onClick={() => {
                  setReportMethodFilter('fallback');
                  setReportPage(1);
                }}
              >
                Fallback only
              </button>
              <select
                aria-label="Filter fill report by table"
                value={reportTableFilter}
                onChange={(e) => {
                  setReportTableFilter(e.target.value);
                  setReportColumnFilter('all');
                  setReportPage(1);
                }}
              >
                <option value="all">All tables</option>
                {reportTables.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
              <select
                aria-label="Filter fill report by column"
                value={reportColumnFilter}
                onChange={(e) => {
                  setReportColumnFilter(e.target.value);
                  setReportPage(1);
                }}
              >
                <option value="all">All columns</option>
                {reportColumns.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
              <input
                aria-label="Search fill report"
                value={reportSearch}
                onChange={(e) => {
                  setReportSearch(e.target.value);
                  setReportPage(1);
                }}
                placeholder="Search cells…"
                style={{ padding: '4px 8px' }}
              />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <span>
                {filteredFillEntries.length ? ((safeReportPage - 1) * REPORT_PAGE_SIZE + 1).toLocaleString() : 0}–
                {Math.min(safeReportPage * REPORT_PAGE_SIZE, filteredFillEntries.length).toLocaleString()} of{' '}
                {filteredFillEntries.length.toLocaleString()}
              </span>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={safeReportPage <= 1}
                onClick={() => setReportPage((p) => p - 1)}
              >
                Prev
              </button>
              <span>
                {safeReportPage}/{reportPageCount}
              </span>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={safeReportPage >= reportPageCount}
                onClick={() => setReportPage((p) => p + 1)}
              >
                Next
              </button>
            </div>
          </div>

          <div style={{ overflowX: 'auto', maxHeight: 300, overflowY: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, textAlign: 'left', background: '#fff' }}>
              <thead>
                <tr style={{ background: '#f1f5f9', borderBottom: '1px solid var(--color-border)', position: 'sticky', top: 0 }}>
                  <th style={{ padding: 6 }}>Table</th>
                  <th style={{ padding: 6, textAlign: 'right' }}>Row #</th>
                  <th style={{ padding: 6 }}>Column</th>
                  <th style={{ padding: 6 }}>Original value</th>
                  <th style={{ padding: 6 }}>New value</th>
                  <th style={{ padding: 6 }}>Method</th>
                </tr>
              </thead>
              <tbody>
                {visibleFillEntries.map((entry, idx) => (
                  <tr key={`${entry.table}-${entry.row}-${entry.column}-${idx}`} style={{ borderTop: '1px solid var(--color-border)' }}>
                    <td style={{ padding: 6, fontWeight: 600 }}>{entry.table}</td>
                    <td style={{ padding: 6, textAlign: 'right', fontFamily: 'monospace' }}>{entry.row.toLocaleString()}</td>
                    <td style={{ padding: 6 }}>{entry.column}</td>
                    <td style={{ padding: 6, color: 'var(--color-text-tertiary)' }}>{entry.originalValue || '(empty)'}</td>
                    <td style={{ padding: 6 }}>{String(entry.newValue ?? '')}</td>
                    <td style={{ padding: 6 }}>
                      <span
                        style={{
                          fontSize: 11,
                          padding: '1px 6px',
                          borderRadius: 4,
                          fontWeight: 600,
                          background:
                            entry.methodCategory === 'LLM'
                              ? '#dcfce7'
                              : entry.methodCategory === 'rule'
                              ? '#fef9c3'
                              : '#ffedd5',
                          color:
                            entry.methodCategory === 'LLM'
                              ? '#166534'
                              : entry.methodCategory === 'rule'
                              ? '#854d0e'
                              : '#9a3412',
                        }}
                      >
                        {entry.method}
                      </span>
                    </td>
                  </tr>
                ))}
                {visibleFillEntries.length === 0 && (
                  <tr>
                    <td colSpan={6} style={{ padding: 16, textAlign: 'center', color: 'var(--color-text-tertiary)' }}>
                      No filled cells match the current filters.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {isWaitingForResult && (
        <div
          role="status"
          style={{
            padding: '10px 14px',
            marginBottom: 14,
            background: '#eff6ff',
            border: '1px solid #bfdbfe',
            borderRadius: 6,
            color: '#1e40af',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <IconRefresh size={14} className="spinning" />
            <strong>Workflow processing - results will appear here automatically</strong> · {phaseLabel}
          </span>
          <span style={{ fontFamily: 'monospace', fontWeight: 700 }}>{formatElapsed(elapsedMs)}</span>
        </div>
      )}

      {persistenceError && (
        <div role="alert" style={{ padding: 10, marginBottom: 12, border: '1px solid #fecaca', color: '#991b1b' }}>
          Result is available in memory, but IndexedDB verification failed: {persistenceError}
        </div>
      )}
      {statusMessage && (
        <div role="status" style={{ padding: 10, marginBottom: 12, border: '1px solid #bfdbfe', background: '#eff6ff', color: '#1e40af', borderRadius: 6 }}>
          {statusMessage}
        </div>
      )}
      {errorMessage && (
        <div role="alert" style={{ padding: 10, marginBottom: 12, border: '1px solid #fecaca', background: '#fef2f2', color: '#991b1b', borderRadius: 6 }}>
          {errorMessage}
        </div>
      )}

      {missingCount > 0 && (
        <div role="alert" style={{ padding: 12, marginBottom: 14, color: '#92400e', background: '#fffbeb', border: '2px solid #f59e0b', borderRadius: 6 }}>
          <strong>Partial result:</strong> workflow reports {missingCount} missing item(s): {result.missing.map(String).join(', ')}
        </div>
      )}
      {result.warnings.length > 0 && (
        <div role="alert" style={{ padding: 12, marginBottom: 14, color: '#991b1b', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 6 }}>
          <strong>Result warnings</strong>
          <ul>
            {result.warnings.map((warning, index) => (
              <li key={`${index}-${String(warning)}`}>{String(warning)}</li>
            ))}
          </ul>
        </div>
      )}

      <section className="stats-grid" aria-label="Dataset summary metrics">
        <Metric label="Total rows" value={totalRows.toLocaleString()} />
        {entities.map((entity) => (
          <Metric key={entity} label={entity} value={(result.row_counts[entity] ?? result.tables[entity].length).toLocaleString()} />
        ))}
        <Metric label="Warnings" value={warningsCount.toLocaleString()} tone={warningsCount ? 'warning' : 'normal'} />
        <Metric label="Missing" value={missingCount.toLocaleString()} tone={missingCount ? 'warning' : 'success'} />
      </section>

      <section aria-label="Rows per entity" className="table-tabs-bar">
        {entities.map((entity) => {
          const count = result.row_counts[entity] ?? result.tables[entity].length;
          const isActive = activeEntity === entity;
          return (
            <button
              key={entity}
              type="button"
              onClick={() => {
                setSelectedEntity(entity);
                setPage(1);
                setSearch('');
              }}
              aria-pressed={isActive}
              className={`table-tab ${isActive ? 'table-tab--active' : ''}`}
            >
              <span>{entity}</span>
              <span className="table-tab__count">{count.toLocaleString()}</span>
            </button>
          );
        })}
      </section>

      <section className="csd-controls-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
            <IconSearch size={14} style={{ position: 'absolute', left: 10, color: 'var(--color-text-tertiary)' }} />
            <input
              aria-label="Search rows"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
              }}
              placeholder={`Search ${activeEntity}…`}
              style={{
                padding: '6px 28px 6px 30px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--color-border)',
                fontSize: 12,
                fontFamily: 'var(--font-family)',
              }}
            />
            {search && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSearch('')}
                style={{
                  position: 'absolute',
                  right: 6,
                  background: 'transparent',
                  border: 'none',
                  cursor: 'pointer',
                  color: 'var(--color-text-tertiary)',
                  display: 'inline-flex',
                  padding: 2,
                }}
              >
                <IconX size={12} />
              </button>
            )}
          </div>
          <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
            Showing {filteredRows.length ? (pageStart + 1).toLocaleString() : 0}–
            {Math.min(pageStart + pageSize, filteredRows.length).toLocaleString()} of {tableRows.length.toLocaleString()} rows
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--color-text-secondary)' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            Rows
            <select
              value={pageSize}
              onChange={(event) => {
                setPageSize(Number(event.target.value));
                setPage(1);
              }}
              style={{
                padding: '4px 8px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--color-border)',
                fontSize: 12,
                background: 'var(--color-white)',
              }}
            >
              {APP_CONFIG.tablePageSizes.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </label>
          <button className="btn btn--secondary btn--sm" disabled={safePage <= 1} onClick={() => setPage((value) => value - 1)}>
            Previous
          </button>
          <span style={{ fontVariantNumeric: 'tabular-nums' }}>
            Page {safePage} / {pageCount}
          </span>
          <button className="btn btn--secondary btn--sm" disabled={safePage >= pageCount} onClick={() => setPage((value) => value + 1)}>
            Next
          </button>
        </div>
      </section>

      <div className="data-table-wrapper">
        <table className="data-table">
          <thead>
            <tr>
              <th className="data-table__row-num">#</th>
              {columns.map((column) => (
                <th
                  key={column}
                  className={
                    columnAlignments[column] === 'numeric'
                      ? 'data-table__col--numeric'
                      : columnAlignments[column] === 'date'
                      ? 'data-table__col--date'
                      : undefined
                  }
                >
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, rowIndex) => {
              const globalRow = pageStart + rowIndex;
              return (
                <tr key={`${activeEntity}-${globalRow}`}>
                  <td className="data-table__row-num">{(globalRow + 1).toLocaleString()}</td>
                  {columns.map((column) => {
                    const cellKey = `${activeEntity}|${globalRow}|${column}`;
                    const method = showingFilled && filledOutput ? filledOutput.filledCellMethods[cellKey] : undefined;
                    const reason = showingFilled && filledOutput ? filledOutput.filledCellReasons?.[cellKey] : undefined;
                    const highlightStyle =
                      method === 'LLM'
                        ? { backgroundColor: '#dcfce7', color: '#166534' }
                        : method === 'rule'
                        ? { backgroundColor: '#fef9c3', color: '#854d0e' }
                        : method === 'fallback'
                        ? { backgroundColor: '#ffedd5', color: '#9a3412' }
                        : undefined;
                    const displayStr = row[column] === null || row[column] === undefined ? '' : String(row[column]);
                    const methodTooltip = method
                      ? `Filled by: ${method}${reason && reason !== method ? ` (${reason})` : ''}`
                      : undefined;
                    const tooltip = methodTooltip
                      ? displayStr.length > 40
                        ? `${methodTooltip} — ${displayStr}`
                        : methodTooltip
                      : displayStr.length > 40
                      ? displayStr
                      : undefined;
                    const alignClass =
                      columnAlignments[column] === 'numeric'
                        ? 'data-table__col--numeric'
                        : columnAlignments[column] === 'date'
                        ? 'data-table__col--date'
                        : undefined;
                    return (
                      <td key={column} title={tooltip} className={alignClass} style={highlightStyle}>
                        {displayStr}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
            {visibleRows.length === 0 && (
              <tr>
                <td colSpan={columns.length + 1} style={{ padding: 28, textAlign: 'center', color: 'var(--color-text-tertiary)' }}>
                  No rows match this view.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {isZipping && (
        <div role="status" style={{ marginTop: 8, fontSize: 12, color: 'var(--color-text-secondary)' }}>
          Preparing ZIP… {zipProgress}%
        </div>
      )}
    </PageContainer>
  );
}

function Metric({ label, value, tone = 'normal' }: { label: string; value: string; tone?: 'normal' | 'success' | 'warning' | 'error' }) {
  const toneClass =
    tone === 'success'
      ? 'stat-card--success'
      : tone === 'warning'
      ? 'stat-card--warning'
      : tone === 'error'
      ? 'stat-card--error'
      : '';
  return (
    <div className={`stat-card ${toneClass}`}>
      <div className="stat-card__value">{value}</div>
      <div className="stat-card__label">{label}</div>
    </div>
  );
}
