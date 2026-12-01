// Lossless 2D-Grid Vector ASCII Diagram Engine (inspired by Goat / svgbob / Markdeep).
//
// Design invariant:
//   NEVER discard the author's 2D spatial layout or drop unbracketed annotations.
//   Every cell in the visual character grid is either:
//     1) a [Bracket Pill] rendered in-place as a crisp tinted SVG rounded card,
//     2) a +---+ / |...| / +---+ Box rendered in-place as an SVG card,
//     3) a structural connector (-, |, +, `, v, ^, <, >) rendered in-place as crisp SVG vector strokes/arrows, or
//     4) verbatim text rendered at its exact (row, col) visual coordinate.
//   Result: 100% lossless information fidelity and zero artificial line-node collisions.

export interface GridPill {
  id: string;
  label: string;
  row: number;
  colStart: number;
  colEnd: number;
  x: number;
  y: number;
  width: number;
  height: number;
  tone: 'primary' | 'cyan' | 'emerald' | 'amber' | 'rose' | 'violet';
}

export interface GridBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GridSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface GridArrow {
  points: string;
}

export interface GridTextRun {
  row: number;
  col: number;
  x: number;
  y: number;
  text: string;
  isMuted: boolean;
}

export interface VectorAsciiDiagram {
  width: number;
  height: number;
  pills: GridPill[];
  boxes: GridBox[];
  segments: GridSegment[];
  arrows: GridArrow[];
  textRuns: GridTextRun[];
}

export const CELL_W = 8.4;
export const CELL_H = 24;
const PAD_X = 20;
const PAD_Y = 18;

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
    if (/^[|v^+\-\s]+$/.test(stripped) && /[|v^]/.test(stripped)) connectors++;
  }
  return (bracketNodes >= 2 || boxBorders >= 4) && connectors >= 2;
}

/** Visual display column width (CJK / fullwidth = 2, ASCII = 1). */
export function charDisplayWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  ) {
    return 2;
  }
  return 1;
}

function expandVisualLine(line: string): string[] {
  const cells: string[] = [];
  for (const ch of line) {
    cells.push(ch);
    if (charDisplayWidth(ch) === 2) {
      cells.push('\0');
    }
  }
  return cells;
}

function visualColOfCharIndex(line: string, charIdx: number): number {
  let col = 0;
  for (let i = 0; i < charIdx && i < line.length; i++) {
    col += charDisplayWidth(line[i]);
  }
  return col;
}

function inferPillTone(label: string): GridPill['tone'] {
  const lower = label.toLowerCase();
  if (/error|fail|timeout|deadline|lock|conflict|contradict|block|reject|故障|超时|冲突|阻断|失败|拒绝/.test(lower)) {
    return 'rose';
  }
  if (/sqlite|postgres|db|store|wal|outbox|queue|cache|spool|journal|storage|表|库|存储|快照/.test(lower)) {
    return 'amber';
  }
  if (/sync|worker|watcher|sse|push|channel|async|trigger|heartbeat|推送|异步|触发|心跳/.test(lower)) {
    return 'emerald';
  }
  if (/auth|totp|otp|share|ttl|fence|gate|quota|policy|security|鉴权|分享|校验|配额/.test(lower)) {
    return 'violet';
  }
  if (/client|browser|spa|mcp|gateway|server|api|axum|http|rpc|客户端|浏览器|用户/.test(lower)) {
    return 'cyan';
  }
  return 'primary';
}

function isWordChar(ch: string): boolean {
  return /[a-zA-Z0-9_]/.test(ch) || charDisplayWidth(ch) === 2;
}

export function renderGridAsciiToVector(raw: string): VectorAsciiDiagram {
  const rawLines = raw.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  const grid: string[][] = rawLines.map(expandVisualLine);
  const numRows = grid.length;
  const numCols = Math.max(...grid.map((r) => r.length), 1);

  // Track cells already rendered as pills, boxes, or vector connectors
  const consumed: boolean[][] = Array.from({ length: numRows }, () =>
    Array.from({ length: numCols }, () => false),
  );
  const isPillCell: boolean[][] = Array.from({ length: numRows }, () =>
    Array.from({ length: numCols }, () => false),
  );

  const cellAt = (r: number, c: number): string => {
    if (r < 0 || r >= numRows || c < 0 || c >= grid[r].length) return ' ';
    return grid[r][c] ?? ' ';
  };

  const pills: GridPill[] = [];
  const boxes: GridBox[] = [];
  const segments: GridSegment[] = [];
  const arrows: GridArrow[] = [];
  const textRuns: GridTextRun[] = [];

  // Pass 1: Recognize [Bracket Pills] in-place at exact visual columns
  rawLines.forEach((line, r) => {
    const regex = /\[([^\[\]]+)\]/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(line)) !== null) {
      const label = match[1].trim();
      if (!label) continue;
      const colStart = visualColOfCharIndex(line, match.index);
      const colEnd = visualColOfCharIndex(line, match.index + match[0].length) - 1;
      const width = (colEnd - colStart + 1) * CELL_W;
      pills.push({
        id: `p_${pills.length}`,
        label,
        row: r,
        colStart,
        colEnd,
        x: PAD_X + colStart * CELL_W,
        y: PAD_Y + r * CELL_H + 1,
        width,
        height: CELL_H - 2,
        tone: inferPillTone(label),
      });
      for (let c = colStart; c <= colEnd && c < numCols; c++) {
        consumed[r][c] = true;
        isPillCell[r][c] = true;
      }
    }
  });

  // Pass 2: Recognize closed +---+ / |...| / +---+ ASCII boxes in-place
  for (let r = 0; r < numRows - 2; r++) {
    for (let c = 0; c < numCols - 3; c++) {
      if (consumed[r][c] || cellAt(r, c) !== '+') continue;
      let endC = c + 1;
      while (endC < numCols && cellAt(r, endC) === '-') endC++;
      if (endC - c < 4 || cellAt(r, endC) !== '+') continue;

      let endR = r + 1;
      while (endR < numRows && cellAt(endR, c) === '|' && cellAt(endR, endC) === '|') {
        endR++;
      }
      if (endR <= r + 1 || endR >= numRows) continue;
      if (cellAt(endR, c) !== '+' || cellAt(endR, endC) !== '+') continue;
      let bottomOk = true;
      for (let cc = c + 1; cc < endC; cc++) {
        if (cellAt(endR, cc) !== '-') {
          bottomOk = false;
          break;
        }
      }
      if (!bottomOk) continue;

      boxes.push({
        id: `b_${boxes.length}`,
        x: PAD_X + c * CELL_W + CELL_W / 2,
        y: PAD_Y + r * CELL_H + CELL_H / 2,
        width: (endC - c) * CELL_W,
        height: (endR - r) * CELL_H,
      });

      for (let cc = c; cc <= endC; cc++) {
        consumed[r][cc] = true;
        consumed[endR][cc] = true;
      }
      for (let rr = r; rr <= endR; rr++) {
        consumed[rr][c] = true;
        consumed[rr][endC] = true;
      }
    }
  }

  // Pass 3: Classify structural connector cells (strict rules so prose chars like 'v' in "version" or '-' in "one-shot" are NEVER touched!)
  const isConn: boolean[][] = Array.from({ length: numRows }, () =>
    Array.from({ length: numCols }, () => false),
  );

  const hasVert = (r: number, c: number) => {
    const ch = cellAt(r, c);
    return ch === '|' || ch === '+' || ch === '`' || ch === 'v' || ch === '^' || (r >= 0 && r < numRows && c >= 0 && c < numCols && isPillCell[r][c]);
  };

  for (let r = 0; r < numRows; r++) {
    for (let c = 0; c < numCols; c++) {
      if (consumed[r][c]) continue;
      const ch = cellAt(r, c);
      const l = cellAt(r, c - 1);
      const ri = cellAt(r, c + 1);
      const u = cellAt(r - 1, c);
      const d = cellAt(r + 1, c);

      if (ch === '-') {
        // Horizontal connector only if NOT a word hyphen (word-word) and touches connector/arrow/pill
        if (isWordChar(l) && isWordChar(ri)) continue;
        if (
          l === '-' || ri === '-' || l === '+' || ri === '+' || l === '`' ||
          ri === '>' || l === '<' ||
          (c > 0 && isPillCell[r][c - 1]) || (c + 1 < numCols && isPillCell[r][c + 1])
        ) {
          isConn[r][c] = true;
        }
      } else if (ch === '|') {
        if (hasVert(r - 1, c) || hasVert(r + 1, c)) {
          isConn[r][c] = true;
        }
      } else if (ch === '+') {
        // Junction '+' only if connected to a line (never "a + b" arithmetic in prose)
        if ((l === '-' || ri === '-') || (u === '|' || d === '|')) {
          isConn[r][c] = true;
        }
      } else if (ch === '`') {
        if (u === '|' && ri === '-') {
          isConn[r][c] = true;
        }
      } else if (ch === '>') {
        if (l === '-') {
          isConn[r][c] = true;
        }
      } else if (ch === '<') {
        if (ri === '-') {
          isConn[r][c] = true;
        }
      } else if (ch === 'v') {
        // Arrowhead 'v' ONLY when NOT part of a word and has vertical line above
        if (!isWordChar(l) && !isWordChar(ri) && (u === '|' || u === '+')) {
          isConn[r][c] = true;
        }
      } else if (ch === '^') {
        if (!isWordChar(l) && !isWordChar(ri) && (d === '|' || d === '+')) {
          isConn[r][c] = true;
        }
      }
    }
  }

  // Emit crisp SVG vector segments & arrowheads for every structural connector cell
  const connOrPill = (r: number, c: number) =>
    r >= 0 && r < numRows && c >= 0 && c < numCols && (isConn[r][c] || isPillCell[r][c]);

  for (let r = 0; r < numRows; r++) {
    for (let c = 0; c < numCols; c++) {
      if (!isConn[r][c]) continue;
      consumed[r][c] = true;
      const ch = cellAt(r, c);
      const x0 = PAD_X + c * CELL_W;
      const y0 = PAD_Y + r * CELL_H;
      const cx = x0 + CELL_W / 2;
      const cy = y0 + CELL_H / 2;
      const x1 = x0 + CELL_W;
      const y1 = y0 + CELL_H;

      if (ch === '-') {
        segments.push({ x1: x0, y1: cy, x2: x1, y2: cy });
      } else if (ch === '|') {
        segments.push({ x1: cx, y1: y0, x2: cx, y2: y1 });
      } else if (ch === '+') {
        if (connOrPill(r - 1, c)) segments.push({ x1: cx, y1: y0, x2: cx, y2: cy });
        if (connOrPill(r + 1, c)) segments.push({ x1: cx, y1: cy, x2: cx, y2: y1 });
        if (connOrPill(r, c - 1)) segments.push({ x1: x0, y1: cy, x2: cx, y2: cy });
        if (connOrPill(r, c + 1)) segments.push({ x1: cx, y1: cy, x2: x1, y2: cy });
      } else if (ch === '`') {
        segments.push({ x1: cx, y1: y0, x2: cx, y2: cy });
        segments.push({ x1: cx, y1: cy, x2: x1, y2: cy });
      } else if (ch === '>') {
        segments.push({ x1: x0, y1: cy, x2: cx + 1, y2: cy });
        arrows.push({
          points: `${x1 - 1},${cy} ${x0 + 1},${cy - 4.2} ${x0 + 1},${cy + 4.2}`,
        });
      } else if (ch === '<') {
        segments.push({ x1: cx - 1, y1: cy, x2: x1, y2: cy });
        arrows.push({
          points: `${x0 + 1},${cy} ${x1 - 1},${cy - 4.2} ${x1 - 1},${cy + 4.2}`,
        });
      } else if (ch === 'v') {
        segments.push({ x1: cx, y1: y0, x2: cx, y2: cy + 2 });
        arrows.push({
          points: `${cx},${y1 - 2} ${cx - 4.2},${cy - 1} ${cx + 4.2},${cy - 1}`,
        });
      } else if (ch === '^') {
        segments.push({ x1: cx, y1: cy - 2, x2: cx, y2: y1 });
        arrows.push({
          points: `${cx},${y0 + 2} ${cx - 4.2},${cy + 1} ${cx + 4.2},${cy + 1}`,
        });
      }
    }
  }

  // Merge collinear contiguous segments for cleaner SVG output
  const mergedSegments = mergeSegments(segments);

  // Pass 4: Preserve 100% of ALL remaining unconsumed characters verbatim at their exact (row, col)
  for (let r = 0; r < numRows; r++) {
    let c = 0;
    while (c < grid[r].length) {
      if (consumed[r][c] || grid[r][c] === ' ' || grid[r][c] === '\0') {
        c++;
        continue;
      }
      const startCol = c;
      let text = '';
      // Group contiguous unconsumed text (allowing single internal space between words)
      while (c < grid[r].length && !consumed[r][c]) {
        const ch = grid[r][c];
        if (ch === ' ') {
          // Break run on double-space gap so aligned columns keep exact column offsets
          if (c + 1 >= grid[r].length || grid[r][c + 1] === ' ' || consumed[r][c + 1]) {
            break;
          }
        }
        if (ch !== '\0') text += ch;
        c++;
      }
      const trimmed = text.trimEnd();
      if (trimmed.length > 0) {
        textRuns.push({
          row: r,
          col: startCol,
          x: PAD_X + startCol * CELL_W,
          y: PAD_Y + r * CELL_H + CELL_H * 0.68,
          text: trimmed,
          isMuted: /^[\w\-./:=,;()<>'"]+$/.test(trimmed) && trimmed.length <= 22,
        });
      }
    }
  }

  return {
    width: Math.max(360, Math.ceil(numCols * CELL_W + PAD_X * 2)),
    height: Math.max(100, Math.ceil(numRows * CELL_H + PAD_Y * 2)),
    pills,
    boxes,
    segments: mergedSegments,
    arrows,
    textRuns,
  };
}

function mergeSegments(segs: GridSegment[]): GridSegment[] {
  const horiz = segs.filter((s) => Math.abs(s.y1 - s.y2) < 0.01);
  const vert = segs.filter((s) => Math.abs(s.x1 - s.x2) < 0.01);
  const out: GridSegment[] = [];

  // Merge horizontal segments on same y
  horiz.sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1);
  for (const s of horiz) {
    const prev = out[out.length - 1];
    if (
      prev &&
      Math.abs(prev.y1 - prev.y2) < 0.01 &&
      Math.abs(prev.y1 - s.y1) < 0.01 &&
      Math.abs(prev.x2 - s.x1) < 0.5
    ) {
      prev.x2 = Math.max(prev.x2, s.x2);
    } else {
      out.push({ ...s });
    }
  }

  // Merge vertical segments on same x
  const vOut: GridSegment[] = [];
  vert.sort((a, b) => a.x1 - b.x1 || a.y1 - b.y1);
  for (const s of vert) {
    const prev = vOut[vOut.length - 1];
    if (
      prev &&
      Math.abs(prev.x1 - s.x1) < 0.01 &&
      Math.abs(prev.y2 - s.y1) < 0.5
    ) {
      prev.y2 = Math.max(prev.y2, s.y2);
    } else {
      vOut.push({ ...s });
    }
  }

  return [...out, ...vOut];
}
