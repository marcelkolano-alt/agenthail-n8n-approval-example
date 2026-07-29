import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertLocalUrl,
  assertLoopbackHost,
} from '../mock/local-only.mjs';
import { MockOutboundProvider } from '../mock/provider-api.mjs';
import { sampleProspect, createClock } from './helpers.mjs';

function action(overrides = {}) {
  const prospect = sampleProspect();
  return {
    provider: 'mock-outbound-provider',
    action_type: 'send_message',
    recipient: prospect.email,
    subject: 'Safe local subject',
    message_body: 'Safe local body. No real message is sent.',
    prospect_id: prospect.prospect_id,
    campaign_id: prospect.campaign_id,
    agent_run_id: prospect.agent_run_id,
    step_id: prospect.step_id,
    idempotency_key: 'provider-mode-test-00000000000000000001',
    execution_idempotency_key: 'execution-mode-test-0000000000000000001',
    ...overrides,
  };
}

test('success creates one confirmed mock action', () => {
  const clock = createClock();
  const provider = new MockOutboundProvider({ now: clock.now });
  const response = provider.send({ action: action(), mode: 'success' });

  assert.equal(response.outcome, 'confirmed');
  assert.equal(response.confirmed, true);
  assert.equal(provider.snapshot().action_count, 1);
  assert.equal(
    provider.reconcile(action().idempotency_key).provider_status,
    'confirmed_sent',
  );
});

test('hard_failure is explicit and creates no action', () => {
  const provider = new MockOutboundProvider();
  const response = provider.send({ action: action(), mode: 'hard_failure' });

  assert.equal(response.outcome, 'failed');
  assert.equal(response.error.code, 'mock_provider_rejected');
  assert.equal(provider.snapshot().action_count, 0);
});

test('timeout_before_send reconciles not sent and needs explicit controlled retry', () => {
  const provider = new MockOutboundProvider();
  const original = provider.send({
    action: action(),
    mode: 'timeout_before_send',
  });
  const blindRetry = provider.send({ action: action(), mode: 'success' });

  assert.equal(original.outcome, 'unknown');
  assert.equal(blindRetry.replayed, true);
  assert.equal(provider.snapshot().action_count, 0);
  assert.equal(
    provider.reconcile(action().idempotency_key).provider_status,
    'confirmed_not_sent',
  );

  const controlled = provider.send({
    action: action(),
    mode: 'success',
    controlledRetry: true,
  });
  assert.equal(controlled.outcome, 'confirmed');
  assert.equal(provider.snapshot().action_count, 1);
});

test('controlled retry is rejected without a prior confirmed-not-sent record', () => {
  const provider = new MockOutboundProvider();

  assert.throws(
    () =>
      provider.send({
        action: action(),
        mode: 'success',
        controlledRetry: true,
      }),
    (error) => error.code === 'controlled_retry_not_allowed',
  );
  assert.equal(provider.snapshot().action_count, 0);
  assert.equal(Object.keys(provider.snapshot().records).length, 0);
});

test('the single controlled-retry cap survives a provider restart snapshot', () => {
  const provider = new MockOutboundProvider();
  provider.send({ action: action(), mode: 'timeout_before_send' });
  provider.send({
    action: action(),
    mode: 'timeout_before_send',
    controlledRetry: true,
  });

  const restarted = new MockOutboundProvider({ snapshot: provider.snapshot() });
  assert.throws(
    () =>
      restarted.send({
        action: action(),
        mode: 'success',
        controlledRetry: true,
      }),
    (error) => error.code === 'controlled_retry_already_used',
  );

  const snapshot = restarted.snapshot();
  assert.equal(snapshot.action_count, 0);
  assert.equal(
    snapshot.records[action().idempotency_key].controlled_retry_count,
    1,
  );
  assert.equal(
    restarted.reconcile(action().idempotency_key).provider_status,
    'confirmed_not_sent',
  );
});

test('timeout_after_send creates one action and reconciliation confirms it', () => {
  const provider = new MockOutboundProvider();
  const response = provider.send({
    action: action(),
    mode: 'timeout_after_send',
  });

  assert.equal(response.outcome, 'unknown');
  assert.equal(provider.snapshot().action_count, 1);
  assert.equal(
    provider.reconcile(action().idempotency_key).provider_status,
    'confirmed_sent',
  );
});

test('unknown_outcome remains unknown and creates no confirmed action', () => {
  const provider = new MockOutboundProvider();
  const response = provider.send({
    action: action(),
    mode: 'unknown_outcome',
  });

  assert.equal(response.outcome, 'unknown');
  assert.equal(provider.snapshot().action_count, 0);
  assert.equal(
    provider.reconcile(action().idempotency_key).provider_status,
    'unknown',
  );
});

test('the provider blocks real recipients and non-mock providers', () => {
  const provider = new MockOutboundProvider();

  assert.throws(
    () =>
      provider.send({
        action: action({ recipient: 'someone@example.com' }),
        mode: 'success',
      }),
    (error) => error.code === 'real_recipient_blocked',
  );
  assert.throws(
    () =>
      provider.send({
        action: action({ provider: 'smtp' }),
        mode: 'success',
      }),
    (error) => error.code === 'real_provider_blocked',
  );
});

test('mock bind hosts remain loopback even when Docker public URLs are allowed', () => {
  assert.equal(assertLoopbackHost('127.0.0.1'), '127.0.0.1');
  assert.equal(
    assertLocalUrl('http://host.docker.internal:4010').hostname,
    'host.docker.internal',
  );
  assert.throws(
    () => assertLoopbackHost('host.docker.internal'),
    (error) => error.code === 'loopback_required',
  );
  assert.throws(
    () => assertLocalUrl('ftp://127.0.0.1:4010'),
    (error) => error.code === 'invalid_local_url_scheme',
  );
});
