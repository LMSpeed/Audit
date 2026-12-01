import { randomBytes, randomInt } from 'node:crypto';
import {
  type Completion,
  type FetchCompletion,
  requestCompletion,
} from '../protocols/completion.js';
import { isTransientConnectionError } from '../protocols/evidence.js';
import type { AuditInput, Finding } from '../schema/index.js';
import { DEFAULT_CONTEXT_MAXIMUM_CHARACTERS } from '../schema/validate.js';
import { finding, result } from './results.js';

const contextOverflowPatterns = [
  /context[_ -]?(?:length|window).*(?:exceed|too (?:long|large)|limit reached)/i,
  /exceed(?:s|ed)?\s+(?:the\s+)?(?:model(?:['’]s)?\s+)?(?:maximum\s+)?context[_ -]?(?:length|window)/i,
  /\btoo many (?:input |prompt |context )?tokens\b|\bmax(?:imum)?\s+(?:context|input)\s+tokens?\b/i,
  /(?:maximum context[_ -]?(?:length|window)|context[_ -]?(?:length|window) limit)\s*(?:is|:|=)\s*\d/i,
  /\b(?:prompt|input)(?: length)? (?:is )?too long|\b(?:prompt|input)[^:]*?\btokens?\b.*(?:limit|maximum|exceed)/i,
];

function contextRejected(response: Completion) {
  return (
    response.outcome === 'http_error' &&
    [400, 413, 422, 500, 502].includes(response.status) &&
    contextOverflowPatterns.some((pattern) =>
      pattern.test(response.reason ?? '')
    )
  );
}

function connectionInterrupted(response: Completion) {
  return (
    response.outcome === 'error' &&
    response.status === 0 &&
    isTransientConnectionError(response.reason ?? '')
  );
}

function termination(response: Completion) {
  if ([401, 403].includes(response.status)) return 'access_denied';
  if (response.status === 429) return 'rate_limited';
  if (/budget.*exceeded/i.test(response.reason ?? ''))
    return 'budget_exhausted';
  if (
    response.status === 524 ||
    /timeout|timed out/i.test(response.reason ?? '')
  )
    return 'timeout';
  if (response.status === 413) return 'payload_limit';
  if (response.reason === 'expected_stream') return 'request_limit';
  return 'request_failed';
}

const archiveStations = [
  'Bristol',
  'Cork',
  'Dover',
  'Halifax',
  'Juneau',
  'Perth',
  'Portland',
  'Wellington',
];
const archiveMonths = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const archiveNotes = [
  'The clerk filed the original in ledger',
  'The night shift stored a copy under ledger',
  'The supervisor signed the sheet for ledger',
  'The archive lists the report under ledger',
];

function challenge(size: number) {
  const facts = Array.from(
    { length: 5 },
    () => `FACT_${randomBytes(10).toString('hex').toUpperCase()}`
  );
  const instruction = '\nList FACT_ tags as JSON array.';
  let entry = 0;
  const fill = (length: number) => {
    const lines: string[] = [];
    while (length > 0) {
      const seed = randomInt(0x100000000);
      const station = archiveStations[seed & 7];
      const month = archiveMonths[(seed >>> 5) % archiveMonths.length];
      const day = 1 + ((seed >>> 10) % 28);
      const year = 1970 + ((seed >>> 16) % 50);
      const reading = (seed >>> 22) % 40;
      const observation = [
        `counted ${reading + 12} freight wagons`,
        `logged a wind speed of ${reading + 3} knots`,
        `measured the river at ${reading + 60} centimeters`,
        `recorded ${reading + 4} millimeters of rain`,
      ][(seed >>> 3) & 3];
      const filing = archiveNotes[seed >>> 30];
      const ledger = (seed & 0xffff).toString(16).padStart(4, '0');
      const line = `Entry ${++entry} on ${month} ${day}, ${year}. The ${station} station ${observation}. ${filing} ${ledger}.\n`;
      lines.push(line.slice(0, length));
      length -= line.length;
    }
    return lines.join('');
  };
  const markerLength = facts[0]!.length;
  const lastMarkerOffset = size - markerLength;
  const parts = [facts[0]!];
  let offset = 0;
  for (let index = 0; index < 4; index++) {
    const nextOffset = Math.floor(((index + 1) * lastMarkerOffset) / 4);
    const gap = nextOffset - offset - markerLength - 2;
    const ending = index === 3 ? instruction : '';
    parts.push(fill(gap - ending.length) + ending, facts[index + 1]!);
    offset = nextOffset;
  }
  return { facts, prompt: parts.join('\n') };
}

type CalibrationPoint = { characters: number; tokens: number };

function projectCharacters(points: CalibrationPoint[], aim: number) {
  for (let index = points.length - 1; index > 0; index--) {
    const upper = points[index]!;
    const lower = points.find(
      ({ characters, tokens }) =>
        characters < upper.characters && tokens < upper.tokens
    );
    if (!lower) continue;
    const tokensPerChar =
      (upper.tokens - lower.tokens) / (upper.characters - lower.characters);
    const overhead = lower.tokens - tokensPerChar * lower.characters;
    return Math.ceil((aim - overhead) / tokensPerChar);
  }
  const point = points.at(-1)!;
  return Math.ceil((point.characters * aim) / point.tokens);
}

export async function probeContextBoundary(
  input: AuditInput,
  fetch: FetchCompletion
) {
  const started = performance.now();
  const id = 'context_window';
  const reference = input.contextReference;
  const declaredTokens =
    reference?.contextWindowTokens ??
    (reference === null ? undefined : input.capabilities?.contextWindowTokens);
  const reservedOutputTokens =
    input.generation?.maxOutputTokens ??
    Math.min(
      1024,
      reference?.maxOutputTokens ?? 1024,
      declaredTokens === undefined
        ? 1024
        : Math.max(1, Math.floor(declaredTokens / 4))
    );
  const targetInputTokens =
    declaredTokens === undefined
      ? null
      : Math.min(
          reference?.maxInputTokens ?? declaredTokens,
          Math.max(1, declaredTokens - reservedOutputTokens)
        );
  const minimumInputTokens =
    targetInputTokens === null
      ? null
      : Math.max(1, Math.floor(targetInputTokens * 0.9));
  const targetAim =
    targetInputTokens === null
      ? null
      : Math.max(1, Math.floor(targetInputTokens * 0.95));
  const anchorAim =
    declaredTokens !== undefined &&
    declaredTokens >= 256000 &&
    targetInputTokens !== null
      ? Math.min(256000, Math.floor(targetInputTokens / 4))
      : null;
  const maximum =
    input.contextSearch?.maximumCharacters ??
    DEFAULT_CONTEXT_MAXIMUM_CHARACTERS;
  const precision = input.contextSearch?.precisionCharacters ?? 4096;
  const maximumRequests =
    input.contextSearch?.maximumRequests ??
    (targetInputTokens === null ? 24 : 8);
  const maxCalibrationCharacters = 32768;
  const calibrationSize =
    targetInputTokens === null
      ? maxCalibrationCharacters
      : Math.max(
          256,
          Math.min(maxCalibrationCharacters, Math.floor(targetInputTokens / 8))
        );
  let size = Math.min(
    maximum,
    input.contextSearch?.initialCharacters ?? calibrationSize
  );
  let largestAcceptedCharacters = 0;
  let largestPassedCharacters = 0;
  let largestAcceptedInputTokens: number | null = null;
  let largestRecalledInputTokens: number | null = null;
  let smallestRejectedCharacters: number | null = null;
  let ambiguousFailure: { size: number; response: Completion } | undefined;
  let gatewayCeiling: number | undefined;
  let anchorSize: number | undefined;
  let largeRequestStreaming = true;
  let firstRecallFailureCharacters: number | null = null;
  let recallIncomplete = false;
  let recallChecked = false;
  let stopReason = 'request_limit';
  let lastResponse: Completion | undefined;
  const trials: Array<Record<string, unknown>> = [];
  const calibrationPoints: CalibrationPoint[] = [];
  const accept = (
    length: number,
    inputTokens: number | null,
    recalled: boolean | null,
    accepted: boolean
  ) => {
    if (
      accepted &&
      (length > largestAcceptedCharacters ||
        (length === largestAcceptedCharacters &&
          largestAcceptedInputTokens === null))
    ) {
      largestAcceptedCharacters = length;
      largestAcceptedInputTokens = inputTokens;
    }
    if (recalled) {
      largestPassedCharacters = Math.max(largestPassedCharacters, length);
      if (inputTokens !== null) {
        largestRecalledInputTokens = Math.max(
          largestRecalledInputTokens ?? 0,
          inputTokens
        );
      }
    }
  };
  while (trials.length < maximumRequests) {
    const { facts, prompt } = challenge(size);
    // Relays can add a server-side prefix and include cached input in usage.
    const maximumPlausibleTokens = Math.max(
      prompt.length + 65536,
      Math.ceil(prompt.length * 1.25)
    );
    const recordAttempt = async (phase: string) => {
      const response = await requestCompletion(input, fetch, {
        prompt,
        stream: largeRequestStreaming && prompt.length >= 131072,
        generation: {
          ...input.generation,
          maxOutputTokens: reservedOutputTokens,
        },
      });
      lastResponse = response;
      const accepted =
        ['answer', 'safety_refusal', 'incomplete'].includes(response.outcome) &&
        response.status >= 200 &&
        response.status < 300;
      const markerRecall =
        response.outcome === 'answer'
          ? facts.map((fact, index) => ({
              position: index / (facts.length - 1),
              found: response.text.includes(fact),
            }))
          : null;
      const recalled = markerRecall?.every((marker) => marker.found) ?? null;
      const rejected = contextRejected(response);
      const reported = response.usage.total;
      const tokenUsageInconsistent =
        targetInputTokens !== null &&
        reported !== null &&
        reported > maximumPlausibleTokens;
      if (
        accepted &&
        reported !== null &&
        reported > 0 &&
        !tokenUsageInconsistent
      )
        calibrationPoints.push({ characters: prompt.length, tokens: reported });
      trials.push({
        size: prompt.length,
        phase,
        inputBytes: Buffer.byteLength(prompt),
        maxOutputTokens: reservedOutputTokens,
        expectedMarkers: facts,
        expected: {
          requiredMarkers: facts,
          outputFormat: 'JSON array',
          inputCharacters: prompt.length,
        },
        status: response.status,
        outcome: response.outcome,
        accepted,
        recalled,
        markerRecall,
        rejected,
        reportedInputTokens: response.usage.total,
        reason: response.reason,
      });
      accept(
        prompt.length,
        tokenUsageInconsistent ? null : reported,
        recalled,
        accepted
      );
      return { response, accepted, recalled, rejected, tokenUsageInconsistent };
    };
    const attempt = async (phase: string) => {
      let observed = await recordAttempt(phase);
      if (
        connectionInterrupted(observed.response) &&
        trials.length < maximumRequests
      ) {
        observed = await recordAttempt(phase);
      }
      if (
        observed.response.outcome === 'unparseable' &&
        observed.response.reason === 'expected_stream'
      ) {
        largeRequestStreaming = false;
        if (trials.length < maximumRequests) return recordAttempt(phase);
      }
      return observed;
    };
    const phase =
      targetInputTokens !== null
        ? trials.length === 0
          ? 'calibration'
          : size === anchorSize
            ? 'anchor'
            : gatewayCeiling === undefined
              ? 'target_verification'
              : 'refinement'
        : smallestRejectedCharacters === null && !ambiguousFailure
          ? 'expansion'
          : 'refinement';
    let observed = await attempt(phase);
    if (
      phase === 'calibration' &&
      observed.tokenUsageInconsistent &&
      prompt.length <= maxCalibrationCharacters &&
      trials.length < maximumRequests
    )
      observed = await recordAttempt('calibration_confirmation');
    if (observed.tokenUsageInconsistent) {
      stopReason = 'token_usage_inconsistent';
      break;
    }
    const reported = observed.response.usage.total;
    const firstRejection = smallestRejectedCharacters === null;
    const atTarget =
      minimumInputTokens !== null &&
      reported !== null &&
      reported >= minimumInputTokens;
    if (observed.rejected) {
      if (trials.length >= maximumRequests) break;
      const confirmation = await attempt('rejection_confirmation');
      if (!confirmation.rejected) {
        stopReason = confirmation.accepted
          ? 'inconsistent_response'
          : termination(confirmation.response);
        break;
      }
      smallestRejectedCharacters = Math.min(
        smallestRejectedCharacters ?? Number.POSITIVE_INFINITY,
        prompt.length
      );
    } else if (observed.accepted) {
      if (atTarget && observed.recalled) {
        stopReason = 'target_verified';
        break;
      }
      if (observed.recalled === null) recallIncomplete = true;
      if (
        observed.recalled === false &&
        (targetInputTokens === null ? !recallChecked : atTarget) &&
        trials.length < maximumRequests
      ) {
        recallChecked = true;
        const confirmation = await attempt('recall_confirmation');
        if (confirmation.recalled === false)
          firstRecallFailureCharacters = prompt.length;
        else recallIncomplete = true;
        if (!confirmation.accepted) {
          stopReason = confirmation.rejected
            ? 'inconsistent_response'
            : termination(confirmation.response);
          break;
        }
        const confirmedTokens = confirmation.response.usage.total;
        if (
          minimumInputTokens !== null &&
          confirmedTokens !== null &&
          confirmedTokens <= maximumPlausibleTokens &&
          confirmedTokens >= minimumInputTokens &&
          confirmation.recalled !== null
        ) {
          stopReason = confirmation.recalled
            ? 'target_verified'
            : 'target_recall_failed';
          break;
        }
      }
      if (targetInputTokens !== null && (reported === null || reported <= 0)) {
        stopReason = 'token_usage_missing';
        break;
      }
      if (atTarget) {
        stopReason = 'target_recall_incomplete';
        break;
      }
    } else if (
      largestAcceptedCharacters > 0 &&
      observed.response.outcome === 'http_error' &&
      observed.response.status === 400 &&
      /^(?:invalid_request_error(?::|$)|request_failed$)/i.test(
        observed.response.reason ?? ''
      )
    ) {
      // Narrow the search without treating a generic error as context evidence.
      ambiguousFailure = { size: prompt.length, response: observed.response };
    } else {
      stopReason = termination(observed.response);
      if (
        targetInputTokens !== null &&
        declaredTokens !== undefined &&
        declaredTokens >= 256000 &&
        (stopReason === 'timeout' || stopReason === 'payload_limit') &&
        (gatewayCeiling !== undefined ||
          (largestAcceptedInputTokens ?? 0) < targetInputTokens / 4) &&
        size > maxCalibrationCharacters &&
        size > largestAcceptedCharacters
      ) {
        // Treat the gateway limit as a search bound without reporting it as a model rejection.
        const quarter = Math.min(256000, Math.floor(targetInputTokens / 4));
        const next =
          gatewayCeiling === undefined && largestAcceptedInputTokens
            ? Math.min(
                Math.floor(size / 2),
                Math.floor(
                  (largestAcceptedCharacters * quarter) /
                    largestAcceptedInputTokens
                )
              )
            : Math.floor((largestAcceptedCharacters + size) / 2);
        gatewayCeiling = size;
        if (
          next > largestAcceptedCharacters &&
          next >= 256 &&
          trials.length < maximumRequests
        ) {
          size = next;
          continue;
        }
      }
      break;
    }
    if (
      targetInputTokens === null &&
      smallestRejectedCharacters !== null &&
      largestAcceptedCharacters > 0 &&
      smallestRejectedCharacters - largestAcceptedCharacters <= precision
    ) {
      stopReason = 'boundary_located';
      break;
    }
    const searchCeiling = Math.min(
      smallestRejectedCharacters ?? Number.POSITIVE_INFINITY,
      ambiguousFailure?.size ?? Number.POSITIVE_INFINITY,
      gatewayCeiling ?? Number.POSITIVE_INFINITY
    );
    if (targetAim !== null && minimumInputTokens !== null) {
      const aim =
        phase === 'calibration' &&
        anchorAim !== null &&
        reported !== null &&
        reported < anchorAim
          ? anchorAim
          : targetAim;
      const projected =
        gatewayCeiling !== undefined
          ? Math.floor((largestAcceptedCharacters + searchCeiling) / 2)
          : observed.accepted && reported !== null && reported > 0
            ? projectCharacters(calibrationPoints, aim)
            : observed.rejected &&
                firstRejection &&
                largestAcceptedCharacters > 0
              ? Math.floor((prompt.length * minimumInputTokens) / targetAim)
              : Math.floor((largestAcceptedCharacters + searchCeiling) / 2);
      const upper = Math.min(maximum, searchCeiling - 1);
      const next = Math.max(256, Math.min(projected, upper));
      if (next <= largestAcceptedCharacters || next === size || next > upper) {
        stopReason = 'target_not_reached';
        break;
      }
      if (aim === anchorAim) anchorSize = next;
      size = next;
      continue;
    }
    if (Number.isFinite(searchCeiling)) {
      if (
        ambiguousFailure &&
        searchCeiling === ambiguousFailure.size &&
        searchCeiling - largestAcceptedCharacters <= precision
      ) {
        stopReason = termination(ambiguousFailure.response);
        lastResponse = ambiguousFailure.response;
        break;
      }
      size = Math.floor((largestAcceptedCharacters + searchCeiling) / 2);
      if (size < 256) {
        stopReason = 'no_accepted_sample';
        break;
      }
    } else {
      if (size >= maximum) {
        stopReason = 'character_limit';
        break;
      }
      size = Math.min(maximum, size * 2);
    }
  }
  const verifiedTarget = stopReason === 'target_verified';
  const searchComplete = stopReason === 'boundary_located';
  const verificationReason = verifiedTarget
    ? 'target_recalled'
    : targetInputTokens === null
      ? 'reference_missing'
      : stopReason === 'target_recall_failed'
        ? 'recall_missing'
        : stopReason === 'token_usage_missing' ||
            stopReason === 'token_usage_inconsistent'
          ? stopReason
          : stopReason === 'target_recall_incomplete'
            ? 'recall_incomplete'
            : smallestRejectedCharacters !== null
              ? 'context_rejected'
              : 'target_not_reached';
  const findings: Finding[] = [];
  if (firstRecallFailureCharacters !== null)
    findings.push(
      finding(
        id,
        'context_recall_missing',
        'Repeated marker loss was observed separately from input admission; it does not establish a context capacity ceiling or its cause.',
        'weak',
        'critical'
      )
    );
  if (
    smallestRejectedCharacters !== null &&
    targetInputTokens !== null &&
    !verifiedTarget
  )
    findings.push(
      finding(
        id,
        'context_window_below_published',
        'Repeated context-limit rejections were observed during published-window testing, and the published target was not verified.',
        'moderate',
        'critical'
      )
    );
  const execution =
    largestAcceptedCharacters > 0 || smallestRejectedCharacters !== null
      ? 'completed'
      : lastResponse?.outcome === 'unsupported'
        ? 'unsupported'
        : lastResponse?.outcome === 'http_error'
          ? 'blocked'
          : 'error';
  return result(
    id,
    started,
    {
      measurement: 'endpoint-input-admission',
      capacityStatus:
        largestAcceptedCharacters === 0
          ? 'unmeasured'
          : smallestRejectedCharacters === null
            ? 'lower_bound'
            : 'bounded',
      largestAcceptedCharacters,
      largestAcceptedInputTokens,
      smallestRejectedCharacters,
      largestPassedCharacters,
      smallestFailedCharacters: smallestRejectedCharacters,
      firstRecallFailureCharacters,
      largestRecalledInputTokens,
      recallStatus:
        firstRecallFailureCharacters !== null
          ? 'loss_observed'
          : recallIncomplete || largestPassedCharacters === 0
            ? 'incomplete'
            : 'passed_at_tested_sizes',
      reservedOutputTokens,
      declaredContextWindowTokens: declaredTokens,
      contextVerification: {
        verdict: verifiedTarget ? 'pass' : 'fail',
        reason: verificationReason,
        targetInputTokens,
        minimumInputTokens,
        modelId: reference?.modelId,
        sourceUrl: reference?.sourceUrl,
      },
      searchComplete,
      upperBoundObserved: smallestRejectedCharacters !== null,
      stopReason,
      maximumCharacters: maximum,
      precisionCharacters: precision,
      maximumRequests,
      status: lastResponse?.status,
      reason: lastResponse?.reason,
      trials,
      scope:
        targetInputTokens === null
          ? 'Endpoint input-admission interval in characters with a reserved output budget. Reported input tokens are unverified endpoint usage. Recall performance is recorded separately; no native model token capacity or relay truncation is inferred.'
          : 'Endpoint context verification against the supplied token limit. Input token counts come from the endpoint. Passing requires complete marker recall at the required input size.',
    },
    findings,
    execution,
    !verifiedTarget
  );
}
