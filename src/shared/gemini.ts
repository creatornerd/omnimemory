import { AI_MODEL, CHAT_MODEL, type GeminiRequest } from '../core/ai';

/**
 * The only code that talks to Google's Gemini API (see core/ai.ts for what
 * is sent and why). Used from the extension's own pages, never from a
 * chatbot page, and only after the user turned on the AI assistant.
 *
 * Two ways to reach Gemini:
 *  - with the user's own key, straight to Google (the key goes in a header,
 *    never in the URL);
 *  - with OmniMemory's free allowance, through OmniMemory's small server
 *    (landing/api/ai.ts), which holds the shared key and enforces the daily
 *    limits. The extension never has that key.
 */

export const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';
/** One request may take this long before it's given up and tried again. */
const TIMEOUT_MS = 30_000;
/** All tries together never take longer than this. */
const TOTAL_MS = 75_000;

/** Use OmniMemory's free allowance instead of a key of the user's own. */
export interface SharedAuth {
  /** The allowance server (see SHARED_AI_URL in shared/platform.ts). */
  url: string;
  /** A random id for this install, so the server can count its daily use. */
  install: string;
  /** "pick": a quick automatic check, counted apart from what the user asked for. */
  kind: 'action' | 'pick';
  /** A tester code, which lifts the server's limits until it expires. */
  code?: string;
}

export type Auth = string | SharedAuth;

export class AiError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
    /** "limit": the free allowance is used up for now. */
    readonly code?: 'limit',
    /** Gemini's HTTP status, when it answered with an error. */
    readonly status?: number,
    /** How long Gemini asked us to wait before trying again. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'AiError';
  }
}

function explain(status: number, message: string, perDay = false): string {
  if (status === 400 && /api key/i.test(message)) return 'Gemini didn’t accept the API key. Check it in Settings → AI assistant.';
  if (status === 401 || status === 403) return 'Gemini didn’t accept the API key. Check it in Settings → AI assistant.';
  if (status === 429) {
    return perDay
      ? 'Gemini’s daily limit for this key is used up. Try again tomorrow.'
      : 'Gemini is busy right now. Try again in a minute.';
  }
  if (status === 404 || status >= 500) return 'Gemini didn’t answer just now. Try again in a minute.';
  return `Gemini returned an error (${status}).`;
}

/** Google's error details: which quota was hit, and how long it asks us to wait. */
interface ErrorBody {
  error?: {
    /** "omni_limit": OmniMemory's server says the free allowance is used up. */
    code?: unknown;
    message?: string;
    details?: { quotaId?: string; violations?: { quotaId?: string }[]; retryDelay?: string }[];
  };
}

function quotaInfo(body: ErrorBody | null): { perDay: boolean; retryMs?: number } {
  const details = body?.error?.details ?? [];
  const ids = details.flatMap((detail) => [detail.quotaId, ...(detail.violations ?? []).map((v) => v.quotaId)]);
  const perDay = ids.some((id) => typeof id === 'string' && /PerDay/i.test(id));
  const delay = details.map((detail) => detail.retryDelay).find((value) => typeof value === 'string');
  const seconds = delay ? Number.parseFloat(delay) : Number.NaN;
  return { perDay, retryMs: Number.isFinite(seconds) ? seconds * 1000 : undefined };
}

/**
 * Waits before each retry. Gemini's free tier often answers "busy" (429) or,
 * for a moment, an empty "not found" (404) or "overloaded" (5xx); asking
 * again a little later usually works.
 */
const RETRY_AFTER_MS = [1200, 3500, 8000];
/** Never wait longer than this for one retry, whatever Google asks. */
const MAX_WAIT_MS = 12_000;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Models whose daily quota is used up, per key, and when to try them again.
 * Google's daily limits are per model, and on some free-tier keys one model's
 * allowance is tiny, so once a model says "used up for today" the other one
 * is asked first until Google's reset time.
 */
const outUntil = new Map<string, number>();
const authId = (auth: Auth) => (typeof auth === 'string' ? `key:${auth.slice(-12)}` : `shared:${auth.url}`);
const otherModel = (model: string) => (model === AI_MODEL ? CHAT_MODEL : AI_MODEL);
/** A model's own daily quota (not OmniMemory's allowance, which covers both models). */
const isModelDayLimit = (error: unknown): error is AiError =>
  error instanceof AiError && error.status === 429 && !error.retryable && error.code !== 'limit';

/** Forget which models were used up (for tests). */
export function resetModelLimits(): void {
  outUntil.clear();
}

/**
 * Send one request; resolve to the JSON the model returned. Passing problems
 * (busy, overloaded, an empty "not found") are retried a few times; a model
 * whose daily quota is used up hands over to the other one.
 */
export async function generateJson(
  request: GeminiRequest,
  auth: Auth,
  model: string = AI_MODEL,
  /** Shorter limits for quick automatic requests, which are better skipped than late. */
  limits: { timeoutMs?: number; totalMs?: number } = {},
): Promise<unknown> {
  if (!auth) throw new AiError('Add your Gemini API key in Settings → AI assistant.');
  // Only the two models OmniMemory is built for.
  if (model !== AI_MODEL && model !== CHAT_MODEL) throw new AiError('Unknown model.');
  const timeoutMs = limits.timeoutMs ?? TIMEOUT_MS;
  const deadline = Date.now() + (limits.totalMs ?? TOTAL_MS);
  const left = () => deadline - Date.now();
  const id = authId(auth);
  const isOut = (m: string) => (outUntil.get(`${id}|${m}`) ?? 0) > Date.now();
  const markOut = (m: string, error: AiError) =>
    // Google says when the quota resets; without that, skip it for an hour.
    outUntil.set(`${id}|${m}`, Date.now() + Math.min(error.retryAfterMs ?? 3_600_000, 24 * 3_600_000));
  if (isOut(model) && !isOut(otherModel(model))) model = otherModel(model);

  /** Ask the other model once; if that fails too, report the first error. */
  const tryOther = async (first: AiError): Promise<unknown> => {
    const other = otherModel(model);
    if (isOut(other) || left() < 3_000) throw first;
    try {
      return await generateOnce(request, auth, other, Math.min(timeoutMs, left()));
    } catch (error) {
      if (isModelDayLimit(error)) markOut(other, error);
      throw first;
    }
  };

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await generateOnce(request, auth, model, Math.min(timeoutMs, left()));
    } catch (error) {
      if (isModelDayLimit(error)) {
        markOut(model, error);
        return tryOther(error);
      }
      if (!(error instanceof AiError && error.retryable)) throw error;
      const pause = Math.min(MAX_WAIT_MS, Math.max(RETRY_AFTER_MS[attempt] ?? 0, error.retryAfterMs ?? 0));
      // Limits are per model, so the other one may still have room.
      if (attempt >= RETRY_AFTER_MS.length || left() - pause < 5_000) return tryOther(error);
      await wait(pause);
    }
  }
}

/** Where to send one request, and how. */
function target(request: GeminiRequest, auth: Auth, model: string): { url: string; headers: Record<string, string>; body: string } {
  if (typeof auth === 'string') {
    const key = auth;
    return {
      url: `${GEMINI_ORIGIN}/v1beta/models/${model}:generateContent`,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(request),
    };
  }
  return {
    url: auth.url,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, kind: auth.kind, install: auth.install, ...(auth.code ? { code: auth.code } : {}), request }),
  };
}

/** The one place this file reaches the network. */
function post(url: string, headers: Record<string, string>, body: string, signal: AbortSignal): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers,
    body,
    signal,
    credentials: 'omit',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  });
}

/**
 * Ask OmniMemory's server whether a tester code is valid. Resolves to its
 * expiry time, or null when it isn't a code (or has expired).
 */
export async function checkTesterCode(url: string, code: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await post(url, { 'Content-Type': 'application/json' }, JSON.stringify({ check: 'code', code: code.trim() }), controller.signal);
    const body = (await response.json().catch(() => null)) as { tester?: unknown; until?: unknown } | null;
    if (!response.ok) throw new AiError('Couldn’t check the code just now. Try again in a minute.');
    return body?.tester === true && typeof body.until === 'string' ? body.until : null;
  } catch (error) {
    if (error instanceof AiError) throw error;
    throw new AiError('Couldn’t reach OmniMemory to check the code. Check your connection.');
  } finally {
    clearTimeout(timer);
  }
}

async function generateOnce(request: GeminiRequest, auth: Auth, model: string, timeoutMs = TIMEOUT_MS): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const { url, headers, body: payload } = target(request, auth, model);
  let response: Response;
  try {
    response = await post(url, headers, payload, controller.signal);
  } catch {
    // Both may be passing (a stalled request, a dropped connection), so try again.
    throw new AiError(
      controller.signal.aborted ? 'Gemini took too long to answer. Try again in a minute.' : 'Couldn’t reach Gemini. Check your connection.',
      true,
    );
  } finally {
    clearTimeout(timer);
  }

  const body = (await response.json().catch(() => null)) as
    | (ErrorBody & {
        candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
        promptFeedback?: { blockReason?: string };
      })
    | null;
  if (!response.ok) {
    if (typeof auth !== 'string' && body?.error?.code === 'omni_limit') {
      throw new AiError(
        `${body.error.message ?? 'The free AI allowance is used up.'} Add your own Gemini key in Settings → AI assistant for unlimited use.`,
        false,
        'limit',
        response.status,
      );
    }
    const { perDay, retryMs } = quotaInfo(body);
    // An empty 404 is Google's front door hiccuping, not a missing model.
    const passing = response.status >= 500 || (response.status === 429 && !perDay) || (response.status === 404 && !body?.error);
    throw new AiError(
      explain(response.status, body?.error?.message ?? '', perDay),
      passing,
      undefined,
      response.status,
      retryMs,
    );
  }
  if (body?.promptFeedback?.blockReason) throw new AiError('Gemini declined to answer this one.');

  const text = (body?.candidates?.[0]?.content?.parts ?? []).map((part) => part.text ?? '').join('');
  try {
    return JSON.parse(text);
  } catch {
    throw new AiError('Gemini sent an answer OmniMemory couldn’t read. Try again.');
  }
}
