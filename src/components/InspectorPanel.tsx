import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Settings2, X } from 'lucide-react';
import { NumericInput } from './NumericInput';
import { ProjectAndPresets } from './ProjectAndPresets';
import {
  DEFAULT_FEED_RATE_CM_PER_MIN,
  MAX_FEED_RATE_CM_PER_MIN,
  MIN_FEED_RATE_CM_PER_MIN,
  type ComputedToolpath,
  type CornerLoopMode,
  type MachineSettings,
  type OptimizationSummary,
  type PartContour,
  type RotationMode,
  type StartEdge,
  type ValidationResult,
} from '../types/cad';
import { getBoundingBox, getWorldPoints } from '../core/geometry';

interface InspectorPanelProps {
  parts: PartContour[];
  settings: MachineSettings;
  toolpath: ComputedToolpath;
  validation: ValidationResult;
  lastSummary: OptimizationSummary | null;
  onUpdateSettings: (patch: Partial<MachineSettings>) => void;
  onClose?: () => void;
}

export function InspectorPanel({
  parts,
  settings,
  toolpath,
  validation,
  lastSummary,
  onUpdateSettings,
  onClose,
}: InspectorPanelProps) {
  const [isMobileDrawer, setIsMobileDrawer] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 1024 : false,
  );
  const asideRef = useRef<HTMLElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(max-width: 1023px)');
    const sync = () => setIsMobileDrawer(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (!isMobileDrawer || !onCloseRef.current) return;
    if (!asideRef.current?.contains(document.activeElement)) {
      closeBtnRef.current?.focus();
    }
  }, [isMobileDrawer]);

  useEffect(() => {
    if (!isMobileDrawer) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && onCloseRef.current) {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isMobileDrawer]);

  const bridgeDeltaPct =
    lastSummary && lastSummary.beforeBridgeMm > 0.5
      ? ((lastSummary.afterBridgeMm - lastSummary.beforeBridgeMm) / lastSummary.beforeBridgeMm) * 100
      : null;

  return (
    <aside
      ref={asideRef}
      role={isMobileDrawer ? 'dialog' : undefined}
      aria-modal={isMobileDrawer ? true : undefined}
      aria-label="Inspector and settings"
      className="fixed inset-x-0 bottom-0 z-40 max-h-[78vh] rounded-t-2xl border-t border-slate-200 shadow-2xl pb-[env(safe-area-inset-bottom)] lg:static lg:inset-auto lg:z-auto lg:max-h-none lg:w-[336px] xl:w-[368px] 2xl:w-[388px] lg:rounded-none lg:border-t-0 lg:border-l lg:shadow-none lg:pb-0 shrink-0 bg-slate-50 flex flex-col min-h-0 overflow-y-auto cad-scroll"
    >
      {/* Mobile bottom-sheet header */}
      {onClose && (
        <div className="sticky top-0 z-10 flex flex-col border-b border-slate-200 bg-white rounded-t-2xl lg:hidden shrink-0">
          <div className="w-10 h-1 bg-slate-300 rounded-full mx-auto mt-2 mb-0.5" aria-hidden="true" />
          <div className="flex items-center justify-between px-4 py-2">
            <div className="flex items-center gap-2 min-w-0">
              <Settings2 className="w-3.5 h-3.5 text-slate-600 shrink-0" aria-hidden="true" />
              <span className="text-xs font-semibold text-slate-900 truncate">
                Machine &amp; Cut Options
              </span>
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              aria-label="Close inspector"
              className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center -mr-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Desktop panel header */}
      <div className="hidden lg:flex items-center justify-between gap-2 px-4 py-3 border-b border-slate-200 bg-white shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Settings2 className="w-4 h-4 text-slate-600 shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <h2 className="text-xs font-semibold text-slate-900 leading-tight">Options</h2>
            <p className="text-[11px] text-slate-500 leading-tight">
              Machine bed, nesting &amp; cut rules
            </p>
          </div>
        </div>
      </div>

      {/* Main settings body */}
      <div className="divide-y divide-slate-200">
        {/* 1. Machine Bed */}
        <section className="p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Machine Bed
            </h3>
            <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
              <button
                type="button"
                aria-pressed={settings.bedWidth === 1150 && settings.bedHeight === 550}
                onClick={() => onUpdateSettings({ bedWidth: 1150, bedHeight: 550 })}
                className={`font-mono transition-colors rounded px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                  settings.bedWidth === 1150 && settings.bedHeight === 550
                    ? 'text-blue-700 font-semibold'
                    : 'hover:text-slate-900'
                }`}
              >
                1150×550
              </button>
              <span className="text-slate-300" aria-hidden="true">·</span>
              <button
                type="button"
                aria-pressed={settings.bedWidth === 1250 && settings.bedHeight === 600}
                onClick={() => onUpdateSettings({ bedWidth: 1250, bedHeight: 600 })}
                className={`font-mono transition-colors rounded px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                  settings.bedWidth === 1250 && settings.bedHeight === 600
                    ? 'text-blue-700 font-semibold'
                    : 'hover:text-slate-900'
                }`}
              >
                1250×600
              </button>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">Bed X (mm)</span>
              <NumericInput
                min={100}
                max={5000}
                step={1}
                round
                fallbackValue={1150}
                value={settings.bedWidth}
                onCommit={(bedWidth) => onUpdateSettings({ bedWidth })}
                className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">Bed Y (mm)</span>
              <NumericInput
                min={100}
                max={3000}
                step={1}
                round
                fallbackValue={550}
                value={settings.bedHeight}
                onCommit={(bedHeight) => onUpdateSettings({ bedHeight })}
                className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
          </div>
        </section>

        {/* 2. Nesting */}
        <section className="p-4 space-y-2.5">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            Nesting
          </h3>
          <div className="grid grid-cols-2 gap-2.5">
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">Clearance (mm)</span>
              <NumericInput
                min={0}
                max={150}
                step={0.5}
                fallbackValue={0}
                value={settings.clearanceMm}
                onCommit={(clearanceMm) => onUpdateSettings({ clearanceMm })}
                className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">Part rotation</span>
              <select
                value={settings.rotationMode}
                onChange={(e) => onUpdateSettings({ rotationMode: e.target.value as RotationMode })}
                className="w-full px-2 py-1.5 text-xs bg-white border border-slate-200 rounded text-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-600"
              >
                <option value="free">Free 360°</option>
                <option value="step15">15° steps</option>
                <option value="step90">90° only</option>
                <option value="locked">Keep angle</option>
              </select>
            </label>
          </div>

          <details className="rounded-md border border-slate-200 bg-white px-3 py-1">
            <summary className="cursor-pointer text-xs font-medium text-slate-700 min-h-[34px] flex items-center select-none">
              Advanced nesting
            </summary>
            <div className="space-y-3 pt-2 pb-2 border-t border-slate-100 mt-1">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[11px] text-slate-500">Min corner angle</span>
                  <span className="text-[11px] font-mono tabular-nums text-slate-700">
                    {settings.minCornerAngleDeg}°
                  </span>
                </div>
                <input
                  type="range"
                  min={10}
                  max={90}
                  step={1}
                  value={settings.minCornerAngleDeg}
                  onChange={(e) => onUpdateSettings({ minCornerAngleDeg: Number(e.target.value) })}
                  className="w-full accent-blue-700 h-1.5"
                />
              </div>

              <div className="space-y-2">
                <div>
                  <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settings.allowMirroring}
                      onChange={(e) => onUpdateSettings({ allowMirroring: e.target.checked })}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    Allow part mirroring
                  </label>
                  <p className="text-[10px] text-slate-500 leading-snug mt-0.5 pl-5">
                    For flat parts you can flip over. Keep off for letters or one-sided faces.
                  </p>
                </div>
                <div>
                  <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settings.balanceGravityRotation}
                      onChange={(e) => onUpdateSettings({ balanceGravityRotation: e.target.checked })}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    Balance rotation for Center of Gravity
                  </label>
                  <p className="text-[10px] text-slate-500 leading-snug mt-0.5 pl-5">
                    Rotates unlocked parts so weight hangs cleanly under the final cut point.
                  </p>
                </div>
                <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.respectPinnedCorners}
                    onChange={(e) => onUpdateSettings({ respectPinnedCorners: e.target.checked })}
                    className="accent-blue-700"
                  />
                  <span>Keep manually pinned corners</span>
                </label>
              </div>
            </div>
          </details>
        </section>

        {/* 3. Cutting & Precision */}
        <section className="p-4 space-y-2.5">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            Cutting &amp; Precision
          </h3>
          <div className="grid grid-cols-2 gap-2.5">
            <label className="block" title={`Machine limit: ${MAX_FEED_RATE_CM_PER_MIN} cm/min`}>
              <span className="flex items-baseline justify-between gap-1 text-[11px] text-slate-500 mb-1">
                <span>Feed (cm/min)</span>
                <span className="text-[10px] text-slate-500 font-mono tabular-nums">
                  ≤{MAX_FEED_RATE_CM_PER_MIN}
                </span>
              </span>
              <NumericInput
                min={MIN_FEED_RATE_CM_PER_MIN}
                max={MAX_FEED_RATE_CM_PER_MIN}
                step={1}
                decimals={1}
                fallbackValue={DEFAULT_FEED_RATE_CM_PER_MIN}
                value={Math.round(settings.feedRateMmPerSec * 6 * 10) / 10}
                onCommit={(cmMin) => onUpdateSettings({ feedRateMmPerSec: cmMin / 6 })}
                className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">Kerf (mm)</span>
              <NumericInput
                min={0}
                max={6}
                step={0.1}
                fallbackValue={0}
                value={settings.kerfWidthMm}
                onCommit={(kerfWidthMm) => onUpdateSettings({ kerfWidthMm })}
                className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-2.5 items-end">
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">Lead-in (mm)</span>
              <NumericInput
                min={0}
                max={40}
                step={1}
                fallbackValue={0}
                value={settings.leadInRampMm}
                onCommit={(leadInRampMm) => onUpdateSettings({ leadInRampMm })}
                className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
            <div className="text-[10px] leading-snug tabular-nums pb-1">
              {settings.kerfWidthMm > 0 ? (
                <span className="text-slate-600">
                  +{(settings.kerfWidthMm * 0.5).toFixed(2)} mm/side ·{' '}
                  {settings.leadInRampMm > 0 ? `${settings.leadInRampMm} mm lead-in` : 'Direct entry'}
                </span>
              ) : (
                <span className="text-amber-700 font-medium">Kerf off (enter measured kerf)</span>
              )}
            </div>
          </div>

          <details className="rounded-md border border-slate-200 bg-white px-3 py-1">
            <summary className="cursor-pointer text-xs font-medium text-slate-700 min-h-[34px] flex items-center select-none">
              Advanced cutting
            </summary>
            <div className="space-y-3 pt-2 pb-2 border-t border-slate-100 mt-1">
              <label className="block">
                <span className="text-[11px] text-slate-500 block mb-1">Wire start point</span>
                <select
                  value={settings.startEdge}
                  onChange={(e) => onUpdateSettings({ startEdge: e.target.value as StartEdge })}
                  className="w-full px-2 py-1.5 text-xs bg-white border border-slate-200 rounded text-slate-800 font-mono focus:outline-none focus:ring-1 focus:ring-blue-600"
                >
                  <option value="top-left">Top-Left (0, Height)</option>
                  <option value="bottom-left">Bottom-Left (0, 0)</option>
                  <option value="top-right">Top-Right (Width, Height)</option>
                  <option value="bottom-right">Bottom-Right (Width, 0)</option>
                </select>
              </label>

              <div className="space-y-1.5">
                <div className={settings.cornerLoopMode !== 'none' ? 'grid grid-cols-[1fr_76px] gap-2 items-end' : ''}>
                  <label className="block">
                    <span className="text-[11px] text-slate-500 block mb-1">Corner loops</span>
                    <select
                      value={settings.cornerLoopMode}
                      onChange={(e) => onUpdateSettings({ cornerLoopMode: e.target.value as CornerLoopMode })}
                      className="w-full px-2 py-1.5 text-xs bg-white border border-slate-200 rounded text-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-600"
                    >
                      <option value="none">Off (no loops)</option>
                      <option value="all">All angles</option>
                      <option value="sharp">Sharp angles only (≤ 90°)</option>
                      <option value="flat">Flat angles only (&gt; 90°)</option>
                    </select>
                  </label>
                  {settings.cornerLoopMode !== 'none' && (
                    <label className="block">
                      <span className="text-[11px] text-slate-500 block mb-1">Size (mm)</span>
                      <NumericInput
                        min={0.5}
                        max={10}
                        step={0.5}
                        fallbackValue={2.5}
                        value={settings.cornerLoopSizeMm}
                        onCommit={(cornerLoopSizeMm) => onUpdateSettings({ cornerLoopSizeMm })}
                        className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                      />
                    </label>
                  )}
                </div>
                {settings.cornerLoopMode !== 'none' && (
                  <p className="text-[10px] text-slate-500 leading-snug">
                    {settings.cornerLoopMode === 'all'
                      ? 'Adds waste relief loops at all convex corners so bowed wire catches up.'
                      : settings.cornerLoopMode === 'sharp'
                        ? 'Adds waste loops only at right and acute corners (interior angle ≤ 90°).'
                        : 'Adds waste loops only at wide obtuse corners (interior angle > 90°).'}
                  </p>
                )}
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={settings.returnToStart}
                  onChange={(e) => onUpdateSettings({ returnToStart: e.target.checked })}
                  className="accent-blue-700"
                />
                <span>Return wire to start point</span>
              </label>

              <p className="text-[10px] text-slate-500 leading-snug">
                Cut order: upper parts first, each finished at its top with vertical hole slits from above.
              </p>
            </div>
          </details>
        </section>

        {/* 4. Presets & Project */}
        <section className="p-4 space-y-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            Presets &amp; Project
          </h3>
          <ProjectAndPresets settings={settings} onApply={onUpdateSettings} />
        </section>

        {/* 5. Path Status */}
        {(lastSummary || parts.length > 0) && (
          <section className="p-4 space-y-1.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Path Status
            </h3>
            {lastSummary && (
              <div className="text-[11px] text-slate-600 leading-relaxed tabular-nums">
                <span className="text-slate-900 font-medium">Bridge travel:</span>{' '}
                <span className="font-mono">{lastSummary.beforeBridgeMm.toFixed(0)}</span>
                {' → '}
                <span className="font-mono text-slate-900 font-medium">
                  {lastSummary.afterBridgeMm.toFixed(0)} mm
                </span>
                {bridgeDeltaPct !== null && (
                  <span className={bridgeDeltaPct <= 0 ? 'text-emerald-700 ml-1' : 'text-amber-700 ml-1'}>
                    ({bridgeDeltaPct > 0 ? '+' : ''}
                    {bridgeDeltaPct.toFixed(0)}%)
                  </span>
                )}
                <span className="text-slate-300 mx-1.5">·</span>
                <span className="font-mono">
                  {lastSummary.afterSharpCount}/{lastSummary.totalParts}
                </span>{' '}
                sharp
                {lastSummary.beforeCrossings !== lastSummary.afterCrossings && (
                  <>
                    <span className="text-slate-300 mx-1.5">·</span>
                    <span>
                      Crossings {lastSummary.beforeCrossings} → {lastSummary.afterCrossings}
                    </span>
                  </>
                )}
              </div>
            )}

            {parts.length > 0 &&
              (() => {
                const allBb = getBoundingBox(parts.flatMap((p) => getWorldPoints(p)));
                const stripW = Math.min(
                  settings.bedWidth,
                  Math.ceil(allBb.maxX + Math.max(4, settings.clearanceMm)),
                );
                const remW = Math.max(0, settings.bedWidth - stripW);
                const remPct = (remW / Math.max(1, settings.bedWidth)) * 100;
                return (
                  <div className="text-[11px] text-slate-600 tabular-nums space-y-0.5">
                    <div>
                      Used strip:{' '}
                      <span className="font-mono font-medium text-slate-900">
                        {stripW} × {Math.ceil(allBb.maxY)} mm
                      </span>
                    </div>
                    {remW > 0 && (
                      <div>
                        Remnant:{' '}
                        <span className="font-mono font-medium text-emerald-700">
                          {remW} × {settings.bedHeight} mm
                        </span>
                        <span className="text-slate-500 ml-1">({remPct.toFixed(0)}% free)</span>
                      </div>
                    )}
                  </div>
                );
              })()}

            {parts.length > 0 && validation.isValid && (
              <p className="text-[11px] flex items-center gap-1.5 text-emerald-700 leading-snug pt-0.5">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {toolpath.detourCount > 0
                    ? `Valid top-down path · ${toolpath.detourCount} safe ${toolpath.detourCount === 1 ? 'detour' : 'detours'}`
                    : 'Valid top-down path · zero crossings'}
                </span>
              </p>
            )}

            {parts.length > 0 && !validation.isValid && (
              <div role="alert" aria-live="polite" className="text-[11px] text-red-700 space-y-0.5 pt-1">
                {validation.outOfBoundsPartIds.length > 0 && (
                  <p className="flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    {validation.outOfBoundsPartIds.length} part(s) outside bed bounds
                  </p>
                )}
                {validation.overlappingPairs.length > 0 && (
                  <p className="flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    {validation.overlappingPairs.length} overlapping or too-close pair(s)
                  </p>
                )}
                {validation.bridgeCrossings.length > 0 && (
                  <p className="flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    {validation.bridgeCrossings.length} bridge(s) cross another part
                  </p>
                )}
                {validation.cutPathClearanceIssues.length > 0 && (
                  <p className="flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    {validation.cutPathClearanceIssues.length} cut-path pair(s) are closer than 2 mm
                  </p>
                )}
                {validation.upperPartFirstViolations.length > 0 && (
                  <p className="flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    {validation.upperPartFirstViolations.length} upper-part-first order violation(s)
                  </p>
                )}
                {validation.topFinishViolations.length > 0 && (
                  <p className="flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    {validation.topFinishViolations.length} part(s) finish &gt;1.5 mm below top
                  </p>
                )}
                {validation.verticalSlitViolations.length > 0 && (
                  <p className="flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    {validation.verticalSlitViolations.length} non-vertical hole slit(s)
                  </p>
                )}
                {validation.uncompletedPartWirePassViolations.length > 0 && (
                  <p className="flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    {validation.uncompletedPartWirePassViolations.length} wire pass(es) under unfinished part(s)
                  </p>
                )}
                {validation.unroutedTravelCount > 0 && (
                  <p className="flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    {validation.unroutedTravelCount} transition(s) have no safe route
                  </p>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </aside>
  );
}
