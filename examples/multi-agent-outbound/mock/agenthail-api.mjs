import {
  MockServiceError,
  canonicalJson,
  clone,
  fingerprint,
} from './canonical-json.mjs';

const DOCUMENTED_EVENT_TYPES = new Set([
  'execution_started',
  'execution_unknown',
  'execution_reconciled',
]);

export class MockAgentHailApi {
  constructor({ snapshot, now = () => new Date().toISOString(), onChange = () => {} } = {}) {
    this.now = now;
    this.onChange = onChange;
    this.proposals = new Map(Object.entries(snapshot?.proposals ?? {}));
    this.proposalMutations = new Map(Object.entries(snapshot?.proposal_mutations ?? {}));
    this.decisionMutations = new Map(Object.entries(snapshot?.decision_mutations ?? {}));
    this.executions = new Map(Object.entries(snapshot?.executions ?? {}));
    this.executionMutations = new Map(Object.entries(snapshot?.execution_mutations ?? {}));
    this.eventMutations = new Map(Object.entries(snapshot?.event_mutations ?? {}));
    this.nextProposal = snapshot?.next_proposal ?? 1;
    this.nextExecution = snapshot?.next_execution ?? 1;
  }

  createProposal({ proposal, idempotencyKey, baseUrl = 'http://127.0.0.1:4010' }) {
    validateMutationKey(idempotencyKey);
    validateProposal(proposal);
    const commandFingerprint = fingerprint(proposal);
    const priorMutation = this.proposalMutations.get(idempotencyKey);

    if (priorMutation) {
      if (priorMutation.command_fingerprint !== commandFingerprint) {
        throw idempotencyConflict(idempotencyKey);
      }
      return clone(priorMutation.response);
    }

    const proposalId = `req_mock_${String(this.nextProposal).padStart(6, '0')}`;
    this.nextProposal += 1;
    const payloadHash = fingerprint(proposal);
    const requesterToken = `ahr_mock_${fingerprint(`${proposalId}:requester`).slice(0, 32)}`;
    const resumeReference = `ahrsm_mock_${fingerprint(`${proposalId}:resume`).slice(0, 32)}`;
    const normalizedBaseUrl = baseUrl.replace(/\/$/, '');
    const response = {
      proposal_id: proposalId,
      state: 'proposed',
      version: 1,
      proposal_version: 1,
      payload_hash: payloadHash,
      resume_reference: resumeReference,
      requester_token: requesterToken,
      status_url: `${normalizedBaseUrl}/api/v1/proposals/${proposalId}`,
      receipt_url: `${normalizedBaseUrl}/api/v1/proposals/${proposalId}/receipt`,
    };

    this.proposals.set(proposalId, {
      proposal_id: proposalId,
      state: 'proposed',
      proposal_version: 1,
      payload_hash: payloadHash,
      resume_reference: resumeReference,
      requester_token: requesterToken,
      proposal: clone(proposal),
      created_at: this.now(),
      decision: null,
    });
    this.proposalMutations.set(idempotencyKey, {
      command_fingerprint: commandFingerprint,
      response: clone(response),
    });
    this.onChange();
    return response;
  }

  getProposal({ proposalId, requesterToken }) {
    const record = this.#authorizedProposal(proposalId, requesterToken);
    return {
      proposal_id: record.proposal_id,
      state: record.state,
      version: record.proposal_version,
      proposal_version: record.proposal_version,
      payload_hash: record.payload_hash,
      resume_reference: record.resume_reference,
      expires_at: record.proposal.expires_at,
      proposal: clone(record.proposal),
    };
  }

  decide({ proposalId, decision, expectedVersion, message, idempotencyKey }) {
    validateMutationKey(idempotencyKey);
    if (!['approved', 'rejected'].includes(decision)) {
      throw new MockServiceError(
        'invalid_decision',
        'Decision must be "approved" or "rejected".',
      );
    }

    const record = this.#proposal(proposalId);
    const command = { proposalId, decision, expectedVersion, message: message ?? '' };
    const commandFingerprint = fingerprint(command);
    const priorMutation = this.decisionMutations.get(idempotencyKey);
    if (priorMutation) {
      if (priorMutation.command_fingerprint !== commandFingerprint) {
        throw idempotencyConflict(idempotencyKey);
      }
      return clone(priorMutation.response);
    }

    if (isExpired(record.proposal.expires_at, this.now())) {
      throw new MockServiceError(
        'proposal_expired',
        'The proposal expired before a decision was recorded.',
        409,
      );
    }
    if (expectedVersion !== record.proposal_version) {
      throw new MockServiceError(
        'proposal_version_conflict',
        'The expected proposal version does not match.',
        409,
        { expected: record.proposal_version, supplied: expectedVersion },
      );
    }
    if (record.state !== 'proposed') {
      throw new MockServiceError(
        'proposal_already_decided',
        'The proposal already has a terminal decision.',
        409,
      );
    }

    record.state = decision;
    record.decision = {
      decision,
      message: message ?? '',
      decided_at: this.now(),
    };
    const response = {
      proposal_id: proposalId,
      state: decision,
      proposal_version: record.proposal_version,
    };
    this.decisionMutations.set(idempotencyKey, {
      command_fingerprint: commandFingerprint,
      response: clone(response),
    });
    this.onChange();
    return response;
  }

  getReceipt({ proposalId, requesterToken }) {
    const record = this.#authorizedProposal(proposalId, requesterToken);
    if (!record.decision) {
      throw new MockServiceError(
        'proposal_not_decided',
        'No authorization receipt exists while the proposal is pending.',
        409,
      );
    }
    return {
      authorization_receipt: {
        decision: record.decision.decision,
        proposal_id: record.proposal_id,
        proposal_payload_hash: record.payload_hash,
        proposal_version: record.proposal_version,
        resume_reference: record.resume_reference,
        decided_at: record.decision.decided_at,
      },
    };
  }

  createExecution({ proposalId, body, idempotencyKey }) {
    validateMutationKey(idempotencyKey);
    validateExecution(body);
    const commandFingerprint = fingerprint({ proposalId, body });
    const priorMutation = this.executionMutations.get(idempotencyKey);
    if (priorMutation) {
      if (priorMutation.command_fingerprint !== commandFingerprint) {
        throw idempotencyConflict(idempotencyKey);
      }
      return { ...clone(priorMutation.response), replayed: true };
    }

    const proposal = this.#proposal(proposalId);
    if (proposal.state !== 'approved') {
      throw new MockServiceError(
        'proposal_not_approved',
        'An execution can be created only for an approved proposal.',
        409,
      );
    }
    if (isExpired(proposal.proposal.expires_at, this.now())) {
      throw new MockServiceError(
        'proposal_expired',
        'The proposal expired before execution began.',
        409,
      );
    }
    if (body.proposal_payload_hash !== proposal.payload_hash) {
      throw new MockServiceError(
        'proposal_payload_mismatch',
        'The execution payload hash does not match the approved proposal.',
        409,
      );
    }

    const executionId = `exe_mock_${String(this.nextExecution).padStart(6, '0')}`;
    this.nextExecution += 1;
    const execution = {
      execution_id: executionId,
      proposal_id: proposalId,
      agent_run_id: proposal.proposal.agent_run_id,
      proposal_payload_hash: body.proposal_payload_hash,
      attempt_number: body.attempt_number,
      provider: body.provider,
      provider_operation_id: body.provider_operation_id,
      created_at: this.now(),
      events: [],
    };
    const response = {
      execution_id: executionId,
      proposal_id: proposalId,
      state: 'running',
    };
    this.executions.set(executionId, execution);
    this.executionMutations.set(idempotencyKey, {
      command_fingerprint: commandFingerprint,
      response: clone(response),
    });
    this.onChange();
    return response;
  }

  appendEvent({ executionId, event, idempotencyKey }) {
    validateMutationKey(idempotencyKey);
    validateEvent(event);
    const commandFingerprint = fingerprint({ executionId, event });
    const priorMutation = this.eventMutations.get(idempotencyKey);
    if (priorMutation) {
      if (priorMutation.command_fingerprint !== commandFingerprint) {
        throw idempotencyConflict(idempotencyKey);
      }
      return { ...clone(priorMutation.response), replayed: true };
    }

    const execution = this.executions.get(executionId);
    if (!execution) {
      throw new MockServiceError('execution_not_found', 'Execution not found.', 404);
    }
    const storedEvent = {
      event_id: `evt_mock_${fingerprint(idempotencyKey).slice(0, 20)}`,
      ...clone(event),
    };
    execution.events.push(storedEvent);
    const response = {
      execution_id: executionId,
      event_id: storedEvent.event_id,
      event_type: event.event_type,
    };
    this.eventMutations.set(idempotencyKey, {
      command_fingerprint: commandFingerprint,
      response: clone(response),
    });
    this.onChange();
    return response;
  }

  getExecution(executionId) {
    const execution = this.executions.get(executionId);
    if (!execution) {
      throw new MockServiceError('execution_not_found', 'Execution not found.', 404);
    }
    return clone(execution);
  }

  getAgentRun(agentRunId) {
    return {
      agent_run_id: agentRunId,
      executions: [...this.executions.values()]
        .filter((execution) => execution.agent_run_id === agentRunId)
        .map(clone),
    };
  }

  snapshot() {
    return {
      next_proposal: this.nextProposal,
      next_execution: this.nextExecution,
      proposals: mapSnapshot(this.proposals),
      proposal_mutations: mapSnapshot(this.proposalMutations),
      decision_mutations: mapSnapshot(this.decisionMutations),
      executions: mapSnapshot(this.executions),
      execution_mutations: mapSnapshot(this.executionMutations),
      event_mutations: mapSnapshot(this.eventMutations),
    };
  }

  #proposal(proposalId) {
    const record = this.proposals.get(proposalId);
    if (!record) {
      throw new MockServiceError('proposal_not_found', 'Proposal not found.', 404);
    }
    return record;
  }

  #authorizedProposal(proposalId, requesterToken) {
    const record = this.#proposal(proposalId);
    if (!requesterToken || requesterToken !== record.requester_token) {
      throw new MockServiceError(
        'invalid_requester_token',
        'The X-AgentHail-Request-Token is missing or invalid.',
        401,
      );
    }
    return record;
  }
}

function validateProposal(proposal) {
  const required = [
    'agent_run_id',
    'tool',
    'action_type',
    'arguments',
    'target',
    'summary',
    'policy',
    'expires_at',
  ];
  for (const field of required) {
    if (proposal?.[field] === undefined || proposal[field] === null) {
      throw new MockServiceError(
        'invalid_proposal',
        `Proposal field "${field}" is required by this mock contract.`,
      );
    }
  }
  if (Number.isNaN(Date.parse(proposal.expires_at))) {
    throw new MockServiceError('invalid_proposal', 'expires_at must be an ISO timestamp.');
  }
  canonicalJson(proposal);
}

function validateExecution(body) {
  for (const field of [
    'proposal_payload_hash',
    'attempt_number',
    'provider',
    'provider_operation_id',
  ]) {
    if (body?.[field] === undefined || body[field] === null || body[field] === '') {
      throw new MockServiceError(
        'invalid_execution',
        `Execution field "${field}" is required.`,
      );
    }
  }
}

function validateEvent(event) {
  if (!DOCUMENTED_EVENT_TYPES.has(event?.event_type)) {
    throw new MockServiceError(
      'undocumented_event_type',
      'The mock accepts only event types shown in the public AgentHail quickstart.',
      400,
      { allowed: [...DOCUMENTED_EVENT_TYPES] },
    );
  }
  for (const field of [
    'occurred_at',
    'reported_by',
    'attempt_number',
    'provider',
    'provider_operation_id',
    'evidence',
  ]) {
    if (event?.[field] === undefined || event[field] === null) {
      throw new MockServiceError(
        'invalid_event',
        `Event field "${field}" is required by this example.`,
      );
    }
  }
}

function validateMutationKey(value) {
  if (typeof value !== 'string' || value.length < 32 || value.length > 128) {
    throw new MockServiceError(
      'invalid_idempotency_key',
      'Idempotency-Key must be a private 32-128 character string.',
    );
  }
}

function idempotencyConflict(idempotencyKey) {
  return new MockServiceError(
    'idempotency_conflict',
    'The idempotency key is already bound to a different command.',
    409,
    { idempotency_key: idempotencyKey },
  );
}

function isExpired(expiresAt, now) {
  return Date.parse(expiresAt) <= Date.parse(now);
}

function mapSnapshot(map) {
  return Object.fromEntries([...map.entries()].map(([key, value]) => [key, clone(value)]));
}
