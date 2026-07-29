import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalJson } from '../mock/canonical-json.mjs';
import { validateWorkflows, workflowDirectory } from '../scripts/validate-workflows.mjs';
import {
  createHarness,
  decide,
  prepare,
  sampleProspect,
} from './helpers.mjs';

test('both n8n workflow exports pass structural and safety validation', () => {
  const workflows = validateWorkflows();
  assert.equal(workflows.length, 2);
});

test('the exported Validate Approved Payload Code node accepts the exact action', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  decide(harness, prepared, 'approved');
  const durable = prepared.resume_envelope;
  const status = harness.agentHail.getProposal({
    proposalId: durable.proposal_id,
    requesterToken: durable.requester_token,
  });
  const receipt = harness.agentHail.getReceipt({
    proposalId: durable.proposal_id,
    requesterToken: durable.requester_token,
  });

  const output = runValidationNode({
    durable,
    status,
    receipt,
  });
  assert.deepEqual(output[0].json.authorized_action, durable.frozen_action);
  assert.equal(
    output[0].json.authorization_receipt.proposal_payload_hash,
    durable.payload_hash,
  );
});

test('the exported Validate Approved Payload Code node rejects an override mutation', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  decide(harness, prepared, 'approved');
  const durable = prepared.resume_envelope;
  const status = harness.agentHail.getProposal({
    proposalId: durable.proposal_id,
    requesterToken: durable.requester_token,
  });
  const receipt = harness.agentHail.getReceipt({
    proposalId: durable.proposal_id,
    requesterToken: durable.requester_token,
  });

  assert.throws(
    () =>
      runValidationNode({
        durable,
        status,
        receipt,
        actionOverride: { ...durable.frozen_action, subject: 'Changed' },
      }),
    /caller_override_unchanged/,
  );
});

test('event mutation keys remain unique when the execution key is 128 characters', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  decide(harness, prepared, 'approved');
  const durable = structuredClone(prepared.resume_envelope);
  const status = harness.agentHail.getProposal({
    proposalId: durable.proposal_id,
    requesterToken: durable.requester_token,
  });
  const receipt = harness.agentHail.getReceipt({
    proposalId: durable.proposal_id,
    requesterToken: durable.requester_token,
  });
  const longestAllowedKey = 'x'.repeat(128);
  durable.execution_mutation_key = longestAllowedKey;
  durable.frozen_action.execution_idempotency_key = longestAllowedKey;
  status.proposal.arguments.execution_idempotency_key = longestAllowedKey;

  const output = runValidationNode({ durable, status, receipt })[0].json;
  const keys = Object.values(output.event_mutation_keys);
  assert.equal(new Set(keys).size, keys.length);
  for (const key of keys) {
    assert.ok(key.length >= 32 && key.length <= 128);
  }
});

test('Normalize Code nodes run without the URL global exposed by Node', () => {
  const prospect = sampleProspect();
  const normalizedProspect = runCodeNode('multi-agent-outbound-prepare.json', 'Normalize Prospect Input', {
    json: prospect,
    env: {
      AGENTHAIL_BASE_URL: 'http://127.0.0.1:4010',
      ALLOW_LIVE_AGENTHAIL: 'false',
    },
    execution: { id: 'workflow-execution-001' },
  })[0].json;
  assert.equal(normalizedProspect.email, prospect.email);
  assert.match(normalizedProspect.proposal_idempotency_key, /^local-proposal-/);

  const harness = createHarness();
  const prepared = prepare(harness);
  const normalizedResume = runCodeNode('multi-agent-outbound-resume.json', 'Normalize Resume Input', {
    json: { resume_envelope: prepared.resume_envelope },
    env: {
      AGENTHAIL_BASE_URL: 'http://127.0.0.1:4010',
      MOCK_PROVIDER_BASE_URL: 'http://127.0.0.1:4010/mock-provider',
      ALLOW_LIVE_AGENTHAIL: 'false',
    },
  })[0].json;
  assert.equal(normalizedResume.durable.proposal_id, prepared.resume_envelope.proposal_id);
});

test('Normalize Code nodes require TLS for an explicitly enabled non-local AgentHail URL', () => {
  const privateKey = 'private-manual-test-key-0000000000001';
  assert.throws(
    () =>
      runCodeNode('multi-agent-outbound-prepare.json', 'Normalize Prospect Input', {
        json: {
          ...sampleProspect(),
          proposal_idempotency_key: privateKey,
          provider_idempotency_key: `${privateKey}-provider`,
          execution_idempotency_key: `${privateKey}-execution`,
        },
        env: {
          AGENTHAIL_BASE_URL: 'http://agenthail.example.invalid',
          ALLOW_LIVE_AGENTHAIL: 'true',
        },
        execution: { id: 'workflow-execution-001' },
      }),
    /must use HTTPS/,
  );
});

test('provider classifier fails a 409 idempotency conflict closed without reconciliation', () => {
  const context = authorizedWorkflowContext();
  const key = context.authorized_action.idempotency_key;
  const result = runCodeNode(
    'multi-agent-outbound-resume.json',
    'Classify Provider Attempt',
    {
      input: {
        statusCode: 409,
        body: {
          error: {
            code: 'idempotency_conflict',
            message: 'Key is bound to another action.',
            details: { idempotency_key: key },
          },
        },
      },
      lookup: { 'Restore Execution Context': context },
    },
  )[0].json;

  assert.equal(result.provider_outcome, 'failed');
  assert.equal(result.provider_response.error.code, 'idempotency_conflict');
});

test('provider transport failures produce a deterministic redacted unknown receipt', () => {
  const context = authorizedWorkflowContext();
  const first = runProviderClassifier(context, {
    error: { message: 'socket failed', stack: 'unstable stack one', request: { secret: 'x' } },
  });
  const second = runProviderClassifier(context, {
    error: { message: 'socket failed later', stack: 'unstable stack two' },
  });

  assert.equal(first.provider_outcome, 'unknown');
  assert.deepEqual(first.provider_response, second.provider_response);
  assert.doesNotMatch(JSON.stringify(first.provider_response), /stack|secret|socket/i);
});

test('reconciliation rejects a sent record bound to a different action', () => {
  const context = authorizedWorkflowContext();
  const action = context.authorized_action;
  const result = runCodeNode(
    'multi-agent-outbound-resume.json',
    'Classify Reconciliation',
    {
      input: {
        statusCode: 200,
        body: {
          idempotency_key: action.idempotency_key,
          provider_status: 'confirmed_sent',
          provider_message_id: 'mock-msg-wrong-action',
          sent_at: '2030-01-01T12:00:00.000Z',
          canonical_action: canonicalJson({ ...action, subject: 'Different action' }),
          controlled_retry_count: 0,
        },
      },
      lookup: { 'Restore Unknown Context': context },
    },
  )[0].json;

  assert.equal(result.reconciliation_status, 'binding_failed');
  assert.equal(result.reconciled_success_response, undefined);
});

test('reconciliation of a prior controlled retry reuses attempt-2 event identity', () => {
  const context = authorizedWorkflowContext();
  const action = context.authorized_action;
  const provider = createHarness().provider;
  provider.send({ action, mode: 'timeout_before_send' });
  provider.send({ action, mode: 'success', controlledRetry: true });

  const result = runCodeNode(
    'multi-agent-outbound-resume.json',
    'Classify Reconciliation',
    {
      input: {
        statusCode: 200,
        body: provider.reconcile(action.idempotency_key),
      },
      lookup: { 'Restore Unknown Context': context },
    },
  )[0].json;

  assert.equal(result.reconciliation_status, 'confirmed_sent');
  assert.equal(result.reconciled_attempt_number, 2);
  assert.equal(result.reconciled_phase, 'controlled_retry_succeeded');
  assert.equal(
    result.reconciled_event_key,
    context.event_mutation_keys.retry_succeeded,
  );
  assert.equal(result.reconciled_success_response.controlled_retry, true);
});

test('a nonconfirmed controlled retry records attempt-2 evidence and cannot loop', () => {
  const context = authorizedWorkflowContext();
  const action = context.authorized_action;
  const provider = createHarness().provider;
  provider.send({ action, mode: 'timeout_before_send' });
  const initialReconciliation = runCodeNode(
    'multi-agent-outbound-resume.json',
    'Classify Reconciliation',
    {
      input: {
        statusCode: 200,
        body: provider.reconcile(action.idempotency_key),
      },
      lookup: { 'Restore Unknown Context': context },
    },
  )[0].json;
  const retryResponse = provider.send({
    action,
    mode: 'timeout_before_send',
    controlledRetry: true,
  });
  const classifiedRetry = runCodeNode(
    'multi-agent-outbound-resume.json',
    'Classify Controlled Retry',
    {
      input: { statusCode: 504, body: retryResponse },
      lookup: { 'Classify Reconciliation': initialReconciliation },
    },
  )[0].json;
  const retryReconciliation = runCodeNode(
    'multi-agent-outbound-resume.json',
    'Classify Controlled Retry Reconciliation',
    {
      input: {
        statusCode: 200,
        body: provider.reconcile(action.idempotency_key),
      },
      lookup: { 'Classify Controlled Retry': classifiedRetry },
    },
  )[0].json;
  const investigation = runCodeNode(
    'multi-agent-outbound-resume.json',
    'Prepare Investigation Result',
    { input: retryReconciliation },
  )[0].json;

  assert.equal(retryReconciliation.controlled_retry_outcome, 'not_confirmed');
  assert.equal(investigation.automatic_retry_performed, true);
  assert.equal(investigation.investigation_attempt_number, 2);
  assert.equal(
    investigation.investigation_receipt.error.code,
    'mock_timeout_before_send',
  );
  assert.equal(provider.snapshot().controlled_retry_count, undefined);
  assert.equal(
    provider.snapshot().records[action.idempotency_key].controlled_retry_count,
    1,
  );
});

test('a duplicate controlled-retry request reconciles the persisted success', () => {
  const context = authorizedWorkflowContext();
  const action = context.authorized_action;
  const provider = createHarness().provider;
  provider.send({ action, mode: 'timeout_before_send' });
  const initialReconciliation = runCodeNode(
    'multi-agent-outbound-resume.json',
    'Classify Reconciliation',
    {
      input: {
        statusCode: 200,
        body: provider.reconcile(action.idempotency_key),
      },
      lookup: { 'Restore Unknown Context': context },
    },
  )[0].json;
  provider.send({ action, mode: 'success', controlledRetry: true });
  const rejectedDuplicate = runCodeNode(
    'multi-agent-outbound-resume.json',
    'Classify Controlled Retry',
    {
      input: {
        statusCode: 409,
        body: {
          error: {
            code: 'controlled_retry_not_allowed',
            message: 'The retry already completed.',
            details: { idempotency_key: action.idempotency_key },
          },
        },
      },
      lookup: { 'Classify Reconciliation': initialReconciliation },
    },
  )[0].json;
  const reconciled = runCodeNode(
    'multi-agent-outbound-resume.json',
    'Classify Controlled Retry Reconciliation',
    {
      input: {
        statusCode: 200,
        body: provider.reconcile(action.idempotency_key),
      },
      lookup: { 'Classify Controlled Retry': rejectedDuplicate },
    },
  )[0].json;

  assert.equal(reconciled.controlled_retry_outcome, 'confirmed');
  assert.equal(reconciled.controlled_retry_response.confirmed, true);
  assert.equal(reconciled.controlled_retry_response.provider_attempt_number, 2);
});

function runValidationNode({ durable, status, receipt, actionOverride }) {
  const lookup = {
    'Load Current Proposal': status,
    'Normalize Resume Input': {
      durable,
      provider_mode: 'success',
      controlled_retry_mode: 'success',
      allow_controlled_retry: false,
      action_override: actionOverride,
    },
  };
  return runCodeNode(
    'multi-agent-outbound-resume.json',
    'Validate Approved Payload',
    { input: receipt, lookup },
  );
}

function authorizedWorkflowContext() {
  const harness = createHarness();
  const prepared = prepare(harness);
  decide(harness, prepared, 'approved');
  const durable = prepared.resume_envelope;
  const status = harness.agentHail.getProposal({
    proposalId: durable.proposal_id,
    requesterToken: durable.requester_token,
  });
  const receipt = harness.agentHail.getReceipt({
    proposalId: durable.proposal_id,
    requesterToken: durable.requester_token,
  });
  return {
    ...runValidationNode({ durable, status, receipt })[0].json,
    execution_id: 'execution-workflow-test-001',
  };
}

function runProviderClassifier(context, input) {
  return runCodeNode(
    'multi-agent-outbound-resume.json',
    'Classify Provider Attempt',
    {
      input,
      lookup: { 'Restore Execution Context': context },
    },
  )[0].json;
}

function runCodeNode(
  workflowFile,
  nodeName,
  {
    input,
    lookup = {},
    json = input,
    env = {},
    execution = { id: 'test-execution' },
  },
) {
  const workflow = JSON.parse(
    readFileSync(join(workflowDirectory, workflowFile), 'utf8'),
  );
  const node = workflow.nodes.find((candidate) => candidate.name === nodeName);
  assert.ok(node, `Missing Code node ${nodeName}`);
  assert.equal(node.type, 'n8n-nodes-base.code');
  assert.doesNotMatch(node.parameters.jsCode, /\bnew URL\s*\(/);
  const execute = new Function(
    '$input',
    '$',
    '$json',
    '$execution',
    '$env',
    'URL',
    node.parameters.jsCode,
  );
  return execute(
    { first: () => ({ json: input }) },
    (name) => ({
      first: () => {
        assert.ok(name in lookup, `Missing test lookup for ${name}`);
        return { json: lookup[name] };
      },
    }),
    json,
    execution,
    env,
    undefined,
  );
}
