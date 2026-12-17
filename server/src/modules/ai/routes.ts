import { Router } from 'express';
import { z } from 'zod';
import { config } from '../../config';
import { many, one, tenantTx } from '../../db/pool';
import { asyncH, forbidden, notFound, validate } from '../../http/errors';
import { requireAuth, requireCompany, type AuthContext } from '../../middleware/auth';
import type { PoolClient } from 'pg';

const chatSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  conversation_id: z.string().uuid().optional(),
});
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function money(n: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 2 }).format(n);
  } catch {
    return `${currency} ${n.toFixed(2)}`;
  }
}

interface Metrics {
  currency: string;
  invoiced: number;
  collected: number;
  outstanding: number;
  overdueCount: number;
  expenses: number;
  customers: number;
  pipeline: number;
  openDeals: number;
  lowStock: number;
  openTasks: number;
  overdueTasks: number;
  employees: number;
  pendingLeave: number;
  inventoryValue: number;
}

async function loadMetrics(c: PoolClient, companyId: string, currency: string): Promise<Metrics> {
  const m = await one<Record<string, string>>(
    c,
    `SELECT
       (SELECT COALESCE(sum(total), 0) FROM invoices WHERE company_id = $1 AND status <> 'void')::text AS invoiced,
       (SELECT COALESCE(sum(amount), 0) FROM payments WHERE company_id = $1)::text AS collected,
       (SELECT COALESCE(sum(total - amount_paid), 0) FROM invoices WHERE company_id = $1 AND status IN ('sent','partial','overdue'))::text AS outstanding,
       (SELECT count(*) FROM invoices WHERE company_id = $1 AND (status = 'overdue' OR (due_date < CURRENT_DATE AND status IN ('sent','partial'))))::text AS overdue_count,
       (SELECT COALESCE(sum(amount), 0) FROM expenses WHERE company_id = $1 AND status IN ('approved','paid'))::text AS expenses,
       (SELECT count(*) FROM customers WHERE company_id = $1 AND status <> 'churned')::text AS customers,
       (SELECT COALESCE(sum(amount * probability / 100), 0) FROM deals WHERE company_id = $1 AND stage NOT IN ('closed_won','closed_lost'))::text AS pipeline,
       (SELECT count(*) FROM deals WHERE company_id = $1 AND stage NOT IN ('closed_won','closed_lost'))::text AS open_deals,
       (SELECT count(DISTINCT p.id) FROM products p LEFT JOIN stock_levels s ON s.product_id = p.id AND s.company_id = p.company_id WHERE p.company_id = $1 AND p.is_active AND COALESCE(s.quantity, 0) <= p.reorder_level)::text AS low_stock,
       (SELECT count(*) FROM tasks WHERE company_id = $1 AND status <> 'done')::text AS open_tasks,
       (SELECT count(*) FROM tasks WHERE company_id = $1 AND status <> 'done' AND due_date < CURRENT_DATE)::text AS overdue_tasks,
       (SELECT count(*) FROM employees WHERE company_id = $1 AND status = 'active')::text AS employees,
       (SELECT count(*) FROM leave_requests WHERE company_id = $1 AND status = 'pending')::text AS pending_leave,
       (SELECT COALESCE(sum(s.quantity * p.cost_price), 0) FROM stock_levels s JOIN products p ON p.id = s.product_id AND p.company_id = s.company_id WHERE s.company_id = $1)::text AS inventory_value`,
    [companyId],
  );
  return {
    currency,
    invoiced: Number(m?.invoiced || 0),
    collected: Number(m?.collected || 0),
    outstanding: Number(m?.outstanding || 0),
    overdueCount: Number(m?.overdue_count || 0),
    expenses: Number(m?.expenses || 0),
    customers: Number(m?.customers || 0),
    pipeline: Number(m?.pipeline || 0),
    openDeals: Number(m?.open_deals || 0),
    lowStock: Number(m?.low_stock || 0),
    openTasks: Number(m?.open_tasks || 0),
    overdueTasks: Number(m?.overdue_tasks || 0),
    employees: Number(m?.employees || 0),
    pendingLeave: Number(m?.pending_leave || 0),
    inventoryValue: Number(m?.inventory_value || 0),
  };
}

function matches(q: string, words: string[]): boolean {
  return words.some((w) => q.includes(w));
}

async function builtinAnswer(c: PoolClient, companyId: string, metricInput: Metrics, question: string): Promise<string> {
  const q = question.toLowerCase();
  const cur = metricInput.currency;

  if (matches(q, ['hello', 'hi ', 'hey', 'help', 'what can you do', 'capabilities']) || q.trim().length < 4) {
    return [
      'I am the ONE OS AI Business Assistant. I answer from your live company data. Try asking:',
      '- "What is our outstanding receivables and who owes the most?"',
      '- "Show me revenue this year and the last 6 months."',
      '- "Which products are low on stock?"',
      '- "Summarize our sales pipeline."',
      '- "What is our payroll cost for the latest run?"',
      '- "List overdue tasks and pending leave requests."',
    ].join('\n');
  }

  if (matches(q, ['receiv', 'outstanding', 'unpaid', 'overdue invoice', 'who owes', 'ar ', 'aging', 'collect'])) {
    const rows = await many<{ number: string; customer_name: string | null; balance: number; days_past_due: number }>(
      c,
      `SELECT i.number, c.name AS customer_name, (i.total - i.amount_paid)::float AS balance,
              GREATEST(0, CURRENT_DATE - COALESCE(i.due_date, i.issue_date))::int AS days_past_due
         FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id AND c.company_id = i.company_id
        WHERE i.company_id = $1 AND i.status IN ('sent','partial','overdue') AND i.total > i.amount_paid
        ORDER BY days_past_due DESC, balance DESC LIMIT 8`,
      [companyId],
    );
    const lines = [
      `Total outstanding receivables: **${money(metricInput.outstanding, cur)}** across ${rows.length ? 'open invoices' : 'no open balances'}.`,
      `${metricInput.overdueCount} invoice(s) are overdue.`,
    ];
    if (rows.length) {
      lines.push('', 'Largest balances:');
      for (const r of rows) lines.push(`- ${r.number} — ${r.customer_name || 'Unassigned customer'} — ${money(Number(r.balance), cur)}${r.days_past_due > 0 ? ` (${r.days_past_due} days past due)` : ' (not yet due)'}`);
    }
    return lines.join('\n');
  }

  if (matches(q, ['top customer', 'best customer', 'customers owe', 'who buys', 'customer revenue', 'sales by customer'])) {
    const rows = await many<{ name: string; invoiced: number; collected: number; invoices: number }>(
      c,
      `SELECT c.name, COALESCE(sum(i.total), 0)::float AS invoiced, COALESCE(sum(i.amount_paid), 0)::float AS collected, count(i.id)::int AS invoices
         FROM invoices i JOIN customers c ON c.id = i.customer_id AND c.company_id = i.company_id
        WHERE i.company_id = $1 AND i.status <> 'void'
        GROUP BY c.id, c.name ORDER BY invoiced DESC LIMIT 5`,
      [companyId],
    );
    if (!rows.length) return 'No invoiced sales yet — once you issue invoices, I can rank your top customers.';
    return ['Top customers by invoiced revenue:', ...rows.map((r, i) => `${i + 1}. ${r.name} — ${money(Number(r.invoiced), cur)} invoiced, ${money(Number(r.collected), cur)} collected (${r.invoices} invoices)`), '', `Total invoiced to date: ${money(metricInput.invoiced, cur)}.`].join('\n');
  }

  if (matches(q, ['revenue', 'sales', 'profit', 'p&l', 'pnl', 'income', 'collected', 'invoice total', 'monthly'])) {
    const monthly = await many<{ month: string; invoiced: number; collected: number }>(
      c,
      `WITH months AS (SELECT generate_series(date_trunc('month', CURRENT_DATE) - interval '5 months', date_trunc('month', CURRENT_DATE), interval '1 month')::date AS m)
       SELECT to_char(m, 'YYYY-MM') AS month,
              COALESCE((SELECT sum(total) FROM invoices i WHERE i.company_id = $1 AND date_trunc('month', i.issue_date) = m AND i.status <> 'void'), 0)::float AS invoiced,
              COALESCE((SELECT sum(amount) FROM payments p WHERE p.company_id = $1 AND date_trunc('month', p.paid_at) = m), 0)::float AS collected
         FROM months ORDER BY m`,
      [companyId],
    );
    const gross = metricInput.invoiced - metricInput.expenses;
    return [
      `Revenue snapshot (${cur}):`,
      `- Invoiced (non-void): ${money(metricInput.invoiced, cur)}`,
      `- Collected payments: ${money(metricInput.collected, cur)}`,
      `- Outstanding: ${money(metricInput.outstanding, cur)}`,
      `- Recorded expenses (approved/paid): ${money(metricInput.expenses, cur)}`,
      `- Simple margin before payroll & tax: ${money(gross, cur)}`,
      '',
      'Last 6 months:',
      ...monthly.map((m) => `- ${m.month}: invoiced ${money(Number(m.invoiced), cur)}, collected ${money(Number(m.collected), cur)}`),
    ].join('\n');
  }

  if (matches(q, ['pipeline', 'deal', 'lead', 'crm', 'opportunit'])) {
    const stages = await many<{ stage: string; deals: number; value: number }>(
      c,
      `SELECT stage, count(*)::int AS deals, COALESCE(sum(amount), 0)::float AS value FROM deals WHERE company_id = $1 GROUP BY stage ORDER BY value DESC`,
      [companyId],
    );
    const leads = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM leads WHERE company_id = $1 AND status NOT IN ('converted','lost')`, [companyId]);
    const lines = [
      `Weighted pipeline value: **${money(metricInput.pipeline, cur)}** across ${metricInput.openDeals} open deals.`,
      `${Number(leads?.count || 0)} active leads are not yet converted or lost.`,
    ];
    if (stages.length) {
      lines.push('', 'By stage:');
      for (const s of stages) lines.push(`- ${s.stage}: ${s.deals} deal(s), ${money(Number(s.value), cur)}`);
    }
    return lines.join('\n');
  }

  if (matches(q, ['stock', 'inventor', 'warehouse', 'low on', 'reorder', 'out of stock'])) {
    const low = await many<{ sku: string | null; name: string; on_hand: number; reorder_level: number }>(
      c,
      `SELECT p.sku, p.name, COALESCE(sum(s.quantity), 0)::float AS on_hand, p.reorder_level::float AS reorder_level
         FROM products p LEFT JOIN stock_levels s ON s.product_id = p.id AND s.company_id = p.company_id
        WHERE p.company_id = $1 AND p.is_active
        GROUP BY p.id, p.sku, p.name, p.reorder_level HAVING COALESCE(sum(s.quantity), 0) <= p.reorder_level
        ORDER BY on_hand ASC LIMIT 10`,
      [companyId],
    );
    const lines = [
      `Inventory value at cost: **${money(metricInput.inventoryValue, cur)}**. ${metricInput.lowStock} product(s) at or below reorder level.`,
    ];
    if (low.length) {
      lines.push('', 'Low stock items:');
      for (const p of low) lines.push(`- ${p.name}${p.sku ? ` (${p.sku})` : ''}: ${Number(p.on_hand)} on hand, reorder level ${Number(p.reorder_level)}`);
    }
    return lines.join('\n');
  }

  if (matches(q, ['payroll', 'salary', 'salaries', 'payslip', 'net pay'])) {
    const run = await one<Record<string, unknown>>(c, `SELECT id, period_year, period_month, status, total_gross::float, total_deductions::float, total_net::float, employee_count, created_at FROM payroll_runs WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`, [companyId]);
    if (!run) return 'No payroll runs have been generated yet. Create one from Payroll → New run.';
    return [
      `Latest payroll run: ${run.period_month}/${run.period_year} (status: ${run.status}).`,
      `- Employees: ${run.employee_count}`,
      `- Gross: ${money(Number(run.total_gross), cur)}`,
      `- Deductions: ${money(Number(run.total_deductions), cur)}`,
      `- Net payable: ${money(Number(run.total_net), cur)}`,
      `${metricInput.employees} active employee(s) on record; ${metricInput.pendingLeave} leave request(s) awaiting decision.`,
    ].join('\n');
  }

  if (matches(q, ['employee', 'headcount', 'attendance', 'leave', 'hr', 'staff', 'absent'])) {
    const absent = await one<{ count: string }>(c, `SELECT count(*)::text AS count FROM attendance WHERE company_id = $1 AND work_date = CURRENT_DATE AND status = 'absent'`, [companyId]);
    const lines = [
      `Headcount: **${metricInput.employees} active employee(s)**.`,
      `- Pending leave requests: ${metricInput.pendingLeave}`,
      `- Absent today (recorded): ${Number(absent?.count || 0)}`,
    ];
    if (metricInput.pendingLeave) {
      const pending = await many<{ full_name: string; leave_type: string; start_date: string; end_date: string }>(
        c,
        `SELECT e.full_name, l.leave_type, to_char(l.start_date, 'YYYY-MM-DD') AS start_date, to_char(l.end_date, 'YYYY-MM-DD') AS end_date
           FROM leave_requests l JOIN employees e ON e.id = l.employee_id AND e.company_id = l.company_id
          WHERE l.company_id = $1 AND l.status = 'pending' ORDER BY l.start_date LIMIT 5`,
        [companyId],
      );
      for (const p of pending) lines.push(`- ${p.full_name}: ${p.leave_type} ${p.start_date} → ${p.end_date}`);
    }
    return lines.join('\n');
  }

  if (matches(q, ['expense', 'spend', 'cost', 'spending'])) {
    const byCat = await many<{ category: string; total: number }>(c,
      `SELECT category, COALESCE(sum(amount), 0)::float AS total FROM expenses WHERE company_id = $1 AND status IN ('approved','paid') GROUP BY category ORDER BY total DESC LIMIT 8`, [companyId]);
    const lines = [`Total approved/paid expenses: **${money(metricInput.expenses, cur)}**.`];
    if (byCat.length) {
      lines.push('', 'By category:');
      for (const e of byCat) lines.push(`- ${e.category}: ${money(Number(e.total), cur)}`);
    }
    return lines.join('\n');
  }

  if (matches(q, ['task', 'project', 'overdue work', 'todo', 'to-do'])) {
    const projects = await many<{ name: string; status: string; progress: number }>(c,
      `SELECT name, status, progress::float FROM projects WHERE company_id = $1 AND status NOT IN ('completed','cancelled') ORDER BY end_date NULLS LAST LIMIT 6`, [companyId]);
    const lines = [
      `Tasks: ${metricInput.openTasks} open, ${metricInput.overdueTasks} overdue.`,
    ];
    if (projects.length) {
      lines.push('', 'Active projects:');
      for (const p of projects) lines.push(`- ${p.name} (${p.status}, ${Math.round(Number(p.progress))}% complete)`);
    }
    return lines.join('\n');
  }

  if (matches(q, ['journal', 'ledger', 'accounting', 'trial balance', 'balance sheet', 'posting'])) {
    const j = await many<{ number: string; entry_date: string; description: string; status: string; total_debit: number }>(c,
      `SELECT j.number, to_char(j.entry_date, 'YYYY-MM-DD') AS entry_date, j.description, j.status,
              COALESCE((SELECT sum(debit) FROM journal_lines l WHERE l.journal_id = j.id AND l.company_id = j.company_id), 0)::float AS total_debit
         FROM journals j WHERE j.company_id = $1 ORDER BY j.created_at DESC LIMIT 5`, [companyId]);
    if (!j.length) return 'No journal entries have been recorded yet. Use Accounting → Journals to post double-entry entries.';
    return ['Recent journal entries:', ...j.map((r) => `- ${r.number} (${r.entry_date}, ${r.status}): ${r.description} — ${money(Number(r.total_debit), cur)}`), '', `Outstanding receivables: ${money(metricInput.outstanding, cur)}; expenses: ${money(metricInput.expenses, cur)}.`].join('\n');
  }

  // Default: executive summary
  return [
    `Here is the current ONE OS snapshot for your company (${cur}):`,
    `- Invoiced: ${money(metricInput.invoiced, cur)} • Collected: ${money(metricInput.collected, cur)} • Outstanding: ${money(metricInput.outstanding, cur)} (${metricInput.overdueCount} overdue)`,
    `- Approved expenses: ${money(metricInput.expenses, cur)}`,
    `- Customers: ${metricInput.customers} • Pipeline: ${money(metricInput.pipeline, cur)} across ${metricInput.openDeals} open deals`,
    `- Inventory at cost: ${money(metricInput.inventoryValue, cur)} • Low stock products: ${metricInput.lowStock}`,
    `- Employees: ${metricInput.employees} • Pending leave: ${metricInput.pendingLeave} • Open tasks: ${metricInput.openTasks} (${metricInput.overdueTasks} overdue)`,
    '',
    'Ask me about receivables, revenue, pipeline, inventory, payroll, HR, expenses, projects or journal entries.',
  ].join('\n');
}

async function askLocalModel(question: string, context: string): Promise<string | null> {
  if (!config.aiProviderUrl) return null;
  const url = `${config.aiProviderUrl.replace(/\/$/, '')}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...(config.aiApiKey ? { Authorization: `Bearer ${config.aiApiKey}` } : {}) },
      body: JSON.stringify({
        model: config.aiModel || 'llama3',
        temperature: 0.2,
        max_tokens: 600,
        messages: [
          { role: 'system', content: `You are the ONE OS AI Business Assistant. Answer using only the live company figures provided by the user. Be concise, use plain text with short bullet points, and never invent numbers.\n\nLIVE COMPANY DATA:\n${context}` },
          { role: 'user', content: question },
        ],
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const reply = data.choices?.[0]?.message?.content?.trim();
    return reply || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function createAiRouter(): Router {
  const router = Router();
  router.use(requireAuth(), requireCompany());
  const ctxOf = (req: { auth?: unknown }) => req.auth as AuthContext;

  router.get('/conversations', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('ai:read')) throw forbidden();
    const rows = await tenantTx(ctx, (c) =>
      many(c, `SELECT id, title, created_at, updated_at, (SELECT count(*)::int FROM ai_messages m WHERE m.conversation_id = ai_conversations.id AND m.company_id = $1) AS message_count FROM ai_conversations WHERE company_id = $1 AND user_id = $2 ORDER BY updated_at DESC LIMIT 50`, [ctx.companyId, ctx.userId]),
    );
    res.json({ data: rows });
  }));

  router.get('/conversations/:id/messages', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('ai:read')) throw forbidden();
    if (!UUID_RE.test(req.params.id)) throw notFound();
    const data = await tenantTx(ctx, async (c) => {
      const conv = await one(c, `SELECT id, title, created_at, updated_at FROM ai_conversations WHERE id = $1 AND company_id = $2 AND user_id = $3`, [req.params.id, ctx.companyId, ctx.userId]);
      if (!conv) throw notFound('Conversation not found');
      const messages = await many(c, `SELECT id, role, content, created_at FROM ai_messages WHERE conversation_id = $1 AND company_id = $2 ORDER BY created_at ASC LIMIT 200`, [req.params.id, ctx.companyId]);
      return { conversation: conv, messages };
    });
    res.json(data);
  }));

  router.delete('/conversations/:id', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('ai:read')) throw forbidden();
    if (!UUID_RE.test(req.params.id)) throw notFound();
    await tenantTx(ctx, async (c) => {
      const row = await one(c, `DELETE FROM ai_conversations WHERE id = $1 AND company_id = $2 AND user_id = $3 RETURNING id`, [req.params.id, ctx.companyId, ctx.userId]);
      if (!row) throw notFound('Conversation not found');
    });
    res.json({ ok: true });
  }));

  router.post('/chat', asyncH(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.permissions.has('ai:read')) throw forbidden();
    const body = validate(chatSchema, req.body ?? {});
    const company = await tenantTx(ctx, (c) => one<{ currency: string; name: string }>(c, `SELECT currency, name FROM companies WHERE id = $1`, [ctx.companyId]));
    const currency = company?.currency || 'USD';

    const result = await tenantTx(ctx, async (c) => {
      let conversationId = body.conversation_id ?? null;
      if (conversationId) {
        const conv = await one(c, `SELECT id FROM ai_conversations WHERE id = $1 AND company_id = $2 AND user_id = $3`, [conversationId, ctx.companyId, ctx.userId]);
        if (!conv) throw notFound('Conversation not found');
      } else {
        const title = body.message.length > 60 ? `${body.message.slice(0, 57)}...` : body.message;
        const created = await one<{ id: string }>(c, `INSERT INTO ai_conversations (company_id, user_id, title) VALUES ($1, $2, $3) RETURNING id`, [ctx.companyId, ctx.userId, title]);
        conversationId = created!.id;
      }
      await c.query(`INSERT INTO ai_messages (company_id, conversation_id, role, content) VALUES ($1, $2, 'user', $3)`, [ctx.companyId, conversationId, body.message]);

      const metrics = await loadMetrics(c, ctx.companyId as string, currency);
      let reply: string | null = null;
      let engine: 'local-llm' | 'builtin' = 'builtin';
      if (config.aiProviderUrl) {
        const context = `Company: ${company?.name || 'Company'}\nCurrency: ${currency}\nInvoiced: ${metrics.invoiced}\nCollected: ${metrics.collected}\nOutstanding: ${metrics.outstanding}\nOverdue invoices: ${metrics.overdueCount}\nApproved expenses: ${metrics.expenses}\nCustomers: ${metrics.customers}\nWeighted pipeline: ${metrics.pipeline} across ${metrics.openDeals} open deals\nInventory at cost: ${metrics.inventoryValue}\nLow stock products: ${metrics.lowStock}\nEmployees: ${metrics.employees}\nPending leave: ${metrics.pendingLeave}\nOpen tasks: ${metrics.openTasks} (${metrics.overdueTasks} overdue)`;
        const local = await askLocalModel(body.message, context);
        if (local) {
          reply = local;
          engine = 'local-llm';
        }
      }
      if (!reply) reply = await builtinAnswer(c, ctx.companyId as string, metrics, body.message);

      const saved = await one<Record<string, unknown>>(
        c,
        `INSERT INTO ai_messages (company_id, conversation_id, role, content) VALUES ($1, $2, 'assistant', $3) RETURNING id, role, content, created_at`,
        [ctx.companyId, conversationId, reply],
      );
      await c.query(`UPDATE ai_conversations SET updated_at = now() WHERE id = $1 AND company_id = $2`, [conversationId, ctx.companyId]);
      return { conversation_id: conversationId, message: saved, engine };
    });
    res.status(201).json(result);
  }));

  return router;
}
