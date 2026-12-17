import { Router } from 'express';
import { z } from 'zod';
import { many, one, tenantTx } from '../../db/pool';
import { asyncH, badRequest, conflict, forbidden, notFound, validate } from '../../http/errors';
import { requireAuth, requireCompany, type AuthContext } from '../../middleware/auth';
import { writeAudit } from '../../lib/audit';
import type { EventEmitter } from '../../core/crud';

const r2 = (n: number) => Math.round(n * 100) / 100;

const runSchema = z.object({
  period_year: z.coerce.number().int().min(2000).max(2100),
  period_month: z.coerce.number().int().min(1).max(12),
});

function canManage(ctx: AuthContext): boolean {
  return ctx.permissions.has('payroll:write');
}

/** Reads a percentage setting (0-100) from company_settings with a default. */
async function pctSetting(c: import('pg').PoolClient, companyId: string, key: string, fallback: number): Promise<number> {
  const row = await one<{ value: unknown }>(c, `SELECT value FROM company_settings WHERE company_id = $1 AND key = $2`, [companyId, key]);
  if (!row) return fallback;
  const raw = typeof row.value === 'object' && row.value !== null ? (row.value as { value?: unknown }).value : row.value;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : fallback;
}

export function createPayrollRouter(emit: EventEmitter): Router {
  const router = Router();
  router.use(requireAuth(), requireCompany());
  const ctxOf = (req: { auth?: unknown }) => req.auth as AuthContext;

  router.get(
    '/runs',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('payroll:read')) throw forbidden();
      const rows = await tenantTx(ctx, (c) =>
        many(c, `SELECT * FROM payroll_runs WHERE company_id = $1 ORDER BY period_year DESC, period_month DESC LIMIT 60`, [ctx.companyId]),
      );
      res.json({ data: rows });
    }),
  );

  router.get(
    '/runs/:id',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('payroll:read')) throw forbidden();
      const result = await tenantTx(ctx, async (c) => {
        const run = await one(c, `SELECT * FROM payroll_runs WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]);
        if (!run) throw notFound('Payroll run not found');
        const slips = await many(
          c,
          `SELECT p.*, e.first_name, e.last_name, e.employee_no, e.position
             FROM payslips p JOIN employees e ON e.id = p.employee_id AND e.company_id = p.company_id
            WHERE p.payroll_run_id = $1 AND p.company_id = $2 ORDER BY e.first_name`,
          [req.params.id, ctx.companyId],
        );
        return { ...run, payslips: slips };
      });
      res.json(result);
    }),
  );

  // Generate a draft payroll run for every active employee.
  router.post(
    '/runs',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!canManage(ctx)) throw forbidden();
      const body = validate(runSchema, req.body ?? {});
      const created = await tenantTx(ctx, async (c) => {
        const dup = await one(c, `SELECT id FROM payroll_runs WHERE company_id = $1 AND period_year = $2 AND period_month = $3`, [ctx.companyId, body.period_year, body.period_month]);
        if (dup) throw conflict('A payroll run already exists for this period');
        const employees = await many<{ id: string; base_salary: number | string }>(
          c,
          `SELECT id, base_salary FROM employees WHERE company_id = $1 AND status = 'active' ORDER BY first_name`,
          [ctx.companyId],
        );
        if (!employees.length) throw badRequest('No active employees to include in payroll');
        const allowPct = await pctSetting(c, ctx.companyId as string, 'payroll_allowance_pct', 10);
        const dedPct = await pctSetting(c, ctx.companyId as string, 'payroll_deduction_pct', 5);
        const taxPct = await pctSetting(c, ctx.companyId as string, 'payroll_tax_pct', 10);
        let totalGross = 0;
        let totalDed = 0;
        let totalNet = 0;
        const slips: { employee_id: string; basic: number; allowances: number; deductions: number; tax: number; net_pay: number }[] = [];
        for (const e of employees) {
          const basic = r2(Number(e.base_salary) || 0);
          const allowances = r2(basic * allowPct / 100);
          const deductions = r2(basic * dedPct / 100);
          const tax = r2(basic * taxPct / 100);
          const net = r2(basic + allowances - deductions - tax);
          totalGross += basic + allowances;
          totalDed += deductions + tax;
          totalNet += net;
          slips.push({ employee_id: e.id, basic, allowances, deductions, tax, net_pay: net });
        }
        const run = await one<Record<string, unknown>>(
          c,
          `INSERT INTO payroll_runs (company_id, period_year, period_month, status, employee_count, total_gross, total_deductions, total_net, created_by)
           VALUES ($1, $2, $3, 'draft', $4, $5, $6, $7, $8) RETURNING *`,
          [ctx.companyId, body.period_year, body.period_month, slips.length, r2(totalGross), r2(totalDed), r2(totalNet), ctx.userId],
        );
        if (!run) throw badRequest('Failed to create payroll run');
        for (const s of slips) {
          await one(
            c,
            `INSERT INTO payslips (company_id, payroll_run_id, employee_id, basic, allowances, deductions, tax, net_pay)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [ctx.companyId, run.id, s.employee_id, s.basic, s.allowances, s.deductions, s.tax, s.net_pay],
          );
        }
        await writeAudit(c, {
          companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email,
          action: 'payroll.generated', entity: 'payroll_runs', entityId: String(run.id),
          summary: `Payroll run ${body.period_year}-${String(body.period_month).padStart(2, '0')} generated for ${slips.length} employees`,
          details: { total_net: r2(totalNet) },
        });
        return run;
      });
      if (!created) throw badRequest('Failed to create payroll run');
      await emit(ctx.companyId as string, 'payroll.generated', created, ctx);
      res.status(201).json(created);
    }),
  );

  router.post(
    '/runs/:id/approve',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!canManage(ctx)) throw forbidden();
      const run = await tenantTx(ctx, async (c) => {
        const row = await one<Record<string, unknown>>(c, `SELECT * FROM payroll_runs WHERE id = $1 AND company_id = $2 FOR UPDATE`, [req.params.id, ctx.companyId]);
        if (!row) throw notFound('Payroll run not found');
        if (row.status !== 'draft') throw badRequest('Only draft payroll runs can be approved');
        const updated = await one(c, `UPDATE payroll_runs SET status = 'approved', updated_at = now() WHERE id = $1 AND company_id = $2 RETURNING *`, [req.params.id, ctx.companyId]);
        await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'payroll.approved', entity: 'payroll_runs', entityId: String(req.params.id), summary: 'Payroll run approved' });
        return updated;
      });
      if (!run) throw notFound('Payroll run not found');
      await emit(ctx.companyId as string, 'payroll.approved', run, ctx);
      res.json(run);
    }),
  );

  router.post(
    '/runs/:id/pay',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!canManage(ctx)) throw forbidden();
      const run = await tenantTx(ctx, async (c) => {
        const row = await one<Record<string, unknown>>(c, `SELECT * FROM payroll_runs WHERE id = $1 AND company_id = $2 FOR UPDATE`, [req.params.id, ctx.companyId]);
        if (!row) throw notFound('Payroll run not found');
        if (row.status !== 'approved') throw badRequest('Approve the payroll run before marking it paid');
        const updated = await one(c, `UPDATE payroll_runs SET status = 'paid', processed_at = now(), updated_at = now() WHERE id = $1 AND company_id = $2 RETURNING *`, [req.params.id, ctx.companyId]);
        const year = Number(row.period_year);
        const month = Number(row.period_month);
        await one(
          c,
          `INSERT INTO expenses (company_id, category, description, amount, expense_date, payment_method, status, created_by)
           VALUES ($1, 'Payroll', $2, $3, CURRENT_DATE, 'bank_transfer', 'paid', $4)`,
          [ctx.companyId, `Payroll for ${year}-${String(month).padStart(2, '0')}`, row.total_gross, ctx.userId],
        );
        await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'payroll.paid', entity: 'payroll_runs', entityId: String(req.params.id), summary: 'Payroll run marked paid' });
        return updated;
      });
      if (!run) throw notFound('Payroll run not found');
      await emit(ctx.companyId as string, 'payroll.paid', run, ctx);
      res.json(run);
    }),
  );

  router.delete(
    '/runs/:id',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('payroll:write') && ctx.role !== 'company_owner') throw forbidden();
      await tenantTx(ctx, async (c) => {
        const row = await one<Record<string, unknown>>(c, `SELECT status FROM payroll_runs WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]);
        if (!row) throw notFound('Payroll run not found');
        if (row.status !== 'draft') throw badRequest('Only draft payroll runs can be deleted');
        await one(c, `DELETE FROM payroll_runs WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]);
        await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'payroll.deleted', entity: 'payroll_runs', entityId: String(req.params.id), summary: 'Draft payroll run deleted' });
      });
      res.json({ ok: true });
    }),
  );

  // Payslip listing. Employees only ever see their own payslips.
  router.get(
    '/payslips',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      const canAll = ctx.permissions.has('payroll:read');
      const runId = typeof req.query.run_id === 'string' ? req.query.run_id : null;
      const rows = await tenantTx(ctx, async (c) => {
        const params: unknown[] = [ctx.companyId];
        let where = `p.company_id = $1`;
        if (runId) { params.push(runId); where += ` AND p.payroll_run_id = $${params.length}`; }
        if (!canAll) {
          params.push(ctx.userId);
          where += ` AND e.user_id = $${params.length}`;
        }
        return many(
          c,
          `SELECT p.*, e.first_name, e.last_name, e.employee_no, r.period_year, r.period_month, r.status AS run_status
             FROM payslips p
             JOIN employees e ON e.id = p.employee_id AND e.company_id = p.company_id
             JOIN payroll_runs r ON r.id = p.payroll_run_id AND r.company_id = p.company_id
            WHERE ${where} ORDER BY r.period_year DESC, r.period_month DESC LIMIT 300`,
          params,
        );
      });
      res.json({ data: rows });
    }),
  );

  return router;
}
