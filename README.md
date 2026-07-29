# AgentHail × n8n: durable human approval

An importable n8n workflow showing how an agent can submit one exact proposed
action, pause for a human decision, and resume later from a durable
authorization receipt.

![AgentHail approval workflow in n8n](workflow-preview.webp)

**[Watch the 46-second demo](agenthail-n8n-demo.mp4)** ·
**[Try AgentHail](https://agenthail.com)** ·
**[API quickstart](https://agenthail.com/docs/api)**

## What this demonstrates

```text
Construct exact action
        ↓
Submit immutable proposal with an idempotency key
        ↓
Persist proposal ID, requester token, version, and payload hash
        ↓
Wait and poll AgentHail for a human decision
        ↓
Approved → verify the receipt → resume with the saved action
Rejected or expired → stop explicitly
```

The workflow uses only built-in n8n **Code**, **HTTP Request**, **Wait**, and
**If** nodes. It does not require a community node, npm package, MCP server, or
custom n8n node.

## Quick start

Requirements:

- n8n 2.x — tested with n8n 2.8.4
- An [AgentHail](https://agenthail.com) account, endpoint, and API key

Setup:

1. Download `agenthail-durable-approval.json`.
2. In n8n, choose **Import from File** and select the JSON file.
3. Create one n8n **Header Auth** credential:
   - **Name:** `Authorization`
   - **Value:** `Bearer YOUR_AGENTHAIL_API_KEY`
4. Select that credential on `Submit proposal with retry-safe key`.
5. The polling and receipt nodes automatically send the proposal-specific
   `X-AgentHail-Request-Token` returned at creation; do not attach the Bearer
   credential to those two GET requests.
6. Run the workflow.
7. Review the proposal in your AgentHail inbox and approve or reject it.
8. The workflow polls until it receives a terminal decision.

The default polling interval is two minutes. You can shorten it while testing.

## Restart-safe check

Start the workflow and wait until it reaches `Persisted wait before polling`.
Restart n8n, then decide the proposal in AgentHail. When n8n restores the
persisted execution, the workflow retrieves the same proposal and continues
from its durable state.

The approved branch verifies that the authorization receipt matches the saved:

- proposal ID
- proposal version
- payload hash
- resume reference

It then uses the action retrieved from AgentHail instead of asking an AI model
to regenerate it.

## Safe by design

- No API key or credential is embedded in the exported workflow.
- Proposal submission uses a stable idempotency key.
- Rejected, expired, malformed, and unknown states fail closed.
- The final node is a harmless mock. It does not update a CRM or call any
  external tool.
- The private requester token is retained in n8n execution data. Protect that
  data using appropriate n8n access and retention settings.

AgentHail records a durable human authorization decision. This example does not
claim exactly-once execution inside external providers and does not provide
OAuth, connector reconciliation, or workflow orchestration.

## Files

- `agenthail-durable-approval.json` — importable n8n workflow
- `agenthail-n8n-demo.mp4` — 46-second demonstration
- `workflow-preview.webp` — workflow overview

For the advanced, entirely local outbound scenario, see
[`examples/multi-agent-outbound/`](examples/multi-agent-outbound/README.md).
It adds separate prepare/resume workflows, a loopback mock provider, Agent Log
events, reconciliation, and ten automated stress tests without changing the
AgentHail application.

## License

MIT
