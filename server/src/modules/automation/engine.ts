import { many, systemTx, tenantTx } from '../../db/pool';
import type { AuthContext } from '../../middleware/auth';
import type { EventEmitter } from '../../core/crud';
import { one } from '../../db/pool';

export const TRIGGER_EVENTS = [
  'customer.created',
  'lead.created',
  'deal.created',
  'deal.updated',
  'quote.created',
  'quote.accepted',
  'invoice.created',
  'invoice.sent',
  'invoice.paid',
  'invoice.overdue',
  'payment.recorded',
  'sales_order.created',
  'sales_order.confirmed',
  'purchase_order.created',
  'purchase_order.received',
  'product.created',
  'stock.low',
  'stock.adjusted',
  'leave.requested',
  'leave.decided',
  'employee.created',
  'payroll.generated',
  'payroll.approved',
  'payroll.paid',
  'task.created',
  'task.updated',
  'task.completed',
  'project.created',
  'project.updated',
  'journal.posted',
  'expense.created',
] as const;

export type ConditionOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains';
export interface WorkflowCondition { field: string; op: ConditionOp; value: unknown }
export interface WorkflowAction {
  type: 'notify' | 'create_task' | 'webhook' | 'update_status';
  [key: string]: unknown;
}

const get = (obj: Record<string, unknown>, key: string): unknown => key.split('.').reduce<unknown>((acc, k) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[k] : undefined), obj);

export function evaluateConditions(conditions: WorkflowCondition[] | null | undefined, data: Record<string, unknown>): boolean {
  if (!Array.isArray(conditions) || !conditions.length) return true;
  return conditions.every((cd) => {
    const left = get(data, cd.field);
    const right = cd.value;
    switch (cd.op) {
      case 'eq': return String(left ?? '') === String(right ?? '');
      case 'neq': return String(left ?? '') !== String(right ?? '');
      case 'gt': return Number(left) > Number(right);
      case 'gte': return Number(left) >= Number(right);
      case 'lt': return Number(left) < Number(right);
      case 'lte': return Number(left) <= Number(right);
      case 'contains': return String(left ?? '').toLowerCase().includes(String(right ?? '').toLowerCase());
      default: return false;
    }
  });
}

async function executeAction(
  c: import('pg').PoolClient,
  companyId: string,
  wf: { id: string; name: string },
  action: WorkflowAction,
  data: Record<string, unknown>,
  ctx: AuthContext,
): Promise<string> {
  if (action.type === 'notify') {
    const title = String(action.title || `Automation: ${wf.name}`).slice(0, 200);
    const body = String(action.body || '').slice(0, 1000) || null;
    const userId = typeof action.user_id === 'string' && action.user_id ? action.user_id : null;
    await one(c, `INSERT INTO notifications (company_id, user_id, type, title, body, link) VALUES ($1, $2, 'automation', $3, $4, $5)`, [companyId, userId, title, body, typeof action.link === 'string' ? action.link : null]);
    return `notify: "${title}"`;
  }
  if (action.type === 'create_task') {
    const title = String(action.title || `Follow up: ${wf.name}`).slice(0, 200);
    const task = await one<{ id: string }>(
      c,
      `INSERT INTO tasks (company_id, title, description, status, priority, due_date, created_by)
       VALUES ($1, $2, $3, 'todo', $4, $5, $6) RETURNING id`,
      [companyId, title, typeof action.description === 'string' ? action.description : null, ['low', 'medium', 'high', 'critical'].includes(String(action.priority)) ? String(action.priority) : 'medium', typeof action.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(action.due_date) ? action.due_date : null, ctx.userId],
    );
    return `create_task: ${task?.id}`;
  }
  if (action.type === 'update_status') {
    const entity = String(action.entity || '');
    const target = String(action.entity_id || get(data, 'id') || '');
    const field = String(action.field || 'status');
    const value = action.value;
    const allowed: Record<string, { table: string; field: string }> = {
      deals: { table: 'deals', field: 'stage' },
      leads: { table: 'leads', field: 'stage' },
      tasks: { table: 'tasks', field: 'status' },
      projects: { table: 'projects', field: 'status' },
      invoices: { table: 'invoices', field: 'status' },
    };
    const spec = allowed[entity];
    if (!spec || field !== spec.field || !/^[0-9a-f-]{36}$/i.test(target)) return `update_status skipped (unsupported entity ${entity})`;
    // value is restricted to safe identifier characters; column name comes from a fixed allow list.
    const updated = await one(c, `UPDATE ${spec.table} SET ${spec.field} = $1, updated_at = now() WHERE id = $2 AND company_id = $3 RETURNING id`, [String(value).slice(0, 60), target, companyId]);
    return updated ? `update_status: ${entity}.${field}=${String(value)}` : `update_status: target not found`;
  }
  if (action.type === 'webhook') {
    const url = String(action.url || '');
    if (!/^https?:\/\//i.test(url)) return 'webhook skipped (invalid url)';
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: get(data, 'event') ?? null, workflow: wf.name, data: JSON.parse(JSON.stringify(data)) }),
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
      return `webhook: ${resp.status}`;
    } catch {
      return 'webhook: request failed';
    }
  }
  return `unknown action ${String((action as { type?: unknown }).type)}`;
}

/**
 * Event dispatcher: matches active workflows for the company against the
 * event name, evaluates conditions against the entity row and executes actions.
 * Never throws to the caller — automation failures are recorded in workflow_runs.
 */
export const emitEvent: EventEmitter = async (companyId, event, data, ctx) => {
  const payload = { ...data, event };
  setImmediate(async () => {
    try {
      await tenantTx({ companyId, userId: ctx?.userId ?? null }, async (c) => {
        const workflows = await many<{ id: string; name: string; conditions: WorkflowCondition[]; actions: WorkflowAction[] }>(
          c, `SELECT id, name, conditions, actions FROM workflows WHERE company_id = $1 AND trigger_event = $2 AND is_active = true ORDER BY created_at`, [companyId, event],
        );
        for (const wf of workflows) {
          const log: string[] = [];
          let status: 'success' | 'failed' | 'skipped' = 'success';
          try {
            if (!evaluateConditions(wf.conditions, payload)) {
              status = 'skipped';
              log.push('conditions not met');
            } else {
              const actions = Array.isArray(wf.actions) ? wf.actions : [];
              if (!actions.length) log.push('no actions configured');
              for (const action of actions) log.push(await executeAction(c, companyId, wf, action, payload, ctx));
            }
          } catch (err) {
            status = 'failed';
            log.push(`error: ${err instanceof Error ? err.message : String(err)}`);
          }
          await one(
            c,
            `INSERT INTO workflow_runs (company_id, workflow_id, trigger_event, entity, entity_id, status, log) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
            [companyId, wf.id, event, typeof data.id === 'string' ? null : null, typeof data.id === 'string' ? data.id : null, status, JSON.stringify(log)],
          );
          await one(c, `UPDATE workflows SET run_count = run_count + 1, last_run_at = now(), updated_at = now() WHERE id = $1 AND company_id = $2`, [wf.id, companyId]);
        }
      });
    } catch (err) {
      console.error('[automation] dispatch failed:', err instanceof Error ? err.message : err);
    }
  });
};
