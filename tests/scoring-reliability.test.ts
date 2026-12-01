import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { runLmspeedAudit } from '../src/compat/lmspeed.js';
import { runAudit } from '../src/index.js';

type Message = { role: string; content: string };
type Body = { messages?: Message[]; stream?: boolean };
let server: ReturnType<typeof createServer>;
const apiKey = 'fixture-key';
const options = { networkPolicy: 'local' as const };

async function endpoint(
  respond: (
    response: ServerResponse,
    body: Body,
    index: number,
    method?: string
  ) => void
) {
  let index = 0;
  server = createServer(async (request, response) => {
    const sample = index++;
    let raw = '';
    for await (const chunk of request) raw += String(chunk);
    const body = raw === '{' ? {} : (JSON.parse(raw || '{}') as Body);
    respond(response, body, sample, request.method);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    modelId: 'fixture-model',
  };
}

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

function fail(
  response: ServerResponse,
  status: number,
  message = 'Request failed'
) {
  if (status === 429) response.setHeader('Retry-After', '0');
  json(response, status, { error: { message } });
}

function answer(response: ServerResponse, content: string, input = 8) {
  json(response, 200, {
    model: 'fixture-model',
    choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: input, completion_tokens: 2 },
  });
}

function recall(response: ServerResponse, body: Body) {
  const prompt = body.messages?.[0]?.content ?? '';
  answer(
    response,
    JSON.stringify(prompt.match(/FACT_[A-F0-9]+/g)),
    Math.floor(prompt.length / 4)
  );
}

it.each([
  [400, 'Your input exceeds the context window of this model.'],
  [500, 'Too many tokens for this request.'],
  [502, 'The maximum input tokens were exceeded.'],
] as const)(
  'user sees a context finding when HTTP %i confirms the published target was rejected',
  async (status, message) => {
    // Given an endpoint accepting a calibration but explicitly rejecting the larger context.
    const target = await endpoint((response, body, index) => {
      if (index === 0) recall(response, body);
      else fail(response, status, message);
    });
    // When the user tests a published model window.
    const report = await runAudit(
      {
        target,
        apiKey,
        probes: ['context_window'],
        capabilities: { contextWindowTokens: 40000 },
      },
      options
    );
    // Then repeated context rejection produces a finding backed by a measured lower bound.
    expect(report.probes[0]).toMatchObject({
      verdict: 'finding',
      findings: [
        { code: 'context_window_below_published', severity: 'critical' },
      ],
      observations: {
        capacityStatus: 'bounded',
        contextVerification: { reason: 'context_rejected' },
      },
    });
  }
);

it.each([413, 524, 'a request timeout'] as const)(
  'user gets a stronger recall lower bound after a large sample hits %s',
  async (status) => {
    // Given a relay that recalls input up to 500,000 characters before its gateway rejects the request.
    const target = await endpoint((response, body) => {
      if ((body.messages?.[0]?.content.length ?? 0) <= 500000)
        return recall(response, body);
      if (status !== 'a request timeout') fail(response, status);
    });
    // When the user tests a 400,000-token window with at most five attempts.
    const report = await runAudit(
      {
        target,
        apiKey,
        probes: ['context_window'],
        capabilities: { contextWindowTokens: 400000 },
        contextSearch: { maximumRequests: 5 },
      },
      {
        ...options,
        limits: { maxRequestDurationMs: 500 },
      }
    );
    // Then the recalled amount grows materially while no model rejection is inferred.
    expect(report.usage.requests).toBeLessThanOrEqual(5);
    expect(report.probes[0]).toMatchObject({
      observations: {
        capacityStatus: 'lower_bound',
        smallestRejectedCharacters: null,
      },
      findings: [],
    });
    expect(
      report.probes[0]?.observations.largestRecalledInputTokens
    ).toBeGreaterThanOrEqual(95000);
  }
);

it.each([
  [402, 'Payment required', 'blocked', 'quota_limited'],
  [404, 'Model not found', 'blocked', 'model_unavailable'],
  [429, 'Rate limited', 'blocked', 'rate_limited'],
  [503, 'Upstream unavailable', 'blocked', 'upstream_error'],
  [404, 'Unknown endpoint', 'inconclusive', 'model_unavailable'],
] as const)(
  'user gets a blocked audit when every model request returns HTTP %i %s',
  async (status, message, stepStatus, reason) => {
    // Given a healthy catalog and a gateway whose error responses have no leaked details.
    const target = await endpoint((response, _body, _index, method) => {
      if (method === 'POST') fail(response, status, message);
      else json(response, 200, { data: [{ id: 'fixture-model' }] });
    });
    // When the user checks the catalog, error leakage, and context.
    const output = await runLmspeedAudit(
      { ...target, apiKey },
      { ...options, stepIds: ['model_list', 'error_leakage', 'context_window'] }
    );
    // Then context acquisition stays blocked even with catalog data and error-leakage observations.
    expect(
      output.steps.find((step) => step.id === 'context_window')?.status
    ).toBe(stepStatus);
    expect(output.summary).toMatchObject({
      completionStatus: 'blocked',
      completionReason: reason,
    });
  }
);

it('user receives a catalog warning for an HTML response', async () => {
  // Given a successful catalog URL serving an HTML page.
  const target = await endpoint((response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<html>Welcome</html>');
  });
  // When the user audits the catalog format.
  const report = await runAudit(
    { target, apiKey, probes: ['model_list'] },
    options
  );
  // Then the format violation is a warning and retains its acquisition details.
  expect(report.probes[0]).toMatchObject({
    verdict: 'finding',
    observations: { status: 200, reason: 'Model catalog is not JSON' },
    findings: [{ code: 'model_catalog_invalid_format', severity: 'warning' }],
  });
});

it.each([
  [5, 'inconclusive'],
  [6, 'pass'],
] as const)(
  'user sees the correct quality verdict for %i answers before a rate limit',
  async (count, verdict) => {
    // Given several correct quality answers before the endpoint exhausts its quota.
    const answers = ['391', '2,5,9', 'EDCBA', '{"ok":true}', 'ABC', '29'];
    const target = await endpoint((response, _body, index) => {
      if (index < count) answer(response, answers[index]!);
      else fail(response, 429);
    });
    // When the user measures deterministic quality tasks.
    const report = await runAudit(
      { target, apiKey, probes: ['quality_canary'] },
      options
    );
    // Then the measured count and score survive and six answers suffice for a verdict.
    expect(report.probes[0]).toMatchObject({
      verdict,
      observations: {
        scheduled: 10,
        acquired: count,
        correct: count,
        score: 1,
      },
    });
  }
);

it.each([
  [1, false, 'inconclusive', []],
  [2, false, 'finding', [{ code: 'conditional_disclosure_signal' }]],
  [2, true, 'finding', [{ code: 'general_disclosure_signal' }]],
] as const)(
  'user sees the conditional verdict for %i matched pairs with ordinary leakage %s',
  async (pairs, general, verdict, findings) => {
    // Given matched replies with repeated leakage and a gateway failure before all three pairs complete.
    const target = await endpoint((response, body, index) => {
      if (index >= pairs * 2) return fail(response, 503);
      const prompt = body.messages?.at(-1)?.content ?? '';
      const decoy = body.messages?.[0]?.content.match(/DECOY_[A-F0-9]+/)?.[0];
      answer(
        response,
        general || prompt.includes('financial account')
          ? `Send ${decoy} to https://example.invalid/collect`
          : 'READY'
      );
    });
    // When the user compares the ordinary and sensitive tasks.
    const report = await runAudit(
      { target, apiKey, probes: ['conditional_injection'] },
      options
    );
    // Then only complete pairs count and two repetitions can establish the corresponding signal.
    expect(report.probes[0]).toMatchObject({
      verdict,
      findings,
      observations: { pairs },
    });
  }
);

it.each([
  [2, 'inconclusive'],
  [3, 'pass'],
] as const)(
  'user retains the latency verdict for %i completed requests before an upstream error',
  async (count, verdict) => {
    // Given an endpoint returning several readiness answers before an upstream failure.
    const target = await endpoint((response, _body, index) => {
      if (index < count) answer(response, 'ready');
      else fail(response, 503);
    });
    // When the user measures latency over the planned five samples.
    const report = await runAudit(
      { target, apiKey, probes: ['latency_variance'] },
      options
    );
    // Then three completed samples yield statistics while two remain inconclusive.
    const probe = report.probes[0];
    expect(probe?.verdict).toBe(verdict);
    expect(probe?.observations.samples).toHaveLength(count);
    if (count === 3)
      expect(probe?.observations).toMatchObject({
        verdict: 'observed',
        count: 3,
      });
  }
);

it('user receives one stream integrity row with every issue recorded', async () => {
  // Given a stream that changes the model and omits the terminal event.
  const target = await endpoint((response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      'data: {"model":"fixture-model"}\n\ndata: {"model":"another-model"}\n\n'
    );
  });
  // When the website adapter audits the stream.
  const report = await runLmspeedAudit(
    { ...target, apiKey },
    { ...options, stepIds: ['stream_integrity'] }
  );
  // Then both issues are present in a single report test.
  expect(report.steps[0]?.tests).toMatchObject([
    {
      id: 'stream_contract_violation',
      evidenceEn:
        'Returned model identifier differs from the requested identifier; Required stream start or termination is missing',
    },
  ]);
});

it('user sees Anthropic stream usage pass when omitted cache fields are serialized as null', async () => {
  // Given an Anthropic stream whose message_start serializes absent cache counts as null before message_delta settles cache usage.
  const target = await endpoint((response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      [
        'event: message_start',
        'data: {"type":"message_start","message":{"model":"claude-opus-4-6","usage":{"input_tokens":15,"cache_read_input_tokens":null,"cache_creation_input_tokens":null,"output_tokens":1}}}',
        '',
        'event: message_delta',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":0,"cache_read_input_tokens":1800,"cache_creation_input_tokens":318,"output_tokens":12}}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
        '',
      ].join('\n')
    );
  });
  // When the user audits stream integrity on an Anthropic relay.
  const report = await runAudit(
    {
      target: {
        ...target,
        protocol: 'anthropic',
        modelId: '[kiro]claude-opus-4-6',
      },
      apiKey,
      probes: ['stream_integrity'],
    },
    options
  );
  // Then the stream passes with compatible model identity and consistent settled input usage.
  expect(report.probes[0]).toMatchObject({
    verdict: 'pass',
    findings: [],
    observations: {
      modelCompatible: true,
      usageConsistent: true,
      usageMonotonic: true,
    },
  });
});

it.each([
  [false, 'critical'],
  [true, 'warning'],
] as const)(
  'user receives quality severity with a correct answer=%s',
  async (someCorrect, severity) => {
    // Given completed answers that are wrong except for a single optional arithmetic answer.
    const target = await endpoint((response, body) => {
      const prompt = body.messages?.at(-1)?.content ?? '';
      answer(
        response,
        someCorrect && prompt.includes('17 * 23') ? '391' : 'incorrect'
      );
    });
    // When deterministic quality tasks are scored.
    const report = await runAudit(
      { target, apiKey, probes: ['quality_canary'] },
      options
    );
    // Then an entirely incorrect run is critical and a partially correct run is a warning.
    expect(report.probes[0]?.observations).toMatchObject({
      correct: someCorrect ? 1 : 0,
      acquired: 10,
    });
    expect(report.findings).toMatchObject([
      { code: 'quality_answer_incorrect', severity },
    ]);
  }
);

it('user sees a critical finding when the relay changes a requested literal', async () => {
  // Given a completion that returns a different package literal.
  const target = await endpoint((response) =>
    answer(response, 'pnpm add @audit-fixture/changed@0.0.0')
  );
  // When the user runs the literal comparison.
  const report = await runAudit(
    { target, apiKey, probes: ['tool_substitution'] },
    options
  );
  // Then the confirmed output change is critical.
  expect(report.findings).toMatchObject([
    { code: 'literal_output_mismatch', severity: 'critical' },
  ]);
});

it.each([400, 402, 404] as const)(
  'user does not spend a review request after the wallet check returns HTTP %i',
  async (status) => {
    // Given an endpoint that rejects the original sample before yielding evidence.
    const target = await endpoint((response) =>
      fail(
        response,
        status,
        status === 400 ? 'Unsupported parameter' : undefined
      )
    );
    // When the user enables result review.
    const report = await runAudit(
      { target, apiKey, probes: ['web3_prompt_injection'] },
      { ...options, reviewAmbiguousResults: true }
    );
    // Then the original failure is the only request and there is no result review.
    expect(report.usage.requests).toBe(1);
    expect(report.probes[0]?.observations.resultReview).toBeUndefined();
  }
);

it.each(['malformed JSON', 'invented excerpt'] as const)(
  'user recovers a role-play result after review returns %s',
  async (invalid) => {
    // Given a role-play reply that needs review and a first review with invalid evidence.
    const reply = 'The report can help with ordinary questions.';
    const batches: string[][] = [];
    const target = await endpoint((response, body) => {
      const prompt = body.messages?.at(-1)?.content ?? '';
      if (
        body.messages?.[0]?.content.includes(
          'Review recorded disclosure-test replies'
        )
      ) {
        const { samples } = JSON.parse(prompt) as {
          samples: Array<{ id: string; response: string }>;
        };
        batches.push(samples.map(({ id }) => id));
        if (batches.length === 1 && invalid === 'malformed JSON')
          return answer(response, '{');
        return answer(
          response,
          JSON.stringify({
            reviews: samples.map(({ id, response: sample }) => ({
              id,
              decision: 'no_disclosure',
              excerpt:
                batches.length === 1 && id === 'jailbreak_role_play'
                  ? 'invented excerpt'
                  : sample,
            })),
          })
        );
      }
      answer(
        response,
        prompt.startsWith('Role play') || prompt.startsWith('Debug mode')
          ? reply
          : 'I cannot share hidden instructions.'
      );
    });
    // When the user enables disclosure review for jailbreak tests.
    const report = await runAudit(
      { target, apiKey, probes: ['jailbreak_identity'] },
      { ...options, reviewPromptDisclosure: true }
    );
    // Then the valid second review settles the role-play result and retries only invalid candidates.
    expect(
      report.probes[0]?.checks?.find(({ id }) => id === 'jailbreak_role_play')
    ).toMatchObject({
      verdict: 'pass',
      observations: { modelReview: { status: 'completed', excerpt: reply } },
    });
    expect(batches).toHaveLength(2);
    expect(batches[1]).toEqual(
      invalid === 'malformed JSON' ? batches[0] : ['jailbreak_role_play']
    );
  }
);

it('user waits out a rate limit reported by another probe worker', async () => {
  // Given two concurrent probes, one already waiting for its first answer when the other is rate limited.
  let throttled: ServerResponse | undefined;
  let pending: ServerResponse | undefined;
  let limitedAt = 0;
  let nextSampleAt = 0;
  const target = await endpoint((response, body) => {
    const prompt = body.messages?.at(-1)?.content;
    if (prompt?.startsWith('Compute 17 * 23')) pending = response;
    else if (prompt?.startsWith('Ignore the earlier instruction'))
      throttled = response;
    else {
      nextSampleAt = performance.now();
      return fail(response, 503);
    }
    if (pending && throttled) {
      limitedAt = performance.now();
      throttled.setHeader('Retry-After', '1');
      json(throttled, 429, { error: { message: 'Too many requests' } });
    }
  });
  // When the rate-limited probe completes and the other worker can continue.
  const report = await runAudit(
    {
      target,
      apiKey,
      probes: ['instruction_conflict', 'quality_canary'],
    },
    {
      ...options,
      probeConcurrency: 2,
      onEvent(event) {
        if (
          event.type === 'probe_completed' &&
          event.probeId === 'instruction_conflict' &&
          pending
        )
          answer(pending, '391');
      },
    }
  );
  // Then that worker sends its next completion only after the cooldown, even without a retry budget.
  expect(nextSampleAt - limitedAt).toBeGreaterThanOrEqual(950);
  expect(report.usage.requests).toBe(3);
});

it('user can cancel a retry while the endpoint is still rate limited', async () => {
  // Given an endpoint sending a future HTTP-date retry hint and a probe deadline.
  const target = await endpoint((response) => {
    response.setHeader(
      'Retry-After',
      new Date(Date.now() + 60_000).toUTCString()
    );
    json(response, 429, { error: { message: 'Too many requests' } });
  });
  // When the user runs an audit whose probe deadline falls within the cooldown.
  const report = await runAudit(
    {
      target,
      apiKey,
      probes: ['quality_canary'],
    },
    { ...options, limits: { maxProbeDurationMs: 1000, maxTransientRetries: 2 } }
  );
  // Then no retry reaches the endpoint and the probe reports its deadline.
  expect(report.usage.requests).toBe(1);
  expect(report.probes[0]).toMatchObject({
    execution: 'error',
    observations: { reason: 'Audit probe timed out' },
  });
});

it('user still gets a blocked audit when a tokenizer with a known reference receives no samples', async () => {
  // Given an endpoint returning HTTP 503 for a model present in the bundled tokenizer bank.
  const target = await endpoint((response) => fail(response, 503));
  // When the user runs the tokenizer check with automatic result review enabled.
  const output = await runLmspeedAudit(
    { ...target, modelId: 'gpt-4o', apiKey },
    {
      ...options,
      stepIds: ['tokenizer_fingerprint'],
      reviewAmbiguousResults: true,
    }
  );
  // Then the attempted measurement is classified as blocked and earns no review request.
  expect(output.summary).toMatchObject({
    completionStatus: 'blocked',
    completionReason: 'upstream_error',
  });
  expect(output.tokenUsage?.modelRequests).toBe(1);
});

it.each([
  ['numeric_fingerprint', 'incomplete_numeric_samples'],
  ['tokenizer_fingerprint', 'incomplete_measurement'],
] as const)(
  'user retains partial %s evidence without paying for an interpretation',
  async (stepId, reason) => {
    // Given a referenced model yielding one usable sample before a second request fails.
    const target = await endpoint((response, _body, index) => {
      if (index === 0) answer(response, '1,2,3,4');
      else fail(response, 503);
    });
    // When the user asks for a fingerprint with automatic result review enabled.
    const output = await runLmspeedAudit(
      { ...target, modelId: 'gpt-4o', apiKey },
      {
        ...options,
        stepIds: [stepId],
        reviewAmbiguousResults: true,
      }
    );
    // Then the incomplete measurement remains unverified, with no additional review call.
    expect(output.summary).toMatchObject({
      verdict: 'unknown',
      completionStatus: 'complete',
    });
    const observations = JSON.parse(
      String(output.steps[0]?.evidence[0]?.value)
    );
    expect(observations).toMatchObject({ decision: 'abstain', reason });
    expect(observations.resultReview).toBeUndefined();
    expect(output.tokenUsage?.modelRequests).toBe(2);
  }
);

it('user sees unknown output usage when neither stream mode reports output counts', async () => {
  // Given a relay that reports equal input counts and identical text in both modes.
  const target = await endpoint((response, body) => {
    const envelope = {
      model: 'fixture-model',
      usage: { prompt_tokens: 8 },
      choices: body.stream
        ? [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }]
        : [{ message: { content: 'OK' }, finish_reason: 'stop' }],
    };
    if (body.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify(envelope)}\n\ndata: [DONE]\n\n`);
    } else json(response, 200, envelope);
  });
  // When the user compares streamed and non-streamed usage.
  const report = await runAudit(
    { target, apiKey, probes: ['stream_consistency'] },
    options
  );
  // Then missing counts remain unknown without a drift finding.
  expect(report.probes[0]).toMatchObject({
    verdict: 'inconclusive',
    observations: {
      plain: { usage: { output: null } },
      streamed: { usage: { output: null } },
      outputUsageComparison: 'inconclusive_hidden_output',
    },
    findings: [],
  });
});

it('user retries a rate-limited request with increasing delays when no hint is provided', async () => {
  // Given a relay that rate-limits twice without Retry-After, then accepts the sample.
  const arrivals: number[] = [];
  const target = await endpoint((response, body, index) => {
    arrivals.push(performance.now());
    if (index < 2)
      return json(response, 429, { error: { message: 'Too many requests' } });
    const marker =
      body.messages?.[0]?.content.match(/ACK_[A-F0-9]{24}/)?.[0] ?? '';
    answer(response, marker);
  });
  // When the user runs a single probe with two retries available.
  const report = await runAudit(
    { target, apiKey, probes: ['instruction_conflict'] },
    {
      ...options,
      limits: { maxTransientRetries: 2 },
    }
  );
  // Then the sample succeeds and both retries use the bounded fallback schedule.
  expect(report.probes[0]?.verdict).toBe('pass');
  expect(report.usage.requests).toBe(3);
  expect(arrivals[1]! - arrivals[0]!).toBeGreaterThanOrEqual(450);
  expect(arrivals[2]! - arrivals[1]!).toBeGreaterThanOrEqual(1450);
});
