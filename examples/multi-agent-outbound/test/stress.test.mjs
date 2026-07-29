import assert from 'node:assert/strict';
import test from 'node:test';
import { clone } from '../mock/canonical-json.mjs';
import { MockAgentHailApi } from '../mock/agenthail-api.mjs';
import { MockOutboundProvider } from '../mock/provider-api.mjs';
import { resumeOutbound } from '../mock/approval-flow.mjs';
import {
  createHarness,
  decide,
  prepare,
  sampleProspect,
} from './helpers.mjs';

test('1: normal approval and execution produces exactly one outbound action', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  decide(harness, prepared, 'approved');

  const result = resumeOutbound({
    agentHail: harness.agentHail,
    provider: harness.provider,
    durable: prepared.resume_envelope,
    providerMode: 'success',
    now: harness.clock.now,
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.execution_confirmed, true);
  assert.equal(harness.provider.snapshot().action_count, 1);
  assert.deepEqual(
    result.audit_events.map((event) => event.event_type),
    [
      'outbound_prepared',
      'proposal_created',
      'approval_received',
      'execution_started',
      'provider_request_started',
      'provider_request_succeeded',
      'execution_completed',
    ],
  );
});

test('2: workflow restart after approval resumes from serialized durable state', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  decide(harness, prepared, 'approved');

  const durableAfterRestart = JSON.parse(
    JSON.stringify(prepared.resume_envelope),
  );
  const restartedAgentHail = new MockAgentHailApi({
    snapshot: harness.agentHail.snapshot(),
    now: harness.clock.now,
  });
  const restartedProvider = new MockOutboundProvider({
    snapshot: harness.provider.snapshot(),
    now: harness.clock.now,
  });
  const result = resumeOutbound({
    agentHail: restartedAgentHail,
    provider: restartedProvider,
    durable: durableAfterRestart,
    providerMode: 'success',
    now: harness.clock.now,
  });

  assert.equal(result.status, 'completed');
  assert.deepEqual(durableAfterRestart.frozen_action, prepared.resume_envelope.frozen_action);
  assert.equal(restartedProvider.snapshot().action_count, 1);
  assert.equal(Object.keys(restartedAgentHail.snapshot().proposals).length, 1);
});

test('3: duplicate resume requests reuse one execution and one provider action', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  decide(harness, prepared, 'approved');

  const results = Array.from({ length: 3 }, () =>
    resumeOutbound({
      agentHail: harness.agentHail,
      provider: harness.provider,
      durable: clone(prepared.resume_envelope),
      providerMode: 'success',
      now: harness.clock.now,
    }),
  );

  assert.equal(new Set(results.map((result) => result.execution_id)).size, 1);
  assert.equal(new Set(results.map((result) => result.provider_message_id)).size, 1);
  assert.equal(harness.provider.snapshot().action_count, 1);
  assert.equal(Object.keys(harness.agentHail.snapshot().executions).length, 1);
  const execution = harness.agentHail.getExecution(results[0].execution_id);
  assert.equal(execution.events.length, 3);
});

test('4: duplicate provider retries replay the original result', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  const action = prepared.resume_envelope.frozen_action;

  const first = harness.provider.send({ action, mode: 'success' });
  const second = harness.provider.send({ action: clone(action), mode: 'success' });

  assert.equal(second.replayed, true);
  assert.equal(second.provider_message_id, first.provider_message_id);
  assert.equal(second.sent_at, first.sent_at);
  assert.equal(harness.provider.snapshot().request_count, 2);
  assert.equal(harness.provider.snapshot().action_count, 1);
});

test('5: expired proposals cannot be approved or executed', async (t) => {
  await t.test('approval after expiry is rejected', () => {
    const harness = createHarness();
    const prepared = prepare(harness, {
      expiresAt: new Date(Date.parse(harness.clock.now()) + 1000).toISOString(),
    });
    harness.clock.advance(2000);
    assert.throws(
      () => decide(harness, prepared, 'approved'),
      (error) => error.code === 'proposal_expired',
    );
    assert.equal(harness.provider.snapshot().request_count, 0);
  });

  await t.test('approval before expiry still blocks a later expired resume', () => {
    const harness = createHarness();
    const prepared = prepare(harness, {
      expiresAt: new Date(Date.parse(harness.clock.now()) + 1000).toISOString(),
    });
    decide(harness, prepared, 'approved');
    harness.clock.advance(2000);
    assert.throws(
      () =>
        resumeOutbound({
          agentHail: harness.agentHail,
          provider: harness.provider,
          durable: prepared.resume_envelope,
          providerMode: 'success',
          now: harness.clock.now,
        }),
      (error) => error.code === 'proposal_expired',
    );
    assert.equal(harness.provider.snapshot().request_count, 0);
  });
});

test('6: modifying recipient, subject, or body after approval blocks execution', async (t) => {
  for (const [field, value] of [
    ['recipient', 'changed@example.invalid'],
    ['subject', 'Changed subject'],
    ['message_body', 'Changed body'],
  ]) {
    await t.test(field, () => {
      const harness = createHarness();
      const prepared = prepare(harness);
      decide(harness, prepared, 'approved');
      const tampered = clone(prepared.resume_envelope);
      tampered.frozen_action[field] = value;

      assert.throws(
        () =>
          resumeOutbound({
            agentHail: harness.agentHail,
            provider: harness.provider,
            durable: tampered,
            providerMode: 'success',
            now: harness.clock.now,
          }),
        (error) => error.code === 'approved_payload_mismatch',
      );
      assert.equal(harness.provider.snapshot().request_count, 0);
    });
  }
});

test('7: timeout after send reconciles the original action without resend', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  decide(harness, prepared, 'approved');

  const result = resumeOutbound({
    agentHail: harness.agentHail,
    provider: harness.provider,
    durable: prepared.resume_envelope,
    providerMode: 'timeout_after_send',
    now: harness.clock.now,
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.execution_confirmed, true);
  assert.equal(harness.provider.snapshot().request_count, 1);
  assert.equal(harness.provider.snapshot().action_count, 1);
  assert.deepEqual(
    result.audit_events.slice(-3).map((event) => event.event_type),
    [
      'execution_outcome_unknown',
      'provider_status_reconciled',
      'execution_completed',
    ],
  );
});

test('8: a still-unknown outcome requires investigation and is never retried', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  decide(harness, prepared, 'approved');

  const result = resumeOutbound({
    agentHail: harness.agentHail,
    provider: harness.provider,
    durable: prepared.resume_envelope,
    providerMode: 'unknown_outcome',
    now: harness.clock.now,
  });

  assert.equal(result.status, 'requires_investigation');
  assert.equal(result.execution_confirmed, false);
  assert.equal(harness.provider.snapshot().request_count, 1);
  assert.equal(harness.provider.snapshot().action_count, 0);
  assert.equal(
    result.audit_events.at(-1).event_type,
    'execution_requires_investigation',
  );
});

test('9: a rejected proposal exits without an execution or provider request', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  decide(harness, prepared, 'rejected');

  const result = resumeOutbound({
    agentHail: harness.agentHail,
    provider: harness.provider,
    durable: prepared.resume_envelope,
    now: harness.clock.now,
  });

  assert.equal(result.status, 'rejected');
  assert.equal(result.execution_attempted, false);
  assert.equal(harness.provider.snapshot().request_count, 0);
  assert.equal(Object.keys(harness.agentHail.snapshot().executions).length, 0);
});

test('10: one idempotency key cannot be reused for an altered payload', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  const original = prepared.resume_envelope.frozen_action;
  harness.provider.send({ action: original, mode: 'success' });
  const altered = { ...original, subject: 'Altered subject' };

  assert.throws(
    () => harness.provider.send({ action: altered, mode: 'success' }),
    (error) => error.code === 'idempotency_conflict',
  );
  const snapshot = harness.provider.snapshot();
  assert.equal(snapshot.action_count, 1);
  assert.equal(Object.keys(snapshot.records).length, 1);
  assert.equal(
    snapshot.records[original.idempotency_key].canonical_action,
    JSON.stringify(
      Object.fromEntries(Object.entries(original).sort(([a], [b]) => a.localeCompare(b))),
    ),
  );
});

test('controlled retry is possible only after reconciliation confirms not sent', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  decide(harness, prepared, 'approved');

  const available = resumeOutbound({
    agentHail: harness.agentHail,
    provider: harness.provider,
    durable: prepared.resume_envelope,
    providerMode: 'timeout_before_send',
    now: harness.clock.now,
  });
  assert.equal(available.status, 'controlled_retry_available');
  assert.equal(harness.provider.snapshot().action_count, 0);

  const completed = resumeOutbound({
    agentHail: harness.agentHail,
    provider: harness.provider,
    durable: prepared.resume_envelope,
    providerMode: 'timeout_before_send',
    allowControlledRetry: true,
    controlledRetryMode: 'success',
    now: harness.clock.now,
  });
  assert.equal(completed.status, 'completed');
  assert.equal(harness.provider.snapshot().action_count, 1);
});

test('duplicate resume after controlled-retry success preserves attempt-2 evidence', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  decide(harness, prepared, 'approved');

  resumeOutbound({
    agentHail: harness.agentHail,
    provider: harness.provider,
    durable: clone(prepared.resume_envelope),
    providerMode: 'timeout_before_send',
    now: harness.clock.now,
  });
  const completed = resumeOutbound({
    agentHail: harness.agentHail,
    provider: harness.provider,
    durable: clone(prepared.resume_envelope),
    providerMode: 'timeout_before_send',
    allowControlledRetry: true,
    controlledRetryMode: 'success',
    now: harness.clock.now,
  });
  const eventCountAfterCompletion = harness.agentHail.getExecution(
    completed.execution_id,
  ).events.length;

  const duplicate = resumeOutbound({
    agentHail: harness.agentHail,
    provider: harness.provider,
    durable: clone(prepared.resume_envelope),
    providerMode: 'timeout_before_send',
    allowControlledRetry: true,
    controlledRetryMode: 'success',
    now: harness.clock.now,
  });
  const eventsAfterDuplicate = harness.agentHail.getExecution(
    duplicate.execution_id,
  ).events;

  assert.equal(duplicate.execution_id, completed.execution_id);
  assert.equal(eventsAfterDuplicate.length, eventCountAfterCompletion);
  assert.equal(harness.provider.snapshot().action_count, 1);
  assert.equal(completed.controlled_retry_performed, true);
  assert.equal(duplicate.controlled_retry_performed, true);
  assert.deepEqual(
    completed.audit_events.slice(-3).map((event) => [
      event.event_type,
      event.attempt_number,
    ]),
    [
      ['provider_request_started', 2],
      ['provider_request_succeeded', 2],
      ['execution_completed', 2],
    ],
  );
  assert.deepEqual(
    duplicate.audit_events.slice(-2).map((event) => [
      event.event_type,
      event.attempt_number,
    ]),
    [
      ['provider_request_succeeded', 2],
      ['execution_completed', 2],
    ],
  );
  assert.equal(
    eventsAfterDuplicate.filter(
      (event) =>
        event.evidence.phase === 'controlled_retry_succeeded' &&
        event.attempt_number === 2,
    ).length,
    1,
  );
});

test('a nonconfirmed controlled retry requires investigation at attempt 2', () => {
  const harness = createHarness();
  const prepared = prepare(harness);
  decide(harness, prepared, 'approved');

  const result = resumeOutbound({
    agentHail: harness.agentHail,
    provider: harness.provider,
    durable: prepared.resume_envelope,
    providerMode: 'timeout_before_send',
    allowControlledRetry: true,
    controlledRetryMode: 'unknown_outcome',
    now: harness.clock.now,
  });

  assert.equal(result.status, 'requires_investigation');
  assert.equal(result.execution_confirmed, false);
  assert.equal(result.automatic_retry_performed, true);
  assert.equal(harness.provider.snapshot().request_count, 2);
  assert.equal(harness.provider.snapshot().action_count, 0);
  assert.equal(result.audit_events.at(-1).event_type, 'execution_requires_investigation');
  assert.equal(result.audit_events.at(-1).attempt_number, 2);

  const execution = harness.agentHail.getExecution(result.execution_id);
  const investigation = execution.events.find(
    (event) => event.evidence.phase === 'execution_requires_investigation',
  );
  assert.equal(investigation.attempt_number, 2);
});

test('the sample prospect remains non-deliverable by construction', () => {
  assert.match(sampleProspect().email, /\.invalid$/);
});
