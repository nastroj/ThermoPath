import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  RotateCcw,
  Settings2,
  X,
} from 'lucide-react';
import { NumericInput } from './NumericInput';
import { ProjectAndPresets } from './ProjectAndPresets';
import {
  GRID_INTERVAL_PRESETS,
  MAX_GRID_SNAP_MM,
  MIN_GRID_SNAP_MM,
  formatGridStepLabel,
} from '../core/gridSnap';
import {
  DEFAULT_FEED_RATE_CM_PER_MIN,
  DEFAULT_MACHINE_SETTINGS,
  MAX_FEED_RATE_CM_PER_MIN,
  MIN_FEED_RATE_CM_PER_MIN,
  getDefaultRemnantSideForStartEdge,
  isRightStartEdge,
  isTopStartEdge,
  type ComputedToolpath,
  type CornerLoopMode,
  type GridSnapAlignMode,
  type MachineSettings,
  type PartContour,
  type RotationMode,
  type StartEdge,
  type ValidationResult,
} from '../types/cad';

interface OptionsModalProps {
  parts: PartContour[];
  settings: MachineSettings;
  toolpath: ComputedToolpath;
  validation: ValidationResult;
  onUpdateSettings: (patch: Partial<MachineSettings>) => void;
  onClose: () => void;
}

const START_CORNERS: Array<{
  edge: StartEdge;
  label: string;
  row: 'top' | 'bottom';
  col: 'left' | 'right';
}> = [
  { edge: 'top-left', label: 'Top-Left', row: 'top', col: 'left' },
  { edge: 'top-right', label: 'Top-Right', row: 'top', col: 'right' },
  { edge: 'bottom-left', label: 'Bottom-Left', row: 'bottom', col: 'left' },
  { edge: 'bottom-right', label: 'Bottom-Right', row: 'bottom', col: 'right' },
];

const ROTATION_OPTIONS: Array<{ value: RotationMode; label: string; title: string }> = [
  { value: 'free', label: 'Free', title: 'Free 360° rotation with ±5° fine-tuning' },
  { value: 'step15', label: '15°', title: '15° increments (24 angles) plus ±5° fine-tuning' },
  { value: 'step90', label: '90°', title: '90° orthogonal steps only' },
  { value: 'locked', label: 'Lock', title: 'Keep current part angles' },
];

function startEdgeLabel(edge: StartEdge): string {
  switch (edge) {
    case 'top-left':
    case 'top':
    case 'left':
      return 'Top-Left';
    case 'top-right':
      return 'Top-Right';
    case 'bottom-right':
    case 'right':
      return 'Bottom-Right';
    case 'bottom-left':
    case 'origin':
    case 'bottom':
    default:
      return 'Bottom-Left';
  }
}

function normalizeCornerEdge(
  edge: StartEdge,
): 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' {
  if (isTopStartEdge(edge)) return isRightStartEdge(edge) ? 'top-right' : 'top-left';
  return isRightStartEdge(edge) ? 'bottom-right' : 'bottom-left';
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

function isAtDefaultSettings(s: MachineSettings): boolean {
  const d = DEFAULT_MACHINE_SETTINGS;
  return (
    s.bedWidth === d.bedWidth &&
    s.bedHeight === d.bedHeight &&
    s.startEdge === d.startEdge &&
    s.remnantSide === d.remnantSide &&
    s.minRemnantWidthMm === d.minRemnantWidthMm &&
    s.includeRemnantCut === d.includeRemnantCut &&
    s.snapEnabled === d.snapEnabled &&
    s.gridSnapMm === d.gridSnapMm &&
    s.gridSnapAlign === d.gridSnapAlign &&
    s.clearanceMm === d.clearanceMm &&
    s.rotationMode === d.rotationMode &&
    s.minCornerAngleDeg === d.minCornerAngleDeg &&
    s.allowMirroring === d.allowMirroring &&
    s.balanceGravityRotation === d.balanceGravityRotation &&
    s.respectPinnedCorners === d.respectPinnedCorners &&
    Math.abs(s.feedRateMmPerSec - d.feedRateMmPerSec) < 0.001 &&
    s.kerfWidthMm === d.kerfWidthMm &&
    s.leadInRampMm === d.leadInRampMm &&
    s.cornerLoopMode === d.cornerLoopMode &&
    s.cornerLoopSizeMm === d.cornerLoopSizeMm &&
    s.returnToStart === d.returnToStart
  );
}

export function OptionsModal({
  parts,
  settings,
  toolpath,
  validation,
  onUpdateSettings,
  onClose,
}: OptionsModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const resetDefaultsBtnRef = useRef<HTMLButtonElement>(null);
  const cancelResetBtnRef = useRef<HTMLButtonElement>(null);
  const prevFocusedRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [confirmingReset, setConfirmingReset] = useState(false);
  const confirmingResetRef = useRef(confirmingReset);
  confirmingResetRef.current = confirmingReset;

  useEffect(() => {
    prevFocusedRef.current = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (confirmingResetRef.current) {
          setConfirmingReset(false);
          resetDefaultsBtnRef.current?.focus();
          return;
        }
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab') {
        const container = confirmingResetRef.current
          ? document.getElementById('reset-defaults-dialog')
          : dialogRef.current;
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

  useEffect(() => {
    if (confirmingReset) {
      cancelResetBtnRef.current?.focus();
    }
  }, [confirmingReset]);

  const activeCorner = normalizeCornerEdge(settings.startEdge);
  const startFromRight = isRightStartEdge(settings.startEdge);
  const startFromTop = isTopStartEdge(settings.startEdge);
  const isDefaultSettings = isAtDefaultSettings(settings);
  const issueCount = countValidationIssues(validation);

  const handleSelectStartCorner = (edge: StartEdge) => {
    onUpdateSettings({
      startEdge: edge,
      remnantSide: getDefaultRemnantSideForStartEdge(edge),
    });
  };

  const handleConfirmReset = () => {
    onUpdateSettings({ ...DEFAULT_MACHINE_SETTINGS });
    setConfirmingReset(false);
    resetDefaultsBtnRef.current?.focus();
  };

  const handleCancelReset = () => {
    setConfirmingReset(false);
    resetDefaultsBtnRef.current?.focus();
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="options-dialog-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !confirmingReset) onClose();
      }}
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-slate-900/40 backdrop-blur-[2px]"
    >
      <div className="w-full sm:max-w-4xl bg-white border-t sm:border border-slate-200 rounded-t-2xl sm:rounded-lg shadow-2xl flex flex-col max-h-[96dvh] sm:max-h-[88vh] pb-[env(safe-area-inset-bottom)] sm:pb-0">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-4 sm:px-6 py-3.5 border-b border-slate-200 shrink-0">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-md bg-blue-50 border border-blue-100 flex items-center justify-center shrink-0 mt-0.5">
              <Settings2 className="w-4 h-4 text-blue-700" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2
                id="options-dialog-title"
                className="text-sm font-semibold text-slate-900 leading-tight"
              >
                Options
              </h2>
              <p className="text-[11px] text-slate-500 tabular-nums mt-0.5 truncate">
                <span className="font-mono">
                  {settings.bedWidth}×{settings.bedHeight} mm
                </span>
                <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
                <span>{startEdgeLabel(settings.startEdge)} start</span>
                <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
                <span className="font-mono">{settings.clearanceMm} mm</span>
                <span> clearance</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              aria-label="Close options"
              className="min-h-[36px] min-w-[36px] sm:min-h-[32px] sm:min-w-[32px] inline-flex items-center justify-center -mr-1 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Scrollable 2-column grid body */}
        <div className="flex-1 min-h-0 overflow-y-auto cad-scroll">
          <div className="grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
            {/* Left column: Sheet & Start Point + Nesting & Placement */}
            <div className="divide-y divide-slate-200 min-w-0">
              {/* 1. Sheet & Start Point */}
              <section className="p-4 sm:p-5 space-y-3.5">
                <h3 className="text-xs font-semibold text-slate-900">Sheet &amp; Start Point</h3>

                <div className="grid grid-cols-2 gap-3">
                  <label className="block">
                    <span className="text-[11px] text-slate-600 block mb-1">Bed X (mm)</span>
                    <NumericInput
                      min={100}
                      max={5000}
                      step={1}
                      round
                      fallbackValue={1150}
                      value={settings.bedWidth}
                      onCommit={(bedWidth) => onUpdateSettings({ bedWidth })}
                      className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-slate-600 block mb-1">Bed Y (mm)</span>
                    <NumericInput
                      min={100}
                      max={3000}
                      step={1}
                      round
                      fallbackValue={550}
                      value={settings.bedHeight}
                      onCommit={(bedHeight) => onUpdateSettings({ bedHeight })}
                      className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </label>
                </div>

                {/* Interactive sheet corner picker + remnant preview */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="text-slate-600">Wire start corner</span>
                    <span className="text-slate-500 tabular-nums">
                      {startEdgeLabel(settings.startEdge)} · remnant {settings.remnantSide}
                    </span>
                  </div>

                  <div
                    role="group"
                    aria-label="Wire start corner"
                    className="relative h-[92px] w-full rounded-md border border-slate-300 bg-slate-50 overflow-hidden select-none"
                  >
                    {/* Shaded remnant region preview */}
                    <div
                      aria-hidden="true"
                      className={`absolute inset-y-0 w-[30%] bg-emerald-500/10 border-emerald-500/40 pointer-events-none ${
                        settings.remnantSide === 'left'
                          ? 'left-0 border-r border-dashed'
                          : 'right-0 border-l border-dashed'
                      }`}
                    />
                    {/* Sweep direction preview graphic */}
                    <svg
                      aria-hidden="true"
                      viewBox="0 0 220 72"
                      className="absolute inset-0 w-full h-full pointer-events-none text-slate-400"
                      preserveAspectRatio="none"
                    >
                      {startFromRight ? (
                        <path
                          d={
                            startFromTop
                              ? 'M 142 18 L 86 18 L 142 38 L 86 38 L 142 56 L 86 56'
                              : 'M 146 60 L 146 18 L 86 18 L 142 38 L 86 38 L 142 56 L 86 56'
                          }
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.25"
                          strokeDasharray="3 3"
                        />
                      ) : (
                        <path
                          d={
                            startFromTop
                              ? 'M 78 18 L 134 18 L 78 38 L 134 38 L 78 56 L 134 56'
                              : 'M 74 60 L 74 18 L 134 18 L 78 38 L 134 38 L 78 56 L 134 56'
                          }
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.25"
                          strokeDasharray="3 3"
                        />
                      )}
                    </svg>
                    <span
                      aria-hidden="true"
                      className={`absolute top-1/2 -translate-y-1/2 text-[10px] font-medium text-emerald-700/80 pointer-events-none ${
                        settings.remnantSide === 'left' ? 'left-2.5' : 'right-2.5'
                      }`}
                    >
                      Remnant
                    </span>
                    {START_CORNERS.map((corner) => {
                      const active = activeCorner === corner.edge;
                      const posClass =
                        corner.row === 'top'
                          ? corner.col === 'left'
                            ? 'top-1.5 left-1.5'
                            : 'top-1.5 right-1.5'
                          : corner.col === 'left'
                            ? 'bottom-1.5 left-1.5'
                            : 'bottom-1.5 right-1.5';
                      return (
                        <button
                          key={corner.edge}
                          type="button"
                          aria-pressed={active}
                          aria-label={`Start at ${corner.label}`}
                          title={`Start at ${corner.label} (sets remnant to ${getDefaultRemnantSideForStartEdge(corner.edge)})`}
                          onClick={() => handleSelectStartCorner(corner.edge)}
                          className={`absolute ${posClass} min-h-[26px] px-2.5 text-[11px] font-medium rounded transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                            active
                              ? 'bg-orange-600 text-white shadow-xs'
                              : 'bg-white/95 text-slate-600 border border-slate-300 hover:border-slate-400 hover:text-slate-900'
                          }`}
                        >
                          {corner.label}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] text-slate-500 leading-snug">
                    Parts pack closest to the start edge. Remnant side flips automatically when you change corners.
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-3 items-end">
                  <div>
                    <span className="text-[11px] text-slate-600 block mb-1">Remnant side</span>
                    <div
                      role="group"
                      aria-label="Remnant side"
                      className="grid grid-cols-2 p-0.5 bg-slate-100 border border-slate-200 rounded-md"
                    >
                      {(['left', 'right'] as const).map((side) => {
                        const active = settings.remnantSide === side;
                        return (
                          <button
                            key={side}
                            type="button"
                            aria-pressed={active}
                            onClick={() => onUpdateSettings({ remnantSide: side })}
                            className={`py-1 text-xs font-medium rounded transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                              active
                                ? 'bg-white text-slate-900 shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            {side === 'left' ? 'Left' : 'Right'}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <label className="block">
                    <span className="text-[11px] text-slate-600 block mb-1">Min width (mm)</span>
                    <NumericInput
                      min={0}
                      max={settings.bedWidth}
                      step={10}
                      round
                      fallbackValue={0}
                      value={settings.minRemnantWidthMm}
                      onCommit={(minRemnantWidthMm) => onUpdateSettings({ minRemnantWidthMm })}
                      className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </label>
                </div>

                <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.includeRemnantCut}
                    onChange={(e) => onUpdateSettings({ includeRemnantCut: e.target.checked })}
                    className="accent-blue-700"
                  />
                  <span>Final separation cut after all parts</span>
                </label>

                <div className="border-t border-slate-100 pt-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="flex items-center gap-2 text-xs font-medium text-slate-800 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={settings.snapEnabled}
                        onChange={(e) => onUpdateSettings({ snapEnabled: e.target.checked })}
                        className="accent-blue-700"
                      />
                      <span>Snap to grid</span>
                    </label>
                    <span className="text-[11px] font-mono tabular-nums text-slate-500">
                      {formatGridStepLabel(settings.gridSnapMm)} mm
                    </span>
                  </div>

                  <div className="grid grid-cols-[112px_1fr] gap-3 items-end">
                    <label className="block">
                      <span className="text-[11px] text-slate-600 block mb-1">Grid interval (mm)</span>
                      <NumericInput
                        min={MIN_GRID_SNAP_MM}
                        max={MAX_GRID_SNAP_MM}
                        step={1}
                        decimals={1}
                        fallbackValue={5}
                        value={settings.gridSnapMm}
                        onCommit={(gridSnapMm) => onUpdateSettings({ gridSnapMm })}
                        className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                      />
                    </label>
                    <div>
                      <span className="text-[11px] text-slate-600 block mb-1">Snap target</span>
                      <div
                        role="group"
                        aria-label="Grid snap target"
                        className="grid grid-cols-3 p-0.5 bg-slate-100 border border-slate-200 rounded-md"
                      >
                        {(
                          [
                            { id: 'center', label: 'Center', title: 'Snap part center to grid intersections' },
                            { id: 'edges', label: 'Edges', title: 'Snap part bounding edges to grid lines' },
                            { id: 'both', label: 'Both', title: 'Snap whichever is closer: center or edges' },
                          ] as Array<{ id: GridSnapAlignMode; label: string; title: string }>
                        ).map((mode) => {
                          const active = settings.gridSnapAlign === mode.id;
                          return (
                            <button
                              key={mode.id}
                              type="button"
                              aria-pressed={active}
                              title={mode.title}
                              onClick={() => onUpdateSettings({ gridSnapAlign: mode.id })}
                              className={`py-1 text-xs font-medium rounded transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                                active
                                  ? 'bg-white text-slate-900 shadow-xs'
                                  : 'text-slate-600 hover:text-slate-900'
                              }`}
                            >
                              {mode.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  <div
                    role="group"
                    aria-label="Grid interval presets"
                    className="grid grid-cols-6 gap-1.5"
                  >
                    {GRID_INTERVAL_PRESETS.map((presetMm) => {
                      const active = Math.abs(settings.gridSnapMm - presetMm) < 0.001;
                      return (
                        <button
                          key={presetMm}
                          type="button"
                          aria-pressed={active}
                          onClick={() => onUpdateSettings({ gridSnapMm: presetMm })}
                          className={`py-1 text-[11px] font-mono tabular-nums rounded border transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                            active
                              ? 'bg-blue-700 text-white border-blue-700 font-semibold'
                              : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100 hover:border-slate-300'
                          }`}
                        >
                          {presetMm}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </section>

              {/* 2. Nesting & Placement */}
              <section className="p-4 sm:p-5 space-y-3.5">
                <h3 className="text-xs font-semibold text-slate-900">Nesting &amp; Placement</h3>
                <div className="grid grid-cols-[108px_1fr] gap-3 items-end">
                  <label className="block">
                    <span className="text-[11px] text-slate-600 block mb-1">Clearance (mm)</span>
                    <NumericInput
                      min={0}
                      max={150}
                      step={0.5}
                      fallbackValue={5}
                      value={settings.clearanceMm}
                      onCommit={(clearanceMm) => onUpdateSettings({ clearanceMm })}
                      className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </label>
                  <div>
                    <span className="text-[11px] text-slate-600 block mb-1">Part rotation</span>
                    <div
                      role="group"
                      aria-label="Part rotation"
                      className="grid grid-cols-4 p-0.5 bg-slate-100 border border-slate-200 rounded-md"
                    >
                      {ROTATION_OPTIONS.map((opt) => {
                        const active = settings.rotationMode === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            aria-pressed={active}
                            title={opt.title}
                            onClick={() => onUpdateSettings({ rotationMode: opt.value })}
                            className={`py-1 text-xs font-medium rounded transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                              active
                                ? 'bg-white text-slate-900 shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="border-t border-slate-100 pt-3 space-y-3">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-[11px] text-slate-600">Min corner angle</span>
                      <span className="text-[11px] font-mono tabular-nums text-slate-900 font-medium">
                        {settings.minCornerAngleDeg}°
                      </span>
                    </div>
                    <input
                      type="range"
                      aria-label="Min corner angle"
                      min={5}
                      max={90}
                      step={1}
                      value={settings.minCornerAngleDeg}
                      onChange={(e) => onUpdateSettings({ minCornerAngleDeg: Number(e.target.value) })}
                      className="w-full accent-blue-700 h-1.5"
                    />
                  </div>

                  <div className="space-y-2.5">
                    <div>
                      <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={settings.allowMirroring}
                          onChange={(e) => onUpdateSettings({ allowMirroring: e.target.checked })}
                          className="accent-blue-700"
                        />
                        <span>Allow part mirroring</span>
                      </label>
                      <p className="text-[11px] text-slate-500 leading-snug mt-0.5 pl-5">
                        Only for flat reversible parts. Keep off for letters or one-sided faces.
                      </p>
                    </div>
                    <div>
                      <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={settings.balanceGravityRotation}
                          onChange={(e) =>
                            onUpdateSettings({ balanceGravityRotation: e.target.checked })
                          }
                          className="accent-blue-700"
                        />
                        <span>Balance rotation for Center of Gravity</span>
                      </label>
                      <p className="text-[11px] text-slate-500 leading-snug mt-0.5 pl-5">
                        Used when a part has no bottom horizontal or vertical closing edge.
                      </p>
                    </div>
                    <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={settings.respectPinnedCorners}
                        onChange={(e) =>
                          onUpdateSettings({ respectPinnedCorners: e.target.checked })
                        }
                        className="accent-blue-700"
                      />
                      <span>Keep manually pinned corners</span>
                    </label>
                  </div>
                </div>
              </section>
            </div>

            {/* Right column: Cutting Path + Material Presets */}
            <div className="divide-y divide-slate-200 min-w-0">
              {/* 3. Cutting Path */}
              <section className="p-4 sm:p-5 space-y-3.5">
                <h3 className="text-xs font-semibold text-slate-900">Cutting Path</h3>

                <p className="text-[11px] text-slate-500 leading-snug">
                  Cuts each complete part (holes first, then outer contour) before moving to the next.
                </p>

                <div className="grid grid-cols-3 gap-2.5">
                  <label className="block" title={`Machine limit: ${MAX_FEED_RATE_CM_PER_MIN} cm/min`}>
                    <span className="text-[11px] text-slate-600 block mb-1 truncate">Feed (cm/m)</span>
                    <NumericInput
                      min={MIN_FEED_RATE_CM_PER_MIN}
                      max={MAX_FEED_RATE_CM_PER_MIN}
                      step={1}
                      decimals={1}
                      fallbackValue={DEFAULT_FEED_RATE_CM_PER_MIN}
                      value={Math.round(settings.feedRateMmPerSec * 6 * 10) / 10}
                      onCommit={(cmMin) => onUpdateSettings({ feedRateMmPerSec: cmMin / 6 })}
                      className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-slate-600 block mb-1 truncate">Kerf (mm)</span>
                    <NumericInput
                      min={0}
                      max={6}
                      step={0.1}
                      fallbackValue={0}
                      value={settings.kerfWidthMm}
                      onCommit={(kerfWidthMm) => onUpdateSettings({ kerfWidthMm })}
                      className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-slate-600 block mb-1 truncate">Lead-in (mm)</span>
                    <NumericInput
                      min={0}
                      max={40}
                      step={1}
                      fallbackValue={0}
                      value={settings.leadInRampMm}
                      onCommit={(leadInRampMm) => onUpdateSettings({ leadInRampMm })}
                      className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </label>
                </div>

                <p className="text-[11px] tabular-nums leading-snug -mt-1">
                  {settings.kerfWidthMm > 0 ? (
                    <span className="text-slate-500">
                      Offset +{(settings.kerfWidthMm * 0.5).toFixed(2)} mm/side ·{' '}
                      {settings.leadInRampMm > 0 ? `${settings.leadInRampMm} mm lead-in` : 'Direct entry'}
                    </span>
                  ) : (
                    <span className="text-amber-700 font-medium">
                      Kerf compensation off (enter measured kerf)
                    </span>
                  )}
                </p>

                <div className="border-t border-slate-100 pt-3 space-y-3">
                  <div className="space-y-1.5">
                    <div
                      className={
                        settings.cornerLoopMode !== 'none'
                          ? 'grid grid-cols-[1fr_84px] gap-2.5 items-end'
                          : ''
                      }
                    >
                      <label className="block">
                        <span className="text-[11px] text-slate-600 block mb-1">Corner loops</span>
                        <select
                          value={settings.cornerLoopMode}
                          onChange={(e) =>
                            onUpdateSettings({ cornerLoopMode: e.target.value as CornerLoopMode })
                          }
                          className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md text-slate-800 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                        >
                          <option value="none">Off (no loops)</option>
                          <option value="all">All angles</option>
                          <option value="sharp">Sharp angles only (≤ 90°)</option>
                          <option value="flat">Flat angles only (&gt; 90°)</option>
                        </select>
                      </label>
                      {settings.cornerLoopMode !== 'none' && (
                        <label className="block">
                          <span className="text-[11px] text-slate-600 block mb-1">Size (mm)</span>
                          <NumericInput
                            min={0.5}
                            max={10}
                            step={0.5}
                            fallbackValue={2.5}
                            value={settings.cornerLoopSizeMm}
                            onCommit={(cornerLoopSizeMm) => onUpdateSettings({ cornerLoopSizeMm })}
                            className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                          />
                        </label>
                      )}
                    </div>
                    {settings.cornerLoopMode !== 'none' && (
                      <p className="text-[11px] text-slate-500 leading-snug">
                        {settings.cornerLoopMode === 'all'
                          ? 'Adds waste relief loops at all convex corners so bowed wire catches up.'
                          : settings.cornerLoopMode === 'sharp'
                            ? 'Adds waste loops only at right and acute corners (≤ 90°).'
                            : 'Adds waste loops only at wide obtuse corners (> 90°).'}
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

                  <p className="text-[11px] text-slate-500 leading-snug">
                    {startFromTop
                      ? `Sweeps top row ${startFromRight ? 'right → left' : 'left → right'} downward row by row.`
                      : `Aligns parts to the bottom edge (reserving an 8 mm return corridor when return is on) and sweeps ${startFromRight ? 'right → left' : 'left → right'}.`}
                  </p>
                </div>
              </section>

              {/* 4. Material Presets */}
              <section className="p-4 sm:p-5 space-y-2.5">
                <h3 className="text-xs font-semibold text-slate-900">Material Presets</h3>
                <ProjectAndPresets settings={settings} onApply={onUpdateSettings} />

                <div className="border-t border-slate-100 pt-3 flex items-center justify-between">
                  <button
                    ref={resetDefaultsBtnRef}
                    type="button"
                    onClick={() => setConfirmingReset(true)}
                    disabled={isDefaultSettings}
                    aria-label="Reset options to defaults"
                    title={
                      isDefaultSettings
                        ? 'All options are already at default values'
                        : 'Reset machine, nesting, and cutting options to factory defaults'
                    }
                    className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-500 hover:text-slate-900 hover:underline disabled:opacity-40 disabled:no-underline disabled:hover:text-slate-500 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded"
                  >
                    <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Defaults</span>
                  </button>
                  {isDefaultSettings && (
                    <span className="text-[10px] text-slate-400">At default values</span>
                  )}
                </div>
              </section>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-6 py-3 border-t border-slate-200 bg-slate-50/80 sm:rounded-b-lg shrink-0">
          <div className="min-w-0 text-[11px] tabular-nums">
            {parts.length === 0 ? (
              <span className="text-slate-500">Changes apply immediately</span>
            ) : validation.isValid ? (
              <span className="inline-flex items-center gap-1.5 text-emerald-700 truncate">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {toolpath.detourCount > 0
                    ? `Valid path · ${toolpath.detourCount} safe ${toolpath.detourCount === 1 ? 'detour' : 'detours'}`
                    : 'Valid path · zero crossings'}
                </span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-red-700 font-medium truncate">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {issueCount} validation {issueCount === 1 ? 'issue' : 'issues'} on bed
                </span>
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[38px] sm:min-h-0 px-4 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            Done
          </button>
        </div>
      </div>

      {confirmingReset && (
        <div
          id="reset-defaults-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="reset-defaults-dialog-title"
          aria-describedby="reset-defaults-dialog-desc"
          onClick={(e) => {
            if (e.target === e.currentTarget) handleCancelReset();
          }}
          className="fixed inset-0 z-60 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-[2px]"
        >
          <div className="w-full max-w-sm bg-white border border-slate-200 rounded-lg shadow-2xl p-5 space-y-4">
            <div className="flex items-start gap-3.5">
              <div className="w-9 h-9 rounded-md bg-amber-50 border border-amber-100 flex items-center justify-center shrink-0 mt-0.5">
                <RotateCcw className="w-4 h-4 text-amber-700" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <h3
                  id="reset-defaults-dialog-title"
                  className="text-sm font-semibold text-slate-900 leading-snug"
                >
                  Reset options to defaults?
                </h3>
                <p
                  id="reset-defaults-dialog-desc"
                  className="text-xs text-slate-600 mt-1 leading-relaxed"
                >
                  This will restore sheet size, wire start corner, clearance, rotation, feed rate, and cutting settings to their initial default values.
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                ref={cancelResetBtnRef}
                type="button"
                onClick={handleCancelReset}
                className="min-h-[36px] sm:min-h-0 px-3.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmReset}
                className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
              >
                <RotateCcw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Reset to defaults</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
