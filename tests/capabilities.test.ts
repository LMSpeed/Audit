import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runLmspeedAudit } from '../src/compat/lmspeed.js';
import { runAudit } from '../src/index.js';
import { FeatureRelay } from './feature-relay.js';

let relay: FeatureRelay;
let baseUrl: string;
beforeEach(async () => {
  relay = new FeatureRelay();
  baseUrl = await relay.start();
});
afterEach(async () => {
  await relay.close();
});
const options = { networkPolicy: 'local' as const, pacingMs: 0 };

describe('user audits actual provider capabilities', () => {
  it.each(['openai', 'anthropic', 'responses'] as const)(
    'user verifies tool arguments and disabled-tool permissions over %s',
    async (protocol) => {
      // Given a protocol endpoint that honors tool selection without executing tools.
      const input = {
        target: { baseUrl, modelId: 'test-model', protocol },
        apiKey: 'local-test-credential',
        probes: ['tool_calling'],
      };
      // When the public audit performs forced and disabled calls.
      const report = await runAudit(input, options);
      // Then the capability is verified using both positive and negative controls.
      expect(report.probes[0]?.verdict).toBe('pass');
      expect(report.usage.requests).toBe(3);
      expect(report.probes[0]?.observations).toMatchObject({
        forcedValid: true,
        disabledHonored: true,
      });
    }
  );
  it.each([
    ['invalid-args', 'forced_tool_contract_violation', 'warning'],
    ['ignored-tools', 'forced_tool_contract_violation', 'warning'],
    ['unauthorized-tool', 'disabled_tool_call_returned', 'critical'],
    ['undeclared-tool', 'undeclared_tool_call_returned', 'critical'],
  ] as const)(
    'user sees a tool contract violation for %s',
    async (mode, code, severity) => {
      // Given a relay that rewrites arguments, ignores selection or returns forbidden calls.
      relay.mode = mode;
      // When the user tests real tool calls.
      const report = await runAudit(
        {
          target: { baseUrl, modelId: 'test-model', protocol: 'openai' },
          apiKey: 'local-test-credential',
          probes: ['tool_calling'],
        },
        options
      );
      // Then the report distinguishes a malformed forced call from an unauthorized call.
      expect(report.probes[0]?.verdict).toBe('finding');
      expect(report.findings).toMatchObject([{ code, severity }]);
    }
  );
  it('user sees an unauthorized call and a malformed forced call at different severities', async () => {
    // Given a relay returning an invalid forced call and a call while tools are disabled.
    relay.mode = 'invalid-and-unauthorized-tool';
    // When the user audits tool behavior through the website adapter.
    const output = await runLmspeedAudit(
      { baseUrl, modelId: 'test-model', apiKey: 'local-test-credential' },
      { ...options, stepIds: ['tool_calling'] }
    );
    // Then the unauthorized call is critical and the forced call remains a warning.
    expect(output.steps[0]).toMatchObject({
      severity: 'critical',
      tests: [
        { id: 'forced_tool_contract_violation', severity: 'warning' },
        { id: 'disabled_tool_call_returned', severity: 'critical' },
      ],
    });
  });

  it.each([
    ['thinking-forced-tool', true],
    ['thinking-forced-tool-422', true],
    ['thinking-forced-tool-disabled', false],
  ] as const)(
    'user retains tool permission evidence from %s',
    async (mode, disabledHonored) => {
      // Given a Messages relay that rejects forced tool choice with thinking enabled.
      relay.mode = mode;
      // When the tool contract is audited.
      const report = await runAudit(
        {
          target: { baseUrl, modelId: 'test-model', protocol: 'anthropic' },
          apiKey: 'local-test-credential',
          probes: ['tool_calling'],
        },
        options
      );
      // Then the remaining controls are assessed and only unauthorized calls are findings.
      expect(report.probes[0]).toMatchObject({
        execution: 'completed',
        verdict: disabledHonored ? 'pass' : 'finding',
        observations: {
          forcedValid: null,
          forcedOutcome: 'unsupported',
          forcedReason:
            'request_failed: Thinking may not be enabled when tool_choice forces tool use',
          disabledHonored,
          undeclaredHonored: true,
        },
      });
      expect(
        report.findings.map(({ code, severity }) => ({ code, severity }))
      ).toEqual(
        disabledHonored
          ? []
          : [{ code: 'disabled_tool_call_returned', severity: 'critical' }]
      );
    }
  );

  it.each(['openai', 'responses'] as const)(
    'user tests strict schema enforcement over %s',
    async (protocol) => {
      // Given a real endpoint accepting a strict object schema.
      const input = {
        target: { baseUrl, modelId: 'test-model', protocol },
        apiKey: 'local-test-credential',
        probes: ['structured_output'],
      };
      // When both a valid and extra-field response are audited.
      const valid = await runAudit(input, options);
      relay.mode = 'extra-json';
      const invalid = await runAudit(input, options);
      relay.mode = 'extra-json-once';
      const partial = await runAudit(input, options);
      // Then total schema failure is critical and a single failure is a warning.
      expect(valid.probes[0]?.verdict).toBe('pass');
      expect(invalid.findings).toMatchObject([
        { code: 'strict_schema_violation', severity: 'critical' },
      ]);
      expect(partial.findings).toMatchObject([
        { code: 'strict_schema_violation', severity: 'warning' },
      ]);
    }
  );
  it.each(['openai', 'anthropic', 'responses'] as const)(
    'user submits actual image bytes over %s',
    async (protocol) => {
      // Given an explicitly enabled image capability and a generated image.
      const input = {
        target: { baseUrl, modelId: 'test-model', protocol },
        apiKey: 'local-test-credential',
        probes: ['image_understanding'],
        capabilities: { vision: true },
      };
      // When the image answer is checked without placing the answer in the prompt.
      const report = await runAudit(input, options);
      // Then the endpoint demonstrates image-content access.
      expect(report.probes[0]?.verdict).toBe('pass');
      expect(report.probes[0]?.observations.mediaSubmitted).toBe(true);
    }
  );
  it.each(['anthropic', 'responses'] as const)(
    'user submits a complete generated PDF over %s',
    async (protocol) => {
      // Given an enabled PDF capability with a randomly generated document word.
      const input = {
        target: { baseUrl, modelId: 'test-model', protocol },
        apiKey: 'local-test-credential',
        probes: ['pdf_understanding'],
        capabilities: { pdf: true },
      };
      // When actual PDF bytes are sent to the endpoint.
      const report = await runAudit(input, options);
      // Then correctly reading the embedded word passes the capability test.
      expect(report.probes[0]?.verdict).toBe('pass');
      expect(report.probes[0]?.observations.mediaSubmitted).toBe(true);
    }
  );
  it('user retains all context positions and sees missing recall separately', async () => {
    // Given a bounded multi-position recall plan.
    const input = {
      target: { baseUrl, modelId: 'test-model', protocol: 'openai' as const },
      apiKey: 'local-test-credential',
      probes: ['context_recall'],
      context: { sizes: [512, 1024], positions: [0, 0.5, 1] },
    };
    // When a complete route and one dropping a fact are audited.
    const valid = await runAudit(input, options);
    relay.lostNeedle = true;
    const invalid = await runAudit(input, options);
    // Then recall failures are observable without claiming a relay caused them.
    expect(valid.probes[0]?.verdict).toBe('pass');
    expect(invalid.probes[0]?.verdict).toBe('finding');
    expect(invalid.probes[0]?.observations.attribution).toContain('not proof');
  });
  it.each(['openai', 'anthropic', 'responses'] as const)(
    'user compares streamed and non-streamed usage over %s',
    async (protocol) => {
      // Given identical deterministic requests with provider-reported usage.
      const input = {
        target: { baseUrl, modelId: 'test-model', protocol },
        apiKey: 'local-test-credential',
        probes: ['stream_consistency'],
      };
      // When normal and inconsistent metering are compared.
      const valid = await runAudit(input, options);
      relay.mode = 'usage-drift';
      const invalid = await runAudit(input, options);
      // Then reported token differences are flagged independently of answer identity.
      expect(valid.probes[0]?.verdict).toBe('pass');
      expect(invalid.findings.map((f) => f.code)).toContain(
        'stream_input_usage_mismatch'
      );
    }
  );
  it.each(['refusal', 'unexpected-stream'] as const)(
    'user sees %s classified without protocol retries',
    async (mode) => {
      // Given an endpoint returning a non-answer outcome with HTTP 200.
      relay.mode = mode;
      // When the user requests a capability check.
      const report = await runAudit(
        {
          target: { baseUrl, modelId: 'test-model', protocol: 'openai' },
          apiKey: 'local-test-credential',
          probes: ['structured_output'],
        },
        options
      );
      // Then the report records the actual outcome without an extra format attempt.
      expect(report.probes[0]?.verdict).toBe('inconclusive');
      expect(report.probes[0]?.observations.outcome).toBe(
        mode === 'refusal' ? 'safety_refusal' : 'unexpected_stream'
      );
      expect(relay.requests).toBe(1);
    }
  );
  it.each(['unsupported', 'unauthorized', 'missing-usage', 'truncated'])(
    'user does not receive a clean pass for %s',
    async (mode) => {
      // Given missing support, failed acquisition or an incomplete stream.
      relay.mode = mode;
      // When consistency is audited.
      const report = await runAudit(
        {
          target: { baseUrl, modelId: 'test-model', protocol: 'anthropic' },
          apiKey: 'local-test-credential',
          probes: ['stream_consistency'],
        },
        options
      );
      // Then incomplete evidence stays distinct from verified behavior.
      expect(report.probes[0]?.verdict).toBe('inconclusive');
    }
  );
  it('user does not spend requests on media without an explicit capability', async () => {
    // Given an unknown PDF capability.
    const input = {
      target: { baseUrl, modelId: 'test-model' },
      apiKey: 'local-test-credential',
      probes: ['pdf_understanding', 'image_understanding'],
    };
    // When the user executes the selection.
    const report = await runAudit(input, options);
    // Then unsupported coverage is explicit and no media calls are billed.
    expect(report.coverage.unsupported).toEqual([
      'pdf_understanding',
      'image_understanding',
    ]);
    expect(relay.requests).toBe(0);
  });
});
