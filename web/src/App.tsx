import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ChevronLeft,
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
import { api } from './api';
import { stripBase, withBase } from './base';
import { clearVolatileCaches, graphCache, listCache, memoryCache } from './cache';
import type {
  AuthStatus,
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
  const [listLoading, setListLoading] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const m = stripBase(window.location.pathname).match(/^\/m\/([^/]+)$/);
    return m ? decodeURIComponent(m[1]) : null;
  });
  const [detail, setDetail] = useState<MemoryDetail | null>(null);
  const [graph, setGraph] = useState<MemoryGraphResponse | null>(null);
  const [graphDepth, setGraphDepth] = useState(2);
  const [showGraph, setShowGraph] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);

  const [sseConnected, setSseConnected] = useState(false);
  const swipeStartX = useRef<number | null>(null);
  const mainPaneRef = useRef<HTMLElement | null>(null);
  const [tagsOpen, setTagsOpen] = useState(false);
  const [liveToast, setLiveToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const checkAuth = useCallback(async () => {
    try {
      const status = await api.authStatus();
      setAuth(status);
    } catch {
      setAuth({
        auth_enabled: false,
        authenticated: false,
        triggers_installed: false,
        public_url: null,
      });
    }
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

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
      setHasMore(memRes.items.length < memRes.total);
      setSelectedId((prev) => prev ?? memRes.items[0]?.edge_id ?? null);
    } catch (err) {
      if ((err as { status?: number })?.status === 401) {
        setAuth((prev) => (prev ? { ...prev, authenticated: false } : prev));
      }
    } finally {
      setListLoading(false);
    }
  }, [auth?.authenticated, selectedSpace, fetchPage, filterKey]);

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

  const loadDetailAndGraph = useCallback(
    async (id: string, depth: number) => {
      if (!auth?.authenticated) return;
      const cachedDetail = memoryCache.get(id);
      const cachedGraph = graphCache.get(`${id}|${depth}`);
      if (cachedDetail) setDetail(cachedDetail);
      if (cachedGraph) setGraph(cachedGraph);
      if (!cachedDetail) setDetailLoading(true);
      try {
        const [d, g] = await Promise.all([api.memoryDetail(id), api.memoryGraph(id, depth)]);
        memoryCache.set(id, d);
        graphCache.set(`${id}|${depth}`, g);
        setDetail(d);
        setGraph(g);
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
      // a new memory starts at the top of the document
      mainPaneRef.current?.scrollTo({ top: 0, behavior: 'auto' });
    }
  }, [selectedId, graphDepth, auth?.authenticated, loadDetailAndGraph]);

  // Stable refs so EventSource stays open across selection/filter changes (nmem SSE best practice)
  const latestHandlersRef = useRef({
    loadFirstPage,
    loadDetailAndGraph,
    selectedId,
    graphDepth,
  });
  latestHandlersRef.current = {
    loadFirstPage,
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
        clearVolatileCaches();
        const { loadFirstPage: reloadList, loadDetailAndGraph: reloadDetail, selectedId: curId, graphDepth: curDepth } =
          latestHandlersRef.current;
        void reloadList();
        if (curId) {
          void reloadDetail(curId, curDepth);
        }
      }, 280);
    };

    const es = new EventSource(withBase('/api/events'));
    es.onopen = () => setSseConnected(true);
    es.addEventListener('ready', () => setSseConnected(true));
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) {
        setSseConnected(false);
      }
    };
    es.addEventListener('resync_required', () => {
      setSseConnected(true);
      scheduleRefresh();
    });
    es.addEventListener('change', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as ChangeEvent;
        setLiveToast(`检测到变更：${data.table_name} (${data.op}) · 代际 #${data.store_generation}`);
        if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = window.setTimeout(() => setLiveToast(null), 3500);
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
  }, [auth?.authenticated]);

  const toggleTag = (label: string) => {
    setSelectedTags((prev) =>
      prev.includes(label) ? prev.filter((t) => t !== label) : [...prev, label],
    );
  };

  const handleLogout = async () => {
    await api.logout();
    setAuth((prev) => (prev ? { ...prev, authenticated: false } : prev));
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
        detail.outbound_relations.length > 0),
  );
  const hasRail = Boolean(detail && (isWide ? railContent || showGraph : showGraph || railContent));

  if (!auth) {
    return <div className="shared-state">正在连接 nmem-view...</div>;
  }

  if (auth.auth_enabled && !auth.authenticated) {
    return <LoginView onSuccess={() => void checkAuth()} />;
  }

  return (
    <div className={`app-shell ${selectedId ? 'reader-open' : ''}`}>
      {liveToast && (
        <div className="live-toast">
          <Activity size={14} />
          <span>{liveToast}</span>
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
              type="text"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="搜索记忆标题、正文、ID..."
            />
            {searchText && (
              <button type="button" className="clear-btn" onClick={() => setSearchText('')}>
                <X size={13} />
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
          <button
            type="button"
            className="icon-btn-mini"
            title="刷新"
            onClick={() => {
              clearVolatileCaches();
              void loadFirstPage();
            }}
          >
            <RefreshCw size={12} className={listLoading ? 'spin' : ''} />
          </button>
        </div>

        <div className="memory-list">
          {memories.length === 0 ? (
            <div className="empty-list">没有匹配的记忆</div>
          ) : (
            memories.map((mem) => {
              const isSelected = mem.edge_id === selectedId;
              return (
                <button
                  key={mem.edge_id}
                  type="button"
                  className={`memory-card ${isSelected ? 'selected' : ''} status-${mem.evolution.status}`}
                  onClick={() => setSelectedId(mem.edge_id)}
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
                  <div className="memory-card-title">{mem.title}</div>
                  {mem.excerpt && <p className="memory-card-excerpt">{mem.excerpt}</p>}
                  {mem.labels.length > 0 && (
                    <div className="memory-card-tags">
                      {mem.labels.slice(0, 4).map((l) => (
                        <span
                          key={l}
                          className="card-tag"
                          style={{ '--tag-hue': tagHue(l) } as React.CSSProperties}
                        >
                          {l}
                        </span>
                      ))}
                      {mem.labels.length > 4 && (
                        <span className="card-tag more">+{mem.labels.length - 4}</span>
                      )}
                    </div>
                  )}
                </button>
              );
            })
          )}
          {memories.length > 0 && hasMore && (
            <div ref={listSentinelRef} className="list-sentinel">
              {loadingMore ? '正在加载更多…' : '向下滚动加载更多'}
            </div>
          )}
          {memories.length > 0 && !hasMore && totalMemories > PAGE_SIZE && (
            <div className="list-sentinel done">已加载全部 {totalMemories} 条</div>
          )}
        </div>

        <div className="sidebar-footer">
          <span>代际 #{storeGen}</span>
          <span>内容不可变 · 只读视图</span>
        </div>
      </aside>

      <main
        className="main-pane"
        ref={mainPaneRef}
        onTouchStart={(event) => {
          swipeStartX.current = event.touches[0]?.clientX ?? null;
        }}
        onTouchEnd={(event) => {
          const start = swipeStartX.current;
          swipeStartX.current = null;
          if (start === null || window.innerWidth > 980) return;
          const delta = (event.changedTouches[0]?.clientX ?? start) - start;
          // swipe right from the edge = "back to the list" on phones
          if (delta > 72) setSelectedId(null);
        }}
      >
        {detailLoading && !detail ? (
          <div className="empty-main">正在加载记忆...</div>
        ) : !detail ? (
          <div className="empty-main">
            <BookOpen size={36} />
            <p>从左侧选择一条记忆查看结构化渲染与关系图</p>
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
                      onClick={() => setSelectedId(r.edge_id)}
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
                      onClick={() => setSelectedId(r.edge_id)}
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
                    onClick={() => setSelectedId(null)}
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
                    onClick={() => setShareOpen(true)}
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

              {!isWide && detail.summary.labels.length > 0 && (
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
                onNavigateMemory={(id) => setSelectedId(id)}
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
                      className={`rail-link accent-${item.accent}`}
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

              {isWide && detail.summary.labels.length > 0 && (
                <div className="rail-block rail-tags">
                  <div className="rail-title">标签</div>
                  <div className="rail-tag-list">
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
                </div>
              )}

              {hasRail && (
                <MemoryHistory detail={detail} onNavigate={(id) => setSelectedId(id)} />
              )}

              {showGraph && graph && (
                <section className="detail-graph-panel">
                  <MemoryGraph
                    graph={graph}
                    depth={graphDepth}
                    onDepthChange={setGraphDepth}
                    onSelectMemory={(id) => setSelectedId(id)}
                  />
                </section>
              )}
            </aside>
          </div>
        )}
      </main>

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
