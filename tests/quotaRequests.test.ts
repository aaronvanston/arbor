import { afterEach, beforeEach, describe, expect, it, spyOn, type Mock } from 'bun:test';
import { clearMocks } from '@tauri-apps/api/mocks';
import { mockCommands } from '../src/dev/mock/answers';
import { CommandFailure } from '../src/services/commandError';
import { managementApi } from '../src/services/managementApi';
import { clearClaudeAccountCache, consumeCodexResetCredit, loadQuota, onFreePlan, parseRetryAfterMs } from '../src/services/quotaService';
import { itemAt } from './support/items';

const success = (body: unknown) => ({ status_code: 200, body });
const codexUsage = {
  rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } },
  rate_limit_reset_credits: { available_count: 2, applicable_available_count: 0 },
};
const codexFile = { name: 'codex-test.json', provider: 'codex', auth_index: 1 };

type Request = { url: string; method: string; header: Record<string, string>; data?: string; authIndex: string };
let post: Mock<typeof managementApi.post>;
let get: Mock<typeof managementApi.get>;
let calls: Request[];
let handler: (request: Request) => unknown | Promise<unknown>;

beforeEach(() => {
  calls = [];
  handler = () => { throw new Error('Unexpected API request'); };
  post = spyOn(managementApi, 'post').mockImplementation(async (path, body) => {
    // A used reset clears the core's rest for the account.
    if (path === '/reset-quota') return { status: 'ok' } as never;
    expect(path).toBe('/api-call');
    const request = body as unknown as Request;
    calls.push(request);
    return await handler(request) as never;
  });
  get = spyOn(managementApi, 'get').mockImplementation(async () => { throw new Error('Unexpected download'); });
});
afterEach(() => {
  clearClaudeAccountCache();
  post.mockRestore();
  get.mockRestore();
});

/** How a management call fails when the core answers with an error. */
const coreFailure = (status: number, reason: string) =>
  new CommandFailure({ kind: 'core', status, reason, message: `Management API error (${status}): ${reason}` });

describe('quota API compatibility', () => {
  it('Codex 使用新请求头和嵌套账户信息；积分详情失败仍显示用量及 usage 回退次数', async () => {
    handler = (request) => request.url.endsWith('/usage')
      ? success(codexUsage) : { statusCode: 403, bodyText: '{"error":"credits forbidden"}' };
    const result = await loadQuota({
      ...codexFile,
      metadata: { id_token: { chatgpt_account_id: 'account-test', plan_type: 'pro', chatgpt_subscription_active_until: '2030-01-01T00:00:00Z' } },
    });
    expect(result).toMatchObject({ status: 'success', plan: 'pro', resetCredits: 2, resetCreditsApplicable: 0, resetCreditsError: 'credits forbidden' });
    expect(result.subscriptionActiveUntil).toBe('2030-01-01T00:00:00Z');
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.header['Chatgpt-Account-Id']).toBe('account-test');
      expect(call.header['User-Agent']).toContain('codex-tui/0.149.1');
      expect(call.authIndex).toBe('1');
      expect(call.header.Authorization).toBe('Bearer $TOKEN$');
    }
    const creditCallIndex = calls.findIndex((call) => call.url.endsWith('/rate-limit-reset-credits'));
    expect(itemAt(post.mock.calls, creditCallIndex)[2]).toEqual({ timeoutMs: 8000 });
  });

  it('Codex 保留零次数，usage 的适用次数优先于详情，并优先使用用量接口套餐', async () => {
    handler = (request) => request.url.endsWith('/usage')
      ? success({ ...codexUsage, plan_type: 'team' })
      : success({ availableCount: 0, applicableAvailableCount: 3, credits: [] });
    expect(await loadQuota({ ...codexFile, plan_type: 'pro' })).toMatchObject({
      status: 'success', plan: 'team', resetCredits: 0, resetCreditsApplicable: 0,
    });
  });

  it('Codex 详情空列表不能覆盖 usage 报告的可用次数', async () => {
    handler = (request) => success(request.url.endsWith('/usage') ? codexUsage : { credits: [] });
    expect(await loadQuota(codexFile)).toMatchObject({ status: 'success', resetCredits: 2 });
  });

  // Accounts shows a turned-off account's limits grayed out, and the core still reads them for it.
  it('reads a turned-off account’s limits like any other', async () => {
    handler = (request) => success(request.url.endsWith('/usage') ? codexUsage : { credits: [] });
    expect(await loadQuota({ ...codexFile, disabled: true })).toMatchObject({ status: 'success', resetCredits: 2 });
  });

  // money-3: the provider's status said plainly, its own words quoted, and what to do next.
  it('says a provider’s refused limits read plainly, quoting what it said', async () => {
    handler = () => ({ status_code: 503, body: JSON.stringify({ error: { message: 'upstream unavailable' } }) });
    expect(await loadQuota({ name: 'claude.json', provider: 'claude', auth_index: 'c' })).toMatchObject({
      status: 'error',
      error: 'The server had a problem on its end. It said “upstream unavailable”. Try again in a moment.',
    });
  });

  // A Claude account whose billing was paused: its limits read is refused, but its profile still says the plan.
  it('keeps a Claude account’s free plan when its limits read is refused', async () => {
    handler = (request) => request.url.endsWith('/api/oauth/profile')
      ? success({ account: { has_claude_max: false, has_claude_pro: false }, organization: { uuid: 'org-1' } })
      : request.url.includes('/prepaid/credits')
        ? success({ amount: 0 })
        : { status_code: 429, body: JSON.stringify({ error: { type: 'rate_limit_error', message: 'Rate limited. Please try again later.' } }) };
    const result = await loadQuota({ name: 'claude.json', provider: 'claude', auth_index: 'c' });
    expect(result).toMatchObject({ status: 'error', plan: 'Free' });
    expect(result.error).toContain('Rate limited');
  });

  it('leaves the plan out when a Claude account’s profile can’t be read either', async () => {
    handler = () => ({ status_code: 503, body: '{}' });
    const result = await loadQuota({ name: 'claude.json', provider: 'claude', auth_index: 'c' });
    expect(result.status).toBe('error');
    expect(result.plan).toBeUndefined();
  });

  it('counts only Claude and Codex accounts on the free plan as having no paid plan', () => {
    expect(onFreePlan('claude', 'Free')).toBe(true);
    expect(onFreePlan('codex', 'free')).toBe(true);
    expect(onFreePlan('claude', 'Max 20x')).toBe(false);
    expect(onFreePlan('codex', 'plus')).toBe(false);
    expect(onFreePlan('claude', undefined)).toBe(false);
    // xAI's and Kimi's free tiers are how those accounts are meant to be used.
    expect(onFreePlan('xai', 'free')).toBe(false);
  });

  it('Codex 详情返回坏数据时报告非致命错误而不是吞掉失败', async () => {
    handler = (request) => success(request.url.endsWith('/usage') ? codexUsage : { unexpected: true });
    const result = await loadQuota(codexFile);
    expect(result.status).toBe('success');
    expect(result.resetCredits).toBe(2);
    expect(result.resetCreditsError).toContain('unrecognized');
  });

  it('Claude profile 查询失败不影响现代 Fable 额度', async () => {
    handler = (request) => request.url.endsWith('/profile')
      ? { status_code: 500 }
      : success({ limits: [{ kind: 'weekly_scoped', percent: 40, scope: { model: { display_name: 'Fable 5' } } }] });
    expect(await loadQuota({ name: 'claude.json', provider: 'claude', auth_index: 'c' })).toMatchObject({
      status: 'success', rows: [{ label: '7-day Fable window', remainingPercent: 60 }],
    });
  });

  it('Antigravity 使用元数据项目、不下载凭据，空响应后回退并读取服务端时间', async () => {
    let quotaCalls = 0;
    const serverTime = 'Tue, 01 Jan 2030 00:00:00 GMT';
    handler = (request) => {
      if (request.url.endsWith(':loadCodeAssist')) return success({ paidTier: { id: 'g1-ultra-lite-tier' } });
      quotaCalls += 1;
      return quotaCalls === 1 ? success({ groups: [] }) : {
        ...success({ groups: [{ displayName: 'Gemini', buckets: [{ remainingFraction: 0.8, resetTime: '2030-01-01T01:00:00Z' }] }] }),
        header: { Date: [serverTime] },
      };
    };
    const result = await loadQuota({ name: 'anti.json', provider: 'antigravity', auth_index: 'a', attributes: { gemini_virtual_project: 'project-test' } });
    expect(result).toMatchObject({ status: 'success', plan: 'Ultra Lite' });
    expect(get).not.toHaveBeenCalled();
    const requests = calls.filter((request) => request.url.endsWith(':retrieveUserQuotaSummary'));
    expect(requests).toHaveLength(2);
    expect(requests[1]?.url).toContain('sandbox.googleapis.com');
    requests.forEach((request) => expect(JSON.parse(request.data!)).toEqual({ project: 'project-test' }));
    expect(Math.abs((result.serverTimeOffsetMs ?? 0) - (Date.parse(serverTime) - Date.now()))).toBeLessThan(1000);
  });

  it('asks Rust for an Antigravity project id the listing leaves out, never for the credential file', async () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { value: {}, writable: true, configurable: true });
    const native = mockCommands({ get_auth_file_project_id: ({ name }) => (name === 'anti-file.json' ? 'file-project' : '') });
    try {
      handler = (request) => success(request.url.endsWith(':loadCodeAssist') ? {} : {
        groups: [{ buckets: [{ remainingFraction: 1 }] }],
      });
      expect((await loadQuota({ name: 'anti-file.json', provider: 'antigravity', auth_index: 'a' })).status).toBe('success');
      expect(native.map(({ command, args }) => ({ command, args }))).toEqual([{ command: 'get_auth_file_project_id', args: { name: 'anti-file.json' } }]);
      expect(get).not.toHaveBeenCalled();
      expect(calls.find((request) => request.url.endsWith(':retrieveUserQuotaSummary'))?.data).toBe('{"project":"file-project"}');
    } finally {
      clearMocks();
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });

  it('makes no request without an auth index, nor to reset a turned-off account', async () => {
    expect((await loadQuota({ provider: 'kimi' })).status).toBe('error');
    await expect(consumeCodexResetCredit({ ...codexFile, disabled: true })).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('xAI quota queries aligned with Management Center', () => {
  const file = { name: 'xai.json', provider: 'x-ai', auth_index: 'x' };

  it('一个账单失败时保留另一个接口的真实额度，不探测', async () => {
    handler = (request) => request.url.includes('format=credits')
      ? { status_code: 403, body: 'weekly denied' }
      : success({ config: { monthlyLimit: 1000, used: 0 } });
    const result = await loadQuota({ ...file, metadata: { user: { id: 'u' } } });
    expect(result).toMatchObject({ status: 'success', rows: [{ remainingPercent: 100 }] });
    expect(calls).toHaveLength(2);
    calls.forEach((request) => expect(request.header['x-userid']).toBe('u'));
  });

  it('付费账号直接探测，profile 失败不影响聊天成功', async () => {
    handler = (request) => request.url.endsWith('/me')
      ? { status_code: 403, body: 'profile denied' } : success({});
    const result = await loadQuota({ ...file, using_api: true, prefix: 'paid' });
    expect(result).toMatchObject({ status: 'success', plan: 'Paid' });
    expect(result.rows[0]?.remainingPercent).toBeNull();
    expect(result.rows[0]?.detail).toContain('Paid API chat is available');
    expect(calls).toHaveLength(2);
    expect(calls.map((request) => request.url)).toEqual([
      'https://api.x.ai/v1/me', 'https://api.x.ai/v1/chat/completions',
    ]);
    const probe = itemAt(calls, 1);
    expect(JSON.parse(probe.data!)).toEqual({
      model: 'grok-4.5', messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1, stream: false,
    });
    expect(probe.method).toBe('POST');
    expect(probe.header).toEqual({
      Authorization: 'Bearer $TOKEN$', accept: 'application/json', 'Content-Type': 'application/json',
    });
    post.mock.calls.forEach((call) => expect(call[2]).toEqual({ timeoutMs: 15000 }));
  });

  it('账单为空后探测成功只显示账户可用，不伪造额度', async () => {
    handler = () => success({});
    const result = await loadQuota(file);
    expect(result).toMatchObject({ status: 'success', plan: 'Paid', rows: [{ remainingPercent: null }] });
    expect(calls).toHaveLength(4);
  });

  it('账单和回退都失败时保留原始账单错误', async () => {
    handler = (request) => request.url.includes('cli-chat-proxy')
      ? { status_code: 403, body: 'billing denied' } : { status_code: 429, body: 'paid denied' };
    expect(await loadQuota(file)).toMatchObject({ status: 'error', error: 'The server refused the request. It said “billing denied”.' });
    expect(calls).toHaveLength(4);
  });

  it('已识别付费账号聊天失败时显示聊天错误', async () => {
    handler = (request) => request.url.endsWith('/me')
      ? success({}) : { status_code: 429, body: 'chat denied' };
    expect(await loadQuota({ ...file, using_api: true, prefix: 'paid' }))
      .toMatchObject({ status: 'error', error: 'The server is getting too many requests. It said “chat denied”. Try again in a few minutes.' });
    expect(calls).toHaveLength(2);
  });

  it('合并缺失百分比与零用量后仍查询成功，不触发探测', async () => {
    handler = (request) => success({ config: request.url.includes('format=credits')
      ? { currentPeriod: { type: 'weekly' } } : { creditUsagePercent: 0 } });
    expect(await loadQuota(file)).toMatchObject({
      status: 'success', rows: [{ remainingPercent: 100 }],
    });
    expect(calls).toHaveLength(2);
  });

  it('已识别的空周周期或零按量上限不触发付费探测', async () => {
    for (const config of [{ currentPeriod: { type: 'weekly' } }, { onDemandCap: 0 }]) {
      calls = [];
      handler = () => success({ config });
      expect(await loadQuota(file)).toMatchObject({
        status: 'success', rows: [{ remainingPercent: null }],
      });
      expect(calls).toHaveLength(2);
    }
  });
  it('仅有账单周期也不触发付费回退', async () => {
    handler = () => success({ config: { billingPeriodEnd: '2030-01-01T00:00:00Z' } });
    expect(await loadQuota(file)).toMatchObject({
      status: 'success', rows: [{ remainingPercent: null }],
    });
    expect(calls).toHaveLength(2);
  });
});
describe('quota request synchronization', () => {
  it('跨页面重复刷新共用同一个请求', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    handler = async (request) => {
      await gate;
      return success(request.url.endsWith('/usage') ? codexUsage : { available_count: 2 });
    };
    const first = loadQuota(codexFile);
    const second = loadQuota(codexFile);
    expect(second).toBe(first);
    release();
    await Promise.all([first, second]);
    expect(calls).toHaveLength(2);
  });

  it('重置期间刷新等待重置结果，连续点击只消费一次且随后重查用量', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    handler = async (request) => {
      if (request.url.endsWith('/consume')) {
        await gate;
        return success({ code: 'reset' });
      }
      return success(request.url.endsWith('/usage') ? codexUsage : { available_count: 1 });
    };
    const reset = consumeCodexResetCredit(codexFile);
    const secondReset = consumeCodexResetCredit(codexFile);
    const refresh = loadQuota(codexFile);
    expect(secondReset).toBe(reset);
    release();
    expect((await reset).status).toBe('success');
    expect(await refresh).toEqual(await reset);
    const consumes = calls.filter((request) => request.url.endsWith('/consume'));
    expect(consumes).toHaveLength(1);
    expect(JSON.parse(itemAt(consumes, 0).data!).redeem_request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls.map((request) => request.method)).toEqual(['GET', 'POST', 'GET', 'GET']);
  });

  it('已有刷新结束后才消费重置积分，避免把旧请求结果当成重置后的额度', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    handler = async (request) => {
      await gate;
      if (request.url.endsWith('/consume')) return success({ code: 'reset' });
      return success(request.url.endsWith('/usage') ? codexUsage : { available_count: 1 });
    };
    const refresh = loadQuota(codexFile);
    const reset = consumeCodexResetCredit(codexFile);
    await Promise.resolve();
    expect(calls.some((request) => request.url.endsWith('/consume'))).toBe(false);
    release();
    await Promise.all([refresh, reset]);
    expect(calls.map((request) => request.method)).toEqual(['GET', 'GET', 'GET', 'POST', 'GET', 'GET']);
  });

  it('重置失败后释放锁，允许重新刷新', async () => {
    const file = { ...codexFile, name: 'codex-denied.json' };
    handler = (request) => request.url.endsWith('/consume')
      ? { status_code: 409, body: 'reset denied' }
      : success(request.url.endsWith('/usage') ? codexUsage : { available_count: 1 });
    const reset = consumeCodexResetCredit(file);
    const refresh = loadQuota(file);
    expect((await reset).actionResult).toMatchObject({ status: 'error', message: expect.stringContaining('The provider answered: reset denied.') });
    expect(await refresh).toEqual(await reset);
    expect((await loadQuota(file)).status).toBe('success');
  });

  it('names the host when the core’s request got no answer, but only for reads', async () => {
    handler = () => { throw coreFailure(502, 'request failed'); };
    expect(await loadQuota(codexFile)).toMatchObject({ status: 'error', error: 'Couldn’t reach chatgpt.com. Check the network or DNS.' });
    // A reset may have gone through before the answer was lost, so it doesn't blame the host, only says the core didn't finish.
    expect((await consumeCodexResetCredit({ ...codexFile, name: 'codex-lost.json' })).actionResult?.message)
      .toContain('The core couldn’t finish the request.');
    // Other failures are left as the core put them.
    handler = () => { throw coreFailure(502, 'failed to read response'); };
    expect(await loadQuota(codexFile)).toMatchObject({ status: 'error', error: 'Management API error (502): failed to read response', errorKind: 'other' });
  });

  it('classifies HTTP 429, 401/403, 5xx and unreachable errors and parses Retry-After headers', async () => {
    const now = Date.UTC(2030, 0, 1, 0, 0, 0);
    expect(parseRetryAfterMs({ 'Retry-After': ['120'] }, now)).toBe(120_000);
    expect(parseRetryAfterMs({ 'retry-after': '5' }, now)).toBe(30_000);
    expect(parseRetryAfterMs({ 'Retry-After': '99999' }, now)).toBe(30 * 60_000);
    expect(parseRetryAfterMs({ 'Retry-After': [new Date(now + 180_000).toUTCString()] }, now)).toBe(180_000);
    expect(parseRetryAfterMs({ 'Retry-After': ['invalid'] }, now)).toBeUndefined();

    handler = () => ({
      status_code: 429,
      header: { 'Retry-After': ['240'] },
      body: JSON.stringify({ error: { message: 'Rate limited. Please try again later.' } }),
    });
    const before = Date.now();
    const limited = await loadQuota({ name: 'claude-429.json', provider: 'claude', auth_index: 'c429' });
    expect(limited).toMatchObject({ status: 'error', errorKind: 'rate-limit' });
    expect(limited.retryAfterMs).toBeGreaterThanOrEqual(before + 239_000);
    expect(limited.retryAfterMs).toBeLessThanOrEqual(Date.now() + 241_000);
    // Only one /api/oauth/usage attempt on 429, never a fallback double-hit.
    expect(calls.filter((request) => request.url.includes('/api/oauth/usage'))).toHaveLength(1);

    handler = () => ({ status_code: 401, body: JSON.stringify({ error: { message: 'token expired' } }) });
    expect(await loadQuota({ name: 'claude-401.json', provider: 'claude', auth_index: 'c401' })).toMatchObject({ status: 'error', errorKind: 'auth' });

    handler = () => { throw coreFailure(502, 'request failed'); };
    expect(await loadQuota(codexFile)).toMatchObject({ status: 'error', errorKind: 'unreachable' });
  });
});
