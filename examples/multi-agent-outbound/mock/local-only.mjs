import { MockServiceError } from './canonical-json.mjs';

const LOOPBACK_BIND_NAMES = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
]);

const LOCAL_PUBLIC_NAMES = new Set([
  ...LOOPBACK_BIND_NAMES,
  'host.docker.internal',
]);

export function assertLoopbackHost(hostname) {
  const normalized = String(hostname).replace(/^\[|\]$/g, '').toLowerCase();
  if (!LOOPBACK_BIND_NAMES.has(normalized)) {
    throw new MockServiceError(
      'loopback_required',
      `The mock service refuses to bind to non-loopback host "${hostname}".`,
      400,
    );
  }
  return normalized;
}

export function assertLocalUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new MockServiceError('invalid_local_url', 'A valid local URL is required.');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new MockServiceError(
      'invalid_local_url_scheme',
      'The local public URL must use HTTP or HTTPS.',
      400,
    );
  }
  if (!LOCAL_PUBLIC_NAMES.has(parsed.hostname.toLowerCase())) {
    throw new MockServiceError(
      'non_local_url_blocked',
      `Only loopback URLs are permitted, not "${parsed.hostname}".`,
      400,
    );
  }
  return parsed;
}
