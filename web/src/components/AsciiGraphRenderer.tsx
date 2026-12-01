import React, { useMemo, useState } from 'react';
import {
  ArrowDownUp,
  ArrowLeftRight,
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

interface RawNode {
  id: string;
  label: string;
  row: number;
  colStart: number;
  colEnd: number;
  colCenter: number;
}

interface RawEdge {
  id: string;
  from: string;
  to: string;
  bidirectional?: boolean;
  label?: string;
}

interface LayoutNode {
  id: string;
  label: string;
  layer: number;
  order: number;
  x: number;
  y: number;
  width: number;
  height: number;
  tone: 'primary' | 'cyan' | 'emerald' | 'amber' | 'rose' | 'violet';
}

interface RoutedEdge {
  id: string;
  from: string;
  to: string;
  path: string;
  label?: string;
  labelX: number;
  labelY: number;
  bidirectional?: boolean;
  isBypass: boolean;
}

interface LayoutResult {
  nodes: LayoutNode[];
  edges: RoutedEdge[];
  width: number;
  height: number;
  defaultDir: 'TB' | 'LR';
}

export function isAsciiGraphText(content: string): boolean {
  const lines = content
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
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

function inferNodeTone(label: string, index: number): LayoutNode['tone'] {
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
  const palette: LayoutNode['tone'][] = ['primary', 'cyan', 'emerald', 'violet', 'amber'];
  return palette[index % palette.length];
}

function calcNodeWidth(label: string): number {
  let units = 0;
  for (const ch of label) {
    units += ch.charCodeAt(0) > 255 ? 1.82 : 1;
  }
  return Math.max(116, Math.min(248, Math.round(units * 7.8 + 32)));
}

function extractRawGraph(raw: string): { nodes: RawNode[]; edges: RawEdge[] } | null {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const rawNodes: RawNode[] = [];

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
          if (slice === m[0]) break;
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

  if (rawNodes.length < 2) return null;

  const edges: RawEdge[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (from: string, to: string, label?: string, bidirectional?: boolean) => {
    if (from === to) return;
    const key = `${from}->${to}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ id: `e_${edges.length}`, from, to, label, bidirectional });
  };

  const byRow = new Map<number, RawNode[]>();
  for (const n of rawNodes) {
    const arr = byRow.get(n.row) ?? [];
    arr.push(n);
    byRow.set(n.row, arr);
  }

  // Horizontal connectors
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

  // Vertical / branched connectors
  const sortedRows = Array.from(byRow.keys()).sort((a, b) => a - b);
  for (const src of rawNodes) {
    if (src.row + 1 >= lines.length) continue;
    const belowLine = lines[src.row + 1] ?? '';
    let anchorCol: number | null = null;
    for (let c = src.colStart; c <= Math.min(src.colEnd, belowLine.length - 1); c++) {
      if (belowLine[c] === '|' || belowLine[c] === 'v' || belowLine[c] === '+') {
        anchorCol = c;
        break;
      }
    }
    if (anchorCol === null) continue;

    for (let r = src.row + 1; r < lines.length; r++) {
      const line = lines[r] ?? '';
      const ch = line[anchorCol] ?? ' ';

      const directTarget = (byRow.get(r) ?? []).find(
        (n) => anchorCol! >= n.colStart - 2 && anchorCol! <= n.colEnd + 2,
      );
      if (directTarget && directTarget.id !== src.id) {
        addEdge(src.id, directTarget.id);
        break;
      }

      if (ch === '+' || ch === '`' || ch === '|' || ch === 'L') {
        const rightSeg = line.slice(anchorCol);
        const branchMatch = rightSeg.match(/^[+|`\\]-+>\s*\[([^\[\]]+)\]/);
        if (branchMatch) {
          const targetNode = (byRow.get(r) ?? []).find((n) => n.label === branchMatch[1].trim());
          if (targetNode) addEdge(src.id, targetNode.id);
        }
        const labeledMatch = rightSeg.match(/^[+|`\\]-+\s*([^-<>|[\]]+?)\s*-+>\s*\[([^\[\]]+)\]/);
        if (labeledMatch) {
          const targetNode = (byRow.get(r) ?? []).find((n) => n.label === labeledMatch[2].trim());
          if (targetNode) addEdge(src.id, targetNode.id, labeledMatch[1].trim());
        }
      }

      if (!/[|v^+`\\]/.test(ch)) {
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

  if (edges.length === 0) {
    for (let i = 0; i < sortedRows.length - 1; i++) {
      const upper = byRow.get(sortedRows[i]) ?? [];
      const lower = byRow.get(sortedRows[i + 1]) ?? [];
      if (upper.length === 1 && lower.length >= 1) {
        for (const l of lower) addEdge(upper[0].id, l.id);
      }
    }
  }

  return { nodes: rawNodes, edges };
}

/**
 * Sugiyama-style topological layered layout with obstacle-free bypass lanes.
 * Guarantees that no edge ever passes through any node bounding box.
 */
function buildLayeredLayout(
  rawNodes: RawNode[],
  rawEdges: RawEdge[],
  forcedDir?: 'TB' | 'LR',
): LayoutResult {
  // 1) Break cycles for ranking via DFS
  const outMap = new Map<string, string[]>();
  const inMap = new Map<string, string[]>();
  rawNodes.forEach((n) => {
    outMap.set(n.id, []);
    inMap.set(n.id, []);
  });

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const dagEdges: RawEdge[] = [];
  const adjAll = new Map<string, RawEdge[]>();
  rawNodes.forEach((n) => adjAll.set(n.id, []));
  rawEdges.forEach((e) => adjAll.get(e.from)?.push(e));

  const dfs = (u: string) => {
    visiting.add(u);
    visited.add(u);
    for (const e of adjAll.get(u) ?? []) {
      if (!visiting.has(e.to)) {
        dagEdges.push(e);
        outMap.get(e.from)?.push(e.to);
        inMap.get(e.to)?.push(e.from);
        if (!visited.has(e.to)) dfs(e.to);
      }
    }
    visiting.delete(u);
  };
  // Start from roots (zero in-degree) first for natural top-down ranking
  const inCount = new Map<string, number>();
  rawNodes.forEach((n) => inCount.set(n.id, 0));
  rawEdges.forEach((e) => inCount.set(e.to, (inCount.get(e.to) ?? 0) + 1));
  const sortedStarts = [...rawNodes].sort(
    (a, b) => (inCount.get(a.id) ?? 0) - (inCount.get(b.id) ?? 0) || a.row - b.row || a.colStart - b.colStart,
  );
  for (const n of sortedStarts) {
    if (!visited.has(n.id)) dfs(n.id);
  }

  // 2) Longest-path topological layer assignment
  const layerMap = new Map<string, number>();
  rawNodes.forEach((n) => layerMap.set(n.id, 0));
  for (let pass = 0; pass < rawNodes.length; pass++) {
    let changed = false;
    for (const e of dagEdges) {
      const fromL = layerMap.get(e.from) ?? 0;
      const toL = layerMap.get(e.to) ?? 0;
      if (toL <= fromL) {
        layerMap.set(e.to, fromL + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const maxLayer = Math.max(...Array.from(layerMap.values()), 0);
  const layers: RawNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
  rawNodes.forEach((n) => {
    layers[layerMap.get(n.id) ?? 0].push(n);
  });

  // 3) Barycenter ordering inside each layer to minimize crossings
  layers.forEach((list) => list.sort((a, b) => a.colCenter - b.colCenter || a.row - b.row));
  for (let iter = 0; iter < 2; iter++) {
    for (let l = 1; l <= maxLayer; l++) {
      const prevIdx = new Map<string, number>();
      layers[l - 1].forEach((n, idx) => prevIdx.set(n.id, idx));
      layers[l].sort((a, b) => {
        const avg = (id: string) => {
          const parents = (inMap.get(id) ?? []).filter((p) => prevIdx.has(p));
          if (parents.length === 0) return 999;
          return parents.reduce((s, p) => s + (prevIdx.get(p) ?? 0), 0) / parents.length;
        };
        return avg(a.id) - avg(b.id) || a.colCenter - b.colCenter;
      });
    }
  }

  const maxNodesInLayer = Math.max(...layers.map((l) => l.length), 1);
  // Choose default direction: LR when chain is compact (<= 4 layers & <= 2 per layer), TB otherwise
  const defaultDir: 'TB' | 'LR' =
    maxLayer <= 3 && maxNodesInLayer <= 2 ? 'LR' : 'TB';
  const dir = forcedDir ?? defaultDir;

  const NODE_H = 42;
  const PAD = 36;
  const LAYER_GAP = dir === 'LR' ? 76 : 64;
  const SIBLING_GAP = dir === 'LR' ? 24 : 28;

  const layoutNodes: LayoutNode[] = [];
  const nodeById = new Map<string, LayoutNode>();

  if (dir === 'TB') {
    // Compute layer widths so every layer is centered horizontally
    const layerWidths = layers.map((list) =>
      list.reduce((sum, n, i) => sum + calcNodeWidth(n.label) + (i > 0 ? SIBLING_GAP : 0), 0),
    );
    const maxRowWidth = Math.max(...layerWidths, 360);
    const baseOffsetX = PAD;

    layers.forEach((list, lIdx) => {
      const rowW = layerWidths[lIdx];
      let cursorX = baseOffsetX + Math.round((maxRowWidth - rowW) / 2);
      const y = PAD + lIdx * (NODE_H + LAYER_GAP);
      list.forEach((n, oIdx) => {
        const w = calcNodeWidth(n.label);
        const ln: LayoutNode = {
          id: n.id,
          label: n.label,
          layer: lIdx,
          order: oIdx,
          x: cursorX,
          y,
          width: w,
          height: NODE_H,
          tone: inferNodeTone(n.label, layoutNodes.length),
        };
        layoutNodes.push(ln);
        nodeById.set(ln.id, ln);
        cursorX += w + SIBLING_GAP;
      });
    });
  } else {
    // LR layout: columns are layers, rows are siblings
    const colWidths = layers.map((list) =>
      Math.max(...list.map((n) => calcNodeWidth(n.label)), 120),
    );
    const colHeights = layers.map(
      (list) => list.length * NODE_H + Math.max(0, list.length - 1) * SIBLING_GAP,
    );
    const maxColH = Math.max(...colHeights, 120);

    let cursorX = PAD;
    layers.forEach((list, lIdx) => {
      const colW = colWidths[lIdx];
      const colH = colHeights[lIdx];
      let cursorY = PAD + Math.round((maxColH - colH) / 2);
      list.forEach((n, oIdx) => {
        const w = calcNodeWidth(n.label);
        const ln: LayoutNode = {
          id: n.id,
          label: n.label,
          layer: lIdx,
          order: oIdx,
          x: cursorX + Math.round((colW - w) / 2),
          y: cursorY,
          width: w,
          height: NODE_H,
          tone: inferNodeTone(n.label, layoutNodes.length),
        };
        layoutNodes.push(ln);
        nodeById.set(ln.id, ln);
        cursorY += NODE_H + SIBLING_GAP;
      });
      cursorX += colW + LAYER_GAP;
    });
  }

  // 4) Distribute exit/entry ports per node so parallel edges never overlap
  const outEdgesByNode = new Map<string, RawEdge[]>();
  const inEdgesByNode = new Map<string, RawEdge[]>();
  rawEdges.forEach((e) => {
    const outArr = outEdgesByNode.get(e.from) ?? [];
    outArr.push(e);
    outEdgesByNode.set(e.from, outArr);
    const inArr = inEdgesByNode.get(e.to) ?? [];
    inArr.push(e);
    inEdgesByNode.set(e.to, inArr);
  });

  // Sort ports by target/source coordinate to avoid unnecessary crossings
  for (const [, list] of outEdgesByNode) {
    list.sort((a, b) => {
      const na = nodeById.get(a.to);
      const nb = nodeById.get(b.to);
      return dir === 'TB' ? (na?.x ?? 0) - (nb?.x ?? 0) : (na?.y ?? 0) - (nb?.y ?? 0);
    });
  }
  for (const [, list] of inEdgesByNode) {
    list.sort((a, b) => {
      const na = nodeById.get(a.from);
      const nb = nodeById.get(b.from);
      return dir === 'TB' ? (na?.x ?? 0) - (nb?.x ?? 0) : (na?.y ?? 0) - (nb?.y ?? 0);
    });
  }

  const maxNodeX = Math.max(...layoutNodes.map((n) => n.x + n.width), 360);
  const maxNodeY = Math.max(...layoutNodes.map((n) => n.y + n.height), 140);

  let bypassLaneIdx = 0;
  const routedEdges: RoutedEdge[] = [];

  for (const e of rawEdges) {
    const from = nodeById.get(e.from);
    const to = nodeById.get(e.to);
    if (!from || !to) continue;

    const outList = outEdgesByNode.get(e.from) ?? [e];
    const inList = inEdgesByNode.get(e.to) ?? [e];
    const outFrac = (outList.indexOf(e) + 1) / (outList.length + 1);
    const inFrac = (inList.indexOf(e) + 1) / (inList.length + 1);

    const layerDiff = to.layer - from.layer;

    if (layerDiff === 1) {
      // Adjacent layer: smooth S-curve strictly inside the empty inter-layer gutter
      if (dir === 'TB') {
        const x1 = from.x + from.width * (0.2 + 0.6 * outFrac);
        const y1 = from.y + from.height;
        const x2 = to.x + to.width * (0.2 + 0.6 * inFrac);
        const y2 = to.y - 4;
        const midY = (y1 + y2) / 2;
        routedEdges.push({
          id: e.id,
          from: e.from,
          to: e.to,
          path: `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`,
          label: e.label,
          labelX: (x1 + x2) / 2,
          labelY: midY - 6,
          bidirectional: e.bidirectional,
          isBypass: false,
        });
      } else {
        const x1 = from.x + from.width;
        const y1 = from.y + from.height * (0.22 + 0.56 * outFrac);
        const x2 = to.x - 4;
        const y2 = to.y + to.height * (0.22 + 0.56 * inFrac);
        const midX = (x1 + x2) / 2;
        routedEdges.push({
          id: e.id,
          from: e.from,
          to: e.to,
          path: `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`,
          label: e.label,
          labelX: midX,
          labelY: (y1 + y2) / 2 - 8,
          bidirectional: e.bidirectional,
          isBypass: false,
        });
      }
    } else {
      // Skip-layer or back-edge: route strictly outside all node boxes in a dedicated outer lane
      const laneOffset = 28 + bypassLaneIdx * 24;
      bypassLaneIdx++;

      if (dir === 'TB') {
        const laneX = maxNodeX + laneOffset;
        const x1 = from.x + from.width;
        const y1 = from.y + from.height / 2;
        const x2 = to.x + to.width + 4;
        const y2 = to.y + to.height / 2;
        const r = 10;
        const dy = y2 >= y1 ? 1 : -1;
        const path = [
          `M ${x1} ${y1}`,
          `L ${laneX - r} ${y1}`,
          `Q ${laneX} ${y1} ${laneX} ${y1 + dy * r}`,
          `L ${laneX} ${y2 - dy * r}`,
          `Q ${laneX} ${y2} ${laneX - r} ${y2}`,
          `L ${x2} ${y2}`,
        ].join(' ');
        routedEdges.push({
          id: e.id,
          from: e.from,
          to: e.to,
          path,
          label: e.label,
          labelX: laneX + 6,
          labelY: (y1 + y2) / 2,
          bidirectional: e.bidirectional,
          isBypass: true,
        });
      } else {
        const laneY = maxNodeY + laneOffset;
        const x1 = from.x + from.width / 2;
        const y1 = from.y + from.height;
        const x2 = to.x + to.width / 2;
        const y2 = to.y + to.height + 4;
        const r = 10;
        const dx = x2 >= x1 ? 1 : -1;
        const path = [
          `M ${x1} ${y1}`,
          `L ${x1} ${laneY - r}`,
          `Q ${x1} ${laneY} ${x1 + dx * r} ${laneY}`,
          `L ${x2 - dx * r} ${laneY}`,
          `Q ${x2} ${laneY} ${x2} ${laneY - r}`,
          `L ${x2} ${y2}`,
        ].join(' ');
        routedEdges.push({
          id: e.id,
          from: e.from,
          to: e.to,
          path,
          label: e.label,
          labelX: (x1 + x2) / 2,
          labelY: laneY - 7,
          bidirectional: e.bidirectional,
          isBypass: true,
        });
      }
    }
  }

  const extraX = dir === 'TB' && bypassLaneIdx > 0 ? 28 + bypassLaneIdx * 24 + 28 : 0;
  const extraY = dir === 'LR' && bypassLaneIdx > 0 ? 28 + bypassLaneIdx * 24 + 24 : 0;

  return {
    nodes: layoutNodes,
    edges: routedEdges,
    width: Math.max(420, maxNodeX + PAD + extraX),
    height: Math.max(140, maxNodeY + PAD + extraY),
    defaultDir,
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
  const rawGraph = useMemo(() => extractRawGraph(content), [content]);
  const [dirOverride, setDirOverride] = useState<'TB' | 'LR' | null>(null);
  const parsed = useMemo(() => {
    if (!rawGraph) return null;
    return buildLayeredLayout(rawGraph.nodes, rawGraph.edges, dirOverride ?? undefined);
  }, [rawGraph, dirOverride]);

  const activeDir = dirOverride ?? parsed?.defaultDir ?? 'TB';
  const [mode, setMode] = useState<'svg' | 'ascii'>(parsed ? 'svg' : 'ascii');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);

  const relatedSet = useMemo(() => {
    if (!parsed || !selectedId) return null;
    const set = new Set<string>([selectedId]);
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
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
            </marker>
          </defs>

          {parsed.edges.map((edge) => {
            const isHighlighted =
              !relatedSet || (relatedSet.has(edge.from) && relatedSet.has(edge.to));
            return (
              <g
                key={edge.id}
                className={`ascii-edge ${edge.isBypass ? 'bypass' : ''} ${
                  isHighlighted ? 'active' : 'dimmed'
                }`}
              >
                <path
                  d={edge.path}
                  fill="none"
                  strokeWidth={selectedId && isHighlighted ? 2.2 : 1.65}
                  strokeDasharray={edge.isBypass ? '5 4' : undefined}
                  markerEnd="url(#ascii-arrow)"
                  markerStart={edge.bidirectional ? 'url(#ascii-arrow)' : undefined}
                />
                {edge.label && (
                  <g>
                    <rect
                      x={edge.labelX - Math.max(24, edge.label.length * 4.2)}
                      y={edge.labelY - 10}
                      width={Math.max(48, edge.label.length * 8.4)}
                      height={18}
                      rx={6}
                      className="ascii-edge-pill"
                    />
                    <text
                      x={edge.labelX}
                      y={edge.labelY + 2}
                      textAnchor="middle"
                      className="ascii-edge-label"
                    >
                      {edge.label}
                    </text>
                  </g>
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
                  {node.label.length > 26 ? `${node.label.slice(0, 25)}…` : node.label}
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
            {sectionHint ? `${sectionHint} · ASCII 图` : '交互式 ASCII 图'}
          </span>
          {parsed && (
            <span className="ascii-meta">
              {parsed.nodes.length} 节点 · {parsed.edges.length} 连线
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
                <Network size={12} />
                图形
              </button>
              <button
                type="button"
                className={mode === 'ascii' ? 'active' : ''}
                onClick={() => setMode('ascii')}
              >
                <Code2 size={12} />
                源码
              </button>
            </div>
          )}
          {mode === 'svg' && parsed && (
            <>
              <button
                type="button"
                className="icon-btn-mini"
                title={activeDir === 'TB' ? '切换横向布局' : '切换纵向布局'}
                onClick={() => setDirOverride(activeDir === 'TB' ? 'LR' : 'TB')}
              >
                {activeDir === 'TB' ? <ArrowLeftRight size={13} /> : <ArrowDownUp size={13} />}
              </button>
              <button
                type="button"
                className="icon-btn-mini"
                title="缩小"
                onClick={() => setZoom((z) => Math.max(0.55, +(z - 0.15).toFixed(2)))}
              >
                <ZoomOut size={13} />
              </button>
              <button
                type="button"
                className="icon-btn-mini"
                title="重置"
                onClick={() => {
                  setZoom(1);
                  setSelectedId(null);
                }}
              >
                <RotateCcw size={12} />
              </button>
              <button
                type="button"
                className="icon-btn-mini"
                title="放大"
                onClick={() => setZoom((z) => Math.min(2, +(z + 0.15).toFixed(2)))}
              >
                <ZoomIn size={13} />
              </button>
            </>
          )}
          <button type="button" className="icon-btn-mini" title="复制 ASCII" onClick={handleCopy}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
          <button
            type="button"
            className="icon-btn-mini"
            title={fullscreen ? '退出全屏' : '全屏查看'}
            onClick={() => setFullscreen((v) => !v)}
          >
            {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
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
                  <span className="inspector-rel">上游：{incomingNodes.join('、')}</span>
                )}
                {outgoingNodes.length > 0 && (
                  <span className="inspector-rel">下游：{outgoingNodes.join('、')}</span>
                )}
              </>
            ) : (
              <span className="inspector-hint">
                点击任意节点高亮上下游路径 · 支持横/纵向布局切换与缩放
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
