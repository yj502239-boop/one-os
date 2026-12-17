import { Router } from 'express';
import type { PoolClient } from 'pg';
import { z, type ZodTypeAny } from 'zod';
import { many, one, tenantTx } from '../db/pool';
import { asyncH, badRequest, forbidden, notFound, validate } from '../http/errors';
import { requireAuth, requireCompany, type AuthContext } from '../middleware/auth';
import { writeAudit } from '../lib/audit';
import type { ModuleName } from './permissions';
import type { EventEmitter } from './crud';

export const lineItemSchema = z.object({
  product_id: z.string().uuid().nullable().optional(),
  description: z.string().trim().max(500).optional(),
  quantity: z.coerce.number().positive().max(1e9),
  unit_price: z.coerce.number().min(0).max(1e12).optional(),
  tax_rate: z.coerce.number().min(0).max(100).optional(),
});
export type LineItemInput = z.infer<typeof lineItemSchema>;

export interface NormalizedItem {
  product_id: string | null;
  description: string;
  quantity: number;
  unit_price: number;
  tax_rate: number;
  amount: number;
}

export interface DocTotals {
  items: NormalizedItem[];
  subtotal: number;
  tax_total: number;
  total: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export interface LineDocConfig {
  resource: string;
  label: string;
  table: string;
  itemTable: string;
  itemFk: string;
  prefix: string;
  module: ModuleName;
  partnerField: 'customer_id' | 'vendor_id';
  partnerTable: 'customers' | 'vendors';
  priceField: 'sale_price' | 'cost_price';
  columns: string[];
  createSchema: ZodTypeAny;
  updateSchema: ZodTypeAny;
  initialStatus: string;
  transitions: Record<string, string[]>;
  eventName: string;
  extraSelect?: string;
  searchFields: string[];
}

/** Resolve product details and compute subtotal, tax and total for line items. */
export async function calcTotals(c: PoolClient, companyId: string, cfg: Pick<LineDocConfig, 'priceField'>, rawItems: LineItemInput[]): Promise<DocTotals> {
  const items: NormalizedItem[] = [];
  let subtotal = 0;
  let taxTotal = 0;
  for (const raw of rawItems) {
    let description = raw.description?.trim() || '';
    let unitPrice = raw.unit_price;
    let taxRate = raw.tax_rate;
    if (raw.product_id) {
      const product = await one<{ name: string; sale_price: string; cost_price: string; tax_rate: string }>(
        c,
        'SELECT name, sale_price, cost_price, tax_rate FROM products WHERE id = $1 AND company_id = $2',
        [raw.product_id, companyId],
      );
      if (!product) throw badRequest('One of the selected products does not exist in this company');
      if (!description) description = product.name;
      if (unitPrice === undefined) unitPrice = Number(cfg.priceField === 'sale_price' ? product.sale_price : product.cost_price);
      if (taxRate === undefined) taxRate = Number(product.tax_rate);
    }
    if (!description) throw badRequest('Every line item needs a description or a product');
    const price = unitPrice ?? 0;
    const rate = taxRate ?? 0;
    const net = r2(raw.quantity * price);
    const tax = r2(net * (rate / 100));
    subtotal += net;
    taxTotal += tax;
    items.push({ product_id: raw.product_id ?? null, description, quantity: raw.quantity, unit_price: price, tax_rate: rate, amount: r2(net + tax) });
  }
  subtotal = r2(subtotal);
  taxTotal = r2(taxTotal);
  return { items, subtotal, tax_total: taxTotal, total: r2(subtotal + taxTotal) };
}

export async function nextNumber(c: PoolClient, companyId: string, table: string, prefix: string): Promise<string> {
  const year = new Date().getUTCFullYear();
  const pattern = `${prefix}-${year}-%`;
  const row = await one<{ n: number }>(
    c,
    `SELECT COALESCE(MAX(substring(number from '[0-9]+$')::int), 0) + 1 AS n FROM ${table} WHERE company_id = $1 AND number LIKE $2`,
    [companyId, pattern],
  );
  const next = Number(row?.n ?? 1);
  return `${prefix}-${year}-${String(next).padStart(4, '0')}`;
}

async function insertItems(c: PoolClient, cfg: LineDocConfig, companyId: string, docId: string, items: NormalizedItem[]): Promise<void> {
  for (const item of items) {
    await c.query(
      `INSERT INTO ${cfg.itemTable} (company_id, ${cfg.itemFk}, product_id, description, quantity, unit_price, tax_rate, amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [companyId, docId, item.product_id, item.description, item.quantity, item.unit_price, item.tax_rate, item.amount],
    );
  }
}

export interface CreatedDoc {
  doc: Record<string, unknown>;
  items: NormalizedItem[];
  totals: DocTotals;
}

/** Create a line-item document inside an existing transaction. */
export async function createDocRecord(c: PoolClient, ctx: AuthContext, cfg: LineDocConfig, payload: Record<string, unknown>): Promise<CreatedDoc> {
  const companyId = ctx.companyId as string;
  if (!ctx.permissions.has(`${cfg.module}:write`)) throw forbidden();
  const body = payload as { items: LineItemInput[] } & Record<string, unknown>;

  // Partner must exist in the same tenant.
  const partnerId = body[cfg.partnerField];
  if (partnerId !== undefined && partnerId !== null) {
    const partner = await one(c, `SELECT 1 FROM ${cfg.partnerTable} WHERE id = $1 AND company_id = $2`, [partnerId, companyId]);
    if (!partner) throw badRequest('The selected customer or vendor is not valid for this company');
  }

  const totals = await calcTotals(c, companyId, cfg, body.items);
  const number = await nextNumber(c, companyId, cfg.table, cfg.prefix);
  const cols: string[] = ['company_id', 'number', 'created_by'];
  const vals: unknown[] = [companyId, number, ctx.userId];
  for (const col of cfg.columns) {
    if (body[col] !== undefined) {
      cols.push(col);
      vals.push(body[col]);
    }
  }
  const extraCols = cfg.table === 'invoices' ? ['subtotal', 'tax_total', 'total', 'currency'] : ['subtotal', 'tax_total', 'total'];
  for (const col of ['subtotal', 'tax_total', 'total', 'status']) {
    cols.push(col);
    vals.push(col === 'subtotal' ? totals.subtotal : col === 'tax_total' ? totals.tax_total : col === 'total' ? totals.total : cfg.initialStatus);
  }
  void extraCols;
  const placeholders = vals.map((_, i) => `$${i + 1}`);
  const doc = (await one(c, `INSERT INTO ${cfg.table} (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`, vals)) as Record<string, unknown>;
  await insertItems(c, cfg, companyId, String(doc.id), totals.items);
  return { doc, items: totals.items, totals };
}

export async function getDocRecord(c: PoolClient, companyId: string, cfg: LineDocConfig, id: string): Promise<{ doc: Record<string, unknown>; items: Record<string, unknown>[] }> {
  const doc = await one(
    c,
    `SELECT d.*, p.name AS partner_name${cfg.extraSelect ? `, ${cfg.extraSelect}` : ''}
       FROM ${cfg.table} d LEFT JOIN ${cfg.partnerTable} p ON p.id = d.${cfg.partnerField} AND p.company_id = d.company_id
      WHERE d.id = $1 AND d.company_id = $2`,
    [id, companyId],
  );
  if (!doc) throw notFound(`${cfg.label} not found`);
  const items = await many(c, `SELECT * FROM ${cfg.itemTable} WHERE ${cfg.itemFk} = $1 AND company_id = $2 ORDER BY created_at ASC, id ASC`, [id, companyId]);
  return { doc: doc as Record<string, unknown>, items };
}

/** Copy partner, items and totals from one document type into another (quote -> order -> invoice). */
export async function convertDocument(
  c: PoolClient,
  ctx: AuthContext,
  fromCfg: Pick<LineDocConfig, 'table' | 'itemTable' | 'itemFk' | 'partnerField'>,
  toCfg: LineDocConfig,
  fromId: string,
  overrides: Record<string, unknown> = {},
): Promise<CreatedDoc> {
  const companyId = ctx.companyId as string;
  const source = await one(c, `SELECT * FROM ${fromCfg.table} WHERE id = $1 AND company_id = $2`, [fromId, companyId]);
  if (!source) throw notFound('Source document not found');
  const src = source as Record<string, unknown>;
  const items = await many<{ product_id: string | null; description: string; quantity: string; unit_price: string; tax_rate: string }>(
    c,
    `SELECT product_id, description, quantity, unit_price, tax_rate FROM ${fromCfg.itemTable} WHERE ${fromCfg.itemFk} = $1 AND company_id = $2 ORDER BY created_at ASC`,
    [fromId, companyId],
  );
  if (!items.length) throw badRequest('The document has no line items to convert');
  const payload: Record<string, unknown> = {
    ...overrides,
    items: items.map((i) => ({
      product_id: i.product_id,
      description: i.description,
      quantity: Number(i.quantity),
      unit_price: Number(i.unit_price),
      tax_rate: Number(i.tax_rate),
    })),
  };
  const partnerVal = src[fromCfg.partnerField];
  if (partnerVal && payload[toCfg.partnerField] === undefined) payload[toCfg.partnerField] = partnerVal;
  if (payload.notes === undefined && src.notes) payload.notes = src.notes;
  return createDocRecord(c, ctx, toCfg, payload);
}

function uidList(list: (string | number)[]): string {
  return list.map((v, i) => `$${i + 1}`).join(', ');
}
void uidList;

/** Standard REST router for a line-item document with header, items and status transitions. */
export function buildLineDocRouter(cfg: LineDocConfig, emit?: EventEmitter): Router {
  const router = Router();
  router.use(requireAuth(), requireCompany());

  const guard = (req: Parameters<typeof Router.get>[1] extends never ? never : import('express').Request, perm: string): AuthContext => {
    const ctx = req.auth as AuthContext;
    if (!ctx.companyId) throw forbidden('Company workspace required');
    if (!ctx.permissions.has(perm)) throw forbidden();
    return ctx;
  };

  // LIST
  router.get(
    '/',
    asyncH(async (req, res) => {
      const ctx = guard(req, `${cfg.module}:read`);
      const q = req.query as Record<string, string | undefined>;
      const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 500);
      const offset = Math.max(Number(q.offset) || 0, 0);
      const where = ['d.company_id = $1'];
      const params: unknown[] = [ctx.companyId];
      if (q.status) {
        params.push(q.status);
        where.push(`d.status = $${params.length}`);
      }
      if (q[cfg.partnerField] && /^[0-9a-f-]{36}$/i.test(q[cfg.partnerField] as string)) {
        params.push(q[cfg.partnerField]);
        where.push(`d.${cfg.partnerField} = $${params.length}`);
      }
      if (q.search) {
        const like = `%${q.search.slice(0, 100)}%`;
        const parts: string[] = [`d.number ILIKE $${params.length + 1}`];
        params.push(like);
        for (const f of cfg.searchFields) {
          parts.push(`${f} ILIKE $${params.length}`);
        }
        where.push(`(${parts.join(' OR ')})`);
      }
      if (q.from) {
        params.push(q.from);
        where.push(`d.${cfg.table === 'invoices' || cfg.table === 'quotes' ? 'issue_date' : 'order_date'} >= $${params.length}`);
      }
      if (q.to) {
        params.push(q.to);
        where.push(`d.${cfg.table === 'invoices' || cfg.table === 'quotes' ? 'issue_date' : 'order_date'} <= $${params.length}`);
      }
      const sortRaw = (q.sort || 'created_at').replace(/[^a-z_]/g, '');
      const sort = ['created_at', 'number', 'total', 'status', 'issue_date', 'due_date', 'order_date', 'expected_date', 'expected_delivery'].includes(sortRaw) ? sortRaw : 'created_at';
      const dir = q.order === 'asc' ? 'ASC' : 'DESC';
      const data = await tenantTx(ctx, async (c) => {
        const total = await one<{ count: string }>(
          c,
          `SELECT count(*)::text AS count FROM ${cfg.table} d LEFT JOIN ${cfg.partnerTable} p ON p.id = d.${cfg.partnerField} AND p.company_id = d.company_id WHERE ${where.join(' AND ')}`,
          params,
        );
        const rows = await many(
          c,
          `SELECT d.*, p.name AS partner_name${cfg.extraSelect ? `, ${cfg.extraSelect}` : ''}
             FROM ${cfg.table} d LEFT JOIN ${cfg.partnerTable} p ON p.id = d.${cfg.partnerField} AND p.company_id = d.company_id
            WHERE ${where.join(' AND ')} ORDER BY d.${sort} ${dir} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, limit, offset],
        );
        return { rows, total: Number(total?.count || 0) };
      });
      res.json({ data: data.rows, total: data.total, limit, offset });
    }),
  );

  // GET ONE
  router.get(
    '/:id',
    asyncH(async (req, res) => {
      const ctx = guard(req, `${cfg.module}:read`);
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw notFound(`${cfg.label} not found`);
      const result = await tenantTx(ctx, (c) => getDocRecord(c, ctx.companyId as string, cfg, req.params.id));
      res.json({ ...result.doc, items: result.items });
    }),
  );

  // CREATE
  router.post(
    '/',
    asyncH(async (req, res) => {
      const ctx = guard(req, `${cfg.module}:write`);
      const body = validate(cfg.createSchema, req.body ?? {}) as Record<string, unknown>;
      const result = await tenantTx(ctx, async (c) => {
        const created = await createDocRecord(c, ctx, cfg, body);
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: `${cfg.resource}.created`,
          entity: cfg.table,
          entityId: String(created.doc.id),
          summary: `${cfg.label} ${String(created.doc.number)} created`,
          details: { total: created.totals.total, items: created.items.length },
        });
        return created;
      });
      if (emit) await emit(ctx.companyId as string, `${cfg.eventName}.created`, result.doc, ctx);
      res.status(201).json({ ...result.doc, items: result.items });
    }),
  );

  // UPDATE (only while in the initial status)
  router.patch(
    '/:id',
    asyncH(async (req, res) => {
      const ctx = guard(req, `${cfg.module}:write`);
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw notFound(`${cfg.label} not found`);
      const body = validate(cfg.updateSchema, req.body ?? {}) as Record<string, unknown> & { items?: LineItemInput[] };
      const updated = await tenantTx(ctx, async (c) => {
        const existing = await one<{ status: string }>(c, `SELECT status FROM ${cfg.table} WHERE id = $1 AND company_id = $2 FOR UPDATE`, [req.params.id, ctx.companyId]);
        if (!existing) throw notFound(`${cfg.label} not found`);
        if (existing.status !== cfg.initialStatus) throw badRequest(`Only ${cfg.label.toLowerCase()}s in ${cfg.initialStatus} status can be edited`);
        const sets: string[] = [];
        const vals: unknown[] = [];
        for (const col of cfg.columns) {
          if (body[col] !== undefined) {
            vals.push(body[col]);
            sets.push(`${col} = $${vals.length}`);
          }
        }
        if (body.items) {
          const totals = await calcTotals(c, ctx.companyId as string, cfg, body.items);
          await c.query(`DELETE FROM ${cfg.itemTable} WHERE ${cfg.itemFk} = $1 AND company_id = $2`, [req.params.id, ctx.companyId]);
          await insertItems(c, cfg, ctx.companyId as string, req.params.id, totals.items);
          for (const [col, v] of [['subtotal', totals.subtotal], ['tax_total', totals.tax_total], ['total', totals.total]] as const) {
            vals.push(v);
            sets.push(`${col} = $${vals.length}`);
          }
        }
        if (!sets.length) throw badRequest('No changes supplied');
        sets.push('updated_at = now()');
        vals.push(req.params.id, ctx.companyId);
        await c.query(`UPDATE ${cfg.table} SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND company_id = $${vals.length}`, vals);
        const result = await getDocRecord(c, ctx.companyId as string, cfg, req.params.id);
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: `${cfg.resource}.updated`,
          entity: cfg.table,
          entityId: req.params.id,
          summary: `${cfg.label} ${String(result.doc.number)} updated`,
          details: { fields: Object.keys(body).filter((k) => k !== 'items') },
        });
        return result;
      });
      if (emit) await emit(ctx.companyId as string, `${cfg.eventName}.updated`, updated.doc, ctx);
      res.json({ ...updated.doc, items: updated.items });
    }),
  );

  // STATUS TRANSITION
  router.post(
    '/:id/status',
    asyncH(async (req, res) => {
      const ctx = guard(req, `${cfg.module}:write`);
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw notFound(`${cfg.label} not found`);
      const body = validate(z.object({ status: z.string().min(1).max(30) }), req.body ?? {});
      const updated = await tenantTx(ctx, async (c) => {
        const existing = await one<{ status: string; number: string }>(c, `SELECT status, number FROM ${cfg.table} WHERE id = $1 AND company_id = $2 FOR UPDATE`, [req.params.id, ctx.companyId]);
        if (!existing) throw notFound(`${cfg.label} not found`);
        if (existing.status === body.status) return getDocRecord(c, ctx.companyId as string, cfg, req.params.id);
        const allowed = cfg.transitions[existing.status] ?? [];
        if (!allowed.includes(body.status)) {
          throw badRequest(`Cannot move ${cfg.label.toLowerCase()} ${existing.number} from "${existing.status}" to "${body.status}"`);
        }
        await c.query(`UPDATE ${cfg.table} SET status = $1, updated_at = now() WHERE id = $2 AND company_id = $3`, [body.status, req.params.id, ctx.companyId]);
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: `${cfg.resource}.status_changed`,
          entity: cfg.table,
          entityId: req.params.id,
          summary: `${cfg.label} ${existing.number}: ${existing.status} -> ${body.status}`,
          details: { from: existing.status, to: body.status },
        });
        return getDocRecord(c, ctx.companyId as string, cfg, req.params.id);
      });
      if (emit) await emit(ctx.companyId as string, `${cfg.eventName}.${body.status}`, updated.doc, ctx);
      res.json({ ...updated.doc, items: updated.items });
    }),
  );

  // DELETE (only while in the initial status)
  router.delete(
    '/:id',
    asyncH(async (req, res) => {
      const ctx = guard(req, `${cfg.module}:write`);
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw notFound(`${cfg.label} not found`);
      await tenantTx(ctx, async (c) => {
        const existing = await one<{ status: string; number: string }>(c, `SELECT status, number FROM ${cfg.table} WHERE id = $1 AND company_id = $2 FOR UPDATE`, [req.params.id, ctx.companyId]);
        if (!existing) throw notFound(`${cfg.label} not found`);
        if (existing.status !== cfg.initialStatus) throw badRequest(`Only ${cfg.label.toLowerCase()}s in ${cfg.initialStatus} status can be deleted`);
        await c.query(`DELETE FROM ${cfg.table} WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]);
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: `${cfg.resource}.deleted`,
          entity: cfg.table,
          entityId: req.params.id,
          summary: `${cfg.label} ${existing.number} deleted`,
        });
      });
      res.json({ ok: true });
    }),
  );

  return router;
}

export const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
export const nullableDate = dateOnly.nullable().optional();

export function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
