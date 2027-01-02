import { useEffect, useRef } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Info,
  X,
} from 'lucide-react';
import type {
  ComputedToolpath,
  MachineSettings,
  OptimizationSummary,
  PartContour,
  Point2D,
  SegmentKind,
  ValidationResult,
} from '../types/cad';
import { computeRemnantMetrics } from '../core/geometry';

interface PathStatsModalProps {
  parts: PartContour[];
  settings: MachineSettings;
  toolpath: ComputedToolpath;
  validation: ValidationResult;
  lastSummary: OptimizationSummary | null;
  progressDistMm: number;
  currentPoint: Point2D;
  currentKind: SegmentKind | null;
  onClose: () => void;
}

const KIND_LABELS: Record<SegmentKind, { label: string; colorClass: string }> = {
  lead_in: { label: 'Lead-in', colorClass: 'text-orange-700' },
  perimeter: { label: 'Contour cut', colorClass: 'text-blue-700' },
  bridge: { label: 'Corner bridge', colorClass: 'text-orange-700' },
  slit: { label: 'Hole slit', colorClass: 'text-amber-700' },
  loop: { label: 'Corner loop', colorClass: 'text-teal-700' },
  remnant_cut: { label: 'Remnant cut', colorClass: 'text-emerald-700' },
  return: { label: 'Return', colorClass: 'text-slate-700' },
};

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0s';
  const rounded = Math.round(sec);
  const m = Math.floor(rounded / 60);
  const s = rounded % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

function countValidationIssues(validation: ValidationResult): number {
  return (
    validation.outOfBoundsPartIds.length +
    validation.overlappingPairs.length +
    validation.bridgeCrossings.length +
    validation.cutPathClearanceIssues.length +
    validation.upperPartFirstViolations.length +
    validation.topFinishViolations.length +
    validation.verticalSlitViolations.length +
    validation.uncompletedPartWirePassViolations.length +
    validation.unroutedTravelCount
  );
}

export function PathStatsModal({
  parts,
  settings,
  toolpath,
  validation,
  lastSummary,
  progressDistMm,
  currentPoint,
  currentKind,
  onClose,
}: PathStatsModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const prevFocusedRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    prevFocusedRef.current = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab') {
        const container = dialogRef.current;
        if (!container) return;
        const focusable = Array.from(
          container.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusable.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      prevFocusedRef.current?.focus();
    };
  }, []);

  const hasParts = parts.length > 0;
  const rem = computeRemnantMetrics(parts, settings);
  const remPct = (rem.remnantWidthMm / Math.max(1, settings.bedWidth)) * 100;
  const issueCount = countValidationIssues(validation);
  const nonCutMm = toolpath.leadInLengthMm + toolpath.bridgeLengthMm + toolpath.returnLengthMm;
  const remnantWarning = hasParts && !rem.meetsMinWidth && settings.minRemnantWidthMm > 0;
  const bridgeDeltaPct =
    lastSummary && lastSummary.beforeBridgeMm > 0.5
      ? ((lastSummary.afterBridgeMm - lastSummary.beforeBridgeMm) / lastSummary.beforeBridgeMm) * 100
      : null;
  const kindMeta = currentKind ? KIND_LABELS[currentKind] : null;
  const feedCmPerMin = Math.round(settings.feedRateMmPerSec * 6);
  const progressPct =
    toolpath.totalLengthMm > 0.1
      ? Math.min(100, Math.round((progressDistMm / toolpath.totalLengthMm) * 100))
      : 0;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="info-dialog-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-slate-900/40 backdrop-blur-[2px]"
    >
      <div className="w-full sm:max-w-3xl bg-white border-t sm:border border-slate-200 rounded-t-2xl sm:rounded-lg shadow-2xl flex flex-col max-h-[96dvh] sm:max-h-[86vh] pb-[env(safe-area-inset-bottom)] sm:pb-0">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-4 sm:px-6 py-3.5 border-b border-slate-200 shrink-0">
          <div className="flex items-start gap-2.5 min-w-0">
            <div
              className={`w-8 h-8 rounded-md border flex items-center justify-center shrink-0 mt-0.5 ${
                hasParts && !validation.isValid
                  ? 'bg-red-50 border-red-100'
                  : remnantWarning
                    ? 'bg-amber-50 border-amber-100'
                    : 'bg-blue-50 border-blue-100'
              }`}
            >
              {hasParts && !validation.isValid ? (
                <AlertTriangle className="w-4 h-4 text-red-700" aria-hidden="true" />
              ) : (
                <Info
                  className={`w-4 h-4 ${remnantWarning ? 'text-amber-700' : 'text-blue-700'}`}
                  aria-hidden="true"
                />
              )}
            </div>
            <div className="min-w-0">
              <h2
                id="info-dialog-title"
                className="text-sm font-semibold text-slate-900 leading-tight"
              >
                Info &amp; Status
              </h2>
              <p className="text-[11px] text-slate-500 tabular-nums mt-0.5 truncate">
                {hasParts ? (
                  <>
                    <span>
                      {parts.length} {parts.length === 1 ? 'part' : 'parts'}
                    </span>
                    <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
                    <span className="font-mono">
                      {settings.bedWidth}×{settings.bedHeight} mm
                    </span>
                    <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
                    <span className="font-mono">~{formatDuration(toolpath.estimatedTimeSec)}</span>
                  </>
                ) : (
                  <>
                    <span>Empty bed</span>
                    <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
                    <span className="font-mono">
                      {settings.bedWidth}×{settings.bedHeight} mm sheet
                    </span>
                  </>
                )}
              </p>
            </div>
          </div>

          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            aria-label="Close info"
            className="min-h-[36px] min-w-[36px] sm:min-h-[32px] sm:min-w-[32px] inline-flex items-center justify-center -mr-1 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto cad-scroll divide-y divide-slate-200">
          {/* Validation & Alerts Strip */}
          <section className="px-4 sm:px-6 py-3.5 space-y-2 text-xs">
            {!hasParts ? (
              <p className="text-slate-600 leading-relaxed">
                No parts are placed on the sheet yet. Import an SVG/DXF file or load a sample job to compute path lengths, remnant metrics, and validation checks.
              </p>
            ) : validation.isValid ? (
              <p className="flex items-center gap-2 text-emerald-700 font-medium">
                <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>
                  {toolpath.detourCount > 0
                    ? `Valid path · ${toolpath.detourCount} safe ${toolpath.detourCount === 1 ? 'detour' : 'detours'}`
                    : 'Valid path · zero crossings'}
                </span>
              </p>
            ) : (
              <div role="alert" aria-live="polite" className="text-red-700 space-y-1.5">
                <p className="font-semibold flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>
                    {issueCount} validation {issueCount === 1 ? 'issue' : 'issues'} detected
                  </span>
                </p>
                <div className="space-y-1 pl-6 text-[11px]">
                  {validation.outOfBoundsPartIds.length > 0 && (
                    <p>{validation.outOfBoundsPartIds.length} part(s) outside bed bounds</p>
                  )}
                  {validation.overlappingPairs.length > 0 && (
                    <p>{validation.overlappingPairs.length} overlapping or too-close pair(s)</p>
                  )}
                  {validation.bridgeCrossings.length > 0 && (
                    <p>{validation.bridgeCrossings.length} bridge(s) cross another part</p>
                  )}
                  {validation.cutPathClearanceIssues.length > 0 && (
                    <p>{validation.cutPathClearanceIssues.length} cut-path pair(s) are closer than 2 mm</p>
                  )}
                  {validation.upperPartFirstViolations.length > 0 && (
                    <p>{validation.upperPartFirstViolations.length} upper-part-first order violation(s)</p>
                  )}
                  {validation.topFinishViolations.length > 0 && (
                    <p>{validation.topFinishViolations.length} part(s) finish in lower half</p>
                  )}
                  {validation.verticalSlitViolations.length > 0 && (
                    <p>{validation.verticalSlitViolations.length} non-vertical hole slit(s)</p>
                  )}
                  {validation.uncompletedPartWirePassViolations.length > 0 && (
                    <p>
                      {validation.uncompletedPartWirePassViolations.length} wire path(s) cross unfinished part interior
                    </p>
                  )}
                  {validation.unroutedTravelCount > 0 && (
                    <p>{validation.unroutedTravelCount} transition(s) have no safe route</p>
                  )}
                </div>
              </div>
            )}

            {remnantWarning && (
              <p className="text-[11px] text-amber-700 font-medium flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Remnant below {settings.minRemnantWidthMm} mm minimum width</span>
              </p>
            )}
          </section>

          {/* 2-Column Stats Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-slate-200">
            {/* Left Column: Path Breakdown & Sheet Remnant */}
            <div className="divide-y divide-slate-200 min-w-0">
              <section className="p-4 sm:p-5 space-y-3">
                <h3 className="text-xs font-semibold text-slate-900">Path &amp; Travel</h3>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-[11px] tabular-nums">
                  <div>
                    <dt className="text-slate-500">Total length</dt>
                    <dd className="font-mono font-semibold text-slate-900">
                      {toolpath.totalLengthMm.toFixed(0)} mm
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Cut length</dt>
                    <dd className="font-mono font-medium text-blue-700">
                      {toolpath.cutLengthMm.toFixed(0)} mm
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Non-cut travel</dt>
                    <dd className="font-mono font-medium text-orange-700">
                      {nonCutMm.toFixed(0)} mm
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Estimated time</dt>
                    <dd className="font-mono font-medium text-slate-900">
                      ~{formatDuration(toolpath.estimatedTimeSec)}{' '}
                      <span className="text-slate-400 font-normal">({feedCmPerMin} cm/m)</span>
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Lead-in / Bridges</dt>
                    <dd className="font-mono text-slate-800">
                      {toolpath.leadInLengthMm.toFixed(0)} / {toolpath.bridgeLengthMm.toFixed(0)} mm
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Return / Remnant cut</dt>
                    <dd className="font-mono text-slate-800">
                      {toolpath.returnLengthMm.toFixed(0)} /{' '}
                      {toolpath.remnantCutLengthMm > 0
                        ? `${toolpath.remnantCutLengthMm.toFixed(0)} mm`
                        : 'Off'}
                    </dd>
                  </div>
                </dl>
              </section>

              <section className="p-4 sm:p-5 space-y-3">
                <h3 className="text-xs font-semibold text-slate-900">Sheet &amp; Remnant</h3>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-[11px] tabular-nums">
                  <div>
                    <dt className="text-slate-500">Bed size</dt>
                    <dd className="font-mono font-medium text-slate-900">
                      {settings.bedWidth} × {settings.bedHeight} mm
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Used strip</dt>
                    <dd className="font-mono font-medium text-slate-900">
                      {rem.usedStripWidthMm} × {Math.ceil(rem.usedMaxY)} mm
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Remnant ({rem.remnantSide})</dt>
                    <dd
                      className={`font-mono font-medium ${
                        rem.meetsMinWidth ? 'text-emerald-700' : 'text-amber-700'
                      }`}
                    >
                      {rem.remnantWidthMm} mm ({remPct.toFixed(0)}%)
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Min remnant target</dt>
                    <dd className="font-mono text-slate-800">
                      {settings.minRemnantWidthMm > 0 ? `${settings.minRemnantWidthMm} mm` : 'None'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Kerf compensation</dt>
                    <dd className="font-mono text-slate-800">
                      {settings.kerfWidthMm > 0 ? `${settings.kerfWidthMm} mm` : 'Off'}
                    </dd>
                  </div>
                </dl>
              </section>
            </div>

            {/* Right Column: Cut Quality & Live Wire */}
            <div className="divide-y divide-slate-200 min-w-0">
              <section className="p-4 sm:p-5 space-y-3">
                <h3 className="text-xs font-semibold text-slate-900">Cut Quality &amp; Stability</h3>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-[11px] tabular-nums">
                  <div>
                    <dt className="text-slate-500">Sharp entries</dt>
                    <dd
                      className={`font-mono font-medium ${
                        toolpath.totalParts > 0 && toolpath.sharpEntryCount === toolpath.totalParts
                          ? 'text-emerald-700'
                          : 'text-amber-700'
                      }`}
                    >
                      {toolpath.sharpEntryCount}/{toolpath.totalParts}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Internal holes</dt>
                    <dd className="font-mono font-medium text-slate-900">{toolpath.holeCount}</dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Safe detours</dt>
                    <dd
                      className={`font-mono font-medium ${
                        toolpath.detourCount > 0 ? 'text-amber-700' : 'text-slate-900'
                      }`}
                    >
                      {toolpath.detourCount}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Moment ΔX (avg / max)</dt>
                    <dd className="font-mono font-medium text-slate-900">
                      {toolpath.avgMomentArmXMm.toFixed(1)} / {toolpath.maxMomentArmXMm.toFixed(1)} mm
                    </dd>
                  </div>
                </dl>

                {lastSummary && (
                  <div className="pt-2.5 border-t border-slate-100 text-[11px] text-slate-600 tabular-nums space-y-1">
                    <div className="font-medium text-slate-700">Last optimization</div>
                    <div className="leading-relaxed">
                      Travel{' '}
                      <span className="font-mono">{lastSummary.beforeBridgeMm.toFixed(0)}</span>
                      {' → '}
                      <span className="font-mono font-medium text-slate-900">
                        {lastSummary.afterBridgeMm.toFixed(0)} mm
                      </span>
                      {bridgeDeltaPct !== null && (
                        <span
                          className={
                            bridgeDeltaPct <= 0 ? 'text-emerald-700 ml-1' : 'text-amber-700 ml-1'
                          }
                        >
                          ({bridgeDeltaPct > 0 ? '+' : ''}
                          {bridgeDeltaPct.toFixed(0)}%)
                        </span>
                      )}
                      <span className="text-slate-300 mx-1.5" aria-hidden="true">·</span>
                      <span className="font-mono">
                        {lastSummary.afterSharpCount}/{lastSummary.totalParts}
                      </span>{' '}
                      sharp
                      {lastSummary.beforeCrossings !== lastSummary.afterCrossings && (
                        <>
                          <span className="text-slate-300 mx-1.5" aria-hidden="true">·</span>
                          <span>
                            Crossings {lastSummary.beforeCrossings} → {lastSummary.afterCrossings}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </section>

              <section className="p-4 sm:p-5 space-y-3">
                <h3 className="text-xs font-semibold text-slate-900">Wire Simulation</h3>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-[11px] tabular-nums">
                  <div>
                    <dt className="text-slate-500">Wire position</dt>
                    <dd className="font-mono font-medium text-slate-900">
                      X {currentPoint.x.toFixed(1)} · Y {currentPoint.y.toFixed(1)} mm
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Active segment</dt>
                    <dd className={`font-medium ${kindMeta ? kindMeta.colorClass : 'text-slate-500'}`}>
                      {kindMeta ? kindMeta.label : 'Idle'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Progress</dt>
                    <dd className="font-mono text-slate-900">
                      {progressDistMm.toFixed(0)} / {toolpath.totalLengthMm.toFixed(0)} mm ({progressPct}%)
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Start → End</dt>
                    <dd className="font-mono text-slate-800 truncate">
                      ({toolpath.startPoint.x.toFixed(0)}, {toolpath.startPoint.y.toFixed(0)}) → (
                      {toolpath.endPoint.x.toFixed(0)}, {toolpath.endPoint.y.toFixed(0)})
                    </dd>
                  </div>
                </dl>
              </section>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-6 py-3 border-t border-slate-200 bg-slate-50/80 sm:rounded-b-lg shrink-0">
          <span className="text-[11px] text-slate-500">
            Live metrics update as parts or options change
          </span>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[38px] sm:min-h-0 px-4 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
