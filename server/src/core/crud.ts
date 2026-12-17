import { Router, type Request } from 'express';
import { z, ZodTypeAny } from 'zod';
import { many, one, tenantTx } from '../db/pool';
import { asyncH, badRequest, forbidden, notFound, validate } from '../http/errors';
import { requireAuth, requireCompany, type AuthContext } from '../middleware/auth';
import { writeAudit } from '../lib/audit';
import type { ModuleName } from './permissions';
import type { PoolClient } from 'pg';

export type FieldType = 'string' | 'text' | 'email' | 'number' | 'integer' | 'boolean' | 'date' | 'time' | 'select' | 'ref';

export interface FieldSpec {
  type: FieldType;
  required?: boolean;
  options?: readonly string[];
  ref?: string; // referenced table, must carry company_id
  max?: number;
  min?: number;
  maxValue?: number;
  defaultValue?: unknown;
  sensitive?: boolean; // stripped unless caller holds payroll:read
  label?: string;
}

export interface ResourceSpec {
  name: string;
  label: string;
  table: string;
  module: ModuleName;
  fields: Record<string, FieldSpec>;
  searchFields?: string[];
  labelField?: string;
  orderBy?: string;
  readOnly?: boolean;
  updatedAt?: boolean; // has updated_at column
  createdByField?: 'created_by' | 'owner_id';
  onStatusDone?: { field: string; doneValue: string; timestampField: string };
}

export interface EventEmitter {
  (companyId: string, event: string, data: Record<string, unknown>, ctx: AuthContext): Promise<void>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function baseSchema(field: string, spec: FieldSpec): ZodTypeAny {
  switch (spec.type) {
    case 'string':
      return z.string().trim().min(spec.required ? 1 : 0).max(spec.max ?? 255);
    case 'text':
      return z.string().trim().max(spec.max ?? 5000);
    case 'email':
      return z.string().trim().email().max(255);
    case 'number':
      return z.coerce.number().min(spec.min ?? -1e12).max(spec.maxValue ?? 1e12);
    case 'integer':
      return z.coerce.number().int().min(spec.min ?? -1e9).max(spec.maxValue ?? 1e9);
    case 'boolean':
      return z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean());
    case 'date':
      return z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
    case 'time':
      return z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/, 'Use HH:MM');
    case 'select':
      return z.enum(spec.options as [string, ...string[]]);
    case 'ref':
      return z.string().regex(UUID_RE, 'Invalid identifier');
    default:
      return z.string();
  }
}

export function fieldSchema(name: string, spec: FieldSpec, mode: 'create' | 'update'): ZodTypeAny {
  const base = baseSchema(name, spec);
  if (mode === 'update' || (!spec.required && spec.defaultValue === undefined)) {
    // Optional fields accept null / empty string to clear values.
    return z.preprocess((v) => (v === '' || v === null ? undefined : v), base.optional()).or(z.null().transform(() => undefined)).optional();
  }
  if (spec.defaultValue !== undefined) {
    return z.preprocess((v) => (v === '' || v === undefined || v === null ? spec.defaultValue : v), base).optional().default(spec.defaultValue as never);
  }
  return base;
}

export function buildZod(spec: ResourceSpec, mode: 'create' | 'update'): z.ZodObject<Record<string, ZodTypeAny>> {
  const shape: Record<string, ZodTypeAny> = {};
  for (const [name, f] of Object.entries(spec.fields)) {
    if (f.sensitive) continue; // sensitive columns are never writable through generic CRUD
    const schema = fieldSchema(name, f, mode);
    shape[name] = schema;
  }
  return z.object(shape);
}

function stripSensitive(spec: ResourceSpec, ctx: AuthContext, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const sensitive = Object.entries(spec.fields).filter(([, f]) => f.sensitive);
  if (!sensitive.length || ctx.permissions.has('payroll:read') || ctx.role === 'company_owner') return rows;
  return rows.map((row) => {
    const copy: Record<string, unknown> = { ...row };
    for (const [name] of sensitive) delete copy[name];
    return copy;
  });
}

function coerceForColumn(f: FieldSpec, value: unknown): unknown {
  if (value === undefined) return undefined;
  switch (f.type) {
    case 'string':
    case 'text':
    case 'email':
    case 'date':
    case 'time':
    case 'select':
    case 'ref':
      return value;
    default:
      return value;
  }
}

/** Ensure every referenced row belongs to the caller's tenant before writing. */
async function checkRefs(c: PoolClient, companyId: string, spec: ResourceSpec, data: Record<string, unknown>): Promise<void> {
  for (const [name, f] of Object.entries(spec.fields)) {
    if (f.type !== 'ref' || !f.ref) continue;
    const value = data[name];
    if (value === undefined || value === null) continue;
    const row = await one(c, `SELECT 1 FROM ${f.ref} WHERE id = $1 AND company_id = $2`, [value]);
    if (!row) throw badRequest(`The selected ${name.replace(/_id$/, '').replace(/_/g, ' ')} is not valid for this company`);
  }
}

export function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsafe identifier: ${name}`);
  return `"${name}"`;
}

export function buildResourceRouter(spec: ResourceSpec, emit?: EventEmitter): Router {
  const router = Router();
  const cols = Object.keys(spec.fields);
  const searchCols = spec.searchFields ?? [];

  router.use(requireAuth(), requireCompany());

  const guard = (perm: string) => (req: Request): AuthContext => {
    const ctx = req.auth as AuthContext;
    if (!ctx.companyId) throw forbidden('Company workspace required');
    if (!ctx.permissions.has(perm)) throw forbidden();
    return ctx;
  };

  // LIST
  router.get(
    '/',
    asyncH(async (req, res) => {
      const ctx = guard(`${spec.module}:read`)(req);
      const query = req.query as Record<string, string | undefined>;
      const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 500);
      const offset = Math.max(Number(query.offset) || 0, 0);
      const where: string[] = ['company_id = $1'];
      const params: unknown[] = [ctx.companyId as string];

      if (query.search && searchCols.length) {
        const parts = searchCols.map((col) => `COALESCE(${quoteIdent(col)}::text, '') ILIKE $${params.length + 1}`);
        params.push(`%${query.search.slice(0, 100)}%`);
        where.push(`(${parts.join(' OR ')})`);
      }
      for (const [key, raw] of Object.entries(query)) {
        if (!raw || ['search', 'limit', 'offset', 'sort', 'order'].includes(key)) continue;
        const f = spec.fields[key];
        if (!f) continue;
        if ((f.type === 'date' || f.type === 'time' || (f.type === 'ref' && !UUID_RE.test(raw)) || f.type === 'select') && !(/^[A-Za-z0-9_:. -]{1,80}$/.test(raw))) continue;
        if (f.type === 'number' || f.type === 'integer') {
          if (Number.isNaN(Number(raw))) continue;
          params.push(Number(raw));
        } else if (f.type === 'boolean') {
          params.push(raw === 'true');
        } else {
          params.push(raw);
        }
        where.push(`${quoteIdent(key)} = $${params.length}`);
      }

      const sortFieldRaw = (query.sort || spec.orderBy || 'created_at').replace(/[^a-z_]/gi, '');
      const sortField = ['id', 'created_at', ...(spec.updatedAt !== false ? ['updated_at'] : [])].includes(sortFieldRaw) || cols.includes(sortFieldRaw) ? sortFieldRaw : 'created_at';
      const dir = query.order === 'asc' ? 'ASC' : 'DESC';
      const hasCreatedAt = spec.name !== 'budgets' || true;
      const orderCols = ['id', 'created_at', ...cols];
      const finalSort = orderCols.includes(sortField) ? sortField : 'id';
      void hasCreatedAt;

      const data = await tenantTx(ctx, async (c) => {
        const total = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM ${spec.table} WHERE ${where.join(' AND ')}`, params);
        const rows = await many(
          c,
          `SELECT * FROM ${spec.table} WHERE ${where.join(' AND ')} ORDER BY ${quoteIdent(finalSort)} ${dir} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, limit, offset],
        );
        return { rows, total: Number(total?.count || 0) };
      });
      res.json({ data: stripSensitive(spec, ctx, data.rows), total: data.total, limit, offset });
    }),
  );

  // GET ONE
  router.get(
    '/:id',
    asyncH(async (req, res) => {
      const ctx = guard(`${spec.module}:read`)(req);
      if (!UUID_RE.test(req.params.id)) throw notFound();
      const row = await tenantTx(ctx, (c) => one(c, `SELECT * FROM ${spec.table} WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]));
      if (!row) throw notFound(`${spec.label} not found`);
      res.json(stripSensitive(spec, ctx, [row])[0]);
    }),
  );

  if (spec.readOnly) return router;

  // CREATE
  router.post(
    '/',
    asyncH(async (req, res) => {
      const ctx = guard(`${spec.module}:write`)(req);
      const schema = buildZod(spec, 'create');
      const body = validate(schema, req.body ?? {}) as Record<string, unknown>;
      const row = await tenantTx(ctx, async (c) => {
        await checkRefs(c, ctx.companyId as string, spec, body);
        const fields = Object.keys(body).filter((k) => body[k] !== undefined);
        const values = fields.map((k) => coerceForColumn(spec.fields[k], body[k]));
        const placeholders = fields.map((_, i) => `$${i + 2}`);
        const insertCols = [...fields, 'company_id'];
        const insertVals = [...values, ctx.companyId];
        if (spec.createdByField && !fields.includes(spec.createdByField)) {
          insertCols.push(spec.createdByField);
          insertVals.push(ctx.userId);
        }
        const sql = `INSERT INTO ${spec.table} (${insertCols.map(quoteIdent).join(', ')}) VALUES ($1, ${placeholders.join(', ')}${spec.createdByField && !fields.includes(spec.createdByField) ? `, $${placeholders.length + 2}` : ''}) RETURNING *`;
        const created = await one(c, sql, insertVals as unknown[]);
        const row = created as Record<string, unknown>;
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: `${spec.name}.created`,
          entity: spec.table,
          entityId: String(row.id),
          summary: `${spec.label} created`,
        });
        return row;
      });
      if (emit) await emit(ctx.companyId as string, `${spec.name}.created`, row, ctx);
      res.status(201).json(stripSensitive(spec, ctx, [row])[0]);
    }),
  );

  // UPDATE (partial)
  router.patch(
    '/:id',
    asyncH(async (req, res) => {
      const ctx = guard(`${spec.module}:write`)(req);
      if (!UUID_RE.test(req.params.id)) throw notFound();
      const schema = buildZod(spec, 'update');
      const body = validate(schema, req.body ?? {}) as Record<string, unknown>;
      const hasExplicitNull = (req.body ?? {}) && Object.entries(req.body ?? {}).some(([k, v]) => v === null && spec.fields[k] && !spec.fields[k].required && !spec.fields[k].sensitive);
      const row = await tenantTx(ctx, async (c) => {
        await checkRefs(c, ctx.companyId as string, spec, body);
        const sets: string[] = [];
        const values: unknown[] = [];
        const fields = Object.keys(body).filter((k) => body[k] !== undefined);
        for (const k of fields) {
          values.push(coerceForColumn(spec.fields[k], body[k]));
          sets.push(`${quoteIdent(k)} = $${values.length}`);
        }
        // allow clearing nullable fields explicitly with null
        if (hasExplicitNull) {
          for (const [k, v] of Object.entries(req.body ?? {})) {
            if (v === null && spec.fields[k] && !spec.fields[k].required && !spec.fields[k].sensitive && !fields.includes(k)) {
              sets.push(`${quoteIdent(k)} = NULL`);
            }
          }
        }
        if (!sets.length) throw badRequest('No changes supplied');
        if (spec.updatedAt !== false) sets.push('updated_at = now()');
        if (spec.onStatusDone && body[spec.onStatusDone.field] === spec.onStatusDone.doneValue) {
          sets.push(`${quoteIdent(spec.onStatusDone.timestampField)} = now()`);
        }
        values.push(req.params.id, ctx.companyId);
        const updated = await one(c, `UPDATE ${spec.table} SET ${sets.join(', ')} WHERE id = $${values.length - 1} AND company_id = $${values.length} RETURNING *`, values);
        if (!updated) throw notFound(`${spec.label} not found`);
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: `${spec.name}.updated`,
          entity: spec.table,
          entityId: req.params.id,
          summary: `${spec.label} updated`,
          details: { fields: Array.from(new Set([...fields, ...sets.filter((s) => s.endsWith('= NULL')).map((s) => s.split(' ')[0].replace(/"/g, ''))])) },
        });
        return updated;
      });
      if (emit) await emit(ctx.companyId as string, `${spec.name}.updated`, row, ctx);
      res.json(stripSensitive(spec, ctx, [row])[0]);
    }),
  );

  // DELETE
  router.delete(
    '/:id',
    asyncH(async (req, res) => {
      const ctx = guard(`${spec.module}:write`)(req);
      if (!UUID_RE.test(req.params.id)) throw notFound();
      const deleted = await tenantTx(ctx, async (c) => {
        const row = await one(c, `DELETE FROM ${spec.table} WHERE id = $1 AND company_id = $2 RETURNING *`, [req.params.id, ctx.companyId]);
        if (!row) throw notFound(`${spec.label} not found`);
        await writeAudit(c, {
          companyId: ctx.companyId,
          userId: ctx.userId,
          userEmail: ctx.email,
          action: `${spec.name}.deleted`,
          entity: spec.table,
          entityId: req.params.id,
          summary: `${spec.label} deleted`,
        });
        return row;
      });
      if (emit) await emit(ctx.companyId as string, `${spec.name}.deleted`, deleted, ctx);
      res.json({ ok: true });
    }),
  );

  return router;
}
