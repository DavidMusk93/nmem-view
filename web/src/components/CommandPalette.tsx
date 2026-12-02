// Command palette (⌘K / Ctrl+K): jump to a memory, jump to a section of the
// current article, or run an action. Server-side BM25 search backs the memory
// group, so the palette finds memories that are not loaded in the list.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CornerDownLeft,
  Copy,
  GitBranch,
  Hash,
  Search,
  Share2,
  Type,
} from 'lucide-react';
import { api } from '../api';
import { Highlight } from './Highlight';
import type { MemoryListResponse, MemorySummary } from '../types';

export interface PaletteSection {
  id: string;
  heading: string;
}

interface CommandItem {
  key: string;
  kind: 'memory' | 'section' | 'action';
  label: string;
  hint?: string;
  run: () => void;
}

interface Props {
  open: boolean;
  onClose: () => void;
  sections: PaletteSection[];
  onOpenMemory: (id: string) => void;
  onShare: () => void;
  onToggleGraph: () => void;
  onCopyId: () => void;
  onShowShortcuts: () => void;
  reopenLabel?: string;
  onReopenLast?: () => void;
  currentTitle?: string;
  /** recently opened memories, surfaced first when the query is empty */
  recent?: { edgeId: string; title: string; publicId: string; last?: number }[];
}

export const CommandPalette: React.FC<Props> = ({
  open,
  onClose,
  sections,
  onOpenMemory,
  onShare,
  onToggleGraph,
  onCopyId,
  onShowShortcuts,
  currentTitle,
  recent = [],
  reopenLabel,
  onReopenLast,
}) => {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<MemorySummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setHits([]);
    setActive(0);
    const id = window.setTimeout(() => inputRef.current?.focus(), 30);
    return () => window.clearTimeout(id);
  }, [open]);

  // server-side search (BM25) so unloaded memories are reachable. Scope
  // prefixes (`>`, `#`, `@`) are stripped so the server sees the term only.
  useEffect(() => {
    if (!open) return;
    const raw = query.trim();
    const q = /^[>#@]/.test(raw) ? raw.slice(1).trim() : raw;
    if (q.length < 2) {
      setHits([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    const timer = window.setTimeout(() => {
      api
        .memories({ q: q.trim(), limit: 6, status: 'all' })
        .then((res: MemoryListResponse) => setHits(res.items))
        .catch(() => setHits([]))
        .finally(() => setLoading(false));
    }, 140);
    return () => window.clearTimeout(timer);
  }, [open, query]);

  const items = useMemo<CommandItem[]>(() => {
    const raw = query.trim();
    // scope prefixes: ">" actions only, "#" sections only, "@" memories only
    const scope = raw.startsWith('>') ? 'action' : raw.startsWith('#') ? 'section' : raw.startsWith('@') ? 'memory' : null;
    const q = (scope ? raw.slice(1) : raw).trim().toLowerCase();
    const lastOpened = new Map<string, number>();
    for (const item of recent) {
      if (item.last) lastOpened.set(item.edgeId, item.last);
    }
    const ago = (at?: number) => {
      if (!at) return undefined;
      const minutes = Math.floor(Math.max(0, Date.now() - at) / 60000);
      if (minutes < 1) return '刚刚打开';
      if (minutes < 60) return `${minutes} 分钟前打开`;
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return `${hours} 小时前打开`;
      return `${Math.floor(hours / 24)} 天前打开`;
    };
    const actions: CommandItem[] = [
      ...(onReopenLast
        ? [
            {
              key: 'act:resume',
              kind: 'action' as const,
              label: '回到上次阅读位置',
              hint: reopenLabel ?? '续读',
              run: onReopenLast,
            },
          ]
        : []),
      {
        key: 'act:share',
        kind: 'action' as const,
        label: '创建只读分享链接（TTL）',
        hint: '分享',
        run: onShare,
      },
      {
        key: 'act:graph',
        kind: 'action' as const,
        label: '切换关系图',
        hint: '视图',
        run: onToggleGraph,
      },
      {
        key: 'act:copy',
        kind: 'action' as const,
        label: '复制当前记忆 ID',
        hint: '复制',
        run: onCopyId,
      },
      {
        key: 'act:keys',
        kind: 'action' as const,
        label: '查看键盘快捷键',
        hint: '帮助',
        run: onShowShortcuts,
      },
    ].filter((a) => (scope ? scope === 'action' : true) && (!q || a.label.toLowerCase().includes(q)));

    const sectionItems: CommandItem[] = sections
      .filter((s) => (scope ? scope === 'section' : true) && (!q || s.heading.toLowerCase().includes(q)))
      .slice(0, 6)
      .map((s) => ({
        key: `sec:${s.id}`,
        kind: 'section' as const,
        label: s.heading,
        hint: '跳转',
        run: () => {
          const target = document.getElementById(s.id);
          target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          // brief flash so the eye lands on the right section
          if (target) {
            target.classList.add('section-flash');
            window.setTimeout(() => target.classList.remove('section-flash'), 1400);
          }
          onClose();
        },
      }));

    const recentItems: CommandItem[] =
      q.length === 0 && !scope
        ? recent.slice(0, 5).map((m) => ({
            key: `recent:${m.edgeId}`,
            kind: 'memory' as const,
            label: m.title || m.publicId,
            hint: ago(m.last) ?? '最近',
            run: () => {
              onOpenMemory(m.edgeId);
              onClose();
            },
          }))
        : [];

    const memoryItems: CommandItem[] =
      scope && scope !== 'memory'
        ? []
        : hits.map((m) => ({
      key: `mem:${m.edge_id}`,
      kind: 'memory' as const,
      label: m.title || m.public_id,
      hint: ago(lastOpened.get(m.edge_id)) ?? m.unit_type,
      run: () => {
        onOpenMemory(m.edge_id);
        onClose();
      },
    }));

    return [...recentItems, ...memoryItems, ...sectionItems, ...actions];
  }, [
    query,
    hits,
    recent,
    sections,
    onClose,
    onOpenMemory,
    onShare,
    onToggleGraph,
    onCopyId,
    onShowShortcuts,
    onReopenLast,
    reopenLabel,
  ]);

  useEffect(() => {
    setActive((prev) => (prev >= items.length ? 0 : prev));
  }, [items.length]);

  const move = useCallback(
    (delta: number) => {
      setActive((prev) => {
        if (items.length === 0) return 0;
        return (prev + delta + items.length) % items.length;
      });
    },
    [items.length],
  );

  const commit = useCallback(
    (index: number) => {
      const item = items[index];
      if (!item) return;
      item.run();
    },
    [items],
  );

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        move(1);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        move(-1);
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        commit(active);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, move, commit, active, onClose]);

  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    node?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  if (!open) return null;

  const icon = (kind: CommandItem['kind']) => {
    if (kind === 'memory') return <Search size={13} />;
    if (kind === 'section') return <Hash size={13} />;
    return <CornerDownLeft size={13} />;
  };

  return (
    <div className="palette-backdrop" onClick={onClose}>
      <div className="palette" onClick={(event) => event.stopPropagation()} role="dialog" aria-modal>
        <div className="palette-input-row">
          <Search size={15} />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={currentTitle ? `搜索记忆 / 动作 · 当前：${currentTitle}` : '搜索记忆或命令…'}
            aria-label="命令面板"
          />
          <kbd>Esc</kbd>
        </div>

        <div className="palette-list" ref={listRef}>
          {loading && items.length === 0 && <div className="palette-empty">搜索中…</div>}
          {!loading && items.length === 0 && (
            <div className="palette-empty">没有匹配的记忆、章节或命令</div>
          )}
          {items.map((item, index) => (
            <button
              key={item.key}
              type="button"
              data-index={index}
              className={`palette-item ${index === active ? 'active' : ''} kind-${item.kind}`}
              onMouseEnter={() => setActive(index)}
              onClick={() => commit(index)}
            >
              <span className="palette-icon">{icon(item.kind)}</span>
              <span className="palette-label">
                <Highlight text={item.label} query={query.trim().replace(/^[>#@]/, '')} />
              </span>
              {item.hint && <span className="palette-hint">{item.hint}</span>}
              {index === active && (
                <span className="palette-enter">
                  <CornerDownLeft size={12} />
                </span>
              )}
            </button>
          ))}
        </div>

        <div className="palette-foot">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> 选择
          </span>
          <span>
            <kbd>↵</kbd> 执行
          </span>
          <span>
            <kbd>⌘K</kbd> 开关
          </span>
          <span className="palette-foot-actions">
            <Share2 size={12} /> <GitBranch size={12} /> <Copy size={12} /> <Type size={12} />
          </span>
        </div>
      </div>
    </div>
  );
};
