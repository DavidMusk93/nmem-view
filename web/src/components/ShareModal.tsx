import React, { useEffect, useState } from 'react';
import { Check, Clock, Copy, Eye, Link2, Share2, Trash2, X } from 'lucide-react';
import { api } from '../api';
import { withBase } from '../base';
import type { ShareLinkItem } from '../types';

const TTL_PRESETS = [
  { label: '15 分钟', seconds: 900 },
  { label: '1 小时', seconds: 3600 },
  { label: '24 小时', seconds: 86400 },
  { label: '7 天', seconds: 7 * 86400 },
  { label: '30 天', seconds: 30 * 86400 },
];

function formatRemaining(expiresAtMs: number): string {
  const diff = Math.floor((expiresAtMs - Date.now()) / 1000);
  if (diff <= 0) return '已过期';
  if (diff < 3600) return `剩余 ${Math.ceil(diff / 60)} 分钟`;
  if (diff < 86400) return `剩余 ${(diff / 3600).toFixed(1)} 小时`;
  return `剩余 ${(diff / 86400).toFixed(1)} 天`;
}

export const ShareModal: React.FC<{
  memoryId: string;
  memoryTitle: string;
  onClose: () => void;
}> = ({ memoryId, memoryTitle, onClose }) => {
  const [ttlSeconds, setTtlSeconds] = useState(86400);
  const [customHours, setCustomHours] = useState('');
  const [label, setLabel] = useState('');
  const [maxViews, setMaxViews] = useState('');
  const [includeGraph, setIncludeGraph] = useState(true);
  const [shares, setShares] = useState<ShareLinkItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);

  const loadShares = async () => {
    try {
      const list = await api.listShares(memoryId);
      setShares(list);
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载分享列表失败');
    }
  };

  useEffect(() => {
    void loadShares();
  }, [memoryId]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const parsedCustom = Number(customHours);
      const effectiveTtl =
        customHours.trim() !== '' && Number.isFinite(parsedCustom) && parsedCustom > 0
          ? Math.round(parsedCustom * 3600)
          : ttlSeconds;
      const parsedMaxViews = maxViews.trim() !== '' ? Number(maxViews) : null;

      const created = await api.createShare(memoryId, {
        ttl_seconds: effectiveTtl,
        label: label.trim() || undefined,
        max_views: parsedMaxViews && parsedMaxViews > 0 ? parsedMaxViews : null,
        include_graph: includeGraph,
      });
      setShares((prev) => [created, ...prev]);
      setLabel('');
      setMaxViews('');
      setCustomHours('');
      const fullUrl = toAbsoluteUrl(created.url);
      await navigator.clipboard.writeText(fullUrl).catch(() => {});
      setCopiedToken(created.token);
      setTimeout(() => setCopiedToken(null), 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建分享链接失败');
    } finally {
      setLoading(false);
    }
  };

  const handleRevoke = async (token: string) => {
    try {
      await api.revokeShare(token);
      setShares((prev) =>
        prev.map((s) => (s.token === token ? { ...s, revoked: true, active: false } : s)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤销失败');
    }
  };

  const toAbsoluteUrl = (url: string) =>
    url.startsWith('http://') || url.startsWith('https://')
      ? url
      : `${window.location.origin}${withBase(url)}`;

  const handleCopy = async (item: ShareLinkItem) => {
    await navigator.clipboard.writeText(toAbsoluteUrl(item.url));
    setCopiedToken(item.token);
    setTimeout(() => setCopiedToken(null), 1800);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            <Share2 size={17} />
            <div>
              <h3>设定 TTL 分享记忆</h3>
              <p className="modal-sub">{memoryTitle}</p>
            </div>
          </div>
          <button type="button" className="icon-btn-mini" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <form className="share-form" onSubmit={handleCreate}>
          <div className="form-group">
            <label>有效期 (TTL)</label>
            <div className="preset-row">
              {TTL_PRESETS.map((p) => (
                <button
                  key={p.seconds}
                  type="button"
                  className={`preset-pill ${customHours === '' && ttlSeconds === p.seconds ? 'active' : ''}`}
                  onClick={() => {
                    setTtlSeconds(p.seconds);
                    setCustomHours('');
                  }}
                >
                  {p.label}
                </button>
              ))}
              <input
                type="number"
                min="0.1"
                step="0.5"
                placeholder="自定义小时"
                value={customHours}
                onChange={(e) => setCustomHours(e.target.value)}
                className="custom-ttl-input"
              />
            </div>
          </div>

          <div className="form-row-2">
            <div className="form-group">
              <label>备注标签（可选）</label>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="例如：给评审人查看"
              />
            </div>
            <div className="form-group">
              <label>最大访问次数（留空不限）</label>
              <input
                type="number"
                min="1"
                value={maxViews}
                onChange={(e) => setMaxViews(e.target.value)}
                placeholder="不限"
              />
            </div>
          </div>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={includeGraph}
              onChange={(e) => setIncludeGraph(e.target.checked)}
            />
            <span>分享页面同时展示单记忆关系图</span>
          </label>

          {error && <div className="inline-error">{error}</div>}

          <button type="submit" className="primary-btn" disabled={loading}>
            <Link2 size={15} />
            {loading ? '生成中...' : '生成并复制只读分享链接'}
          </button>
        </form>

        <div className="share-list-section">
          <h4>已创建的分享链接 ({shares.length})</h4>
          {shares.length === 0 ? (
            <p className="muted-empty">暂无分享记录</p>
          ) : (
            <div className="share-list">
              {shares.map((item) => (
                <div key={item.token} className={`share-row ${item.active ? '' : 'inactive'}`}>
                  <div className="share-row-info">
                    <div className="share-row-top">
                      <span className={`status-dot ${item.active ? 'active' : 'expired'}`} />
                      <strong>{item.label || '未命名分享'}</strong>
                      <span className="share-badge">
                        <Clock size={11} />
                        {item.revoked ? '已撤销' : formatRemaining(item.expires_at_unix_ms)}
                      </span>
                      <span className="share-badge">
                        <Eye size={11} />
                        {item.view_count}
                        {item.max_views ? ` / ${item.max_views}` : ''} 次
                      </span>
                    </div>
                    <code className="share-url-preview">{toAbsoluteUrl(item.url)}</code>
                  </div>
                  <div className="share-row-actions">
                    {item.active && (
                      <>
                        <button
                          type="button"
                          className="icon-btn-mini"
                          title="复制链接"
                          onClick={() => handleCopy(item)}
                        >
                          {copiedToken === item.token ? <Check size={14} /> : <Copy size={14} />}
                        </button>
                        <button
                          type="button"
                          className="icon-btn-mini danger"
                          title="立即撤销"
                          onClick={() => handleRevoke(item.token)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
