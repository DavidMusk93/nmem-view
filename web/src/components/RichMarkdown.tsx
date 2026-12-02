import React, { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import {
  AlertTriangle,
  ArrowUpDown,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Compass,
  Copy,
  FileCode2,
  GitBranch,
  HelpCircle,
  Layers,
  ListChecks,
  Network,
  Scale,
  Search,
  ShieldAlert,
  Sparkles,
  Table2,
  WrapText,
} from 'lucide-react';
import { AsciiGraphRenderer, isAsciiGraphText } from './AsciiGraphRenderer';

interface SectionBlock {
  id: string;
  heading: string | null;
  body: string;
  theme: SectionTheme;
}

interface SectionTheme {
  accent: string;
  badge: string;
  icon: React.ReactNode;
  isConclusion?: boolean;
}

function getSectionTheme(heading: string | null): SectionTheme {
  if (!heading) {
    return { accent: 'slate', badge: '概要', icon: <BookOpen size={15} /> };
  }
  const h = heading.trim();
  const lower = h.toLowerCase();
  if (h === '一句话结论' || lower === 'conclusion') {
    return { accent: 'indigo', badge: '结论', icon: <Sparkles size={15} />, isConclusion: true };
  }
  if (['设计图', '设计', '架构图', '架构'].includes(h)) {
    return { accent: 'cyan', badge: '架构设计', icon: <Network size={15} /> };
  }
  if (['归因图', '归因', '故障链'].includes(h)) {
    return { accent: 'rose', badge: '归因分析', icon: <ShieldAlert size={15} /> };
  }
  if (['方案图', '方案', '修复方案'].includes(h)) {
    return { accent: 'emerald', badge: '方案', icon: <Compass size={15} /> };
  }
  if (['流程图', '流程', '路径与机制', 'flow'].includes(lower) || ['流程图', '流程', '路径与机制'].includes(h)) {
    return { accent: 'amber', badge: '流程机制', icon: <Layers size={15} /> };
  }
  if (h === '证据' || lower === 'evidence') {
    return { accent: 'teal', badge: '证据', icon: <CheckCircle2 size={15} /> };
  }
  if (h === '验证与复核') {
    return { accent: 'emerald', badge: '验证复核', icon: <CheckCircle2 size={15} /> };
  }
  if (h === '关键指标口径' || lower === 'key metric calculations') {
    return { accent: 'blue', badge: '指标口径', icon: <Table2 size={15} /> };
  }
  if (h === '不变量与边界' || lower === 'constraints') {
    return { accent: 'orange', badge: '不变量', icon: <AlertTriangle size={15} /> };
  }
  if (h === '影响与风险') {
    return { accent: 'rose', badge: '风险', icon: <AlertTriangle size={15} /> };
  }
  if (h === '替代方案') {
    return { accent: 'violet', badge: '取舍对比', icon: <Scale size={15} /> };
  }
  if (h === '关联') {
    return { accent: 'fuchsia', badge: '记忆关联', icon: <GitBranch size={15} /> };
  }
  if (h === '剩余未知与演进条件') {
    return { accent: 'purple', badge: '演进条件', icon: <HelpCircle size={15} /> };
  }
  if (h === '后续动作' || lower === 'next actions') {
    return { accent: 'emerald', badge: '后续动作', icon: <ListChecks size={15} /> };
  }
  if (h === '背景与范围' || lower === 'context') {
    return { accent: 'sky', badge: '背景范围', icon: <BookOpen size={15} /> };
  }
  return { accent: 'slate', badge: '小节', icon: <BookOpen size={15} /> };
}

function splitMarkdownSections(content: string): { h1: string | null; sections: SectionBlock[] } {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let h1: string | null = null;
  const sections: SectionBlock[] = [];
  let currentHeading: string | null = null;
  let currentLines: string[] = [];
  let inFence = false;

  const flush = () => {
    const body = currentLines.join('\n').trim();
    if (currentHeading !== null || body.length > 0) {
      const idx = sections.length;
      sections.push({
        id: `sec-${idx}`,
        heading: currentHeading,
        body,
        theme: getSectionTheme(currentHeading),
      });
    }
    currentLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      currentLines.push(line);
      continue;
    }
    if (!inFence && i < 3 && h1 === null && trimmed.startsWith('# ')) {
      h1 = trimmed.slice(2).trim();
      continue;
    }
    if (!inFence && trimmed.startsWith('## ')) {
      flush();
      currentHeading = trimmed.slice(3).trim();
      continue;
    }
    currentLines.push(line);
  }
  flush();

  return { h1, sections };
}

function extractText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (React.isValidElement(node)) {
    return extractText((node.props as { children?: React.ReactNode }).children);
  }
  return '';
}

const STATUS_BADGE_MAP: Record<string, string> = {
  passed: 'badge-ok',
  pass: 'badge-ok',
  ready: 'badge-ok',
  active: 'badge-ok',
  通过: 'badge-ok',
  成立: 'badge-ok',
  failed: 'badge-err',
  fail: 'badge-err',
  blocked: 'badge-err',
  拒绝: 'badge-err',
  contradicts: 'badge-err',
  challenges: 'badge-err',
  unknown: 'badge-warn',
  degraded: 'badge-warn',
  superseded: 'badge-warn',
  evolves: 'badge-evo',
  replaces: 'badge-evo',
  supersedes: 'badge-evo',
  confirms: 'badge-ok',
  supports: 'badge-ok',
  depends_on: 'badge-info',
  related_to: 'badge-info',
};

const InteractiveCodeBlock: React.FC<{
  className?: string;
  children?: React.ReactNode;
  sectionHint?: string;
}> = ({ className, children, sectionHint }) => {
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(false);

  const rawText = extractText(children).replace(/\n$/, '');
  const langMatch = /language-([\w-]+)/.exec(className || '');
  const lang = (langMatch?.[1] || '').toLowerCase();

  // Render ASCII graphs interactively!
  if ((lang === '' || lang === 'text' || lang === 'ascii') && isAsciiGraphText(rawText)) {
    return <AsciiGraphRenderer content={rawText} sectionHint={sectionHint} />;
  }

  const lineCount = rawText.split('\n').length;

  const handleCopy = async () => {
    await navigator.clipboard.writeText(rawText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="rich-code-block">
      <div className="rich-code-header">
        <div className="rich-code-lang">
          <FileCode2 size={13} />
          <span>{lang || 'text'}</span>
          <span className="rich-code-lines">{lineCount} 行</span>
        </div>
        <div className="rich-code-actions">
          <button
            type="button"
            className={`icon-btn-mini ${wrap ? 'active' : ''}`}
            title="自动换行"
            onClick={() => setWrap((w) => !w)}
          >
            <WrapText size={13} />
          </button>
          <button type="button" className="icon-btn-mini" title="复制代码" onClick={handleCopy}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
        </div>
      </div>
      <pre className={wrap ? 'wrap-lines' : ''}>
        <code className={className}>{children}</code>
      </pre>
    </div>
  );
};

const InteractiveTable: React.FC<{
  children?: React.ReactNode;
  onNavigateMemory?: (id: string) => void;
}> = ({ children }) => {
  const [filter, setFilter] = useState('');
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortAsc, setSortAsc] = useState(true);

  const { headers, rows } = useMemo(() => {
    const h: React.ReactNode[] = [];
    const r: React.ReactNode[][] = [];
    React.Children.forEach(children, (child) => {
      if (!React.isValidElement(child)) return;
      const tag = child.type;
      if (tag === 'thead') {
        React.Children.forEach((child.props as { children?: React.ReactNode }).children, (tr) => {
          if (!React.isValidElement(tr)) return;
          React.Children.forEach((tr.props as { children?: React.ReactNode }).children, (th) => {
            if (React.isValidElement(th)) {
              h.push((th.props as { children?: React.ReactNode }).children);
            }
          });
        });
      } else if (tag === 'tbody') {
        React.Children.forEach((child.props as { children?: React.ReactNode }).children, (tr) => {
          if (!React.isValidElement(tr)) return;
          const cells: React.ReactNode[] = [];
          React.Children.forEach((tr.props as { children?: React.ReactNode }).children, (td) => {
            if (React.isValidElement(td)) {
              cells.push((td.props as { children?: React.ReactNode }).children);
            }
          });
          if (cells.length > 0) r.push(cells);
        });
      }
    });
    return { headers: h, rows: r };
  }, [children]);

  const filteredRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    let list = q
      ? rows.filter((row) => row.some((cell) => extractText(cell).toLowerCase().includes(q)))
      : [...rows];
    if (sortCol !== null) {
      list.sort((a, b) => {
        const av = extractText(a[sortCol] ?? '').toLowerCase();
        const bv = extractText(b[sortCol] ?? '').toLowerCase();
        return sortAsc ? av.localeCompare(bv) : bv.localeCompare(av);
      });
    }
    return list;
  }, [rows, filter, sortCol, sortAsc]);

  if (headers.length === 0) {
    return (
      <div className="rich-table-wrap">
        <table className="rich-table">{children}</table>
      </div>
    );
  }

  const handleSort = (idx: number) => {
    if (sortCol === idx) {
      setSortAsc((a) => !a);
    } else {
      setSortCol(idx);
      setSortAsc(true);
    }
  };

  return (
    <div className="rich-table-card">
      {rows.length >= 3 && (
        <div className="rich-table-toolbar">
          <div className="rich-table-search">
            <Search size={13} />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={`筛选表格（${rows.length} 行）...`}
            />
          </div>
          <span className="rich-table-count">
            显示 {filteredRows.length} / {rows.length}
          </span>
        </div>
      )}
      <div className="rich-table-wrap">
        <table className="rich-table">
          <thead>
            <tr>
              {headers.map((head, idx) => (
                <th key={idx} onClick={() => handleSort(idx)} className="sortable-th">
                  <span>{head}</span>
                  <ArrowUpDown size={11} className={`sort-icon ${sortCol === idx ? 'active' : ''}`} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filteredRows.map((row, rIdx) => (
              <tr key={rIdx}>
                {row.map((cell, cIdx) => {
                  const text = extractText(cell).trim();
                  const badgeClass = STATUS_BADGE_MAP[text.toLowerCase()] || STATUS_BADGE_MAP[text];
                  return (
                    <td key={cIdx}>
                      {badgeClass ? <span className={`cell-badge ${badgeClass}`}>{text}</span> : cell}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export interface TocEntry {
  id: string;
  heading: string;
  accent: string;
}

const RichMarkdownImpl: React.FC<{
  content: string;
  onNavigateMemory?: (id: string) => void;
  /** Render the outline outside the component (wide-screen rail) and report it. */
  externalToc?: boolean;
  onToc?: (items: TocEntry[]) => void;
}> = ({ content, onNavigateMemory, externalToc = false, onToc }) => {
  const { sections } = useMemo(() => splitMarkdownSections(content), [content]);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [showRaw, setShowRaw] = useState(false);
  const [showToc, setShowToc] = useState(
    () => !externalToc && typeof window !== 'undefined' && window.innerWidth >= 1440,
  );
  const [copiedAll, setCopiedAll] = useState(false);

  const toggleSection = (id: string) => {
    setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const allCollapsed = sections.length > 0 && sections.every((s) => !s.heading || collapsed[s.id]);
  const toggleAll = () => {
    if (allCollapsed) {
      setCollapsed({});
    } else {
      const next: Record<string, boolean> = {};
      sections.forEach((s) => {
        if (s.heading && !s.theme.isConclusion) next[s.id] = true;
      });
      setCollapsed(next);
    }
  };

  const handleCopyMarkdown = async () => {
    await navigator.clipboard.writeText(content);
    setCopiedAll(true);
    setTimeout(() => setCopiedAll(false), 1600);
  };

  const tocItems = sections.filter((s) => s.heading !== null);

  // Keyboard-driven section control ([ and ]): toggle the next section below the
  // reading line, or expand everything.
  useEffect(() => {
    const onCommand = (event: Event) => {
      const detail = (event as CustomEvent<{ action: 'toggle-next' | 'expand-all' }>).detail;
      if (!detail) return;
      if (detail.action === 'expand-all') {
        setCollapsed({});
        return;
      }
      const line = 120;
      // Only sections with a collapsible body qualify (the conclusion callout is
      // always open, and free-form blocks have no header).
      const collapsible = sections.filter((section) => {
        const el = document.getElementById(section.id);
        return !!el && !!el.querySelector('.md-section-collapse');
      });
      const next =
        collapsible.find((section) => {
          const el = document.getElementById(section.id);
          return el ? el.getBoundingClientRect().top >= line : false;
        }) ?? collapsible[0];
      if (next) {
        setCollapsed((prev) => ({ ...prev, [next.id]: !prev[next.id] }));
      }
    };
    window.addEventListener('nmem-view:section', onCommand);
    return () => window.removeEventListener('nmem-view:section', onCommand);
  }, [sections]);

  useEffect(() => {
    if (!onToc) return;
    onToc(
      tocItems.map((sec) => ({
        id: sec.id,
        heading: sec.heading ?? '',
        accent: sec.theme.accent,
      })),
    );
  }, [onToc, tocItems.length, content]);

  return (
    <div className="rich-md-shell">
      <div className="rich-md-controls">
        <div className="rich-md-controls-left">
          <span className="rich-md-pill">结构化渲染 · {tocItems.length} 小节</span>
        </div>
        <div className="rich-md-controls-right">
          {tocItems.length > 1 && (
            <button type="button" className="ghost-btn-sm" onClick={toggleAll}>
              {allCollapsed ? '展开全部' : '折叠次要小节'}
            </button>
          )}
          {tocItems.length > 2 && (
            <button
              type="button"
              className={`ghost-btn-sm ${showToc ? 'active' : ''}`}
              onClick={() => setShowToc((v) => !v)}
            >
              目录
            </button>
          )}
          <button
            type="button"
            className={`ghost-btn-sm ${showRaw ? 'active' : ''}`}
            onClick={() => setShowRaw((v) => !v)}
          >
            <Code2 size={13} />
            {showRaw ? '渲染视图' : '源码'}
          </button>
          <button type="button" className="ghost-btn-sm" onClick={handleCopyMarkdown}>
            {copiedAll ? <Check size={13} /> : <Copy size={13} />}
            {copiedAll ? '已复制' : '复制 MD'}
          </button>
        </div>
      </div>

      {showRaw ? (
        <pre className="raw-md-viewer">
          <code>{content}</code>
        </pre>
      ) : (
        <div className={`rich-md-layout ${showToc && tocItems.length > 2 ? 'with-toc' : ''}`}>
          <div className="rich-md-content">
            {sections.map((sec) => {
              const isCollapsed = !!collapsed[sec.id];
              const renderBody = () => (
                <ReactMarkdown
                  remarkPlugins={[remarkGfm, remarkMath]}
                  rehypePlugins={[rehypeKatex, rehypeHighlight]}
                  components={{
                    pre: ({ children }) => <>{children}</>,
                    code: ({ className, children, ...rest }) => {
                      const text = extractText(children);
                      const isBlock = Boolean(className) || text.includes('\n');
                      if (isBlock) {
                        return (
                          <InteractiveCodeBlock
                            className={className}
                            sectionHint={sec.heading ?? undefined}
                          >
                            {children}
                          </InteractiveCodeBlock>
                        );
                      }
                      const trimmed = text.trim();
                      // Make memory IDs clickable in inline code (e.g. mem_..., edge_..., UUIDs)
                      const looksLikeMemoryId =
                        onNavigateMemory &&
                        /^(mem_[a-zA-Z0-9_-]+|edge_[a-f0-9]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(
                          trimmed,
                        );
                      if (looksLikeMemoryId) {
                        return (
                          <button
                            type="button"
                            className="inline-mem-link"
                            onClick={() => onNavigateMemory?.(trimmed)}
                            title={`跳转到记忆 ${trimmed}`}
                          >
                            <GitBranch size={11} />
                            {trimmed}
                          </button>
                        );
                      }
                      return (
                        <code className="inline-code" {...rest}>
                          {children}
                        </code>
                      );
                    },
                    table: ({ children }) => (
                      <InteractiveTable onNavigateMemory={onNavigateMemory}>
                        {children}
                      </InteractiveTable>
                    ),
                    a: ({ href, children }) => (
                      <a href={href} target="_blank" rel="noopener noreferrer" className="rich-link">
                        {children}
                      </a>
                    ),
                  }}
                >
                  {sec.body}
                </ReactMarkdown>
              );

              if (sec.theme.isConclusion) {
                return (
                  <section key={sec.id} id={sec.id} className="md-conclusion-card">
                    <div className="md-conclusion-header">
                      {sec.theme.icon}
                      <span>{sec.heading}</span>
                    </div>
                    <div className="md-conclusion-body">{renderBody()}</div>
                  </section>
                );
              }

              if (!sec.heading) {
                return (
                  <div key={sec.id} className="md-free-section">
                    {renderBody()}
                  </div>
                );
              }

              return (
                <section
                  key={sec.id}
                  id={sec.id}
                  className={`md-section accent-${sec.theme.accent} ${isCollapsed ? 'collapsed' : ''}`}
                >
                  <button
                    type="button"
                    className="md-section-header"
                    onClick={() => toggleSection(sec.id)}
                  >
                    <div className="md-section-title">
                      <span className="md-section-chevron">
                        {isCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                      </span>
                      <span className={`md-section-icon accent-${sec.theme.accent}`}>
                        {sec.theme.icon}
                      </span>
                      <h2>{sec.heading}</h2>
                    </div>
                    <span className={`md-section-badge accent-${sec.theme.accent}`}>
                      {sec.theme.badge}
                    </span>
                  </button>
                  <div className={`md-section-collapse ${isCollapsed ? 'collapsed' : ''}`}>
                    <div className="md-section-collapse-inner">
                      <div className="md-section-body">{renderBody()}</div>
                    </div>
                  </div>
                </section>
              );
            })}
          </div>

          {showToc && !externalToc && tocItems.length > 2 && (
            <aside className="rich-md-toc">
              <div className="toc-title">文档目录</div>
              <nav>
                {tocItems.map((sec) => (
                  <a key={sec.id} href={`#${sec.id}`} className={`toc-link accent-${sec.theme.accent}`}>
                    <span className="toc-dot" />
                    <span>{sec.heading}</span>
                  </a>
                ))}
              </nav>
            </aside>
          )}
        </div>
      )}
    </div>
  );
};

// The article is the most expensive subtree on the page (markdown parse, KaTeX,
// highlighted code, interactive tables). Without memoisation every unrelated
// state change (SSE toast, list counters, loading flags) re-rendered it and made
// the page flicker. Props are value-stable, so a shallow compare is enough.
export const RichMarkdown = React.memo(RichMarkdownImpl);
