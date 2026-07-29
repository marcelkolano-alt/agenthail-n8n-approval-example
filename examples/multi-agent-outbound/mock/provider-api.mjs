import {
  MockServiceError,
  canonicalJson,
  clone,
  fingerprint,
} from './canonical-json.mjs';

export const PROVIDER_MODES = new Set([
  'success',
  'hard_failure',
  'timeout_before_send',
  'timeout_after_send',
  'unknown_outcome',
]);

export class MockOutboundProvider {
  constructor({ snapshot, now = () => new Date().toISOString(), onChange = () => {} } = {}) {
    this.now = now;
    this.onChange = onChange;
    this.records = new Map(Object.entries(snapshot?.records ?? {}));
    this.requestCount = snapshot?.request_count ?? 0;
    this.actionCount = snapshot?.action_count ?? 0;
  }

  send({ action, mode = 'success', controlledRetry = false }) {
    validateAction(action);
    if (!PROVIDER_MODES.has(mode)) {
      throw new MockServiceError(
        'unsupported_provider_mode',
        `Unsupported provider mode "${mode}".`,
        400,
        { supported_modes: [...PROVIDER_MODES] },
      );
    }

    this.requestCount += 1;
    const key = action.idempotency_key;
    const actionFingerprint = fingerprint(action);
    const existing = this.records.get(key);

    if (existing && existing.action_fingerprint !== actionFingerprint) {
      this.onChange();
      throw new MockServiceError(
        'idempotency_conflict',
        'The idempotency key is already bound to a different frozen action.',
        409,
        {
          idempotency_key: key,
          original_action_fingerprint: existing.action_fingerprint,
          supplied_action_fingerprint: actionFingerprint,
        },
      );
    }

    if (controlledRetry) {
      if (!existing || existing.provider_status !== 'confirmed_not_sent') {
        this.onChange();
        throw new MockServiceError(
          'controlled_retry_not_allowed',
          'A controlled retry requires an existing result reconciled as confirmed not sent.',
          409,
          {
            idempotency_key: key,
            provider_status: existing?.provider_status ?? 'missing',
          },
        );
      }
      if ((existing.controlled_retry_count ?? 0) >= 1) {
        this.onChange();
        throw new MockServiceError(
          'controlled_retry_already_used',
          'The single controlled retry for this idempotency key was already consumed.',
          409,
          { idempotency_key: key },
        );
      }
      existing.controlled_retry_count = (existing.controlled_retry_count ?? 0) + 1;
      return this.#applyMode(existing, action, mode);
    }

    if (existing) {
      this.onChange();
      return replay(existing);
    }

    const record = {
      idempotency_key: key,
      action_fingerprint: actionFingerprint,
      canonical_action: canonicalJson(action),
      provider_message_id: `mock-msg-${fingerprint(key).slice(0, 16)}`,
      first_attempted_at: this.now(),
      controlled_retry_count: 0,
    };
    this.records.set(key, record);
    return this.#applyMode(record, action, mode);
  }

  reconcile(idempotencyKey) {
    const record = this.records.get(idempotencyKey);
    if (!record) {
      return {
        idempotency_key: idempotencyKey,
        provider_status: 'unknown',
        reason: 'No provider record exists; absence is not treated as permission to retry.',
      };
    }

    return {
      idempotency_key: idempotencyKey,
      provider_status: record.provider_status,
      provider_message_id:
        record.provider_status === 'confirmed_sent' ? record.provider_message_id : undefined,
      sent_at: record.sent_at,
      error: record.error,
      action_fingerprint: record.action_fingerprint,
      canonical_action: record.canonical_action,
      controlled_retry_count: record.controlled_retry_count ?? 0,
      terminal_response:
        (record.controlled_retry_count ?? 0) > 0 ? clone(record.response) : undefined,
    };
  }

  snapshot() {
    return {
      request_count: this.requestCount,
      action_count: this.actionCount,
      records: Object.fromEntries(
        [...this.records.entries()].map(([key, value]) => [key, clone(value)]),
      ),
    };
  }

  #applyMode(record, action, mode) {
    record.mode = mode;
    record.last_attempted_at = this.now();

    if (mode === 'success') {
      if (record.provider_status !== 'confirmed_sent') {
        this.actionCount += 1;
      }
      record.provider_status = 'confirmed_sent';
      record.sent_at ??= this.now();
      record.response = {
        outcome: 'confirmed',
        confirmed: true,
        provider_message_id: record.provider_message_id,
        sent_at: record.sent_at,
        idempotency_key: action.idempotency_key,
      };
    } else if (mode === 'hard_failure') {
      record.provider_status = 'failed';
      record.error = {
        code: 'mock_provider_rejected',
        message: 'The deterministic mock provider rejected the request.',
      };
      record.response = {
        outcome: 'failed',
        confirmed: false,
        idempotency_key: action.idempotency_key,
        error: record.error,
      };
    } else if (mode === 'timeout_before_send') {
      record.provider_status = 'confirmed_not_sent';
      record.response = {
        outcome: 'unknown',
        confirmed: false,
        idempotency_key: action.idempotency_key,
        error: {
          code: 'mock_timeout_before_send',
          message: 'The simulated transport timed out before the action was processed.',
        },
      };
    } else if (mode === 'timeout_after_send') {
      if (record.provider_status !== 'confirmed_sent') {
        this.actionCount += 1;
      }
      record.provider_status = 'confirmed_sent';
      record.sent_at ??= this.now();
      record.response = {
        outcome: 'unknown',
        confirmed: false,
        idempotency_key: action.idempotency_key,
        error: {
          code: 'mock_timeout_after_send',
          message: 'The action was processed, but the simulated response timed out.',
        },
      };
    } else {
      record.provider_status = 'unknown';
      record.response = {
        outcome: 'unknown',
        confirmed: false,
        idempotency_key: action.idempotency_key,
        error: {
          code: 'mock_unknown_outcome',
          message: 'The mock provider cannot determine whether processing occurred.',
        },
      };
    }

    record.response.provider_attempt_number =
      (record.controlled_retry_count ?? 0) > 0 ? 2 : 1;
    record.response.controlled_retry = (record.controlled_retry_count ?? 0) > 0;
    record.initial_response ??= clone(record.response);
    this.onChange();
    return clone(record.response);
  }
}

function replay(record) {
  return {
    ...clone(record.initial_response ?? record.response),
    replayed: true,
  };
}

function validateAction(action) {
  if (!action || typeof action !== 'object') {
    throw new MockServiceError('invalid_action', 'A frozen action object is required.');
  }

  const requiredStrings = [
    'provider',
    'action_type',
    'recipient',
    'subject',
    'message_body',
    'prospect_id',
    'campaign_id',
    'agent_run_id',
    'step_id',
    'idempotency_key',
    'execution_idempotency_key',
  ];
  for (const field of requiredStrings) {
    if (typeof action[field] !== 'string' || !action[field]) {
      throw new MockServiceError(
        'invalid_action',
        `Frozen action field "${field}" must be a non-empty string.`,
      );
    }
  }

  if (action.provider !== 'mock-outbound-provider') {
    throw new MockServiceError(
      'real_provider_blocked',
      'Only the mock-outbound-provider is accepted.',
      403,
    );
  }

  if (!action.recipient.toLowerCase().endsWith('.invalid')) {
    throw new MockServiceError(
      'real_recipient_blocked',
      'The local provider accepts only RFC-reserved .invalid recipients.',
      403,
    );
  }
}
