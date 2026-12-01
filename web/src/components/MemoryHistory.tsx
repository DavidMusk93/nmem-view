// Timeline of how one memory relates to its history: what it evolved from,
// what replaced it, and whether later memories confirmed or disputed it.
// This is the primary reading aid for "what happened to this conclusion".
import { ArrowRight, CheckCircle2, GitBranch, HelpCircle, XCircle } from 'lucide-react';
import type { MemoryDetail, RelatedMemoryBrief } from '../types';

interface Props {
  detail: MemoryDetail;
  onNavigate: (id: string) => void;
}

const SUPERSEDING = ['replaces', 'supersedes', 'evolves'];

function category(relation: string): 'supersede' | 'confirm' | 'dispute' | 'semantic' {
  const rel = relation.toLowerCase();
  if (SUPERSEDING.includes(rel)) return 'supersede';
  if (rel === 'confirms' || rel === 'supports') return 'confirm';
  if (rel === 'contradicts' || rel === 'challenges') return 'dispute';
  return 'semantic';
}

function formatDate(ms: number | null | undefined): string {
  if (!ms) return '时间未知';
  return new Date(ms).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function TimelineRow({
  item,
  direction,
  onNavigate,
}: {
  item: RelatedMemoryBrief;
  direction: 'in' | 'out';
  onNavigate: (id: string) => void;
}) {
  const cat = category(item.relation_type);
  const Icon =
    cat === 'supersede' ? GitBranch : cat === 'confirm' ? CheckCircle2 : cat === 'dispute' ? XCircle : HelpCircle;
  return (
    <li className={`history-row cat-${cat}`}>
      <span className="history-marker" title={direction === 'in' ? '指向本记忆' : '本记忆指向'}>
        <Icon size={12} />
      </span>
      <button type="button" className="history-target" onClick={() => onNavigate(item.edge_id)}>
        <span className="history-relation">
          {direction === 'in' ? item.relation_type : item.relation_type}
          <ArrowRight size={10} />
        </span>
        <strong>{item.title || item.public_id}</strong>
        <time>{formatDate(item.recorded_at_unix_ms)}</time>
      </button>
    </li>
  );
}

export const MemoryHistory: React.FC<Props> = ({ detail, onNavigate }) => {
  const evolution = detail.summary.evolution;
  const inbound = detail.inbound_relations.filter((r) => r.edge_id !== detail.summary.edge_id);
  const outbound = detail.outbound_relations.filter((r) => r.edge_id !== detail.summary.edge_id);

  if (inbound.length === 0 && outbound.length === 0) {
    return (
      <section className="history-panel empty">
        <header>
          <GitBranch size={13} />
          <span>演进历史</span>
        </header>
        <p className="history-empty">这条记忆还没有被其他记忆引用、替代或确认。</p>
      </section>
    );
  }

  return (
    <section className="history-panel">
      <header>
        <GitBranch size={13} />
        <span>演进历史</span>
        <span className={`evo-pill status-${evolution.status}`}>{evolution.status}</span>
        <span className="history-stats">
          替代 {evolution.superseded_by.length} · 确认 {evolution.confirmed_by_count} · 存疑{' '}
          {evolution.disputed_by_count}
        </span>
      </header>

      {outbound.length > 0 && (
        <div className="history-group">
          <h4>本记忆引用的前序记忆</h4>
          <ol className="history-timeline">
            {outbound.map((r) => (
              <TimelineRow key={`out-${r.edge_id}-${r.relation_type}`} item={r} direction="out" onNavigate={onNavigate} />
            ))}
          </ol>
        </div>
      )}

      {inbound.length > 0 && (
        <div className="history-group">
          <h4>后续记忆（谁会受这条结论影响）</h4>
          <ol className="history-timeline">
            {inbound.map((r) => (
              <TimelineRow key={`in-${r.edge_id}-${r.relation_type}`} item={r} direction="in" onNavigate={onNavigate} />
            ))}
          </ol>
        </div>
      )}
    </section>
  );
};
