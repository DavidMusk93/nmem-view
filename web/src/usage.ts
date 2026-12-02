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
  /** reading position inside each article, so a memory reopens where you left it */
  articleScroll?: Record<string, number>;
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

export function setArticleScroll(edgeId: string, offset: number): void {
  const store = read();
  const map = store.articleScroll ?? {};
  if (offset <= 40) delete map[edgeId];
  else map[edgeId] = Math.round(offset);
  store.articleScroll = map;
  write(store);
}

export function getArticleScroll(edgeId: string): number {
  return read().articleScroll?.[edgeId] ?? 0;
}

/** Downloadable snapshot of the record (the user owns this data). */
export function exportUsage(): string {
  const store = read();
  return JSON.stringify({ exportedAt: new Date().toISOString(), ...store }, null, 2);
}

export function clearActions(): void {
  const store = read();
  store.actions = [];
  write(store);
}

export function clearRecent(): void {
  const store = read();
  store.recent = [];
  delete store.lastSelected;
  delete store.articleScroll;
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

export interface HeatCell {
  date: string; // YYYY-MM-DD (local)
  count: number;
}

/** Per-day open counts for the last `weeks` weeks (local time, Monday-first). */
export function getHeatmap(weeks = 12): { cells: HeatCell[]; days: number } {
  const store = read();
  const counts = new Map<string, number>();
  for (const action of store.actions) {
    if (action.kind !== 'open') continue;
    const d = new Date(action.at);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const totalDays = weeks * 7;
  const start = new Date(today);
  start.setDate(start.getDate() - (totalDays - 1));
  const cells: HeatCell[] = [];
  for (let i = 0; i < totalDays; i += 1) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    cells.push({ date: key, count: counts.get(key) ?? 0 });
  }
  return { cells, days: totalDays };
}

/** Consecutive days (ending today or yesterday) with at least one open. */
export function getStreak(): number {
  const { cells } = getHeatmap(52);
  const active = new Set(cells.filter((cell) => cell.count > 0).map((cell) => cell.date));
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  const key = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  if (!active.has(key(day))) {
    day.setDate(day.getDate() - 1);
    if (!active.has(key(day))) return 0;
  }
  let streak = 0;
  while (active.has(key(day))) {
    streak += 1;
    day.setDate(day.getDate() - 1);
  }
  return streak;
}

export function clearUsage(): void {
  write(empty());
}
