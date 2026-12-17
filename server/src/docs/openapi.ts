import { RESOURCES } from '../core/resources';
import { config } from '../config';

type Json = Record<string, unknown>;

const jsonResponse = (description: string): Json => ({
  description,
  content: { 'application/json': { schema: { type: 'object' } } },
});

const commonErrorResponses: Json = {
  '400': jsonResponse('Bad request'),
  '401': jsonResponse('Unauthenticated'),
  '403': jsonResponse('Forbidden'),
  '404': jsonResponse('Not found'),
  '422': jsonResponse('Validation failed'),
};

function fieldTypeToOpenApi(field: { type: string }): string {
  switch (field.type) {
    case 'number':
      return 'number';
    case 'integer':
      return 'integer';
    case 'boolean':
      return 'boolean';
    default:
      return 'string';
  }
}

const paths: Record<string, Json> = {};

paths['/api/health'] = {
  get: { tags: ['System'], summary: 'Service health check', responses: { '200': jsonResponse('OK') } },
};
paths['/api/docs/openapi.json'] = {
  get: { tags: ['System'], summary: 'OpenAPI document', responses: { '200': jsonResponse('OpenAPI 3 document') } },
};

paths['/api/auth/register'] = {
  post: {
    tags: ['Auth'],
    summary: 'Register a new company workspace and owner account',
    requestBody: {
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['companyName', 'fullName', 'email', 'password'],
            properties: {
              companyName: { type: 'string' },
              fullName: { type: 'string' },
              email: { type: 'string', format: 'email' },
              password: { type: 'string', minLength: 10 },
              currency: { type: 'string' },
              timezone: { type: 'string' },
              industry: { type: 'string' },
            },
          },
        },
      },
    },
    responses: { '201': jsonResponse('Workspace created'), ...commonErrorResponses },
  },
};
paths['/api/auth/login'] = {
  post: {
    tags: ['Auth'],
    summary: 'Login with email and password (may require MFA verification)',
    responses: { '200': jsonResponse('Session token or MFA challenge'), ...commonErrorResponses },
  },
};
paths['/api/auth/mfa/verify'] = {
  post: { tags: ['Auth'], summary: 'Complete an MFA challenge using a TOTP or recovery code', responses: { '200': jsonResponse('Session'), ...commonErrorResponses } },
};
paths['/api/auth/me'] = { get: { tags: ['Auth'], summary: 'Current session, profile, company and permissions', responses: { '200': jsonResponse('Current user'), '401': jsonResponse('Unauthenticated') } } };
paths['/api/auth/logout'] = { post: { tags: ['Auth'], summary: 'Revoke current session', responses: { '200': jsonResponse('Logged out') } } };
paths['/api/auth/sessions'] = { get: { tags: ['Auth'], summary: 'List active sessions for the current user', responses: { '200': jsonResponse('Sessions') } } };
paths['/api/auth/sessions/{id}'] = { delete: { tags: ['Auth'], summary: 'Revoke one of the current user sessions', responses: { '200': jsonResponse('Revoked') } } };
paths['/api/auth/profile'] = { patch: { tags: ['Auth'], summary: 'Update own profile (name, phone, job title)', responses: { '200': jsonResponse('Updated') } } };
paths['/api/auth/change-password'] = { post: { tags: ['Auth'], summary: 'Change password (revokes other sessions)', responses: { '200': jsonResponse('Changed') } } };
paths['/api/auth/mfa/setup'] = { post: { tags: ['Auth'], summary: 'Begin TOTP MFA setup', responses: { '200': jsonResponse('TOTP secret and otpauth URL') } } };
paths['/api/auth/mfa/enable'] = { post: { tags: ['Auth'], summary: 'Confirm TOTP code and enable MFA', responses: { '200': jsonResponse('Recovery codes') } } };
paths['/api/auth/mfa/disable'] = { post: { tags: ['Auth'], summary: 'Disable MFA after password confirmation', responses: { '200': jsonResponse('Disabled') } } };

const tagEndpoints: Array<[string, string, string, string, string[]?]> = [
  ['/api/reports/dashboard', 'Reports', 'get', 'Dashboard KPIs and trend data', ['reports:read']],
  ['/api/reports/sales', 'Reports', 'get', 'Sales summary by period and customer', ['reports:read']],
  ['/api/reports/inventory', 'Reports', 'get', 'Inventory valuation and low-stock list', ['reports:read']],
  ['/api/reports/ar-aging', 'Reports', 'get', 'Accounts receivable aging buckets', ['reports:read']],
  ['/api/accounting/journals', 'Accounting', 'get', 'List journal entries', ['accounting:read']],
  ['/api/accounting/journals', 'Accounting', 'post', 'Create a journal entry (with lines)', ['accounting:write']],
  ['/api/accounting/journals/{id}', 'Accounting', 'get', 'Get a journal entry with lines', ['accounting:read']],
  ['/api/accounting/journals/{id}/post', 'Accounting', 'post', 'Post a balanced draft journal entry', ['accounting:write']],
  ['/api/accounting/journals/{id}', 'Accounting', 'delete', 'Delete a draft journal entry', ['accounting:write']],
  ['/api/accounting/trial-balance', 'Accounting', 'get', 'Trial balance report', ['accounting:read']],
  ['/api/accounting/profit-loss', 'Accounting', 'get', 'Profit and loss statement', ['accounting:read']],
  ['/api/accounting/balance-sheet', 'Accounting', 'get', 'Balance sheet', ['accounting:read']],
  ['/api/payroll/runs', 'Payroll', 'get', 'List payroll runs', ['payroll:read']],
  ['/api/payroll/runs', 'Payroll', 'post', 'Generate a payroll run from active employees', ['payroll:write']],
  ['/api/payroll/runs/{id}', 'Payroll', 'get', 'Payroll run detail with payslips', ['payroll:read']],
  ['/api/payroll/runs/{id}/approve', 'Payroll', 'post', 'Approve a draft payroll run', ['payroll:write']],
  ['/api/payroll/runs/{id}/pay', 'Payroll', 'post', 'Mark approved payroll as paid (posts expense)', ['payroll:write']],
  ['/api/payroll/runs/{id}', 'Payroll', 'delete', 'Delete a draft payroll run', ['payroll:write']],
  ['/api/payroll/payslips', 'Payroll', 'get', 'List payslips (own payslips for employees)', ['payroll:read']],
  ['/api/hr/summary', 'HR', 'get', 'Workforce summary metrics', ['hr:read']],
  ['/api/hr/leave/{id}/decide', 'HR', 'post', 'Approve or reject a leave request', ['attendance:write']],
  ['/api/inventory/summary', 'Inventory', 'get', 'Inventory summary and low-stock items', ['inventory:read']],
  ['/api/inventory/stock', 'Inventory', 'get', 'Stock levels by warehouse', ['inventory:read']],
  ['/api/inventory/movements', 'Inventory', 'get', 'Stock movement ledger', ['inventory:read']],
  ['/api/inventory/adjust', 'Inventory', 'post', 'Stock adjustment (in/out)', ['inventory:write']],
  ['/api/inventory/transfer', 'Inventory', 'post', 'Transfer stock between warehouses', ['inventory:write']],
  ['/api/purchasing/purchase-orders', 'Purchasing', 'get', 'List purchase orders', ['purchasing:read']],
  ['/api/purchasing/purchase-orders', 'Purchasing', 'post', 'Create a purchase order with items', ['purchasing:write']],
  ['/api/purchasing/purchase-orders/{id}', 'Purchasing', 'get', 'Purchase order detail', ['purchasing:read']],
  ['/api/purchasing/purchase-orders/{id}', 'Purchasing', 'patch', 'Update purchase order', ['purchasing:write']],
  ['/api/purchasing/purchase-orders/{id}/receive', 'Purchasing', 'post', 'Receive a purchase order into stock', ['purchasing:write']],
  ['/api/sales/quotes', 'Sales', 'get', 'List quotes', ['sales:read']],
  ['/api/sales/quotes', 'Sales', 'post', 'Create a quote with items', ['sales:write']],
  ['/api/sales/quotes/{id}/convert', 'Sales', 'post', 'Convert quote to sales order', ['sales:write']],
  ['/api/sales/orders', 'Sales', 'get', 'List sales orders', ['sales:read']],
  ['/api/sales/orders', 'Sales', 'post', 'Create a sales order with items', ['sales:write']],
  ['/api/sales/orders/{id}/fulfill', 'Sales', 'post', 'Fulfill a sales order (stock out)', ['sales:write']],
  ['/api/sales/orders/{id}/convert', 'Sales', 'post', 'Create an invoice from a sales order', ['sales:write']],
  ['/api/invoicing/invoices', 'Invoicing', 'get', 'List invoices', ['invoicing:read']],
  ['/api/invoicing/invoices', 'Invoicing', 'post', 'Create an invoice with items', ['invoicing:write']],
  ['/api/invoicing/invoices/{id}', 'Invoicing', 'get', 'Invoice detail with items', ['invoicing:read']],
  ['/api/invoicing/invoices/{id}', 'Invoicing', 'patch', 'Update a draft invoice', ['invoicing:write']],
  ['/api/invoicing/invoices/{id}/send', 'Invoicing', 'post', 'Mark invoice as sent', ['invoicing:write']],
  ['/api/invoicing/invoices/{id}/remind', 'Invoicing', 'post', 'Create an overdue payment reminder notification', ['invoicing:write']],
  ['/api/invoicing/payments', 'Invoicing', 'get', 'List payments', ['invoicing:read']],
  ['/api/invoicing/payments', 'Invoicing', 'post', 'Record a payment against an invoice', ['invoicing:write']],
  ['/api/invoicing/payments/{id}', 'Invoicing', 'delete', 'Delete a payment and recompute invoice balance', ['invoicing:write']],
  ['/api/documents', 'Documents', 'get', 'List documents', ['documents:read']],
  ['/api/documents', 'Documents', 'post', 'Upload a document (base64 content, max 5 MB)', ['documents:write']],
  ['/api/documents/{id}/download', 'Documents', 'get', 'Download a document', ['documents:read']],
  ['/api/documents/{id}', 'Documents', 'delete', 'Delete a document', ['documents:write']],
  ['/api/automation/triggers', 'Automation', 'get', 'Catalog of trigger events and actions', ['automation:read']],
  ['/api/automation/workflows', 'Automation', 'get', 'List workflows', ['automation:read']],
  ['/api/automation/workflows', 'Automation', 'post', 'Create a workflow', ['automation:write']],
  ['/api/automation/workflows/{id}', 'Automation', 'patch', 'Update a workflow', ['automation:write']],
  ['/api/automation/workflows/{id}/toggle', 'Automation', 'post', 'Enable or disable a workflow', ['automation:write']],
  ['/api/automation/workflows/{id}/test', 'Automation', 'post', 'Test-run a workflow with sample data', ['automation:write']],
  ['/api/automation/workflows/{id}', 'Automation', 'delete', 'Delete a workflow', ['automation:write']],
  ['/api/automation/runs', 'Automation', 'get', 'Workflow run history', ['automation:read']],
  ['/api/notifications', 'Notifications', 'get', 'Inbox notifications for the current user', ['notifications:read']],
  ['/api/notifications/unread-count', 'Notifications', 'get', 'Unread notification count', ['notifications:read']],
  ['/api/notifications', 'Notifications', 'post', 'Send a notification to users', ['notifications:write']],
  ['/api/notifications/{id}/read', 'Notifications', 'post', 'Mark a notification as read', ['notifications:read']],
  ['/api/notifications/read-all', 'Notifications', 'post', 'Mark all notifications as read', ['notifications:read']],
  ['/api/ai/conversations', 'AI Assistant', 'get', 'List own AI conversations', ['ai:read']],
  ['/api/ai/conversations/{id}/messages', 'AI Assistant', 'get', 'Conversation messages', ['ai:read']],
  ['/api/ai/conversations/{id}', 'AI Assistant', 'delete', 'Delete a conversation', ['ai:read']],
  ['/api/ai/chat', 'AI Assistant', 'post', 'Ask the business assistant (grounded in live company data; optional external model)', ['ai:read']],
  ['/api/company/profile', 'Company', 'get', 'Company profile', ['settings:read']],
  ['/api/company/profile', 'Company', 'patch', 'Update company profile', ['settings:write']],
  ['/api/company/settings', 'Company', 'get', 'Company settings', ['settings:read']],
  ['/api/company/settings/{key}', 'Company', 'put', 'Update a settings group', ['settings:write']],
  ['/api/company/users', 'Company', 'get', 'List company users', ['users:read']],
  ['/api/company/users', 'Company', 'post', 'Create a company user (seat limit enforced)', ['users:write']],
  ['/api/company/users/{id}', 'Company', 'patch', 'Update a company user (role, status)', ['users:write']],
  ['/api/company/users/{id}/reset-password', 'Company', 'post', 'Reset a user password', ['users:write']],
  ['/api/company/roles', 'Company', 'get', 'Role permission matrix', ['settings:read']],
  ['/api/company/roles/{role}', 'Company', 'put', 'Update permissions for a role', ['settings:write']],
  ['/api/company/subscription', 'Company', 'get', 'Subscription and available plans', ['billing:read']],
  ['/api/company/subscription/change-plan', 'Company', 'post', 'Change the company plan', ['billing:write']],
  ['/api/company/audit-logs', 'Company', 'get', 'Audit log viewer', ['audit:read']],
  ['/api/company/backups', 'Company', 'get', 'List logical backups', ['settings:read']],
  ['/api/company/backups', 'Company', 'post', 'Create a logical JSON backup of tenant data', ['settings:write']],
  ['/api/company/backups/{id}/download', 'Company', 'get', 'Download a backup', ['settings:read']],
  ['/api/platform/stats', 'Platform', 'get', 'Platform-wide statistics (super admin)', ['platform:read']],
  ['/api/platform/companies', 'Platform', 'get', 'List all tenant companies (super admin)', ['platform:read']],
  ['/api/platform/companies', 'Platform', 'post', 'Provision a new tenant company (super admin)', ['platform:write']],
  ['/api/platform/companies/{id}', 'Platform', 'patch', 'Update tenant status or plan (super admin)', ['platform:write']],
];

for (const [path, tag, method, summary, perms] of tagEndpoints) {
  const entry = (paths[path] as Json | undefined) ?? {};
  entry[method] = {
    tags: [tag],
    summary,
    description: perms && perms.length ? `Requires permission: ${perms.join(', ')}. Tenant-scoped.` : 'Tenant-scoped.',
    responses: { '200': jsonResponse('Success'), ...commonErrorResponses },
  };
  paths[path] = entry;
}

for (const spec of RESOURCES) {
  const base = `/api/${spec.name}`;
  const props: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(spec.fields)) {
    const f = field as { type: string; required?: boolean; label?: string; options?: readonly string[] };
    props[name] = { type: fieldTypeToOpenApi(f), description: f.label ?? name, ...(f.options ? { enum: f.options } : {}) };
  }
  paths[base] = {
    get: {
      tags: [spec.module.toUpperCase()],
      summary: `List ${spec.name} (search, filter, paginate)`,
      description: `Requires ${spec.module}:read. Tenant-scoped. Query: search, limit, offset, sort, order and field filters.`,
      parameters: [
        { name: 'search', in: 'query', schema: { type: 'string' } },
        { name: 'limit', in: 'query', schema: { type: 'integer', default: 50 } },
        { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 } },
        { name: 'sort', in: 'query', schema: { type: 'string' } },
        { name: 'order', in: 'query', schema: { type: 'string', enum: ['asc', 'desc'] } },
      ],
      responses: { '200': jsonResponse('Paginated list'), ...commonErrorResponses },
    },
    post: {
      tags: [spec.module.toUpperCase()],
      summary: `Create ${spec.label ?? spec.name}`,
      description: `Requires ${spec.module}:write.`,
      requestBody: { content: { 'application/json': { schema: { type: 'object', properties: props } } } },
      responses: { '201': jsonResponse('Created'), ...commonErrorResponses },
    },
  };
  paths[`${base}/{id}`] = {
    get: {
      tags: [spec.module.toUpperCase()],
      summary: `Get ${spec.label ?? spec.name}`,
      description: `Requires ${spec.module}:read.`,
      responses: { '200': jsonResponse('Record'), ...commonErrorResponses },
    },
    patch: {
      tags: [spec.module.toUpperCase()],
      summary: `Update ${spec.label ?? spec.name}`,
      description: `Requires ${spec.module}:write.`,
      requestBody: { content: { 'application/json': { schema: { type: 'object', properties: props } } } },
      responses: { '200': jsonResponse('Updated'), ...commonErrorResponses },
    },
    delete: {
      tags: [spec.module.toUpperCase()],
      summary: `Delete ${spec.label ?? spec.name}`,
      description: `Requires ${spec.module}:write.`,
      responses: { '200': jsonResponse('Deleted'), ...commonErrorResponses },
    },
  };
}

export const openapiSpec = {
  openapi: '3.0.3',
  info: {
    title: `${config.appName} API`,
    version: '1.0.0',
    description: `${config.tagline} Multi-tenant SaaS ERP. All tenant endpoints are isolated with PostgreSQL row-level security plus server-side tenant filters and RBAC. Authenticate with the session cookie or a Bearer token.`,
  },
  servers: [{ url: '/', description: 'Current host' }],
  security: [{ bearerAuth: [] }, { cookieAuth: [] }],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer' },
      cookieAuth: { type: 'apiKey', in: 'cookie', name: config.cookieName },
    },
  },
  paths,
};
