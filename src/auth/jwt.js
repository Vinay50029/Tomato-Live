import crypto from 'node:crypto';
import { AppError } from '../errors.js';

function base64UrlEncode(input) {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64url');
}

function base64UrlDecode(input) {
  return Buffer.from(input, 'base64url');
}

export function signJwt(payload, secret, expiresInSeconds = 86400 * 7) {
  const now = Math.floor(Date.now() / 1000);
  const fullPayload = {
    sub: payload.sub,
    role: payload.role,
    iat: now,
    exp: now + expiresInSeconds,
  };
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadB64 = base64UrlEncode(JSON.stringify(fullPayload));
  const data = `${headerB64}.${payloadB64}`;
  const signature = crypto.createHmac('sha256', secret).update(data).digest();
  const sigB64 = base64UrlEncode(signature);
  return `${data}.${sigB64}`;
}

export function verifyJwt(token, secret) {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new AppError(401, 'INVALID_TOKEN', 'Malformed JWT token');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const data = `${headerB64}.${payloadB64}`;
  const expectedSig = crypto.createHmac('sha256', secret).update(data).digest();

  let providedSig;
  try {
    providedSig = base64UrlDecode(sigB64);
  } catch {
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid JWT signature encoding');
  }

  if (
    providedSig.length !== expectedSig.length ||
    !crypto.timingSafeEqual(providedSig, expectedSig)
  ) {
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid JWT signature');
  }

  let parsed;
  try {
    const header = JSON.parse(base64UrlDecode(headerB64).toString('utf8'));
    if (header.alg !== 'HS256') {
      throw new Error('Unsupported alg');
    }
    parsed = JSON.parse(base64UrlDecode(payloadB64).toString('utf8'));
  } catch {
    throw new AppError(401, 'INVALID_TOKEN', 'Malformed JWT payload');
  }

  const now = Math.floor(Date.now() / 1000);
  if (typeof parsed.exp !== 'number' || parsed.exp < now) {
    throw new AppError(401, 'TOKEN_EXPIRED', 'JWT token has expired');
  }
  if (!parsed.sub || !parsed.role) {
    throw new AppError(401, 'INVALID_TOKEN', 'JWT missing required claims');
  }
  return parsed;
}
