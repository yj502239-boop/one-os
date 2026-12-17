import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { config } from '../config';

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

/**
 * Apply every pending SQL migration in order. Runs as the database owner
 * (before the restricted application role is assumed) so it can create roles,
 * tables and RLS policies. Already-applied migrations are never re-run, so
 * existing data is always preserved.
 */
export async function migrate(databaseUrl: string = config.databaseUrl): Promise<string[]> {
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const applied: string[] = [];
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const existing = await pool.query('SELECT 1 FROM schema_migrations WHERE name = $1', [file]);
      if ((existing.rowCount ?? 0) > 0) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
        // eslint-disable-next-line no-console
        console.log(`[ONE OS] applied migration ${file}`);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      } finally {
        client.release();
      }
    }
  } finally {
    await pool.end();
  }
  return applied;
}

if (require.main === module) {
  migrate()
    .then((applied) => {
      // eslint-disable-next-line no-console
      console.log(applied.length ? `[ONE OS] ${applied.length} migration(s) applied` : '[ONE OS] database is up to date');
      process.exit(0);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error('[ONE OS] migration failed:', err);
      process.exit(1);
    });
}
