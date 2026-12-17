import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../../config';
import { many, one, run, systemTx, tenantTx } from '../../db/pool';
import {
  generateRecoveryCodes,
  generateTotpSecret,
  hashPassword,
  otpauthUrl,
  randomToken,
  sha256,
  timingSafeEqualString,
  verifyPassword,
  verifyTotp,
} from '../../lib/crypto';
import { asyncH, badRequest, conflict, forbidden, notFound, unauthorized, validate } from '../../http/errors';
import { requireAuth } from '../../middleware/auth';
import { provisionCompany } from '../../core/provision';
import { writeAudit } from '../../lib/audit';
import type { AuthContext } from '../../middleware/auth';
import type { PoolClient } from 'pg';

export const PASSWORD_HINT = 'At least 10 characters with upper case, lower case and a number';

const passwordSchema = z
  .string()
  .min(10, PASSWORD_HINT)
  .max(200)
  .refine((v) => /[a-z]/.test(v), PASSWORD_HINT)
  .refine((v) => /[A-Z]/.test(v), PASSWORD_HINT)
  .refine((v) => /\d/.test(v), PASSWORD_HINT);

const loginSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(200),
});

const registerSchema = z.object({
  companyName: z.string().trim().min(2).max(120),
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(255),
  password: passwordSchema,
  currency: z.string().trim().length(3).optional(),
  timezone: z.string().trim().max(64).optional(),
  industry: z.string().trim().max(80).optional(),
});

const mfaVerifySchema = z.object({
  challenge: z.string().min(10),
  code: z.string().trim().min(6).max(20),
});

const clientIp = (req: { ip?: string; headers: Record<string, unknown> }): string => {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.ip || 'unknown';
};

async function createSession(
  c: PoolClient,
  user: { id: string; company_id: string | null },
  meta: { ip: string; userAgent: string | null },
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + config.sessionTtlHours * 3600 * 1000);
  await c.query(
    `INSERT INTO user_sessions (user_id, company_id, token_hash, ip, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [user.id, user.company_id, sha256(token), meta.ip, meta.userAgent, expiresAt],
  );
  await c.query('UPDATE users SET last_login_at = now(), failed_attempts = 0, locked_until = NULL WHERE id = $1', [user.id]);
  return { token, expiresAt };
}

function setSessionCookie(res: { cookie: (n: string, v: string, o: Record<string, unknown>) => unknown }, token: string, expiresAt: Date): void {
  res.cookie(config.cookieName, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    expires: expiresAt,
    path: '/',
  });
}

function signChallenge(userId: string, purpose: 'login' | 'setup'): string {
  return jwt.sign({ sub: userId, purpose, nonce: randomToken(8) }, config.sessionSecret, {
    expiresIn: `${config.mfaChallengeTtlMinutes}m`,
  });
}

function readChallenge(token: string, userId: string): { purpose: string } | null {
  try {
    const payload = jwt.verify(token, config.sessionSecret) as { sub?: string; purpose?: string };
    if (payload.sub !== userId) return null;
    return { purpose: payload.purpose || '' };
  } catch {
    return null;
  }
}

async function effectivePermissions(c: PoolClient, companyId: string | null, role: string): Promise<string[]> {
  if (!companyId) return [];
  const rows = await many<{ permission: string }>(
    c,
    'SELECT permission FROM role_permissions WHERE company_id = $1 AND role = $2 AND allowed = true',
    [companyId, role],
  );
  return rows.map((r) => r.permission);
}

export const authRouter = Router();

// ---------------------------------------------------------------------------
// Signup: creates a new tenant workspace with its owner account
// ---------------------------------------------------------------------------
authRouter.post(
  '/register',
  asyncH(async (req, res) => {
    const body = validate(registerSchema, req.body);
    const ip = clientIp(req);
    const result = await systemTx(async (c) => {
      const existing = await one(c, 'SELECT id FROM users WHERE lower(email) = lower($1)', [body.email]);
      if (existing) throw conflict('An account with this email already exists');
      const provisioned = await provisionCompany(c, {
        companyName: body.companyName,
        ownerFullName: body.fullName,
        ownerEmail: body.email,
        ownerPassword: body.password,
        currency: body.currency || 'USD',
        timezone: body.timezone || 'UTC',
        industry: body.industry || null,
      });
      const user = await one<{ id: string; company_id: string | null }>(c, 'SELECT id, company_id FROM users WHERE id = $1', [
        provisioned.ownerUserId,
      ]);
      if (!user) throw new Error('Provisioning failed');
      const session = await createSession(c, user, { ip, userAgent: req.headers['user-agent'] || null });
      await writeAudit(c, {
        companyId: provisioned.companyId,
        userId: user.id,
        userEmail: body.email.toLowerCase(),
        action: 'company.registered',
        entity: 'companies',
        entityId: provisioned.companyId,
        summary: `Company ${body.companyName} registered`,
        ip,
      });
      return { session, provisioned };
    });
    setSessionCookie(res, result.session.token, result.session.expiresAt);
    res.status(201).json({
      token: result.session.token,
      mfaRequired: false,
      company: { id: result.provisioned.companyId, name: result.provisioned.companyName },
    });
  }),
);

// ---------------------------------------------------------------------------
// Login (with MFA challenge when enabled)
// ---------------------------------------------------------------------------
authRouter.post(
  '/login',
  asyncH(async (req, res) => {
    const body = validate(loginSchema, req.body);
    const ip = clientIp(req);
    const outcome = await systemTx(async (c) => {
      const user = await one<{
        id: string;
        company_id: string | null;
        email: string;
        full_name: string;
        role: string;
        status: string;
        password_hash: string;
        mfa_enabled: boolean;
        mfa_secret: string | null;
        failed_attempts: number;
        locked_until: Date | null;
      }>(c, 'SELECT * FROM users WHERE lower(email) = lower($1)', [body.email]);
      if (!user) return { error: 'invalid' as const };
      if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) return { error: 'locked' as const };
      const ok = await verifyPassword(body.password, user.password_hash);
      if (!ok) {
        const attempts = user.failed_attempts + 1;
        const lockedUntil = attempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000) : null;
        await c.query('UPDATE users SET failed_attempts = $2, locked_until = $3 WHERE id = $1', [user.id, attempts, lockedUntil]);
        return { error: 'invalid' as const };
      }
      if (user.status !== 'active') return { error: 'suspended' as const };

      if (user.mfa_enabled && user.mfa_secret) {
        const challenge = await c.query<{ id: string }>(
          `INSERT INTO mfa_challenges (user_id, purpose, expires_at) VALUES ($1, 'login', now() + interval '10 minutes') RETURNING id`,
          [user.id],
        );
        void challenge;
        return {
          mfaRequired: true as const,
          challenge: signChallenge(user.id, 'login'),
          userId: user.id,
          email: user.email,
        };
      }
      const session = await createSession(c, user, { ip, userAgent: req.headers['user-agent'] || null });
      await writeAudit(c, { companyId: user.company_id, userId: user.id, userEmail: user.email, action: 'auth.login', summary: 'Signed in', ip });
      return { mfaRequired: false as const, session, userId: user.id };
    });

    if ('error' in outcome) {
      if (outcome.error === 'locked') throw new (require('../../http/errors').AppError)(429, 'Too many failed attempts. Try again in 15 minutes.', 'locked');
      if (outcome.error === 'suspended') throw forbidden('This account is suspended. Contact your administrator.');
      throw unauthorized('Invalid email or password');
    }
    if (outcome.mfaRequired) {
      res.json({ mfaRequired: true, challenge: outcome.challenge });
      return;
    }
    setSessionCookie(res, outcome.session.token, outcome.session.expiresAt);
    res.json({ token: outcome.session.token, mfaRequired: false });
  }),
);

// ---------------------------------------------------------------------------
// MFA verification (TOTP or recovery code)
// ---------------------------------------------------------------------------
authRouter.post(
  '/mfa/verify',
  asyncH(async (req, res) => {
    const body = validate(mfaVerifySchema, req.body);
    const ip = clientIp(req);
    const result = await systemTx(async (c) => {
      const payload = jwt.verify(body.challenge, config.sessionSecret) as { sub?: string } | string;
      const userId = typeof payload === 'string' ? null : payload.sub;
      if (!userId) throw unauthorized('Invalid challenge');
      const user = await one<{
        id: string;
        company_id: string | null;
        email: string;
        mfa_enabled: boolean;
        mfa_secret: string | null;
        mfa_recovery_codes: string[];
        status: string;
        locked_until: Date | null;
      }>(c, 'SELECT * FROM users WHERE id = $1', [userId]);
      if (!user || !user.mfa_enabled || !user.mfa_secret) throw unauthorized('MFA is not enabled for this account');
      if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
        throw new (require('../../http/errors').AppError)(429, 'Account temporarily locked', 'locked');
      }
      const challenge = await one<{ id: string; consumed_at: Date | null; attempts: number; expires_at: Date }>(
        c,
        `SELECT id, consumed_at, attempts, expires_at FROM mfa_challenges
          WHERE user_id = $1 AND purpose = 'login' AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1`,
        [user.id],
      );
      if (!challenge || challenge.consumed_at || new Date(challenge.expires_at).getTime() < Date.now()) {
        throw unauthorized('MFA challenge expired. Sign in again.');
      }
      if (challenge.attempts >= 5) throw unauthorized('Too many invalid codes. Sign in again.');

      let valid = verifyTotp(user.mfa_secret, body.code);
      let usedRecovery: string | null = null;
      if (!valid) {
        const hash = sha256(body.code.replace(/\s/g, '').toUpperCase());
        const match = (user.mfa_recovery_codes || []).find((h) => timingSafeEqualString(h, hash));
        if (match) {
          valid = true;
          usedRecovery = match;
        }
      }
      if (!valid) {
        await c.query('UPDATE mfa_challenges SET attempts = attempts + 1 WHERE id = $1', [challenge.id]);
        throw unauthorized('Invalid verification code');
      }
      await c.query('UPDATE mfa_challenges SET consumed_at = now() WHERE id = $1', [challenge.id]);
      if (usedRecovery) {
        await c.query('UPDATE users SET mfa_recovery_codes = array_remove(mfa_recovery_codes, $2) WHERE id = $1', [user.id, usedRecovery]);
      }
      const session = await createSession(c, user, { ip, userAgent: req.headers['user-agent'] || null });
      await writeAudit(c, {
        companyId: user.company_id,
        userId: user.id,
        userEmail: user.email,
        action: 'auth.login',
        summary: usedRecovery ? 'Signed in with MFA recovery code' : 'Signed in with password + MFA',
        ip,
      });
      return { session, userId: user.id };
    });
    setSessionCookie(res, result.session.token, result.session.expiresAt);
    res.json({ token: result.session.token, mfaRequired: false });
  }),
);

// ---------------------------------------------------------------------------
// Session inspection
// ---------------------------------------------------------------------------
authRouter.get(
  '/me',
  requireAuth(),
  asyncH(async (req, res) => {
    const ctx = req.auth as AuthContext;
    const profile = await systemTx(async (c) => {
      const user = await one<Record<string, unknown>>(
        c,
        `SELECT u.id, u.email, u.full_name, u.role, u.phone, u.job_title, u.mfa_enabled, u.company_id,
                u.last_login_at, u.created_at, co.name AS company_name, co.currency, co.timezone, co.plan_code, co.status AS company_status, co.trial_ends_at
           FROM users u LEFT JOIN companies co ON co.id = u.company_id WHERE u.id = $1`,
        [ctx.userId],
      );
      if (!user) throw unauthorized();
      return user;
    });
    res.json({
      user: profile,
      permissions: Array.from(ctx.permissions),
      isPlatform: ctx.isPlatform,
      employeeId: ctx.employeeId,
    });
  }),
);

authRouter.post(
  '/logout',
  requireAuth(),
  asyncH(async (req, res) => {
    const ctx = req.auth as AuthContext;
    await systemTx(async (c) => {
      await c.query('UPDATE user_sessions SET revoked_at = now() WHERE id = $1', [ctx.sessionId]);
      await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'auth.logout', summary: 'Signed out', ip: clientIp(req) });
    });
    res.clearCookie(config.cookieName, { path: '/' });
    res.json({ ok: true });
  }),
);

authRouter.get(
  '/sessions',
  requireAuth(),
  asyncH(async (req, res) => {
    const ctx = req.auth as AuthContext;
    const sessions = await systemTx(async (c) =>
      many(
        c,
        `SELECT id, ip, user_agent, created_at, last_seen_at, expires_at, (id = $2) AS current
           FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
          ORDER BY last_seen_at DESC LIMIT 50`,
        [ctx.userId, ctx.sessionId],
      ),
    );
    res.json({ data: sessions });
  }),
);

authRouter.delete(
  '/sessions/:id',
  requireAuth(),
  asyncH(async (req, res) => {
    const ctx = req.auth as AuthContext;
    const revoked = await systemTx(async (c) =>
      run(c, 'UPDATE user_sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND id <> $3', [req.params.id, ctx.userId, ctx.sessionId]),
    );
    if (!revoked) throw notFound('Session not found');
    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------------------
// Profile and password
// ---------------------------------------------------------------------------
authRouter.patch(
  '/profile',
  requireAuth(),
  asyncH(async (req, res) => {
    const ctx = req.auth as AuthContext;
    const body = validate(
      z.object({
        full_name: z.string().trim().min(2).max(120).optional(),
        phone: z.string().trim().max(40).nullable().optional(),
        job_title: z.string().trim().max(80).nullable().optional(),
      }),
      req.body,
    );
    const updated = await systemTx(async (c) => {
      const fields: string[] = [];
      const values: unknown[] = [];
      let i = 1;
      for (const [key, value] of Object.entries(body)) {
        if (value === undefined) continue;
        fields.push(`${key} = $${i++}`);
        values.push(value);
      }
      if (!fields.length) throw badRequest('No changes supplied');
      values.push(ctx.userId);
      return one(c, `UPDATE users SET ${fields.join(', ')}, updated_at = now() WHERE id = $${i} RETURNING id, email, full_name, phone, job_title, role, mfa_enabled`, values);
    });
    res.json(updated);
  }),
);

authRouter.post(
  '/change-password',
  requireAuth(),
  asyncH(async (req, res) => {
    const ctx = req.auth as AuthContext;
    const body = validate(z.object({ currentPassword: z.string().min(1), newPassword: passwordSchema }), req.body);
    await systemTx(async (c) => {
      const user = await one<{ password_hash: string }>(c, 'SELECT password_hash FROM users WHERE id = $1', [ctx.userId]);
      if (!user || !(await verifyPassword(body.currentPassword, user.password_hash))) throw unauthorized('Current password is incorrect');
      const hash = await hashPassword(body.newPassword);
      await c.query('UPDATE users SET password_hash = $2, password_changed_at = now(), updated_at = now() WHERE id = $1', [ctx.userId, hash]);
      await c.query('UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2', [ctx.userId, ctx.sessionId]);
      await writeAudit(c, {
        companyId: ctx.companyId,
        userId: ctx.userId,
        userEmail: ctx.email,
        action: 'auth.password_changed',
        summary: 'Password changed',
        ip: clientIp(req),
      });
    });
    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------------------
// MFA enrolment / disabling
// ---------------------------------------------------------------------------
authRouter.post(
  '/mfa/setup',
  requireAuth(),
  asyncH(async (req, res) => {
    const ctx = req.auth as AuthContext;
    const secret = generateTotpSecret();
    await systemTx(async (c) => {
      await c.query('UPDATE users SET mfa_pending_secret = $2, updated_at = now() WHERE id = $1', [ctx.userId, secret]);
    });
    res.json({
      secret,
      otpauthUrl: otpauthUrl('ONE OS', ctx.email, secret),
      hint: `Scan or enter this key in your authenticator app, then confirm with a 6 digit code. ${PASSWORD_HINT ? '' : ''}`,
    });
  }),
);

authRouter.post(
  '/mfa/enable',
  requireAuth(),
  asyncH(async (req, res) => {
    const ctx = req.auth as AuthContext;
    const body = validate(z.object({ code: z.string().trim().min(6).max(6) }), req.body);
    const recovery = generateRecoveryCodes(8);
    await systemTx(async (c) => {
      const user = await one<{ mfa_pending_secret: string | null }>(c, 'SELECT mfa_pending_secret FROM users WHERE id = $1', [ctx.userId]);
      if (!user?.mfa_pending_secret) throw badRequest('Start MFA setup first');
      if (!verifyTotp(user.mfa_pending_secret, body.code)) throw badRequest('Invalid code. Check your authenticator app and try again.');
      await c.query(
        `UPDATE users SET mfa_enabled = true, mfa_secret = mfa_pending_secret, mfa_pending_secret = NULL,
                          mfa_recovery_codes = $2, updated_at = now() WHERE id = $1`,
        [ctx.userId, recovery.hashes],
      );
      await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'auth.mfa_enabled', summary: 'Two-factor authentication enabled', ip: clientIp(req) });
    });
    res.json({ recoveryCodes: recovery.codes });
  }),
);

authRouter.post(
  '/mfa/disable',
  requireAuth(),
  asyncH(async (req, res) => {
    const ctx = req.auth as AuthContext;
    const body = validate(z.object({ password: z.string().min(1) }), req.body);
    await systemTx(async (c) => {
      const user = await one<{ password_hash: string }>(c, 'SELECT password_hash FROM users WHERE id = $1', [ctx.userId]);
      if (!user || !(await verifyPassword(body.password, user.password_hash))) throw unauthorized('Password is incorrect');
      await c.query(
        'UPDATE users SET mfa_enabled = false, mfa_secret = NULL, mfa_pending_secret = NULL, mfa_recovery_codes = $2, updated_at = now() WHERE id = $1',
        [ctx.userId, []],
      );
      await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'auth.mfa_disabled', summary: 'Two-factor authentication disabled', ip: clientIp(req) });
    });
    res.json({ ok: true });
  }),
);

export { effectivePermissions, clientIp, setSessionCookie, createSession };
