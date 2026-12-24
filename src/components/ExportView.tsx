import { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Copy, Download } from 'lucide-react';
import type {
  ComputedToolpath,
  MachineSettings,
  PartContour,
  ValidationResult,
} from '../types/cad';
import { generateDxfExport, generatePltExport, triggerTextDownload } from '../core/exporters';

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
  const pathBounds = useMemo(() => {
    const points = toolpath.polyline;
    if (points.length === 0) return { minX: 0, maxY: 1, width: 1, height: 1, padding: 1 };
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const point of points) {
      minX = Math.min(minX, point.x);
      maxX = Math.max(maxX, point.x);
      minY = Math.min(minY, point.y);
      maxY = Math.max(maxY, point.y);
    }
    const width = Math.max(1, maxX - minX);
    const height = Math.max(1, maxY - minY);
    return { minX, maxY, width, height, padding: Math.max(width, height) * 0.05 };
  }, [toolpath.polyline]);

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
      <div className="flex-1 flex items-center justify-center bg-slate-50 p-8">
        <div className="text-center max-w-sm">
          <h1 className="text-base font-semibold text-slate-900">Nothing to export yet</h1>
          <p className="text-sm text-slate-500 mt-1.5">
            Import an SVG or DXF file in the Workspace or load a sample pack to generate DXF and PLT/HPGL output.
          </p>
          <button
            type="button"
            onClick={onBackToWorkspace}
            className="mt-4 px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md transition-colors"
          >
            Open Workspace
          </button>
        </div>
      </div>
    );
  }

  const exportBlocked = isExportBlocked(validation);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto cad-scroll bg-slate-50">
      <div className="max-w-5xl mx-auto px-4 sm:px-8 py-5 sm:py-8 space-y-6">
        {/* Heading row */}
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-5">
          <div>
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
                ? `${validation.topFinishViolations.length} part(s) finish >1.5 mm below top`
                : validation.verticalSlitViolations.length > 0
                ? `${validation.verticalSlitViolations.length} non-vertical hole slit(s)`
                : validation.uncompletedPartWirePassViolations.length > 0
                ? `${validation.uncompletedPartWirePassViolations.length} wire pass(es) under unfinished part(s)`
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
          <div className="flex items-center justify-between px-4 py-2 bg-slate-100/70 border-b border-slate-200">
            <div>
              <h2 className="text-xs font-semibold text-slate-800">Toolpath drawing</h2>
              <p className="text-[11px] text-slate-500">Preview of the continuous wire path</p>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-500">
              {toolpath.totalLengthMm.toFixed(0)} mm · {formatTime(toolpath.estimatedTimeSec)}
            </span>
          </div>
          <svg
            viewBox={`0 0 ${pathBounds.width + pathBounds.padding * 2} ${pathBounds.height + pathBounds.padding * 2}`}
            role="img"
            aria-label="Toolpath drawing preview"
            className="block w-full h-64 bg-slate-50"
            preserveAspectRatio="xMidYMid meet"
          >
            <rect
              x="0"
              y="0"
              width={pathBounds.width + pathBounds.padding * 2}
              height={pathBounds.height + pathBounds.padding * 2}
              fill="#ffffff"
              stroke="#cbd5e1"
              strokeWidth={Math.max(pathBounds.width, pathBounds.height) * 0.002}
            />
            {toolpath.segments.map((segment, index) => {
              const points = segment.points.map((point) =>
                `${point.x - pathBounds.minX + pathBounds.padding},${pathBounds.maxY - point.y + pathBounds.padding}`,
              );
              if (points.length < 2) return null;
              const color =
                segment.kind === 'bridge' || segment.kind === 'lead_in' || segment.kind === 'return'
                  ? '#ea580c'
                  : segment.kind === 'slit'
                    ? '#b45309'
                    : segment.kind === 'loop'
                      ? '#0d9488'
                      : '#1d4ed8';
              return (
                <polyline
                  key={`${segment.kind}-${index}`}
                  points={points.join(' ')}
                  fill="none"
                  stroke={color}
                  strokeWidth={Math.max(pathBounds.width, pathBounds.height) * 0.003}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              );
            })}
          </svg>
        </section>

        {/* Raw output stays available without dominating the export page. */}
        <details className="border border-slate-200 rounded-md bg-white overflow-hidden">
          <summary className="cursor-pointer list-none px-4 py-3 text-xs font-semibold text-slate-700 min-h-[44px] flex items-center">
            Raw {format === 'dxf' ? 'DXF' : 'PLT / HPGL'} text
            <span className="ml-2 text-[11px] font-normal text-slate-500">
              {lines.length} lines · {(byteSize / 1024).toFixed(1)} KB
            </span>
          </summary>
          <div className="flex items-center justify-between px-4 py-2 bg-slate-100/70 border-b border-slate-200 text-xs text-slate-600">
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
    </div>
  );
}
