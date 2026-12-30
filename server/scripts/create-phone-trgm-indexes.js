/**
 * One-time, non-blocking index migration for Customer 360 phone lookups.
 * Run manually: node server/scripts/create-phone-trgm-indexes.js
 *
 * Uses CREATE INDEX CONCURRENTLY (outside any transaction) on the exact
 * regexp_replace(...) expressions used by GET /api/contacts/customer-360/:phone.
 */
require('dotenv').config();
const { Client } = require('pg');

const TABLES = ['contacts', 'leads', 'callbacks', 'appointments'];
const KEYS = ['Phone', 'phone', 'Mobile'];

async function main() {
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: (!process.env.DATABASE_URL || process.env.DATABASE_URL.includes('localhost') || process.env.DATABASE_URL.includes('127.0.0.1'))
      ? false
      : { rejectUnauthorized: false },
  });

  await client.connect();
  console.log('Connected to PostgreSQL');

  try {
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    console.log('pg_trgm extension ready');
  } catch (err) {
    console.error('Failed to enable pg_trgm extension:', err.message);
    await client.end();
    process.exit(1);
  }

  for (const table of TABLES) {
    for (const key of KEYS) {
      const idxName = `${table}_fields_${key.toLowerCase()}_digits_trgm_idx`;
      const sql = `
        CREATE INDEX CONCURRENTLY IF NOT EXISTS "${idxName}"
        ON "${table}" USING gin ((regexp_replace(fields->>'${key}', '\\D', '', 'g')) gin_trgm_ops)
      `;
      console.log(`Creating ${idxName}...`);
      await client.query(sql);

      const { rows } = await client.query(
        `SELECT i.indisvalid
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         WHERE c.relname = $1`,
        [idxName]
      );
      if (!rows[0]?.indisvalid) {
        console.warn(`Index ${idxName} is INVALID; dropping so it can be retried cleanly.`);
        await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${idxName}"`);
      } else {
        console.log(`Verified ${idxName} is valid.`);
      }
    }
  }

  await client.end();
  console.log('Done.');
}

main().catch((err) => {
  console.error('Index migration failed:', err);
  process.exit(1);
});
