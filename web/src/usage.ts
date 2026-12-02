// Local usage record: which memories were opened, what the reader did, and a few
// numbers for the day. Everything stays in this browser (localStorage) — the
// service is read-only and never learns about reading habits.
//
// Shape (versioned so a future format change can migrate or discard):
//   { v: 1, views: { [edgeId]: { title, publicId, count, last } }, recent: View[], actions: Action[] }

const KEY = 'nmem_view_usage_v1';
const MAX_RECENT = 40;
const MAX_ACTIONS = 200;

export type ActionKind =
  | 'open'
  | 'search'
  | 'copy'
  | 'share'
  | 'palette'
  | 'graph'
  | 'view-mode'
  | 'export-svg';

export interface ViewRecord {
  edgeId: string;
  title: string;
  publicId: string;
  count: number;
  last: number;
}

export interface ActionRecord {
  kind: ActionKind;
  detail?: string;
  at: number;
}

interface Store {
  v: 1;
  recent: ViewRecord[];
  actions: ActionRecord[];
  lastSelected?: string;
  lastListScroll?: number;
}

const empty = (): Store => ({ v: 1, recent: [], actions: [] });

function read(): Store {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return empty();
    const parsed = JSON.parse(raw) as Store;
    if (parsed?.v !== 1 || !Array.isArray(parsed.recent) || !Array.isArray(parsed.actions)) {
      return empty();
    }
    return parsed;
  } catch {
    return empty();
  }
}

function write(store: Store): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    // storage full or blocked: usage records are a nicety, never a hard failure
  }
}

export function recordView(entry: { edgeId: string; title: string; publicId: string }): void {
  const store = read();
  const now = Date.now();
  const existing = store.recent.find((item) => item.edgeId === entry.edgeId);
  if (existing) {
    existing.count += 1;
    existing.last = now;
    existing.title = entry.title || existing.title;
  } else {
    store.recent.unshift({ ...entry, count: 1, last: now });
    store.recent = store.recent.slice(0, MAX_RECENT);
  }
  // keep the list ordered by recency
  store.recent.sort((a, b) => b.last - a.last);
  store.lastSelected = entry.edgeId;
  store.actions.unshift({ kind: 'open', detail: entry.title.slice(0, 80), at: now });
  store.actions = store.actions.slice(0, MAX_ACTIONS);
  write(store);
}

export function recordAction(kind: ActionKind, detail?: string): void {
  const store = read();
  store.actions.unshift({ kind, detail: detail?.slice(0, 120), at: Date.now() });
  store.actions = store.actions.slice(0, MAX_ACTIONS);
  write(store);
}

export function getRecent(limit = 8): ViewRecord[] {
  return read().recent.slice(0, limit);
}

export function getActions(limit = 20): ActionRecord[] {
  return read().actions.slice(0, limit);
}

export function getLastSelected(): string | undefined {
  return read().lastSelected;
}

export function setLastSelected(edgeId: string | null): void {
  const store = read();
  if (edgeId) store.lastSelected = edgeId;
  else delete store.lastSelected;
  write(store);
}

export function getLastListScroll(): number {
  return read().lastListScroll ?? 0;
}

export function setLastListScroll(value: number): void {
  const store = read();
  store.lastListScroll = Math.max(0, Math.round(value));
  write(store);
}

export interface UsageStats {
  todayOpens: number;
  todaySearches: number;
  totalOpens: number;
  topViewed: ViewRecord[];
  lastAt: number | null;
}

export function getStats(): UsageStats {
  const store = read();
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const since = startOfDay.getTime();
  const today = store.actions.filter((action) => action.at >= since);
  return {
    todayOpens: today.filter((action) => action.kind === 'open').length,
    todaySearches: today.filter((action) => action.kind === 'search').length,
    totalOpens: store.actions.filter((action) => action.kind === 'open').length,
    topViewed: [...store.recent].sort((a, b) => b.count - a.count).slice(0, 5),
    lastAt: store.actions[0]?.at ?? null,
  };
}

export function clearUsage(): void {
  write(empty());
}
