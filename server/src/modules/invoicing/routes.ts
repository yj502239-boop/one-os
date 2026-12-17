import { Router } from 'express';
import { z } from 'zod';
import { many, one, tenantTx } from '../../db/pool';
import { asyncH, badRequest, forbidden, notFound, validate } from '../../http/errors';
import { requireAuth, requireCompany, type AuthContext } from '../../middleware/auth';
import { writeAudit } from '../../lib/audit';
import {
  addDays,
  buildLineDocRouter,
  lineItemSchema,
  nullableDate,
  type LineDocConfig,
} from '../../core/documents';
import type { EventEmitter } from '../../core/crud';
import { PAYMENT_METHODS } from '../../core/resources';

export const invoiceConfig: LineDocConfig = {
  resource: 'invoices',
  label: 'Invoice',
  table: 'invoices',
  itemTable: 'invoice_items',
  itemFk: 'invoice_id',
  prefix: 'INV',
  module: 'invoicing',
  partnerField: 'customer_id',
  partnerTable: 'customers',
  priceField: 'sale_price',
  columns: ['customer_id', 'sales_order_id', 'issue_date', 'due_date', 'currency', 'notes'],
  createSchema: z.object({
    customer_id: z.string().uuid().nullable().optional(),
    sales_order_id: z.string().uuid().nullable().optional(),
    issue_date: nullableDate,
    due_date: nullableDate,
    currency: z.string().trim().length(3).optional(),
    notes: z.string().trim().max(2000).optional(),
    items: z.array(lineItemSchema).min(1).max(200),
  }),
  updateSchema: z.object({
    customer_id: z.string().uuid().nullable().optional(),
    issue_date: nullableDate,
    due_date: nullableDate,
    currency: z.string().trim().length(3).optional(),
    notes: z.string().trim().max(2000).optional(),
    items: z.array(lineItemSchema).min(1).max(200).optional(),
  }),
  initialStatus: 'draft',
  transitions: { draft: ['sent', 'void'], sent: ['overdue', 'void'], overdue: ['void'], partial: ['void', 'paid'], paid: [], void: [] },
  eventName: 'invoice',
  extraSelect: '(d.total - d.amount_paid) AS balance_due',
  searchFields: ['p.name'],
};

const invoiceCreateSchema = invoiceConfig.createSchema;

/** Build invoice and payment routers. Exported for conversions from sales orders. */
export function createInvoicingRouters(emit?: EventEmitter): { invoices: Router; payments: Router } {
  const invoices = buildLineDocRouter(invoiceConfig, emit);

  // Convenience: send an invoice (draft -> sent)
  invoices.post(
    '/:id/send',
    asyncH(async (req, res) => {
      const ctx = req.auth as AuthContext;
      if (!ctx.companyId) throw forbidden('Company workspace required');
      if (!ctx.permissions.has('invoicing:write')) throw forbidden();
      const updated = await tenantTx(ctx, async (c) => {
        const inv = await one<{ status: string }>(c, 'SELECT status FROM invoices WHERE id = $1 AND company_id = $2 FOR UPDATE', [req.params.id, ctx.companyId]);
        if (!inv) throw notFound('Invoice not found');
        if (inv.status !== 'draft') throw badRequest('Only draft invoices can be sent');
        await c.query("UPDATE invoices SET status = 'sent', updated_at = now() WHERE id = $1 AND company_id = $2", [req.params.id, ctx.companyId]);
        await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'invoices.status_changed', entity: 'invoices', entityId: req.params.id, summary: 'Invoice sent', details: { from: 'draft', to: 'sent' } });
        return one(c, 'SELECT *, (total - amount_paid) AS balance_due FROM invoices WHERE id = $1', [req.params.id]);
      });
      if (emit) await emit(ctx.companyId, 'invoice.sent', updated as Record<string, unknown>, ctx);
      res.json(updated);
    }),
  );

  const payments = Router();
  payments.use(requireAuth(), requireCompany());

  const paymentSchema = z.object({
    invoice_id: z.string().uuid().optional().nullable(),
    customer_id: z.string().uuid().optional().nullable(),
    amount: z.coerce.number().positive().max(1e12),
    method: z.enum(PAYMENT_METHODS).optional(),
    reference: z.string().trim().max(120).optional(),
    paid_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    notes: z.string().trim().max(1000).optional(),
  });

  payments.get(
    '/',
    asyncH(async (req, res) => {
      const ctx = req.auth as AuthContext;
      if (!ctx.companyId) throw forbidden('Company workspace required');
      if (!ctx.permissions.has('invoicing:read')) throw forbidden();
      const q = req.query as Record<string, string | undefined>;
      const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 500);
      const offset = Math.max(Number(q.offset) || 0, 0);
      const where = ['p.company_id = $1'];
      const params: unknown[] = [ctx.companyId];
      if (q.invoice_id && /^[0-9a-f-]{36}$/i.test(q.invoice_id)) {
        params.push(q.invoice_id);
        where.push(`p.invoice_id = $${params.length}`);
      }
      const data = await tenantTx(ctx, async (c) => {
        const total = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM payments p WHERE ${where.join(' AND ')}`, params);
        const rows = await many(
          c,
          `SELECT p.*, i.number AS invoice_number, cu.name AS customer_name
             FROM payments p
             LEFT JOIN invoices i ON i.id = p.invoice_id AND i.company_id = p.company_id
             LEFT JOIN customers cu ON cu.id = p.customer_id AND cu.company_id = p.company_id
            WHERE ${where.join(' AND ')} ORDER BY p.paid_at DESC, p.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, limit, offset],
        );
        return { rows, total: Number(total?.count || 0) };
      });
      res.json({ data: data.rows, total: data.total, limit, offset });
    }),
  );

  payments.post(
    '/',
    asyncH(async (req, res) => {
      const ctx = req.auth as AuthContext;
      if (!ctx.companyId) throw forbidden('Company workspace required');
      if (!ctx.permissions.has('invoicing:write')) throw forbidden();
      const body = validate(paymentSchema, req.body ?? {});
      const result = await tenantTx(ctx, async (c) => {
        let invoiceId = body.invoice_id ?? null;
        let customerId = body.customer_id ?? null;
        if (invoiceId) {
          const inv = await one<{ total: string; amount_paid: string; status: string; customer_id: string | null }>(
            c,
            'SELECT total, amount_paid, status, customer_id FROM invoices WHERE id = $1 AND company_id = $2 FOR UPDATE',
            [invoiceId, ctx.companyId],
          );
          if (!inv) throw badRequest('Invoice not found in this company');
          if (inv.status === 'void') throw badRequest('Cannot record a payment against a void invoice');
          const remaining = Math.round((Number(inv.total) - Number(inv.amount_paid)) * 100) / 100;
          if (body.amount > remaining + 0.001) throw badRequest(`Payment exceeds the balance due of ${remaining.toFixed(2)}`);
          customerId = inv.customer_id;
        }
        const payment = await one(
          c,
          `INSERT INTO payments (company_id, invoice_id, customer_id, amount, method, reference, paid_at, notes, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::date, CURRENT_DATE), $8, $9) RETURNING *`,
          [ctx.companyId, invoiceId, customerId, body.amount, body.method ?? 'bank_transfer', body.reference ?? null, body.paid_at ?? null, body.notes ?? null, ctx.userId],
        );
        let invoice = null;
        if (invoiceId) {
          const sum = await one<{ paid: string }>(c, 'SELECT COALESCE(SUM(amount), 0)::text AS paid FROM payments WHERE invoice_id = $1 AND company_id = $2', [invoiceId, ctx.companyId]);
          const paid = Number(sum?.paid || 0);
          await c.query(
            `UPDATE invoices SET amount_paid = $1,
                    status = CASE WHEN $1 >= total THEN 'paid' ELSE 'partial' END, updated_at = now()
              WHERE id = $2 AND company_id = $3`,
            [paid, invoiceId, ctx.companyId],
          );
          invoice = await one(c, 'SELECT *, (total - amount_paid) AS balance_due FROM invoices WHERE id = $1', [invoiceId]);
        }
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: 'payment.recorded',
          entity: 'payments',
          entityId: String((payment as Record<string, unknown>).id),
          summary: `Payment of ${body.amount.toFixed(2)} recorded`,
          details: { invoice_id: invoiceId, amount: body.amount },
        });
        return { payment, invoice };
      });
      if (emit) await emit(ctx.companyId, 'payment.received', { payment: result.payment, invoice: result.invoice } as Record<string, unknown>, ctx);
      res.status(201).json(result);
    }),
  );

  payments.delete(
    '/:id',
    asyncH(async (req, res) => {
      const ctx = req.auth as AuthContext;
      if (!ctx.companyId) throw forbidden('Company workspace required');
      if (!ctx.permissions.has('invoicing:write')) throw forbidden();
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw notFound('Payment not found');
      await tenantTx(ctx, async (c) => {
        const existing = await one<{ id: string; invoice_id: string | null; amount: string }>(c, 'SELECT id, invoice_id, amount FROM payments WHERE id = $1 AND company_id = $2 FOR UPDATE', [req.params.id, ctx.companyId]);
        if (!existing) throw notFound('Payment not found');
        await c.query('DELETE FROM payments WHERE id = $1 AND company_id = $2', [req.params.id, ctx.companyId]);
        if (existing.invoice_id) {
          const sum = await one<{ paid: string }>(c, 'SELECT COALESCE(SUM(amount), 0)::text AS paid FROM payments WHERE invoice_id = $1 AND company_id = $2', [existing.invoice_id, ctx.companyId]);
          const paid = Number(sum?.paid || 0);
          await c.query(
            `UPDATE invoices SET amount_paid = $1,
                    status = CASE WHEN $1 <= 0 THEN 'sent' WHEN $1 >= total THEN 'paid' ELSE 'partial' END, updated_at = now()
              WHERE id = $2 AND company_id = $3 AND status <> 'void' AND status <> 'draft'`,
            [paid, existing.invoice_id, ctx.companyId],
          );
        }
        await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'payment.deleted', entity: 'payments', entityId: req.params.id, summary: 'Payment removed' });
      });
      res.json({ ok: true });
    }),
  );

  invoices.post(
    '/:id/remind',
    asyncH(async (req, res) => {
      const ctx = req.auth as AuthContext;
      if (!ctx.companyId) throw forbidden('Company workspace required');
      if (!ctx.permissions.has('invoicing:write')) throw forbidden();
      const result = await tenantTx(ctx, async (c) => {
        const inv = await one<{ number: string; customer_id: string | null; total: string; amount_paid: string; status: string }>(
          c,
          'SELECT number, customer_id, total, amount_paid, status FROM invoices WHERE id = $1 AND company_id = $2',
          [req.params.id, ctx.companyId],
        );
        if (!inv) throw notFound('Invoice not found');
        if (!['sent', 'partial', 'overdue'].includes(inv.status)) throw badRequest('Only unpaid sent invoices can receive a reminder');
        const owner = await one<{ user_id: string | null }>(c, 'SELECT owner_id AS user_id FROM customers WHERE id = $1 AND company_id = $2', [inv.customer_id, ctx.companyId]);
        const due = Math.round((Number(inv.total) - Number(inv.amount_paid)) * 100) / 100;
        const target = owner?.user_id ?? ctx.userId;
        await c.query(
          "INSERT INTO notifications (company_id, user_id, type, title, body, link) VALUES ($1, $2, 'warning', $3, $4, $5)",
          [ctx.companyId, target, `Payment reminder: ${inv.number}`, `Invoice ${inv.number} has an outstanding balance of ${due.toFixed(2)}.`, `/invoices/${req.params.id}`],
        );
        await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'invoices.reminder_sent', entity: 'invoices', entityId: req.params.id, summary: `Reminder queued for ${inv.number}` });
        return { ok: true, balance_due: due };
      });
      if (emit) await emit(ctx.companyId, 'invoice.reminder', { id: req.params.id } as Record<string, unknown>, ctx);
      res.json(result);
    }),
  );

  void invoiceCreateSchema;
  void addDays;

  return { invoices, payments };
}
