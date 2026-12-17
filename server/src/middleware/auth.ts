import type { NextFunction, Request, Response } from 'express';
import { one, systemTx } from '../db/pool';
import { sha256 } from '../lib/crypto';
import { defaultPermissions, hasPermission, PLATFORM_ROLES, type Role } from '../core/permissions';
import { forbidden, unauthorized } from '../http/errors';

export interface AuthContext {
  sessionId: string;
  userId: string;
  companyId: string | null;
  companyName: string | null;
  email: string;
  fullName: string;
  role: Role;
  isPlatform: boolean;
  permissions: Set<string>;
  employeeId: string | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export function extractToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (header && header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim() || null;
  }
  const cookie = req.cookies?.['oneos_session'];
  return typeof cookie === 'string' && cookie.length > 0 ? cookie : null;
}

/** Resolve the current session from the bearer token or session cookie. */
export async function loadAuthContext(req: Request): Promise<AuthContext | null> {
  const token = extractToken(req);
  if (!token) return null;
  const tokenHash = sha256(token);
  const ctx = await systemTx(async (c) => {
    const row = await one<{
      session_id: string;
      user_id: string;
      company_id: string | null;
      email: string;
      full_name: string;
      role: Role;
      status: string;
      company_name: string | null;
      employee_id: string | null;
    }>(
      c,
      `SELECT s.id AS session_id, u.id AS user_id, u.company_id, u.email, u.full_name, u.role, u.status,
              co.name AS company_name,
              (SELECT e.id FROM employees e WHERE e.user_id = u.id AND e.company_id = u.company_id LIMIT 1) AS employee_id
         FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         LEFT JOIN companies co ON co.id = u.company_id
        WHERE s.token_hash = $1
          AND s.revoked_at IS NULL
          AND s.expires_at > now()`,
      [tokenHash],
    );
    if (!row) return null;
    if (row.status !== 'active') return null;

    let perms: Set<string>;
    if (row.company_id) {
      const rows = await c.query<{ permission: string }>(
        'SELECT permission FROM role_permissions WHERE company_id = $1 AND role = $2 AND allowed = true',
        [row.company_id, row.role],
      );
      perms = rows.rowCount ? new Set(rows.rows.map((r) => r.permission)) : new Set(defaultPermissions(row.role));
    } else {
      perms = new Set(defaultPermissions(row.role));
    }
    return {
      sessionId: row.session_id,
      userId: row.user_id,
      companyId: row.company_id,
      companyName: row.company_name,
      email: row.email,
      fullName: row.full_name,
      role: row.role,
      isPlatform: PLATFORM_ROLES.includes(row.role),
      permissions: perms,
      employeeId: row.employee_id,
    } satisfies AuthContext;
  });
  return ctx;
}

/** Require an authenticated session. */
export function requireAuth() {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const ctx = req.auth ?? (await loadAuthContext(req));
      if (!ctx) {
        next(unauthorized());
        return;
      }
      req.auth = ctx;
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** Require a permission on the authenticated user's effective role permissions. */
export function requirePermission(permission: string) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const ctx = req.auth;
    if (!ctx) {
      next(unauthorized());
      return;
    }
    if (!hasPermission(ctx.permissions, permission)) {
      next(forbidden());
      return;
    }
    next();
  };
}

/** Require a tenant-scoped (non-platform-only) session. */
export function requireCompany() {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const ctx = req.auth;
    if (!ctx) {
      next(unauthorized());
      return;
    }
    if (!ctx.companyId) {
      next(forbidden('This action requires a company workspace'));
      return;
    }
    next();
  };
}

/** Require platform-level access (platform owner or super admin). */
export function requirePlatform() {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const ctx = req.auth;
    if (!ctx) {
      next(unauthorized());
      return;
    }
    if (!ctx.isPlatform || !hasPermission(ctx.permissions, 'platform:read')) {
      next(forbidden('Platform administrator access required'));
      return;
    }
    next();
  };
}
