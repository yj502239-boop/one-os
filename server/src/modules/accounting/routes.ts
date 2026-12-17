import { Router } from 'express';
import { z } from 'zod';
import { many, one, tenantTx } from '../../db/pool';
import { asyncH, badRequest, forbidden, notFound, validate } from '../../http/errors';
import { requireAuth, requireCompany, type AuthContext } from '../../middleware/auth';
import { writeAudit } from '../../lib/audit';
import type { EventEmitter } from '../../core/crud';

const r2 = (n: number) => Math.round(n * 100) / 100;

const lineSchema = z.object({
  account_id: z.string().uuid(),
  description: z.string().trim().max(500).optional(),
  debit: z.coerce.number().min(0).max(1e12).default(0),
  credit: z.coerce.number().min(0).max(1e12).default(0),
});

const journalSchema = z.object({
  entry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  description: z.string().trim().min(1).max(500),
  reference: z.string().trim().max(120).optional(),
  lines: z.array(lineSchema).min(2).max(200),
});

const dateRange = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function checkBalance(lines: { account_id: string; description?: string; debit?: number; credit?: number }[]): { debit: number; credit: number } {
  let debit = 0;
  let credit = 0;
  for (const l of lines) {
    const d = l.debit ?? 0;
    const c = l.credit ?? 0;
    if (d > 0 && c > 0) throw badRequest('A journal line cannot have both a debit and a credit');
    if (d === 0 && c === 0) throw badRequest('Each journal line needs a debit or a credit');
    debit += d;
    credit += c;
  }
  debit = r2(debit);
  credit = r2(credit);
  if (Math.abs(debit - credit) > 0.005) throw badRequest(`Journal entry is not balanced (debit ${debit}, credit ${credit})`);
  return { debit, credit };
}

export function createAccountingRouter(emit: EventEmitter): Router {
  const router = Router();
  router.use(requireAuth(), requireCompany());
  const ctxOf = (req: { auth?: unknown }) => req.auth as AuthContext;

  async function nextJournalNumber(c: import('pg').PoolClient, companyId: string): Promise<string> {
    const row = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM journals WHERE company_id = $1`, [companyId]);
    return `JV-${new Date().getFullYear()}-${String(Number(row?.count || 0) + 1).padStart(5, '0')}`;
  }

  async function loadJournal(id: string, companyId: string, cb: (c: import('pg').PoolClient) => Promise<Record<string, unknown>>) {
    return cb;
  }
  void loadJournal;

  router.get(
    '/journals',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('accounting:read')) throw forbidden();
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const rows = await tenantTx(ctx, (c) => {
        const params: unknown[] = [ctx.companyId];
        let where = 'company_id = $1';
        if (status && ['draft', 'posted', 'void'].includes(status)) { params.push(status); where += ` AND status = $${params.length}`; }
        return many(c, `SELECT * FROM journals WHERE ${where} ORDER BY entry_date DESC, created_at DESC LIMIT 200`, params);
      });
      res.json({ data: rows });
    }),
  );

  router.get(
    '/journals/:id',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('accounting:read')) throw forbidden();
      if (!UUID_RE.test(req.params.id)) throw notFound();
      const result = await tenantTx(ctx, async (c) => {
        const journal = await one(c, `SELECT * FROM journals WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]);
        if (!journal) throw notFound('Journal entry not found');
        const lines = await many(
          c,
          `SELECT l.*, a.code AS account_code, a.name AS account_name
             FROM journal_lines l JOIN accounts a ON a.id = l.account_id AND a.company_id = l.company_id
            WHERE l.journal_id = $1 AND l.company_id = $2 ORDER BY a.code`,
          [req.params.id, ctx.companyId],
        );
        return { ...journal, lines };
      });
      res.json(result);
    }),
  );

  router.post(
    '/journals',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('accounting:write')) throw forbidden();
      const body = validate(journalSchema, req.body ?? {});
      const { debit, credit } = checkBalance(body.lines);
      const journal = await tenantTx(ctx, async (c) => {
        const accountIds = Array.from(new Set(body.lines.map((l) => l.account_id)));
        const found = await many<{ id: string }>(c, `SELECT id FROM accounts WHERE company_id = $1 AND id = ANY($2::uuid[])`, [ctx.companyId, accountIds]);
        if (found.length !== accountIds.length) throw badRequest('One or more accounts do not belong to this company');
        const number = await nextJournalNumber(c, ctx.companyId as string);
        const created = await one<Record<string, unknown>>(
          c,
          `INSERT INTO journals (company_id, number, entry_date, description, reference, status, total_debit, total_credit, created_by)
           VALUES ($1, $2, COALESCE($3::date, CURRENT_DATE), $4, $5, 'draft', $6, $7, $8) RETURNING *`,
          [ctx.companyId, number, body.entry_date ?? null, body.description, body.reference ?? null, debit, credit, ctx.userId],
        );
        if (!created) throw badRequest('Failed to create journal entry');
        for (const l of body.lines) {
          await one(
            c,
            `INSERT INTO journal_lines (company_id, journal_id, account_id, description, debit, credit) VALUES ($1, $2, $3, $4, $5, $6)`,
            [ctx.companyId, created.id, l.account_id, l.description ?? body.description, r2(l.debit ?? 0), r2(l.credit ?? 0)],
          );
        }
        await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'journal.created', entity: 'journals', entityId: String(created.id), summary: `Journal ${number} created (${debit})` });
        return created;
      });
      await emit(ctx.companyId as string, 'journal.created', journal, ctx);
      res.status(201).json(journal);
    }),
  );

  router.post(
    '/journals/:id/post',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('accounting:write')) throw forbidden();
      const journal = await tenantTx(ctx, async (c) => {
        const row = await one<Record<string, unknown>>(c, `SELECT * FROM journals WHERE id = $1 AND company_id = $2 FOR UPDATE`, [req.params.id, ctx.companyId]);
        if (!row) throw notFound('Journal entry not found');
        if (row.status !== 'draft') throw badRequest('Only draft journal entries can be posted');
        const lines = await many(c, `SELECT 1 FROM journal_lines WHERE journal_id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]);
        if (lines.length < 2) throw badRequest('Journal entry needs at least two lines');
        const updated = await one(c, `UPDATE journals SET status = 'posted', updated_at = now() WHERE id = $1 AND company_id = $2 RETURNING *`, [req.params.id, ctx.companyId]);
        if (!updated) throw notFound('Journal entry not found');
        await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'journal.posted', entity: 'journals', entityId: String(req.params.id), summary: `Journal ${String(row.number)} posted` });
        return updated;
      });
      await emit(ctx.companyId as string, 'journal.posted', journal, ctx);
      res.json(journal);
    }),
  );

  router.delete(
    '/journals/:id',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('accounting:write')) throw forbidden();
      await tenantTx(ctx, async (c) => {
        const row = await one<Record<string, unknown>>(c, `SELECT status, number FROM journals WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]);
        if (!row) throw notFound('Journal entry not found');
        if (row.status !== 'draft') throw badRequest('Posted journal entries cannot be deleted');
        await one(c, `DELETE FROM journals WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]);
        await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'journal.deleted', entity: 'journals', entityId: String(req.params.id), summary: `Journal ${row.number} deleted` });
      });
      res.json({ ok: true });
    }),
  );

  router.get(
    '/trial-balance',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('accounting:read') && !ctx.permissions.has('reports:read')) throw forbidden();
      const q = dateRange.parse(req.query ?? {});
      const rows = await tenantTx(ctx, (c) =>
        many(
          c,
          `SELECT a.id, a.code, a.name, a.type,
                  COALESCE(sum(l.debit), 0)::float AS debit,
                  COALESCE(sum(l.credit), 0)::float AS credit
             FROM accounts a
             LEFT JOIN journal_lines l ON l.account_id = a.id AND l.company_id = a.company_id
             LEFT JOIN journals j ON j.id = l.journal_id AND j.company_id = j.company_id AND j.status = 'posted'
                  AND ($2::date IS NULL OR j.entry_date >= $2::date) AND ($3::date IS NULL OR j.entry_date <= $3::date)
            WHERE a.company_id = $1 AND (j.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM journal_lines x JOIN journals y ON y.id = x.journal_id AND y.status = 'posted' WHERE x.account_id = a.id AND x.company_id = a.company_id))
            GROUP BY a.id, a.code, a.name, a.type ORDER BY a.code`,
          [ctx.companyId, q.from ?? null, q.to ?? null],
        ),
      );
      let totalDebit = 0;
      let totalCredit = 0;
      for (const r of rows as { debit: number; credit: number }[]) { totalDebit += Number(r.debit); totalCredit += Number(r.credit); }
      res.json({ from: q.from ?? null, to: q.to ?? null, rows, total_debit: r2(totalDebit), total_credit: r2(totalCredit), balanced: Math.abs(totalDebit - totalCredit) < 0.01 });
    }),
  );

  router.get(
    '/profit-loss',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('accounting:read') && !ctx.permissions.has('reports:read')) throw forbidden();
      const q = dateRange.parse(req.query ?? {});
      const result = await tenantTx(ctx, async (c) => {
        const rows = await many<{ code: string; name: string; type: string; total: number }>(
          c,
          `SELECT a.code, a.name, a.type,
                  CASE WHEN a.type = 'income' THEN COALESCE(sum(l.credit - l.debit), 0)::float
                       ELSE COALESCE(sum(l.debit - l.credit), 0)::float END AS total
             FROM accounts a
             JOIN journal_lines l ON l.account_id = a.id AND l.company_id = a.company_id
             JOIN journals j ON j.id = l.journal_id AND j.company_id = j.company_id AND j.status = 'posted'
                  AND ($2::date IS NULL OR j.entry_date >= $2::date) AND ($3::date IS NULL OR j.entry_date <= $3::date)
            WHERE a.company_id = $1 AND a.type IN ('income', 'expense')
            GROUP BY a.id, a.code, a.name, a.type ORDER BY a.type, a.code`,
          [ctx.companyId, q.from ?? null, q.to ?? null],
        );
        const income = rows.filter((r) => r.type === 'income');
        const expense = rows.filter((r) => r.type === 'expense');
        const totalIncome = r2(income.reduce((s, r) => s + r.total, 0));
        const totalExpense = r2(expense.reduce((s, r) => s + r.total, 0));
        return { from: q.from ?? null, to: q.to ?? null, income, expense, total_income: totalIncome, total_expense: totalExpense, net_profit: r2(totalIncome - totalExpense) };
      });
      res.json(result);
    }),
  );

  router.get(
    '/balance-sheet',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('accounting:read') && !ctx.permissions.has('reports:read')) throw forbidden();
      const q = dateRange.parse(req.query ?? {});
      const result = await tenantTx(ctx, async (c) => {
        const rows = await many<{ code: string; name: string; type: string; total: number }>(
          c,
          `SELECT a.code, a.name, a.type,
                  CASE WHEN a.type IN ('asset', 'expense') THEN COALESCE(sum(l.debit - l.credit), 0)::float
                       ELSE COALESCE(sum(l.credit - l.debit), 0)::float END AS total
             FROM accounts a
             LEFT JOIN journal_lines l ON l.account_id = a.id AND l.company_id = a.company_id
             LEFT JOIN journals j ON j.id = l.journal_id AND j.company_id = j.company_id AND j.status = 'posted'
                  AND ($2::date IS NULL OR j.entry_date >= $2::date) AND ($3::date IS NULL OR j.entry_date <= $3::date)
            WHERE a.company_id = $1
            GROUP BY a.id, a.code, a.name, a.type ORDER BY a.type, a.code`,
          [ctx.companyId, q.from ?? null, q.to ?? null],
        );
        const sum = (t: string) => r2(rows.filter((r) => r.type === t).reduce((s, r) => s + r.total, 0));
        const assets = sum('asset') + sum('expense');
        const liabilities = sum('liability');
        const income = sum('income');
        const equity = sum('equity') + r2(income - sum('expense'));
        return {
          as_of: q.to ?? null,
          assets: rows.filter((r) => r.type === 'asset'),
          liabilities: rows.filter((r) => r.type === 'liability'),
          equity: rows.filter((r) => r.type === 'equity'),
          total_assets: r2(sum('asset')),
          total_liabilities: liabilities,
          total_equity: equity,
          retained_earnings: r2(income - sum('expense')),
          balanced_difference: r2(assets - (liabilities + equity)),
        };
      });
      res.json(result);
    }),
  );

  return router;
}
