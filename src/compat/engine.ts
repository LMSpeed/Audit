import { array, object } from '../protocols/completion.js';
import type { AuditInput } from '../schema/index.js';
import type {
  RelayAuditEngineOutput,
  RelayAuditEngineStep,
  RelayAuditEngineStepId,
  RelayAuditProgressEvent,
} from './types.js';
export type RelayAuditInput = {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  protocol?: AuditInput['target']['protocol'];
  thinking?: boolean;
  contextWindowTokens?: number;
  tokenBaselines?: Record<string, number>;
  detection?: Omit<
    AuditInput,
    'target' | 'apiKey' | 'profile' | 'probes' | 'collection'
  >;
};
export type RelayAuditEngineOptions = {
  stepIds?: readonly RelayAuditEngineStepId[];
  onProgress?: (event: RelayAuditProgressEvent) => void | Promise<void>;
  onStepComplete?: (output: RelayAuditEngineOutput) => void | Promise<void>;
};
function parseObservations(value: unknown) {
  try {
    return typeof value === 'string' ? object(JSON.parse(value)) : {};
  } catch {
    return {};
  }
}

function modelMeasurement(observations: Record<string, unknown>) {
  if (observations.capacityStatus === 'unmeasured') return false;
  return (
    observations.decision === 'ranked' ||
    (typeof observations.largestAcceptedCharacters === 'number' &&
      observations.largestAcceptedCharacters > 0) ||
    (typeof observations.acquired === 'number' && observations.acquired > 0) ||
    array(observations.observations).length > 0 ||
    acquiredCompletion(observations)
  );
}

function acquiredCompletion(observations: Record<string, unknown>) {
  const { outcome, status } = observations;
  return (
    typeof status === 'number' &&
    status >= 200 &&
    status < 300 &&
    (outcome === 'answer' ||
      outcome === 'safety_refusal' ||
      outcome === 'incomplete')
  );
}

function modelStepEvidence(step: RelayAuditEngineStep) {
  const observations = parseObservations(step.evidence[0]?.value);
  const requestEvidence = object(observations.requestEvidence);
  const exchanges = array(requestEvidence.exchanges).map(object);
  const responses = exchanges.map(({ response }) => object(response));
  const checks = step.tests.map(({ evidenceEn }) =>
    parseObservations(evidenceEn)
  );
  const measured =
    observations.capacityStatus !== 'unmeasured' &&
    (modelMeasurement(observations) ||
      checks.some(modelMeasurement) ||
      responses.some(({ completion }) =>
        acquiredCompletion(object(completion))
      ));
  const failureStatus = [observations, ...checks, ...responses].find(
    ({ status }) => typeof status === 'number' && status >= 400
  )?.status;
  const preflight =
    step.status === 'inconclusive' &&
    step.tests.length === 0 &&
    exchanges.length === 0 &&
    !requestEvidence.omittedExchanges &&
    failureStatus === undefined &&
    observations.reason !== 'incomplete_numeric_samples' &&
    observations.reason !== 'incomplete_measurement' &&
    observations.reason !== 'incomplete_samples';
  return { measured, preflight, failureStatus };
}

export function summarizeLegacyAudit(
  _input: RelayAuditInput,
  steps: RelayAuditEngineStep[]
): RelayAuditEngineOutput['summary'] {
  const modelSteps = steps.filter(
    (step) =>
      ![
        'model_list',
        'infrastructure_recon',
        'infrastructure_fingerprint',
        'error_leakage',
      ].includes(step.id)
  );
  const evidence = modelSteps.some((step) =>
    step.tests.some(
      (test) =>
        test.status === 'passed' ||
        test.status === 'failed' ||
        test.status === 'warning'
    )
  );
  const acquired = steps.some((step) => step.status === 'completed');
  const measurements = modelSteps.map(modelStepEvidence);
  const blocked =
    modelSteps.length > 0 &&
    !evidence &&
    !measurements.some(({ measured }) => measured) &&
    !measurements.every(({ preflight }) => preflight);
  const status = measurements.find(
    ({ failureStatus }) => failureStatus !== undefined
  )?.failureStatus;
  const reason =
    status === 401 || status === 403
      ? 'auth_failed'
      : status === 402
        ? 'quota_limited'
        : status === 429
          ? 'rate_limited'
          : status === 404
            ? 'model_unavailable'
            : status === 400 || status === 422
              ? 'request_rejected'
              : typeof status === 'number' && status >= 500
                ? 'upstream_error'
                : 'request_failed';
  const finding = steps.some((step) =>
    step.tests.some(
      (test) =>
        ['critical', 'warning'].includes(test.severity) &&
        test.status === 'failed'
    )
  );
  return {
    verdict: finding
      ? 'caution'
      : evidence || (acquired && modelSteps.length === 0)
        ? 'trusted'
        : 'unknown',
    headlineZh: blocked
      ? '未获取足够的模型证据'
      : finding
        ? '检测发现契约差异'
        : '已完成所选检测；结果仅描述本次观测',
    headlineEn: blocked
      ? 'Insufficient model evidence'
      : finding
        ? 'Observed contract differences'
        : 'Selected checks finished; results describe this run only',
    ...(blocked
      ? { completionStatus: 'blocked', completionReason: reason }
      : !evidence && modelSteps.length > 0
        ? { completionStatus: 'complete' }
        : {}),
  };
}
