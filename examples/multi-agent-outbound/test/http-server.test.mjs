import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';

const repositoryRoot = resolve(import.meta.dirname, '../../..');
const localTestStateRoot = join(repositoryRoot, '.local-state', 'test-runs');
mkdirSync(localTestStateRoot, { recursive: true });

test('loopback HTTP mock exposes the documented approval and provider contracts', async (t) => {
  const port = await freePort();
  const temporaryDirectory = mkdtempSync(
    join(localTestStateRoot, 'agenthail-local-mock-'),
  );
  const serverPath = join(
    repositoryRoot,
    'examples',
    'multi-agent-outbound',
    'mock',
    'server.mjs',
  );
  const child = spawn(process.execPath, [serverPath], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      MOCK_SERVICES_HOST: '127.0.0.1',
      MOCK_SERVICES_PORT: String(port),
      MOCK_PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
      MOCK_SERVICES_STATE_FILE: join(temporaryDirectory, 'state.json'),
      AGENTHAIL_API_KEY: 'local-agenthail-test-key',
      MOCK_CONTROL_TOKEN: 'local-mock-control-token',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverError = '';
  child.stderr.on('data', (chunk) => {
    serverError += chunk.toString();
  });
  t.after(async () => {
    await stopChild(child);
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForHealth(baseUrl, child, () => serverError);

  const action = {
    provider: 'mock-outbound-provider',
    action_type: 'send_message',
    recipient: 'avery@example.invalid',
    subject: 'Local HTTP test',
    message_body: 'Safe mock-only body.',
    prospect_id: 'prospect-http-001',
    campaign_id: 'campaign-http-001',
    agent_run_id: 'agent-run-http-001',
    step_id: 'outbound-send-http-001',
    idempotency_key: 'provider-http-test-00000000000000000001',
    execution_idempotency_key: 'execution-http-test-0000000000000000001',
  };
  const proposal = {
    agent_run_id: action.agent_run_id,
    tool: 'mock.outbound.send',
    action_type: 'send',
    arguments: action,
    target: {
      type: 'outbound_recipient',
      id: action.prospect_id,
      version: '1',
    },
    summary: 'HTTP mock contract test.',
    policy: {
      version: 'outbound-demo-v1',
      reference: 'example://local-http-test',
    },
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
  const createdResponse = await fetch(`${baseUrl}/api/v1/proposals`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer local-agenthail-test-key',
      'content-type': 'application/json',
      'idempotency-key': 'proposal-http-test-00000000000000000001',
    },
    body: JSON.stringify(proposal),
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();

  const statusResponse = await fetch(created.status_url, {
    headers: {
      'x-agenthail-request-token': created.requester_token,
    },
  });
  assert.equal(statusResponse.status, 200);
  assert.equal((await statusResponse.json()).state, 'proposed');

  const decisionResponse = await fetch(
    `${baseUrl}/api/v1/proposals/${created.proposal_id}/decision`,
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer local-agenthail-test-key',
        'content-type': 'application/json',
        'idempotency-key': 'decision-http-test-00000000000000000001',
      },
      body: JSON.stringify({
        decision: 'approved',
        expected_version: created.proposal_version,
        message: 'Approved in local HTTP test.',
      }),
    },
  );
  assert.equal(decisionResponse.status, 200);
  await decisionResponse.json();

  const receiptResponse = await fetch(created.receipt_url, {
    headers: {
      'x-agenthail-request-token': created.requester_token,
    },
  });
  assert.equal(receiptResponse.status, 200);
  assert.equal(
    (await receiptResponse.json()).authorization_receipt.proposal_payload_hash,
    created.payload_hash,
  );

  const executionResponse = await fetch(
    `${baseUrl}/api/v1/proposals/${created.proposal_id}/executions`,
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer local-agenthail-test-key',
        'content-type': 'application/json',
        'idempotency-key': 'execution-http-test-0000000000000000001',
      },
      body: JSON.stringify({
        proposal_payload_hash: created.payload_hash,
        attempt_number: 1,
        provider: action.provider,
        provider_operation_id: action.idempotency_key,
      }),
    },
  );
  assert.equal(executionResponse.status, 201);
  const execution = await executionResponse.json();

  const eventResponse = await fetch(
    `${baseUrl}/api/v1/executions/${execution.execution_id}/events`,
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer local-agenthail-test-key',
        'content-type': 'application/json',
        'idempotency-key': 'event-http-test-000000000000000000000001',
      },
      body: JSON.stringify({
        event_type: 'execution_started',
        occurred_at: new Date().toISOString(),
        reported_by: 'node-test',
        attempt_number: 1,
        provider: action.provider,
        provider_operation_id: action.idempotency_key,
        evidence: { phase: 'provider_request_started' },
      }),
    },
  );
  assert.equal(eventResponse.status, 201);
  await eventResponse.json();

  const timelineResponse = await fetch(
    `${baseUrl}/api/v1/executions/${execution.execution_id}`,
    {
      headers: {
        authorization: 'Bearer local-agenthail-test-key',
      },
    },
  );
  assert.equal(timelineResponse.status, 200);
  assert.equal((await timelineResponse.json()).events.length, 1);

  const providerResponse = await fetch(`${baseUrl}/mock-provider/send`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': action.idempotency_key,
    },
    body: JSON.stringify({ action, mode: 'success', controlled_retry: false }),
  });
  assert.equal(providerResponse.status, 200);
  const providerResult = await providerResponse.json();
  assert.equal(providerResult.outcome, 'confirmed');

  const reconciliationResponse = await fetch(
    `${baseUrl}/mock-provider/status/${encodeURIComponent(action.idempotency_key)}`,
  );
  assert.equal(reconciliationResponse.status, 200);
  assert.equal(
    (await reconciliationResponse.json()).provider_status,
    'confirmed_sent',
  );

  const stateResponse = await fetch(`${baseUrl}/__test/state`, {
    headers: {
      'x-mock-control-token': 'local-mock-control-token',
    },
  });
  assert.equal(stateResponse.status, 200);
  assert.equal((await stateResponse.json()).provider.action_count, 1);
});

test('provider retry state survives an actual mock-server process restart', async (t) => {
  const port = await freePort();
  const temporaryDirectory = mkdtempSync(
    join(localTestStateRoot, 'agenthail-restart-mock-'),
  );
  const serverPath = join(
    repositoryRoot,
    'examples',
    'multi-agent-outbound',
    'mock',
    'server.mjs',
  );
  const stateFile = join(temporaryDirectory, 'state.json');
  const baseUrl = `http://127.0.0.1:${port}`;
  const children = [];

  t.after(async () => {
    for (const child of children) await stopChild(child);
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  const start = async () => {
    let serverError = '';
    const child = spawn(process.execPath, [serverPath], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        MOCK_SERVICES_HOST: '127.0.0.1',
        MOCK_SERVICES_PORT: String(port),
        MOCK_PUBLIC_BASE_URL: baseUrl,
        MOCK_SERVICES_STATE_FILE: stateFile,
        AGENTHAIL_API_KEY: 'local-agenthail-test-key',
        MOCK_CONTROL_TOKEN: 'local-mock-control-token',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    children.push(child);
    child.stderr.on('data', (chunk) => {
      serverError += chunk.toString();
    });
    await waitForHealth(baseUrl, child, () => serverError);
    return child;
  };

  const action = {
    provider: 'mock-outbound-provider',
    action_type: 'send_message',
    recipient: 'restart@example.invalid',
    subject: 'Local restart test',
    message_body: 'Safe mock-only restart body.',
    prospect_id: 'prospect-restart-001',
    campaign_id: 'campaign-restart-001',
    agent_run_id: 'agent-run-restart-001',
    step_id: 'outbound-send-restart-001',
    idempotency_key: 'provider-restart-test-000000000000000001',
    execution_idempotency_key: 'execution-restart-test-00000000000000001',
  };
  const send = (mode, controlledRetry) =>
    fetch(`${baseUrl}/mock-provider/send`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': action.idempotency_key,
      },
      body: JSON.stringify({
        action,
        mode,
        controlled_retry: controlledRetry,
      }),
    });

  const firstChild = await start();
  const initial = await send('timeout_before_send', false);
  assert.equal(initial.status, 504);
  await initial.json();
  const controlled = await send('timeout_before_send', true);
  assert.equal(controlled.status, 504);
  await controlled.json();
  await stopChild(firstChild);

  await start();
  const persistedStatusResponse = await fetch(
    `${baseUrl}/mock-provider/status/${encodeURIComponent(action.idempotency_key)}`,
  );
  assert.equal(persistedStatusResponse.status, 200);
  const persistedStatus = await persistedStatusResponse.json();
  assert.equal(persistedStatus.provider_status, 'confirmed_not_sent');
  assert.equal(persistedStatus.controlled_retry_count, 1);

  const blocked = await send('success', true);
  assert.equal(blocked.status, 409);
  assert.equal(
    (await blocked.json()).error.code,
    'controlled_retry_already_used',
  );

  const stateResponse = await fetch(`${baseUrl}/__test/state`, {
    headers: {
      'x-mock-control-token': 'local-mock-control-token',
    },
  });
  assert.equal(stateResponse.status, 200);
  const state = await stateResponse.json();
  assert.equal(state.provider.action_count, 0);
  assert.equal(
    state.provider.records[action.idempotency_key].controlled_retry_count,
    1,
  );
});

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  server.close();
  await once(server, 'close');
  return port;
}

async function waitForHealth(baseUrl, child, getError) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Mock server exited early: ${getError()}`);
    }
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      // The local listener may still be starting.
    }
    await new Promise((resolveTimeout) => setTimeout(resolveTimeout, 25));
  }
  throw new Error(`Timed out waiting for local mock server: ${getError()}`);
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = waitForChildExit(child, 2000);
  child.kill();
  if (!(await exited) && child.exitCode === null && child.signalCode === null) {
    const forceExited = waitForChildExit(child, 2000);
    child.kill('SIGKILL');
    await forceExited;
  }
}

function waitForChildExit(child, timeoutMilliseconds) {
  return new Promise((resolveExit) => {
    let settled = false;
    let timer;
    const finish = (didExit) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolveExit(didExit);
    };
    const onExit = () => finish(true);
    child.once('exit', onExit);
    if (child.exitCode !== null || child.signalCode !== null) {
      finish(true);
      return;
    }
    timer = setTimeout(() => finish(false), timeoutMilliseconds);
  });
}
