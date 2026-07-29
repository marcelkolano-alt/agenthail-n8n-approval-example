# AgentHail + n8n: approved multi-agent outbound

This example shows a multi-agent workflow that may prepare an outbound message,
but cannot execute the frozen action until a person authorizes it through
AgentHail. The default setup is entirely local and uses only:

- n8n built-in nodes
- Node.js built-ins
- RFC-reserved `.invalid` recipients
- a loopback mock for both AgentHail responses and the outbound provider

> **Safety warning**
>
> The mock provider contains no SMTP client, messaging SDK, general webhook
> client, or real-provider integration. Do not replace it with a real provider
> until you understand payload freezing, approval binding, provider
> idempotency, and unknown-outcome reconciliation.

Every exported HTTP Request explicitly disables redirects and cross-origin
credential forwarding. The mock service can bind only to loopback; Docker's
`host.docker.internal` name is allowed only as its advertised public URL.

## What this proves

The example keeps four claims separate:

1. **Prepared** — agents produced a proposed action.
2. **Authorized** — an AgentHail receipt approved the exact frozen action.
3. **Attempted** — the workflow contacted the mock provider.
4. **Confirmed** — a provider response or reconciliation proved the mock action
   occurred.

An approval receipt proves claim 2 only. It is never treated as provider proof.

Checkpoints, replay, and dead-letter queues are useful for recovering workflow
state, but they cannot answer whether a human authorized the exact recipient,
subject, body, and provider. They also cannot resolve a timeout that occurred
after a provider processed a request but before the response arrived. That
requires an immutable approval binding, a provider idempotency key, and a
provider-side status lookup.

## Architecture

```mermaid
flowchart LR
    subgraph P["Workflow 1 — prepare"]
        A["Sample Prospect"] --> B["Research Agent"]
        B --> C["Qualification Agent"]
        C --> D["Draft Outbound Message"]
        D --> E["Policy Check"]
        E --> F["Freeze Proposed Action"]
        F --> G["Create AgentHail Proposal"]
        G --> H["Return durable waiting state"]
    end

    H --> I["Human approves or rejects"]

    subgraph R["Workflow 2 — resume"]
        J["Load durable resume envelope"] --> K["Load status and receipt"]
        K --> L["Validate ID, version, hash, expiry, and exact action"]
        L --> M["Create execution record"]
        M --> N["Send through mock provider"]
        N --> O{"Provider result"}
        O -->|"confirmed"| P1["Execution confirmed"]
        O -->|"known failure"| P2["Execution failed"]
        O -->|"unknown"| Q["Lookup by idempotency key"]
        Q -->|"sent"| P1
        Q -->|"not sent + explicit flag"| S["One controlled retry"]
        Q -->|"still unknown"| T["Requires investigation"]
    end

    I --> J
```

The prepare workflow exits after returning `resume_envelope`; it does not keep
a long-running n8n execution open. The resume workflow always retrieves the
frozen proposal from AgentHail and never executes caller-supplied action fields.

## Files

- `workflows/multi-agent-outbound-prepare.json` — preparation and proposal
  creation
- `workflows/multi-agent-outbound-resume.json` — receipt validation, execution,
  provider reconciliation, and final evidence
- `mock/server.mjs` — loopback HTTP service
- `mock/agenthail-api.mjs` — mocked proposal, receipt, execution, and event APIs
- `mock/provider-api.mjs` — deterministic idempotent provider
- `fixtures/` — safe sample data and stress-case expectations
- `test/` — automated local stress and contract tests
- `.env.example` — safe local settings

The repository root retains the original basic workflow and quickstart.

## Requirements

- Node.js 20 or newer
- n8n 2.x; the workflows are import-tested with n8n 2.8.4

No npm dependencies or paid services are required.

## Quick start

Run these commands from the repository root.

### 1. Verify the example

```powershell
npm run verify
```

This checks JavaScript syntax, JSON structure, graph safety, all exported
Code-node programs, the loopback HTTP contract, and the existing root workflow.
More precisely:

- the stress scenarios exercise the in-memory reliability model in
  `mock/approval-flow.mjs`
- every exported Code node is syntax-checked; direct exported-node tests cover
  URL safety, `Validate Approved Payload`, provider-result classification,
  canonical-action reconciliation, deterministic transport evidence, and
  controlled-retry replay
- workflow graph and safety rules are checked without contacting AgentHail or
  any provider

Those checks do not claim to execute the complete imported n8n graphs.
Separately, the original workflow and both advanced workflow exports were
genuinely imported with n8n 2.8.4 using an isolated, ignored n8n user folder.
You can repeat that import-only validation locally:

```powershell
$importProfile = Join-Path $PWD (".n8n-validation\import-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $importProfile | Out-Null
$env:N8N_USER_FOLDER = $importProfile

n8n import:workflow --input ".\agenthail-durable-approval.json"
n8n import:workflow --input ".\examples\multi-agent-outbound\workflows\multi-agent-outbound-prepare.json"
n8n import:workflow --input ".\examples\multi-agent-outbound\workflows\multi-agent-outbound-resume.json"

Remove-Item Env:N8N_USER_FOLDER
```

This creates only ignored local import state under `.n8n-validation/`; it does
not start n8n, execute a workflow, or contact AgentHail or the mock provider.

### 2. Run the fastest safe success check

```powershell
npm run demo
```

This runs the in-memory mock orchestration, not the exported n8n graphs. Its
result must include:

```json
{
  "provider_action_count": 1,
  "real_outbound_actions": 0
}
```

### 3. Start the local mock

```powershell
npm run mock
```

Expected output begins with:

```text
AgentHail mock services listening at http://127.0.0.1:4010
No SMTP, messaging SDK, external webhook, or production API is configured.
```

State is persisted in the ignored `.local-state/mock-services.json` file so
provider idempotency survives a local mock restart. To reset it:

```powershell
$headers = @{ "X-Mock-Control-Token" = "local-mock-control-token" }
Invoke-RestMethod -Method Post `
  -Uri "http://127.0.0.1:4010/__test/reset" `
  -Headers $headers
```

### 4. Start n8n with safe environment values

In a second PowerShell:

```powershell
$env:AGENTHAIL_BASE_URL = "http://127.0.0.1:4010"
$env:AGENTHAIL_API_KEY = "local-agenthail-test-key"
$env:MOCK_PROVIDER_BASE_URL = "http://127.0.0.1:4010/mock-provider"
$env:ALLOW_LIVE_AGENTHAIL = "false"
$env:N8N_BLOCK_ENV_ACCESS_IN_NODE = "false"
n8n start
```

If n8n runs in Docker, use `host.docker.internal` instead of `127.0.0.1` for
the two base URLs and set `MOCK_PUBLIC_BASE_URL` to
`http://host.docker.internal:4010` before starting the mock.

### 5. Import the workflows

In n8n, choose **Import from File** and import, in order:

1. `workflows/multi-agent-outbound-prepare.json`
2. `workflows/multi-agent-outbound-resume.json`

Both imports are inactive by default and contain no credential IDs or secrets.

### 6. Prepare the sample proposal

Open workflow 1 and run `Run Sample Preparation`. Its final output is:

```json
{
  "state": "waiting_for_human_decision",
  "authorized": false,
  "execution_attempted": false,
  "resume_envelope": {
    "proposal_id": "req_mock_...",
    "proposal_version": 1,
    "payload_hash": "...",
    "requester_token": "ahr_mock_...",
    "resume_reference": "ahrsm_mock_...",
    "frozen_action": {}
  }
}
```

Save the complete `resume_envelope`. Treat the requester token and envelope as
secrets in a real deployment.

Before using the webhook resume example below, create
`resume-envelope.json` in the repository root, copy the complete JSON object
under `resume_envelope` from the preparation output, and paste that object as
the file's only JSON value. Do not wrap it in another `resume_envelope` field.

### 7. Approve in the local AgentHail mock

Replace the first two values with those in the preparation output:

```powershell
$proposalId = "req_mock_000001"
$proposalVersion = 1
$decisionKeyDirectory = ".\.local-state"
$decisionKeyFile = Join-Path $decisionKeyDirectory "$proposalId-decision-key.txt"
New-Item -ItemType Directory -Force -Path $decisionKeyDirectory | Out-Null
if (-not (Test-Path -LiteralPath $decisionKeyFile)) {
  $newDecisionKey = "local-decision-" + [guid]::NewGuid().ToString("N")
  Set-Content -LiteralPath $decisionKeyFile -Value $newDecisionKey -NoNewline
}
$decisionKey = (Get-Content -LiteralPath $decisionKeyFile -Raw).Trim()
$headers = @{
  Authorization = "Bearer local-agenthail-test-key"
  "Idempotency-Key" = $decisionKey
}
$body = @{
  decision = "approved"
  expected_version = $proposalVersion
  message = "Approved for this exact local test message."
} | ConvertTo-Json

Invoke-RestMethod -Method Post `
  -Uri "http://127.0.0.1:4010/api/v1/proposals/$proposalId/decision" `
  -Headers $headers `
  -ContentType "application/json" `
  -Body $body
```

The key is generated once for this proposal and saved under the ignored
`.local-state/` directory. If the request times out, rerun the exact same
decision command with that saved key. Never reuse it for a different proposal
or a changed decision.

For a newly prepared proposal with its own saved key, use
`decision = "rejected"` to test the rejection path.

### 8. Resume

Either paste the complete envelope into `Paste Resume Envelope Here` and run
workflow 2 manually, or activate workflow 2 and POST:

```powershell
$resumeEnvelope = Get-Content ".\resume-envelope.json" -Raw | ConvertFrom-Json
$resumeBody = @{
  resume_envelope = $resumeEnvelope
  provider_mode = "success"
  allow_controlled_retry = $false
} | ConvertTo-Json -Depth 30

Invoke-RestMethod -Method Post `
  -Uri "http://127.0.0.1:5678/webhook/agenthail-outbound-resume" `
  -ContentType "application/json" `
  -Body $resumeBody
```

A normal result has:

```json
{
  "status": "completed",
  "authorized": true,
  "execution_attempted": true,
  "execution_confirmed": true,
  "provider_message_id": "mock-msg-..."
}
```

The provider state must show `action_count: 1`:

```powershell
$headers = @{ "X-Mock-Control-Token" = "local-mock-control-token" }
Invoke-RestMethod `
  -Uri "http://127.0.0.1:4010/__test/state" `
  -Headers $headers
```

## Frozen action and idempotency

`Freeze Proposed Action` puts these values inside AgentHail's hashed
`arguments` object:

- provider and action type
- recipient
- subject and message body
- prospect, campaign, agent-run, and step IDs
- provider and AgentHail-execution idempotency keys

`Validate Approved Payload` requires:

- status is `approved`
- receipt decision is `approved`
- proposal ID, proposal version, payload hash, and resume reference match
- status and stored expiration match, and expiration is still in the future
- the action retrieved from AgentHail canonically equals the stored frozen
  action
- any supplied mutation-test override also equals the approved action
- the provider remains `mock-outbound-provider`
- the recipient remains under `.invalid`

The provider atomically binds its idempotency key to a canonical action
fingerprint. The same key and same action replays the original result. The same
key with a different action returns `idempotency_conflict`.

## Provider modes

| Mode | First POST result | Status lookup | Action count |
|---|---|---|---:|
| `success` | Confirmed success | `confirmed_sent` | 1 |
| `hard_failure` | Explicit failure | `failed` | 0 |
| `timeout_before_send` | Ambiguous timeout | `confirmed_not_sent` | 0 |
| `timeout_after_send` | Ambiguous timeout | `confirmed_sent` | 1 |
| `unknown_outcome` | Ambiguous timeout | `unknown` | 0 |

A known failure says the provider definitely failed. An unknown outcome says
the transport result is insufficient to know whether it failed or succeeded.
Unknown therefore goes to reconciliation, never directly back to send.

## Stress tests

Run all automated cases:

```powershell
npm test
```

Run only the required stress scenarios:

```powershell
npm run test:stress
```

These automated stress tests run against the in-memory reliability model. They
prove its approval, idempotency, and reconciliation invariants, while the
separate checks described above validate exported Code-node behavior, graph
safety, and genuine n8n importability.

| Test | How it is implemented | Expected result |
|---|---|---|
| 1. Normal approval | Approve, resume with `success` | Completed; exactly one action |
| 2. Restart after approval | Serialize the envelope and reconstruct both mock services from durable snapshots | Same approved payload resumes; one action |
| 3. Duplicate resume | Resume three times with the same receipt and mutation keys | One execution and one provider action; later results replay |
| 4. Duplicate provider retry | Send the same canonical action and key twice | Same message ID and timestamp; `action_count` stays 1 |
| 5. Expired proposal | Advance the injected clock before approval and again after approval | Decision or execution is blocked; zero provider requests |
| 6. Modified payload | Independently mutate recipient, subject, and body | `approved_payload_mismatch`; zero provider requests |
| 7. Unknown then confirmed | Use `timeout_after_send` | Status finds the original send; no second POST |
| 8. Still unknown | Use `unknown_outcome` | `requires_investigation`; no retry |
| 9. Rejected | Record a rejected decision and resume | Safe rejected result; no execution or provider request |
| 10. Key reused with changed payload | Send an altered subject under an existing key | `idempotency_conflict`; altered action is not processed |

There are also independent tests for `hard_failure`,
`timeout_before_send`, controlled retry, real-recipient blocking, workflow graph
safety, and the actual loopback HTTP routes.

For a manual controlled-retry test:

1. Resume with `provider_mode = "timeout_before_send"` and
   `allow_controlled_retry = false`.
2. Confirm the result is `controlled_retry_available` and `action_count` is 0.
3. Resume the same envelope with `allow_controlled_retry = true` and
   `controlled_retry_mode = "success"`.
4. Confirm exactly one action exists under the original provider key.

## Event evidence

The local result contains the detailed append-only phases requested by the
example:

- `outbound_prepared`
- `proposal_created`
- `approval_received`
- `execution_started`
- `provider_request_started`
- `provider_request_succeeded` or `provider_request_failed`
- `execution_outcome_unknown`
- `provider_status_reconciled`
- `execution_completed`
- `execution_requires_investigation`

The public Agent Log API currently documents the event types
`execution_started`, `execution_unknown`, and `execution_reconciled`. The
workflow sends only those documented values to AgentHail and puts the detailed
phase name, agent-run ID, step ID, attempt, and provider idempotency key in the
documented `evidence` object. Event mutation keys and timestamps are stable so
duplicate resumes replay rather than append conflicting evidence.

## Optional live AgentHail check — disabled and never automated

No repository test contacts `agenthail.com`. The runtime sources contain no
production fallback URL. A non-local AgentHail base URL is blocked unless
`ALLOW_LIVE_AGENTHAIL=true`.

If you later choose to test manually:

1. Use only the included `.invalid` sample and mock provider.
2. Set `AGENTHAIL_BASE_URL` to your AgentHail endpoint using `https://`.
   Never enable a non-local live check over plain HTTP.
3. Set `AGENTHAIL_API_KEY` to a test-scoped key outside committed files.
4. Explicitly set `ALLOW_LIVE_AGENTHAIL=true`.
5. Submit the prepare webhook with explicit private 32–128 character
   `proposal_idempotency_key`, `provider_idempotency_key`, and
   `execution_idempotency_key` values. The workflow rejects its predictable
   `local-*` sample keys against a non-local AgentHail URL.
6. Approve the clearly marked test proposal in AgentHail, then run the resume
   workflow against the still-local provider.
7. Restore the local values afterward.

This manual check creates test proposal, execution, and event records in the
selected AgentHail account. It was not executed during repository verification.
Never point `MOCK_PROVIDER_BASE_URL` at a non-local host.

## Current AgentHail API limitations

The implementation uses the [public API quickstart](https://agenthail.com/docs/api)
for proposal creation, requester-token status/receipt reads, execution
creation, and Agent Log events.

The public page does not currently publish:

- complete status and receipt response schemas
- a full proposal-state enum
- the execution-creation response schema
- an exhaustive event-type enum

Accordingly, the live adapter strictly expects the response fields used by the
existing reference workflow and `execution_id` from execution creation. It
fails closed if they are absent. The local mock makes those assumptions
explicit; it does not claim to reproduce AgentHail's production payload-hash
algorithm.

## Troubleshooting

**`$env` access is blocked**

Start n8n with `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`. Do not paste API keys into
exported workflow JSON.

**Connection refused on port 4010**

Start `npm run mock`. For Docker-hosted n8n, use
`http://host.docker.internal:4010` and set the mock's
`MOCK_PUBLIC_BASE_URL` to the same origin.

**Stored AgentHail URLs do not match**

The envelope belongs to a different base URL or proposal. Restore the base URL
used during preparation. This check prevents requester-token leakage and SSRF.

**`idempotency_conflict`**

The same mutation key was reused for different JSON. Retry only the exact same
command, or start a genuinely new run with new private keys.

**Result is `controlled_retry_available`**

Reconciliation proved the first attempt did not send. Inspect the evidence,
then explicitly set `allow_controlled_retry = true`; the workflow performs at
most one controlled retry with the original frozen action and key.

**Result is `requires_investigation`**

The provider still cannot establish what happened. Do not retry blindly.
Inspect the provider ledger and execution timeline.

**A webhook appears to hang**

Activate the workflow and use the production `/webhook/` URL, or run the
manual trigger in the editor. Every normal terminal branch ends in a result
Code node, but validation failures intentionally stop with a fail-closed error.
