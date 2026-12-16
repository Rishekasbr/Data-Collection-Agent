import type { UploadedFile, DatasetInfo, SubmissionResult } from '../types';
import { UploadSection } from './UploadSection';
import { ProcessingSummary } from './ProcessingSummary';
import { DatasetPreview } from './DatasetPreview';
import { SubmissionSection } from './SubmissionSection';
import { IconLayers, IconCheck } from './Icons';

interface SchemaUploadPageProps {
  uploadedFiles: UploadedFile[];
  onFilesChange: (files: UploadedFile[]) => void;
  onProcess: () => void;
  isProcessing: boolean;
  processingMessage?: string;
  processingProgress?: number;
  onCancel?: () => void;
  hasResults: boolean;
  processedZipNames: Set<string>;
  datasets: DatasetInfo[];
  onToggleDatasetSelect: (id: string) => void;
  onSelectAllDatasets: () => void;
  onDeselectAllDatasets: () => void;
  onUpdateDataset: (id: string, updates: Partial<DatasetInfo>) => void;
  onToggleTableExclude: (datasetId: string, relativePath: string) => void;
  onRemoveDataset: (id: string) => void;
  onSubmissionStart: () => void;
  onSubmissionComplete: (result: SubmissionResult) => void;
  submissionResult: SubmissionResult | null;
  onNavigateToVisualisation: () => void;
}

export function SchemaUploadPage({
  uploadedFiles,
  onFilesChange,
  onProcess,
  isProcessing,
  processingMessage = '',
  processingProgress = 0,
  onCancel,
  hasResults,
  processedZipNames,
  datasets,
  onToggleDatasetSelect,
  onSelectAllDatasets,
  onDeselectAllDatasets,
  onUpdateDataset,
  onToggleTableExclude,
  onRemoveDataset,
  onSubmissionStart,
  onSubmissionComplete,
  submissionResult,
  onNavigateToVisualisation,
}: SchemaUploadPageProps) {
  return (
    <div className="schema-upload-page">
      {/* ─── Success Floating Banner if schema was generated ─── */}
      {submissionResult && submissionResult.status === 'success' && (
        <div className="schema-success-banner" style={{ marginBottom: 20 }}>
          <div className="schema-success-banner__content">
            <div className="schema-success-banner__title">
              <IconCheck size={16} />
              <span>Consolidated Schema Successfully Generated!</span>
            </div>
            <p className="schema-success-banner__desc">
              Your datasets were processed by the Schema Generation workflow. You can explore the full ER diagram, columns, evidence relationships, and source lineage in the dedicated Visualisation page.
            </p>
          </div>
          <button
            type="button"
            className="btn btn--primary btn--md"
            onClick={onNavigateToVisualisation}
            id="btn-goto-visualisation"
          >
            <IconLayers size={16} />
            Open Full-Page Visualisation ➔
          </button>
        </div>
      )}

      {/* ─── 1. Upload Section ─── */}
      <UploadSection
        files={uploadedFiles}
        onFilesChange={onFilesChange}
        onProcess={onProcess}
        isProcessing={isProcessing}
        hasResults={hasResults}
        processedZipNames={processedZipNames}
      />

      {/* Processing Progress */}
      {isProcessing && (
        <section className="section" id="progress-section" style={{ marginTop: 20 }}>
          <div className="progress-message">
            <span className="progress-message__spinner" />
            {processingMessage}
          </div>
          <div className="progress-bar">
            <div
              className="progress-bar__fill"
              style={{ width: `${processingProgress}%` }}
            />
          </div>
          <div className="actions-row">
            <span style={{ fontSize: 12, color: '#718096' }}>
              {Math.round(processingProgress)}% complete
            </span>
            {onCancel && (
              <button className="btn btn--danger btn--sm" onClick={onCancel}>
                Cancel
              </button>
            )}
          </div>
        </section>
      )}

      {/* ─── 2. Processing Summary ─── */}
      {hasResults && !isProcessing && (
        <div style={{ marginTop: 24 }}>
          <ProcessingSummary datasets={datasets} />
        </div>
      )}

      {/* ─── 3. Dataset & Table Inspection ─── */}
      {hasResults && (
        <div style={{ marginTop: 24 }}>
          <DatasetPreview
            datasets={datasets}
            onToggleDatasetSelect={onToggleDatasetSelect}
            onSelectAllDatasets={onSelectAllDatasets}
            onDeselectAllDatasets={onDeselectAllDatasets}
            onUpdateDataset={onUpdateDataset}
            onToggleTableExclude={onToggleTableExclude}
            onRemoveDataset={onRemoveDataset}
          />
        </div>
      )}

      {/* ─── 4. Submit to Workflow Section ─── */}
      {hasResults && !isProcessing && (
        <div style={{ marginTop: 24 }}>
          <SubmissionSection
            datasets={datasets}
            onSubmissionStart={onSubmissionStart}
            onSubmissionComplete={onSubmissionComplete}
          />
        </div>
      )}
    </div>
  );
}
