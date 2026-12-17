import { Router } from 'express';
import { z } from 'zod';
import { many, one, tenantTx } from '../../db/pool';
import { asyncH, badRequest, forbidden, notFound, validate } from '../../http/errors';
import { type AuthContext } from '../../middleware/auth';
import { writeAudit } from '../../lib/audit';
import {
  addDays,
  buildLineDocRouter,
  convertDocument,
  getDocRecord,
  lineItemSchema,
  nullableDate,
  type LineDocConfig,
} from '../../core/documents';
import type { EventEmitter } from '../../core/crud';
import { applyStockMovement } from '../../core/stock';
import { invoiceConfig } from '../invoicing/routes';

export const quoteConfig: LineDocConfig = {
  resource: 'quotes',
  label: 'Quote',
  table: 'quotes',
  itemTable: 'quote_items',
  itemFk: 'quote_id',
  prefix: 'QUO',
  module: 'sales',
  partnerField: 'customer_id',
  partnerTable: 'customers',
  priceField: 'sale_price',
  columns: ['customer_id', 'issue_date', 'expiry_date', 'notes'],
  createSchema: z.object({
    customer_id: z.string().uuid().nullable().optional(),
    issue_date: nullableDate,
    expiry_date: nullableDate,
    notes: z.string().trim().max(2000).optional(),
    items: z.array(lineItemSchema).min(1).max(200),
  }),
  updateSchema: z.object({
    customer_id: z.string().uuid().nullable().optional(),
    issue_date: nullableDate,
    expiry_date: nullableDate,
    notes: z.string().trim().max(2000).optional(),
    items: z.array(lineItemSchema).min(1).max(200).optional(),
  }),
  initialStatus: 'draft',
  transitions: {
    draft: ['sent', 'accepted', 'declined', 'expired'],
    sent: ['accepted', 'declined', 'expired'],
    accepted: [],
    declined: [],
    expired: [],
  },
  eventName: 'quote',
  searchFields: ['p.name'],
};

export const salesOrderConfig: LineDocConfig = {
  resource: 'sales-orders',
  label: 'Sales order',
  table: 'sales_orders',
  itemTable: 'sales_order_items',
  itemFk: 'sales_order_id',
  prefix: 'SO',
  module: 'sales',
  partnerField: 'customer_id',
  partnerTable: 'customers',
  priceField: 'sale_price',
  columns: ['customer_id', 'quote_id', 'order_date', 'expected_delivery', 'notes'],
  createSchema: z.object({
    customer_id: z.string().uuid().nullable().optional(),
    quote_id: z.string().uuid().nullable().optional(),
    order_date: nullableDate,
    expected_delivery: nullableDate,
    notes: z.string().trim().max(2000).optional(),
    items: z.array(lineItemSchema).min(1).max(200),
  }),
  updateSchema: z.object({
    customer_id: z.string().uuid().nullable().optional(),
    order_date: nullableDate,
    expected_delivery: nullableDate,
    notes: z.string().trim().max(2000).optional(),
    items: z.array(lineItemSchema).min(1).max(200).optional(),
  }),
  initialStatus: 'pending',
  transitions: {
    pending: ['confirmed', 'cancelled'],
    confirmed: ['processing', 'cancelled'],
    processing: ['shipped', 'cancelled'],
    shipped: ['delivered'],
    delivered: [],
    cancelled: [],
  },
  eventName: 'sales_order',
  searchFields: ['p.name'],
};

const uuidRe = /^[0-9a-f-]{36}$/i;
const today = () => new Date().toISOString().slice(0, 10);

export function createSalesRouters(emit?: EventEmitter): { quotes: Router; salesOrders: Router } {
  const quotes = buildLineDocRouter(quoteConfig, emit);
  const salesOrders = buildLineDocRouter(salesOrderConfig, emit);

  // QUOTES: convert to sales order
  quotes.post(
    '/:id/convert',
    asyncH(async (req, res) => {
      const ctx = req.auth as AuthContext;
      if (!ctx.companyId) throw forbidden('Company workspace required');
      if (!ctx.permissions.has('sales:write')) throw forbidden();
      if (!uuidRe.test(req.params.id)) throw notFound('Quote not found');
      const body = validate(
        z.object({ expected_delivery: nullableDate, notes: z.string().trim().max(2000).optional() }),
        req.body ?? {},
      );
      const created = await tenantTx(ctx, async (c) => {
        const quote = await one<{ status: string; number: string }>(
          c,
          'SELECT status, number FROM quotes WHERE id = $1 AND company_id = $2 FOR UPDATE',
          [req.params.id, ctx.companyId],
        );
        if (!quote) throw notFound('Quote not found');
        if (!['draft', 'sent', 'accepted'].includes(quote.status)) {
          throw badRequest(`Quotes in "${quote.status}" status cannot be converted`);
        }
        const result = await convertDocument(c, ctx, quoteConfig, salesOrderConfig, req.params.id as string, {
          quote_id: req.params.id,
          expected_delivery: body.expected_delivery ?? null,
          ...(body.notes !== undefined ? { notes: body.notes } : {}),
        });
        if (quote.status !== 'accepted') {
          await c.query("UPDATE quotes SET status = 'accepted', updated_at = now() WHERE id = $1 AND company_id = $2", [req.params.id, ctx.companyId]);
        }
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: 'quotes.converted',
          entity: 'quotes',
          entityId: req.params.id,
          summary: `Quote ${quote.number} converted to sales order ${String(result.doc.number)}`,
          details: { sales_order_id: result.doc.id },
        });
        return result;
      });
      if (emit) await emit(ctx.companyId as string, 'sales_order.created', created.doc, ctx);
      res.status(201).json({ ...created.doc, items: created.items });
    }),
  );

  // SALES ORDERS: fulfill (moves stock out)
  salesOrders.post(
    '/:id/fulfill',
    asyncH(async (req, res) => {
      const ctx = req.auth as AuthContext;
      if (!ctx.companyId) throw forbidden('Company workspace required');
      if (!ctx.permissions.has('sales:write')) throw forbidden();
      if (!ctx.permissions.has('inventory:write')) throw forbidden('Inventory permission required to fulfill orders');
      if (!uuidRe.test(req.params.id)) throw notFound('Sales order not found');
      const body = validate(z.object({ warehouse_id: z.string().uuid() }), req.body ?? {});
      const updated = await tenantTx(ctx, async (c) => {
        const order = await one<{ status: string; number: string }>(
          c,
          'SELECT status, number FROM sales_orders WHERE id = $1 AND company_id = $2 FOR UPDATE',
          [req.params.id, ctx.companyId],
        );
        if (!order) throw notFound('Sales order not found');
        if (!['confirmed', 'processing'].includes(order.status)) {
          throw badRequest('Only confirmed or processing orders can be fulfilled');
        }
        const wh = await one(c, 'SELECT id FROM warehouses WHERE id = $1 AND company_id = $2', [body.warehouse_id, ctx.companyId]);
        if (!wh) throw badRequest('Warehouse not found in this company');
        const items = await many<{ product_id: string | null; description: string; quantity: string }>(
          c,
          'SELECT product_id, description, quantity FROM sales_order_items WHERE sales_order_id = $1 AND company_id = $2 ORDER BY created_at ASC',
          [req.params.id, ctx.companyId],
        );
        let moved = 0;
        for (const item of items) {
          if (!item.product_id) continue;
          const r = await applyStockMovement(c, ctx.companyId as string, ctx.userId, {
            product_id: item.product_id,
            warehouse_id: body.warehouse_id,
            type: 'out',
            quantity: Number(item.quantity),
            reference: order.number,
            notes: `Fulfilled sales order ${order.number}`,
          });
          if (!r.skipped) moved += 1;
        }
        await c.query("UPDATE sales_orders SET status = 'shipped', updated_at = now() WHERE id = $1 AND company_id = $2", [req.params.id, ctx.companyId]);
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: 'sales_orders.fulfilled',
          entity: 'sales_orders',
          entityId: req.params.id,
          summary: `Sales order ${order.number} fulfilled from warehouse`,
          details: { warehouse_id: body.warehouse_id, stock_items: moved },
        });
        return getDocRecord(c, ctx.companyId as string, salesOrderConfig, req.params.id as string);
      });
      if (emit) await emit(ctx.companyId as string, 'sales_order.fulfilled', updated.doc, ctx);
      res.json({ ...updated.doc, items: updated.items });
    }),
  );

  // SALES ORDERS: convert to invoice
  salesOrders.post(
    '/:id/convert',
    asyncH(async (req, res) => {
      const ctx = req.auth as AuthContext;
      if (!ctx.companyId) throw forbidden('Company workspace required');
      if (!ctx.permissions.has('invoicing:write')) throw forbidden();
      if (!uuidRe.test(req.params.id)) throw notFound('Sales order not found');
      const body = validate(z.object({ due_date: nullableDate }), req.body ?? {});
      const created = await tenantTx(ctx, async (c) => {
        const order = await one<{ status: string; number: string }>(
          c,
          'SELECT status, number FROM sales_orders WHERE id = $1 AND company_id = $2 FOR UPDATE',
          [req.params.id, ctx.companyId],
        );
        if (!order) throw notFound('Sales order not found');
        if (order.status === 'cancelled') throw badRequest('Cancelled sales orders cannot be invoiced');
        const existing = await one(c, 'SELECT id, number FROM invoices WHERE sales_order_id = $1 AND company_id = $2', [req.params.id, ctx.companyId]);
        if (existing) {
          throw badRequest(`This sales order has already been invoiced (${String((existing as Record<string, unknown>).number)})`);
        }
        const result = await convertDocument(c, ctx, salesOrderConfig, invoiceConfig, req.params.id as string, {
          sales_order_id: req.params.id,
          issue_date: today(),
          due_date: body.due_date ?? addDays(today(), 30),
        });
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: 'sales_orders.converted',
          entity: 'sales_orders',
          entityId: req.params.id,
          summary: `Sales order ${order.number} converted to invoice ${String(result.doc.number)}`,
          details: { invoice_id: result.doc.id },
        });
        return result;
      });
      if (emit) await emit(ctx.companyId as string, 'invoice.created', created.doc, ctx);
      res.status(201).json({ ...created.doc, items: created.items });
    }),
  );

  return { quotes, salesOrders };
}
