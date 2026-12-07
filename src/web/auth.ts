import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export const SESSION_COOKIE_NAME = 'muse_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface AuthConfig {
  adminPassword: string;
  apiToken: string;
  sessionSecret: string;
}

export function safeEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function signSessionToken(secret: string, expiresAt = Date.now() + SESSION_TTL_MS): string {
  const payload = Buffer.from(JSON.stringify({ sub: 'admin', exp: expiresAt })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionToken(token: string | undefined, secret: string): boolean {
  if (!token || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;

  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!safeEqual(sig, expectedSig)) return false;

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      sub?: string;
      exp?: number;
    };
    return parsed.sub === 'admin' && typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    result[key] = val;
  }
  return result;
}

export function isRequestAuthorized(
  req: { cookies?: Record<string, string>; headers: Record<string, string | string[] | undefined> },
  authConfig: AuthConfig,
): boolean {
  // 1. Check Bearer token
  const authHeader = req.headers.authorization;
  const headerStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (headerStr && headerStr.toLowerCase().startsWith('bearer ')) {
    const token = headerStr.slice(7).trim();
    if (token && authConfig.apiToken && safeEqual(token, authConfig.apiToken)) {
      return true;
    }
  }

  // 2. Check signed session cookie
  const cookieToken =
    req.cookies?.[SESSION_COOKIE_NAME] ??
    parseCookieHeader(
      Array.isArray(req.headers.cookie) ? req.headers.cookie[0] : req.headers.cookie,
    )[SESSION_COOKIE_NAME];

  return verifySessionToken(cookieToken, authConfig.sessionSecret);
}

export function createRequireAuthMiddleware(authConfig: AuthConfig) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (isRequestAuthorized(req, authConfig)) {
      next();
      return;
    }
    res.status(401).json({ error: '未授權，請先登入管理員密碼或提供有效的 API Token。' });
  };
}
