import assert from 'node:assert/strict';
import { MockAgentHailApi } from '../mock/agenthail-api.mjs';
import { MockOutboundProvider } from '../mock/provider-api.mjs';
import { prepareOutbound, resumeOutbound } from '../mock/approval-flow.mjs';
import { fingerprint } from '../mock/canonical-json.mjs';

const now = () => '2030-01-01T12:00:00.000Z';
const agentHail = new MockAgentHailApi({ now });
const provider = new MockOutboundProvider({ now });
const prospect = {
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
};

const prepared = prepareOutbound({ agentHail, prospect, now });
agentHail.decide({
  proposalId: prepared.resume_envelope.proposal_id,
  decision: 'approved',
  expectedVersion: prepared.resume_envelope.proposal_version,
  message: 'Approved by local demo fixture.',
  idempotencyKey: `decision-${fingerprint([
    prepared.resume_envelope.proposal_id,
    'approved',
  ]).slice(0, 48)}`,
});
const result = resumeOutbound({
  agentHail,
  provider,
  durable: prepared.resume_envelope,
  providerMode: 'success',
  now,
});

assert.equal(result.status, 'completed');
assert.equal(provider.snapshot().action_count, 1);
console.log(
  JSON.stringify(
    {
      preparation_state: prepared.state,
      final_result: result,
      provider_action_count: provider.snapshot().action_count,
      real_outbound_actions: 0,
    },
    null,
    2,
  ),
);
