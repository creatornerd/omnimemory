import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIMITS, cleanRequest, createHandler, memoryCounter, testerUntil, weekStart, type Counter } from '../landing/api/ai';

const ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const INSTALL = '0b9f2a4e-1111-4222-8333-444455556666';

const geminiRequest = {
  systemInstruction: { parts: [{ text: 'Pick memories.' }] },
  contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
  generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: { type: 'object' } },
};

function call(
  handle: (request: Request) => Promise<Response>,
  body: unknown = { model: 'gemini-3.5-flash-lite', kind: 'action', install: INSTALL, request: geminiRequest },
  init: { origin?: string | null; ip?: string; method?: string } = {},
) {
  const headers = new Headers({ 'Content-Type': 'application/json', 'x-forwarded-for': init.ip ?? '203.0.113.7' });
  if (init.origin !== null) headers.set('origin', init.origin ?? ORIGIN);
  return handle(
    new Request('https://omnimemory.vercel.app/api/ai', {
      method: init.method ?? 'POST',
      headers,
      body: init.method === 'OPTIONS' ? undefined : JSON.stringify(body),
    }),
  );
}

function setup(counter: Counter = memoryCounter(), env: Record<string, string> = {}) {
  const upstream = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  const handle = createHandler({ GEMINI_API_KEY: 'server-only-key', ...env }, counter, upstream as unknown as typeof fetch);
  return { handle, upstream };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the free AI allowance server', () => {
  it('adds the key itself and passes Gemini’s answer back', async () => {
    const { handle, upstream } = setup();
    const response = await call(handle);
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(await response.json()).toEqual({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] });
    const [url, init] = upstream.mock.calls[0];
    expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
    expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('server-only-key');
    // The key is never in what goes back to the extension.
    expect(JSON.stringify([...response.headers])).not.toContain('server-only-key');
  });

  it('answers only extension pages', async () => {
    const { handle, upstream } = setup();
    expect((await call(handle, undefined, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await call(handle, undefined, { origin: null })).status).toBe(403);
    expect((await call(handle, undefined, { method: 'OPTIONS' })).status).toBe(204);
    const pinned = setup(memoryCounter(), { ALLOWED_ORIGINS: 'chrome-extension://onlythisone' });
    expect((await call(pinned.handle)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('refuses other models and requests that aren’t OmniMemory’s', async () => {
    const { handle, upstream } = setup();
    const base = { kind: 'action', install: INSTALL, request: geminiRequest };
    expect((await call(handle, { ...base, model: 'gemini-ultra' })).status).toBe(400);
    expect((await call(handle, { ...base, model: 'gemini-3.5-flash', install: 'x' })).status).toBe(400);
    const notJson = { ...geminiRequest, generationConfig: { ...geminiRequest.generationConfig, responseMimeType: 'text/plain' } };
    expect((await call(handle, { ...base, model: 'gemini-3.5-flash', request: notJson })).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('strips anything beyond text prompts and caps the answer length', () => {
    const cleaned = cleanRequest({
      ...geminiRequest,
      tools: [{ googleSearch: {} }],
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { ...geminiRequest.generationConfig, maxOutputTokens: 1_000_000, temperature: 9 },
    }) as Record<string, any>;
    expect(cleaned.tools).toBeUndefined();
    expect(cleaned.generationConfig.maxOutputTokens).toBe(8192);
    expect(cleaned.generationConfig.temperature).toBe(1);
    expect(cleanRequest({ ...geminiRequest, contents: [{ role: 'user', parts: [{ inlineData: { data: 'x' } }] }] })).toBeNull();
  });

  it('counts each install by the week, from Monday 00:00 UTC', async () => {
    expect(weekStart(new Date('2026-11-23T00:00:00Z'))).toBe('2026-11-23'); // Monday
    expect(weekStart(new Date('2026-11-29T23:59:59Z'))).toBe('2026-11-23'); // Sunday
    expect(weekStart(new Date('2026-11-30T00:00:00Z'))).toBe('2026-11-30');
    expect(weekStart(new Date('2027-01-01T12:00:00Z'))).toBe('2026-12-28'); // across the new year

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-23T09:00:00Z'));
    const { handle } = setup(memoryCounter(() => Date.now()));
    for (let i = 0; i < LIMITS.install.action - 1; i += 1) expect((await call(handle)).status).toBe(200);
    // Later in the same week, only one is left.
    vi.setSystemTime(new Date('2026-11-29T20:00:00Z'));
    expect((await call(handle)).status).toBe(200);
    expect((await call(handle)).status).toBe(429);
    // A new week starts again.
    vi.setSystemTime(new Date('2026-11-30T00:00:01Z'));
    expect((await call(handle)).status).toBe(200);
  });

  it('stops each install at its weekly actions, counted on the server', async () => {
    const { handle, upstream } = setup();
    for (let i = 0; i < LIMITS.install.action; i += 1) expect((await call(handle)).status).toBe(200);
    const over = await call(handle);
    expect(over.status).toBe(429);
    expect((await over.json()).error.code).toBe('omni_limit');
    expect(upstream).toHaveBeenCalledTimes(LIMITS.install.action);
    // Picks have their own allowance.
    const pick = await call(handle, { model: 'gemini-3.5-flash-lite', kind: 'pick', install: INSTALL, request: geminiRequest });
    expect(pick.status).toBe(200);
  });

  it('stops a flood of new install ids from one address', async () => {
    const { handle } = setup();
    let last = 0;
    for (let i = 0; i <= LIMITS.ip.action; i += 1) {
      const install = `fresh-install-${String(i).padStart(4, '0')}`;
      last = (await call(handle, { model: 'gemini-3.5-flash-lite', kind: 'action', install, request: geminiRequest })).status;
    }
    expect(last).toBe(429);
  });

  it('enforces the overall daily cap', async () => {
    const { handle } = setup(memoryCounter(), { GLOBAL_DAILY_LIMIT: '2' });
    const send = (ip: string) =>
      call(handle, { model: 'gemini-3.5-flash-lite', kind: 'action', install: `install-for-${ip.replaceAll(".", "-")}`, request: geminiRequest }, { ip });
    expect((await send('198.51.100.1')).status).toBe(200);
    expect((await send('198.51.100.2')).status).toBe(200);
    expect((await send('198.51.100.3')).status).toBe(429);
  });

  it('doesn’t count requests Gemini failed', async () => {
    const counter = memoryCounter();
    const failing = vi.fn(async () => new Response('{"error":{"message":"busy"}}', { status: 503 }));
    const handle = createHandler({ GEMINI_API_KEY: 'k' }, counter, failing as unknown as typeof fetch);
    for (let i = 0; i < LIMITS.install.action + 3; i += 1) expect((await call(handle)).status).toBe(503);
  });

  it('lets a tester code skip every limit until it expires', async () => {
    const env = { TESTER_CODES: 'OMNI-TEST-AAAA-BBBB@2099-01-01T00:00:00Z,OMNI-OLD-CODE-0000@2020-01-01T00:00:00Z', GLOBAL_DAILY_LIMIT: '3' };
    const { handle, upstream } = setup(memoryCounter(), env);
    const body = (code?: string) => ({ model: 'gemini-3.5-flash-lite', kind: 'action', install: INSTALL, request: geminiRequest, ...(code ? { code } : {}) });
    // Well past every limit (per install, per IP and overall) with the code, lower case and all.
    for (let i = 0; i < LIMITS.install.action + 5; i += 1) expect((await call(handle, body('omni-test-aaaa-bbbb'))).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(LIMITS.install.action + 5);
    // Without it, or with an expired or made-up one, the normal limits apply (overall cap of 3 here).
    for (let i = 0; i < 3; i += 1) expect((await call(handle, body(i === 0 ? 'OMNI-OLD-CODE-0000' : 'NOT-A-REAL-CODE-1234'))).status).toBe(200);
    expect((await call(handle, body())).status).toBe(429);
  });

  it('checks a tester code and says when it expires', async () => {
    const env = { TESTER_CODES: 'OMNI-TEST-AAAA-BBBB@2099-01-01T00:00:00Z' };
    const { handle, upstream } = setup(memoryCounter(), env);
    const ok = await call(handle, { check: 'code', code: ' omni-test-aaaa-bbbb ' });
    expect(await ok.json()).toEqual({ tester: true, until: '2099-01-01T00:00:00.000Z' });
    const bad = await call(handle, { check: 'code', code: 'OMNI-TEST-AAAA-BBBC' });
    expect(await bad.json()).toEqual({ tester: false, until: null });
    expect(upstream).not.toHaveBeenCalled();
    // A code stops working the moment it expires.
    expect(testerUntil('OMNI-TEST-AAAA-BBBB', env, new Date('2098-12-31T23:59:59Z'))).not.toBeNull();
    expect(testerUntil('OMNI-TEST-AAAA-BBBB', env, new Date('2099-01-01T00:00:00Z'))).toBeNull();
    expect(testerUntil('anything', {}, new Date())).toBeNull();
  });

  it('refuses to hand out the key when it can’t count', async () => {
    const broken: Counter = {
      incr: async () => {
        throw new Error('down');
      },
      decr: async () => {},
    };
    const { handle, upstream } = setup(broken);
    expect((await call(handle)).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });
});
