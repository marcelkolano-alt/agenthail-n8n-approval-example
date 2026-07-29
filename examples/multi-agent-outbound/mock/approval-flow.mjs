import {
  MockServiceError,
  canonicalJson,
  clone,
  fingerprint,
} from './canonical-json.mjs';

export function prepareOutbound({
  agentHail,
  prospect,
  now = () => new Date().toISOString(),
  expiresAt,
  baseUrl = 'http://127.0.0.1:4010',
}) {
  validateProspect(prospect);
  const preparedAt = now();
  const executionMutationKey = stableKey(
    'execution-create',
    prospect.agent_run_id,
    prospect.step_id,
  );
  const frozenAction = {
    provider: 'mock-outbound-provider',
    action_type: 'send_message',
    recipient: prospect.email,
    subject: `Reliability notes for ${prospect.company}`,
    message_body:
      `Hi ${prospect.name},\n\n` +
      `This is a safe local demonstration for ${prospect.company}. ` +
      'No real message is sent.\n\n— AgentHail n8n example',
    prospect_id: prospect.prospect_id,
    campaign_id: prospect.campaign_id,
    agent_run_id: prospect.agent_run_id,
    step_id: prospect.step_id,
    idempotency_key: stableKey('provider-action', prospect.agent_run_id, prospect.step_id),
    execution_idempotency_key: executionMutationKey,
  };
  const proposal = {
    agent_run_id: prospect.agent_run_id,
    tool: 'mock.outbound.send',
    action_type: 'send',
    arguments: clone(frozenAction),
    target: {
      type: 'outbound_recipient',
      id: prospect.prospect_id,
      version: '1',
    },
    summary: `Send the frozen mock outbound message to ${prospect.email}.`,
    policy: {
      version: 'outbound-demo-v1',
      reference: 'example://multi-agent-outbound/mock-only',
    },
    expires_at:
      expiresAt ?? new Date(Date.parse(preparedAt) + 30 * 60 * 1000).toISOString(),
  };
  const proposalMutationKey = stableKey(
    'proposal-create',
    prospect.agent_run_id,
    prospect.step_id,
  );
  const created = agentHail.createProposal({
    proposal,
    idempotencyKey: proposalMutationKey,
    baseUrl,
  });

  return {
    state: 'waiting_for_human_decision',
    resume_envelope: {
      proposal_id: created.proposal_id,
      proposal_version: created.proposal_version,
      proposal_status: created.state,
      payload_hash: created.payload_hash,
      expiration_time: proposal.expires_at,
      agent_run_id: prospect.agent_run_id,
      resume_reference: created.resume_reference,
      requester_token: created.requester_token,
      status_url: created.status_url,
      receipt_url: created.receipt_url,
      frozen_action: clone(frozenAction),
      proposal_mutation_key: proposalMutationKey,
      execution_mutation_key: executionMutationKey,
      attempt_number: 1,
      staged_events: [
        eventRecord('outbound_prepared', preparedAt, frozenAction),
        eventRecord('proposal_created', now(), frozenAction),
      ],
    },
  };
}

export function resumeOutbound({
  agentHail,
  provider,
  durable,
  providerMode = 'success',
  allowControlledRetry = false,
  controlledRetryMode = 'success',
  now = () => new Date().toISOString(),
}) {
  validateDurableEnvelope(durable);
  const auditEvents = clone(durable.staged_events ?? []);
  const status = agentHail.getProposal({
    proposalId: durable.proposal_id,
    requesterToken: durable.requester_token,
  });

  if (status.state === 'proposed') {
    return result('waiting_for_human_decision', false, false, auditEvents);
  }
  if (status.state === 'rejected') {
    auditEvents.push(eventRecord('approval_rejected', now(), durable.frozen_action));
    return result('rejected', false, false, auditEvents);
  }
  if (status.state !== 'approved') {
    throw new MockServiceError(
      'unknown_proposal_state',
      `Fail closed on proposal state "${status.state}".`,
      409,
    );
  }

  const receiptBody = agentHail.getReceipt({
    proposalId: durable.proposal_id,
    requesterToken: durable.requester_token,
  });
  const authorizedAction = validateApprovedPayload({
    durable,
    status,
    receiptBody,
    now: now(),
  });
  const eventOccurredAt =
    receiptBody.authorization_receipt.decided_at ??
    durable.staged_events?.[0]?.occurred_at ??
    now();
  auditEvents.push(eventRecord('approval_received', now(), authorizedAction));

  const execution = agentHail.createExecution({
    proposalId: durable.proposal_id,
    idempotencyKey: durable.execution_mutation_key,
    body: {
      proposal_payload_hash: durable.payload_hash,
      attempt_number: durable.attempt_number,
      provider: authorizedAction.provider,
      provider_operation_id: authorizedAction.idempotency_key,
    },
  });
  auditEvents.push(eventRecord('execution_started', now(), authorizedAction));
  appendAgentLog(agentHail, execution.execution_id, 'execution_started', 'execution_started', {
    durable,
    action: authorizedAction,
    now,
    eventOccurredAt,
  });

  auditEvents.push(eventRecord('provider_request_started', now(), authorizedAction));
  appendAgentLog(
    agentHail,
    execution.execution_id,
    'execution_started',
    'provider_request_started',
    { durable, action: authorizedAction, now, eventOccurredAt },
  );
  const providerResponse = provider.send({
    action: authorizedAction,
    mode: providerMode,
  });

  if (providerResponse.outcome === 'confirmed') {
    return finishSuccess({
      agentHail,
      execution,
      durable,
      action: authorizedAction,
      auditEvents,
      providerResponse,
      phase: 'provider_request_succeeded',
      now,
      eventOccurredAt,
    });
  }

  if (providerResponse.outcome === 'failed') {
    auditEvents.push(eventRecord('provider_request_failed', now(), authorizedAction));
    auditEvents.push(eventRecord('execution_completed', now(), authorizedAction));
    appendAgentLog(
      agentHail,
      execution.execution_id,
      'execution_reconciled',
      'provider_request_failed',
      {
        durable,
        action: authorizedAction,
        now,
        eventOccurredAt,
        observedOutcome: 'failed',
        rawReceipt: providerResponse,
      },
    );
    return {
      ...result('failed', true, false, auditEvents),
      execution_id: execution.execution_id,
      error: providerResponse.error,
    };
  }

  auditEvents.push(eventRecord('execution_outcome_unknown', now(), authorizedAction));
  appendAgentLog(
    agentHail,
    execution.execution_id,
    'execution_unknown',
    'execution_outcome_unknown',
    {
      durable,
      action: authorizedAction,
      now,
      eventOccurredAt,
      rawReceipt: providerResponse,
      errorCode: providerResponse.error?.code,
      errorMessage: providerResponse.error?.message,
    },
  );
  const reconciliation = provider.reconcile(authorizedAction.idempotency_key);
  auditEvents.push(eventRecord('provider_status_reconciled', now(), authorizedAction));
  const definitiveProviderStatus = reconciliation.provider_status !== 'unknown';
  const reconciliationIsBound =
    reconciliation.idempotency_key === authorizedAction.idempotency_key &&
    (!definitiveProviderStatus ||
      reconciliation.canonical_action === canonicalJson(authorizedAction));
  if (!reconciliationIsBound) {
    return finishInvestigation({
      agentHail,
      execution,
      durable,
      action: authorizedAction,
      auditEvents,
      rawReceipt: {
        provider_status: 'binding_failed',
        idempotency_key: authorizedAction.idempotency_key,
      },
      reason: 'provider_reconciliation_binding_failed',
      now,
      eventOccurredAt,
    });
  }
  const priorControlledRetryPerformed =
    (reconciliation.controlled_retry_count ?? 0) > 0;
  if (priorControlledRetryPerformed) {
    auditEvents.push(
      eventRecord('provider_request_started', now(), authorizedAction, 2),
    );
  }

  if (reconciliation.provider_status === 'confirmed_sent') {
    const terminalResponse = clone(
      priorControlledRetryPerformed
        ? reconciliation.terminal_response ?? {}
        : reconciliation,
    );
    terminalResponse.provider_message_id ??= reconciliation.provider_message_id;
    terminalResponse.sent_at ??= reconciliation.sent_at;
    return finishSuccess({
      agentHail,
      execution,
      durable: priorControlledRetryPerformed
        ? { ...durable, attempt_number: 2 }
        : durable,
      action: authorizedAction,
      auditEvents,
      providerResponse: terminalResponse,
      phase: priorControlledRetryPerformed
        ? 'controlled_retry_succeeded'
        : 'provider_status_reconciled',
      now,
      eventOccurredAt,
    });
  }

  if (reconciliation.provider_status === 'confirmed_not_sent') {
    const initialReconciliationReceipt = clone(reconciliation);
    delete initialReconciliationReceipt.controlled_retry_count;
    delete initialReconciliationReceipt.terminal_response;
    appendAgentLog(
      agentHail,
      execution.execution_id,
      'execution_reconciled',
      'provider_status_reconciled',
      {
        durable,
        action: authorizedAction,
        now,
        eventOccurredAt,
        observedOutcome: 'not_sent',
        rawReceipt: initialReconciliationReceipt,
      },
    );
    if (priorControlledRetryPerformed) {
      return finishInvestigation({
        agentHail,
        execution,
        durable: { ...durable, attempt_number: 2 },
        action: authorizedAction,
        auditEvents,
        rawReceipt: reconciliation.terminal_response ?? reconciliation,
        reason: 'controlled_retry_not_confirmed',
        automaticRetryPerformed: true,
        now,
        eventOccurredAt,
      });
    }
    if (!allowControlledRetry) {
      return {
        ...result('controlled_retry_available', true, false, auditEvents),
        execution_id: execution.execution_id,
        retry_allowed: true,
      };
    }

    auditEvents.push(eventRecord('provider_request_started', now(), authorizedAction, 2));
    const retryResponse = provider.send({
      action: authorizedAction,
      mode: controlledRetryMode,
      controlledRetry: true,
    });
    if (retryResponse.outcome === 'confirmed') {
      return finishSuccess({
        agentHail,
        execution,
        durable: { ...durable, attempt_number: 2 },
        action: authorizedAction,
        auditEvents,
        providerResponse: retryResponse,
        phase: 'controlled_retry_succeeded',
        now,
        eventOccurredAt,
      });
    }
    return finishInvestigation({
      agentHail,
      execution,
      durable: { ...durable, attempt_number: 2 },
      action: authorizedAction,
      auditEvents,
      rawReceipt: retryResponse,
      reason: 'controlled_retry_not_confirmed',
      automaticRetryPerformed: true,
      now,
      eventOccurredAt,
    });
  }

  return finishInvestigation({
    agentHail,
    execution,
    durable: priorControlledRetryPerformed
      ? { ...durable, attempt_number: 2 }
      : durable,
    action: authorizedAction,
    auditEvents,
    rawReceipt:
      (priorControlledRetryPerformed && reconciliation.terminal_response) ||
      reconciliation,
    reason: priorControlledRetryPerformed
      ? 'controlled_retry_not_confirmed'
      : 'provider_status_still_unknown',
    automaticRetryPerformed: priorControlledRetryPerformed,
    now,
    eventOccurredAt,
  });
}

export function validateApprovedPayload({ durable, status, receiptBody, now }) {
  const receipt = receiptBody?.authorization_receipt;
  if (!receipt || typeof receipt !== 'object') {
    throw new MockServiceError(
      'malformed_authorization_receipt',
      'The authorization receipt response is malformed.',
      409,
    );
  }
  if (status.state !== 'approved' || receipt.decision !== 'approved') {
    throw new MockServiceError(
      'proposal_not_approved',
      'Both proposal status and receipt must be approved.',
      409,
    );
  }
  if (receipt.proposal_id !== durable.proposal_id) {
    throw bindingError('proposal_id');
  }
  if (receipt.proposal_payload_hash !== durable.payload_hash) {
    throw bindingError('payload_hash');
  }
  if (receipt.proposal_version !== durable.proposal_version) {
    throw bindingError('proposal_version');
  }
  if (receipt.resume_reference !== durable.resume_reference) {
    throw bindingError('resume_reference');
  }
  if (status.payload_hash !== durable.payload_hash) {
    throw bindingError('status_payload_hash');
  }
  if (status.proposal_version !== durable.proposal_version) {
    throw bindingError('status_proposal_version');
  }
  if (status.proposal_id !== durable.proposal_id) {
    throw bindingError('status_proposal_id');
  }
  if (status.resume_reference !== durable.resume_reference) {
    throw bindingError('status_resume_reference');
  }
  if (status.proposal?.expires_at !== durable.expiration_time) {
    throw bindingError('expiration_time');
  }
  if (
    Number.isNaN(Date.parse(status.proposal?.expires_at)) ||
    Date.parse(status.proposal.expires_at) <= Date.parse(now)
  ) {
    throw new MockServiceError(
      'proposal_expired',
      'The approved proposal is expired; execution is blocked.',
      409,
    );
  }
  if (
    canonicalJson(status.proposal.arguments) !== canonicalJson(durable.frozen_action)
  ) {
    throw new MockServiceError(
      'approved_payload_mismatch',
      'The durable action does not match the action retrieved from AgentHail.',
      409,
    );
  }
  if (
    status.proposal.arguments.execution_idempotency_key !==
    durable.execution_mutation_key
  ) {
    throw bindingError('execution_idempotency_key');
  }
  return clone(status.proposal.arguments);
}

function finishSuccess({
  agentHail,
  execution,
  durable,
  action,
  auditEvents,
  providerResponse,
  phase,
  now,
  eventOccurredAt,
}) {
  if (
    phase === 'provider_request_succeeded' ||
    phase === 'controlled_retry_succeeded'
  ) {
    auditEvents.push(
      eventRecord(
        'provider_request_succeeded',
        now(),
        action,
        durable.attempt_number,
      ),
    );
  }
  auditEvents.push(
    eventRecord('execution_completed', now(), action, durable.attempt_number),
  );
  appendAgentLog(agentHail, execution.execution_id, 'execution_reconciled', phase, {
    durable,
    action,
    now,
    eventOccurredAt,
    observedOutcome: 'succeeded',
    rawReceipt: providerResponse,
  });
  return {
    ...result('completed', true, true, auditEvents),
    execution_id: execution.execution_id,
    provider_message_id: providerResponse.provider_message_id,
    sent_at: providerResponse.sent_at,
    controlled_retry_performed: phase === 'controlled_retry_succeeded',
  };
}

function finishInvestigation({
  agentHail,
  execution,
  durable,
  action,
  auditEvents,
  rawReceipt,
  reason,
  automaticRetryPerformed = false,
  now,
  eventOccurredAt,
}) {
  appendAgentLog(
    agentHail,
    execution.execution_id,
    'execution_unknown',
    'execution_requires_investigation',
    {
      durable,
      action,
      now,
      eventOccurredAt,
      rawReceipt,
      errorCode: 'PROVIDER_OUTCOME_UNKNOWN',
      errorMessage: 'Provider reconciliation remains inconclusive.',
    },
  );
  auditEvents.push(
    eventRecord(
      'execution_requires_investigation',
      now(),
      action,
      durable.attempt_number,
    ),
  );
  return {
    ...result('requires_investigation', true, false, auditEvents),
    execution_id: execution.execution_id,
    reason,
    automatic_retry_performed: automaticRetryPerformed,
  };
}

function appendAgentLog(agentHail, executionId, eventType, phase, context) {
  const { durable, action, now } = context;
  const evidence = {
    phase,
    agent_run_id: action.agent_run_id,
    step_id: action.step_id,
    idempotency_key: action.idempotency_key,
  };
  if (context.observedOutcome !== undefined) {
    evidence.observed_outcome = context.observedOutcome;
  }
  const event = {
    event_type: eventType,
    occurred_at:
      context.eventOccurredAt ??
      durable.staged_events?.[0]?.occurred_at ??
      now(),
    reported_by: 'n8n-agenthail-local-example',
    attempt_number: durable.attempt_number,
    provider: action.provider,
    provider_operation_id: action.idempotency_key,
    evidence,
  };
  if (context.rawReceipt) event.raw_receipt = stableProviderReceipt(context.rawReceipt);
  if (context.errorCode) event.error_code = context.errorCode;
  if (context.errorMessage) event.error_message = context.errorMessage;

  agentHail.appendEvent({
    executionId,
    event,
    idempotencyKey: stableKey(
      'execution-event',
      executionId,
      phase,
      String(durable.attempt_number),
    ),
  });
}

function validateProspect(prospect) {
  for (const field of [
    'prospect_id',
    'name',
    'company',
    'email',
    'research_summary',
    'qualification_reason',
    'campaign_id',
    'agent_run_id',
    'step_id',
  ]) {
    if (typeof prospect?.[field] !== 'string' || !prospect[field]) {
      throw new MockServiceError(
        'invalid_prospect',
        `Prospect field "${field}" is required.`,
      );
    }
  }
  if (!prospect.email.toLowerCase().endsWith('.invalid')) {
    throw new MockServiceError(
      'real_recipient_blocked',
      'Only .invalid sample recipients are allowed.',
      403,
    );
  }
}

function validateDurableEnvelope(durable) {
  for (const field of [
    'proposal_id',
    'proposal_version',
    'payload_hash',
    'expiration_time',
    'agent_run_id',
    'resume_reference',
    'requester_token',
    'status_url',
    'receipt_url',
    'frozen_action',
    'execution_mutation_key',
    'attempt_number',
  ]) {
    if (durable?.[field] === undefined || durable[field] === null || durable[field] === '') {
      throw new MockServiceError(
        'invalid_resume_envelope',
        `Durable resume field "${field}" is required.`,
      );
    }
  }
}

function eventRecord(eventType, occurredAt, action, attemptNumber = 1) {
  return {
    event_type: eventType,
    occurred_at: occurredAt,
    agent_run_id: action.agent_run_id,
    step_id: action.step_id,
    attempt_number: attemptNumber,
    idempotency_key: action.idempotency_key,
  };
}

function stableKey(prefix, ...parts) {
  return `${prefix}-${fingerprint(parts).slice(0, 48)}`;
}

function bindingError(binding) {
  return new MockServiceError(
    'approval_binding_failed',
    `The approval receipt failed the "${binding}" binding check.`,
    409,
    { binding },
  );
}

function stableProviderReceipt(receipt) {
  const stable = clone(receipt);
  if (stable && typeof stable === 'object') delete stable.replayed;
  return stable;
}

function result(status, executionAttempted, executionConfirmed, auditEvents) {
  return {
    status,
    authorized: status !== 'waiting_for_human_decision' && status !== 'rejected',
    execution_attempted: executionAttempted,
    execution_confirmed: executionConfirmed,
    audit_events: auditEvents,
  };
}
