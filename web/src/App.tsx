import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  Copy,
  AlertCircle,
  ArrowRight,
  BookOpen,
  Clock,
  GitBranch,
  Layers,
  LogOut,
  Moon,
  Network,
  RefreshCw,
  Search,
  Share2,
  Sun,
  Tag,
  X,
} from 'lucide-react';
import { api, UNAUTHORIZED_EVENT } from './api';
import { stripBase, withBase } from './base';
import { clearVolatileCaches, graphCache, listCache, memoryCache } from './cache';
import type {
  AuthStatus,
  EdgeSyncStatus,
  ChangeEvent,
  MemoryDetail,
  MemoryGraphResponse,
  MemorySummary,
  SpaceSummary,
  TagCount,
} from './types';
import { LoginView } from './components/LoginView';
import { SharedMemoryPage } from './components/SharedMemoryPage';
import { RichMarkdown } from './components/RichMarkdown';
import { MemoryGraph } from './components/MemoryGraph';
import { ShareModal } from './components/ShareModal';
import { MemoryHistory } from './components/MemoryHistory';
import { CommandPalette } from './components/CommandPalette';
import { Highlight } from './components/Highlight';
import { UsageSheet } from './components/UsageSheet';
import { copyText } from './clipboard';
import {
  clearUsage,
  clearActions,
  clearRecent,
  exportUsage,
  getArticleScroll,
  setArticleScroll,
  getActions,
  getHeatmap,
  getStreak,
  getLastListScroll,
  getLastSelected,
  getRecent,
  getStats,
  recordAction,
  recordView,
  setLastListScroll,
  setLastSelected,
  type ActionRecord,
  type UsageStats,
  type ViewRecord,
} from './usage';
import type { TocEntry } from './components/RichMarkdown';
import {
  evolutionStatusLabel,
  profileLabel,
  schemaTierLabel,
  unitTypeLabel,
} from './labels';

function formatRelativeTime(ms: number | null): string {
  if (!ms) return '—';
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 30 * 86400) return `${Math.floor(diffSec / 86400)} 天前`;
  return new Date(ms).toLocaleDateString('zh-CN');
}

function tagHue(label: string): number {
  let h = 0;
  for (let i = 0; i < label.length; i++) {
    h = (h * 31 + label.charCodeAt(i)) % 360;
  }
  return h;
}

export const App: React.FC = () => {
  // Check if visiting a public TTL share route (/s/:token)
  const shareMatch = stripBase(window.location.pathname).match(/^\/s\/([a-zA-Z0-9_-]+)$/);
  if (shareMatch) {
    return <SharedMemoryPage token={shareMatch[1]} />;
  }

  return <AuthenticatedApp />;
};

const AuthenticatedApp: React.FC = () => {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('nmem_view_theme_v2');
    return saved === 'dark' ? 'dark' : 'light';
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('nmem_view_theme_v2', theme);
  }, [theme]);

  // Wide screens earn a third column (outline + tags + history) instead of
  // leaving the right half of the viewport empty.
  const [isWide, setIsWide] = useState(
    () => typeof window !== 'undefined' && window.innerWidth >= 1440,
  );
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1440px)');
    const onChange = () => setIsWide(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const [toc, setToc] = useState<TocEntry[]>([]);

  const [auth, setAuth] = useState<AuthStatus | null>(null);
  // True when the shell was torn down by an expired session (as opposed to a
  // deliberate sign-out): the login screen then says why it appeared.
  const [sessionExpired, setSessionExpired] = useState(false);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [selectedSpace, setSelectedSpace] = useState<string>('');
  const [tags, setTags] = useState<TagCount[]>([]);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [searchText, setSearchText] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'superseded' | 'disputed'>('all');
  const [unitTypeFilter, setUnitTypeFilter] = useState<string>('');

  const [memories, setMemories] = useState<MemorySummary[]>([]);
  const [totalMemories, setTotalMemories] = useState(0);
  const [storeGen, setStoreGen] = useState(0);
  const [newestWriteAt, setNewestWriteAt] = useState<number | null>(null);
  const [listLoading, setListLoading] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const m = stripBase(window.location.pathname).match(/^\/m\/([^/]+)$/);
    return m ? decodeURIComponent(m[1]) : null;
  });
  const [detail, setDetail] = useState<MemoryDetail | null>(null);
  const [graph, setGraph] = useState<MemoryGraphResponse | null>(null);
  const [graphDepth, setGraphDepth] = useState(2);
  const [liveRelations, setLiveRelations] = useState<Awaited<ReturnType<typeof api.liveRelations>> | null>(null);
  const [liveRelationsFailed, setLiveRelationsFailed] = useState(false);
  const [edgeSync, setEdgeSync] = useState<EdgeSyncStatus | null>(null);
  const [showGraph, setShowGraph] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);

  const [sseConnected, setSseConnected] = useState(false);
  const [arrivedIds, setArrivedIds] = useState<string[]>([]);
  const arrivedTimerRef = useRef<number | null>(null);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sheetAnimating, setSheetAnimating] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [usageStats, setUsageStats] = useState<UsageStats | null>(null);
  const [usageRecent, setUsageRecent] = useState<ViewRecord[]>([]);
  const [usageActions, setUsageActions] = useState<ActionRecord[]>([]);
  const [usageHeat, setUsageHeat] = useState<{ cells: { date: string; count: number }[]; days: number }>({
    cells: [],
    days: 84,
  });
  const [usageStreak, setUsageStreak] = useState(0);
  const sheetTimerRef = useRef<number | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const [preview, setPreview] = useState<{ id: string; top: number } | null>(null);
  const [previewText, setPreviewText] = useState('');
  const previewTimerRef = useRef<number | null>(null);
  const previewFetchRef = useRef<string | null>(null);
  const pullStartRef = useRef<number | null>(null);
  const [pullY, setPullY] = useState(0);
  const longPressRef = useRef<number | null>(null);
  const longPressFiredRef = useRef(false);
  const pullYRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [freshList, setFreshList] = useState(true);
  const [offline, setOffline] = useState(!navigator.onLine);
  const [servedFromCache, setServedFromCache] = useState(false);
  const cacheChipTimer = useRef<number | null>(null);
  const [listMode, setListMode] = useState<'list' | 'timeline'>('list');
  const [activeSection, setActiveSection] = useState('');
  const progressRef = useRef<HTMLDivElement | null>(null);
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const mainPaneRef = useRef<HTMLElement | null>(null);
  const [tagsOpen, setTagsOpen] = useState(false);

  // Selecting a memory crossfades the article where the browser supports view
  // transitions; otherwise it is an instant swap (no flash, no re-animation of
  // the whole page).
  const selectMemory = useCallback((id: string | null) => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // On phones the reader is a sheet that slides in. Crossfading the article on
    // top of that slide made the sheet bounce (two animations, one snapshot), so
    // the sheet transition is the only motion there.
    const mobile = window.innerWidth <= 980;
    const doc = document as Document & {
      startViewTransition?: (cb: () => void) => { finished: Promise<void> };
    };
    if (mobile) {
      if (reduced) {
        setSelectedId(id);
        return;
      }
      setSheetAnimating(true);
      setSelectedId(id);
      if (sheetTimerRef.current) window.clearTimeout(sheetTimerRef.current);
      sheetTimerRef.current = window.setTimeout(() => setSheetAnimating(false), 380);
      return;
    }
    if (!reduced && typeof doc.startViewTransition === 'function') {
      doc.startViewTransition(() => setSelectedId(id));
    } else {
      setSelectedId(id);
    }
  }, []);

  /**
   * The single way out of an authenticated session.
   *
   * An expired cookie has to tear down *everything* that was derived from it:
   * the EventSource (otherwise the browser keeps retrying a 401 stream and the
   * pill says "reconnecting" forever), the list/graph caches (they belong to a
   * session that no longer proves anything), and any half-loaded detail. The
   * selection itself is deliberately kept so signing back in returns the reader
   * to the memory they were looking at.
   */
  const signOut = useCallback((reason: 'expired' | 'logout') => {
    setAuth((prev) => (prev && prev.authenticated ? { ...prev, authenticated: false } : prev));
    setSseConnected(false);
    setDetailLoading(false);
    clearVolatileCaches();
    if (reason === 'expired') setSessionExpired(true);
  }, []);

  // Any authenticated read that comes back 401 means the session is gone — it
  // does not matter which request noticed first.
  useEffect(() => {
    const onUnauthorized = () => signOut('expired');
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, [signOut]);

  const checkAuth = useCallback(async () => {
    try {
      const status = await api.authStatus();
      setAuth(status);
      if (status.auth_enabled && status.authenticated) setSessionExpired(false);
      return status;
    } catch {
      // Offline: keep reading what the service worker already cached instead of
      // dropping to a login screen that cannot be satisfied without network.
      if (!navigator.onLine) {
        setOffline(true);
        setAuth((prev) =>
          prev ?? {
            auth_enabled: true,
            authenticated: true,
            triggers_installed: false,
            public_url: null,
          },
        );
        return null;
      }
      // Server unreachable. An unanswered probe is not evidence that auth got
      // disabled, and rendering the shell "signed in" would then hide every
      // 401 behind an app that refuses to show the login screen.
      setAuth(
        (prev) =>
          prev ?? {
            auth_enabled: true,
            authenticated: false,
            triggers_installed: false,
            public_url: null,
          },
      );
      return null;
    }
  }, []);

  // EventSource never exposes the HTTP status of a failed stream, so a dropped
  // subscription is followed by one cheap question: is the session still valid?
  // Throttled, skipped offline, and a network error is never read as expiry.
  const lastProbeRef = useRef(0);
  const authRef = useRef<AuthStatus | null>(null);
  authRef.current = auth;
  const probeSession = useCallback(async () => {
    const current = authRef.current;
    if (!current?.auth_enabled || !current.authenticated) return;
    if (!navigator.onLine) return;
    const now = Date.now();
    if (now - lastProbeRef.current < 10_000) return;
    lastProbeRef.current = now;
    const status = await checkAuth();
    if (status?.auth_enabled && !status.authenticated) signOut('expired');
  }, [checkAuth, signOut]);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  // Coming back to a tab that slept through the idle window should land on the
  // login screen, not on a reader whose every click silently fails.
  useEffect(() => {
    const recheck = () => {
      if (document.visibilityState !== 'visible') return;
      if (!authRef.current?.auth_enabled || !authRef.current.authenticated) return;
      lastProbeRef.current = 0;
      void probeSession();
    };
    document.addEventListener('visibilitychange', recheck);
    window.addEventListener('focus', recheck);
    return () => {
      document.removeEventListener('visibilitychange', recheck);
      window.removeEventListener('focus', recheck);
    };
  }, [probeSession]);

  const PAGE_SIZE = 30;
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const listSentinelRef = useRef<HTMLDivElement | null>(null);
  const filterKey = `${selectedSpace}|${searchText.trim()}|${selectedTags.join(',')}|${unitTypeFilter}|${statusFilter}`;

  const fetchPage = useCallback(
    async (offset: number) => {
      const res = await api.memories({
        spaceId: selectedSpace || undefined,
        q: searchText.trim() || undefined,
        tags: selectedTags,
        unitType: unitTypeFilter || undefined,
        status: statusFilter,
        limit: PAGE_SIZE,
        offset,
      });
      listCache.set(`${filterKey}|${offset}`, res);
      return res;
    },
    [selectedSpace, searchText, selectedTags, unitTypeFilter, statusFilter, filterKey],
  );

  const loadFirstPage = useCallback(async () => {
    if (!auth?.authenticated) return;
    setListLoading(true);
    try {
      // Paint the cached first page immediately, then revalidate.
      const cached = listCache.get(`${filterKey}|0`);
      if (cached) {
        setMemories(cached.items);
        setTotalMemories(cached.total);
        setStoreGen(cached.store_generation);
        setNewestWriteAt(cached.newest_write_at_unix_ms ?? null);
        setHasMore(cached.items.length < cached.total);
      }
      const [sp, tg, memRes] = await Promise.all([
        api.spaces(),
        api.tags(selectedSpace || undefined),
        fetchPage(0),
      ]);
      setSpaces(sp);
      setTags(tg);
      setMemories(memRes.items);
      setTotalMemories(memRes.total);
      setStoreGen(memRes.store_generation);
      setNewestWriteAt(memRes.newest_write_at_unix_ms ?? null);
      setHasMore(memRes.items.length < memRes.total);
      // On phones the reader is a sheet: land on the list (like Mail on iOS)
      // instead of sliding a message in before the user asked for one.
      if (window.innerWidth > 980) {
        const remembered = getLastSelected();
        const rememberedLoaded = remembered
          ? memRes.items.some((m) => m.edge_id === remembered)
          : false;
        setSelectedId(
          (prev) => prev ?? (rememberedLoaded ? remembered : null) ?? memRes.items[0]?.edge_id ?? null,
        );
      }
      // entrance animation runs once per load, never on background refresh
      setFreshList(true);
      window.setTimeout(() => setFreshList(false), 420);

      // Warm the bodies of the first few memories: the offline shell can then
      // open something meaningful instead of an empty reader.
      const warm = () => {
        memRes.items.slice(0, 6).forEach((m) => prefetchMemory(m.edge_id, graphDepth));
      };
      const idle = (window as unknown as { requestIdleCallback?: (cb: () => void) => void })
        .requestIdleCallback;
      if (idle) idle(warm);
      else window.setTimeout(warm, 600);
    } catch (err) {
      // The API layer already reported the 401; this keeps the direct path
      // honest too (defence in depth, idempotent).
      if ((err as { status?: number })?.status === 401) signOut('expired');
    } finally {
      setListLoading(false);
    }
  }, [auth?.authenticated, selectedSpace, fetchPage, filterKey, signOut]);

  // Refresh the first page *in place*: keep the DOM identity of memories the
  // reader can already see, prepend what actually arrived, and highlight it for
  // a few seconds instead of reordering the whole list.
  const mergeFirstPage = useCallback(async () => {
    if (!auth?.authenticated) return;
    try {
      const res = await fetchPage(0);
      setTotalMemories(res.total);
      setStoreGen(res.store_generation);
      setNewestWriteAt(res.newest_write_at_unix_ms ?? null);
      setHasMore(res.items.length < res.total);
      const freshIds = new Set(res.items.map((m) => m.edge_id));
      setMemories((prev) => {
        const known = new Set(prev.map((m) => m.edge_id));
        const arrived = res.items.filter((m) => !known.has(m.edge_id)).map((m) => m.edge_id);
        if (arrived.length > 0) {
          setArrivedIds(arrived);
          if (arrivedTimerRef.current) window.clearTimeout(arrivedTimerRef.current);
          arrivedTimerRef.current = window.setTimeout(() => setArrivedIds([]), 3200);
        }
        // Preserve loaded rows that moved beyond the refreshed first page.
        const tail = prev.filter((m) => !freshIds.has(m.edge_id));
        return [...res.items, ...tail];
      });
    } catch {
      // a failed refresh must not disturb the list
    }
  }, [auth?.authenticated, fetchPage, PAGE_SIZE]);

  const loadMore = useCallback(async () => {
    if (!auth?.authenticated || loadingMore || !hasMore) return;
    setLoadingMore(true);
    try {
      const offset = memories.length;
      const res = await fetchPage(offset);
      setMemories((prev) => {
        const seen = new Set(prev.map((m) => m.edge_id));
        return [...prev, ...res.items.filter((m) => !seen.has(m.edge_id))];
      });
      setTotalMemories(res.total);
      setHasMore(offset + res.items.length < res.total);
    } catch {
      setHasMore(false);
    } finally {
      setLoadingMore(false);
    }
  }, [auth?.authenticated, loadingMore, hasMore, memories.length, fetchPage]);

  useEffect(() => {
    const t = setTimeout(() => {
      void loadFirstPage();
    }, 150);
    return () => clearTimeout(t);
  }, [loadFirstPage]);

  // Live relations are a separate, bounded request: a slow owner must never
  // hold the article open, and a selection change discards old results.
  useEffect(() => {
    if (!selectedId || !auth?.authenticated) return;
    let active = true;
    let lastInteraction = Date.now();
    const noteInteraction = () => { lastInteraction = Date.now(); };
    for (const event of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
      window.addEventListener(event, noteInteraction, { passive: true });
    }
    setLiveRelations(null);
    setLiveRelationsFailed(false);
    const refresh = () => {
      if (document.hidden) return;
      void api.liveRelations(selectedId).then((data) => {
        if (active) { setLiveRelations(data); setLiveRelationsFailed(false); }
      }).catch(() => {
        if (active) { setLiveRelations(null); setLiveRelationsFailed(true); }
      });
    };
    refresh();
    const timer = window.setInterval(() => {
      if (Date.now() - lastInteraction < 60_000) refresh();
    }, 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
      for (const event of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
        window.removeEventListener(event, noteInteraction);
      }
    };
  }, [selectedId, auth?.authenticated]);

  // Surface a degraded upstream sync: the local graph is live-read from a
  // replica, so an incomplete relation set must be labelled, not implied.
  useEffect(() => {
    if (!auth?.authenticated) return;
    let active = true;
    const check = () => {
      void api
        .health()
        .then((h) => active && setEdgeSync(h.edge_sync ?? null))
        .catch(() => active && setEdgeSync(null));
    };
    check();
    const timer = window.setInterval(check, 5 * 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [auth?.authenticated]);

  // Record committed searches (not every keystroke).
  useEffect(() => {
    const query = searchText.trim();
    if (query.length < 2) return;
    const timer = window.setTimeout(() => recordAction('search', query), 700);
    return () => window.clearTimeout(timer);
  }, [searchText]);

  // Restore the list scroll offset of the previous visit.
  const restoredScrollRef = useRef(false);
  useEffect(() => {
    if (restoredScrollRef.current || memories.length === 0) return;
    restoredScrollRef.current = true;
    const saved = getLastListScroll();
    if (saved > 0) {
      const list = document.querySelector('.memory-list') as HTMLElement | null;
      list?.scrollTo({ top: saved });
    }
  }, [memories.length]);

  // Lazy loading: fetch the next page when the list bottom scrolls into view.
  useEffect(() => {
    const node = listSentinelRef.current;
    if (!node) return;
    const root = node.closest('.memory-list') as HTMLElement | null;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMore();
      },
      { root, rootMargin: '240px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [loadMore]);

  // Prefetch the bodies the reader is about to ask for (hover with the mouse,
  // or the neighbours of the current memory). Cached entries make the click
  // instantaneous.
  const prefetchTimers = useRef(new Map<string, number>());
  const prefetchMemory = useCallback((id: string, depth: number) => {
    if (!id || memoryCache.get(id)) return;
    if (prefetchTimers.current.has(id)) return;
    const timer = window.setTimeout(() => {
      prefetchTimers.current.delete(id);
      void api
        .memoryDetail(id)
        .then((d) => {
          if (d) memoryCache.set(id, d);
        })
        .catch(() => {});
      if (!graphCache.get(`${id}|${depth}`)) {
        void api
          .memoryGraph(id, depth)
          .then((g) => graphCache.set(`${id}|${depth}`, g))
          .catch(() => {});
      }
    }, 140);
    prefetchTimers.current.set(id, timer);
  }, []);

  const loadDetailAndGraph = useCallback(
    async (id: string, depth: number, opts?: { silent?: boolean }) => {
      if (!auth?.authenticated) return;
      const cachedDetail = memoryCache.get(id);
      const cachedGraph = graphCache.get(`${id}|${depth}`);
      if (cachedDetail) setDetail(cachedDetail);
      if (cachedGraph) setGraph(cachedGraph);
      if (!cachedDetail && !opts?.silent) setDetailLoading(true);
      try {
        const [d, g] = await Promise.all([
          api.memoryDetail(id),
          api.memoryGraph(id, depth),
        ]);
        // A detail includes relationships as well as the immutable body. Keep
        // the current object when the complete response is unchanged.
        if (d) {
          memoryCache.set(id, d);
          setDetail((current) =>
            current && JSON.stringify(current) === JSON.stringify(d) ? current : d,
          );
        }
        if (g) {
          graphCache.set(`${id}|${depth}`, g);
          setGraph(g);
        }
      } catch {
        if (!cachedDetail) {
          setDetail(null);
          setGraph(null);
        }
      } finally {
        setDetailLoading(false);
      }
    },
    [auth?.authenticated],
  );

  useEffect(() => {
    if (selectedId && auth?.authenticated) {
      void loadDetailAndGraph(selectedId, graphDepth);
      const targetPath = withBase(`/m/${encodeURIComponent(selectedId)}`);
      if (window.location.pathname !== targetPath) {
        window.history.replaceState(null, '', targetPath);
      }
      // scroll position is owned by the per-memory restore effect below
    }
  }, [selectedId, graphDepth, auth?.authenticated, loadDetailAndGraph]);

  // Usage record: what was opened (local only). Keyed on the resolved memory so
  // the entry carries its title even when the selection came from the URL.
  useEffect(() => {
    if (!detail) return;
    recordView({
      edgeId: detail.summary.edge_id,
      title: detail.summary.title,
      publicId: detail.summary.public_id,
    });
    setLastSelected(detail.summary.edge_id);
  }, [detail?.summary.edge_id, detail?.summary.title, detail?.summary.public_id]);

  // Remember the reading position inside each article and put the reader back
  // there next time (per memory, cleared when you are near the top).
  const restoreArticleRef = useRef<string | null>(null);
  const lastScrollRef = useRef(0);
  useEffect(() => {
    if (!detail) return;
    const id = detail.summary.edge_id;
    if (restoreArticleRef.current === id) return;
    restoreArticleRef.current = id;
    const saved = getArticleScroll(id);
    const pane = mainPaneRef.current;
    if (!pane) return;
    lastScrollRef.current = saved;
    requestAnimationFrame(() => pane.scrollTo({ top: saved, behavior: 'auto' }));
  }, [detail]);

  useEffect(() => {
    const pane = mainPaneRef.current;
    if (!pane || !detail) return;
    const id = detail.summary.edge_id;
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        lastScrollRef.current = pane.scrollTop;
        setArticleScroll(id, pane.scrollTop);
      });
    };
    pane.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      pane.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
      // use the remembered offset: by the time cleanup runs the pane may already
      // belong to the next memory
      setArticleScroll(id, lastScrollRef.current);
    };
  }, [detail]);

  // Reading progress is written straight to the DOM (no re-render per frame);
  // the active outline entry is driven by an IntersectionObserver on the
  // reading line instead of scanning every section on each scroll event.
  useEffect(() => {
    const pane = mainPaneRef.current;
    if (!pane || !detail) return;
    let raf = 0;
    const paintProgress = () => {
      raf = 0;
      const max = pane.scrollHeight - pane.clientHeight;
      const ratio = max > 0 ? Math.min(1, Math.max(0, pane.scrollTop / max)) : 0;
      if (progressRef.current) progressRef.current.style.transform = `scaleX(${ratio})`;
    };
    const onScroll = () => {
      if (raf === 0) raf = requestAnimationFrame(paintProgress);
    };
    pane.addEventListener('scroll', onScroll, { passive: true });
    paintProgress();

    const sections = Array.from(
      pane.querySelectorAll<HTMLElement>('.detail-markdown-panel section[id]'),
    );
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setActiveSection((prev) => (prev === entry.target.id ? prev : entry.target.id));
          }
        }
      },
      // a thin band just under the top edge: whichever section crosses it wins
      { root: pane, rootMargin: '-96px 0px -78% 0px', threshold: 0 },
    );
    sections.forEach((section) => observer.observe(section));

    return () => {
      pane.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
      observer.disconnect();
      // The bar is written straight to the DOM, so it must be cleared here as
      // well: unmounting it while a memory is open (or closing the reader) would
      // otherwise leave the last painted ratio in the header.
      if (progressRef.current) progressRef.current.style.transform = 'scaleX(0)';
    };
  }, [detail]);

  // Stable refs so EventSource stays open across selection/filter changes (nmem SSE best practice)
  const latestHandlersRef = useRef({
    mergeFirstPage,
    loadDetailAndGraph,
    selectedId,
    graphDepth,
  });
  latestHandlersRef.current = {
    mergeFirstPage,
    loadDetailAndGraph,
    selectedId,
    graphDepth,
  };

  // Subscribe ONCE per authenticated session; coalesce bursty trigger writes
  useEffect(() => {
    if (!auth?.authenticated) return;
    let resyncTimer: number | null = null;
    const scheduleRefresh = () => {
      if (resyncTimer) window.clearTimeout(resyncTimer);
      resyncTimer = window.setTimeout(() => {
        resyncTimer = null;
        const {
          mergeFirstPage: mergePage,
          loadDetailAndGraph: reloadDetail,
          selectedId: curId,
          graphDepth: curDepth,
        } = latestHandlersRef.current;
        // Refresh in the background even while reading. Browser scroll anchoring
        // keeps the visible list position stable when new cards are prepended.
        clearVolatileCaches();
        void mergePage();
        if (curId) {
          // ETag revalidation keeps this free when nothing changed.
          void reloadDetail(curId, curDepth, { silent: true });
        }
      }, 400);
    };

    const es = new EventSource(withBase('/api/events'));
    es.onopen = () => setSseConnected(true);
    es.addEventListener('ready', () => setSseConnected(true));
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) {
        setSseConnected(false);
      }
      // A 401 stream closes without a retry (per spec) while a network blip
      // closes with one — indistinguishable from here, so ask the server once.
      // Without this the pill sits on "reconnecting" forever after expiry.
      void probeSession();
    };
    es.addEventListener('resync_required', () => {
      setSseConnected(true);
      scheduleRefresh();
    });
    es.addEventListener('change', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as ChangeEvent;
        void data;
        scheduleRefresh();
      } catch {
        // ignore parse error
      }
    });
    return () => {
      if (resyncTimer) window.clearTimeout(resyncTimer);
      es.close();
      setSseConnected(false);
    };
  }, [auth?.authenticated, probeSession]);

  // Keyboard: j/k move through the list, / focuses search, [ ] collapse the next
  // section, ? shows the shortcut sheet, Esc dismisses overlays.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        !!target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);

      if (event.key === 'Escape') {
        setShowShortcuts(false);
        if (typing) (target as HTMLElement)?.blur();
        return;
      }
      if (typing) return;

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        recordAction('palette');
        setPaletteOpen((v) => !v);
        return;
      }
      if (event.key === '/') {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (event.key === '?') {
        event.preventDefault();
        setShowShortcuts((v) => !v);
        return;
      }
      if (event.key === '[' || event.key === ']') {
        event.preventDefault();
        window.dispatchEvent(
          new CustomEvent('nmem-view:section', {
            detail: { action: event.key === '[' ? 'toggle-next' : 'expand-all' },
          }),
        );
        return;
      }
      if (event.key === 'j' || event.key === 'k' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (memories.length === 0) return;
        event.preventDefault();
        const index = memories.findIndex((m) => m.edge_id === selectedId);
        const delta = event.key === 'j' || event.key === 'ArrowDown' ? 1 : -1;
        const next = memories[Math.min(memories.length - 1, Math.max(0, index + delta))];
        if (next) {
          selectMemory(next.edge_id);
          prefetchMemory(next.edge_id, graphDepth);
          // keep the active card in view without moving the article
          requestAnimationFrame(() => {
            document
              .querySelector(`.memory-card[data-id="${next.edge_id}"]`)
              ?.scrollIntoView({ block: 'nearest' });
          });
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [memories, selectedId, graphDepth, selectMemory, prefetchMemory]);

  // Connection state + "served from the offline cache" hint.
  useEffect(() => {
    const goOnline = () => setOffline(false);
    const goOffline = () => setOffline(true);
    const fromCache = () => {
      setServedFromCache(true);
      if (cacheChipTimer.current) window.clearTimeout(cacheChipTimer.current);
      cacheChipTimer.current = window.setTimeout(() => setServedFromCache(false), 2600);
    };
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    window.addEventListener('nmem-view:served-from-cache', fromCache);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('nmem-view:served-from-cache', fromCache);
    };
  }, []);

  const flashCopied = useCallback((text: string) => {
    setCopied(text);
    if (copiedTimerRef.current) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => setCopied(null), 1600);
  }, []);

  const copyCurrentId = useCallback(() => {
    if (!detail) return;
    void copyText(detail.summary.public_id).then((ok) => {
      if (ok) {
        flashCopied(detail.summary.public_id);
        recordAction('copy', detail.summary.public_id);
      }
    });
  }, [detail, flashCopied]);

  const reopenLastPosition = useCallback(() => {
    const remembered = getLastSelected();
    if (!remembered) return;
    const offset = getArticleScroll(remembered);
    selectMemory(remembered);
    const pane = mainPaneRef.current;
    if (pane) {
      window.setTimeout(() => pane.scrollTo({ top: offset, behavior: 'auto' }), 260);
    }
  }, [selectMemory]);

  const openUsage = useCallback(() => {
    setUsageStats(getStats());
    setUsageRecent(getRecent(8));
    setUsageActions(getActions(12));
    setUsageHeat(getHeatmap(12));
    setUsageStreak(getStreak());
    setUsageOpen(true);
  }, []);

  // Hover preview: 320ms of intent shows the first lines of the body in a
  // non-interactive card next to the list (fine pointers only).
  const openPreview = useCallback((id: string, top: number) => {
    if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
    if (previewTimerRef.current) window.clearTimeout(previewTimerRef.current);
    previewTimerRef.current = window.setTimeout(() => {
      setPreview({ id, top });
      const cached = memoryCache.get(id);
      if (cached) {
        setPreviewText(cached.content);
      } else if (previewFetchRef.current !== id) {
        previewFetchRef.current = id;
        setPreviewText('');
        void api
          .memoryDetail(id)
          .then((d) => {
            if (d) {
              memoryCache.set(id, d);
              setPreviewText(d.content);
            }
          })
          .catch(() => {});
      }
    }, 320);
  }, []);

  const closePreview = useCallback(() => {
    if (previewTimerRef.current) window.clearTimeout(previewTimerRef.current);
    setPreview(null);
    setPreviewText('');
    previewFetchRef.current = null;
  }, []);

  // Long press on a card copies its public id (phones have no hover preview).
  const startLongPress = useCallback(
    (id: string, publicId: string) => {
      if (longPressRef.current) window.clearTimeout(longPressRef.current);
      longPressFiredRef.current = false;
      longPressRef.current = window.setTimeout(() => {
        // The copy already happened; the click synthesized on finger-up must
        // not also open the card the user was only long-pressing.
        longPressFiredRef.current = true;
        void copyText(publicId).then((ok) => {
          if (ok) flashCopied(publicId);
        });
        if (navigator.vibrate) navigator.vibrate?.(12);
      }, 520);
      void id;
    },
    [flashCopied],
  );

  const cancelLongPress = useCallback(() => {
    if (longPressRef.current) window.clearTimeout(longPressRef.current);
    longPressRef.current = null;
  }, []);

  const toggleTag = (label: string) => {
    setSelectedTags((prev) =>
      prev.includes(label) ? prev.filter((t) => t !== label) : [...prev, label],
    );
  };

  const handleLogout = async () => {
    await api.logout().catch(() => {});
    signOut('logout');
    setSessionExpired(false);
  };

  const unitTypes = useMemo(() => {
    const set = new Set<string>(['decision', 'learning', 'procedure', 'fact', 'event', 'preference']);
    memories.forEach((m) => set.add(m.unit_type));
    return Array.from(set);
  }, [memories]);

  // Reserve the third column only when it has something to put there: an
  // outline, tags, relation history or the graph. An empty rail is just a
  // blank column that makes the page look broken.
  const railContent = Boolean(
    detail &&
      (toc.length > 2 ||
        detail.summary.labels.length > 0 ||
        detail.inbound_relations.length > 0 ||
        detail.outbound_relations.length > 0 ||
        (liveRelations?.relations.length ?? 0) > 0 || liveRelationsFailed ||
        Boolean(edgeSync?.degraded)),
  );
  const hasRail = Boolean(detail && (isWide ? railContent || showGraph : showGraph || railContent));

  if (!auth) {
    return (
      <div className="app-shell skeleton-shell" aria-busy="true" aria-live="polite">
        <aside className="sidebar skeleton-sidebar">
          <div className="skel skel-brand" />
          <div className="skel skel-search" />
          <div className="skel skel-row" />
          <div className="skel skel-row" />
          <div className="skel skel-row" />
          <div className="skel skel-card" />
          <div className="skel skel-card" />
          <div className="skel skel-card" />
        </aside>
        <main className="main-pane skeleton-main">
          <div className="skel skel-title" />
          <div className="skel skel-meta" />
          <div className="skel skel-para" />
          <div className="skel skel-para short" />
          <div className="skel skel-block" />
        </main>
      </div>
    );
  }

  if (auth.auth_enabled && !auth.authenticated) {
    return (
      <LoginView
        expired={sessionExpired}
        onSuccess={() => {
          setSessionExpired(false);
          void checkAuth();
        }}
      />
    );
  }

  return (
    <div className={`app-shell ${selectedId ? 'reader-open' : ''} ${sheetAnimating ? 'sheet-animating' : ''}`}>
      {selectedId && (
        <div className="reading-progress" aria-hidden>
          <div className="reading-progress-bar" ref={progressRef} />
        </div>
      )}

      <aside className="sidebar">
        <div className="sidebar-top">
          <div className="brand-row">
            <div className="brand-title">
              <img className="brand-logo" src={withBase('/logo.svg')} alt="nmem-view" width={22} height={22} />
              <span>nmem-view</span>
            </div>
            <div className="brand-actions">
              {(offline || servedFromCache) && (
                <span className={`net-pill ${offline ? 'offline' : 'cache'}`}>
                  {offline ? '离线 · 读缓存' : '缓存命中'}
                </span>
              )}
              <span
                className={`live-pill ${sseConnected ? 'online' : 'offline'}`}
                title={
                  auth.triggers_installed
                    ? 'SQLite 触发器 + SSE 实时推送'
                    : '只读代际轮询 + SSE 推送'
                }
              >
                <i className="live-dot" />
                {sseConnected ? (auth.triggers_installed ? '实时推送' : '轮询同步') : '重连中'}
              </span>
              <button
                type="button"
                className="icon-btn-mini"
                title={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
                onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              >
                {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
              </button>
              {auth.auth_enabled && (
                <button type="button" className="icon-btn-mini" title="退出登录" onClick={handleLogout}>
                  <LogOut size={14} />
                </button>
              )}
            </div>
          </div>

          <div className="search-box">
            <Search size={14} />
            <input
              ref={searchInputRef}
              type="text"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="搜索记忆标题、正文、ID..."
            />
            {searchText ? (
              <button type="button" className="clear-btn" onClick={() => setSearchText('')}>
                <X size={13} />
              </button>
            ) : (
              <button
                type="button"
                className="palette-key"
                title="打开命令面板 (⌘K)"
                onClick={() => setPaletteOpen(true)}
              >
                ⌘K
              </button>
            )}
            {searchText.trim().length >= 3 && (
              <div className="search-hint">BM25 全文排序 · 命中按相关度排列</div>
            )}
          </div>

          <div className="filter-row">
            <select
              value={selectedSpace}
              onChange={(e) => setSelectedSpace(e.target.value)}
              className="filter-select"
              title="按 Space 筛选"
            >
              <option value="">全部 Space ({totalMemories})</option>
              {spaces.map((s) => (
                <option key={s.space_id} value={s.space_id}>
                  {s.space_id} ({s.memory_count})
                </option>
              ))}
            </select>
            <select
              value={unitTypeFilter}
              onChange={(e) => setUnitTypeFilter(e.target.value)}
              className="filter-select"
              title="按记忆类型筛选"
            >
              <option value="">全部类型</option>
              {unitTypes.map((ut) => (
                <option key={ut} value={ut}>
                  {unitTypeLabel(ut)}
                </option>
              ))}
            </select>
          </div>

          <div className="status-tabs">
            {(
              [
                ['all', '全部'],
                ['active', '现行'],
                ['superseded', '已演进'],
                ['disputed', '有争议'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className={statusFilter === val ? 'active' : ''}
                onClick={() => setStatusFilter(val)}
              >
                {label}
              </button>
            ))}
          </div>

          {tags.length > 0 && (
            <div className="tag-cloud">
              <div className="tag-cloud-header">
                <button
                  type="button"
                  className="tag-toggle-btn"
                  onClick={() => setTagsOpen((v) => !v)}
                >
                  <Tag size={11} />
                  <span>
                    标签 ({tags.length})
                    {selectedTags.length > 0 ? ` · 已选 ${selectedTags.length}` : ''}
                  </span>
                  <span className="tag-toggle-caret">{tagsOpen ? '收起' : '展开'}</span>
                </button>
                {selectedTags.length > 0 && (
                  <button
                    type="button"
                    className="link-reset"
                    onClick={() => setSelectedTags([])}
                  >
                    清除
                  </button>
                )}
              </div>
              {(tagsOpen || selectedTags.length > 0) && (
                <div className="tag-cloud-list">
                  {(tagsOpen ? tags.slice(0, 32) : tags.filter((t) => selectedTags.includes(t.label))).map(
                    (t) => {
                      const active = selectedTags.includes(t.label);
                      const hue = tagHue(t.label);
                      return (
                        <button
                          key={t.label}
                          type="button"
                          className={`tag-pill ${active ? 'active' : ''}`}
                          style={{ '--tag-hue': hue } as React.CSSProperties}
                          onClick={() => toggleTag(t.label)}
                        >
                          <span>{t.label}</span>
                          <span className="tag-count">{t.count}</span>
                        </button>
                      );
                    },
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="memory-list-header">
          <span>
            记忆列表 · {memories.length} / {totalMemories}
          </span>
          <div className="list-header-actions">
            <button
              type="button"
              className={`icon-btn-mini ${listMode === 'timeline' ? 'active' : ''}`}
              title={listMode === 'timeline' ? '切换为列表视图' : '切换为时间线视图'}
              aria-pressed={listMode === 'timeline'}
              onClick={() => {
                recordAction('view-mode', listMode === 'list' ? 'timeline' : 'list');
                setListMode((v) => (v === 'list' ? 'timeline' : 'list'));
              }}
            >
              <Clock size={13} />
            </button>
            <button
              type="button"
              className="icon-btn-mini"
              title="刷新"
              onClick={() => {
                clearVolatileCaches();
                void loadFirstPage();
              }}
            >
              <RefreshCw size={13} className={listLoading ? 'spin' : ''} />
            </button>
          </div>
        </div>

        <div
          className={`memory-list ${freshList ? 'fresh' : ''}`}
          style={pullY > 0 ? { transform: `translateY(${Math.min(pullY, 64)}px)` } : undefined}
          onTouchStart={(event) => {
            const el = event.currentTarget;
            pullStartRef.current = el.scrollTop <= 0 ? event.touches[0]?.clientY ?? null : null;
          }}
          onTouchMove={(event) => {
            const start = pullStartRef.current;
            if (start === null) return;
            const delta = (event.touches[0]?.clientY ?? start) - start;
            pullYRef.current = delta > 0 ? Math.min(delta * 0.5, 72) : 0;
            setPullY(pullYRef.current);
          }}
          onTouchEnd={() => {
            const shouldRefresh = pullYRef.current > 48;
            pullStartRef.current = null;
            pullYRef.current = 0;
            setPullY(0);
            if (shouldRefresh) {
              clearVolatileCaches();
              void loadFirstPage();
            }
          }}
          onTouchCancel={() => {
            pullStartRef.current = null;
            pullYRef.current = 0;
            setPullY(0);
          }}
          onScroll={(event) => {
            if (preview) closePreview();
            const el = event.currentTarget;
            if (el.scrollTop > 0) setLastListScroll(el.scrollTop);
          }}
        >
          {pullY > 4 && (
            <div className="pull-indicator" style={{ opacity: Math.min(1, pullY / 48) }}>
              <RefreshCw size={13} className={pullY > 48 ? 'spin' : ''} />
              {pullY > 48 ? '松开刷新' : '下拉刷新'}
            </div>
          )}
          {memories.length === 0 && listLoading ? (
            <div className="card-skeletons" aria-busy="true">
              {Array.from({ length: 6 }).map((_, i) => (
                <div className="memory-card-skel" key={i}>
                  <div className="skel skel-line w40" />
                  <div className="skel skel-line w92" />
                  <div className="skel skel-line w80" />
                  <div className="skel skel-line w30" />
                </div>
              ))}
            </div>
          ) : memories.length === 0 ? (
            <div className="empty-list">
              {offline ? '离线 · 没有缓存的记忆' : '没有匹配的记忆'}
            </div>
          ) : (
            memories.map((mem, index) => {
              const isSelected = mem.edge_id === selectedId;
              const at = mem.recorded_at_unix_ms ?? mem.created_at_unix_ms;
              const day = new Date(at);
              const dayKey = `${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()}`;
              const prev = index > 0 ? memories[index - 1] : null;
              const prevAt = prev ? prev.recorded_at_unix_ms ?? prev.created_at_unix_ms : null;
              const prevDay = prevAt ? new Date(prevAt) : null;
              const prevKey = prevDay
                ? `${prevDay.getFullYear()}-${prevDay.getMonth() + 1}-${prevDay.getDate()}`
                : null;
              const showDayHeader = listMode === 'timeline' && dayKey !== prevKey;
              return (
                <React.Fragment key={mem.edge_id}>
                {showDayHeader && (
                  <div className="timeline-day">
                    <span>
                      {day.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' })}
                    </span>
                    <i />
                  </div>
                )}

                <button
                  key={mem.edge_id}
                  type="button"
                  data-id={mem.edge_id}
                  className={`memory-card ${isSelected ? 'selected' : ''} status-${mem.evolution.status} ${arrivedIds.includes(mem.edge_id) ? 'just-arrived' : ''}`}
                  onClick={() => {
                    if (longPressFiredRef.current) {
                      longPressFiredRef.current = false;
                      return;
                    }
                    selectMemory(mem.edge_id);
                  }}
                  onMouseEnter={(event) => {
                    prefetchMemory(mem.edge_id, graphDepth);
                    openPreview(mem.edge_id, event.currentTarget.getBoundingClientRect().top);
                  }}
                  onFocus={() => prefetchMemory(mem.edge_id, graphDepth)}
                  onMouseLeave={closePreview}
                  onTouchStart={() => startLongPress(mem.edge_id, mem.public_id)}
                  onTouchEnd={cancelLongPress}
                  onTouchMove={cancelLongPress}
                  onTouchCancel={cancelLongPress}
                  onContextMenu={(event) => event.preventDefault()}
                >
                  <div className="memory-card-top">
                    <span className={`evo-dot status-${mem.evolution.status}`} />
                    <span className="memory-unit">{unitTypeLabel(mem.unit_type)}</span>
                    {mem.structure.has_ascii_diagram && (
                      <span className="mini-flag cyan" title="包含 ASCII 图表">
                        <Network size={10} />
                      </span>
                    )}
                    {mem.relation_count > 0 && (
                      <span className="mini-flag violet" title={`${mem.relation_count} 条记忆关系`}>
                        <GitBranch size={10} />
                        {mem.relation_count}
                      </span>
                    )}
                    <span className="memory-time">
                      {formatRelativeTime(mem.recorded_at_unix_ms ?? mem.created_at_unix_ms)}
                    </span>
                  </div>
                  <div className="memory-card-title">
                    <Highlight text={mem.title} query={searchText.trim()} />
                  </div>
                  {mem.excerpt && (
                    <p className="memory-card-excerpt">
                      <Highlight text={mem.excerpt} query={searchText.trim()} />
                    </p>
                  )}
                  {mem.labels.length > 0 && (
                    <div className="memory-card-tags">
                      {mem.labels.map((l) => (
                        <span
                          key={l}
                          className="card-tag"
                          style={{ '--tag-hue': tagHue(l) } as React.CSSProperties}
                        >
                          {l}
                        </span>
                      ))}
                    </div>
                  )}
                </button>
                </React.Fragment>
              );
            })
          )}
          {memories.length > 0 && hasMore && (
            <div ref={listSentinelRef} className="list-sentinel">
              {loadingMore ? (
                <div className="card-skeletons" aria-busy="true">
                  {Array.from({ length: 2 }).map((_, i) => (
                    <div className="memory-card-skel" key={i}>
                      <div className="skel skel-line w40" />
                      <div className="skel skel-line w92" />
                      <div className="skel skel-line w70" />
                    </div>
                  ))}
                </div>
              ) : (
                '向下滚动加载更多'
              )}
            </div>
          )}
          {memories.length > 0 && !hasMore && totalMemories > PAGE_SIZE && (
            <div className="list-sentinel done">已加载全部 {totalMemories} 条</div>
          )}
        </div>

        <div className="sidebar-footer">
          <span
            className={`freshness ${newestWriteAt && Date.now() - newestWriteAt > 30 * 60_000 ? 'stale' : ''}`}
            title={
              newestWriteAt
                ? `副本最后写入 ${new Date(newestWriteAt).toLocaleString('zh-CN')} · 代际 #${storeGen}`
                : `代际 #${storeGen}`
            }
          >
            {newestWriteAt ? `更新于 ${formatRelativeTime(newestWriteAt)}` : `代际 #${storeGen}`}
          </span>
          <button type="button" className="footer-hint" onClick={openUsage}>
            使用记录
          </button>
          <button type="button" className="footer-hint" onClick={() => setShowShortcuts(true)}>
            快捷键
          </button>
        </div>
      </aside>

      <main
        className="main-pane"
        ref={mainPaneRef}
        onTouchStart={(event) => {
          const t = event.touches[0];
          swipeStartRef.current = t ? { x: t.clientX, y: t.clientY } : null;
        }}
        onTouchEnd={(event) => {
          const start = swipeStartRef.current;
          swipeStartRef.current = null;
          if (start === null || window.innerWidth > 980) return;
          const t = event.changedTouches[0];
          if (!t) return;
          const dx = t.clientX - start.x;
          const dy = t.clientY - start.y;
          // Edge swipe only: a rightward drift starting mid-article (scrolling,
          // panning a table/graph) must not slam the reader shut. The gesture
          // also has to be clearly horizontal, not a diagonal scroll.
          if (start.x <= 28 && dx > 72 && dx > 2 * Math.abs(dy)) selectMemory(null);
        }}
        onTouchCancel={() => {
          swipeStartRef.current = null;
        }}
      >
        {detailLoading && !detail ? (
          <div className="empty-main">正在加载记忆...</div>
        ) : !detail ? (
          <div className="empty-main">
            <BookOpen size={36} />
            <p>
              {offline
                ? '离线：这条记忆还没有缓存，联网后可读'
                : '从左侧选择一条记忆查看结构化渲染与关系图'}
            </p>
          </div>
        ) : (
          <div
            key={detail.summary.edge_id}
            className={`detail-scroll ${hasRail ? 'with-rail' : 'no-rail'}`}
          >
            <div className="detail-main">
            {/* Immutable evolution banner */}
            {detail.summary.evolution.superseded_by.length > 0 && (
              <div className="evolution-banner superseded">
                <AlertCircle size={16} />
                <span>
                  该记忆已被后续演进记忆替代（不可变历史证据）：
                </span>
                <div className="evolution-links">
                  {detail.summary.evolution.superseded_by.map((r) => (
                    <button
                      key={r.edge_id}
                      type="button"
                      className="evo-jump-btn"
                      onClick={() => selectMemory(r.edge_id)}
                    >
                      <span>{r.relation_type}</span>
                      <ArrowRight size={12} />
                      <strong>{r.title}</strong>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {detail.summary.evolution.evolves_from.length > 0 && (
              <div className="evolution-banner evolves">
                <GitBranch size={15} />
                <span>演进自前序记忆：</span>
                <div className="evolution-links">
                  {detail.summary.evolution.evolves_from.map((r) => (
                    <button
                      key={r.edge_id}
                      type="button"
                      className="evo-jump-btn"
                      onClick={() => selectMemory(r.edge_id)}
                    >
                      <span>{r.relation_type}</span>
                      <ArrowRight size={12} />
                      <strong>{r.title}</strong>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <header className="detail-hero">
              <div className="detail-hero-top">
                <div className="detail-badges">
                  <span className={`evo-pill status-${detail.summary.evolution.status}`}>
                    {evolutionStatusLabel(detail.summary.evolution.status)}
                  </span>
                  <span className="unit-pill">{unitTypeLabel(detail.summary.unit_type)}</span>
                  <span className="schema-pill">
                    <Layers size={11} />
                    {schemaTierLabel(detail.summary.structure.schema_tier)}
                  </span>
                  {detail.summary.structure.profiles.map((p) => (
                    <span key={p} className="profile-pill">
                      {profileLabel(p)}
                    </span>
                  ))}
                  {detail.summary.structure.has_latex && (
                    <span className="feature-pill">LaTeX</span>
                  )}
                  {detail.summary.structure.has_ascii_diagram && (
                    <span className="feature-pill">
                      ASCII 图 ×{detail.summary.structure.ascii_diagram_count}
                    </span>
                  )}
                </div>

                <div className="detail-actions">
                  <button
                    type="button"
                    className="mobile-back"
                    onClick={() => selectMemory(null)}
                    aria-label="返回列表"
                  >
                    <ChevronLeft size={16} />
                    列表
                  </button>
                  <button
                    type="button"
                    className={`ghost-btn-sm ${showGraph ? 'active' : ''}`}
                    onClick={() => setShowGraph((v) => !v)}
                  >
                    <GitBranch size={14} />
                    关系图 ({detail.summary.relation_count})
                  </button>
                  <button
                    type="button"
                    className="primary-btn-sm"
                    onClick={() => {
                      recordAction('share');
                      setShareOpen(true);
                    }}
                  >
                    <Share2 size={14} />
                    TTL 分享
                  </button>
                </div>
              </div>

              <h1>{detail.summary.title}</h1>

              <div className="detail-meta-row">
                <code>{detail.summary.public_id}</code>
                <span>Space：{detail.summary.space_id}</span>
                <span>
                  <Clock size={12} />{' '}
                  {new Date(
                    detail.summary.recorded_at_unix_ms ?? detail.summary.created_at_unix_ms,
                  ).toLocaleString('zh-CN')}
                </span>
                <span title={detail.canonical_digest}>
                  摘要：{detail.canonical_digest.slice(0, 12)}
                </span>
                <span>代际 #{detail.summary.generation}</span>
              </div>

              {detail.summary.labels.length > 0 && (
                <div className="tag-row">
                  {detail.summary.labels.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      className={`tag-chip ${selectedTags.includes(tag) ? 'active' : ''}`}
                      style={{ '--tag-hue': tagHue(tag) } as React.CSSProperties}
                      onClick={() => toggleTag(tag)}
                    >
                      <Tag size={11} />
                      {tag}
                    </button>
                  ))}
                </div>
              )}
            </header>



            <section className="detail-markdown-panel">
              <RichMarkdown
                content={detail.content}
                onNavigateMemory={selectMemory}
                externalToc={isWide}
                onToc={setToc}
              />
            </section>
            </div>

            <aside className="detail-rail">
              {isWide && toc.length > 2 && (
                <nav className="rail-block rail-outline">
                  <div className="rail-title">文档目录</div>
                  {toc.map((item) => (
                    <a
                      key={item.id}
                      href={`#${item.id}`}
                      className={`rail-link accent-${item.accent} ${activeSection === item.id ? 'current' : ''}`}
                      onClick={(event) => {
                        event.preventDefault();
                        document
                          .getElementById(item.id)
                          ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                      }}
                    >
                      {item.heading}
                    </a>
                  ))}
                </nav>
              )}

              {edgeSync?.degraded && (
                <div className="rail-block rail-sync-note" title={`tailscale: ${edgeSync.tailscale} · cloudflare: ${edgeSync.cloudflare}`}>
                  本地副本同步降级 · 关系已按记忆修复，其他对象可能滞后
                </div>
              )}

              {hasRail && (
                <MemoryHistory detail={detail} onNavigate={selectMemory} />
              )}

              {liveRelations && liveRelations.relations.length > 0 && (
                <section className="rail-block live-relations">
                  <div className="rail-title">实时关系 · 来自 owner（最多 200 条）</div>
                  {liveRelations.relations.map((relation, index) => {
                    // Distinguish what the replica already knows from what only
                    // owner has; the graph below can only show the former.
                    const inReplica =
                      detail.inbound_relations.some((r) => r.public_id === relation.target_id) ||
                      detail.outbound_relations.some((r) => r.public_id === relation.target_id);
                    return (
                      <button
                        type="button"
                        className="rail-link"
                        key={`${relation.target_id}-${relation.relation_type}-${index}`}
                        onClick={() => selectMemory(relation.target_id)}
                      >
                        {relation.direction === 'in' ? '←' : '→'} {relation.relation_type} ·{' '}
                        {relation.target_title || relation.target_id}
                        {!inReplica && <span className="live-pending">未同步</span>}
                      </button>
                    );
                  })}
                </section>
              )}
              {liveRelationsFailed && <div className="rail-block">实时关系暂不可用 · 当前显示本地副本</div>}

              {showGraph && graph && (
                <section className="detail-graph-panel">
                  <MemoryGraph
                    graph={graph}
                    depth={graphDepth}
                    onDepthChange={setGraphDepth}
                    onSelectMemory={selectMemory}
                  />
                </section>
              )}
            </aside>
          </div>
        )}
      </main>

      {preview && (
        <div className="hover-preview" style={{ top: Math.max(72, Math.min(preview.top, window.innerHeight - 260)) }}>
          <div className="hover-preview-body">
            {previewText
              ? previewText
                  .replace(/```[a-z]*\n/g, '')
                  .replace(/^#{1,6}\s*/gm, '')
                  .split('\n')
                  .filter((line) => line.trim().length > 0)
                  .slice(0, 9)
                  .join('\n')
              : '正在预取正文…'}
          </div>
          <div className="hover-preview-foot">点击打开 · 悬停 320ms 显示</div>
        </div>
      )}

      {copied && (
        <div className="copied-pill">
          <Copy size={12} />
          已复制 {copied.slice(0, 18)}…
        </div>
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        sections={toc.map((item) => ({ id: item.id, heading: item.heading }))}
        onOpenMemory={(id) => selectMemory(id)}
        onShare={() => {
          setPaletteOpen(false);
          if (detail) setShareOpen(true);
        }}
        onToggleGraph={() => {
          setPaletteOpen(false);
          recordAction('graph');
          setShowGraph((v) => !v);
        }}
        onCopyId={() => {
          setPaletteOpen(false);
          copyCurrentId();
        }}
        onShowShortcuts={() => {
          setPaletteOpen(false);
          setShowShortcuts(true);
        }}
        currentTitle={detail?.summary.title}
        reopenLabel={(() => {
          const last = getRecent(1)[0];
          if (!last) return undefined;
          const offset = getArticleScroll(last.edgeId);
          const where = offset >= 1000 ? `${(offset / 1000).toFixed(1)}k px` : `${offset}px`;
          return `${last.title.slice(0, 16)} · ${where}`;
        })()}
        onReopenLast={getRecent(1)[0] ? reopenLastPosition : undefined}
        recent={getRecent(6).map((item) => ({
          edgeId: item.edgeId,
          title: item.title,
          publicId: item.publicId,
          last: item.last,
        }))}
      />

      {usageOpen && usageStats && (
        <UsageSheet
          stats={usageStats}
          recent={usageRecent}
          actions={usageActions}
          onOpen={(edgeId) => {
            setUsageOpen(false);
            selectMemory(edgeId);
          }}
          onClear={() => {
            clearUsage();
            setUsageStats(getStats());
            setUsageRecent([]);
            setUsageActions([]);
          }}
          onClose={() => setUsageOpen(false)}
          onExport={() => {
            const blob = new Blob([exportUsage()], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = `nmem-view-usage-${new Date().toISOString().slice(0, 10)}.json`;
            link.click();
            URL.revokeObjectURL(url);
          }}
          onClearActions={() => {
            clearActions();
            setUsageActions([]);
            setUsageStats(getStats());
            setUsageHeat(getHeatmap(12));
            setUsageStreak(getStreak());
          }}
          onClearRecent={() => {
            clearRecent();
            setUsageRecent([]);
            setUsageHeat(getHeatmap(12));
            setUsageStreak(getStreak());
          }}
          heatmap={usageHeat}
          streak={usageStreak}
        />
      )}

      {showShortcuts && (
        <div className="shortcut-backdrop" onClick={() => setShowShortcuts(false)}>
          <div className="shortcut-card" onClick={(e) => e.stopPropagation()}>
            <h3>键盘快捷键</h3>
            <ul>
              <li><kbd>j</kbd> / <kbd>↓</kbd> 下一条记忆</li>
              <li><kbd>k</kbd> / <kbd>↑</kbd> 上一条记忆</li>
              <li><kbd>⌘K</kbd> / <kbd>Ctrl K</kbd> 命令面板（搜记忆 / 章节 / 动作）</li>
              <li><kbd>/</kbd> 聚焦搜索</li>
              <li><kbd>[</kbd> 折叠下一个小节</li>
              <li><kbd>]</kbd> 展开全部小节</li>
              <li><kbd>?</kbd> 显示/隐藏本面板</li>
              <li><kbd>Esc</kbd> 关闭面板 / 退出输入框</li>
            </ul>
            <p>
              鼠标悬停列表项会预取正文并浮出前几行预览；新到达的记忆会短暂高亮。
              手机上：下拉刷新列表、长按卡片复制 public_id、正文右滑返回列表。
            </p>
          </div>
        </div>
      )}

      {shareOpen && detail && (
        <ShareModal
          memoryId={detail.summary.edge_id}
          memoryTitle={detail.summary.title}
          onClose={() => setShareOpen(false)}
        />
      )}
    </div>
  );
};
