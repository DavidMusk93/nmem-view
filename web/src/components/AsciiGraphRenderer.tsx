import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  Maximize2,
  Download,
  Minimize2,
  Network,
  RotateCcw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { isAsciiGraphText, renderGridAsciiToVector } from './asciiGraphParser';

export { isAsciiGraphText };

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
  const diagram = useMemo(() => renderGridAsciiToVector(content), [content]);
  const [mode, setMode] = useState<'svg' | 'ascii'>('svg');
  const [selectedPillId, setSelectedPillId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);

  const selectedPill = diagram.pills.find((p) => p.id === selectedPillId) ?? null;

  const handleCopy = async () => {
    await navigator.clipboard.writeText(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  // Export the rendered vector diagram as a standalone SVG file.
  const exportSvg = () => {
    const svg = svgRef.current;
    if (!svg) return;
    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('width', String(diagram.width));
    clone.setAttribute('height', String(diagram.height));
    const blob = new Blob([`<?xml version="1.0" encoding="UTF-8"?>\n${clone.outerHTML}`], {
      type: 'image/svg+xml;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `nmem-view-diagram-${Date.now()}.svg`;
    link.click();
    URL.revokeObjectURL(url);
  };

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFullscreen(false);
      if (event.key === '+' || event.key === '=') setZoom((z) => Math.min(2.5, +(z + 0.15).toFixed(2)));
      if (event.key === '-') setZoom((z) => Math.max(0.5, +(z - 0.15).toFixed(2)));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen]);

  const renderSvg = () => (
    <div className="ascii-svg-viewport">
      <svg
        ref={svgRef}
        width={diagram.width * zoom}
        height={diagram.height * zoom}
        viewBox={`0 0 ${diagram.width} ${diagram.height}`}
        className="ascii-svg-canvas"
        onClick={() => setSelectedPillId(null)}
        onDoubleClick={() => setFullscreen(true)}
        onWheel={(event) => {
          if (!event.ctrlKey && !event.metaKey) return;
          event.preventDefault();
          setZoom((z) => Math.min(2.5, Math.max(0.5, +(z - Math.sign(event.deltaY) * 0.12).toFixed(2))));
        }}
      >
        {/* Closed +---+ boxes */}
        {diagram.boxes.map((box) => (
          <rect
            key={box.id}
            x={box.x}
            y={box.y}
            width={box.width}
            height={box.height}
            rx={8}
            ry={8}
            className="ascii-grid-box"
          />
        ))}

        {/* Crisp merged vector connector lines */}
        <g className="ascii-grid-lines">
          {diagram.segments.map((seg, i) => (
            <line
              key={i}
              x1={seg.x1}
              y1={seg.y1}
              x2={seg.x2}
              y2={seg.y2}
              strokeWidth={1.6}
              strokeLinecap="round"
            />
          ))}
        </g>

        {/* Crisp geometric arrowheads */}
        <g className="ascii-grid-arrows">
          {diagram.arrows.map((a, i) => (
            <polygon key={i} points={a.points} />
          ))}
        </g>

        {/* Verbatim annotations, branch labels, and side notes (100% lossless!) */}
        <g className="ascii-grid-texts">
          {diagram.textRuns.map((t, i) => (
            <text
              key={i}
              x={t.x}
              y={t.y}
              className={`ascii-grid-text ${t.isMuted ? 'is-muted' : ''}`}
            >
              {t.text}
            </text>
          ))}
        </g>

        {/* In-place [Node] pills at exact grid coordinates */}
        {diagram.pills.map((pill) => {
          const isSelected = selectedPillId === pill.id;
          return (
            <g
              key={pill.id}
              className={`ascii-node tone-${pill.tone} ${isSelected ? 'selected' : ''}`}
              transform={`translate(${pill.x}, ${pill.y})`}
              onClick={(e) => {
                e.stopPropagation();
                setSelectedPillId((prev) => (prev === pill.id ? null : pill.id));
              }}
            >
              <rect
                width={pill.width}
                height={pill.height}
                rx={6}
                ry={6}
                className="ascii-node-rect"
              />
              <text
                x={pill.width / 2}
                y={pill.height / 2 + 0.5}
                textAnchor="middle"
                dominantBaseline="middle"
                className="ascii-pill-text"
              >
                {pill.label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );

  const inner = (
    <div className={`ascii-card ${fullscreen ? 'is-fullscreen' : ''}`}>
      <div className="ascii-toolbar">
        <div className="ascii-toolbar-left">
          <span className="ascii-badge">
            <Network size={13} />
            {sectionHint ? `${sectionHint} · 矢量图` : '矢量 ASCII 图'}
          </span>
          <span className="ascii-meta">
            {diagram.pills.length + diagram.boxes.length} 实体 · 无损还原
          </span>
        </div>
        <div className="ascii-toolbar-right">
          <div className="segmented-mini">
            <button
              type="button"
              className={mode === 'svg' ? 'active' : ''}
              onClick={() => setMode('svg')}
            >
              <Network size={12} />
              矢量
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
          {mode === 'svg' && (
            <>
              <button
                type="button"
                className="icon-btn-mini"
                title="缩小"
                onClick={() => setZoom((z) => Math.max(0.6, +(z - 0.15).toFixed(2)))}
              >
                <ZoomOut size={13} />
              </button>
              <button
                type="button"
                className="icon-btn-mini"
                title="重置缩放"
                onClick={() => {
                  setZoom(1);
                  setSelectedPillId(null);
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
          <button type="button" className="icon-btn-mini" title="导出 SVG" onClick={exportSvg}>
            <Download size={13} />
          </button>
          <button type="button" className="icon-btn-mini" title="复制原始 ASCII" onClick={handleCopy}>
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

      {mode === 'svg' ? (
        <>
          {renderSvg()}
          {selectedPill && (
            <div className="ascii-inspector">
              <span className={`inspector-chip tone-${selectedPill.tone}`}>
                {selectedPill.label}
              </span>
              <button
                type="button"
                className="ghost-btn-sm"
                onClick={() => void navigator.clipboard.writeText(selectedPill.label)}
              >
                复制节点文本
              </button>
            </div>
          )}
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
