import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { config } from '../config';

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: Number(process.env.PG_POOL_MAX || 10),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

type Tagged = PoolClient & { __oneosRoleChecked?: boolean };

/**
 * Check out a client and, when RLS enforcement is enabled, switch the session
 * into the restricted `oneos_app` role so PostgreSQL row-level security is
 * applied. If the connecting role cannot switch (no membership), the
 * application-level tenant filters remain in force.
 */
async function checkout(): Promise<PoolClient> {
  const client = (await pool.connect()) as Tagged;
  if (config.rlEnforce && !client.__oneosRoleChecked) {
    client.__oneosRoleChecked = true;
    try {
      const current = await client.query<{ current_user: string }>('SELECT current_user AS current_user');
      if (current.rows[0]?.current_user !== 'oneos_app') {
        await client.query('SET ROLE oneos_app');
      }
    } catch {
      // Role switching not permitted for this database user; continue with
      // application-level tenant isolation.
    }
  }
  return client;
}

export async function tenantTx<T>(ctx: { companyId: string | null; platform?: boolean; userId?: string | null }, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await checkout();
  try {
    await client.query('BEGIN');
    if (ctx.companyId) {
      await client.query("SELECT set_config('app.current_company', $1, true)", [ctx.companyId]);
    }
    if (ctx.platform) {
      await client.query("SELECT set_config('app.is_platform_admin', 'on', true)");
    }
    if (ctx.userId) {
      await client.query("SELECT set_config('app.current_user', $1, true)", [ctx.userId]);
    }
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore rollback failure */
    }
    throw err;
  } finally {
    client.release();
  }
}

/** System transaction: bypasses tenant scope. Only for auth, signup, audit and platform maintenance. */
export async function systemTx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await checkout();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system', 'on', true)");
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function one<T extends QueryResultRow = QueryResultRow>(c: PoolClient, sql: string, params: unknown[] = []): Promise<T | null> {
  const res: QueryResult<T> = await c.query<T>(sql, params as never[]);
  return res.rows[0] ?? null;
}

export async function many<T extends QueryResultRow = QueryResultRow>(c: PoolClient, sql: string, params: unknown[] = []): Promise<T[]> {
  const res: QueryResult<T> = await c.query<T>(sql, params as never[]);
  return res.rows;
}

export async function run(c: PoolClient, sql: string, params: unknown[] = []): Promise<number> {
  const res = await c.query(sql, params as never[]);
  return res.rowCount ?? 0;
}

export async function closePool(): Promise<void> {
  await pool.end();
}
