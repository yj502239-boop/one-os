import { Router } from 'express';
import { z } from 'zod';
import { many, one, tenantTx } from '../../db/pool';
import { asyncH, forbidden } from '../../http/errors';
import { requireAuth, requireCompany, type AuthContext } from '../../middleware/auth';

const rangeSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
const r2 = (n: number) => Math.round(n * 100) / 100;

export function createReportsRouter(): Router {
  const router = Router();
  router.use(requireAuth(), requireCompany());
  const ctxOf = (req: { auth?: unknown }) => req.auth as AuthContext;

  router.get('/dashboard', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    const data = await tenantTx(ctx, async (c) => {
      const [
        customers, vendors, invoices, ar, pipeline, tasks, lowStock, headcount, pendingLeave, inventoryValue,
      ] = await Promise.all([
        one<{ count: string }>(c, `SELECT count(*)::text AS count FROM customers WHERE company_id = $1 AND status <> 'churned'`, [ctx.companyId]),
        one<{ count: string }>(c, `SELECT count(*)::text AS count FROM vendors WHERE company_id = $1`, [ctx.companyId]),
        one<{ count: string; unpaid: string; overdue: string }>(c, `SELECT count(*)::text AS count, count(*) FILTER (WHERE status IN ('sent','partial','overdue'))::text AS unpaid, count(*) FILTER (WHERE status = 'overdue' OR (due_date < CURRENT_DATE AND status IN ('sent','partial')))::text AS overdue FROM invoices WHERE company_id = $1`, [ctx.companyId]),
        one<{ total: string }>(c, `SELECT COALESCE(sum(total - amount_paid), 0)::text AS total FROM invoices WHERE company_id = $1 AND status IN ('sent','partial','overdue')`, [ctx.companyId]),
        one<{ value: string; count: string }>(c, `SELECT COALESCE(sum(amount * probability / 100), 0)::text AS value, count(*)::text AS count FROM deals WHERE company_id = $1 AND stage NOT IN ('closed_won','closed_lost')`, [ctx.companyId]),
        one<{ open: string; overdue: string }>(c, `SELECT count(*) FILTER (WHERE status NOT IN ('done'))::text AS open, count(*) FILTER (WHERE due_date < CURRENT_DATE AND status <> 'done')::text AS overdue FROM tasks WHERE company_id = $1`, [ctx.companyId]),
        one<{ count: string }>(c, `SELECT count(DISTINCT p.id)::text AS count FROM products p LEFT JOIN stock_levels s ON s.product_id = p.id AND s.company_id = p.company_id WHERE p.company_id = $1 AND p.is_active AND COALESCE(s.quantity, 0) <= p.reorder_level`, [ctx.companyId]),
        one<{ count: string }>(c, `SELECT count(*)::text AS count FROM employees WHERE company_id = $1 AND status = 'active'`, [ctx.companyId]),
        one<{ count: string }>(c, `SELECT count(*)::text AS count FROM leave_requests WHERE company_id = $1 AND status = 'pending'`, [ctx.companyId]),
        one<{ value: string }>(c, `SELECT COALESCE(sum(s.quantity * p.cost_price), 0)::text AS value FROM stock_levels s JOIN products p ON p.id = s.product_id AND p.company_id = s.company_id WHERE s.company_id = $1`, [ctx.companyId]),
      ]);
      const revenue = await one<{ invoiced: string; collected: string; expenses: string }>(c,
        `SELECT (SELECT COALESCE(sum(total), 0) FROM invoices WHERE company_id = $1 AND status <> 'void')::text AS invoiced,
                (SELECT COALESCE(sum(amount), 0) FROM payments WHERE company_id = $1)::text AS collected,
                (SELECT COALESCE(sum(amount), 0) FROM expenses WHERE company_id = $1 AND status IN ('approved','paid'))::text AS expenses`, [ctx.companyId]);
      const monthly = await many<{ month: string; invoiced: number; collected: number }>(c,
        `WITH months AS (SELECT generate_series(date_trunc('month', CURRENT_DATE) - interval '11 months', date_trunc('month', CURRENT_DATE), interval '1 month')::date AS m)
         SELECT to_char(m, 'YYYY-MM') AS month,
                COALESCE((SELECT sum(total) FROM invoices i WHERE i.company_id = $1 AND date_trunc('month', i.issue_date) = m AND i.status <> 'void'), 0)::float AS invoiced,
                COALESCE((SELECT sum(amount) FROM payments p WHERE p.company_id = $1 AND date_trunc('month', p.paid_at) = m), 0)::float AS collected
           FROM months ORDER BY m`, [ctx.companyId]);
      const recentInvoices = await many(c,
        `SELECT i.id, i.number, i.status, i.total, i.amount_paid, i.due_date, i.issue_date, c.name AS customer_name
           FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id AND c.company_id = i.company_id
          WHERE i.company_id = $1 ORDER BY i.created_at DESC LIMIT 6`, [ctx.companyId]);
      const recentActivities = await many(c,
        `SELECT action, summary, user_email, created_at FROM audit_logs WHERE company_id = $1 ORDER BY created_at DESC LIMIT 8`, [ctx.companyId]);
      return {
        kpis: {
          customers: Number(customers?.count || 0),
          vendors: Number(vendors?.count || 0),
          invoices: Number(invoices?.count || 0),
          unpaid_invoices: Number(invoices?.unpaid || 0),
          overdue_invoices: Number(invoices?.overdue || 0),
          receivables: r2(Number(ar?.total || 0)),
          pipeline_value: r2(Number(pipeline?.value || 0)),
          open_deals: Number(pipeline?.count || 0),
          open_tasks: Number(tasks?.open || 0),
          overdue_tasks: Number(tasks?.overdue || 0),
          low_stock_products: Number(lowStock?.count || 0),
          employees: Number(headcount?.count || 0),
          pending_leave: Number(pendingLeave?.count || 0),
          inventory_value: r2(Number(inventoryValue?.value || 0)),
          total_invoiced: r2(Number(revenue?.invoiced || 0)),
          total_collected: r2(Number(revenue?.collected || 0)),
          total_expenses: r2(Number(revenue?.expenses || 0)),
        },
        monthly_revenue: monthly,
        recent_invoices: recentInvoices,
        recent_activity: recentActivities,
      };
    });
    res.json(data);
  }));

  router.get('/sales', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('reports:read') && !ctx.permissions.has('invoicing:read')) throw forbidden();
    const q = rangeSchema.parse(req.query ?? {});
    const result = await tenantTx(ctx, async (c) => {
      const totals = await one(
        c,
        `SELECT COALESCE(sum(total), 0)::float AS invoiced, COALESCE(sum(amount_paid), 0)::float AS collected,
                COALESCE(sum(CASE WHEN status IN ('sent','partial','overdue') THEN total - amount_paid ELSE 0 END), 0)::float AS outstanding,
                count(*)::int AS invoice_count
           FROM invoices WHERE company_id = $1 AND status <> 'void'
             AND ($2::date IS NULL OR issue_date >= $2::date) AND ($3::date IS NULL OR issue_date <= $3::date)`,
        [ctx.companyId, q.from ?? null, q.to ?? null],
      );
      const byMonth = await many(
        c,
        `SELECT to_char(date_trunc('month', issue_date), 'YYYY-MM') AS month, sum(total)::float AS invoiced, sum(amount_paid)::float AS collected, count(*)::int AS invoices
           FROM invoices WHERE company_id = $1 AND status <> 'void' AND ($2::date IS NULL OR issue_date >= $2::date) AND ($3::date IS NULL OR issue_date <= $3::date)
          GROUP BY 1 ORDER BY 1`,
        [ctx.companyId, q.from ?? null, q.to ?? null],
      );
      const topCustomers = await many(
        c,
        `SELECT c.id, c.name, COALESCE(sum(i.total), 0)::float AS invoiced, COALESCE(sum(i.amount_paid), 0)::float AS collected, count(i.id)::int AS invoices
           FROM invoices i JOIN customers c ON c.id = i.customer_id AND c.company_id = i.company_id
          WHERE i.company_id = $1 AND i.status <> 'void' AND ($2::date IS NULL OR i.issue_date >= $2::date) AND ($3::date IS NULL OR i.issue_date <= $3::date)
          GROUP BY c.id, c.name ORDER BY invoiced DESC LIMIT 10`,
        [ctx.companyId, q.from ?? null, q.to ?? null],
      );
      const pipeline = await many(
        c,
        `SELECT stage, count(*)::int AS deals, COALESCE(sum(amount), 0)::float AS value FROM deals WHERE company_id = $1 GROUP BY stage ORDER BY stage`,
        [ctx.companyId],
      );
      return { from: q.from ?? null, to: q.to ?? null, totals, by_month: byMonth, top_customers: topCustomers, pipeline };
    });
    res.json(result);
  }));

  router.get('/inventory', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('reports:read') && !ctx.permissions.has('inventory:read')) throw forbidden();
    const result = await tenantTx(ctx, async (c) => {
      const valuation = await one<{ cost_value: string; retail_value: string; units: string }>(
        c,
        `SELECT COALESCE(sum(s.quantity * p.cost_price), 0)::text AS cost_value,
                COALESCE(sum(s.quantity * p.sale_price), 0)::text AS retail_value,
                COALESCE(sum(s.quantity), 0)::text AS units
           FROM stock_levels s JOIN products p ON p.id = s.product_id AND p.company_id = s.company_id WHERE s.company_id = $1`, [ctx.companyId]);
      const byWarehouse = await many(
        c,
        `SELECT w.id, w.name, COALESCE(sum(s.quantity * p.cost_price), 0)::float AS value, COALESCE(sum(s.quantity), 0)::float AS units
           FROM warehouses w LEFT JOIN stock_levels s ON s.warehouse_id = w.id AND s.company_id = w.company_id
           LEFT JOIN products p ON p.id = s.product_id AND p.company_id = s.company_id
          WHERE w.company_id = $1 GROUP BY w.id, w.name ORDER BY value DESC`, [ctx.companyId]);
      const lowStock = await many(
        c,
        `SELECT p.id, p.sku, p.name, p.reorder_level::float, COALESCE(sum(s.quantity), 0)::float AS on_hand
           FROM products p LEFT JOIN stock_levels s ON s.product_id = p.id AND s.company_id = p.company_id
          WHERE p.company_id = $1 AND p.is_active GROUP BY p.id, p.sku, p.name, p.reorder_level
         HAVING COALESCE(sum(s.quantity), 0) <= p.reorder_level ORDER BY on_hand ASC LIMIT 50`, [ctx.companyId]);
      return {
        cost_value: r2(Number(valuation?.cost_value || 0)),
        retail_value: r2(Number(valuation?.retail_value || 0)),
        units: Number(valuation?.units || 0),
        by_warehouse: byWarehouse,
        low_stock: lowStock,
      };
    });
    res.json(result);
  }));

  router.get('/ar-aging', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('reports:read') && !ctx.permissions.has('invoicing:read')) throw forbidden();
    const rows = await tenantTx(ctx, (c) =>
      many(
        c,
        `SELECT i.id, i.number, i.due_date, i.status, (i.total - i.amount_paid)::float AS balance, c.name AS customer_name,
                GREATEST(0, CURRENT_DATE - COALESCE(i.due_date, i.issue_date))::int AS days_past_due
           FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id AND c.company_id = i.company_id
          WHERE i.company_id = $1 AND i.status IN ('sent','partial','overdue') AND i.total > i.amount_paid
          ORDER BY days_past_due DESC LIMIT 200`, [ctx.companyId]),
    );
    const buckets = { current: 0, '1_30': 0, '31_60': 0, '61_90': 0, over_90: 0 };
    for (const r of rows as { days_past_due: number; balance: number }[]) {
      const d = Number(r.days_past_due);
      if (d <= 0) buckets.current += r.balance;
      else if (d <= 30) buckets['1_30'] += r.balance;
      else if (d <= 60) buckets['31_60'] += r.balance;
      else if (d <= 90) buckets['61_90'] += r.balance;
      else buckets.over_90 += r.balance;
    }
    res.json({ data: rows, buckets: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, r2(v)])) });
  }));

  return router;
}
