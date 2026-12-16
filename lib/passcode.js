const crypto = require('crypto');

const PASSCODE_SCHEME = 'pbkdf2_sha256';
const PASSCODE_ITERATIONS = 260000;
const PASSCODE_SALT_BYTES = 16;
const PASSCODE_DKLEN = 32;
const SENSITIVE_FIELDS = new Set(['passcode', 'password', 'secret']);

function isHashedPasscode(value) {
  if (typeof value !== 'string') return false;
  const parts = value.split('$');
  return parts.length === 4 && parts[0] === PASSCODE_SCHEME && /^\d+$/.test(parts[1]);
}

function hashPasscode(passcode, iterations = PASSCODE_ITERATIONS) {
  const raw = String(passcode ?? '');
  if (!raw) throw new Error('Passcode must not be empty');
  if (isHashedPasscode(raw)) return raw;
  const salt = crypto.randomBytes(PASSCODE_SALT_BYTES);
  const derived = crypto.pbkdf2Sync(raw, salt, iterations, PASSCODE_DKLEN, 'sha256');
  return `${PASSCODE_SCHEME}$${iterations}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

function timingSafeStringEqual(left, right) {
  const leftBuf = Buffer.from(String(left), 'utf8');
  const rightBuf = Buffer.from(String(right), 'utf8');
  if (leftBuf.length !== rightBuf.length) {
    // Compare against itself to keep execution path uniform, then return false
    crypto.timingSafeEqual(leftBuf, leftBuf);
    return false;
  }
  return crypto.timingSafeEqual(leftBuf, rightBuf);
}

function verifyPasscode(passcode, storedValue) {
  if (passcode === undefined || passcode === null || storedValue === undefined || storedValue === null) {
    return { valid: false, needsUpgrade: false };
  }
  const candidate = String(passcode);
  const stored = String(storedValue);
  if (!candidate || !stored) {
    return { valid: false, needsUpgrade: false };
  }

  if (isHashedPasscode(stored)) {
    try {
      const [, iterStr, saltB64, expectedB64] = stored.split('$');
      const iterations = Number(iterStr);
      if (!Number.isInteger(iterations) || iterations < 10000 || iterations > 2000000) {
        return { valid: false, needsUpgrade: false };
      }
      const salt = Buffer.from(saltB64, 'base64');
      const expected = Buffer.from(expectedB64, 'base64');
      const derived = crypto.pbkdf2Sync(candidate, salt, iterations, expected.length, 'sha256');
      if (derived.length !== expected.length) {
        return { valid: false, needsUpgrade: false };
      }
      const valid = crypto.timingSafeEqual(derived, expected);
      return { valid, needsUpgrade: Boolean(valid && iterations < PASSCODE_ITERATIONS) };
    } catch {
      return { valid: false, needsUpgrade: false };
    }
  }

  const valid = timingSafeStringEqual(candidate, stored);
  return { valid, needsUpgrade: valid };
}

function stripSensitiveStaffFields(staff) {
  if (!staff || typeof staff !== 'object') return staff;
  const sanitized = {};
  for (const [key, value] of Object.entries(staff)) {
    if (!SENSITIVE_FIELDS.has(key)) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

module.exports = {
  PASSCODE_SCHEME,
  PASSCODE_ITERATIONS,
  isHashedPasscode,
  hashPasscode,
  verifyPasscode,
  stripSensitiveStaffFields,
};
