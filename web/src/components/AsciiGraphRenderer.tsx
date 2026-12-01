import React, { useMemo, useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  Maximize2,
  Minimize2,
  Network,
  RotateCcw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

interface ParsedNode {
  id: string;
  label: string;
  row: number;
  colStart: number;
  colEnd: number;
  colCenter: number;
  x: number;
  y: number;
  width: number;
  height: number;
  tone: 'primary' | 'cyan' | 'emerald' | 'amber' | 'rose' | 'violet';
}

interface ParsedEdge {
  id: string;
  from: string;
  to: string;
  bidirectional?: boolean;
  label?: string;
}

interface ParsedGraph {
  nodes: ParsedNode[];
  edges: ParsedEdge[];
  width: number;
  height: number;
}

export function isAsciiGraphText(content: string): boolean {
  const lines = content.split('\n').map((l) => l.trim()).filter(Boolean);
  let bracketNodes = 0;
  let boxBorders = 0;
  let connectors = 0;
  for (const line of lines) {
    if (/^\+-{3,}\+$/.test(line)) boxBorders++;
    const matches = line.match(/\[[^\[\]]+\]/g);
    if (matches) bracketNodes += matches.length;
    const stripped = line.replace(/\[[^\[\]]+\]/g, '');
    connectors += (stripped.match(/->|<-/g) || []).length;
    if (/^[|v^]+$/.test(stripped.trim())) connectors++;
  }
  return (bracketNodes >= 2 || boxBorders >= 4) && connectors >= 2;
}

function inferNodeTone(label: string, index: number): ParsedNode['tone'] {
  const lower = label.toLowerCase();
  if (/error|fail|timeout|deadline|lock|conflict|contradict|block|故障|超时|冲突|阻断/.test(lower)) {
    return 'rose';
  }
  if (/sqlite|db|store|wal|outbox|queue|cache|storage|表|库|存储/.test(lower)) {
    return 'amber';
  }
  if (/sync|worker|watcher|sse|push|channel|async|trigger|推送|异步|触发/.test(lower)) {
    return 'emerald';
  }
  if (/auth|totp|otp|share|ttl|fence|gate|security|鉴权|分享|校验/.test(lower)) {
    return 'violet';
  }
  if (/client|browser|spa|mcp|gateway|server|api|axum|客户端|浏览器/.test(lower)) {
    return 'cyan';
  }
  const palette: ParsedNode['tone'][] = ['primary', 'cyan', 'emerald', 'violet', 'amber'];
  return palette[index % palette.length];
}

function parseAsciiGraph(raw: string): ParsedGraph | null {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const rawNodes: Array<{
    id: string;
    label: string;
    row: number;
    colStart: number;
    colEnd: number;
    colCenter: number;
  }> = [];

  // 1) Extract [bracket] nodes with 2D positions
  lines.forEach((line, rowIdx) => {
    const regex = /\[([^\[\]]+)\]/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(line)) !== null) {
      const label = match[1].trim();
      if (!label) continue;
      const colStart = match.index;
      const colEnd = match.index + match[0].length - 1;
      rawNodes.push({
        id: `n_${rawNodes.length}`,
        label,
        row: rowIdx,
        colStart,
        colEnd,
        colCenter: (colStart + colEnd) / 2,
      });
    }
  });

  // 2) Extract +---+ box nodes if no bracket nodes were found
  if (rawNodes.length < 2) {
    for (let r = 0; r < lines.length - 2; r++) {
      const borderRegex = /\+-{3,}\+/g;
      let m: RegExpExecArray | null;
      while ((m = borderRegex.exec(lines[r])) !== null) {
        const colStart = m.index;
        const colEnd = m.index + m[0].length - 1;
        const labelLines: string[] = [];
        let endRow = r + 1;
        while (endRow < lines.length) {
          const slice = lines[endRow].slice(colStart, colEnd + 1);
          if (slice === m[0]) {
            break;
          }
          if (slice.startsWith('|') && slice.endsWith('|')) {
            labelLines.push(slice.slice(1, -1).trim());
          }
          endRow++;
        }
        if (endRow < lines.length && labelLines.length > 0) {
          rawNodes.push({
            id: `n_${rawNodes.length}`,
            label: labelLines.join(' '),
            row: Math.round((r + endRow) / 2),
            colStart,
            colEnd,
            colCenter: (colStart + colEnd) / 2,
          });
        }
      }
    }
  }

  if (rawNodes.length < 2) {
    return null;
  }

  const edges: ParsedEdge[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (from: string, to: string, label?: string, bidirectional?: boolean) => {
    if (from === to) return;
    const key = `${from}->${to}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ id: `e_${edges.length}`, from, to, label, bidirectional });
  };

  // 3) Horizontal edges on the same row
  const byRow = new Map<number, typeof rawNodes>();
  for (const n of rawNodes) {
    const arr = byRow.get(n.row) ?? [];
    arr.push(n);
    byRow.set(n.row, arr);
  }
  for (const [rowIdx, rowNodes] of byRow.entries()) {
    rowNodes.sort((a, b) => a.colStart - b.colStart);
    const line = lines[rowIdx] ?? '';
    for (let i = 0; i < rowNodes.length - 1; i++) {
      const left = rowNodes[i];
      const right = rowNodes[i + 1];
      const between = line.slice(left.colEnd + 1, right.colStart);
      const hasRightArrow = /-+>/.test(between);
      const hasLeftArrow = /<-+/.test(between);
      const cleanLabel = between.replace(/[-<>|+]+/g, ' ').trim() || undefined;
      if (hasRightArrow && hasLeftArrow) {
        addEdge(left.id, right.id, cleanLabel, true);
      } else if (hasRightArrow) {
        addEdge(left.id, right.id, cleanLabel);
      } else if (hasLeftArrow) {
        addEdge(right.id, left.id, cleanLabel);
      }
    }
  }

  // 4) Vertical / branched edges across rows
  const sortedRows = Array.from(byRow.keys()).sort((a, b) => a - b);
  for (let i = 0; i < rawNodes.length; i++) {
    const src = rawNodes[i];
    // Look downwards from any column inside [src.colStart, src.colEnd]
    const nextRowCandidates = rawNodes.filter((n) => n.row > src.row);
    if (nextRowCandidates.length === 0) continue;

    // Check if there is a vertical bar '|' directly under src
    let anchorCol: number | null = null;
    if (src.row + 1 < lines.length) {
      const belowLine = lines[src.row + 1] ?? '';
      for (let c = src.colStart; c <= Math.min(src.colEnd, belowLine.length - 1); c++) {
        if (belowLine[c] === '|' || belowLine[c] === 'v' || belowLine[c] === '+') {
          anchorCol = c;
          break;
        }
      }
    }
    if (anchorCol === null) continue;

    // Trace down column `anchorCol` through '|', '+', '`', 'v'
    for (let r = src.row + 1; r < lines.length; r++) {
      const line = lines[r] ?? '';
      const ch = line[anchorCol] ?? ' ';

      // Check if a target node sits at this row covering anchorCol
      const directTarget = (byRow.get(r) ?? []).find(
        (n) => anchorCol! >= n.colStart - 2 && anchorCol! <= n.colEnd + 2,
      );
      if (directTarget && directTarget.id !== src.id) {
        addEdge(src.id, directTarget.id);
        break;
      }

      // Check for branch off to the right: `+--> [Target]` or `\`--> [Target]`
      if (ch === '+' || ch === '`' || ch === '|' || ch === 'L') {
        const rightSeg = line.slice(anchorCol);
        const branchMatch = rightSeg.match(/^[+|`\\]-+>\s*\[([^\[\]]+)\]/);
        if (branchMatch) {
          const targetLabel = branchMatch[1].trim();
          const targetNode = (byRow.get(r) ?? []).find((n) => n.label === targetLabel);
          if (targetNode) {
            addEdge(src.id, targetNode.id);
          }
        }
        // Check for labeled branch: `+-- yes --> [Target]`
        const labeledMatch = rightSeg.match(/^[+|`\\]-+\s*([^-<>|[\]]+?)\s*-+>\s*\[([^\[\]]+)\]/);
        if (labeledMatch) {
          const edgeLabel = labeledMatch[1].trim();
          const targetLabel = labeledMatch[2].trim();
          const targetNode = (byRow.get(r) ?? []).find((n) => n.label === targetLabel);
          if (targetNode) {
            addEdge(src.id, targetNode.id, edgeLabel);
          }
        }
      }

      // Stop if vertical connector breaks and no node here
      if (!/[|v^+`\\]/.test(ch)) {
        // Also check if next row has a node aligned near anchorCol
        const nextRowNode = (byRow.get(r + 1) ?? []).find(
          (n) => anchorCol! >= n.colStart - 3 && anchorCol! <= n.colEnd + 3,
        );
        if (nextRowNode && nextRowNode.id !== src.id && /[v|+]/.test(lines[r]?.[anchorCol] ?? '')) {
          addEdge(src.id, nextRowNode.id);
        }
        break;
      }
    }
  }

  // Fallback: if a node has no edges yet, check for loose horizontal arrow on adjacent row
  if (edges.length === 0) {
    for (let i = 0; i < sortedRows.length - 1; i++) {
      const upper = byRow.get(sortedRows[i]) ?? [];
      const lower = byRow.get(sortedRows[i + 1]) ?? [];
      if (upper.length === 1 && lower.length >= 1) {
        for (const l of lower) addEdge(upper[0].id, l.id);
      }
    }
  }

  // 5) Compute clean SVG coordinates preserving the author's 2D spatial layout
  const rowIndexMap = new Map<number, number>();
  sortedRows.forEach((r, idx) => rowIndexMap.set(r, idx));

  const ROW_GAP = 104;
  const COL_SCALE = 11.5;
  const PAD_X = 36;
  const PAD_Y = 32;
  const NODE_H = 44;

  // Estimate width per node based on character display width (CJK = 1.8x)
  const calcNodeWidth = (label: string) => {
    let units = 0;
    for (const ch of label) {
      units += ch.charCodeAt(0) > 255 ? 1.85 : 1;
    }
    return Math.max(118, Math.min(280, Math.round(units * 8.2 + 34)));
  };

  const nodes: ParsedNode[] = rawNodes.map((n, idx) => {
    const w = calcNodeWidth(n.label);
    const layer = rowIndexMap.get(n.row) ?? 0;
    const x = PAD_X + Math.round(n.colCenter * COL_SCALE - w / 2);
    const y = PAD_Y + layer * ROW_GAP;
    return {
      ...n,
      x,
      y,
      width: w,
      height: NODE_H,
      tone: inferNodeTone(n.label, idx),
    };
  });

  // Resolve horizontal overlaps on each row cleanly
  for (const r of sortedRows) {
    const rowNodes = nodes.filter((n) => n.row === r).sort((a, b) => a.colStart - b.colStart);
    for (let i = 1; i < rowNodes.length; i++) {
      const prev = rowNodes[i - 1];
      const curr = rowNodes[i];
      const minX = prev.x + prev.width + 46;
      if (curr.x < minX) {
        curr.x = minX;
      }
    }
  }

  // Shift so minX >= PAD_X
  const minX = Math.min(...nodes.map((n) => n.x));
  if (minX < PAD_X) {
    const shift = PAD_X - minX;
    nodes.forEach((n) => {
      n.x += shift;
    });
  }

  const maxX = Math.max(...nodes.map((n) => n.x + n.width));
  const maxY = Math.max(...nodes.map((n) => n.y + n.height));

  return {
    nodes,
    edges,
    width: Math.max(460, maxX + PAD_X),
    height: Math.max(160, maxY + PAD_Y),
  };
}

function renderColorizedAscii(raw: string): React.ReactNode {
  return raw.split('\n').map((line, i) => {
    const parts: React.ReactNode[] = [];
    let cursor = 0;
    const tokenRegex = /(\[[^\[\]]+\]|<--+|--+>|<-|->|\+-{3,}\+|\||(?<=\s)[v^](?=\s|$))/g;
    let m: RegExpExecArray | null;
    while ((m = tokenRegex.exec(line)) !== null) {
      if (m.index > cursor) {
        parts.push(<span key={`${i}-t-${cursor}`}>{line.slice(cursor, m.index)}</span>);
      }
      const tok = m[0];
      if (tok.startsWith('[')) {
        parts.push(
          <span key={`${i}-n-${m.index}`} className="ascii-tok-node">
            {tok}
          </span>,
        );
      } else if (tok.includes('>') || tok.includes('<') || tok === 'v' || tok === '^') {
        parts.push(
          <span key={`${i}-a-${m.index}`} className="ascii-tok-arrow">
            {tok}
          </span>,
        );
      } else {
        parts.push(
          <span key={`${i}-c-${m.index}`} className="ascii-tok-connector">
            {tok}
          </span>,
        );
      }
      cursor = m.index + tok.length;
    }
    if (cursor < line.length) {
      parts.push(<span key={`${i}-e-${cursor}`}>{line.slice(cursor)}</span>);
    }
    return (
      <div key={i} className="ascii-line">
        {parts.length > 0 ? parts : ' '}
      </div>
    );
  });
}

export const AsciiGraphRenderer: React.FC<{ content: string; sectionHint?: string }> = ({
  content,
  sectionHint,
}) => {
  const parsed = useMemo(() => parseAsciiGraph(content), [content]);
  const [mode, setMode] = useState<'svg' | 'ascii'>(parsed ? 'svg' : 'ascii');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);

  const relatedSet = useMemo(() => {
    if (!parsed || !selectedId) return null;
    const set = new Set<string>([selectedId]);
    // Highlight immediate + transitive upstream & downstream chain
    let changed = true;
    while (changed) {
      changed = false;
      for (const e of parsed.edges) {
        if (set.has(e.from) && !set.has(e.to)) {
          set.add(e.to);
          changed = true;
        }
      }
    }
    changed = true;
    const up = new Set<string>([selectedId]);
    while (changed) {
      changed = false;
      for (const e of parsed.edges) {
        if (up.has(e.to) && !up.has(e.from)) {
          up.add(e.from);
          set.add(e.from);
          changed = true;
        }
      }
    }
    return set;
  }, [parsed, selectedId]);

  const selectedNode = parsed?.nodes.find((n) => n.id === selectedId) ?? null;
  const incomingNodes = useMemo(() => {
    if (!parsed || !selectedId) return [];
    return parsed.edges
      .filter((e) => e.to === selectedId)
      .map((e) => parsed.nodes.find((n) => n.id === e.from)?.label)
      .filter(Boolean) as string[];
  }, [parsed, selectedId]);
  const outgoingNodes = useMemo(() => {
    if (!parsed || !selectedId) return [];
    return parsed.edges
      .filter((e) => e.from === selectedId)
      .map((e) => parsed.nodes.find((n) => n.id === e.to)?.label)
      .filter(Boolean) as string[];
  }, [parsed, selectedId]);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const renderSvg = () => {
    if (!parsed) return null;
    const nodeMap = new Map(parsed.nodes.map((n) => [n.id, n]));
    return (
      <div className="ascii-svg-viewport">
        <svg
          width={parsed.width * zoom}
          height={parsed.height * zoom}
          viewBox={`0 0 ${parsed.width} ${parsed.height}`}
          className="ascii-svg-canvas"
          onClick={() => setSelectedId(null)}
        >
          <defs>
            <marker
              id="ascii-arrow"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
            </marker>
          </defs>

          {parsed.edges.map((edge) => {
            const from = nodeMap.get(edge.from);
            const to = nodeMap.get(edge.to);
            if (!from || !to) return null;

            const isHighlighted =
              !relatedSet || (relatedSet.has(edge.from) && relatedSet.has(edge.to));

            const sameRow = Math.abs(from.y - to.y) < 10;
            let pathD = '';
            let labelX = 0;
            let labelY = 0;

            if (sameRow) {
              const goingRight = to.x >= from.x;
              const x1 = goingRight ? from.x + from.width : from.x;
              const y1 = from.y + from.height / 2;
              const x2 = goingRight ? to.x - 4 : to.x + to.width + 4;
              const y2 = to.y + to.height / 2;
              pathD = `M ${x1} ${y1} L ${x2} ${y2}`;
              labelX = (x1 + x2) / 2;
              labelY = y1 - 8;
            } else {
              const x1 = from.x + from.width / 2;
              const y1 = from.y + from.height;
              const x2 = to.x + to.width / 2;
              const y2 = to.y - 4;
              const midY = (y1 + y2) / 2;
              pathD = `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
              labelX = (x1 + x2) / 2;
              labelY = midY - 4;
            }

            return (
              <g
                key={edge.id}
                className={`ascii-edge ${isHighlighted ? 'active' : 'dimmed'}`}
              >
                <path
                  d={pathD}
                  fill="none"
                  strokeWidth={selectedId && isHighlighted ? 2.4 : 1.8}
                  markerEnd="url(#ascii-arrow)"
                  markerStart={edge.bidirectional ? 'url(#ascii-arrow)' : undefined}
                />
                {edge.label && (
                  <text x={labelX} y={labelY} textAnchor="middle" className="ascii-edge-label">
                    {edge.label}
                  </text>
                )}
              </g>
            );
          })}

          {parsed.nodes.map((node) => {
            const isSelected = selectedId === node.id;
            const isDimmed = relatedSet !== null && !relatedSet.has(node.id);
            return (
              <g
                key={node.id}
                className={`ascii-node tone-${node.tone} ${isSelected ? 'selected' : ''} ${
                  isDimmed ? 'dimmed' : ''
                }`}
                transform={`translate(${node.x}, ${node.y})`}
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedId((prev) => (prev === node.id ? null : node.id));
                }}
              >
                <rect
                  width={node.width}
                  height={node.height}
                  rx={10}
                  ry={10}
                  className="ascii-node-rect"
                />
                <text
                  x={node.width / 2}
                  y={node.height / 2 + 1}
                  textAnchor="middle"
                  dominantBaseline="middle"
                  className="ascii-node-text"
                >
                  {node.label.length > 28 ? `${node.label.slice(0, 27)}…` : node.label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    );
  };

  const inner = (
    <div className={`ascii-card ${fullscreen ? 'is-fullscreen' : ''}`}>
      <div className="ascii-toolbar">
        <div className="ascii-toolbar-left">
          <span className="ascii-badge">
            <Network size={13} />
            {sectionHint ? `${sectionHint} · ASCII Graph` : 'Interactive ASCII Graph'}
          </span>
          {parsed && (
            <span className="ascii-meta">
              {parsed.nodes.length} nodes · {parsed.edges.length} edges
            </span>
          )}
        </div>
        <div className="ascii-toolbar-right">
          {parsed && (
            <div className="segmented-mini">
              <button
                type="button"
                className={mode === 'svg' ? 'active' : ''}
                onClick={() => setMode('svg')}
              >
                <Network size={13} />
                图形视图
              </button>
              <button
                type="button"
                className={mode === 'ascii' ? 'active' : ''}
                onClick={() => setMode('ascii')}
              >
                <Code2 size={13} />
                ASCII 源码
              </button>
            </div>
          )}
          {mode === 'svg' && parsed && (
            <>
              <button
                type="button"
                className="icon-btn-mini"
                title="缩小"
                onClick={() => setZoom((z) => Math.max(0.55, +(z - 0.15).toFixed(2)))}
              >
                <ZoomOut size={14} />
              </button>
              <button
                type="button"
                className="icon-btn-mini"
                title="重置缩放"
                onClick={() => {
                  setZoom(1);
                  setSelectedId(null);
                }}
              >
                <RotateCcw size={13} />
              </button>
              <button
                type="button"
                className="icon-btn-mini"
                title="放大"
                onClick={() => setZoom((z) => Math.min(2, +(z + 0.15).toFixed(2)))}
              >
                <ZoomIn size={14} />
              </button>
            </>
          )}
          <button type="button" className="icon-btn-mini" title="复制 ASCII" onClick={handleCopy}>
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </button>
          <button
            type="button"
            className="icon-btn-mini"
            title={fullscreen ? '退出全屏' : '全屏查看'}
            onClick={() => setFullscreen((v) => !v)}
          >
            {fullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        </div>
      </div>

      {mode === 'svg' && parsed ? (
        <>
          {renderSvg()}
          <div className="ascii-inspector">
            {selectedNode ? (
              <>
                <span className={`inspector-chip tone-${selectedNode.tone}`}>
                  节点：{selectedNode.label}
                </span>
                {incomingNodes.length > 0 && (
                  <span className="inspector-rel">
                    上游：{incomingNodes.join('、')}
                  </span>
                )}
                {outgoingNodes.length > 0 && (
                  <span className="inspector-rel">
                    下游：{outgoingNodes.join('、')}
                  </span>
                )}
              </>
            ) : (
              <span className="inspector-hint">
                点击任意节点可高亮完整上下游因果路径 · 支持缩放与切换原始 ASCII
              </span>
            )}
          </div>
        </>
      ) : (
        <pre className="ascii-raw-pre">
          <code>{renderColorizedAscii(content)}</code>
        </pre>
      )}
    </div>
  );

  if (fullscreen) {
    return (
      <div className="fullscreen-backdrop" onClick={() => setFullscreen(false)}>
        <div className="fullscreen-container" onClick={(e) => e.stopPropagation()}>
          {inner}
        </div>
      </div>
    );
  }

  return inner;
};
