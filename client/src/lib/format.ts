/** Formatting helpers for ONE OS. */

export function fmtMoney(v: unknown, currency = 'USD'): string {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n)) return '—';
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD', maximumFractionDigits: 2 }).format(n);
  } catch {
    return `${currency || ''} ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
}

export function fmtNumber(v: unknown, digits = 0): string {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function fmtDate(v: unknown): string {
  if (!v) return '—';
  const d = new Date(String(v));
  if (isNaN(d.getTime())) return String(v);
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

export function fmtDateTime(v: unknown): string {
  if (!v) return '—';
  const d = new Date(String(v));
  if (isNaN(d.getTime())) return String(v);
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function fmtDateInput(v: unknown): string {
  if (!v) return '';
  const s = String(v);
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  const d = new Date(s);
  if (isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function initials(name: unknown): string {
  const s = String(name || '?').trim();
  const parts = s.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  return s.slice(0, 2).toUpperCase();
}

export function humanize(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  const s = String(v);
  if (/^[a-z0-9]+(_[a-z0-9]+)+$/.test(s)) return s.replace(/_/g, ' ');
  if (/^[a-z][a-zA-Z0-9]+$/.test(s)) return s.charAt(0).toUpperCase() + s.slice(1);
  return s;
}

/** Tone for a status-like string used in badges. */
export function statusTone(status: unknown): string {
  const s = String(status || '').toLowerCase();
  if (['active', 'paid', 'completed', 'approved', 'done', 'closed_won', 'won', 'present', 'accepted', 'fulfilled', 'sent', 'received', 'confirmed', 'ok'].includes(s)) return 'ok';
  if (['trial', 'pending', 'draft', 'prospect', 'todo', 'planning', 'qualification', 'new', 'sent', 'partial', 'on_hold', 'proposal', 'needs_analysis', 'review', 'open', 'in_progress', 'contacted', 'qualified', 'negotiation'].includes(s)) return 'info';
  if (['overdue', 'suspended', 'cancelled', 'rejected', 'void', 'closed_lost', 'lost', 'terminated', 'absent', 'blocked', 'inactive', 'blacklisted', 'churned', 'unpaid', 'past_due', 'failed', 'critical', 'high'].includes(s)) return 'danger';
  if (['on_leave', 'late', 'half_day', 'unpaid', 'low', 'partial'].includes(s)) return 'warn';
  return 'neutral';
}

export function todayInput(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function addDaysInput(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
