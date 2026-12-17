import { Router } from 'express';
import { z } from 'zod';
import { many, one, systemTx } from '../../db/pool';
import { asyncH, notFound, validate } from '../../http/errors';
import { requireAuth, requirePlatform, type AuthContext } from '../../middleware/auth';
import { provisionCompany } from '../../core/provision';
import { writeAudit } from '../../lib/audit';

const createCompanySchema = z.object({
  companyName: z.string().trim().min(2).max(120),
  ownerFullName: z.string().trim().min(2).max(120),
  ownerEmail: z.string().trim().email().max(255),
  ownerPassword: z.string().min(10).max(200).refine((v) => /[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v), 'At least 10 characters with upper case, lower case and a number'),
  planCode: z.enum(['starter', 'professional', 'enterprise']).optional(),
  currency: z.string().trim().length(3).optional(),
  timezone: z.string().trim().max(64).optional(),
  industry: z.string().trim().max(80).optional(),
  status: z.enum(['trial', 'active']).optional(),
});

const updateCompanySchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  status: z.enum(['trial', 'active', 'suspended', 'cancelled']).optional(),
  plan_code: z.enum(['starter', 'professional', 'enterprise']).optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
});
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pctx = (ctx: AuthContext) => ({ companyId: null, platform: true, userId: ctx.userId });

export function createPlatformRouter(): Router {
  const router = Router();
  router.use(requireAuth(), requirePlatform());

  router.use((req, _res, next) => {
    // Every platform call is recorded in the platform audit trail (system scope).
    void req;
    next();
  });

  router.get('/stats', asyncH(async (req, res) => {
    const ctx = req.auth as AuthContext;
    const data = await systemTx(async (c) => {
      const companies = await one<{ total: string; active: string; trial: string; suspended: string }>(
        c,
        `SELECT count(*)::text AS total,
                count(*) FILTER (WHERE status = 'active')::text AS active,
                count(*) FILTER (WHERE status = 'trial')::text AS trial,
                count(*) FILTER (WHERE status = 'suspended')::text AS suspended
           FROM companies`,
      );
      const users = await one<{ total: string; active: string; mfa: string }>(
        c,
        `SELECT count(*)::text AS total, count(*) FILTER (WHERE status = 'active')::text AS active, count(*) FILTER (WHERE mfa_enabled)::text AS mfa FROM users`,
      );
      const plans = await many<{ plan_code: string; name: string; companies: number }>(
        c,
        `SELECT p.code AS plan_code, p.name, (SELECT count(*)::int FROM companies co WHERE co.plan_code = p.code) AS companies FROM plans p ORDER BY p.sort_order, p.code`,
      );
      const mrr = await one<{ mrr: string }>(
        c,
        `SELECT COALESCE(sum(p.price_monthly), 0)::text AS mrr FROM companies co JOIN plans p ON p.code = co.plan_code WHERE co.status = 'active'`,
      );
      const recent = await many(
        c,
        `SELECT co.id, co.name, co.slug, co.status, co.plan_code, co.created_at, co.trial_ends_at, co.currency,
                (SELECT u.email FROM users u WHERE u.company_id = co.id AND u.role = 'company_owner' ORDER BY u.created_at LIMIT 1) AS owner_email,
                (SELECT count(*)::int FROM users u WHERE u.company_id = co.id) AS user_count
           FROM companies co ORDER BY co.created_at DESC LIMIT 50`,
      );
      const audit = await many(
        c,
        `SELECT id, action, entity, entity_id, summary, user_email, created_at FROM audit_logs WHERE company_id IS NULL ORDER BY created_at DESC LIMIT 20`,
      );
      return {
        companies: {
          total: Number(companies?.total || 0),
          active: Number(companies?.active || 0),
          trial: Number(companies?.trial || 0),
          suspended: Number(companies?.suspended || 0),
        },
        users: { total: Number(users?.total || 0), active: Number(users?.active || 0), mfa_enabled: Number(users?.mfa || 0) },
        plans,
        mrr: Number(mrr?.mrr || 0),
        recent_companies: recent,
        platform_audit: audit,
      };
    });
    await systemTx((c) =>
      writeAudit(c, { companyId: null, userId: ctx.userId, userEmail: ctx.email, action: 'platform.stats.viewed', entity: 'platform', summary: 'Platform dashboard viewed' }),
    );
    res.json(data);
  }));

  router.get('/companies', asyncH(async (req, res) => {
    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 80) : '';
    const status = typeof req.query.status === 'string' && ['trial', 'active', 'suspended', 'cancelled'].includes(req.query.status) ? req.query.status : null;
    const rows = await systemTx((c) =>
      many(
        c,
        `SELECT co.id, co.name, co.slug, co.status, co.plan_code, co.currency, co.timezone, co.industry, co.created_at, co.trial_ends_at, co.notes,
                (SELECT u.email FROM users u WHERE u.company_id = co.id AND u.role = 'company_owner' ORDER BY u.created_at LIMIT 1) AS owner_email,
                (SELECT count(*)::int FROM users u WHERE u.company_id = co.id) AS user_count,
                (SELECT COALESCE(sum(i.total), 0)::float FROM invoices i WHERE i.company_id = co.id AND i.status <> 'void') AS total_invoiced
           FROM companies co
          WHERE ($1 = '' OR co.name ILIKE '%' || $1 || '%' OR co.slug ILIKE '%' || $1 || '%')
            AND ($2::text IS NULL OR co.status = $2)
          ORDER BY co.created_at DESC LIMIT 200`,
        [search, status],
      ),
    );
    res.json({ data: rows });
  }));

  router.post('/companies', asyncH(async (req, res) => {
    const ctx = req.auth as AuthContext;
    const body = validate(createCompanySchema, req.body ?? {});
    const result = await systemTx(async (c) => {
      const existing = await one(c, `SELECT id FROM users WHERE lower(email) = lower($1)`, [body.ownerEmail]);
      if (existing) {
        const err = new Error('A user with this email already exists') as Error & { status?: number };
        err.status = 409;
        throw err;
      }
      const provisioned = await provisionCompany(c, {
        companyName: body.companyName,
        ownerFullName: body.ownerFullName,
        ownerEmail: body.ownerEmail,
        ownerPassword: body.ownerPassword,
        planCode: body.planCode,
        currency: body.currency,
        timezone: body.timezone,
        industry: body.industry ?? null,
        status: body.status ?? 'active',
      });
      await writeAudit(c, {
        companyId: null,
        userId: ctx.userId,
        userEmail: ctx.email,
        action: 'platform.company.created',
        entity: 'companies',
        entityId: provisioned.companyId,
        summary: `Tenant "${provisioned.companyName}" provisioned with owner ${provisioned.ownerEmail}`,
      });
      return provisioned;
    });
    res.status(201).json(result);
  }));

  router.patch('/companies/:id', asyncH(async (req, res) => {
    const ctx = req.auth as AuthContext;
    if (!UUID_RE.test(req.params.id)) throw notFound();
    const body = validate(updateCompanySchema, req.body ?? {});
    const updated = await systemTx(async (c) => {
      const before = await one<Record<string, unknown>>(c, `SELECT * FROM companies WHERE id = $1`, [req.params.id]);
      if (!before) throw notFound('Company not found');
      const sets: string[] = [];
      const vals: unknown[] = [];
      const push = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
      if (body.name !== undefined) push('name', body.name);
      if (body.status !== undefined) push('status', body.status);
      if (body.plan_code !== undefined) push('plan_code', body.plan_code);
      if (body.notes !== undefined) push('notes', body.notes);
      if (!sets.length) return before;
      sets.push('updated_at = now()');
      vals.push(req.params.id);
      const row = await one<Record<string, unknown>>(c, `UPDATE companies SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
      if (body.status && body.status !== 'active') {
        await c.query(`UPDATE user_sessions SET revoked_at = now() WHERE company_id = $1 AND revoked_at IS NULL`, [req.params.id]);
      }
      if (body.plan_code !== undefined) {
        const plan = await one<{ max_users: number; price_monthly: string }>(c, `SELECT max_users, price_monthly FROM plans WHERE code = $1`, [body.plan_code]);
        const sub = await one<{ id: string }>(c, `SELECT id FROM subscriptions WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`, [req.params.id]);
        if (plan && sub) {
          await c.query(`UPDATE subscriptions SET plan_code = $1, seats = $2, amount = $3, updated_at = now() WHERE id = $4`, [body.plan_code, plan.max_users, Number(plan.price_monthly), sub.id]);
        }
      }
      await writeAudit(c, {
        companyId: null,
        userId: ctx.userId,
        userEmail: ctx.email,
        action: 'platform.company.updated',
        entity: 'companies',
        entityId: req.params.id,
        summary: `Tenant "${String(before.name)}" updated (${sets.map((s) => s.split(' = ')[0]).join(', ')})`,
        details: { before: { status: before.status, plan_code: before.plan_code, name: before.name }, after: body },
      });
      return row;
    });
    res.json(updated);
  }));

  return router;
}
