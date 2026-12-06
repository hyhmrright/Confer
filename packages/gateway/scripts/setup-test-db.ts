// Builds a fresh schema in the isolated test database for gateway integration
// tests by applying every Drizzle migration SQL file in order against a clean
// `public` schema. Re-runnable: it drops and rebuilds the schema each time, so
// it doesn't depend on the migration tracking table.
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

import { assertTestDatabase, testDatabaseUrl } from '../src/test/database.js';

const DATABASE_URL = testDatabaseUrl();

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '../drizzle');

const sql = postgres(DATABASE_URL, { max: 1 });

await assertTestDatabase(sql, DATABASE_URL);
await sql.unsafe('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');

const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
for (const file of files) {
  const ddl = (await readFile(join(migrationsDir, file), 'utf8')).replaceAll(
    '--> statement-breakpoint',
    '',
  );
  await sql.unsafe(ddl);
  console.log(`applied ${file}`);
}

await sql.end();
console.log(`Test schema ready (${files.length} migrations)`);
