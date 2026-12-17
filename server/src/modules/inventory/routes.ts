import { Router } from 'express';
import { z } from 'zod';
import { many, one, tenantTx } from '../../db/pool';
import { asyncH, badRequest, forbidden, validate } from '../../http/errors';
import { requireAuth, requireCompany, type AuthContext } from '../../middleware/auth';
import { writeAudit } from '../../lib/audit';
import { applyStockMovement } from '../../core/stock';
import type { EventEmitter } from '../../core/crud';

const uuidRe = /^[0-9a-f-]{36}$/i;

const stockQuery = `
  SELECT sl.id, sl.product_id, sl.warehouse_id, sl.quantity, sl.updated_at,
         p.sku, p.name AS product_name, p.unit, p.type AS product_type,
         p.cost_price, p.sale_price, p.reorder_level, p.category,
         w.name AS warehouse_name, w.code AS warehouse_code,
         (p.type = 'good' AND sl.quantity <= p.reorder_level) AS low_stock,
         (sl.quantity * p.cost_price) AS stock_value
    FROM stock_levels sl
    JOIN products p ON p.id = sl.product_id AND p.company_id = sl.company_id
    JOIN warehouses w ON w.id = sl.warehouse_id AND w.company_id = sl.company_id
`;

export function createInventoryRouter(emit?: EventEmitter): Router {
  const router = Router();
  router.use(requireAuth(), requireCompany());

  const can = (req: { auth?: unknown }, perm: string): AuthContext => {
    const ctx = req.auth as AuthContext;
    if (!ctx.companyId) throw forbidden('Company workspace required');
    if (!ctx.permissions.has(perm)) throw forbidden();
    return ctx;
  };

  // SUMMARY
  router.get(
    '/summary',
    asyncH(async (req, res) => {
      const ctx = can(req, 'inventory:read');
      const data = await tenantTx(ctx, async (c) => {
        const row = await one(
          c,
          `SELECT
             (SELECT count(*) FROM products WHERE company_id = $1 AND is_active)::int AS products,
             (SELECT count(*) FROM warehouses WHERE company_id = $1 AND status = 'active')::int AS warehouses,
             (SELECT COALESCE(SUM(sl.quantity), 0) FROM stock_levels sl WHERE sl.company_id = $1) AS total_units,
             (SELECT COALESCE(SUM(sl.quantity * p.cost_price), 0) FROM stock_levels sl
                JOIN products p ON p.id = sl.product_id AND p.company_id = sl.company_id
               WHERE sl.company_id = $1) AS stock_value,
             (SELECT count(*) FROM stock_levels sl
                JOIN products p ON p.id = sl.product_id AND p.company_id = sl.company_id
               WHERE sl.company_id = $1 AND p.type = 'good' AND sl.quantity <= p.reorder_level)::int AS low_stock_count`,
          [ctx.companyId],
        );
        return row;
      });
      res.json(data);
    }),
  );

  // STOCK LEVELS
  router.get(
    '/stock',
    asyncH(async (req, res) => {
      const ctx = can(req, 'inventory:read');
      const q = req.query as Record<string, string | undefined>;
      const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 1000);
      const offset = Math.max(Number(q.offset) || 0, 0);
      const where = ['sl.company_id = $1'];
      const params: unknown[] = [ctx.companyId];
      if (q.warehouse_id && uuidRe.test(q.warehouse_id)) {
        params.push(q.warehouse_id);
        where.push(`sl.warehouse_id = $${params.length}`);
      }
      if (q.product_id && uuidRe.test(q.product_id)) {
        params.push(q.product_id);
        where.push(`sl.product_id = $${params.length}`);
      }
      if (q.low === 'true') where.push("(p.type = 'good' AND sl.quantity <= p.reorder_level)");
      if (q.search) {
        params.push(`%${q.search.slice(0, 100)}%`);
        where.push(`(p.name ILIKE $${params.length} OR p.sku ILIKE $${params.length})`);
      }
      if (q.type === 'good' || q.type === 'service') {
        params.push(q.type);
        where.push(`p.type = $${params.length}`);
      }
      const data = await tenantTx(ctx, async (c) => {
        const total = await one<{ count: string }>(
          c,
          `SELECT count(*)::text AS count FROM stock_levels sl
             JOIN products p ON p.id = sl.product_id AND p.company_id = sl.company_id
             JOIN warehouses w ON w.id = sl.warehouse_id AND w.company_id = sl.company_id
            WHERE ${where.join(' AND ')}`,
          params,
        );
        const rows = await many(
          c,
          `${stockQuery} WHERE sl.company_id = $1 AND ${where.slice(1).join(' AND ') || '1=1'}
            ORDER BY p.name ASC, w.name ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, limit, offset],
        );
        return { rows, total: Number(total?.count || 0) };
      });
      res.json({ data: data.rows, total: data.total, limit, offset });
    }),
  );

  // MOVEMENTS
  router.get(
    '/movements',
    asyncH(async (req, res) => {
      const ctx = can(req, 'inventory:read');
      const q = req.query as Record<string, string | undefined>;
      const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 500);
      const offset = Math.max(Number(q.offset) || 0, 0);
      const where = ['m.company_id = $1'];
      const params: unknown[] = [ctx.companyId];
      if (q.type && ['in', 'out', 'transfer_in', 'transfer_out', 'adjustment'].includes(q.type)) {
        params.push(q.type);
        where.push(`m.type = $${params.length}`);
      }
      if (q.product_id && uuidRe.test(q.product_id)) {
        params.push(q.product_id);
        where.push(`m.product_id = $${params.length}`);
      }
      if (q.warehouse_id && uuidRe.test(q.warehouse_id)) {
        params.push(q.warehouse_id);
        where.push(`m.warehouse_id = $${params.length}`);
      }
      const data = await tenantTx(ctx, async (c) => {
        const total = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM stock_movements m WHERE ${where.join(' AND ')}`, params);
        const rows = await many(
          c,
          `SELECT m.*, p.sku, p.name AS product_name, p.unit, w.name AS warehouse_name, w.code AS warehouse_code
             FROM stock_movements m
             JOIN products p ON p.id = m.product_id AND p.company_id = m.company_id
             JOIN warehouses w ON w.id = m.warehouse_id AND w.company_id = m.company_id
            WHERE ${where.join(' AND ')} ORDER BY m.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, limit, offset],
        );
        return { rows, total: Number(total?.count || 0) };
      });
      res.json({ data: data.rows, total: data.total, limit, offset });
    }),
  );

  // ADJUST
  router.post(
    '/adjust',
    asyncH(async (req, res) => {
      const ctx = can(req, 'inventory:write');
      const body = validate(
        z.object({
          product_id: z.string().uuid(),
          warehouse_id: z.string().uuid(),
          quantity: z.coerce.number().finite().refine((n) => n !== 0, 'Quantity must be non-zero'),
          notes: z.string().trim().max(500).optional(),
        }),
        req.body ?? {},
      );
      const result = await tenantTx(ctx, async (c) => {
        const mv = await applyStockMovement(c, ctx.companyId as string, ctx.userId, {
          product_id: body.product_id,
          warehouse_id: body.warehouse_id,
          type: 'adjustment',
          quantity: body.quantity,
          reference: 'ADJ',
          notes: body.notes ?? 'Manual stock adjustment',
        });
        if (mv.skipped) throw badRequest('Service products do not hold stock');
        const level = await one(
          c,
          `${stockQuery} WHERE sl.company_id = $1 AND sl.product_id = $2 AND sl.warehouse_id = $3`,
          [ctx.companyId, body.product_id, body.warehouse_id],
        );
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: 'inventory.adjusted',
          entity: 'stock_levels',
          entityId: body.product_id,
          summary: `Stock adjusted by ${body.quantity}`,
          details: { product_id: body.product_id, warehouse_id: body.warehouse_id, delta: body.quantity },
        });
        return level;
      });
      if (emit) await emit(ctx.companyId as string, 'inventory.adjusted', result as Record<string, unknown>, ctx);
      res.json(result);
    }),
  );

  // TRANSFER between warehouses
  router.post(
    '/transfer',
    asyncH(async (req, res) => {
      const ctx = can(req, 'inventory:write');
      const body = validate(
        z.object({
          product_id: z.string().uuid(),
          from_warehouse_id: z.string().uuid(),
          to_warehouse_id: z.string().uuid(),
          quantity: z.coerce.number().positive().max(1e9),
          notes: z.string().trim().max(500).optional(),
        }),
        req.body ?? {},
      );
      if (body.from_warehouse_id === body.to_warehouse_id) throw badRequest('Source and destination warehouses must differ');
      const result = await tenantTx(ctx, async (c) => {
        const from = await applyStockMovement(c, ctx.companyId as string, ctx.userId, {
          product_id: body.product_id,
          warehouse_id: body.from_warehouse_id,
          type: 'transfer_out',
          quantity: body.quantity,
          reference: 'TRF',
          notes: body.notes ?? 'Warehouse transfer out',
        });
        if (from.skipped) throw badRequest('Service products do not hold stock');
        await applyStockMovement(c, ctx.companyId as string, ctx.userId, {
          product_id: body.product_id,
          warehouse_id: body.to_warehouse_id,
          type: 'transfer_in',
          quantity: body.quantity,
          reference: 'TRF',
          notes: body.notes ?? 'Warehouse transfer in',
        });
        const rows = await many(
          c,
          `${stockQuery} WHERE sl.company_id = $1 AND sl.product_id = $2 AND sl.warehouse_id IN ($3, $4)`,
          [ctx.companyId, body.product_id, body.from_warehouse_id, body.to_warehouse_id],
        );
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: 'inventory.transferred',
          entity: 'stock_levels',
          entityId: body.product_id,
          summary: `Transferred ${body.quantity} units between warehouses`,
          details: body,
        });
        return rows;
      });
      if (emit) await emit(ctx.companyId as string, 'inventory.transferred', { product_id: body.product_id }, ctx);
      res.json({ ok: true, levels: result });
    }),
  );

  return router;
}
