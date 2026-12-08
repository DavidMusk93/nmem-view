import type {
  AuthStatus,
  HealthStatus,
  MemoryDetail,
  MemoryGraphResponse,
  MemoryListResponse,
  PublicSharePayload,
  ShareLinkItem,
  SpaceSummary,
  TagCount,
} from './types';
import { withBase } from './base';

/**
 * Fired whenever the server rejects an authenticated read because the session is
 * gone (idle window elapsed, cookie cleared, absolute cap hit).
 *
 * The alternative — every caller inventing its own 401 branch — is how the app
 * used to end up half-signed-out: the list fetch dropped to the login screen
 * while detail/prefetch/SSE failures were swallowed and left the reader showing
 * stale content with a permanently "reconnecting" pill. One event, one owner.
 */
export const UNAUTHORIZED_EVENT = 'nmem-view:unauthorized';

/** Paths where a 401 means "bad input", not "your session expired". */
const NON_SESSION_PATHS = [/\/api\/auth\//, /\/api\/shares\/public\//];

function reportUnauthorized(url: string, status: number): void {
  if (status !== 401) return;
  if (NON_SESSION_PATHS.some((pattern) => pattern.test(url))) return;
  window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT, { detail: { url } }));
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(withBase(url), {
    credentials: 'same-origin',
    cache: 'no-cache',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  });
  if (res.headers.get('X-Nmem-View-Cache') === 'hit') {
    window.dispatchEvent(new CustomEvent('nmem-view:served-from-cache'));
  }
  if (!res.ok) {
    reportUnauthorized(url, res.status);
    let msg = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
    } catch {
      // ignore non-json error body
    }
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return res.json() as Promise<T>;
}

export const api = {
  health: () => requestJson<HealthStatus>('/api/health'),
  authStatus: () => requestJson<AuthStatus>('/api/auth/status'),
  login: (code: string) =>
    requestJson<{ authenticated: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  logout: () =>
    requestJson<{ authenticated: boolean }>('/api/auth/logout', {
      method: 'POST',
    }),
  spaces: () => requestJson<SpaceSummary[]>('/api/spaces'),
  tags: (spaceId?: string) => {
    const params = new URLSearchParams();
    if (spaceId) params.set('space_id', spaceId);
    const qs = params.toString();
    return requestJson<TagCount[]>(`/api/tags${qs ? `?${qs}` : ''}`);
  },
  memories: (opts: {
    spaceId?: string;
    q?: string;
    tags?: string[];
    unitType?: string;
    status?: string;
    limit?: number;
    offset?: number;
  }) => {
    const params = new URLSearchParams();
    if (opts.spaceId) params.set('space_id', opts.spaceId);
    if (opts.q) params.set('q', opts.q);
    if (opts.tags && opts.tags.length > 0) params.set('tags', opts.tags.join(','));
    if (opts.unitType) params.set('unit_type', opts.unitType);
    if (opts.status && opts.status !== 'all') params.set('status', opts.status);
    if (opts.limit) params.set('limit', String(opts.limit));
    if (opts.offset) params.set('offset', String(opts.offset));
    return requestJson<MemoryListResponse>(`/api/memories?${params.toString()}`);
  },
  /** Detail includes mutable relationships, so always revalidate the full response. */
  memoryDetail: async (id: string): Promise<MemoryDetail | null> => {
    const res = await fetch(withBase(`/api/memories/${encodeURIComponent(id)}`), {
      credentials: 'same-origin',
      cache: 'no-cache',
    });
    if (res.status === 304) return null;
    if (!res.ok) {
      reportUnauthorized(`/api/memories/${encodeURIComponent(id)}`, res.status);
      const err = new Error(`HTTP ${res.status}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return (await res.json()) as MemoryDetail;
  },
  memoryGraph: (id: string, depth = 2) =>
    requestJson<MemoryGraphResponse>(`/api/memories/${encodeURIComponent(id)}/graph?depth=${depth}`),
  liveRelations: (id: string) =>
    requestJson<{ source: 'owner' | 'disabled'; relations: { direction: 'in' | 'out'; relation_type: string; target_id: string; target_title: string }[] }>(`/api/memories/${encodeURIComponent(id)}/live-relations`),
  listShares: (id: string) =>
    requestJson<ShareLinkItem[]>(`/api/memories/${encodeURIComponent(id)}/shares`),
  createShare: (
    id: string,
    payload: {
      ttl_seconds: number;
      label?: string;
      max_views?: number | null;
      include_graph?: boolean;
    },
  ) =>
    requestJson<ShareLinkItem>(`/api/memories/${encodeURIComponent(id)}/shares`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  revokeShare: (token: string) =>
    requestJson<{ revoked: boolean }>(`/api/shares/${encodeURIComponent(token)}`, {
      method: 'DELETE',
    }),
  publicShare: (token: string) =>
    requestJson<PublicSharePayload>(`/api/shares/public/${encodeURIComponent(token)}`),
};
