import { MemoryAssistant, SHARED_WEEKLY_LIMIT, SHARED_WEEKLY_PICKS } from '../core/ai';
import type { Settings } from '../core/types';
import { IndexedDbBackend } from '../core/indexeddb-backend';
import { MemoryService } from '../core/service';
import { SyncService } from '../core/sync-service';
import { emitChange } from './change-bus';
import { AiError, generateJson } from './gemini';
import type { DashboardView } from './messages';

/** True when running as a real extension (not the Vite dev server or tests). */
export function isExtension(): boolean {
  return typeof chrome !== 'undefined' && !!chrome.runtime?.id;
}

let service: MemoryService | undefined;
let syncService: SyncService | undefined;
let backend: IndexedDbBackend | undefined;

/**
 * The shared MemoryService for extension-origin contexts (popup, dashboard,
 * service worker). They all open the same IndexedDB database.
 */
export function getService(): MemoryService {
  backend ??= new IndexedDbBackend();
  service ??= new MemoryService(backend, { onChange: emitChange });
  return service;
}

let assistant: MemoryAssistant | undefined;

/** Picking memories for a message is only useful while the person is still typing. */
const LIGHT_LIMITS = { timeoutMs: 8_000, totalMs: 12_000 };

/**
 * OmniMemory's free AI allowance. The shared Gemini key is not in the
 * extension: it lives on OmniMemory's server (landing/api/ai.ts, deployed
 * with the landing site), which adds it to each request and enforces the
 * weekly limits there, where they can't be reset by clearing the device.
 * VITE_OMNI_AI_URL overrides the address at build time; set it to "off" for
 * a build without the free allowance. The manifest's connect-src must list
 * the same origin.
 */
const AI_URL_SETTING = ((import.meta.env?.VITE_OMNI_AI_URL as string | undefined) ?? '').trim();
export const SHARED_AI_URL = AI_URL_SETTING === 'off' ? '' : AI_URL_SETTING || 'https://omnimemory.vercel.app/api/ai';
export const HAS_SHARED_AI = SHARED_AI_URL.length > 0;

const INSTALL_KEY = 'omni:install-id';

/**
 * A random id for this install, sent only with free-allowance requests so the
 * server can count each install's daily use. It identifies nothing else.
 */
async function installId(): Promise<string> {
  try {
    if (isExtension()) {
      const stored = (await chrome.storage.local.get(INSTALL_KEY))[INSTALL_KEY] as string | undefined;
      if (stored) return stored;
      const id = crypto.randomUUID();
      await chrome.storage.local.set({ [INSTALL_KEY]: id });
      return id;
    }
    const stored = localStorage.getItem(INSTALL_KEY);
    if (stored) return stored;
    const id = crypto.randomUUID();
    localStorage.setItem(INSTALL_KEY, id);
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

const SESSION_KEY = 'omni:gemini-key-session';

/** A key kept only until the browser closes (never written to disk by OmniMemory). */
export async function getSessionAiKey(): Promise<string | null> {
  try {
    if (isExtension()) return ((await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY] as string | undefined) ?? null;
    return sessionStorage.getItem(SESSION_KEY);
  } catch {
    return null;
  }
}

export async function setSessionAiKey(key: string | null): Promise<void> {
  if (isExtension()) {
    if (key) await chrome.storage.session.set({ [SESSION_KEY]: key });
    else await chrome.storage.session.remove(SESSION_KEY);
  } else if (key) sessionStorage.setItem(SESSION_KEY, key);
  else sessionStorage.removeItem(SESSION_KEY);
  emitChange();
}

export type AiKeySource = 'device' | 'session' | 'shared';

/** Which key the AI would use right now: the user's own first, then the free allowance (no key here). */
export async function aiKey(): Promise<{ key: string; source: 'device' | 'session' } | { source: 'shared' } | null> {
  const session = await getSessionAiKey();
  if (session) return { key: session, source: 'session' };
  const saved = await getService().getAiKey();
  if (saved) return { key: saved, source: 'device' };
  return HAS_SHARED_AI ? { source: 'shared' } : null;
}

/** For the UI: where the key comes from and, for the free allowance, this week's usage. */
export async function aiStatus(): Promise<{ source: AiKeySource | null; used: number; limit: number }> {
  const resolved = await aiKey();
  const used = resolved?.source === 'shared' ? (await getService().getAiUsage()).count : 0;
  return { source: resolved?.source ?? null, used, limit: SHARED_WEEKLY_LIMIT };
}

/**
 * The AI assistant, or null when the user hasn't turned it on. Used by the
 * extension's own pages and the service worker (for the on-page "suggest
 * from this chat"); the key never reaches a chatbot page. Each successful
 * request on the free allowance counts toward this week's.
 */
export function getAssistant(settings: Settings): MemoryAssistant | null {
  if (!settings.aiEnabled) return null;
  assistant ??= new MemoryAssistant(async (request, model, options) => {
    const resolved = await aiKey();
    if (!resolved) throw new AiError('Add your Gemini API key in Settings → AI assistant.');
    const limits = options?.light ? LIGHT_LIMITS : undefined;
    if (resolved.source !== 'shared') return generateJson(request, resolved.key, model, limits);

    // The free allowance: the server counts and enforces the limits. The
    // counts kept here only show how much is left; they block nothing.
    const kind = options?.light ? 'pick' : 'action';
    if (kind === 'action' && (await getService().getAiUsage()).count >= SHARED_WEEKLY_LIMIT) {
      // Spare the server a request it would refuse anyway.
      throw new AiError(
        `You’ve used this week’s ${SHARED_WEEKLY_LIMIT} free AI actions. They reset on Monday, or add your own Gemini key in Settings → AI assistant for unlimited use.`,
        false,
        'limit',
      );
    }
    if (kind === 'pick' && (await getService().getAiUsage('picks')).count >= SHARED_WEEKLY_PICKS) {
      throw new AiError('This week’s automatic suggestions are used up.', false, 'limit');
    }
    const auth = { url: SHARED_AI_URL, install: await installId(), kind } as const;
    let reply: unknown;
    try {
      reply = await generateJson(request, auth, model, limits);
    } catch (error) {
      // Google refused the shared key, or the server refused the request:
      // say so instead of "check your key". Passing problems (busy, a
      // hiccup) keep Gemini's own "try again" message.
      if (
        error instanceof AiError &&
        error.code !== 'limit' &&
        !error.retryable &&
        error.status !== undefined &&
        error.status >= 400 &&
        error.status < 500
      ) {
        throw new AiError(
          'The free AI allowance is busy right now. Try again later, or add your own Gemini key in Settings → AI assistant for unlimited use.',
          false,
          'limit',
          error.status,
        );
      }
      throw error;
    }
    await getService().recordAiUse(kind === 'pick' ? 'picks' : 'actions');
    return reply;
  });
  return assistant;
}

/** Chatbot memory sync bookkeeping, on the same database. */
export function getSyncService(): SyncService {
  const memories = getService();
  syncService ??= new SyncService(backend as IndexedDbBackend, memories, { onChange: emitChange });
  return syncService;
}

/** Open the dashboard, re-using an existing dashboard tab when there is one. */
export async function openDashboard(view: DashboardView = 'library'): Promise<void> {
  if (!isExtension()) {
    window.open(`/dashboard.html#/${view}`, '_blank');
    return;
  }
  const base = chrome.runtime.getURL('dashboard.html');
  const url = `${base}#/${view}`;
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'] });
    const existing = contexts.find((context) => context.documentUrl?.startsWith(base));
    if (existing && existing.tabId >= 0) {
      await chrome.tabs.update(existing.tabId, { active: true, url });
      if (existing.windowId >= 0) await chrome.windows.update(existing.windowId, { focused: true });
      return;
    }
  } catch {
    // getContexts is unavailable on older Chrome versions; fall through.
  }
  await chrome.tabs.create({ url });
}

// ── Pending capture (text sent from the right-click menu) ─────────────────

const PENDING_KEY = 'omni:pendingCapture';

export interface PendingCapture {
  text: string;
  at: number;
}

/** Held in session storage: cleared when the browser closes, never synced. */
export async function setPendingCapture(text: string): Promise<void> {
  if (!isExtension()) return;
  await chrome.storage.session.set({ [PENDING_KEY]: { text, at: Date.now() } satisfies PendingCapture });
}

export async function takePendingCapture(): Promise<PendingCapture | null> {
  if (!isExtension()) return null;
  const stored = await chrome.storage.session.get(PENDING_KEY);
  const pending = stored[PENDING_KEY] as PendingCapture | undefined;
  if (!pending) return null;
  await chrome.storage.session.remove(PENDING_KEY);
  // Ignore anything stale; the user has moved on.
  return Date.now() - pending.at < 10 * 60 * 1000 ? pending : null;
}
