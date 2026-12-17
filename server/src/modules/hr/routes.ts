import { Router } from 'express';
import { z } from 'zod';
import { many, one, tenantTx } from '../../db/pool';
import { asyncH, badRequest, forbidden, notFound, validate } from '../../http/errors';
import { requireAuth, requireCompany, type AuthContext } from '../../middleware/auth';
import { writeAudit } from '../../lib/audit';
import type { EventEmitter } from '../../core/crud';

const decideSchema = z.object({ decision: z.enum(['approved', 'rejected']), note: z.string().trim().max(500).optional() });

export function createHrRouter(emit: EventEmitter): Router {
  const router = Router();
  router.use(requireAuth(), requireCompany());
  const ctxOf = (req: { auth?: unknown }) => req.auth as AuthContext;

  router.get(
    '/summary',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('hr:read') && !ctx.permissions.has('attendance:read')) throw forbidden();
      const summary = await tenantTx(ctx, async (c) => {
        const headcount = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM employees WHERE company_id = $1 AND status = 'active'`, [ctx.companyId]);
        const byDept = await many(
          c,
          `SELECT COALESCE(d.name, 'Unassigned') AS department, count(e.id)::int AS count
             FROM employees e LEFT JOIN departments d ON d.id = e.department_id AND d.company_id = e.company_id
            WHERE e.company_id = $1 AND e.status = 'active' GROUP BY 1 ORDER BY 2 DESC`,
          [ctx.companyId],
        );
        const byType = await many(
          c,
          `SELECT employment_type, count(*)::int AS count FROM employees WHERE company_id = $1 AND status = 'active' GROUP BY 1 ORDER BY 2 DESC`,
          [ctx.companyId],
        );
        const pendingLeave = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM leave_requests WHERE company_id = $1 AND status = 'pending'`, [ctx.companyId]);
        const onLeaveToday = await one<{ count: string }>(
          c,
          `SELECT count(*)::text AS count FROM leave_requests WHERE company_id = $1 AND status = 'approved' AND CURRENT_DATE BETWEEN start_date AND end_date`,
          [ctx.companyId],
        );
        const attendanceToday = await many(
          c,
          `SELECT status, count(*)::int AS count FROM attendance WHERE company_id = $1 AND work_date = CURRENT_DATE GROUP BY 1 ORDER BY 1`,
          [ctx.companyId],
        );
        const payrollCost = await one<{ total: string | null }>(
          c,
          `SELECT COALESCE(sum(base_salary), 0)::text AS total FROM employees WHERE company_id = $1 AND status = 'active'`,
          [ctx.companyId],
        );
        return {
          headcount: Number(headcount?.count || 0),
          by_department: byDept,
          by_employment_type: byType,
          pending_leave: Number(pendingLeave?.count || 0),
          on_leave_today: Number(onLeaveToday?.count || 0),
          attendance_today: attendanceToday,
          monthly_base_salary_cost: Number(payrollCost?.total || 0),
        };
      });
      res.json(summary);
    }),
  );

  router.post(
    '/leave/:id/decide',
    asyncH(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.permissions.has('hr:write')) throw forbidden();
      const body = validate(decideSchema, req.body ?? {});
      const result = await tenantTx(ctx, async (c) => {
        const leave = await one<Record<string, unknown>>(c, `SELECT * FROM leave_requests WHERE id = $1 AND company_id = $2 FOR UPDATE`, [req.params.id, ctx.companyId]);
        if (!leave) throw notFound('Leave request not found');
        if (leave.status !== 'pending') throw badRequest('This leave request has already been decided');
        const updated = await one<Record<string, unknown>>(
          c,
          `UPDATE leave_requests SET status = $1, approved_by = $2, decided_at = now(), updated_at = now() WHERE id = $3 AND company_id = $4 RETURNING *`,
          [body.decision, ctx.userId, req.params.id, ctx.companyId],
        );
        const emp = await one<{ user_id: string | null; first_name: string; last_name: string }>(
          c, `SELECT user_id, first_name, last_name FROM employees WHERE id = $1 AND company_id = $2`, [leave.employee_id, ctx.companyId],
        );
        if (emp?.user_id) {
          await one(
            c,
            `INSERT INTO notifications (company_id, user_id, type, title, body, link) VALUES ($1, $2, 'leave', $3, $4, '/attendance')`,
            [ctx.companyId, emp.user_id, `Leave request ${body.decision}`, `Your ${leave.type} leave request (${leave.start_date} to ${leave.end_date}) was ${body.decision}.`],
          );
        }
        await writeAudit(c, {
          companyId: ctx.companyId, userId: ctx.userId, userEmail: ctx.email,
          action: `leave.${body.decision}`, entity: 'leave_requests', entityId: String(req.params.id),
          summary: `Leave request ${body.decision}`, details: { note: body.note ?? null },
        });
        return updated;
      });
      if (!result) throw notFound('Leave request not found');
      await emit(ctx.companyId as string, 'leave.decided', result, ctx);
      res.json(result);
    }),
  );

  return router;
}
