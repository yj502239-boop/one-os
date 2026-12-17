import type { PoolClient } from 'pg';
import { hashPassword, slugify } from '../lib/crypto';
import { PLATFORM_ROLES, ROLE_DEFAULTS, ROLES } from './permissions';

export const DEFAULT_ACCOUNTS: { code: string; name: string; type: string }[] = [
  { code: '1000', name: 'Cash on Hand', type: 'asset' },
  { code: '1100', name: 'Bank Account', type: 'asset' },
  { code: '1200', name: 'Accounts Receivable', type: 'asset' },
  { code: '1300', name: 'Inventory', type: 'asset' },
  { code: '2000', name: 'Accounts Payable', type: 'liability' },
  { code: '2100', name: 'Tax Payable', type: 'liability' },
  { code: '3000', name: 'Owner Equity', type: 'equity' },
  { code: '4000', name: 'Sales Revenue', type: 'income' },
  { code: '5000', name: 'Cost of Goods Sold', type: 'expense' },
  { code: '5100', name: 'Salaries and Wages', type: 'expense' },
  { code: '5200', name: 'Rent', type: 'expense' },
  { code: '5300', name: 'Utilities', type: 'expense' },
  { code: '5400', name: 'Marketing', type: 'expense' },
  { code: '5500', name: 'Software and Subscriptions', type: 'expense' },
  { code: '5900', name: 'General Expenses', type: 'expense' },
];

export const DEFAULT_PLANS = [
  {
    code: 'starter',
    name: 'Starter',
    price_monthly: 0,
    price_yearly: 0,
    max_users: 5,
    features: ['CRM', 'Invoicing', 'Inventory', 'HR basics'],
    sort_order: 1,
  },
  {
    code: 'growth',
    name: 'Growth',
    price_monthly: 49,
    price_yearly: 490,
    max_users: 25,
    features: ['Everything in Starter', 'Accounting', 'Payroll', 'Projects', 'Workflow automation'],
    sort_order: 2,
  },
  {
    code: 'enterprise',
    name: 'Enterprise',
    price_monthly: 149,
    price_yearly: 1490,
    max_users: 250,
    features: ['Everything in Growth', 'AI Business Assistant', 'Advanced analytics', 'Priority support'],
    sort_order: 3,
  },
];

export async function seedPlans(c: PoolClient): Promise<void> {
  for (const plan of DEFAULT_PLANS) {
    await c.query(
      `INSERT INTO plans (code, name, price_monthly, price_yearly, max_users, features, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (code) DO NOTHING`,
      [plan.code, plan.name, plan.price_monthly, plan.price_yearly, plan.max_users, JSON.stringify(plan.features), plan.sort_order],
    );
  }
}

export interface ProvisionCompanyInput {
  companyName: string;
  ownerFullName: string;
  ownerEmail: string;
  ownerPassword: string;
  planCode?: string;
  currency?: string;
  timezone?: string;
  industry?: string | null;
  status?: 'trial' | 'active';
}

export interface Provisioned {
  companyId: string;
  companyName: string;
  ownerUserId: string;
  ownerEmail: string;
}

/**
 * Provision a new tenant: company row, role permission matrix, chart of
 * accounts, a default warehouse, subscription, settings and the owner user.
 * Must run inside a system transaction.
 */
export async function provisionCompany(c: PoolClient, input: ProvisionCompanyInput): Promise<Provisioned> {
  await seedPlans(c);
  const planCode = input.planCode || 'starter';
  const plan = await c.query<{ max_users: number; price_monthly: string }>('SELECT max_users, price_monthly FROM plans WHERE code = $1', [planCode]);
  const planRow = plan.rows[0];
  if (!planRow) throw new Error(`Unknown plan ${planCode}`);

  let slug = slugify(input.companyName);
  const clash = await c.query('SELECT 1 FROM companies WHERE slug = $1', [slug]);
  if (clash.rowCount) slug = `${slug}-${Math.random().toString(36).slice(2, 6)}`;

  const trialEnds = new Date(Date.now() + 14 * 24 * 3600 * 1000);
  const companyStatus = input.status || 'trial';
  const companyRes = await c.query<{ id: string }>(
    `INSERT INTO companies (name, slug, email, currency, timezone, industry, plan_code, status, trial_ends_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      input.companyName,
      slug,
      input.ownerEmail.toLowerCase(),
      input.currency || 'USD',
      input.timezone || 'UTC',
      input.industry || null,
      planCode,
      companyStatus,
      companyStatus === 'trial' ? trialEnds : null,
    ],
  );
  const companyId = companyRes.rows[0].id;

  // Role permission matrix for this tenant (fully editable by the company owner).
  for (const role of ROLES) {
    if (PLATFORM_ROLES.includes(role)) continue;
    for (const permission of ROLE_DEFAULTS[role]) {
      await c.query(
        `INSERT INTO role_permissions (company_id, role, permission, allowed) VALUES ($1, $2, $3, true)
         ON CONFLICT (company_id, role, permission) DO NOTHING`,
        [companyId, role, permission],
      );
    }
  }

  for (const acct of DEFAULT_ACCOUNTS) {
    await c.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4)', [companyId, acct.code, acct.name, acct.type]);
  }

  await c.query("INSERT INTO warehouses (company_id, name, code, status) VALUES ($1, 'Main Warehouse', 'MAIN', 'active')", [companyId]);

  await c.query(
    `INSERT INTO company_settings (company_id, key, value) VALUES ($1, 'general', $2)`,
    [
      companyId,
      JSON.stringify({
        invoicePrefix: 'INV',
        quotePrefix: 'QT',
        orderPrefix: 'SO',
        poPrefix: 'PO',
        defaultTaxRate: 0,
        fiscalYearStart: '01-01',
        dateFormat: 'YYYY-MM-DD',
      }),
    ],
  );

  const periodEnd = new Date(Date.now() + 30 * 24 * 3600 * 1000);
  await c.query(
    `INSERT INTO subscriptions (company_id, plan_code, status, billing_cycle, seats, amount, started_at, current_period_end)
     VALUES ($1, $2, $3, 'monthly', $4, $5, CURRENT_DATE, $6)`,
    [companyId, planCode, companyStatus === 'trial' ? 'trialing' : 'active', planRow.max_users, Number(planRow.price_monthly), periodEnd],
  );

  const passwordHash = await hashPassword(input.ownerPassword);
  const userRes = await c.query<{ id: string }>(
    `INSERT INTO users (company_id, email, password_hash, full_name, role, status, job_title, password_changed_at)
     VALUES ($1, $2, $3, $4, 'company_owner', 'active', 'Company Owner', now()) RETURNING id`,
    [companyId, input.ownerEmail.toLowerCase(), passwordHash, input.ownerFullName],
  );
  const ownerUserId = userRes.rows[0].id;

  await c.query(
    `INSERT INTO notifications (company_id, user_id, type, title, body, link)
     VALUES ($1, $2, 'success', 'Welcome to ONE OS', 'Your workspace is ready. Complete your company profile to get started.', '/settings')`,
    [companyId, ownerUserId],
  );

  return { companyId, companyName: input.companyName, ownerUserId, ownerEmail: input.ownerEmail.toLowerCase() };
}
