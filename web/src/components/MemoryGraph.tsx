import React, { useEffect, useMemo, useRef, useState } from 'react';
import { GitBranch, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import type { GraphEdge, GraphNode, MemoryGraphResponse } from '../types';
import { evolutionStatusLabel, unitTypeLabel } from '../labels';

interface PositionedNode extends GraphNode {
  x: number;
  y: number;
  w: number;
  h: number;
  column: number;
}

const NODE_W = 228;
const NODE_H = 74;

function layoutGraph(graph: MemoryGraphResponse): {
  nodes: PositionedNode[];
  edges: GraphEdge[];
  width: number;
  height: number;
} {
  const focus = graph.nodes.find((n) => n.is_focus) ?? graph.nodes[0];
  if (!focus) {
    return { nodes: [], edges: [], width: 520, height: 200 };
  }

  // Assign logical columns relative to focus (0):
  // - Outbound evolution targets (older memories that focus EVOLVES/replaces) -> left (-1, -2)
  // - Inbound evolution sources (newer memories that replace focus) -> right (+1, +2)
  // - Other semantic neighbors -> distributed cleanly around focus
  const colMap = new Map<string, number>();
  colMap.set(focus.edge_id, 0);

  const evolutionEdges = graph.edges.filter((e) => e.category === 'evolution');
  for (let pass = 0; pass < 4; pass++) {
    for (const e of evolutionEdges) {
      if (colMap.has(e.from_edge_id) && !colMap.has(e.to_edge_id)) {
        // from EVOLVES/replaces to => to is older (left)
        colMap.set(e.to_edge_id, (colMap.get(e.from_edge_id) ?? 0) - 1);
      } else if (colMap.has(e.to_edge_id) && !colMap.has(e.from_edge_id)) {
        // from is newer (right)
        colMap.set(e.from_edge_id, (colMap.get(e.to_edge_id) ?? 0) + 1);
      }
    }
  }

  let sideToggle = 1;
  for (const n of graph.nodes) {
    if (!colMap.has(n.edge_id)) {
      const inboundToFocus = graph.edges.some(
        (e) => e.from_edge_id === n.edge_id && e.to_edge_id === focus.edge_id,
      );
      const outboundFromFocus = graph.edges.some(
        (e) => e.from_edge_id === focus.edge_id && e.to_edge_id === n.edge_id,
      );
      if (inboundToFocus && !outboundFromFocus) {
        colMap.set(n.edge_id, 1);
      } else if (outboundFromFocus && !inboundToFocus) {
        colMap.set(n.edge_id, -1);
      } else {
        colMap.set(n.edge_id, sideToggle * Math.max(1, n.hop));
        sideToggle *= -1;
      }
    }
  }

  const columns = new Map<number, GraphNode[]>();
  for (const n of graph.nodes) {
    const col = colMap.get(n.edge_id) ?? 0;
    const arr = columns.get(col) ?? [];
    arr.push(n);
    columns.set(col, arr);
  }

  const sortedCols = Array.from(columns.keys()).sort((a, b) => a - b);
  const maxRows = Math.max(...Array.from(columns.values()).map((c) => c.length), 1);

  const COL_GAP = 300;
  const ROW_GAP = 112;
  const PAD_X = 44;
  const PAD_Y = 44;

  const totalHeight = Math.max(240, maxRows * ROW_GAP + PAD_Y * 2);
  const positioned: PositionedNode[] = [];

  sortedCols.forEach((col, colIdx) => {
    const list = columns.get(col) ?? [];
    list.sort((a, b) => Number(b.is_focus) - Number(a.is_focus) || a.edge_id.localeCompare(b.edge_id));
    const colHeight = (list.length - 1) * ROW_GAP + NODE_H;
    const startY = Math.max(PAD_Y, (totalHeight - colHeight) / 2);

    list.forEach((n, rowIdx) => {
      positioned.push({
        ...n,
        x: PAD_X + colIdx * COL_GAP,
        y: startY + rowIdx * ROW_GAP,
        w: NODE_W,
        h: NODE_H,
        column: col,
      });
    });
  });

  const width = Math.max(580, sortedCols.length * COL_GAP + PAD_X * 2 - 40);
  return {
    nodes: positioned,
    edges: graph.edges,
    width,
    height: totalHeight,
  };
}

const MemoryGraphImpl: React.FC<{
  graph: MemoryGraphResponse;
  depth?: number;
  onDepthChange?: (d: number) => void;
  onSelectMemory?: (id: string) => void;
  compact?: boolean;
}> = ({ graph, depth, onDepthChange, onSelectMemory, compact }) => {
  const [zoom, setZoom] = useState(1);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);

  const layout = useMemo(() => layoutGraph(graph), [graph]);
  const focusId = layout.nodes.find((n) => n.is_focus)?.edge_id ?? 'focus';
  const storageKey = `nmem_view_graph_pos_v1:${focusId}`;

  // Manual node placement: dragging a node pins it, and the layout is remembered
  // per focus memory so returning to a graph keeps the arrangement you made.
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      return raw ? (JSON.parse(raw) as Record<string, { x: number; y: number }>) : {};
    } catch {
      return {};
    }
  });
  const dragRef = useRef<{
    id: string;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    try {
      if (Object.keys(positions).length === 0) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, JSON.stringify(positions));
    } catch {
      // placement is a preference, never a hard requirement
    }
  }, [positions, storageKey]);

  const positioned = useMemo(
    () =>
      layout.nodes.map((node) => {
        const moved = positions[node.edge_id];
        return moved ? { ...node, x: moved.x, y: moved.y } : node;
      }),
    [layout.nodes, positions],
  );

  const nodeMap = useMemo(
    () => new Map(positioned.map((n) => [n.edge_id, n])),
    [positioned],
  );

  const activeNodeId = hoveredId ?? pinnedId;
  const activeRelations = useMemo(() => {
    if (!activeNodeId) return [];
    return layout.edges
      .filter((e) => e.from_edge_id === activeNodeId || e.to_edge_id === activeNodeId)
      .map((e) => {
        const otherId = e.from_edge_id === activeNodeId ? e.to_edge_id : e.from_edge_id;
        const other = layout.nodes.find((n) => n.edge_id === otherId);
        return {
          id: e.relationship_id,
          type: e.relation_type,
          category: e.category,
          direction: e.from_edge_id === activeNodeId ? 'out' : 'in',
          title: other?.title ?? otherId,
          at: other?.recorded_at_unix_ms ?? null,
        };
      });
  }, [activeNodeId, layout.edges, layout.nodes]);

  const connectedToHovered = useMemo(() => {
    if (!activeNodeId) return null;
    const set = new Set<string>([activeNodeId]);
    for (const e of layout.edges) {
      if (e.from_edge_id === activeNodeId) set.add(e.to_edge_id);
      if (e.to_edge_id === activeNodeId) set.add(e.from_edge_id);
    }
    return set;
  }, [activeNodeId, layout.edges]);

  if (graph.nodes.length <= 1 && graph.edges.length === 0) {
    return (
      <div className="graph-empty">
        <GitBranch size={18} />
        <span>当前记忆暂无关联关系（独立根记忆）</span>
      </div>
    );
  }

  return (
    <div className={`graph-card ${compact ? 'compact' : ''}`}>
      <div className="graph-toolbar" title="拖拽节点可调整布局（会记住）· 双击固定高亮 · Ctrl/⌘ + 滚轮缩放">
        <div className="graph-legend">
          <span className="legend-item">
            <i className="legend-dot cat-evolution" />
            演进 / 替代 (EVOLVES / replaces)
          </span>
          <span className="legend-item">
            <i className="legend-dot cat-confirmation" />
            印证 (confirms / supports)
          </span>
          <span className="legend-item">
            <i className="legend-dot cat-dispute" />
            冲突 (contradicts)
          </span>
          <span className="legend-item">
            <i className="legend-dot cat-semantic" />
            语义关联 (depends_on 等)
          </span>
        </div>
        <div className="graph-controls">
          {onDepthChange && depth !== undefined && (
            <div className="segmented-mini">
              {[1, 2, 3].map((d) => (
                <button
                  key={d}
                  type="button"
                  className={depth === d ? 'active' : ''}
                  onClick={() => onDepthChange(d)}
                >
                  {d} 跳
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className="icon-btn-mini"
            onClick={() => setZoom((z) => Math.max(0.6, +(z - 0.15).toFixed(2)))}
            title="缩小"
          >
            <ZoomOut size={14} />
          </button>
          <button
            type="button"
            className="icon-btn-mini"
            onClick={() => {
              setZoom(1);
              setPositions({});
            }}
            title="重置缩放与节点位置"
          >
            <RotateCcw size={13} />
          </button>
          <button
            type="button"
            className="icon-btn-mini"
            onClick={() => setZoom((z) => Math.min(1.8, +(z + 0.15).toFixed(2)))}
            title="放大"
          >
            <ZoomIn size={14} />
          </button>
        </div>
      </div>

      {activeNodeId && activeRelations.length > 0 && (
        <div className="graph-relations">
          <span className="graph-relations-head">
            {pinnedId === activeNodeId ? '已固定' : '关系'} · {activeRelations.length} 条
          </span>
          <div className="graph-relations-list">
            {activeRelations.slice(0, 4).map((rel) => (
              <span key={rel.id} className={`graph-relation-chip cat-${rel.category}`}>
                <b>{rel.direction === 'out' ? '→' : '←'}</b> {rel.type}
                <i>{rel.title.slice(0, 18)}</i>
              </span>
            ))}
          </div>
        </div>
      )}
      <div
        className="graph-viewport"
        onWheel={(event) => {
          if (!event.ctrlKey && !event.metaKey) return;
          event.preventDefault();
          setZoom((z) => Math.min(1.8, Math.max(0.6, +(z - Math.sign(event.deltaY) * 0.1).toFixed(2))));
        }}
      >
        <svg
          width={layout.width * zoom}
          height={layout.height * zoom}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className="rel-svg"
        >
          <defs>
            {(['evolution', 'confirmation', 'dispute', 'semantic'] as const).map((cat) => (
              <marker
                key={cat}
                id={`rel-arrow-${cat}`}
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="6.5"
                markerHeight="6.5"
                orient="auto"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" className={`rel-arrow-fill cat-${cat}`} />
              </marker>
            ))}
          </defs>

          {layout.edges.map((edge) => {
            const from = nodeMap.get(edge.from_edge_id);
            const to = nodeMap.get(edge.to_edge_id);
            if (!from || !to) return null;

            const isHighlighted =
              !connectedToHovered ||
              (connectedToHovered.has(edge.from_edge_id) &&
                connectedToHovered.has(edge.to_edge_id));

            const goingRight = to.x > from.x;
            const sameCol = Math.abs(to.x - from.x) < 10;

            let d = '';
            let labelX = 0;
            let labelY = 0;

            if (sameCol) {
              const goingDown = to.y > from.y;
              const x1 = from.x + from.w / 2;
              const y1 = goingDown ? from.y + from.h : from.y;
              const x2 = to.x + to.w / 2;
              const y2 = goingDown ? to.y - 5 : to.y + to.h + 5;
              const curveX = x1 + 42;
              d = `M ${x1} ${y1} Q ${curveX} ${(y1 + y2) / 2}, ${x2} ${y2}`;
              labelX = curveX - 8;
              labelY = (y1 + y2) / 2;
            } else {
              const x1 = goingRight ? from.x + from.w : from.x;
              const y1 = from.y + from.h / 2;
              const x2 = goingRight ? to.x - 5 : to.x + to.w + 5;
              const y2 = to.y + to.h / 2;
              const cx = (x1 + x2) / 2;
              d = `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`;
              labelX = cx;
              labelY = (y1 + y2) / 2 - 8;
            }

            const cat = ['evolution', 'confirmation', 'dispute', 'semantic'].includes(edge.category)
              ? edge.category
              : 'semantic';

            return (
              <g
                key={edge.relationship_id}
                className={`rel-edge cat-${cat} ${isHighlighted ? 'active' : 'dimmed'}`}
              >
                <path
                  d={d}
                  fill="none"
                  strokeWidth={isHighlighted ? 2.2 : 1.5}
                  strokeDasharray={cat === 'confirmation' ? '5 4' : undefined}
                  markerEnd={`url(#rel-arrow-${cat})`}
                />
                <rect
                  x={labelX - Math.max(30, edge.relation_type.length * 4.2)}
                  y={labelY - 10}
                  width={Math.max(60, edge.relation_type.length * 8.4)}
                  height={18}
                  rx={9}
                  className="rel-edge-pill"
                />
                <text
                  x={labelX}
                  y={labelY + 2}
                  textAnchor="middle"
                  className="rel-edge-text"
                >
                  {edge.relation_type}
                </text>
              </g>
            );
          })}

          {positioned.map((node) => {
            const isDimmed =
              connectedToHovered !== null && !connectedToHovered.has(node.edge_id);
            const titleTrim =
              node.title.length > 22 ? `${node.title.slice(0, 21)}…` : node.title;
            return (
              <g
                key={node.edge_id}
                transform={`translate(${node.x}, ${node.y})`}
                className={`rel-node ${node.is_focus ? 'is-focus' : ''} status-${node.evolution_status} ${
                  isDimmed ? 'dimmed' : ''
                }`}
                onMouseEnter={() => setHoveredId(node.edge_id)}
                onMouseLeave={() => setHoveredId(null)}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  (event.currentTarget as SVGGElement).setPointerCapture?.(event.pointerId);
                  dragRef.current = {
                    id: node.edge_id,
                    startX: event.clientX,
                    startY: event.clientY,
                    originX: node.x,
                    originY: node.y,
                    moved: false,
                  };
                }}
                onPointerMove={(event) => {
                  const drag = dragRef.current;
                  if (!drag || drag.id !== node.edge_id) return;
                  const dx = (event.clientX - drag.startX) / zoom;
                  const dy = (event.clientY - drag.startY) / zoom;
                  if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
                  if (!drag.moved) return;
                  setPositions((prev) => ({
                    ...prev,
                    [node.edge_id]: { x: drag.originX + dx, y: drag.originY + dy },
                  }));
                }}
                onPointerUp={() => {
                  const drag = dragRef.current;
                  dragRef.current = null;
                  if (drag && !drag.moved) onSelectMemory?.(node.edge_id);
                }}
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  setPinnedId((prev) => (prev === node.edge_id ? null : node.edge_id));
                }}
              >
                <rect width={node.w} height={node.h} rx={12} ry={12} className="rel-node-rect" />
                <text x={14} y={24} className="rel-node-meta">
                  {unitTypeLabel(node.unit_type)} · {evolutionStatusLabel(node.evolution_status)}
                  {node.is_focus ? ' · 当前' : ''}
                </text>
                <text x={14} y={46} className="rel-node-title">
                  {titleTrim}
                </text>
                <text x={14} y={63} className="rel-node-id">
                  {node.public_id.length > 28 ? `${node.public_id.slice(0, 27)}…` : node.public_id}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
};

export const MemoryGraph = React.memo(MemoryGraphImpl);
