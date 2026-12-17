import crypto from 'node:crypto';
import { config } from '../config';
import { migrate } from './migrate';
import { closePool, systemTx } from './pool';
import { provisionCompany, seedPlans } from '../core/provision';
import { hashPassword } from '../lib/crypto';
import type { PoolClient } from 'pg';

function devPassword(label: string, envValue: string | undefined): string {
  if (envValue && envValue.length >= 10) return envValue;
  const generated = `OneOS-${crypto.randomBytes(9).toString('base64url')}`;
  // eslint-disable-next-line no-console
  console.log(`[ONE OS] generated ${label} password (shown once): ${generated}`);
  return generated;
}

async function seedDemoData(c: PoolClient, companyId: string): Promise<void> {
  const customers: Array<[string, string, string, string, string, string]> = [
    ['Acme Corporation', 'business', 'billing@acme.example', '+1 555 0100', 'New York', 'United States'],
    ['Globex Industries', 'business', 'ap@globex.example', '+1 555 0142', 'Chicago', 'United States'],
    ['Initech Solutions', 'business', 'finance@initech.example', '+1 555 0187', 'Austin', 'United States'],
    ['Soylent Retail', 'individual', 'hello@soylent.example', '+1 555 0111', 'Seattle', 'United States'],
  ];
  const customerIds: string[] = [];
  for (const [name, type, email, phone, city, country] of customers) {
    const res = await c.query<{ id: string }>(
      `INSERT INTO customers (company_id, name, type, email, phone, city, country, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'active') RETURNING id`,
      [companyId, name, type, email, phone, city, country],
    );
    customerIds.push(res.rows[0].id);
  }

  const warehouse = await c.query<{ id: string }>("SELECT id FROM warehouses WHERE company_id = $1 ORDER BY created_at LIMIT 1", [companyId]);
  const warehouseId = warehouse.rows[0]?.id;
  if (warehouseId) {
    await c.query("UPDATE warehouses SET name = 'Main Warehouse' WHERE id = $1", [warehouseId]);
  }

  const products: Array<[string, string, string, string, string, number, number, number, number]> = [
    ['SKU-1001', 'Enterprise ERP License (Annual)', 'Software', 'service', 'license', 0, 4900, 0, 0],
    ['SKU-1002', 'Cloud Server Rack Unit', 'Hardware', 'good', 'unit', 1450, 2600, 5, 10],
    ['SKU-1003', 'Barcode Scanner Pro', 'Hardware', 'good', 'unit', 85, 189, 5, 25],
    ['SKU-1004', 'Thermal Receipt Printer', 'Hardware', 'good', 'unit', 110, 245, 5, 15],
    ['SKU-1005', 'Onboarding & Training', 'Services', 'service', 'hour', 0, 150, 0, 0],
  ];
  const productIds: string[] = [];
  const stockSeed = [40, 12, 30];
  let goodIndex = 0;
  for (const [sku, name, category, type, unit, cost, sale, tax, reorder] of products) {
    const res = await c.query<{ id: string }>(
      `INSERT INTO products (company_id, sku, name, category, type, unit, cost_price, sale_price, tax_rate, reorder_level, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true) RETURNING id`,
      [companyId, sku, name, category, type, unit, cost, sale, tax, reorder],
    );
    const pid = res.rows[0].id;
    productIds.push(pid);
    if (type === 'good' && warehouseId) {
      const qty = stockSeed[goodIndex] ?? 20;
      goodIndex += 1;
      await c.query(
        'INSERT INTO stock_levels (company_id, product_id, warehouse_id, quantity) VALUES ($1, $2, $3, $4)',
        [companyId, pid, warehouseId, qty],
      );
      await c.query(
        `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes)
         VALUES ($1, $2, $3, 'in', $4, 'SEED', 'Opening stock balance')`,
        [companyId, pid, warehouseId, qty],
      );
    } else if (type === 'good' && warehouseId) {
      await c.query('INSERT INTO stock_levels (company_id, product_id, warehouse_id, quantity) VALUES ($1, $2, $3, 0)', [companyId, pid, warehouseId]);
    }
  }

  // One issued invoice (sent, unpaid) for realistic dashboard/report data.
  const inv = await c.query<{ id: string }>(
    `INSERT INTO invoices (company_id, number, customer_id, status, issue_date, due_date, subtotal, tax_total, total, amount_paid, currency, notes)
     VALUES ($1, 'INV-0001', $2, 'sent', CURRENT_DATE, CURRENT_DATE + INTERVAL '14 days', $3, $4, $5, 0, 'USD', 'Annual license renewal')
     RETURNING id`,
    [companyId, customerIds[0], 4900 + 2 * 2600, 2 * 2600 * 0.05, 4900 + 2 * 2600 + 2 * 2600 * 0.05],
  );
  const invoiceId = inv.rows[0].id;
  await c.query(
    `INSERT INTO invoice_items (company_id, invoice_id, product_id, description, quantity, unit_price, tax_rate, amount)
     VALUES ($1, $2, $3, 'Enterprise ERP License (Annual)', 1, 4900, 0, 4900)`,
    [companyId, invoiceId, productIds[0]],
  );
  await c.query(
    `INSERT INTO invoice_items (company_id, invoice_id, product_id, description, quantity, unit_price, tax_rate, amount)
     VALUES ($1, $2, $3, 'Cloud Server Rack Unit', 2, 2600, 5, 5200)`,
    [companyId, invoiceId, productIds[1]],
  );

  // A couple of CRM records + projects/tasks so every module has something to show.
  await c.query(
    `INSERT INTO leads (company_id, name, company_name, email, phone, source, stage, estimated_value, notes)
     VALUES ($1, 'Jordan Blake', 'Nimbus Logistics', 'jordan@nimbus.example', '+1 555 0199', 'website', 'new', 12500, 'Requested ERP demo')`,
    [companyId],
  );
  await c.query(
    `INSERT INTO deals (company_id, customer_id, title, stage, amount, expected_close, probability)
     VALUES ($1, $2, 'Nimbus Logistics ERP rollout', 'proposal', 12500, CURRENT_DATE + INTERVAL '21 days', 60)`,
    [companyId, customerIds[1]],
  );
  const project = await c.query<{ id: string }>(
    `INSERT INTO projects (company_id, code, name, description, status, start_date, end_date, budget)
     VALUES ($1, 'PRJ-0001', 'ERP Implementation — Acme', 'Phase 1 rollout of finance and inventory modules', 'active', CURRENT_DATE, CURRENT_DATE + INTERVAL '60 days', 24000)
     RETURNING id`,
    [companyId],
  );
  await c.query(
    `INSERT INTO tasks (company_id, project_id, title, description, status, priority, due_date)
     VALUES ($1, $2, 'Configure chart of accounts', 'Review and finalise the accounting structure with the client', 'in_progress', 'high', CURRENT_DATE + INTERVAL '7 days')`,
    [companyId, project.rows[0].id],
  );
  await c.query(
    `INSERT INTO tasks (company_id, project_id, title, status, priority, due_date)
     VALUES ($1, $2, 'Import product catalogue', 'todo', 'medium', CURRENT_DATE + INTERVAL '10 days')`,
    [companyId, project.rows[0].id],
  );
}

async function main(): Promise<void> {
  await migrate();
  const platformEmail = config.platformOwnerEmail.toLowerCase();
  const platformPassword = devPassword('platform owner', process.env.PLATFORM_OWNER_PASSWORD);
  const demoPassword = devPassword('demo company owner', process.env.DEMO_OWNER_PASSWORD);
  const demoEmail = (process.env.DEMO_OWNER_EMAIL || 'demo@oneos.local').toLowerCase();

  await systemTx(async (c) => {
    await seedPlans(c);

    const existingOwner = await c.query<{ id: string }>('SELECT id FROM users WHERE lower(email) = lower($1)', [platformEmail]);
    if (existingOwner.rowCount === 0) {
      const hash = await hashPassword(platformPassword);
      await c.query(
        `INSERT INTO users (company_id, email, password_hash, full_name, role, status, job_title, password_changed_at)
         VALUES (NULL, $1, $2, 'Platform Owner', 'platform_owner', 'active', 'Platform Owner', now())`,
        [platformEmail, hash],
      );
      // eslint-disable-next-line no-console
      console.log(`[ONE OS] platform owner created: ${platformEmail}`);
    } else {
      // eslint-disable-next-line no-console
      console.log(`[ONE OS] platform owner already exists: ${platformEmail}`);
    }

    if (process.env.SEED_DEMO === 'false') return;

    const existingDemo = await c.query<{ id: string }>('SELECT id FROM companies WHERE lower(email) = lower($1) LIMIT 1', [demoEmail]);
    if (existingDemo.rowCount && existingDemo.rowCount > 0) {
      // eslint-disable-next-line no-console
      console.log(`[ONE OS] demo company already exists for ${demoEmail}`);
      return;
    }
    const provisioned = await provisionCompany(c, {
      companyName: 'Northwind Traders',
      ownerFullName: 'Demo Owner',
      ownerEmail: demoEmail,
      ownerPassword: demoPassword,
      planCode: 'growth',
      currency: 'USD',
      timezone: 'UTC',
      industry: 'Retail & Wholesale',
      status: 'active',
    });
    await seedDemoData(c, provisioned.companyId);
    // eslint-disable-next-line no-console
    console.log(`[ONE OS] demo company created: ${provisioned.companyName} (owner ${demoEmail})`);
  });
}

main()
  .catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[ONE OS] seed failed', err);
    process.exitCode = 1;
  })
  .finally(() => closePool().catch(() => undefined));
