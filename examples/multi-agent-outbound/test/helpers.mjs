import { fingerprint } from '../mock/canonical-json.mjs';
import { MockAgentHailApi } from '../mock/agenthail-api.mjs';
import { MockOutboundProvider } from '../mock/provider-api.mjs';
import { prepareOutbound } from '../mock/approval-flow.mjs';

export function createClock(initial = '2030-01-01T12:00:00.000Z') {
  let milliseconds = Date.parse(initial);
  return {
    now: () => new Date(milliseconds).toISOString(),
    advance: (deltaMilliseconds) => {
      milliseconds += deltaMilliseconds;
      return new Date(milliseconds).toISOString();
    },
  };
}

export function sampleProspect(overrides = {}) {
  return {
    prospect_id: 'prospect-demo-001',
    name: 'Avery Example',
    company: 'Example Research Labs',
    email: 'avery@example.invalid',
    research_summary:
      'Example Research Labs publishes public material about reliable automation.',
    qualification_reason:
      'The fictional company matches the local reliability campaign.',
    campaign_id: 'campaign-demo-001',
    agent_run_id: 'agent-run-demo-001',
    step_id: 'outbound-send-001',
    ...overrides,
  };
}

export function createHarness(clock = createClock()) {
  return {
    clock,
    agentHail: new MockAgentHailApi({ now: clock.now }),
    provider: new MockOutboundProvider({ now: clock.now }),
  };
}

export function prepare(harness, options = {}) {
  return prepareOutbound({
    agentHail: harness.agentHail,
    prospect: options.prospect ?? sampleProspect(),
    now: harness.clock.now,
    expiresAt: options.expiresAt,
  });
}

export function decide(harness, prepared, decision = 'approved') {
  const durable = prepared.resume_envelope;
  return harness.agentHail.decide({
    proposalId: durable.proposal_id,
    decision,
    expectedVersion: durable.proposal_version,
    message: `${decision} by local automated fixture`,
    idempotencyKey: `decision-${fingerprint([
      durable.proposal_id,
      decision,
    ]).slice(0, 48)}`,
  });
}
