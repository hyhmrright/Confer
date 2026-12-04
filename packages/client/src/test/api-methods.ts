// Install just the methods the component drives. The API module, error class
// and session lifecycle remain real. The client runner isolates each file.
import { afterAll } from 'bun:test';
import { api, setToken } from '../lib/api.js';

export function stubApiMethods(
  methods: Partial<Record<keyof typeof api, unknown>>,
  token: string | null = null,
) {
  const original = { ...api };
  Object.assign(api, methods);
  setToken(token);
  afterAll(() => {
    Object.assign(api, original);
    setToken(null);
  });
}
