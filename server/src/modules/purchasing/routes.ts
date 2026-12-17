import { Router } from 'express';
import { z } from 'zod';
import { many, one, tenantTx } from '../../db/pool';
import { asyncH, badRequest, forbidden, notFound, validate } from '../../http/errors';
import { type AuthContext } from '../../middleware/auth';
import { writeAudit } from '../../lib/audit';
import {
  buildLineDocRouter,
  getDocRecord,
  lineItemSchema,
  nullableDate,
  type LineDocConfig,
} from '../../core/documents';
import type { EventEmitter } from '../../core/crud';
import { applyStockMovement } from '../../core/stock';

export const purchaseOrderConfig: LineDocConfig = {
  resource: 'purchase-orders',
  label: 'Purchase order',
  table: 'purchase_orders',
  itemTable: 'purchase_order_items',
  itemFk: 'purchase_order_id',
  prefix: 'PO',
  module: 'purchasing',
  partnerField: 'vendor_id',
  partnerTable: 'vendors',
  priceField: 'cost_price',
  columns: ['vendor_id', 'order_date', 'expected_date', 'notes'],
  createSchema: z.object({
    vendor_id: z.string().uuid().nullable().optional(),
    order_date: nullableDate,
    expected_date: nullableDate,
    notes: z.string().trim().max(2000).optional(),
    items: z.array(lineItemSchema).min(1).max(200),
  }),
  updateSchema: z.object({
    vendor_id: z.string().uuid().nullable().optional(),
    order_date: nullableDate,
    expected_date: nullableDate,
    notes: z.string().trim().max(2000).optional(),
    items: z.array(lineItemSchema).min(1).max(200).optional(),
  }),
  initialStatus: 'draft',
  transitions: {
    draft: ['sent', 'cancelled'],
    sent: ['approved', 'cancelled'],
    approved: ['received', 'cancelled'],
    received: [],
    cancelled: [],
  },
  eventName: 'purchase_order',
  searchFields: ['p.name'],
};

const uuidRe = /^[0-9a-f-]{36}$/i;

export function createPurchasingRouters(emit?: EventEmitter): { purchaseOrders: Router } {
  const purchaseOrders = buildLineDocRouter(purchaseOrderConfig, emit);

  // RECEIVE: move goods into stock and mark the order received
  purchaseOrders.post(
    '/:id/receive',
    asyncH(async (req, res) => {
      const ctx = req.auth as AuthContext;
      if (!ctx.companyId) throw forbidden('Company workspace required');
      if (!ctx.permissions.has('purchasing:write')) throw forbidden();
      if (!ctx.permissions.has('inventory:write')) throw forbidden('Inventory permission required to receive goods');
      if (!uuidRe.test(req.params.id)) throw notFound('Purchase order not found');
      const body = validate(z.object({ warehouse_id: z.string().uuid() }), req.body ?? {});
      const updated = await tenantTx(ctx, async (c) => {
        const po = await one<{ status: string; number: string }>(
          c,
          'SELECT status, number FROM purchase_orders WHERE id = $1 AND company_id = $2 FOR UPDATE',
          [req.params.id, ctx.companyId],
        );
        if (!po) throw notFound('Purchase order not found');
        if (po.status !== 'approved') throw badRequest('Only approved purchase orders can be received');
        const wh = await one(c, 'SELECT id FROM warehouses WHERE id = $1 AND company_id = $2', [body.warehouse_id, ctx.companyId]);
        if (!wh) throw badRequest('Warehouse not found in this company');
        const items = await many<{ product_id: string | null; quantity: string }>(
          c,
          'SELECT product_id, quantity FROM purchase_order_items WHERE purchase_order_id = $1 AND company_id = $2 ORDER BY created_at ASC',
          [req.params.id, ctx.companyId],
        );
        let moved = 0;
        for (const item of items) {
          if (!item.product_id) continue;
          const r = await applyStockMovement(c, ctx.companyId as string, ctx.userId, {
            product_id: item.product_id,
            warehouse_id: body.warehouse_id,
            type: 'in',
            quantity: Number(item.quantity),
            reference: po.number,
            notes: `Received against purchase order ${po.number}`,
          });
          if (!r.skipped) moved += 1;
        }
        await c.query("UPDATE purchase_orders SET status = 'received', updated_at = now() WHERE id = $1 AND company_id = $2", [req.params.id, ctx.companyId]);
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: 'purchase_orders.received',
          entity: 'purchase_orders',
          entityId: req.params.id,
          summary: `Purchase order ${po.number} received into inventory`,
          details: { warehouse_id: body.warehouse_id, stock_items: moved },
        });
        return getDocRecord(c, ctx.companyId as string, purchaseOrderConfig, req.params.id as string);
      });
      if (emit) await emit(ctx.companyId as string, 'purchase_order.received', updated.doc, ctx);
      res.json({ ...updated.doc, items: updated.items });
    }),
  );

  return { purchaseOrders };
}
