// ============================================================
// Device Mode switch + API interceptor.
//
// In Device Mode (the default for the expo demo), every /api/*
// call is answered on this device by the local backend — no
// server, no internet. In Server Mode, calls go to the real
// backend exactly as before.
// ============================================================

import { handleLocalApi } from './localBackend';
import { offlineStorage } from './offlineStorage';

export type AppMode = 'device' | 'server';

const MODE_KEY = 'facevote_app_mode';

export function getAppMode(): AppMode {
  try {
    return window.localStorage.getItem(MODE_KEY) === 'server' ? 'server' : 'device';
  } catch {
    return 'device';
  }
}

export function setAppMode(mode: AppMode): void {
  try {
    window.localStorage.setItem(MODE_KEY, mode);
  } catch {}
}

export function isDeviceMode(): boolean {
  return getAppMode() === 'device';
}

/**
 * True when the app runs inside one of our own shells — the Android app
 * (served from https://facevote.app by the native wrapper) or the Windows
 * Electron app — instead of a normal browser tab. Web-only controls
 * (Install App, Prepare This Device, Server Mode) are hidden in shells:
 * everything is already built in and on-device there.
 */
export function isAppShell(): boolean {
  try {
    const ua = window.navigator.userAgent || '';
    if (ua.includes('Electron')) return true;
    if (ua.includes('; wv)') || ua.includes('; wv;')) return true;
    if (window.location.origin === 'https://facevote.app') return true;
    return false;
  } catch {
    return false;
  }
}

const DUMMY_VOTER_CNICS = new Set([
  '3520200000011',
  '3520200000022',
  '3520200000033',
  '3520200000044',
  '3520200000055',
  '3520200000066',
]);

/** Remove the old dummy voters from the browser's offline cache as well. */
export function removeCachedDummyVoters(): void {
  try {
    const cached = offlineStorage.getLocalVoters();
    const kept = cached.filter((voter) => {
      const cnicDigits = String(voter.cnic || '').replace(/\D/g, '');
      return !(
        DUMMY_VOTER_CNICS.has(cnicDigits) &&
        typeof voter.name === 'string' &&
        voter.name.trim().endsWith('(Test)')
      );
    });
    if (kept.length !== cached.length) offlineStorage.saveVotersLocally(kept);
  } catch {}
}

let installed = false;

export function installLocalApiInterceptor(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const nativeFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (getAppMode() === 'device') {
      let url: URL | null = null;
      try {
        const rawUrl =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
        url = new URL(rawUrl, window.location.origin);
      } catch {
        url = null;
      }
      if (url && (url.pathname === '/api' || url.pathname.startsWith('/api/'))) {
        // Local handler failure is a local 500, NEVER a silent fall back
        // to a real network fetch: falling back used to send device-mode
        // requests (including the officer PIN header) to a server that
        // may not exist, and to hide the real error.
        try {
          const isRequest =
            typeof Request !== 'undefined' && typeof input === 'object' && input instanceof Request;
          const method = (
            init?.method ||
            (isRequest ? (input as Request).method : 'GET') ||
            'GET'
          ).toUpperCase();

          // Body: from init.body, or from the Request object itself
          // (cloned so the original stays readable).
          let body: any = undefined;
          let rawBody: unknown = init?.body;
          if (rawBody === undefined && isRequest) {
            try {
              rawBody = await (input as Request).clone().text();
            } catch {
              rawBody = undefined;
            }
          }
          if (typeof rawBody === 'string' && rawBody.length > 0) {
            try {
              body = JSON.parse(rawBody);
            } catch {
              return new Response(JSON.stringify({error:'Malformed JSON in request body'}),{status:400,headers:{'Content-Type':'application/json'}});
            }
          } else if (rawBody !== undefined && rawBody !== null && typeof rawBody === 'object') {
            body = rawBody;
          }

          // Headers: from init.headers, or from the Request object.
          const headers: Record<string, string> = {};
          const rawHeaders: unknown = init?.headers ?? (isRequest ? (input as Request).headers : undefined);
          if (rawHeaders) {
            if (typeof Headers !== 'undefined' && rawHeaders instanceof Headers) {
              rawHeaders.forEach((value, key) => {
                headers[key.toLowerCase()] = value;
              });
            } else if (Array.isArray(rawHeaders)) {
              for (const [k, v] of rawHeaders) headers[String(k).toLowerCase()] = String(v);
            } else if (typeof rawHeaders === 'object') {
              for (const [k, v] of Object.entries(rawHeaders as Record<string, string>)) {
                headers[k.toLowerCase()] = String(v);
              }
            }
          }

          // Query string: passed through to the local handler so e.g.
          // GET /voters?status=pending filters like the server does.
          const query: Record<string, string> = {};
          url.searchParams.forEach((value, key) => {
            query[key] = value;
          });

          const result = await handleLocalApi(url.pathname, method, body, headers, query);
          return new Response(JSON.stringify(result.data), {
            status: result.status,
            headers: { 'Content-Type': 'application/json' },
          });
        } catch (err) {
          console.error('[DeviceMode] local API failed:', err);
          return new Response(
            JSON.stringify({ error: err instanceof Error ? err.message : 'Local device error' }),
            { status: 500, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }
    }
    return nativeFetch(input as any, init);
  };
}
