/** Client-side mirror of the server's tenant-scoped resource metadata (used for generic CRUD screens). */

export type FieldType = 'string' | 'email' | 'text' | 'number' | 'integer' | 'date' | 'time' | 'select' | 'ref' | 'boolean';

export type FieldSpec = {
  key: string;
  label: string;
  type: FieldType;
  required?: boolean;
  options?: string[];
  ref?: string; // resource name, or "users"
};

export type ResourceSpec = {
  name: string; // API path segment (/api/<name>)
  label: string;
  singular: string;
  module: string;
  icon: string;
  fields: FieldSpec[];
  columns: string[];
};

export const USERS_REF = 'users';

export const LOOKUP_LABELS: Record<string, (r: Record<string, unknown>) => string> = {
  customers: (r) => String(r.name ?? r.id),
  vendors: (r) => String(r.name ?? r.id),
  products: (r) => `${r.sku ?? ''} — ${r.name ?? ''}`.replace(/^ — /, ''),
  warehouses: (r) => String(r.name ?? r.id),
  accounts: (r) => `${r.code ?? ''} ${r.name ?? ''}`.trim(),
  projects: (r) => `${r.code ?? ''} ${r.name ?? ''}`.trim(),
  departments: (r) => String(r.name ?? r.id),
  employees: (r) => `${r.employee_no ?? ''} ${r.first_name ?? ''} ${r.last_name ?? ''}`.trim(),
  users: (r) => String(r.full_name || r.email || r.id),
};

const STATUS_COLORS = ['active', 'inactive'];
void STATUS_COLORS;

export const RESOURCES: ResourceSpec[] = [
  {
    name: 'customers', label: 'Customers', singular: 'Customer', module: 'crm', icon: 'users',
    columns: ['name', 'type', 'email', 'city', 'status', 'credit_limit'],
    fields: [
      { key: 'name', label: 'Name', type: 'string', required: true },
      { key: 'type', label: 'Type', type: 'select', options: ['business', 'individual'] },
      { key: 'email', label: 'Email', type: 'email' },
      { key: 'phone', label: 'Phone', type: 'string' },
      { key: 'website', label: 'Website', type: 'string' },
      { key: 'address', label: 'Address', type: 'text' },
      { key: 'city', label: 'City', type: 'string' },
      { key: 'country', label: 'Country', type: 'string' },
      { key: 'industry', label: 'Industry', type: 'string' },
      { key: 'status', label: 'Status', type: 'select', options: ['active', 'prospect', 'inactive', 'churned'] },
      { key: 'owner_id', label: 'Owner', type: 'ref', ref: USERS_REF },
      { key: 'credit_limit', label: 'Credit limit', type: 'number' },
      { key: 'notes', label: 'Notes', type: 'text' },
    ],
  },
  {
    name: 'leads', label: 'Leads', singular: 'Lead', module: 'crm', icon: 'flag',
    columns: ['name', 'company_name', 'stage', 'estimated_value', 'source', 'email'],
    fields: [
      { key: 'name', label: 'Name', type: 'string', required: true },
      { key: 'company_name', label: 'Company', type: 'string' },
      { key: 'email', label: 'Email', type: 'email' },
      { key: 'phone', label: 'Phone', type: 'string' },
      { key: 'source', label: 'Source', type: 'select', options: ['website', 'referral', 'cold_call', 'social', 'event', 'email', 'other'] },
      { key: 'stage', label: 'Stage', type: 'select', options: ['new', 'contacted', 'qualified', 'proposal', 'won', 'lost'] },
      { key: 'estimated_value', label: 'Estimated value', type: 'number' },
      { key: 'owner_id', label: 'Owner', type: 'ref', ref: USERS_REF },
      { key: 'notes', label: 'Notes', type: 'text' },
    ],
  },
  {
    name: 'deals', label: 'Deals', singular: 'Deal', module: 'crm', icon: 'chart',
    columns: ['title', 'customer_id', 'stage', 'amount', 'probability', 'expected_close'],
    fields: [
      { key: 'title', label: 'Title', type: 'string', required: true },
      { key: 'customer_id', label: 'Customer', type: 'ref', ref: 'customers' },
      { key: 'stage', label: 'Stage', type: 'select', options: ['qualification', 'needs_analysis', 'proposal', 'negotiation', 'closed_won', 'closed_lost'] },
      { key: 'amount', label: 'Amount', type: 'number' },
      { key: 'probability', label: 'Probability (%)', type: 'integer' },
      { key: 'expected_close', label: 'Expected close', type: 'date' },
      { key: 'owner_id', label: 'Owner', type: 'ref', ref: USERS_REF },
      { key: 'notes', label: 'Notes', type: 'text' },
    ],
  },
  {
    name: 'vendors', label: 'Vendors', singular: 'Vendor', module: 'purchasing', icon: 'briefcase',
    columns: ['name', 'category', 'contact_name', 'email', 'status', 'payment_terms'],
    fields: [
      { key: 'name', label: 'Name', type: 'string', required: true },
      { key: 'category', label: 'Category', type: 'string' },
      { key: 'email', label: 'Email', type: 'email' },
      { key: 'phone', label: 'Phone', type: 'string' },
      { key: 'contact_name', label: 'Contact name', type: 'string' },
      { key: 'address', label: 'Address', type: 'text' },
      { key: 'city', label: 'City', type: 'string' },
      { key: 'country', label: 'Country', type: 'string' },
      { key: 'payment_terms', label: 'Payment terms', type: 'select', options: ['due_on_receipt', 'net_15', 'net_30', 'net_45', 'net_60'] },
      { key: 'status', label: 'Status', type: 'select', options: ['active', 'inactive', 'blacklisted'] },
      { key: 'rating', label: 'Rating (1–5)', type: 'integer' },
      { key: 'notes', label: 'Notes', type: 'text' },
    ],
  },
  {
    name: 'products', label: 'Products & Services', singular: 'Product', module: 'inventory', icon: 'box',
    columns: ['sku', 'name', 'category', 'type', 'sale_price', 'reorder_level', 'is_active'],
    fields: [
      { key: 'sku', label: 'SKU', type: 'string', required: true },
      { key: 'name', label: 'Name', type: 'string', required: true },
      { key: 'category', label: 'Category', type: 'string' },
      { key: 'type', label: 'Type', type: 'select', options: ['good', 'service'] },
      { key: 'unit', label: 'Unit', type: 'string' },
      { key: 'cost_price', label: 'Cost price', type: 'number' },
      { key: 'sale_price', label: 'Sale price', type: 'number' },
      { key: 'tax_rate', label: 'Tax rate (%)', type: 'number' },
      { key: 'reorder_level', label: 'Reorder level', type: 'number' },
      { key: 'barcode', label: 'Barcode', type: 'string' },
      { key: 'description', label: 'Description', type: 'text' },
      { key: 'is_active', label: 'Active', type: 'boolean' },
    ],
  },
  {
    name: 'warehouses', label: 'Warehouses', singular: 'Warehouse', module: 'inventory', icon: 'warehouse',
    columns: ['name', 'code', 'city', 'manager_id', 'capacity', 'status'],
    fields: [
      { key: 'name', label: 'Name', type: 'string', required: true },
      { key: 'code', label: 'Code', type: 'string', required: true },
      { key: 'address', label: 'Address', type: 'text' },
      { key: 'city', label: 'City', type: 'string' },
      { key: 'manager_id', label: 'Manager', type: 'ref', ref: USERS_REF },
      { key: 'capacity', label: 'Capacity', type: 'number' },
      { key: 'status', label: 'Status', type: 'select', options: ['active', 'maintenance', 'closed'] },
    ],
  },
  {
    name: 'accounts', label: 'Chart of Accounts', singular: 'Account', module: 'accounting', icon: 'wallet',
    columns: ['code', 'name', 'type', 'is_active'],
    fields: [
      { key: 'code', label: 'Code', type: 'string', required: true },
      { key: 'name', label: 'Name', type: 'string', required: true },
      { key: 'type', label: 'Type', type: 'select', required: true, options: ['asset', 'liability', 'equity', 'income', 'expense'] },
      { key: 'description', label: 'Description', type: 'text' },
      { key: 'is_active', label: 'Active', type: 'boolean' },
    ],
  },
  {
    name: 'expenses', label: 'Expenses', singular: 'Expense', module: 'finance', icon: 'credit',
    columns: ['description', 'category', 'amount', 'expense_date', 'payment_method', 'status'],
    fields: [
      { key: 'description', label: 'Description', type: 'string', required: true },
      { key: 'vendor_id', label: 'Vendor', type: 'ref', ref: 'vendors' },
      { key: 'category', label: 'Category', type: 'string' },
      { key: 'amount', label: 'Amount', type: 'number', required: true },
      { key: 'tax_amount', label: 'Tax amount', type: 'number' },
      { key: 'expense_date', label: 'Date', type: 'date' },
      { key: 'payment_method', label: 'Payment method', type: 'select', options: ['cash', 'bank_transfer', 'card', 'cheque', 'mobile_money', 'other'] },
      { key: 'status', label: 'Status', type: 'select', options: ['pending', 'approved', 'paid', 'rejected'] },
      { key: 'receipt_url', label: 'Receipt URL', type: 'string' },
    ],
  },
  {
    name: 'budgets', label: 'Budgets', singular: 'Budget', module: 'finance', icon: 'chart',
    columns: ['name', 'category', 'period_start', 'period_end', 'amount', 'spent'],
    fields: [
      { key: 'name', label: 'Name', type: 'string', required: true },
      { key: 'category', label: 'Category', type: 'string' },
      { key: 'period_start', label: 'Period start', type: 'date', required: true },
      { key: 'period_end', label: 'Period end', type: 'date', required: true },
      { key: 'amount', label: 'Budget amount', type: 'number' },
      { key: 'spent', label: 'Spent', type: 'number' },
      { key: 'notes', label: 'Notes', type: 'text' },
    ],
  },
  {
    name: 'departments', label: 'Departments', singular: 'Department', module: 'hr', icon: 'layers',
    columns: ['name', 'code', 'manager_id', 'cost_center'],
    fields: [
      { key: 'name', label: 'Name', type: 'string', required: true },
      { key: 'code', label: 'Code', type: 'string' },
      { key: 'manager_id', label: 'Manager', type: 'ref', ref: USERS_REF },
      { key: 'cost_center', label: 'Cost center', type: 'string' },
      { key: 'description', label: 'Description', type: 'text' },
    ],
  },
  {
    name: 'employees', label: 'Employees', singular: 'Employee', module: 'hr', icon: 'user',
    columns: ['employee_no', 'first_name', 'last_name', 'position', 'department_id', 'status', 'base_salary'],
    fields: [
      { key: 'employee_no', label: 'Employee #', type: 'string', required: true },
      { key: 'first_name', label: 'First name', type: 'string', required: true },
      { key: 'last_name', label: 'Last name', type: 'string', required: true },
      { key: 'email', label: 'Email', type: 'email' },
      { key: 'phone', label: 'Phone', type: 'string' },
      { key: 'user_id', label: 'Linked user account', type: 'ref', ref: USERS_REF },
      { key: 'department_id', label: 'Department', type: 'ref', ref: 'departments' },
      { key: 'position', label: 'Position', type: 'string' },
      { key: 'employment_type', label: 'Employment type', type: 'select', options: ['full_time', 'part_time', 'contract', 'intern'] },
      { key: 'status', label: 'Status', type: 'select', options: ['active', 'on_leave', 'terminated'] },
      { key: 'hire_date', label: 'Hire date', type: 'date' },
      { key: 'exit_date', label: 'Exit date', type: 'date' },
      { key: 'base_salary', label: 'Base salary', type: 'number' },
      { key: 'address', label: 'Address', type: 'text' },
      { key: 'bank_account', label: 'Bank account', type: 'string' },
      { key: 'notes', label: 'Notes', type: 'text' },
    ],
  },
  {
    name: 'attendance', label: 'Attendance', singular: 'Attendance record', module: 'attendance', icon: 'calendar',
    columns: ['employee_id', 'work_date', 'check_in', 'check_out', 'hours', 'status'],
    fields: [
      { key: 'employee_id', label: 'Employee', type: 'ref', ref: 'employees', required: true },
      { key: 'work_date', label: 'Date', type: 'date' },
      { key: 'check_in', label: 'Check in', type: 'time' },
      { key: 'check_out', label: 'Check out', type: 'time' },
      { key: 'hours', label: 'Hours', type: 'number' },
      { key: 'status', label: 'Status', type: 'select', options: ['present', 'absent', 'late', 'half_day', 'remote', 'holiday', 'leave'] },
      { key: 'notes', label: 'Notes', type: 'text' },
    ],
  },
  {
    name: 'leave_requests', label: 'Leave Requests', singular: 'Leave request', module: 'attendance', icon: 'clock',
    columns: ['employee_id', 'type', 'start_date', 'end_date', 'days', 'status'],
    fields: [
      { key: 'employee_id', label: 'Employee', type: 'ref', ref: 'employees', required: true },
      { key: 'type', label: 'Type', type: 'select', options: ['annual', 'sick', 'unpaid', 'maternity', 'paternity', 'study', 'other'] },
      { key: 'start_date', label: 'Start date', type: 'date', required: true },
      { key: 'end_date', label: 'End date', type: 'date', required: true },
      { key: 'days', label: 'Days', type: 'number' },
      { key: 'reason', label: 'Reason', type: 'text' },
      { key: 'status', label: 'Status', type: 'select', options: ['pending', 'approved', 'rejected', 'cancelled'] },
    ],
  },
  {
    name: 'projects', label: 'Projects', singular: 'Project', module: 'projects', icon: 'briefcase',
    columns: ['code', 'name', 'customer_id', 'status', 'priority', 'progress', 'end_date'],
    fields: [
      { key: 'code', label: 'Code', type: 'string', required: true },
      { key: 'name', label: 'Name', type: 'string', required: true },
      { key: 'customer_id', label: 'Customer', type: 'ref', ref: 'customers' },
      { key: 'manager_id', label: 'Manager', type: 'ref', ref: USERS_REF },
      { key: 'status', label: 'Status', type: 'select', options: ['planning', 'active', 'on_hold', 'completed', 'cancelled'] },
      { key: 'priority', label: 'Priority', type: 'select', options: ['low', 'medium', 'high', 'critical'] },
      { key: 'start_date', label: 'Start date', type: 'date' },
      { key: 'end_date', label: 'End date', type: 'date' },
      { key: 'budget', label: 'Budget', type: 'number' },
      { key: 'progress', label: 'Progress (%)', type: 'integer' },
      { key: 'description', label: 'Description', type: 'text' },
    ],
  },
  {
    name: 'tasks', label: 'Tasks', singular: 'Task', module: 'projects', icon: 'clipboard',
    columns: ['title', 'project_id', 'assignee_id', 'status', 'priority', 'due_date'],
    fields: [
      { key: 'title', label: 'Title', type: 'string', required: true },
      { key: 'project_id', label: 'Project', type: 'ref', ref: 'projects' },
      { key: 'description', label: 'Description', type: 'text' },
      { key: 'assignee_id', label: 'Assignee', type: 'ref', ref: USERS_REF },
      { key: 'status', label: 'Status', type: 'select', options: ['todo', 'in_progress', 'review', 'done', 'blocked'] },
      { key: 'priority', label: 'Priority', type: 'select', options: ['low', 'medium', 'high', 'critical'] },
      { key: 'due_date', label: 'Due date', type: 'date' },
      { key: 'estimated_hours', label: 'Estimated hours', type: 'number' },
      { key: 'logged_hours', label: 'Logged hours', type: 'number' },
    ],
  },
];

export function resourceByName(name: string): ResourceSpec | undefined {
  return RESOURCES.find((r) => r.name === name);
}
