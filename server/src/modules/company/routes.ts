import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { config } from '../../config';
import { many, one, run, systemTx, tenantTx } from '../../db/pool';
import { asyncH, badRequest, conflict, forbidden, notFound, validate } from '../../http/errors';
import { requireAuth, requireCompany, type AuthContext } from '../../middleware/auth';
import { hashPassword } from '../../lib/crypto';
import { writeAudit } from '../../lib/audit';
import { allPermissions, ROLE_LABELS, ROLES, type Role } from '../../core/permissions';
import type { PoolClient } from 'pg';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT_ROLES = ROLES.filter((r) => r !== 'platform_owner' && r !== 'super_admin');
const PASSWORD_HINT = 'At least 10 characters with upper case, lower case and a number';
const passwordSchema = z.string().min(10, PASSWORD_HINT).max(200)
  .refine((v) => /[a-z]/.test(v), PASSWORD_HINT).refine((v) => /[A-Z]/.test(v), PASSWORD_HINT).refine((v) => /\d/.test(v), PASSWORD_HINT);

const profileSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  legal_name: z.string().trim().max(160).nullable().optional(),
  email: z.string().trim().email().max(255).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  city: z.string().trim().max(80).nullable().optional(),
  country: z.string().trim().max(80).nullable().optional(),
  timezone: z.string().trim().max(64).optional(),
  currency: z.string().trim().toUpperCase().length(3).optional(),
  industry: z.string().trim().max(80).nullable().optional(),
});
const settingSchema = z.object({ value: z.unknown() });
const createUserSchema = z.object({
  email: z.string().trim().email().max(255),
  full_name: z.string().trim().min(2).max(120),
  password: passwordSchema,
  role: z.enum(TENANT_ROLES as [Role, ...Role[]]),
  job_title: z.string().trim().max(80).optional(),
  phone: z.string().trim().max(40).optional(),
});
const updateUserSchema = z.object({
  full_name: z.string().trim().min(2).max(120).optional(),
  role: z.enum(TENANT_ROLES as [Role, ...Role[]]).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  job_title: z.string().trim().max(80).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
});
const resetSchema = z.object({ password: passwordSchema });
const roleSchema = z.object({ permissions: z.array(z.string().max(60)).max(100) });
const planChangeSchema = z.object({ plan_code: z.enum(['starter', 'professional', 'enterprise']), billing_cycle: z.enum(['monthly', 'yearly']).optional().default('monthly') });

async function planLimit(c: PoolClient, companyId: string): Promise<{ maxUsers: number; plan: string }> {
  const row = await one<{ max_users: number; plan_code: string }>(c, `SELECT p.max_users, co.plan_code FROM companies co JOIN plans p ON p.code = co.plan_code WHERE co.id = $1`, [companyId]);
  return { maxUsers: row?.max_users ?? 5, plan: row?.plan_code ?? 'starter' };
}

export function createCompanyRouter(): Router {
  const router = Router();
  router.use(requireAuth(), requireCompany());
  const ctxOf = (req: { auth?: unknown }) => req.auth as AuthContext;

  // ---------------------------------------------------------------- Company profile
  router.get('/profile', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    const data = await tenantTx(ctx, async (c) => {
      const company = await one(c, `SELECT * FROM companies WHERE id = $1`, [ctx.companyId]);
      const settings = await many<{ key: string; value: unknown }>(c, `SELECT key, value FROM company_settings WHERE company_id = $1 ORDER BY key`, [ctx.companyId]);
      const subscription = await one(c, `SELECT s.*, p.name AS plan_name, p.price_monthly::float, p.price_yearly::float, p.max_users FROM subscriptions s JOIN plans p ON p.code = s.plan_code WHERE s.company_id = $1 ORDER BY s.created_at DESC LIMIT 1`, [ctx.companyId]);
      const users = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM users WHERE company_id = $1 AND status <> 'suspended'`, [ctx.companyId]);
      return { company, settings: Object.fromEntries(settings.map((s) => [s.key, s.value])), subscription, seats_used: Number(users?.count || 0) };
    });
    res.json(data);
  }));

  router.patch('/profile', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('settings:write')) throw forbidden();
    const body = validate(profileSchema, req.body ?? {});
    const fields = Object.entries(body).filter(([, v]) => v !== undefined);
    if (!fields.length) throw badRequest('No changes supplied');
    const updated = await tenantTx(ctx, async (c) => {
      const vals: unknown[] = [];
      const sets = fields.map(([k, v]) => { vals.push(v); return `${k} = $${vals.length}`; });
      sets.push('updated_at = now()');
      vals.push(ctx.companyId);
      const row = await one(c, `UPDATE companies SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
      await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'company.profile.updated', entity: 'companies', entityId: ctx.companyId, summary: 'Company profile updated' });
      return row;
    });
    res.json(updated);
  }));

  // ---------------------------------------------------------------- Settings key/value
  router.get('/settings', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    const rows = await tenantTx(ctx, (c) => many<{ key: string; value: unknown; updated_at: string }>(c, `SELECT key, value, updated_at FROM company_settings WHERE company_id = $1 ORDER BY key`, [ctx.companyId]));
    res.json({ data: Object.fromEntries(rows.map((r) => [r.key, r.value])) });
  }));

  router.put('/settings/:key', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('settings:write')) throw forbidden();
    const key = req.params.key;
    if (!/^[a-zA-Z0-9_.-]{1,60}$/.test(key)) throw badRequest('Invalid setting key');
    const body = validate(settingSchema, req.body ?? {});
    if (body.value === undefined) throw badRequest('value is required');
    const serialized = JSON.stringify(body.value);
    if (serialized.length > 10000) throw badRequest('Setting value is too large');
    const row = await tenantTx(ctx, async (c) => {
      const saved = await one(c,
        `INSERT INTO company_settings (company_id, key, value) VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now() RETURNING key, value, updated_at`,
        [ctx.companyId, key, serialized]);
      await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'settings.updated', entity: 'company_settings', entityId: key, summary: `Setting "${key}" updated` });
      return saved;
    });
    res.json(row);
  }));

  // ---------------------------------------------------------------- Users
  router.get('/users', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('users:read')) throw forbidden();
    const rows = await tenantTx(ctx, async (c) => {
      const data = await many(c,
        `SELECT id, email, full_name, role, status, phone, job_title, mfa_enabled, last_login_at, created_at FROM users WHERE company_id = $1 ORDER BY created_at`, [ctx.companyId]);
      const limit = await planLimit(c, ctx.companyId as string);
      return { data, seats: { used: data.length, limit: limit.maxUsers, plan: limit.plan } };
    });
    res.json(rows);
  }));

  router.post('/users', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('users:write')) throw forbidden();
    const body = validate(createUserSchema, req.body ?? {});
    const hash = await hashPassword(body.password);
    const created = await tenantTx(ctx, async (c) => {
      const limit = await planLimit(c, ctx.companyId as string);
      const used = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM users WHERE company_id = $1`, [ctx.companyId]);
      if (Number(used?.count || 0) >= limit.maxUsers) throw conflict(`Your ${limit.plan} plan allows ${limit.maxUsers} users. Upgrade the plan to add more.`);
      if (body.role === 'company_owner' && ctx.role !== 'company_owner' && ctx.role !== 'company_admin' && !ctx.isPlatform) throw forbidden('Only an owner or admin can create another owner');
      const dup = await one(c, `SELECT id FROM users WHERE lower(email) = lower($1)`, [body.email]);
      if (dup) throw conflict('A user with this email already exists');
      const row = await one<Record<string, unknown>>(c,
        `INSERT INTO users (company_id, email, password_hash, full_name, role, status, phone, job_title, password_changed_at) VALUES ($1, lower($2), $3, $4, $5, 'active', $6, $7, now()) RETURNING id`,
        [ctx.companyId, body.email, hash, body.full_name, body.role, body.phone ?? null, body.job_title ?? null]);
      await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'user.created', entity: 'users', entityId: String(row!.id), summary: `User ${body.email} created as ${body.role}` });
      return one(c, `SELECT id, email, full_name, role, status, phone, job_title, mfa_enabled, created_at FROM users WHERE id = $1`, [String(row!.id)]);
    });
    res.status(201).json(created);
  }));

  router.patch('/users/:id', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('users:write')) throw forbidden();
    if (!UUID_RE.test(req.params.id)) throw notFound();
    const body = validate(updateUserSchema, req.body ?? {});
    const updated = await tenantTx(ctx, async (c) => {
      const target = await one<Record<string, unknown>>(c, `SELECT * FROM users WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]);
      if (!target) throw notFound('User not found');
      if (req.params.id === ctx.userId && (body.status === 'suspended' || (body.role !== undefined && body.role !== ctx.role))) throw badRequest('You cannot suspend or change the role of your own account');
      if (target.role === 'company_owner' && (body.role !== undefined && body.role !== 'company_owner' || body.status === 'suspended')) {
        const owners = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM users WHERE company_id = $1 AND role = 'company_owner' AND status = 'active'`, [ctx.companyId]);
        if (Number(owners?.count || 0) <= 1) throw badRequest('The company must keep at least one active company owner');
      }
      const sets: string[] = [];
      const vals: unknown[] = [];
      const push = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
      if (body.full_name !== undefined) push('full_name', body.full_name);
      if (body.role !== undefined) push('role', body.role);
      if (body.status !== undefined) push('status', body.status);
      if (body.job_title !== undefined) push('job_title', body.job_title);
      if (body.phone !== undefined) push('phone', body.phone);
      if (!sets.length) throw badRequest('No changes supplied');
      sets.push('updated_at = now()');
      vals.push(req.params.id, ctx.companyId);
      const row = await one(c, `UPDATE users SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND company_id = $${vals.length} RETURNING id, email, full_name, role, status, phone, job_title, mfa_enabled, last_login_at, created_at`, vals);
      if (body.status === 'suspended' || (body.role !== undefined && body.role !== target.role)) {
        await c.query(`UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [req.params.id]);
      }
      await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'user.updated', entity: 'users', entityId: req.params.id, summary: `User ${String(target.email)} updated`, details: body });
      return row;
    });
    res.json(updated);
  }));

  router.post('/users/:id/reset-password', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('users:write')) throw forbidden();
    if (!UUID_RE.test(req.params.id)) throw notFound();
    const body = validate(resetSchema, req.body ?? {});
    const hash = await hashPassword(body.password);
    await tenantTx(ctx, async (c) => {
      const target = await one<{ id: string; email: string; company_id: string }>(c, `SELECT id, email, company_id FROM users WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]);
      if (!target) throw notFound('User not found');
      await run(c, `UPDATE users SET password_hash = $1, failed_attempts = 0, locked_until = NULL, password_changed_at = now(), updated_at = now() WHERE id = $2`, [hash, target.id]);
      await c.query(`UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [target.id]);
      await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'user.password_reset', entity: 'users', entityId: target.id, summary: `Password reset for ${target.email}; active sessions revoked` });
    });
    res.json({ ok: true });
  }));

  // ---------------------------------------------------------------- Roles & permissions
  router.get('/roles', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('users:read')) throw forbidden();
    const data = await tenantTx(ctx, async (c) => {
      const rows = await many<{ role: string; permission: string; allowed: boolean }>(c, `SELECT role, permission, allowed FROM role_permissions WHERE company_id = $1`, [ctx.companyId]);
      const all = allPermissions().filter((p) => !p.startsWith('platform:'));
      return TENANT_ROLES.map((role) => {
        const allowed = new Set(rows.filter((r) => r.role === role && r.allowed).map((r) => r.permission));
        return { role, label: ROLE_LABELS[role], edges: role === 'company_owner', permissions: Object.fromEntries(all.map((p) => [p, allowed.has(p)])) };
      });
    });
    res.json({ data, modules: Array.from(new Set(allPermissions().filter((p) => !p.startsWith('platform:')).map((p) => p.split(':')[0]))) });
  }));

  router.put('/roles/:role', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('users:write')) throw forbidden();
    const role = req.params.role as Role;
    if (!(TENANT_ROLES as readonly string[]).includes(role)) throw badRequest('Unknown role');
    if (role === 'company_owner') throw badRequest('The company owner role always keeps all permissions');
    const body = validate(roleSchema, req.body ?? {});
    const valid = new Set(allPermissions().filter((p) => !p.startsWith('platform:')));
    const perms = Array.from(new Set(body.permissions));
    for (const p of perms) if (!valid.has(p)) throw badRequest(`Unknown permission ${p}`);
    await tenantTx(ctx, async (c) => {
      await c.query(`DELETE FROM role_permissions WHERE company_id = $1 AND role = $2`, [ctx.companyId, role]);
      for (const p of perms) {
        await c.query(`INSERT INTO role_permissions (company_id, role, permission, allowed) VALUES ($1, $2, $3, true)`, [ctx.companyId, role, p]);
      }
      await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'role.permissions.updated', entity: 'role_permissions', entityId: role, summary: `Permissions for role ${role} updated (${perms.length} granted)` });
    });
    res.json({ ok: true, role, permissions: perms });
  }));

  // ---------------------------------------------------------------- Subscription & billing
  router.get('/subscription', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    const data = await tenantTx(ctx, async (c) => {
      const company = await one<{ plan_code: string; status: string; trial_ends_at: string | null }>(c, `SELECT plan_code, status, trial_ends_at FROM companies WHERE id = $1`, [ctx.companyId]);
      const subscription = await one(c, `SELECT * FROM subscriptions WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`, [ctx.companyId]);
      const plans = await many(c, `SELECT code, name, price_monthly::float, price_yearly::float, max_users, features, sort_order, is_active FROM plans ORDER BY sort_order, code`);
      const used = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM users WHERE company_id = $1 AND status <> 'suspended'`, [ctx.companyId]);
      const invoices = await many(c, `SELECT i.number, i.total::float, i.status, i.issue_date::text, i.due_date::text FROM invoices i WHERE i.company_id = $1 ORDER BY i.created_at DESC LIMIT 10`, [ctx.companyId]);
      const billingEvents = await many(c, `SELECT action, summary, created_at, user_email FROM audit_logs WHERE company_id = $1 AND action LIKE 'subscription.%' ORDER BY created_at DESC LIMIT 20`, [ctx.companyId]);
      return { company, subscription, plans, seats_used: Number(used?.count || 0), invoices, billing_events: billingEvents };
    });
    res.json(data);
  }));

  router.post('/subscription/change-plan', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('billing:write')) throw forbidden();
    const body = validate(planChangeSchema, req.body ?? {});
    const updated = await tenantTx(ctx, async (c) => {
      const plan = await one<{ code: string; name: string; price_monthly: string; price_yearly: string; max_users: number }>(c, `SELECT code, name, price_monthly, price_yearly, max_users FROM plans WHERE code = $1 AND is_active`, [body.plan_code]);
      if (!plan) throw notFound('Plan not found');
      const company = await one<{ status: string }>(c, `SELECT status FROM companies WHERE id = $1`, [ctx.companyId]);
      if (!company) throw notFound('Company not found');
      const used = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM users WHERE company_id = $1 AND status <> 'suspended'`, [ctx.companyId]);
      if (Number(used?.count || 0) > plan.max_users) throw conflict(`You have ${used?.count} active users; the ${plan.name} plan allows ${plan.max_users}. Remove users before downgrading.`);
      const amount = body.billing_cycle === 'yearly' ? Number(plan.price_yearly) : Number(plan.price_monthly);
      const periodEnd = new Date(Date.now() + (body.billing_cycle === 'yearly' ? 365 : 30) * 24 * 3600 * 1000);
      const status = company.status === 'trial' ? 'trialing' : 'active';
      await run(c, `UPDATE companies SET plan_code = $1, updated_at = now() WHERE id = $2`, [plan.code, ctx.companyId]);
      const existing = await one<{ id: string }>(c, `SELECT id FROM subscriptions WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`, [ctx.companyId]);
      let sub;
      if (existing) {
        sub = await one(c, `UPDATE subscriptions SET plan_code = $1, status = $2, billing_cycle = $3, seats = $4, amount = $5, current_period_end = $6, started_at = CURRENT_DATE, updated_at = now() WHERE id = $7 RETURNING *`,
          [plan.code, status, body.billing_cycle, plan.max_users, amount, periodEnd, existing.id]);
      } else {
        sub = await one(c, `INSERT INTO subscriptions (company_id, plan_code, status, billing_cycle, seats, amount, started_at, current_period_end) VALUES ($1, $2, $3, $4, $5, $6, CURRENT_DATE, $7) RETURNING *`,
          [ctx.companyId, plan.code, status, body.billing_cycle, plan.max_users, amount, periodEnd]);
      }
      await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'subscription.plan_changed', entity: 'subscriptions', entityId: String((sub as { id?: string })?.id || ''), summary: `Plan changed to ${plan.name} (${body.billing_cycle})` });
      return sub;
    });
    res.json(updated);
  }));

  // ---------------------------------------------------------------- Audit logs
  router.get('/audit-logs', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('audit:read')) throw forbidden();
    const action = typeof req.query.action === 'string' ? req.query.action.trim().slice(0, 80) : '';
    const entity = typeof req.query.entity === 'string' ? req.query.entity.trim().slice(0, 60) : '';
    const page = Math.max(1, Math.min(1000, Number(req.query.page || 1) || 1));
    const perPage = Math.max(1, Math.min(100, Number(req.query.per_page || 50) || 50));
    const data = await tenantTx(ctx, async (c) => {
      const params: unknown[] = [ctx.companyId];
      let where = 'company_id = $1';
      if (action) { params.push(action); where += ` AND action ILIKE $${params.length} || '%'`; }
      if (entity) { params.push(entity); where += ` AND entity = $${params.length}`; }
      const total = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM audit_logs WHERE ${where}`, params);
      params.push(perPage, (page - 1) * perPage);
      const rows = await many(c, `SELECT id, user_id, user_email, action, entity, entity_id, summary, details, ip, created_at FROM audit_logs WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
      return { data: rows, page, per_page: perPage, total: Number(total?.count || 0) };
    });
    res.json(data);
  }));

  // ---------------------------------------------------------------- Backups (logical JSON export)
  router.get('/backups', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('settings:read')) throw forbidden();
    const rows = await tenantTx(ctx, (c) => many(c, `SELECT b.*, u.email AS created_by_email FROM backups b LEFT JOIN users u ON u.id = b.created_by WHERE b.company_id = $1 ORDER BY b.created_at DESC LIMIT 100`, [ctx.companyId]));
    res.json({ data: rows });
  }));

  router.post('/backups', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('settings:write')) throw forbidden();
    const companyId = ctx.companyId as string;
    const backup = await tenantTx(ctx, async (c) => {
      const company = await one(c, `SELECT * FROM companies WHERE id = $1`, [companyId]);
      const tables = await many<{ table_name: string }>(c,
        `SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'company_id' AND table_name NOT IN ('backups') ORDER BY table_name`);
      const dump: Record<string, unknown> = { meta: { product: 'ONE OS', format: 'oneos-backup-v1', created_at: new Date().toISOString(), company_id: companyId }, company, tables: {} };
      for (const t of tables) {
        const rows = await many(c, `SELECT * FROM "${t.table_name.replace(/"/g, '')}" WHERE company_id = $1`, [companyId]);
        (dump.tables as Record<string, unknown>)[t.table_name] = rows;
      }
      const payload = JSON.stringify(dump);
      const filename = `oneos-${companyId.slice(0, 8)}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      const dir = path.join(config.storageDir, 'backups', companyId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, filename), payload, { mode: 0o600 });
      const checksum = crypto.createHash('sha256').update(payload).digest('hex');
      const row = await one<Record<string, unknown>>(c,
        `INSERT INTO backups (company_id, filename, size_bytes, checksum, status, created_by) VALUES ($1, $2, $3, $4, 'completed', $5) RETURNING *`,
        [companyId, filename, Buffer.byteLength(payload), checksum, ctx.userId]);
      await writeAudit(c, { companyId, userId: ctx.userId, userEmail: ctx.email, action: 'backup.created', entity: 'backups', entityId: String(row!.id), summary: `Logical backup ${filename} created (${Buffer.byteLength(payload)} bytes)` });
      return row;
    });
    res.status(201).json(backup);
  }));

  router.get('/backups/:id/download', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('settings:read')) throw forbidden();
    if (!UUID_RE.test(req.params.id)) throw notFound();
    const row = await tenantTx(ctx, (c) => one<{ filename: string; company_id: string }>(c, `SELECT filename, company_id FROM backups WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]));
    if (!row) throw notFound('Backup not found');
    if (!/^[a-z0-9._-]+$/i.test(row.filename)) throw badRequest('Invalid backup filename');
    const file = path.join(config.storageDir, 'backups', row.company_id, row.filename);
    if (!fs.existsSync(file)) throw notFound('Backup file is no longer available');
    await tenantTx(ctx, (c) => writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'backup.downloaded', entity: 'backups', entityId: req.params.id, summary: `Backup ${row.filename} downloaded` }));
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${row.filename}"`);
    fs.createReadStream(file).pipe(res);
  }));

  return router;
}

// Keep an import used even if future revisions remove systemTx usages.
void systemTx;
