'use strict';

/**
 * In-memory error ring buffer (last 50) + JSON stdout logging.
 * Never log secret values: only method, path, status and a short message.
 */

const MAX_ERRORS = 50;

// Query parameters whose values must never appear in a log line.
const SENSITIVE_PARAMS = ['hub.verify_token', 'verify_token', 'token', 'secret', 'key', 'api_key', 'apikey', 'password', 'code'];

/** Strip sensitive query-param values from a path before logging/storing it. */
function sanitizePath(rawPath) {
  const path = String(rawPath || '');
  const q = path.indexOf('?');
  if (q === -1) return path.slice(0, 256);
  const base = path.slice(0, q);
  const params = new URLSearchParams(path.slice(q + 1));
  for (const name of [...params.keys()]) {
    if (SENSITIVE_PARAMS.includes(name.toLowerCase())) params.set(name, '***');
  }
  return (base + '?' + params.toString()).slice(0, 256);
}

class ErrorBuffer {
  constructor(max = MAX_ERRORS) {
    this.max = max;
    this.items = [];
  }

  push(entry) {
    const safe = {
      method: String(entry.method || '').slice(0, 16),
      path: sanitizePath(entry.path || ''),
      status: Number(entry.status) || 500,
      message: String(entry.message || 'error').slice(0, 256),
      timestamp: new Date().toISOString(),
    };
    this.items.push(safe);
    if (this.items.length > this.max) {
      this.items.splice(0, this.items.length - this.max);
    }
    // JSON log line to stdout — safe fields only.
    console.log(JSON.stringify({ level: 'error', ...safe }));
    return safe;
  }

  list() {
    return this.items.slice();
  }

  clear() {
    this.items = [];
  }
}

module.exports = { ErrorBuffer, MAX_ERRORS, sanitizePath };
