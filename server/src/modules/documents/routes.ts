import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { many, one, tenantTx } from '../../db/pool';
import { asyncH, badRequest, forbidden, notFound, validate } from '../../http/errors';
import { requireAuth, requireCompany, type AuthContext } from '../../middleware/auth';
import { writeAudit } from '../../lib/audit';
import { config } from '../../config';

const uploadSchema = z.object({
  name: z.string().trim().min(1).max(255),
  category: z.string().trim().max(80).default('general'),
  mime_type: z.string().trim().max(120).optional(),
  content_base64: z.string().min(1),
  entity_type: z.string().trim().max(80).optional(),
  entity_id: z.string().trim().max(120).optional(),
  tags: z.array(z.string().trim().max(40)).max(20).optional(),
});

const MAX_BYTES = 5 * 1024 * 1024; // 5 MB per document
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeStoragePath(companyId: string, key: string): string {
  const root = path.resolve(config.storageDir);
  const p = path.resolve(root, companyId, key);
  if (!p.startsWith(root + path.sep)) throw badRequest('Invalid storage path');
  return p;
}

export function createDocumentsRouter(): Router {
  const router = Router();
  router.use(requireAuth(), requireCompany());
  const ctxOf = (req: { auth?: unknown }) => req.auth as AuthContext;

  router.get(
    '/',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('documents:read')) throw forbidden();
      const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
      const category = typeof req.query.category === 'string' ? req.query.category.slice(0, 80) : '';
      const entityType = typeof req.query.entity_type === 'string' ? req.query.entity_type.slice(0, 80) : '';
      const rows = await tenantTx(ctx, (c) => {
        const params: unknown[] = [ctx.companyId];
        let where = 'company_id = $1';
        if (search) { params.push(`%${search}%`); where += ` AND (name ILIKE $${params.length} OR category ILIKE $${params.length})`; }
        if (category) { params.push(category); where += ` AND category = $${params.length}`; }
        if (entityType) { params.push(entityType); where += ` AND entity_type = $${params.length}`; }
        return many(c, `SELECT id, company_id, name, category, mime_type, size_bytes, entity_type, entity_id, tags, uploaded_by, created_at FROM documents WHERE ${where} ORDER BY created_at DESC LIMIT 200`, params);
      });
      res.json({ data: rows });
    }),
  );

  router.post(
    '/',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('documents:write')) throw forbidden();
      const body = validate(uploadSchema, req.body ?? {});
      let buffer: Buffer;
      try {
        buffer = Buffer.from(body.content_base64.replace(/^data:[^;]+;base64,/, ''), 'base64');
      } catch {
        throw badRequest('File content must be valid base64');
      }
      if (!buffer.length) throw badRequest('File is empty');
      if (buffer.length > MAX_BYTES) throw badRequest('File exceeds the 5 MB limit');
      const key = `${crypto.randomUUID()}`;
      const target = safeStoragePath(ctx.companyId as string, key);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buffer);
      try {
        const doc = await tenantTx(ctx, async (c) => {
          const created = await one<Record<string, unknown>>(
            c,
            `INSERT INTO documents (company_id, name, category, mime_type, size_bytes, storage_key, entity_type, entity_id, tags, uploaded_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
            [ctx.companyId, body.name, body.category, body.mime_type ?? 'application/octet-stream', buffer.length, key, body.entity_type ?? null, body.entity_id ?? null, body.tags ?? [], ctx.userId],
          );
          if (!created) throw badRequest('Failed to store document');
          await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'document.uploaded', entity: 'documents', entityId: String(created.id), summary: `Document "${body.name}" uploaded (${buffer.length} bytes)` });
          return created;
        });
        res.status(201).json(doc);
      } catch (err) {
        fs.rmSync(target, { force: true });
        throw err;
      }
    }),
  );

  router.get(
    '/:id/download',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('documents:read')) throw forbidden();
      if (!UUID_RE.test(req.params.id)) throw notFound();
      const doc = await tenantTx(ctx, (c) => one<Record<string, unknown>>(c, `SELECT * FROM documents WHERE id = $1 AND company_id = $2`, [req.params.id, ctx.companyId]));
      if (!doc || !doc.storage_key) throw notFound('Document not found');
      const file = safeStoragePath(ctx.companyId as string, String(doc.storage_key));
      if (!fs.existsSync(file)) throw notFound('Stored file is missing');
      res.setHeader('Content-Type', String(doc.mime_type || 'application/octet-stream'));
      res.setHeader('Content-Disposition', `attachment; filename="${String(doc.name).replace(/[^a-zA-Z0-9._-]/g, '_')}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      fs.createReadStream(file).pipe(res);
    }),
  );

  router.delete(
    '/:id',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('documents:write')) throw forbidden();
      if (!UUID_RE.test(req.params.id)) throw notFound();
      const key = await tenantTx(ctx, async (c) => {
        const doc = await one<Record<string, unknown>>(c, `DELETE FROM documents WHERE id = $1 AND company_id = $2 RETURNING *`, [req.params.id, ctx.companyId]);
        if (!doc) throw notFound('Document not found');
        await writeAudit(c, { companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email, action: 'document.deleted', entity: 'documents', entityId: String(req.params.id), summary: `Document "${doc.name}" deleted` });
        return doc.storage_key ? String(doc.storage_key) : null;
      });
      if (key) fs.rmSync(safeStoragePath(ctx.companyId as string, key), { force: true });
      res.json({ ok: true });
    }),
  );

  return router;
}
