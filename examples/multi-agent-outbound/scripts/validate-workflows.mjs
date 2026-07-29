import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
export const repositoryRoot = resolve(scriptDirectory, '../../..');
export const workflowDirectory = join(
  repositoryRoot,
  'examples',
  'multi-agent-outbound',
  'workflows',
);

const workflowRequirements = new Map([
  [
    'multi-agent-outbound-prepare.json',
    [
      'Sample Prospect',
      'Research Agent',
      'Qualification Agent',
      'Draft Outbound Message',
      'Policy Check',
      'Freeze Proposed Action',
      'Create AgentHail Proposal',
      'Wait for Human Decision',
    ],
  ],
  [
    'multi-agent-outbound-resume.json',
    [
      'Load Current Proposal',
      'Load Approval Receipt',
      'Validate Approved Payload',
      'Create Execution Record',
      'Send Through Mock Provider',
      'Classify Provider Attempt',
      'Reconcile Unknown Outcome',
      'Classify Reconciliation',
      'Reconcile Controlled Retry Outcome',
      'Classify Controlled Retry Reconciliation',
      'Record Final Result - Completed',
      'Record Final Result - Investigation',
    ],
  ],
]);

export function validateWorkflows() {
  const files = readdirSync(workflowDirectory)
    .filter((file) => file.endsWith('.json'))
    .sort();
  assert.deepEqual(files, [...workflowRequirements.keys()].sort());

  const workflows = files.map((file) => {
    const workflow = JSON.parse(readFileSync(join(workflowDirectory, file), 'utf8'));
    validateWorkflow(file, workflow);
    return { file, workflow };
  });

  const rootWorkflow = JSON.parse(
    readFileSync(join(repositoryRoot, 'agenthail-durable-approval.json'), 'utf8'),
  );
  validateHttpRedirectSafety('agenthail-durable-approval.json', rootWorkflow);
  assert.equal(
    rootWorkflow.name,
    'AgentHail - durable approval and restart-safe resume',
  );
  assert.ok(rootWorkflow.nodes.length >= 18);
  for (const [nodeName, tokenExpression] of [
    ['Get current proposal', '={{ $json.requester_token }}'],
    [
      'Get authorization receipt',
      '={{ $json.durable_resume.requester_token }}',
    ],
  ]) {
    const node = nodeByName(rootWorkflow, nodeName);
    assert.equal(node.parameters.authentication, undefined);
    assert.deepEqual(node.parameters.headerParameters?.parameters, [
      {
        name: 'X-AgentHail-Request-Token',
        value: tokenExpression,
      },
    ]);
  }

  const resume = workflows.find(
    ({ file }) => file === 'multi-agent-outbound-resume.json',
  ).workflow;
  const send = nodeByName(resume, 'Send Through Mock Provider');
  const controlledRetry = nodeByName(resume, 'Send Controlled Retry');
  assert.notEqual(send.retryOnFail, true);
  assert.notEqual(controlledRetry.retryOnFail, true);
  assert.equal(send.onError, 'continueRegularOutput');
  assert.equal(controlledRetry.onError, 'continueRegularOutput');
  for (const providerRequest of [send, controlledRetry]) {
    assert.equal(providerRequest.parameters.contentType, 'json');
    assert.equal(providerRequest.parameters.specifyBody, 'json');
    assert.equal(typeof providerRequest.parameters.jsonBody, 'string');
    assert.equal(providerRequest.parameters.body, undefined);
  }
  assert.match(
    nodeByName(resume, 'Classify Provider Attempt').parameters.jsCode,
    /provider_response_binding_failed/,
  );
  assert.match(
    nodeByName(resume, 'Classify Reconciliation').parameters.jsCode,
    /canonical_action/,
  );

  const unknownReachable = reachableFrom(resume, 'Record Unknown Outcome');
  assert.equal(unknownReachable.has('Send Through Mock Provider'), false);
  assert.equal(unknownReachable.has('Send Controlled Retry'), true);
  assert.equal(
    reachableWithout(resume, 'Record Unknown Outcome', 'Controlled Retry Authorized').has(
      'Send Controlled Retry',
    ),
    false,
  );

  return workflows;
}

function validateWorkflow(file, workflow) {
  assert.equal(typeof workflow.name, 'string', `${file}: name`);
  assert.ok(Array.isArray(workflow.nodes), `${file}: nodes`);
  assert.equal(workflow.active, false, `${file}: active must be false`);
  assert.equal(workflow.settings?.executionOrder, 'v1', `${file}: execution order`);
  validateHttpRedirectSafety(file, workflow);

  const names = workflow.nodes.map((node) => node.name);
  const ids = workflow.nodes.map((node) => node.id);
  assert.equal(new Set(names).size, names.length, `${file}: duplicate node name`);
  assert.equal(new Set(ids).size, ids.length, `${file}: duplicate node id`);

  for (const requiredName of workflowRequirements.get(file)) {
    assert.ok(names.includes(requiredName), `${file}: missing ${requiredName}`);
  }

  for (const [source, outputs] of Object.entries(workflow.connections ?? {})) {
    assert.ok(names.includes(source), `${file}: unknown connection source ${source}`);
    for (const output of outputs.main ?? []) {
      for (const edge of output ?? []) {
        assert.ok(names.includes(edge.node), `${file}: unknown target ${edge.node}`);
      }
    }
  }

  const serialized = JSON.stringify(workflow);
  assert.doesNotMatch(serialized, /https:\/\/agenthail\.com/i);
  assert.doesNotMatch(serialized, /ah_live_|Bearer\s+[A-Za-z0-9_-]{12,}/);
  assert.doesNotMatch(serialized, /"credentials"\s*:/);

  for (const node of workflow.nodes) {
    if (node.type === 'n8n-nodes-base.code') {
      const code = node.parameters?.jsCode;
      assert.equal(typeof code, 'string', `${file}/${node.name}: jsCode`);
      assert.doesNotMatch(
        code,
        /\bnew\s+URL\s*\(/,
        `${file}/${node.name}: URL is not exposed in the n8n 2.8.4 Code sandbox`,
      );
      assert.doesNotThrow(
        () => new Function('$input', '$', '$json', '$execution', '$env', code),
        `${file}/${node.name}: JavaScript syntax`,
      );
    }
    if (node.type === 'n8n-nodes-base.httpRequest') {
      assert.match(
        node.parameters.url,
        /\$env\.(AGENTHAIL_BASE_URL|MOCK_PROVIDER_BASE_URL)/,
        `${file}/${node.name}: URL must come from environment`,
      );
    }
  }
}

function validateHttpRedirectSafety(file, workflow) {
  for (const node of workflow.nodes.filter(
    (candidate) => candidate.type === 'n8n-nodes-base.httpRequest',
  )) {
    assert.deepEqual(
      node.parameters.options?.redirect,
      { redirect: { followRedirects: false } },
      `${file}/${node.name}: redirects must be disabled`,
    );
    assert.equal(
      node.parameters.options?.sendCredentialsOnCrossOriginRedirect,
      false,
      `${file}/${node.name}: cross-origin credentials must be disabled`,
    );
  }
}

function nodeByName(workflow, name) {
  const node = workflow.nodes.find((candidate) => candidate.name === name);
  assert.ok(node, `Missing node ${name}`);
  return node;
}

function adjacency(workflow, omittedNode) {
  const map = new Map();
  for (const node of workflow.nodes) map.set(node.name, []);
  for (const [source, outputs] of Object.entries(workflow.connections ?? {})) {
    if (source === omittedNode) continue;
    for (const output of outputs.main ?? []) {
      for (const edge of output ?? []) {
        if (edge.node !== omittedNode) map.get(source)?.push(edge.node);
      }
    }
  }
  return map;
}

function reachableFrom(workflow, start) {
  return walk(adjacency(workflow), start);
}

function reachableWithout(workflow, start, omittedNode) {
  return walk(adjacency(workflow, omittedNode), start);
}

function walk(graph, start) {
  const visited = new Set();
  const queue = [start];
  while (queue.length) {
    const current = queue.shift();
    for (const next of graph.get(current) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return visited;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const workflows = validateWorkflows();
  console.log(`Validated ${workflows.length} importable n8n workflow JSON files.`);
}
