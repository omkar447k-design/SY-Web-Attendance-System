// Password Hashing (PBKDF2-SHA256) & Multi-Layer Rate Limiting Service
// Zero hardcoded passwords or credentials stored in frontend code.

const LOCAL_RATE_LIMIT_KEY = 'sy_auth_rate_limits_v1';
const WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const PASSWORD_MAX_ATTEMPTS = 5;
const PIN_MAX_ATTEMPTS = 5;

function toHex(bytes) {
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function fromHex(hex) {
  const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return out;
}

// Pure-JS SHA-256 + HMAC-SHA256 + PBKDF2 fallback for non-HTTPS LAN origins
function sha256Bytes(data) {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);

  const len = data.length;
  const bitLen = len * 8;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let H0 = 0x6a09e667, H1 = 0xbb67ae85, H2 = 0x3c6ef372, H3 = 0xa54ff53a;
  let H4 = 0x510e527f, H5 = 0x9b05688c, H6 = 0x1f83d9ab, H7 = 0x5be0cd19;
  const W = new Uint32Array(64);
  const rotr = (n, x) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(7, W[i - 15]) ^ rotr(18, W[i - 15]) ^ (W[i - 15] >>> 3);
      const s1 = rotr(17, W[i - 2]) ^ rotr(19, W[i - 2]) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }

    let a = H0, b = H1, c = H2, d = H3, e = H4, f = H5, g = H6, h = H7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
      const ch = (e & f) ^ ((~e) & g);
      const temp1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }

    H0 = (H0 + a) >>> 0; H1 = (H1 + b) >>> 0; H2 = (H2 + c) >>> 0; H3 = (H3 + d) >>> 0;
    H4 = (H4 + e) >>> 0; H5 = (H5 + f) >>> 0; H6 = (H6 + g) >>> 0; H7 = (H7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  [H0, H1, H2, H3, H4, H5, H6, H7].forEach((val, idx) => outView.setUint32(idx * 4, val, false));
  return out;
}

function hmacSha256Sync(keyBytes, msgBytes) {
  const blockSize = 64;
  let key = keyBytes.length > blockSize ? sha256Bytes(keyBytes) : keyBytes;
  const oPad = new Uint8Array(blockSize).fill(0x5c);
  const iPad = new Uint8Array(blockSize).fill(0x36);
  for (let i = 0; i < key.length; i++) {
    oPad[i] ^= key[i];
    iPad[i] ^= key[i];
  }
  const inner = new Uint8Array(blockSize + msgBytes.length);
  inner.set(iPad);
  inner.set(msgBytes, blockSize);
  const innerHash = sha256Bytes(inner);

  const outer = new Uint8Array(blockSize + 32);
  outer.set(oPad);
  outer.set(innerHash, blockSize);
  return sha256Bytes(outer);
}

function pbkdf2Fallback(passwordBytes, saltBytes, iterations) {
  const block = new Uint8Array(saltBytes.length + 4);
  block.set(saltBytes);
  block[saltBytes.length + 3] = 1; // block index 1

  let u = hmacSha256Sync(passwordBytes, block);
  const result = new Uint8Array(u);
  for (let i = 1; i < iterations; i++) {
    u = hmacSha256Sync(passwordBytes, u);
    for (let j = 0; j < 32; j++) result[j] ^= u[j];
  }
  return result;
}

export function generateSaltHex(length = 16) {
  const bytes = new Uint8Array(length);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return toHex(bytes);
}

export async function derivePasswordHash(password, saltHex, iterations = 100000) {
  const enc = new TextEncoder();
  const pwBytes = enc.encode(String(password));
  const saltBytes = fromHex(saltHex);

  if (typeof globalThis !== 'undefined' && globalThis.crypto?.subtle) {
    const keyMaterial = await globalThis.crypto.subtle.importKey(
      'raw',
      pwBytes,
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );
    const derived = await globalThis.crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations,
        hash: 'SHA-256'
      },
      keyMaterial,
      256
    );
    return toHex(new Uint8Array(derived));
  }

  // Fallback for non-HTTPS LAN environments where crypto.subtle is unavailable
  const fallbackIterations = Math.min(iterations, 10000);
  return toHex(pbkdf2Fallback(pwBytes, saltBytes, fallbackIterations));
}

export async function createPasswordDigest(plainPassword, iterations = 100000) {
  const salt = generateSaltHex(16);
  const actualIterations =
    typeof globalThis !== 'undefined' && globalThis.crypto?.subtle ? iterations : Math.min(iterations, 10000);
  const hash = await derivePasswordHash(plainPassword, salt, actualIterations);
  return {
    passwordSalt: salt,
    passwordHash: hash,
    iterations: actualIterations,
    algorithm: 'PBKDF2-SHA256'
  };
}

export function constantTimeEqual(a, b) {
  const strA = String(a || '');
  const strB = String(b || '');
  const len = Math.max(strA.length, strB.length);
  let diff = strA.length ^ strB.length;
  for (let i = 0; i < len; i++) {
    const cA = i < strA.length ? strA.charCodeAt(i) : 0;
    const cB = i < strB.length ? strB.charCodeAt(i) : 0;
    diff |= cA ^ cB;
  }
  return diff === 0;
}

export async function verifyStoredPassword(inputPassword, record) {
  if (!record || !inputPassword) return { valid: false, needsMigration: false };

  // Preferred cryptographic hash check
  const salt = record.passwordSalt || record.salt;
  const hash = record.passwordHash || record.hash;
  if (salt && hash) {
    const iterations = Number(record.iterations) || 100000;
    const computed = await derivePasswordHash(inputPassword, salt, iterations);
    return {
      valid: constantTimeEqual(computed, hash),
      needsMigration: false
    };
  }

  // Legacy plaintext record check (supports seamless zero-downtime upgrade of older Firestore records)
  if (typeof record.password === 'string' && record.password.length > 0) {
    const matches = constantTimeEqual(String(inputPassword), record.password);
    return {
      valid: matches,
      needsMigration: matches
    };
  }

  return { valid: false, needsMigration: false };
}

export function validatePasswordStrength(password, label = 'Password') {
  const str = String(password || '');
  if (str.trim().length < 6) {
    throw new Error(`${label} must be at least 6 characters long.`);
  }
  if (/\s/.test(str)) {
    throw new Error(`${label} cannot contain spaces.`);
  }
}

// ==========================================
// PERSISTENT & SHARED RATE LIMITING ENGINE
// ==========================================
function loadLocalRateMap() {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(LOCAL_RATE_LIMIT_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {};
  }
}

function saveLocalRateMap(map) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCAL_RATE_LIMIT_KEY, JSON.stringify(map));
    }
  } catch (e) {}
}

function computeLockoutMs(attempts, isPin = false) {
  if (isPin) {
    if (attempts >= 10) return 5 * 60 * 1000; // 5 mins
    if (attempts >= PIN_MAX_ATTEMPTS) return 45 * 1000; // 45s
    return 0;
  }
  if (attempts >= 10) return 15 * 60 * 1000; // 15 mins
  if (attempts >= 7) return 5 * 60 * 1000;   // 5 mins
  if (attempts >= PASSWORD_MAX_ATTEMPTS) return 60 * 1000; // 60s
  return 0;
}

function normalizeRateEntry(entry, now = Date.now()) {
  if (!entry || typeof entry !== 'object') {
    return { attempts: 0, firstAttemptAt: now, lockedUntil: 0 };
  }
  const lockedUntil = Number(entry.lockedUntil) || 0;
  const firstAttemptAt = Number(entry.firstAttemptAt) || now;
  // Reset counters when sliding window elapsed and lock has expired
  if (now > lockedUntil && now - firstAttemptAt > WINDOW_MS) {
    return { attempts: 0, firstAttemptAt: now, lockedUntil: 0 };
  }
  return {
    attempts: Number(entry.attempts) || 0,
    firstAttemptAt,
    lockedUntil
  };
}

export function formatWaitDuration(seconds) {
  if (seconds >= 60) {
    const mins = Math.ceil(seconds / 60);
    return `${mins} min${mins > 1 ? 's' : ''}`;
  }
  return `${seconds}s`;
}

export async function assertRateLimitAllowed(scope, cloudSync = null) {
  const now = Date.now();
  const localMap = loadLocalRateMap();
  const localEntry = normalizeRateEntry(localMap[scope], now);

  let cloudEntry = { attempts: 0, firstAttemptAt: now, lockedUntil: 0 };
  if (cloudSync?.getRateLimit) {
    const fetched = await cloudSync.getRateLimit(scope);
    if (fetched) {
      cloudEntry = normalizeRateEntry(fetched, now);
    }
  }

  const effectiveLockedUntil = Math.max(localEntry.lockedUntil, cloudEntry.lockedUntil);
  if (effectiveLockedUntil > now) {
    const waitSec = Math.max(1, Math.ceil((effectiveLockedUntil - now) / 1000));
    const err = new Error(`⏳ Too many failed attempts. Please wait ${formatWaitDuration(waitSec)} before trying again.`);
    err.retryAfterSeconds = waitSec;
    err.code = 'RATE_LIMITED';
    throw err;
  }
}

export async function recordRateLimitFailure(scope, cloudSync = null, { isPin = false } = {}) {
  const now = Date.now();
  const maxAllowed = isPin ? PIN_MAX_ATTEMPTS : PASSWORD_MAX_ATTEMPTS;

  const localMap = loadLocalRateMap();
  const localEntry = normalizeRateEntry(localMap[scope], now);

  let cloudEntry = { attempts: 0, firstAttemptAt: now, lockedUntil: 0 };
  if (cloudSync?.getRateLimit) {
    const fetched = await cloudSync.getRateLimit(scope);
    if (fetched) {
      cloudEntry = normalizeRateEntry(fetched, now);
    }
  }

  const currentAttempts = Math.max(localEntry.attempts, cloudEntry.attempts);
  const nextAttempts = currentAttempts + 1;
  const firstAttemptAt = currentAttempts === 0 ? now : Math.min(localEntry.firstAttemptAt, cloudEntry.firstAttemptAt);
  const lockoutMs = computeLockoutMs(nextAttempts, isPin);
  const lockedUntil = lockoutMs > 0 ? now + lockoutMs : 0;

  const nextEntry = {
    attempts: nextAttempts,
    firstAttemptAt,
    lockedUntil,
    updatedAt: new Date(now).toISOString()
  };

  localMap[scope] = nextEntry;
  saveLocalRateMap(localMap);

  if (cloudSync?.saveRateLimit) {
    await cloudSync.saveRateLimit(scope, nextEntry);
  }

  if (lockedUntil > now) {
    const waitSec = Math.ceil(lockoutMs / 1000);
    return {
      locked: true,
      retryAfterSeconds: waitSec,
      remainingAttempts: 0
    };
  }

  return {
    locked: false,
    retryAfterSeconds: 0,
    remainingAttempts: Math.max(0, maxAllowed - nextAttempts)
  };
}

export async function clearRateLimit(scope, cloudSync = null) {
  const localMap = loadLocalRateMap();
  delete localMap[scope];
  saveLocalRateMap(localMap);

  if (cloudSync?.clearRateLimit) {
    await cloudSync.clearRateLimit(scope);
  }
}
