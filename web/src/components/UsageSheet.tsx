// "使用记录" sheet: today's numbers, recently opened memories and the last few
// actions. Purely local (see usage.ts) — a read-only viewer has no business
// reporting reading habits to a server.
import React from 'react';
import { Clock, Copy, Download, Eye, HardDrive, Search, Share2, Trash2, X } from 'lucide-react';
import type { ActionRecord, ActionKind, HeatCell, UsageStats, ViewRecord } from '../usage';

interface Props {
  stats: UsageStats;
  recent: ViewRecord[];
  actions: ActionRecord[];
  onOpen: (edgeId: string) => void;
  onClear: () => void;
  onClose: () => void;
  onExport: () => void;
  onClearActions: () => void;
  onClearRecent: () => void;
  heatmap: { cells: HeatCell[]; days: number };
  streak: number;
}

const actionMeta: Record<ActionKind, { label: string; icon: React.ReactNode }> = {
  open: { label: '打开记忆', icon: <Eye size={12} /> },
  search: { label: '搜索', icon: <Search size={12} /> },
  copy: { label: '复制 ID', icon: <Copy size={12} /> },
  share: { label: '创建分享', icon: <Share2 size={12} /> },
  palette: { label: '命令面板', icon: <Search size={12} /> },
  graph: { label: '切换关系图', icon: <Eye size={12} /> },
  'view-mode': { label: '切换视图', icon: <Eye size={12} /> },
  'export-svg': { label: '导出 SVG', icon: <HardDrive size={12} /> },
};

function ago(at: number): string {
  const diff = Math.max(0, Date.now() - at);
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

export const UsageSheet: React.FC<Props> = ({
  stats,
  recent,
  actions,
  onOpen,
  onClear,
  onClose,
  onExport,
  onClearActions,
  onClearRecent,
  heatmap,
  streak,
}) => (
  <div className="shortcut-backdrop" onClick={onClose}>
    <div className="usage-card" onClick={(event) => event.stopPropagation()} role="dialog" aria-modal>
      <header>
        <h3>使用记录</h3>
        <span className="usage-scope">仅存本机浏览器 · 不上传</span>
        <button type="button" className="icon-btn-mini" onClick={onClose} aria-label="关闭">
          <X size={14} />
        </button>
      </header>

      <div className="usage-stats">
        <div>
          <b>{stats.todayOpens}</b>
          <span>今日打开</span>
        </div>
        <div>
          <b>{stats.todaySearches}</b>
          <span>今日搜索</span>
        </div>
        <div>
          <b>{stats.totalOpens}</b>
          <span>累计打开</span>
        </div>
        <div>
          <b>{stats.topViewed[0]?.count ?? 0}</b>
          <span>单条最多</span>
        </div>
      </div>

      <section>
        <h4>
          阅读热力 · 近 12 周{streak > 0 ? ` · 连续 ${streak} 天` : ''}
        </h4>
        <div className="usage-heatmap" role="img" aria-label="每日打开次数热力图">
          {heatmap.cells.map((cell) => {
            const level = cell.count === 0 ? 0 : cell.count <= 1 ? 1 : cell.count <= 3 ? 2 : 3;
            return (
              <i
                key={cell.date}
                className={`heat l${level}`}
                title={`${cell.date} · ${cell.count} 次`}
              />
            );
          })}
        </div>
      </section>

      <section>
        <h4>最近访问</h4>
        {recent.length === 0 ? (
          <p className="usage-empty">还没有打开过记忆。</p>
        ) : (
          <ul className="usage-list">
            {recent.map((item) => (
              <li key={item.edgeId}>
                <button type="button" onClick={() => onOpen(item.edgeId)}>
                  <span className="usage-title">{item.title || item.publicId}</span>
                  <span className="usage-meta">
                    {item.count} 次 · {ago(item.last)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h4>最近动作</h4>
        {actions.length === 0 ? (
          <p className="usage-empty">暂无动作。</p>
        ) : (
          <ul className="usage-actions">
            {actions.map((action, index) => (
              <li key={`${action.at}-${index}`}>
                <span className={`usage-kind kind-${action.kind}`}>
                  {actionMeta[action.kind]?.icon}
                  {actionMeta[action.kind]?.label ?? action.kind}
                </span>
                {action.detail && <span className="usage-detail">{action.detail}</span>}
                <time>
                  <Clock size={11} /> {ago(action.at)}
                </time>
              </li>
            ))}
          </ul>
        )}
      </section>

      <footer>
        <button type="button" className="ghost-btn-sm" onClick={onExport}>
          <Download size={12} />
          导出 JSON
        </button>
        <button type="button" className="ghost-btn-sm" onClick={onClearActions}>
          <Trash2 size={12} />
          清空动作
        </button>
        <button type="button" className="ghost-btn-sm" onClick={onClearRecent}>
          <Trash2 size={12} />
          清空最近访问
        </button>
        <button type="button" className="ghost-btn-sm danger" onClick={onClear}>
          <Trash2 size={12} />
          全部清空
        </button>
      </footer>
    </div>
  </div>
);
