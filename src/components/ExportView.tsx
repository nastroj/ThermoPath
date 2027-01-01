import { useMemo, useState } from 'react';
import { AlertTriangle, ArrowLeft, CheckCircle2, ChevronDown, Copy, Download } from 'lucide-react';
import type {
  ComputedToolpath,
  MachineSettings,
  PartContour,
  ValidationResult,
} from '../types/cad';
import { generateDxfExport, generatePltExport, triggerTextDownload } from '../core/exporters';
import { getWorldHoles, getWorldPoints } from '../core/geometry';
import { isExportBlocked } from '../core/sheets';
import { SheetsPanel } from './SheetsPanel';

interface ExportViewProps {
  parts: PartContour[];
  toolpath: ComputedToolpath;
  settings: MachineSettings;
  validation: ValidationResult;
  onUpdateSettings: (patch: Partial<MachineSettings>) => void;
  onBackToWorkspace: () => void;
}

export function ExportView({
  parts,
  toolpath,
  settings,
  validation,
  onUpdateSettings,
  onBackToWorkspace,
}: ExportViewProps) {
  const [format, setFormat] = useState<'dxf' | 'plt'>('dxf');
  const [previewScope, setPreviewScope] = useState<'sheet' | 'path'>('sheet');
  const [copied, setCopied] = useState(false);

  const dxfContent = useMemo(
    () => (parts.length > 0 ? generateDxfExport(parts, toolpath, settings) : ''),
    [parts, toolpath, settings],
  );
  const pltContent = useMemo(
    () => (parts.length > 0 ? generatePltExport(parts, toolpath, settings) : ''),
    [parts, toolpath, settings],
  );

  const activeContent = format === 'dxf' ? dxfContent : pltContent;
  const lines = useMemo(() => activeContent.split('\n'), [activeContent]);
  const previewText = useMemo(() => lines.slice(0, 140).join('\n'), [lines]);
  const byteSize = useMemo(() => new Blob([activeContent]).size, [activeContent]);

  const refOutlines = useMemo(
    () =>
      parts.map((part) => ({
        id: part.id,
        order: part.order,
        center: { x: part.transform.x, y: part.transform.y },
        outer: getWorldPoints(part),
        holes: getWorldHoles(part),
      })),
    [parts],
  );

  const drawingBounds = useMemo(() => {
    let minX = previewScope === 'sheet' ? 0 : Infinity;
    let maxX = previewScope === 'sheet' ? settings.bedWidth : -Infinity;
    let minY = previewScope === 'sheet' ? 0 : Infinity;
    let maxY = previewScope === 'sheet' ? settings.bedHeight : -Infinity;

    for (const point of toolpath.polyline) {
      minX = Math.min(minX, point.x);
      maxX = Math.max(maxX, point.x);
      minY = Math.min(minY, point.y);
      maxY = Math.max(maxY, point.y);
    }
    if (settings.includeRefPartsInExport || previewScope === 'sheet') {
      for (const item of refOutlines) {
        for (const pt of item.outer) {
          minX = Math.min(minX, pt.x);
          maxX = Math.max(maxX, pt.x);
          minY = Math.min(minY, pt.y);
          maxY = Math.max(maxY, pt.y);
        }
      }
    }
    if (!Number.isFinite(minX)) {
      minX = 0;
      maxX = Math.max(100, settings.bedWidth);
      minY = 0;
      maxY = Math.max(100, settings.bedHeight);
    }
    const width = Math.max(1, maxX - minX);
    const height = Math.max(1, maxY - minY);
    const padding = Math.max(width, height) * 0.045;
    return { minX, maxY, width, height, padding };
  }, [
    previewScope,
    settings.bedWidth,
    settings.bedHeight,
    settings.includeRefPartsInExport,
    toolpath.polyline,
    refOutlines,
  ]);

  const toSvgPt = (point: { x: number; y: number }) => ({
    x: point.x - drawingBounds.minX + drawingBounds.padding,
    y: drawingBounds.maxY - point.y + drawingBounds.padding,
  });

  const handleDownloadDxf = () => {
    triggerTextDownload(dxfContent, 'thermopath_toolpath.dxf', 'application/dxf');
  };

  const handleDownloadPlt = () => {
    triggerTextDownload(pltContent, 'thermopath_toolpath.plt', 'application/vnd.hp-hpgl');
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(activeContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const formatTime = (sec: number) => {
    const r = Math.round(sec);
    const m = Math.floor(r / 60);
    const s = r % 60;
    return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
  };

  if (parts.length === 0) {
    return (
      <main className="flex-1 flex items-center justify-center bg-slate-50 p-8">
        <div className="text-center max-w-sm">
          <h1 className="text-base font-semibold text-slate-900">Nothing to export yet</h1>
          <p className="text-sm text-slate-500 mt-1.5">
            Import an SVG or DXF file in the Workspace or load a sample pack to generate DXF and PLT/HPGL output.
          </p>
          <button
            type="button"
            onClick={onBackToWorkspace}
            className="mt-4 min-h-[40px] sm:min-h-0 px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            Open Workspace
          </button>
        </div>
      </main>
    );
  }

  const exportBlocked = isExportBlocked(validation);

  return (
    <main className="flex-1 min-h-0 overflow-y-auto cad-scroll bg-slate-50">
      <div className="max-w-5xl mx-auto px-4 sm:px-8 py-5 sm:py-8 pb-[calc(1.5rem+env(safe-area-inset-bottom))] space-y-6">
        {/* Heading row */}
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-5">
          <div>
            <button
              type="button"
              onClick={onBackToWorkspace}
              className="inline-flex items-center gap-1.5 mb-3 h-8 px-2.5 -ml-0.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 hover:text-slate-900 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
              Back to Workspace
            </button>
            <h1 className="text-xl font-semibold tracking-tight text-slate-900">
              Export Continuous Toolpath
            </h1>
            <p className="text-sm text-slate-500 mt-1">
              Export DXF R12 (mm) and HPGL/PLT (40 units/mm) for your plotter workflow.
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={handleDownloadPlt}
              disabled={exportBlocked}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-100 disabled:bg-slate-100 disabled:text-slate-400 disabled:border-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Download .PLT
            </button>
            <button
              type="button"
              onClick={handleDownloadDxf}
              disabled={exportBlocked}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 disabled:text-slate-500 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Download .DXF
            </button>
          </div>
        </div>

        {/* Styrodur safety blocker */}
        {validation.outOfBoundsPartIds.length > 0 && <SheetsPanel parts={parts} settings={settings} />}

        {exportBlocked && (
          <div className="flex items-start gap-2.5 p-3.5 bg-red-50 border border-red-200 rounded-md text-xs text-red-800">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
            <div>
              <p className="font-semibold">Export blocked to protect Styrodur material</p>
              <p className="mt-0.5 text-red-700">
                {validation.overlappingPairs.length > 0
                  ? `${validation.overlappingPairs.length} overlapping part pair(s) detected. `
                  : ''}
                {validation.bridgeCrossings.length > 0
                  ? `${validation.bridgeCrossings.length} wire segment(s) still cross a part interior. `
                  : ''}
                {validation.cutPathClearanceIssues.length > 0
                  ? `${validation.cutPathClearanceIssues.length} cutting path pair(s) are less than 2 mm apart. `
                  : ''}
                {validation.unroutedTravelCount > 0
                  ? `${validation.unroutedTravelCount} transition(s) have no safe route. `
                  : ''}
                Return to the Workspace and run Optimize Path or separate overlapping locked parts.
              </p>
            </div>
          </div>
        )}

        {/* Summary figures row */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-4 sm:gap-6 py-2">
          <div>
            <div className="text-xs text-slate-500">
              {toolpath.holeCount > 0
                ? `Cut (${toolpath.holeCount} ${toolpath.holeCount === 1 ? 'hole' : 'holes'})`
                : 'Perimeter cut'}
            </div>
            <div className="text-xl font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
              {toolpath.cutLengthMm.toFixed(0)} <span className="text-xs font-normal text-slate-400">mm</span>
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Bridges & travel</div>
            <div className="text-xl font-mono font-semibold tabular-nums text-orange-700 mt-0.5">
              {(toolpath.bridgeLengthMm + toolpath.leadInLengthMm + toolpath.returnLengthMm).toFixed(0)}{' '}
              <span className="text-xs font-normal text-slate-400">mm</span>
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Total path</div>
            <div className="text-xl font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
              {toolpath.totalLengthMm.toFixed(0)} <span className="text-xs font-normal text-slate-400">mm</span>
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Corner entries</div>
            <div className="text-xl font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
              {toolpath.sharpEntryCount}/{toolpath.totalParts}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Est. cut time</div>
            <div className="text-xl font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
              {formatTime(toolpath.estimatedTimeSec)}
            </div>
          </div>
        </div>

        {/* Validation check strip */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 border-t border-b border-slate-200 py-4 text-xs">
          <div className="flex items-center gap-2">
            {validation.outOfBoundsPartIds.length === 0 ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
            )}
            <span className="text-slate-700">
              {validation.outOfBoundsPartIds.length === 0
                ? `All parts inside ${settings.bedWidth} × ${settings.bedHeight} mm bed`
                : `${validation.outOfBoundsPartIds.length} part(s) exceed bed boundary`}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {validation.overlappingPairs.length === 0 ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
            )}
            <span className="text-slate-700">
              {validation.overlappingPairs.length === 0
                ? 'Zero overlapping part contours'
                : `${validation.overlappingPairs.length} overlapping part pair(s)`}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {validation.bridgeCrossings.length === 0 &&
            validation.cutPathClearanceIssues.length === 0 &&
            validation.unroutedTravelCount === 0 &&
            validation.upperPartFirstViolations.length === 0 &&
            validation.topFinishViolations.length === 0 &&
            validation.verticalSlitViolations.length === 0 &&
            validation.uncompletedPartWirePassViolations.length === 0 ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
            )}
            <span className="text-slate-700">
              {validation.cutPathClearanceIssues.length > 0
                ? `${validation.cutPathClearanceIssues.length} cutting path pair(s) are too close`
                : validation.unroutedTravelCount > 0
                ? `${validation.unroutedTravelCount} transition(s) have no safe route`
                : validation.bridgeCrossings.length > 0
                ? `${validation.bridgeCrossings.length} bridge(s) cross another part`
                : validation.upperPartFirstViolations.length > 0
                ? `${validation.upperPartFirstViolations.length} upper-part-first violation(s)`
                : validation.topFinishViolations.length > 0
                ? `${validation.topFinishViolations.length} part(s) finish in lower half`
                : validation.verticalSlitViolations.length > 0
                ? `${validation.verticalSlitViolations.length} non-vertical hole slit(s)`
                : validation.uncompletedPartWirePassViolations.length > 0
                ? `${validation.uncompletedPartWirePassViolations.length} wire path(s) cross unfinished part interior`
                : toolpath.detourCount > 0
                ? `Valid top-down path (${toolpath.detourCount} safe ${toolpath.detourCount === 1 ? 'detour' : 'detours'})`
                : 'Valid top-down path, zero crossings'}
            </span>
          </div>
        </div>

        {/* Export options */}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-md">
            <button
              type="button"
              onClick={() => setFormat('dxf')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                format === 'dxf' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              DXF R12 Preview
            </button>
            <button
              type="button"
              onClick={() => setFormat('plt')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                format === 'plt' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              PLT / HPGL Preview
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-5 text-xs text-slate-700">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.includeBedBoundsInExport}
                onChange={(e) => onUpdateSettings({ includeBedBoundsInExport: e.target.checked })}
                className="accent-blue-700"
              />
              <span>Include bed outline ({format === 'dxf' ? 'layer BED_BOUNDS' : 'pen SP2'})</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.includeRefPartsInExport}
                onChange={(e) => onUpdateSettings({ includeRefPartsInExport: e.target.checked })}
                className="accent-blue-700"
              />
              <span>Include part outlines ({format === 'dxf' ? 'layer PARTS_REF' : 'pen SP3'})</span>
            </label>
          </div>
        </div>

        <section className="border border-slate-200 rounded-md bg-white overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-slate-100/70 border-b border-slate-200">
            <div>
              <h2 className="text-xs font-semibold text-slate-800">Drawn export preview</h2>
              <p className="text-[11px] text-slate-500">
                Visual check of exported geometry ({format === 'dxf' ? 'DXF R12 mm' : 'HPGL/PLT'})
              </p>
            </div>
            <div className="flex items-center gap-3">
              <div className="inline-flex items-center gap-0.5 p-0.5 bg-slate-200/80 rounded">
                <button
                  type="button"
                  onClick={() => setPreviewScope('sheet')}
                  className={`px-2 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                    previewScope === 'sheet'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Fit sheet
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewScope('path')}
                  className={`px-2 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                    previewScope === 'path'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Fit path
                </button>
              </div>
              <span className="text-xs font-mono tabular-nums text-slate-500 whitespace-nowrap">
                {toolpath.totalLengthMm.toFixed(0)} mm · {formatTime(toolpath.estimatedTimeSec)}
              </span>
            </div>
          </div>

          <div className="bg-slate-50/70 p-2 sm:p-3">
            <svg
              viewBox={`0 0 ${drawingBounds.width + drawingBounds.padding * 2} ${drawingBounds.height + drawingBounds.padding * 2}`}
              role="img"
              aria-label="Drawn export preview"
              className="block w-full h-60 sm:h-72 rounded border border-slate-200 bg-slate-100/70"
              preserveAspectRatio="xMidYMid meet"
            >
              {/* Plotter bed sheet surface */}
              {(() => {
                const topLeft = toSvgPt({ x: 0, y: settings.bedHeight });
                return (
                  <rect
                    x={topLeft.x}
                    y={topLeft.y}
                    width={settings.bedWidth}
                    height={settings.bedHeight}
                    fill="#ffffff"
                    stroke={settings.includeBedBoundsInExport ? '#0f766e' : '#cbd5e1'}
                    strokeWidth={settings.includeBedBoundsInExport ? 1.8 : 1}
                    strokeDasharray={settings.includeBedBoundsInExport ? '6 4' : undefined}
                    vectorEffect="non-scaling-stroke"
                  />
                );
              })()}

              {/* Optional reference part contours (PARTS_REF / SP3) */}
              {settings.includeRefPartsInExport &&
                refOutlines.map((item) => (
                  <g key={`ref-${item.id}`}>
                    {item.outer.length >= 2 && (
                      <polygon
                        points={item.outer
                          .map((pt) => {
                            const sp = toSvgPt(pt);
                            return `${sp.x},${sp.y}`;
                          })
                          .join(' ')}
                        fill="rgba(14, 116, 144, 0.04)"
                        stroke="#0284c7"
                        strokeWidth={1.1}
                        strokeDasharray="4 3"
                        vectorEffect="non-scaling-stroke"
                      />
                    )}
                    {item.holes.map((hole, hIdx) => (
                      <polygon
                        key={`ref-hole-${item.id}-${hIdx}`}
                        points={hole
                          .map((pt) => {
                            const sp = toSvgPt(pt);
                            return `${sp.x},${sp.y}`;
                          })
                          .join(' ')}
                        fill="none"
                        stroke="#0284c7"
                        strokeWidth={1}
                        strokeDasharray="3 3"
                        vectorEffect="non-scaling-stroke"
                      />
                    ))}
                  </g>
                ))}

              {/* Continuous cut & travel toolpath */}
              {toolpath.segments.map((segment, index) => {
                const svgPts = segment.points.map(toSvgPt);
                if (svgPts.length < 2) return null;
                const isTravel =
                  segment.kind === 'bridge' ||
                  segment.kind === 'lead_in' ||
                  segment.kind === 'return';
                const color =
                  segment.kind === 'return'
                    ? '#64748b'
                    : segment.kind === 'remnant_cut'
                      ? '#059669'
                      : isTravel
                        ? '#ea580c'
                        : segment.kind === 'slit'
                          ? '#b45309'
                          : segment.kind === 'loop'
                            ? '#0d9488'
                            : '#1d4ed8';
                const dash =
                  segment.kind === 'lead_in' || segment.kind === 'return'
                    ? '5 4'
                    : segment.kind === 'remnant_cut'
                      ? '7 4'
                      : segment.kind === 'slit'
                        ? '3 3'
                        : segment.detoured
                          ? '5 3'
                          : undefined;
                return (
                  <polyline
                    key={`${segment.kind}-${index}`}
                    points={svgPts.map((pt) => `${pt.x},${pt.y}`).join(' ')}
                    fill="none"
                    stroke={color}
                    strokeWidth={segment.kind === 'perimeter' ? 1.8 : 1.5}
                    strokeDasharray={dash}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                );
              })}

              {/* Wire start point marker */}
              {(() => {
                const sp = toSvgPt(toolpath.startPoint);
                const r = Math.max(drawingBounds.width, drawingBounds.height) * 0.009;
                return (
                  <circle
                    cx={sp.x}
                    cy={sp.y}
                    r={r}
                    fill="#ea580c"
                    stroke="#ffffff"
                    strokeWidth={1.5}
                    vectorEffect="non-scaling-stroke"
                  />
                );
              })()}

              {/* Cut order numbers */}
              {refOutlines.length <= 35 &&
                refOutlines.map((item) => {
                  const cp = toSvgPt(item.center);
                  const fontSize = Math.max(drawingBounds.width, drawingBounds.height) * 0.022;
                  return (
                    <text
                      key={`ord-${item.id}`}
                      x={cp.x}
                      y={cp.y}
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize={fontSize}
                      fontFamily='"IBM Plex Mono", monospace'
                      fontWeight={600}
                      fill="#1e293b"
                      stroke="#ffffff"
                      strokeWidth={fontSize * 0.25}
                      paintOrder="stroke"
                    >
                      {item.order + 1}
                    </text>
                  );
                })}
            </svg>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-4 py-2 border-t border-slate-200 bg-white text-[11px] text-slate-600">
            <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-0.5 bg-blue-700 inline-block" aria-hidden="true" />
                Cut contour
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-0.5 bg-orange-600 inline-block" aria-hidden="true" />
                Bridge / Lead-in
              </span>
              {toolpath.holeCount > 0 && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-0.5 border-t border-dashed border-amber-700 inline-block" aria-hidden="true" />
                  Hole slit
                </span>
              )}
              {settings.cornerLoopMode !== 'none' && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-0.5 bg-teal-600 inline-block" aria-hidden="true" />
                  Corner loop
                </span>
              )}
              {toolpath.remnantCutLengthMm > 0 && (
                <span className="inline-flex items-center gap-1.5 text-emerald-800">
                  <span className="w-3 h-0.5 border-t-2 border-dashed border-emerald-600 inline-block" aria-hidden="true" />
                  Remnant cut (last)
                </span>
              )}
              {settings.includeBedBoundsInExport && (
                <span className="inline-flex items-center gap-1.5 text-teal-800">
                  <span className="w-3 h-0.5 border-t border-dashed border-teal-700 inline-block" aria-hidden="true" />
                  Bed ({format === 'dxf' ? 'BED_BOUNDS' : 'SP2'})
                </span>
              )}
              {settings.includeRefPartsInExport && (
                <span className="inline-flex items-center gap-1.5 text-sky-800">
                  <span className="w-3 h-0.5 border-t border-dashed border-sky-600 inline-block" aria-hidden="true" />
                  Part ref ({format === 'dxf' ? 'PARTS_REF' : 'SP3'})
                </span>
              )}
            </div>
            <span className="font-mono text-[10px] text-slate-500 tabular-nums">
              Bed {settings.bedWidth} × {settings.bedHeight} mm
            </span>
          </div>
        </section>

        {/* Raw output stays available without dominating the export page. */}
        <details className="group border border-slate-200 rounded-md bg-white overflow-hidden">
          <summary className="cursor-pointer list-none px-4 py-3 text-xs font-semibold text-slate-700 min-h-[44px] flex items-center justify-between gap-2 hover:bg-slate-50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600">
            <span className="flex items-center flex-wrap gap-x-2">
              <span>Raw {format === 'dxf' ? 'DXF' : 'PLT / HPGL'} text</span>
              <span className="text-[11px] font-normal text-slate-500">
                {lines.length} lines · {(byteSize / 1024).toFixed(1)} KB
              </span>
            </span>
            <ChevronDown
              className="w-4 h-4 text-slate-500 shrink-0 transition-transform group-open:rotate-180"
              aria-hidden="true"
            />
          </summary>
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 bg-slate-100/70 border-b border-slate-200 text-xs text-slate-600">
            <span className="font-mono tabular-nums">
              {format === 'dxf' ? 'thermopath_toolpath.dxf' : 'thermopath_toolpath.plt'}
              <span className="mx-2 text-slate-300">·</span>
              {lines.length} lines
              <span className="mx-2 text-slate-300">·</span>
              {(byteSize / 1024).toFixed(1)} KB
              <span className="mx-2 text-slate-300">·</span>
              {toolpath.polyline.length} vertices
              {settings.kerfWidthMm > 0 && (
                <>
                  <span className="mx-2 text-slate-300">·</span>
                  Kerf +{ (settings.kerfWidthMm * 0.5).toFixed(2) } mm/side
                </>
              )}
              {settings.leadInRampMm > 0 && (
                <>
                  <span className="mx-2 text-slate-300">·</span>
                  Lead-in {settings.leadInRampMm} mm
                </>
              )}
            </span>
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 text-slate-700 hover:text-blue-700 font-medium"
            >
              <Copy className="w-3.5 h-3.5" />
              {copied ? 'Copied' : 'Copy all'}
            </button>
          </div>
          <pre className="p-4 text-[11px] leading-relaxed font-mono text-slate-700 overflow-x-auto max-h-[380px] cad-scroll">
            {previewText}
            {lines.length > 140 && `\n... (${lines.length - 140} more lines in download)`}
          </pre>
        </details>
      </div>
    </main>
  );
}
