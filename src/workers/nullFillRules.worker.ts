import type { WorkflowResultData } from '../types/utos';
import { runLocalRulesOnDataset, type LocalRulesRunOutput } from '../utils/nullFillRules';

interface RulesWorkerRequest {
  type: 'run_rules';
  data: WorkflowResultData;
  schemaOverride?: Record<string, unknown> | null;
}

interface RulesWorkerResponse {
  type: 'complete' | 'error';
  output?: LocalRulesRunOutput;
  error?: string;
}

const workerScope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<RulesWorkerRequest>) => void) | null;
  postMessage: (message: RulesWorkerResponse) => void;
};

workerScope.onmessage = (event: MessageEvent<RulesWorkerRequest>) => {
  if (event.data.type !== 'run_rules') return;
  try {
    const output = runLocalRulesOnDataset(event.data.data, event.data.schemaOverride);
    workerScope.postMessage({ type: 'complete', output });
  } catch (error) {
    workerScope.postMessage({
      type: 'error',
      error: error instanceof Error ? error.message : 'Local rule imputation failed.',
    });
  }
};
