export const TENANT_MODULES = [
  'crm',
  'sales',
  'invoicing',
  'purchasing',
  'inventory',
  'accounting',
  'finance',
  'hr',
  'attendance',
  'payroll',
  'projects',
  'documents',
  'automation',
  'notifications',
  'reports',
  'ai',
  'users',
  'settings',
  'audit',
  'billing',
] as const;

export const MODULES = [...TENANT_MODULES, 'platform'] as const;
export type ModuleName = (typeof MODULES)[number];

export const ROLES = [
  'platform_owner',
  'super_admin',
  'company_owner',
  'company_admin',
  'manager',
  'accountant',
  'hr',
  'employee',
] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  platform_owner: 'Platform Owner',
  super_admin: 'Super Admin',
  company_owner: 'Company Owner',
  company_admin: 'Company Admin',
  manager: 'Manager',
  accountant: 'Accountant',
  hr: 'HR',
  employee: 'Employee',
};

export const PLATFORM_ROLES: Role[] = ['platform_owner', 'super_admin'];

export function allPermissions(): string[] {
  return MODULES.flatMap((m) => [`${m}:read`, `${m}:write`]);
}

function full(mods: readonly string[]): string[] {
  return mods.flatMap((m) => [`${m}:read`, `${m}:write`]);
}

function readOnly(mods: readonly string[]): string[] {
  return mods.map((m) => `${m}:read`);
}

function unique(list: string[]): string[] {
  return Array.from(new Set(list)).sort();
}

export const ROLE_DEFAULTS: Record<Role, string[]> = {
  platform_owner: unique([...full(TENANT_MODULES), 'platform:read', 'platform:write']),
  super_admin: unique([...full(TENANT_MODULES), 'platform:read', 'platform:write']),
  company_owner: unique(full(TENANT_MODULES)),
  company_admin: unique(full(TENANT_MODULES)),
  manager: unique([
    ...readOnly(['crm', 'sales', 'invoicing', 'purchasing', 'inventory', 'hr', 'projects', 'documents', 'reports', 'ai', 'notifications']),
    ...full(['crm', 'sales', 'purchasing', 'projects', 'documents', 'attendance', 'notifications']),
  ]),
  accountant: unique([
    ...readOnly(['crm', 'sales', 'inventory', 'hr', 'payroll', 'projects']),
    ...full(['invoicing', 'accounting', 'finance', 'purchasing', 'reports', 'ai', 'documents', 'notifications']),
  ]),
  hr: unique([
    ...readOnly(['payroll', 'projects', 'reports', 'invoicing']),
    ...full(['hr', 'attendance', 'documents', 'notifications', 'ai']),
  ]),
  employee: unique([
    ...readOnly(['projects', 'documents', 'notifications', 'attendance', 'ai']),
    ...full(['projects', 'notifications', 'attendance']),
  ]),
};

export function defaultPermissions(role: Role): string[] {
  return ROLE_DEFAULTS[role] ?? [];
}

export function hasPermission(perms: Set<string> | string[], permission: string): boolean {
  const set = perms instanceof Set ? perms : new Set(perms);
  return set.has(permission);
}
