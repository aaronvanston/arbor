import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { clearMocks } from '@tauri-apps/api/mocks';
import { coreReply, mockCommands } from '../src/dev/mock/answers';
import { ensureAccountsLoaded, getAccountsSnapshot, resetAccountsStore } from '../src/services/accountsStore';
import { updateQuotaCache } from '../src/services/quotaCache';
import type { AuthFile } from '../src/services/quotaService';

const account = (name: string): AuthFile =>
  ({ name: `${name}.json`, provider: 'claude', auth_index: name, source: 'file', account_type: 'oauth' }) as AuthFile;

let originalWindow: PropertyDescriptor | undefined;
let paths: string[];
let failListing: boolean | 'core' | 'v8-missing';

beforeEach(() => {
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { value: {}, writable: true, configurable: true });
  paths = [];
  failListing = false;
  mockCommands({
    management_request: async ({ request }) => {
      paths.push(request.path);
      // Answered a moment later, as the core would, so the callers below overlap.
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (request.path === '/v8/management/credentials') {
        if (failListing === 'v8-missing') throw { kind: 'core', status: 404, reason: 'not found', message: 'Management API error (404): not found' };
        if (failListing === 'core') throw { kind: 'core', status: 500, reason: 'couldn’t read the auth directory', message: 'Management API error (500): couldn’t read the auth directory' };
        if (failListing) throw 'offline';
        return coreReply({ files: [account('work-load')] });
      }
      if (request.path === '/auth-files') {
        return coreReply({ files: [account('work-load')] });
      }
      throw 'offline';
    },
  });
});

afterEach(() => {
  resetAccountsStore();
  updateQuotaCache((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith('work-load'))));
  clearMocks();
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

describe('loading the accounts once', () => {
  it('lists them once when everything asks at the same time', async () => {
    // The sidebar, its limits, Home, its accounts and the limits monitor all ask as the core becomes ready.
    await Promise.all(Array.from({ length: 5 }, () => ensureAccountsLoaded()));
    expect(paths.filter((path) => path === '/v8/management/credentials')).toHaveLength(1);
    const limitChecks = paths.filter((path) => path === '/api-call').length;
    // As many limit checks as one caller alone makes.
    resetAccountsStore();
    updateQuotaCache((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith('work-load'))));
    paths = [];
    await ensureAccountsLoaded();
    expect(paths.filter((path) => path === '/api-call')).toHaveLength(limitChecks);
    expect(getAccountsSnapshot().files.map((file) => file.name)).toEqual(['work-load.json']);
  });

  it('doesn’t list them again once they’re loaded', async () => {
    await ensureAccountsLoaded();
    await ensureAccountsLoaded();
    expect(paths.filter((path) => path === '/v8/management/credentials')).toHaveLength(1);
  });

  it('lists them again after a listing that failed', async () => {
    failListing = true;
    await ensureAccountsLoaded();
    expect(getAccountsSnapshot().error).not.toBe('');
    failListing = false;
    await ensureAccountsLoaded();
    expect(paths.filter((path) => path === '/v8/management/credentials')).toHaveLength(2);
    expect(getAccountsSnapshot().files.map((file) => file.name)).toEqual(['work-load.json']);
  });

  it('falls back to /auth-files on pre-v8 cores where /v8/management/credentials returns 404', async () => {
    failListing = 'v8-missing';
    await ensureAccountsLoaded();
    expect(paths.filter((path) => path === '/v8/management/credentials')).toHaveLength(1);
    expect(paths.filter((path) => path === '/auth-files')).toHaveLength(1);
    expect(getAccountsSnapshot().files.map((file) => file.name)).toEqual(['work-load.json']);
  });

  it('says in plain words why a listing failed', async () => {
    failListing = 'core';
    await ensureAccountsLoaded();
    expect(getAccountsSnapshot().error).toBe('The core couldn’t finish the request. Try again in a moment.');
  });
});
