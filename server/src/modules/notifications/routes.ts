import { Router } from 'express';
import { z } from 'zod';
import { many, one, tenantTx } from '../../db/pool';
import { asyncH, forbidden, notFound, validate } from '../../http/errors';
import { requireAuth, requireCompany, type AuthContext } from '../../middleware/auth';
import { writeAudit } from '../../lib/audit';

const createSchema = z.object({
  user_id: z.string().uuid().optional(),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().max(1000).optional(),
  link: z.string().trim().max(300).optional(),
  type: z.string().trim().max(40).optional(),
});
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createNotificationsRouter(): Router {
  const router = Router();
  router.use(requireAuth(), requireCompany());
  const ctxOf = (req: { auth?: unknown }) => req.auth as AuthContext;

  router.get(
    '/',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      const unreadOnly = req.query.unread === 'true';
      const rows = await tenantTx(ctx, (c) =>
        many(
          c,
          `SELECT * FROM notifications WHERE company_id = $1 AND (user_id = $2 OR user_id IS NULL)
             ${unreadOnly ? 'AND read_at IS NULL' : ''} ORDER BY created_at DESC LIMIT 100`,
          [ctx.companyId, ctx.userId],
        ),
      );
      res.json({ data: rows });
    }),
  );

  router.get(
    '/unread-count',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      const row = await tenantTx(ctx, (c) =>
        one<{ count: string }>(c, `SELECT count(*)::text AS count FROM notifications WHERE company_id = $1 AND (user_id = $2 OR user_id IS NULL) AND read_at IS NULL`, [ctx.companyId, ctx.userId]),
      );
      res.json({ count: Number(row?.count || 0) });
    }),
  );

  router.post(
    '/',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('users:write') && !ctx.permissions.has('notifications:write')) throw forbidden();
      const body = validate(createSchema, req.body ?? {});
      const created = await tenantTx(ctx, async (c) => {
        if (body.user_id) {
          const target = await one(c, `SELECT id FROM users WHERE id = $1 AND company_id = $2`, [body.user_id, ctx.companyId]);
          if (!target) throw notFound('Recipient not found in this company');
        }
        const row = await one<Record<string, unknown>>(
          c,
          `INSERT INTO notifications (company_id, user_id, type, title, body, link) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
          [ctx.companyId, body.user_id ?? null, body.type ?? 'info', body.title, body.body ?? null, body.link ?? null],
        );
        if (!row) throw notFound('Failed to create notification');
        await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'notification.sent', entity: 'notifications', entityId: String(row.id), summary: `Notification "${body.title}" sent` });
        return row;
      });
      res.status(201).json(created);
    }),
  );

  router.post(
    '/:id/read',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!UUID_RE.test(req.params.id)) throw notFound();
      const row = await tenantTx(ctx, (c) =>
        one(c, `UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND company_id = $2 AND (user_id = $3 OR user_id IS NULL) RETURNING *`, [req.params.id, ctx.companyId, ctx.userId]),
      );
      if (!row) throw notFound('Notification not found');
      res.json(row);
    }),
  );

  router.post(
    '/read-all',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      const updated = await tenantTx(ctx, (c) =>
        many(c, `UPDATE notifications SET read_at = now() WHERE company_id = $1 AND (user_id = $2 OR user_id IS NULL) AND read_at IS NULL RETURNING id`, [ctx.companyId, ctx.userId]),
      );
      res.json({ updated: updated.length });
    }),
  );

  return router;
}
