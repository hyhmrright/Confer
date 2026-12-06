import { expect, test } from 'bun:test';
import { testDatabaseUrl } from './database.js';

test('fixture setup always selects the test database even with a development URL exported', () => {
  const env = { DATABASE_URL: 'postgres://dev.example/confer' };
  expect(new URL(testDatabaseUrl(env)).pathname).toBe('/confer_test');
  const custom = 'postgres://ci.example/worker_test';
  expect(testDatabaseUrl({ ...env, TEST_DATABASE_URL: custom })).toBe(custom);
  expect(() => testDatabaseUrl({ TEST_DATABASE_URL: env.DATABASE_URL })).toThrow('_test');
});

test('gateway preload binds the application to the fixture database', () => {
  expect(process.env.DATABASE_URL).toBe(testDatabaseUrl());
});
