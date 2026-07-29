import { createHash } from 'node:crypto';

export class MockServiceError extends Error {
  constructor(code, message, status = 400, details = {}) {
    super(message);
    this.name = 'MockServiceError';
    this.code = code;
    this.status = status;
    this.details = details;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        details: this.details,
      },
    };
  }
}

export function canonicalJson(value) {
  return JSON.stringify(normalize(value));
}

export function fingerprint(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalize(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new MockServiceError('non_canonical_value', 'Numbers must be finite.');
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(normalize);
  }

  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => {
          if (value[key] === undefined) {
            throw new MockServiceError(
              'non_canonical_value',
              `Undefined is not allowed at key "${key}".`,
            );
          }
          return [key, normalize(value[key])];
        }),
    );
  }

  throw new MockServiceError(
    'non_canonical_value',
    `Unsupported value type: ${typeof value}.`,
  );
}
