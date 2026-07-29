import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { MockAgentHailApi } from './agenthail-api.mjs';
import { MockServiceError } from './canonical-json.mjs';
import { assertLocalUrl, assertLoopbackHost } from './local-only.mjs';
import { MockOutboundProvider } from './provider-api.mjs';
import { JsonStateStore } from './state-store.mjs';

const host = process.env.MOCK_SERVICES_HOST ?? '127.0.0.1';
const port = Number(process.env.MOCK_SERVICES_PORT ?? 4010);
const apiKey = process.env.AGENTHAIL_API_KEY ?? 'local-agenthail-test-key';
const controlToken = process.env.MOCK_CONTROL_TOKEN ?? 'local-mock-control-token';
const publicBaseUrl =
  process.env.MOCK_PUBLIC_BASE_URL ?? `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
const statePath =
  process.env.MOCK_SERVICES_STATE_FILE ?? '.local-state/mock-services.json';

assertLoopbackHost(host);
assertLocalUrl(publicBaseUrl);
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new MockServiceError(
    'invalid_port',
    'MOCK_SERVICES_PORT must be an integer from 1024 through 65535.',
  );
}

const stateStore = new JsonStateStore(resolve(statePath));
let services;

function initializeServices(snapshot = stateStore.load()) {
  const persist = () => {
    stateStore.save({
      agenthail: services.agentHail.snapshot(),
      provider: services.provider.snapshot(),
    });
  };
  services = {
    agentHail: new MockAgentHailApi({
      snapshot: snapshot.agenthail,
      onChange: persist,
    }),
    provider: new MockOutboundProvider({
      snapshot: snapshot.provider,
      onChange: persist,
    }),
  };
}

initializeServices();

const server = createServer(async (request, response) => {
  try {
    await route(request, response);
  } catch (error) {
    const normalized =
      error instanceof MockServiceError
        ? error
        : new MockServiceError(
            'mock_internal_error',
            error instanceof Error ? error.message : 'Unknown mock error.',
            500,
          );
    sendJson(response, normalized.status, normalized.toJSON());
  }
});

server.listen(port, host, () => {
  console.log(`AgentHail mock services listening at ${publicBaseUrl}`);
  console.log('No SMTP, messaging SDK, external webhook, or production API is configured.');
});

async function route(request, response) {
  const url = new URL(request.url ?? '/', publicBaseUrl);
  const method = request.method ?? 'GET';

  if (method === 'GET' && url.pathname === '/health') {
    return sendJson(response, 200, {
      ok: true,
      mock_only: true,
      agenthail_base_url: publicBaseUrl,
      provider_base_url: `${publicBaseUrl}/mock-provider`,
    });
  }

  if (method === 'POST' && url.pathname === '/api/v1/proposals') {
    requireBearer(request);
    const proposal = await readJson(request);
    const result = services.agentHail.createProposal({
      proposal,
      idempotencyKey: requireHeader(request, 'idempotency-key'),
      baseUrl: publicBaseUrl,
    });
    return sendJson(response, 201, result);
  }

  const proposalMatch = url.pathname.match(/^\/api\/v1\/proposals\/([^/]+)$/);
  if (method === 'GET' && proposalMatch) {
    const result = services.agentHail.getProposal({
      proposalId: decodeURIComponent(proposalMatch[1]),
      requesterToken: requireHeader(request, 'x-agenthail-request-token'),
    });
    return sendJson(response, 200, result);
  }

  const decisionMatch = url.pathname.match(
    /^\/api\/v1\/proposals\/([^/]+)\/decision$/,
  );
  if (method === 'POST' && decisionMatch) {
    requireBearer(request);
    const body = await readJson(request);
    const result = services.agentHail.decide({
      proposalId: decodeURIComponent(decisionMatch[1]),
      decision: body.decision,
      expectedVersion: body.expected_version,
      message: body.message,
      idempotencyKey: requireHeader(request, 'idempotency-key'),
    });
    return sendJson(response, 200, result);
  }

  const receiptMatch = url.pathname.match(
    /^\/api\/v1\/proposals\/([^/]+)\/receipt$/,
  );
  if (method === 'GET' && receiptMatch) {
    const result = services.agentHail.getReceipt({
      proposalId: decodeURIComponent(receiptMatch[1]),
      requesterToken: requireHeader(request, 'x-agenthail-request-token'),
    });
    return sendJson(response, 200, result);
  }

  const executionCreateMatch = url.pathname.match(
    /^\/api\/v1\/proposals\/([^/]+)\/executions$/,
  );
  if (method === 'POST' && executionCreateMatch) {
    requireBearer(request);
    const body = await readJson(request);
    const result = services.agentHail.createExecution({
      proposalId: decodeURIComponent(executionCreateMatch[1]),
      body,
      idempotencyKey: requireHeader(request, 'idempotency-key'),
    });
    return sendJson(response, 201, result);
  }

  const eventMatch = url.pathname.match(/^\/api\/v1\/executions\/([^/]+)\/events$/);
  if (method === 'POST' && eventMatch) {
    requireBearer(request);
    const event = await readJson(request);
    const result = services.agentHail.appendEvent({
      executionId: decodeURIComponent(eventMatch[1]),
      event,
      idempotencyKey: requireHeader(request, 'idempotency-key'),
    });
    return sendJson(response, 201, result);
  }

  const executionMatch = url.pathname.match(/^\/api\/v1\/executions\/([^/]+)$/);
  if (method === 'GET' && executionMatch) {
    requireBearer(request);
    return sendJson(
      response,
      200,
      services.agentHail.getExecution(decodeURIComponent(executionMatch[1])),
    );
  }

  const agentRunMatch = url.pathname.match(/^\/api\/v1\/agent-runs\/([^/]+)$/);
  if (method === 'GET' && agentRunMatch) {
    requireBearer(request);
    return sendJson(
      response,
      200,
      services.agentHail.getAgentRun(decodeURIComponent(agentRunMatch[1])),
    );
  }

  if (method === 'POST' && url.pathname === '/mock-provider/send') {
    const body = await readJson(request);
    const headerKey = requireHeader(request, 'idempotency-key');
    if (headerKey !== body?.action?.idempotency_key) {
      throw new MockServiceError(
        'idempotency_key_mismatch',
        'The provider header key must match the frozen action key.',
        409,
      );
    }
    const result = services.provider.send({
      action: body.action,
      mode: body.mode,
      controlledRetry: body.controlled_retry === true,
    });
    const status =
      result.outcome === 'confirmed'
        ? 200
        : result.outcome === 'failed'
          ? 422
          : 504;
    return sendJson(response, status, result);
  }

  const providerStatusMatch = url.pathname.match(
    /^\/mock-provider\/status\/([^/]+)$/,
  );
  if (method === 'GET' && providerStatusMatch) {
    return sendJson(
      response,
      200,
      services.provider.reconcile(decodeURIComponent(providerStatusMatch[1])),
    );
  }

  if (method === 'POST' && url.pathname === '/__test/reset') {
    requireControlToken(request);
    stateStore.reset();
    initializeServices({});
    return sendJson(response, 200, { reset: true });
  }

  if (method === 'GET' && url.pathname === '/__test/state') {
    requireControlToken(request);
    return sendJson(response, 200, {
      agenthail: services.agentHail.snapshot(),
      provider: services.provider.snapshot(),
    });
  }

  throw new MockServiceError(
    'route_not_found',
    `No local mock route matches ${method} ${url.pathname}.`,
    404,
  );
}

function requireBearer(request) {
  const supplied = requireHeader(request, 'authorization');
  if (supplied !== `Bearer ${apiKey}`) {
    throw new MockServiceError('invalid_api_key', 'The local mock API key is invalid.', 401);
  }
}

function requireControlToken(request) {
  const supplied = requireHeader(request, 'x-mock-control-token');
  if (supplied !== controlToken) {
    throw new MockServiceError(
      'invalid_mock_control_token',
      'The local mock control token is invalid.',
      401,
    );
  }
}

function requireHeader(request, name) {
  const value = request.headers[name];
  if (typeof value !== 'string' || !value) {
    throw new MockServiceError(
      'missing_header',
      `Required header "${name}" is missing.`,
      400,
    );
  }
  return value;
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      throw new MockServiceError('request_too_large', 'Request exceeds 1 MiB.', 413);
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new MockServiceError('invalid_json', 'Request body must be valid JSON.');
  }
}

function sendJson(response, status, body) {
  if (response.headersSent) return;
  const payload = `${JSON.stringify(body)}\n`;
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  response.end(payload);
}

function shutdown(signal) {
  console.log(`Received ${signal}; stopping local mock services.`);
  server.close(() => process.exit(0));
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
