import type { PoolClient } from 'pg';

export interface AuditInput {
  companyId: string | null;
  userId?: string | null;
  userEmail?: string | null;
  action: string;
  entity?: string | null;
  entityId?: string | null;
  summary?: string | null;
  details?: Record<string, unknown>;
  ip?: string | null;
}

/** Append an audit trail entry using the caller's transaction client. */
export async function writeAudit(c: PoolClient, a: AuditInput): Promise<void> {
  await c.query(
    `INSERT INTO audit_logs (company_id, user_id, user_email, action, entity, entity_id, summary, details, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      a.companyId,
      a.userId ?? null,
      a.userEmail ?? null,
      a.action,
      a.entity ?? null,
      a.entityId ?? null,
      a.summary ?? null,
      JSON.stringify(a.details ?? {}),
      a.ip ?? null,
    ],
  );
}
