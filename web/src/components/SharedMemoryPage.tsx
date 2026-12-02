import React, { useEffect, useRef, useState } from 'react';
import { Check, Clock, Copy, Eye, GitBranch, Lock, ShieldAlert, Tag } from 'lucide-react';
import { api } from '../api';
import { copyText } from '../clipboard';
import type { PublicSharePayload } from '../types';
import { RichMarkdown, type TocEntry } from './RichMarkdown';
import { MemoryGraph } from './MemoryGraph';
import {
  evolutionStatusLabel,
  profileLabel,
  schemaTierLabel,
  unitTypeLabel,
} from '../labels';

function formatCountdown(seconds: number): string {
  if (seconds <= 0) return '已过期';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (d > 0) return `${d}天 ${h}小时`;
  if (h > 0) return `${h}小时 ${m}分`;
  return `${m}分 ${s}秒`;
}

export const SharedMemoryPage: React.FC<{ token: string }> = ({ token }) => {
  const [payload, setPayload] = useState<PublicSharePayload | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const progressRef = useRef<HTMLDivElement | null>(null);
  const [toc, setToc] = useState<TocEntry[]>([]);
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 1440);

  useEffect(() => {
    const onResize = () => setWide(window.innerWidth >= 1440);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Same reading-progress affordance as the main app (the share page scrolls the
  // document, not an inner pane).
  useEffect(() => {
    const paint = () => {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      const ratio = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
      if (progressRef.current) progressRef.current.style.transform = `scaleX(${ratio})`;
    };
    window.addEventListener('scroll', paint, { passive: true });
    paint();
    return () => window.removeEventListener('scroll', paint);
  }, [payload]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    api
      .publicShare(token)
      .then((res) => {
        if (!active) return;
        setPayload(res);
        setRemaining(res.share.remaining_seconds);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : '无法加载分享内容');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [token]);

  useEffect(() => {
    if (!payload) return;
    const timer = setInterval(() => {
      setRemaining((r) => Math.max(0, r - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [payload]);

  if (loading) {
    return (
      <div className="shared-page" aria-busy="true">
        <header className="shared-banner">
          <div className="shared-banner-left">
            <span className="brand-pill">nmem-view · 只读分享</span>
          </div>
        </header>
        <main className={`shared-main shared-main-enter ${wide && toc.length > 2 ? 'has-rail' : ''}`}>
          <div className="skel skel-title" />
          <div className="skel skel-meta" />
          <div className="skel skel-para" />
          <div className="skel skel-para short" />
          <div className="skel skel-block" />
        </main>
      </div>
    );
  }

  if (error || !payload) {
    return (
      <div className="shared-state error">
        <ShieldAlert size={36} />
        <h2>分享链接不可用</h2>
        <p>{error || '链接可能已过期、达到最大访问次数或已被撤销。'}</p>
      </div>
    );
  }

  const { memory, graph, share } = payload;

  return (
    <div className="shared-page">
      <div className="reading-progress" aria-hidden>
        <div className="reading-progress-bar" ref={progressRef} />
      </div>
      <header className="shared-banner">
        <div className="shared-banner-left">
          <span className="brand-pill">nmem-view · 只读分享</span>
          {share.label && <span className="shared-label">{share.label}</span>}
        </div>
        <div className="shared-banner-right">
          <span className="share-stat">
            <Clock size={13} />
            TTL 剩余：{formatCountdown(remaining)}
          </span>
          <span className="share-stat">
            <Eye size={13} />
            浏览 {share.view_count}
            {share.max_views ? ` / ${share.max_views}` : ''}
          </span>
          <span className="share-stat">
            <Lock size={13} />
            不可变快照
          </span>
        </div>
      </header>

      <main className={`shared-main shared-main-enter ${wide && toc.length > 2 ? 'has-rail' : ''}`}>
        <div className="detail-hero">
          <div className="detail-badges">
            <span className={`evo-pill status-${memory.summary.evolution.status}`}>
              {evolutionStatusLabel(memory.summary.evolution.status)}
            </span>
            <span className="unit-pill">{unitTypeLabel(memory.summary.unit_type)}</span>
            <span className="schema-pill">{schemaTierLabel(memory.summary.structure.schema_tier)}</span>
            {memory.summary.structure.profiles.map((p) => (
              <span key={p} className="profile-pill">
                {profileLabel(p)}
              </span>
            ))}
          </div>
          <h1>{memory.summary.title}</h1>
          <div className="detail-meta-row">
            <code>{memory.summary.public_id}</code>
            <span>摘要：{memory.canonical_digest.slice(0, 12)}</span>
          </div>
          {memory.summary.labels.length > 0 && (
            <div className="tag-row">
              {memory.summary.labels.map((tag) => (
                <span key={tag} className="tag-chip">
                  <Tag size={11} />
                  {tag}
                </span>
              ))}
            </div>
          )}
        </div>

        {graph && graph.nodes.length > 1 && (
          <section className="shared-graph-section">
            <div className="section-caption">
              <GitBranch size={15} />
              <span>单记忆关系图（只读预览）</span>
            </div>
            <MemoryGraph graph={graph} compact />
          </section>
        )}

        <RichMarkdown content={memory.content} externalToc={wide} onToc={setToc} />

        {wide && toc.length > 2 && (
          <aside className="detail-rail shared-rail">
            <nav className="rail-block rail-outline">
              <div className="rail-title">文档目录</div>
              {toc.map((item) => (
                <a
                  key={item.id}
                  href={`#${item.id}`}
                  className={`rail-link accent-${item.accent}`}
                  onClick={(event) => {
                    event.preventDefault();
                    const target = document.getElementById(item.id);
                    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    if (target) {
                      target.classList.add('section-flash');
                      window.setTimeout(() => target.classList.remove('section-flash'), 1400);
                    }
                  }}
                >
                  {item.heading}
                </a>
              ))}
            </nav>
          </aside>
        )}
      </main>

      <footer className="shared-footer">
        <span>只读快照 · 内容不可变 · TTL 剩余 {formatCountdown(remaining)}</span>
        <button
          type="button"
          className="ghost-btn-sm"
          onClick={async () => {
            const ok = await copyText(window.location.href);
            if (ok) {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1600);
            }
          }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? '已复制链接' : '复制分享链接'}
        </button>
      </footer>
    </div>
  );
};
