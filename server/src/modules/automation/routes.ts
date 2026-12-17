import { Router } from 'express';
import { z } from 'zod';
import { many, one, tenantTx } from '../../db/pool';
import { asyncH, badRequest, forbidden, notFound, validate } from '../../http/errors';
import { requireAuth, requireCompany, type AuthContext } from '../../middleware/auth';
import { writeAudit } from '../../lib/audit';
import { emitEvent, TRIGGER_EVENTS } from './engine';

const conditionSchema = z.object({
  field: z.string().trim().min(1).max(80),
  op: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains']),
  value: z.union([z.string(), z.number(), z.boolean()]),
});

const actionSchema = z.object({
  type: z.enum(['notify', 'create_task', 'webhook', 'update_status']),
  title: z.string().trim().max(200).optional(),
  body: z.string().trim().max(1000).optional(),
  link: z.string().trim().max(300).optional(),
  user_id: z.string().uuid().optional(),
  description: z.string().trim().max(1000).optional(),
  priority: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  url: z.string().trim().url().max(500).optional(),
  entity: z.enum(['deals', 'leads', 'tasks', 'projects', 'invoices']).optional(),
  entity_id: z.string().trim().max(60).optional(),
  field: z.enum(['stage', 'status']).optional(),
  value: z.string().trim().max(60).optional(),
});

const workflowSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1000).optional(),
  trigger_event: z.enum(TRIGGER_EVENTS),
  conditions: z.array(conditionSchema).max(20).optional().default([]),
  actions: z.array(actionSchema).min(1).max(10),
  is_active: z.boolean().optional().default(true),
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createAutomationRouter(): Router {
  const router = Router();
  router.use(requireAuth(), requireCompany());
  const ctxOf = (req: { auth?: unknown }) => req.auth as AuthContext;

  router.get('/triggers', asyncH(async (req, _res, next) => {
    void req; void _res; next();
  }), (_req, res) => {
    res.json({ data: TRIGGER_EVENTS });
  });

  router.get('/workflows', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('automation:read')) throw forbidden();
    const rows = await tenantTx(ctx, (c) => many(c, `SELECT * FROM workflows WHERE company_id = $1 ORDER BY created_at DESC`, [ctx.companyId]));
    res.json({ data: rows });
  }));

  router.post('/workflows', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('automation:write')) throw forbidden();
    const body = validate(workflowSchema, req.body ?? {});
    const row = await tenantTx(ctx, async (c) => {
      const created = await one<Record<string, unknown>>(
        c,
        `INSERT INTO workflows (company_id, name, description, trigger_event, conditions, actions, is_active, created_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8) RETURNING *`,
        [ctx.companyId, body.name, body.description ?? null, body.trigger_event, JSON.stringify(body.conditions ?? []), JSON.stringify(body.actions), body.is_active ?? true, ctx.userId],
      );
      if (!created) throw badRequest('Failed to create workflow');
      await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'workflow.created', entity: 'workflows', entityId: String(created.id), summary: `Workflow "${body.name}" created` });
      return created;
    });
    res.status(201).json(row);
  }));

  router.patch('/workflows/:id', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('automation:write')) throw forbidden();
    if (!UUID_RE.test(req.params.id)) throw notFound();
    const partial = workflowSchema.partial().parse(req.body ?? {});
    const row = await tenantTx(ctx, async (c) => {
      const existing = await one<Record<string, unknown>>(c, `SELECT * FROM workflows WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]);
      if (!existing) throw notFound('Workflow not found');
      const sets: string[] = [];
      const vals: unknown[] = [];
      const push = (col: string, value: unknown, cast = '') => { vals.push(value); sets.push(`${col} = $${vals.length}${cast}`); };
      if (partial.name !== undefined) push('name', partial.name);
      if (partial.description !== undefined) push('description', partial.description);
      if (partial.trigger_event !== undefined) push('trigger_event', partial.trigger_event);
      if (partial.conditions !== undefined) push('conditions', JSON.stringify(partial.conditions), '::jsonb');
      if (partial.actions !== undefined) push('actions', JSON.stringify(partial.actions), '::jsonb');
      if (partial.is_active !== undefined) push('is_active', partial.is_active);
      if (!sets.length) throw badRequest('No changes supplied');
      sets.push('updated_at = now()');
      vals.push(req.params.id, ctx.companyId);
      const updated = await one(c, `UPDATE workflows SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND company_id = $${vals.length} RETURNING *`, vals);
      await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'workflow.updated', entity: 'workflows', entityId: String(req.params.id), summary: 'Workflow updated' });
      return updated;
    });
    res.json(row);
  }));

  router.post('/workflows/:id/toggle', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('automation:write')) throw forbidden();
    if (!UUID_RE.test(req.params.id)) throw notFound();
    const row = await tenantTx(ctx, async (c) => {
      const updated = await one(c, `UPDATE workflows SET is_active = NOT is_active, updated_at = now() WHERE id = $1 AND company_id = $2 RETURNING *`, [req.params.id, ctx.companyId]);
      if (!updated) throw notFound('Workflow not found');
      return updated;
    });
    res.json(row);
  }));

  router.delete('/workflows/:id', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('automation:write')) throw forbidden();
    if (!UUID_RE.test(req.params.id)) throw notFound();
    await tenantTx(ctx, async (c) => {
      const row = await one<Record<string, unknown>>(c, `DELETE FROM workflows WHERE id = $1 AND company_id = $2 RETURNING *`, [req.params.id, ctx.companyId]);
      if (!row) throw notFound('Workflow not found');
      await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'workflow.deleted', entity: 'workflows', entityId: String(req.params.id), summary: `Workflow "${row.name}" deleted` });
    });
    res.json({ ok: true });
  }));

  // Manually dispatch an active workflow with the supplied sample payload.
  router.post('/workflows/:id/test', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('automation:write')) throw forbidden();
    if (!UUID_RE.test(req.params.id)) throw notFound();
    const wf = await tenantTx(ctx, (c) => one<Record<string, unknown>>(c, `SELECT * FROM workflows WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]));
    if (!wf) throw notFound('Workflow not found');
    const sample = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const payload = { id: typeof sample.id === 'string' && UUID_RE.test(sample.id) ? sample.id : ctx.userId, ...sample };
    await emitEvent(ctx.companyId as string, String(wf.trigger_event), payload, ctx);
    res.status(202).json({ ok: true, message: 'Workflow dispatched; check run history for results.' });
  }));

  router.get('/runs', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('automation:read')) throw forbidden();
    const wfId = typeof req.query.workflow_id === 'string' && UUID_RE.test(req.query.workflow_id) ? req.query.workflow_id : null;
    const rows = await tenantTx(ctx, (c) => {
      const params: unknown[] = [ctx.companyId];
      let where = 'r.company_id = $1';
      if (wfId) { params.push(wfId); where += ` AND r.workflow_id = $${params.length}`; }
      return many(
        c,
        `SELECT r.*, w.name AS workflow_name FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id AND w.company_id = r.company_id WHERE ${where} ORDER BY r.created_at DESC LIMIT 100`,
        params,
      );
    });
    res.json({ data: rows });
  }));

  return router;
}
