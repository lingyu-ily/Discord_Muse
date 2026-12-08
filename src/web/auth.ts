import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export const SESSION_COOKIE_NAME = 'muse_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface AuthConfig {
  adminPassword: string;
  apiToken: string;
  sessionSecret: string;
}

export type WebSession =
  | {
      scope: 'admin';
      actorId: 'web-admin';
      actorName: 'Web Admin';
      exp: number;
    }
  | {
      scope: 'guild';
      guildId: string;
      actorId: string;
      actorName: string;
      exp: number;
    };

export interface GuildAccessTokenInput {
  guildId: string;
  userId: string;
  username: string;
  expiresAt: number;
}

export interface VerifiedMagicAccessToken {
  guildId: string;
  userId: string;
  username: string;
  exp: number;
}

export function normalizePublicUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`;
  } catch {
    return null;
  }
}

export function safeEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function signPayload(secret: string, body: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(body)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyAndDecodePayload(
  token: string | undefined,
  secret: string,
): Record<string, unknown> | null {
  if (!token || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;

  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!safeEqual(sig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function signSessionToken(secret: string, expiresAt = Date.now() + SESSION_TTL_MS): string {
  return signPayload(secret, { sub: 'admin', exp: expiresAt });
}

export function signGuildSessionToken(secret: string, input: GuildAccessTokenInput): string {
  return signPayload(secret, {
    sub: 'guild',
    guildId: input.guildId,
    uid: input.userId,
    name: input.username,
    exp: input.expiresAt,
  });
}

export function signMagicAccessToken(secret: string, input: GuildAccessTokenInput): string {
  return signPayload(secret, {
    typ: 'magic',
    guildId: input.guildId,
    uid: input.userId,
    name: input.username,
    exp: input.expiresAt,
  });
}

export function verifyMagicAccessToken(
  token: string | undefined,
  secret: string,
): VerifiedMagicAccessToken | null {
  const parsed = verifyAndDecodePayload(token, secret);
  if (!parsed) return null;
  if (
    parsed.typ !== 'magic' ||
    typeof parsed.guildId !== 'string' ||
    !parsed.guildId ||
    typeof parsed.uid !== 'string' ||
    !parsed.uid ||
    typeof parsed.name !== 'string' ||
    !parsed.name ||
    typeof parsed.exp !== 'number' ||
    parsed.exp <= Date.now()
  ) {
    return null;
  }
  return {
    guildId: parsed.guildId,
    userId: parsed.uid,
    username: parsed.name,
    exp: parsed.exp,
  };
}

export function parseSessionToken(token: string | undefined, secret: string): WebSession | null {
  const parsed = verifyAndDecodePayload(token, secret);
  if (!parsed) return null;
  if (typeof parsed.exp !== 'number' || parsed.exp <= Date.now()) {
    return null;
  }

  if (parsed.sub === 'admin') {
    return {
      scope: 'admin',
      actorId: 'web-admin',
      actorName: 'Web Admin',
      exp: parsed.exp,
    };
  }

  if (
    parsed.sub === 'guild' &&
    typeof parsed.guildId === 'string' &&
    parsed.guildId.length > 0 &&
    typeof parsed.uid === 'string' &&
    parsed.uid.length > 0 &&
    typeof parsed.name === 'string' &&
    parsed.name.length > 0
  ) {
    return {
      scope: 'guild',
      guildId: parsed.guildId,
      actorId: parsed.uid,
      actorName: parsed.name,
      exp: parsed.exp,
    };
  }

  return null;
}

export function verifySessionToken(token: string | undefined, secret: string): boolean {
  return parseSessionToken(token, secret) !== null;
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

export function resolveRequestSession(
  req: { cookies?: Record<string, string>; headers: Record<string, string | string[] | undefined> },
  authConfig: AuthConfig,
): WebSession | null {
  // 1. Check Bearer token (always admin scope)
  const authHeader = req.headers.authorization;
  const headerStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (headerStr && headerStr.toLowerCase().startsWith('bearer ')) {
    const token = headerStr.slice(7).trim();
    if (token && authConfig.apiToken && safeEqual(token, authConfig.apiToken)) {
      return {
        scope: 'admin',
        actorId: 'web-admin',
        actorName: 'Web Admin',
        exp: Number.MAX_SAFE_INTEGER,
      };
    }
  }

  // 2. Check signed session cookie
  const cookieToken =
    req.cookies?.[SESSION_COOKIE_NAME] ??
    parseCookieHeader(
      Array.isArray(req.headers.cookie) ? req.headers.cookie[0] : req.headers.cookie,
    )[SESSION_COOKIE_NAME];

  return parseSessionToken(cookieToken, authConfig.sessionSecret);
}

export function isRequestAuthorized(
  req: { cookies?: Record<string, string>; headers: Record<string, string | string[] | undefined> },
  authConfig: AuthConfig,
): boolean {
  return resolveRequestSession(req, authConfig) !== null;
}

export function getWebSession(res: Response): WebSession | null {
  return (res.locals.webSession as WebSession | undefined) ?? null;
}

export function createRequireAuthMiddleware(authConfig: AuthConfig) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const session = resolveRequestSession(req, authConfig);
    if (session) {
      res.locals.webSession = session;
      next();
      return;
    }
    res.status(401).json({ error: '未授權，請先登入管理員密碼或提供有效的 API Token。' });
  };
}

export function requireAdminMiddleware(_req: Request, res: Response, next: NextFunction): void {
  const session = getWebSession(res);
  if (session?.scope === 'admin') {
    next();
    return;
  }
  res.status(403).json({ error: '此功能僅限管理員帳號存取。' });
}

export function requireGuildAccessMiddleware(req: Request, res: Response, next: NextFunction): void {
  const session = getWebSession(res);
  if (!session) {
    res.status(401).json({ error: '未授權，請先登入。' });
    return;
  }
  if (session.scope === 'admin' || session.guildId === req.params.guildId) {
    next();
    return;
  }
  res.status(403).json({ error: '無權限存取此伺服器的資料。' });
}
