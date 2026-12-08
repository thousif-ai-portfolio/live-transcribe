import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');

// Hosted Postgres (Neon, Render external URL, Supabase) needs SSL; a local or private-network one does not.
// DATABASE_SSL=true/false overrides the guess.
const guessLocal = /@(localhost|127\.0\.0\.1|db|dpg-[a-z0-9-]+)(:\d+)?\//.test(url);
const ssl = process.env.DATABASE_SSL ? process.env.DATABASE_SSL === 'true' : !guessLocal;

export const pool = new pg.Pool({ connectionString: url, ssl: ssl ? { rejectUnauthorized: false } : false, max: 10 });
// An idle client dropped by the database should not crash the server.
pool.on('error', (err) => console.error('Postgres pool error:', err.message));

export async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS transcriptions (
      id          SERIAL PRIMARY KEY,
      title       TEXT        NOT NULL,
      text        TEXT        NOT NULL,
      language    TEXT,
      duration_ms INTEGER     NOT NULL DEFAULT 0,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS transcriptions_created_at_idx ON transcriptions (created_at DESC)`);
}
