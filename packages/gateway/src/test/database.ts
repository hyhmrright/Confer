import type postgres from 'postgres';

const DEFAULT_DATABASE = 'postgres://confer:confer@127.0.0.1:5433/confer_test';

export function testDatabaseUrl(env: Record<string, string | undefined> = process.env): string {
  const target = env.TEST_DATABASE_URL ?? DEFAULT_DATABASE;
  const url = new URL(target);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !/^\/\w+_test$/.test(url.pathname)) {
    throw new Error(
      'TEST_DATABASE_URL must identify a dedicated PostgreSQL database ending in _test',
    );
  }
  return target;
}

// Check the server's actual database before destructive fixture operations.
export async function assertTestDatabase(sql: postgres.Sql, target: string): Promise<void> {
  const [row] = await sql<{ name: string }[]>`select current_database() as name`;
  if (row?.name !== new URL(target).pathname.slice(1)) throw new Error('Unexpected test database');
}
