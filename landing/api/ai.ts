/**
 * OmniMemory's free AI allowance, served from the landing site.
 *
 * The shared Gemini key lives only here, in the Vercel environment variable
 * GEMINI_API_KEY. The extension never sees it: it sends the request it would
 * have sent to Gemini, and this function checks it, counts it against the
 * limits, adds the key and passes it on. Gemini's answer comes back
 * as it is, so the extension reads it the same way as with its own key.
 *
 * Limits (enforced here, not on the device):
 *  - per install, per week: 15 actions (what the user asked for) and 150
 *    picks (the quick automatic "which memories fit this message" checks);
 *  - per IP address, per week: a few installs' worth, so a fresh install id
 *    doesn't get a fresh allowance;
 *  - overall, per day: GLOBAL_DAILY_LIMIT requests, so nobody can use up the key.
 * Weeks start on Monday at 00:00 UTC; days at 00:00 UTC.
 *
 * Counts are kept in Upstash Redis (the Vercel KV / Upstash integration sets
 * KV_REST_API_URL + KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL +
 * UPSTASH_REDIS_REST_TOKEN). Without it they're kept in the function's
 * memory, which resets when Vercel starts a new instance: still a limit,
 * but a loose one.
 *
 * Nothing is stored except those counts, kept under one-way hashes of the
 * install id and IP address and dropped after about a week; prompts and answers
 * are passed through, never logged or kept.
 *
 * Tester codes (TESTER_CODES, "CODE@2026-12-13T00:00:00Z", comma-separated)
 * lift every limit above for whoever pastes one into the extension, until
 * the code's own expiry time. After that the code is simply ignored. Google's
 * own quota for the key still applies.
 *
 * Only requests from extension pages are answered (the Origin header), and
 * only the two Gemini models OmniMemory uses. A script can fake an Origin,
 * which is why the limits above, not the Origin check, are what protect the key.
 */

export const MODELS = ['gemini-3.5-flash-lite', 'gemini-3.5-flash'] as const;

/** Per week. Keep in step with SHARED_WEEKLY_LIMIT / SHARED_WEEKLY_PICKS in src/core/ai.ts. */
export const LIMITS = {
  install: { action: 15, pick: 150 },
  ip: { action: 60, pick: 600 },
} as const;

const DEFAULT_GLOBAL_LIMIT = 3000;
/** The biggest request the extension makes (a full library scan) fits well inside this. */
const MAX_BODY_BYTES = 400_000;
const MAX_OUTPUT_TOKENS = 8192;
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models';
const TIMEOUT_MS = 30_000;

type Kind = 'action' | 'pick';

export interface Counter {
  /** Add one to `key` and return the new count. The key is dropped after `ttlSeconds`. */
  incr(key: string, ttlSeconds: number): Promise<number>;
  /** Take one back (the request failed, so it shouldn't count). */
  decr(key: string): Promise<void>;
}

export interface Env {
  GEMINI_API_KEY?: string;
  GLOBAL_DAILY_LIMIT?: string;
  /** Comma-separated extension origins, e.g. chrome-extension://abc…; unset allows any extension page. */
  ALLOWED_ORIGINS?: string;
  /** Comma-separated "CODE@expiry" pairs; each code lifts the limits until its expiry (ISO time). */
  TESTER_CODES?: string;
}

/** When `code` is a tester code that hasn't expired, its expiry; otherwise null. */
export function testerUntil(code: unknown, env: Env, now: Date = new Date()): Date | null {
  if (typeof code !== 'string') return null;
  const wanted = code.trim().toUpperCase();
  if (wanted.length < 12 || wanted.length > 64) return null;
  for (const entry of (env.TESTER_CODES ?? '').split(',')) {
    const at = entry.lastIndexOf('@');
    if (at < 1) continue;
    const name = entry.slice(0, at).trim().toUpperCase();
    const until = new Date(entry.slice(at + 1).trim());
    if (Number.isNaN(until.getTime()) || name !== wanted) continue;
    return until > now ? until : null;
  }
  return null;
}

// ── Counters ───────────────────────────────────────────────────────────────

export function memoryCounter(now: () => number = Date.now): Counter {
  const counts = new Map<string, { count: number; expires: number }>();
  return {
    async incr(key, ttlSeconds) {
      const time = now();
      // Expired keys are dropped as new ones arrive.
      for (const [existing, entry] of counts) if (entry.expires <= time) counts.delete(existing);
      const entry = counts.get(key) ?? { count: 0, expires: time + ttlSeconds * 1000 };
      entry.count += 1;
      counts.set(key, entry);
      return entry.count;
    },
    async decr(key) {
      const entry = counts.get(key);
      if (entry && entry.count > 0) entry.count -= 1;
    },
  };
}

export function redisCounter(url: string, token: string, fetchImpl: typeof fetch = fetch): Counter {
  const run = async (commands: (string | number)[][]) => {
    const response = await fetchImpl(`${url.replace(/\/$/, '')}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(commands),
    });
    if (!response.ok) throw new Error(`Counter store answered ${response.status}`);
    return (await response.json()) as { result?: unknown; error?: string }[];
  };
  return {
    async incr(key, ttlSeconds) {
      const [first] = await run([
        ['INCR', key],
        ['EXPIRE', key, ttlSeconds, 'NX'],
      ]);
      if (typeof first?.result !== 'number') throw new Error(first?.error ?? 'Counter store sent no count');
      return first.result;
    },
    async decr(key) {
      await run([['DECR', key]]);
    },
  };
}

function counterFromEnv(): Counter {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  const url = env.KV_REST_API_URL ?? env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN ?? env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) return redisCounter(url, token);
  console.warn('OmniMemory AI: no Redis configured, so limits are kept per instance only.');
  return memoryCounter();
}

// ── Checking the request ───────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function textParts(value: unknown): { text: string }[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) return null;
  const parts = value.map((part) => (isRecord(part) && typeof part.text === 'string' ? { text: part.text } : null));
  return parts.every(Boolean) ? (parts as { text: string }[]) : null;
}

/**
 * Rebuild the request from only the fields OmniMemory sends, so the key
 * can't be used for anything else (tools, files, images, long answers).
 */
export function cleanRequest(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const system = isRecord(value.systemInstruction) ? textParts(value.systemInstruction.parts) : null;
  if (!system) return null;
  if (!Array.isArray(value.contents) || value.contents.length === 0 || value.contents.length > 60) return null;
  const contents = value.contents.map((turn) => {
    if (!isRecord(turn) || (turn.role !== 'user' && turn.role !== 'model')) return null;
    const parts = textParts(turn.parts);
    return parts ? { role: turn.role, parts } : null;
  });
  if (!contents.every(Boolean)) return null;
  const config = isRecord(value.generationConfig) ? value.generationConfig : null;
  if (!config || config.responseMimeType !== 'application/json' || !isRecord(config.responseSchema)) return null;
  const temperature = typeof config.temperature === 'number' ? Math.min(Math.max(config.temperature, 0), 1) : 0;
  const thinking = isRecord(config.thinkingConfig) ? config.thinkingConfig.thinkingLevel : undefined;
  return {
    systemInstruction: { parts: system },
    contents,
    generationConfig: {
      temperature,
      responseMimeType: 'application/json',
      responseSchema: config.responseSchema,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      ...(thinking === 'minimal' || thinking === 'low' ? { thinkingConfig: { thinkingLevel: thinking } } : {}),
    },
  };
}

function originAllowed(origin: string | null, env: Env): boolean {
  if (!origin) return false;
  const listed = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (listed.length > 0) return listed.includes(origin);
  return /^(chrome-extension|moz-extension):\/\/[a-z0-9-]+$/i.test(origin);
}

function clientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || request.headers.get('x-real-ip') || 'unknown';
}

/** Counts are kept a little longer than the period they cover, then dropped. */
const WEEK_TTL = 8 * 86_400;
const DAY_TTL = 2 * 86_400;

/** "2026-11-23": the Monday (UTC) that starts the week `date` is in. */
export function weekStart(date: Date): string {
  const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return monday.toISOString().slice(0, 10);
}

async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

// ── The handler ────────────────────────────────────────────────────────────

/** The answer the extension maps to "this week's free allowance is used up". */
function limitReached(message: string, cors: Record<string, string>): Response {
  return Response.json({ error: { code: 'omni_limit', message } }, { status: 429, headers: cors });
}

export function createHandler(env: Env, counter: Counter, fetchImpl: typeof fetch = fetch) {
  const globalLimit = Number.parseInt(env.GLOBAL_DAILY_LIMIT ?? '', 10) || DEFAULT_GLOBAL_LIMIT;

  return async function handle(request: Request): Promise<Response> {
    const origin = request.headers.get('origin');
    if (!originAllowed(origin, env)) return new Response('Not allowed', { status: 403 });
    const cors = {
      'Access-Control-Allow-Origin': origin as string,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'Cache-Control': 'no-store',
      Vary: 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: cors });
    if (!env.GEMINI_API_KEY) return Response.json({ error: { message: 'Not configured' } }, { status: 503, headers: cors });

    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return Response.json({ error: { message: 'Too large' } }, { status: 413, headers: cors });
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return Response.json({ error: { message: 'Bad request' } }, { status: 400, headers: cors });
    }
    if (!isRecord(body)) return Response.json({ error: { message: 'Bad request' } }, { status: 400, headers: cors });
    const now = new Date();
    const tester = testerUntil(body.code, env, now);
    // The extension checks a code when it's pasted in, before using it.
    if (body.check === 'code') {
      return Response.json({ tester: tester !== null, until: tester?.toISOString() ?? null }, { headers: cors });
    }
    const model = body.model;
    const kind: Kind = body.kind === 'pick' ? 'pick' : 'action';
    const install = typeof body.install === 'string' && /^[a-z0-9-]{16,64}$/i.test(body.install) ? body.install : null;
    const cleaned = cleanRequest(body.request);
    if (typeof model !== 'string' || !(MODELS as readonly string[]).includes(model) || !install || !cleaned) {
      return Response.json({ error: { message: 'Bad request' } }, { status: 400, headers: cors });
    }

    const day = now.toISOString().slice(0, 10);
    const week = weekStart(now);
    // Counted under a one-way hash: the store never holds an IP address or install id.
    const keys = {
      install: `omni:w${week}:${kind}:install:${await hash(`${week}:install:${install}`)}`,
      ip: `omni:w${week}:${kind}:ip:${await hash(`${week}:ip:${clientIp(request)}`)}`,
      global: `omni:d${day}:global`,
    };
    const counted: string[] = [];
    const takeBack = () => Promise.all(counted.map((key) => counter.decr(key).catch(() => undefined)));
    // A valid tester code skips every limit (and isn't counted).
    if (!tester) {
      try {
        const own = await counter.incr(keys.install, WEEK_TTL);
        counted.push(keys.install);
        if (own > LIMITS.install[kind]) {
          await takeBack();
          return limitReached(
            kind === 'pick'
              ? 'This week’s automatic suggestions are used up.'
              : `You’ve used this week’s ${LIMITS.install.action} free AI actions.`,
            cors,
          );
        }
        const ip = await counter.incr(keys.ip, WEEK_TTL);
        counted.push(keys.ip);
        const all = await counter.incr(keys.global, DAY_TTL);
        counted.push(keys.global);
        if (ip > LIMITS.ip[kind] || all > globalLimit) {
          await takeBack();
          return limitReached(
            all > globalLimit ? 'The free AI allowance is used up for today.' : 'The free AI allowance is used up for this week.',
            cors,
          );
        }
      } catch (error) {
        // Better to stop than to hand out the key with no limit.
        await takeBack();
        console.error('OmniMemory AI: counter store failed', error);
        return Response.json({ error: { message: 'Busy' } }, { status: 503, headers: cors });
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const upstream = await fetchImpl(`${GEMINI}/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        body: JSON.stringify(cleaned),
        signal: controller.signal,
      });
      const text = await upstream.text();
      // Failed requests don't use up anyone's allowance.
      if (!upstream.ok) await takeBack();
      return new Response(text, {
        status: upstream.status,
        headers: { ...cors, 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' },
      });
    } catch {
      await takeBack();
      return Response.json({ error: { message: 'Gemini didn’t answer' } }, { status: 504, headers: cors });
    } finally {
      clearTimeout(timer);
    }
  };
}

let handler: ((request: Request) => Promise<Response>) | undefined;

export default {
  fetch(request: Request): Promise<Response> {
    const env = (globalThis as { process?: { env?: Env } }).process?.env ?? {};
    handler ??= createHandler(env, counterFromEnv());
    return handler(request);
  },
};
