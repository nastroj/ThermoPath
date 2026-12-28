import { Maximize2, Pause, Play, RotateCcw, Sparkles, ZoomIn, ZoomOut } from 'lucide-react';
import type { ComputedToolpath, Point2D, SegmentKind } from '../types/cad';

interface SimulationBarProps {
  toolpath: ComputedToolpath;
  isPlaying: boolean;
  progressDistMm: number;
  speedMultiplier: number;
  currentPoint: Point2D;
  currentKind: SegmentKind | null;
  canOptimize: boolean;
  isOptimizing?: boolean;
  zoomScale: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitBed: () => void;
  onTogglePlay: () => void;
  onRestart: () => void;
  onScrub: (distMm: number) => void;
  onChangeSpeed: (speed: number) => void;
  onOptimize: () => void;
}

const SPEEDS = [0.5, 1, 2, 4, 8];

const KIND_LABELS: Record<SegmentKind, { label: string; colorClass: string }> = {
  lead_in: { label: 'Lead-in', colorClass: 'text-orange-700' },
  perimeter: { label: 'Contour cut', colorClass: 'text-blue-700' },
  bridge: { label: 'Corner bridge', colorClass: 'text-orange-700' },
  slit: { label: 'Hole slit', colorClass: 'text-amber-700' },
  loop: { label: 'Corner loop', colorClass: 'text-teal-700' },
  return: { label: 'Return', colorClass: 'text-slate-600' },
};

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0s';
  const rounded = Math.round(sec);
  const m = Math.floor(rounded / 60);
  const s = rounded % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

export function SimulationBar({
  toolpath,
  isPlaying,
  progressDistMm,
  speedMultiplier,
  currentPoint,
  currentKind,
  canOptimize,
  isOptimizing = false,
  zoomScale,
  onZoomIn,
  onZoomOut,
  onFitBed,
  onTogglePlay,
  onRestart,
  onScrub,
  onChangeSpeed,
  onOptimize,
}: SimulationBarProps) {
  const hasPath = toolpath.totalLengthMm > 0.1;
  const maxDist = Math.max(1, toolpath.totalLengthMm);
  const kindMeta = currentKind ? KIND_LABELS[currentKind] : null;

  return (
    <div className="shrink-0 flex flex-col gap-1.5 px-2 sm:px-4 pt-1.5 sm:pt-2 pb-[calc(0.375rem+env(safe-area-inset-bottom))] sm:pb-2 bg-white border-t border-slate-200 select-none">
      {/* Row 1: Transport + Speed + Progress Bar + right-aligned Zoom controls */}
      <div className="flex items-center justify-between gap-1.5 sm:gap-2 min-w-0">
        <div className="flex items-center gap-1 sm:gap-2 min-w-0 flex-1">
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={onTogglePlay}
              disabled={!hasPath}
              aria-label={isPlaying ? 'Pause simulation' : 'Play simulation'}
              className="w-8 h-9 sm:w-8 sm:h-8 inline-flex items-center justify-center rounded-md bg-orange-600 hover:bg-orange-700 disabled:bg-slate-200 disabled:text-slate-400 text-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500"
            >
              {isPlaying ? <Pause className="w-4 h-4 sm:w-3.5 sm:h-3.5" /> : <Play className="w-4 h-4 sm:w-3.5 sm:h-3.5 ml-0.5" />}
            </button>
            <button
              type="button"
              onClick={onRestart}
              disabled={!hasPath}
              aria-label="Restart simulation"
              title="Restart simulation"
              className="w-8 h-9 sm:w-8 sm:h-8 inline-flex items-center justify-center rounded-md border border-slate-200 text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:text-slate-300 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <RotateCcw className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
            </button>
          </div>

          {/* Compact tap-to-cycle speed control on mobile */}
          <button
            type="button"
            onClick={() => {
              const idx = SPEEDS.indexOf(speedMultiplier);
              const next = SPEEDS[(idx + 1) % SPEEDS.length];
              onChangeSpeed(next);
            }}
            aria-label={`Playback speed ${speedMultiplier}×, tap to cycle`}
            title="Tap to change playback speed"
            className="sm:hidden h-9 min-w-[36px] px-1.5 text-[11px] font-mono font-medium tabular-nums text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-md shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            {speedMultiplier}×
          </button>

          {/* Full speed selector on >= sm */}
          <div
            role="group"
            aria-label="Playback speed"
            className="hidden sm:flex items-center gap-0.5 p-0.5 bg-slate-100 rounded-md shrink-0"
          >
            {SPEEDS.map((spd) => (
              <button
                key={spd}
                type="button"
                aria-pressed={speedMultiplier === spd}
                onClick={() => onChangeSpeed(spd)}
                className={`px-1.5 py-1 text-[11px] font-mono tabular-nums rounded transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                  speedMultiplier === spd
                    ? 'bg-white text-slate-900 font-medium shadow-xs'
                    : 'text-slate-500 hover:text-slate-900'
                }`}
              >
                {spd}×
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5 min-w-[60px] flex-1 sm:max-w-[440px]">
            <input
              type="range"
              min={0}
              max={maxDist}
              step={Math.max(0.5, maxDist / 500)}
              value={Math.min(progressDistMm, maxDist)}
              disabled={!hasPath}
              aria-label="Simulation progress"
              onChange={(e) => onScrub(Number(e.target.value))}
              className="cad-slider flex-1 min-w-[56px] disabled:opacity-40"
            />
            <span className="hidden sm:inline font-mono text-[11px] text-slate-600 tabular-nums whitespace-nowrap shrink-0">
              {progressDistMm.toFixed(0)} / {toolpath.totalLengthMm.toFixed(0)} mm
            </span>
          </div>
        </div>

        <div
          role="group"
          aria-label="Canvas zoom controls"
          className="ml-auto inline-flex items-center h-9 sm:h-8 border border-slate-300 bg-white rounded-md overflow-hidden shrink-0"
        >
          <button
            type="button"
            onClick={onZoomOut}
            aria-label="Zoom out"
            title="Zoom out"
            className="inline-flex items-center justify-center h-full w-7 sm:w-auto sm:px-2 text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="px-1 sm:px-1.5 font-mono text-[10px] sm:text-[11px] tabular-nums text-slate-700 min-w-[32px] sm:min-w-[42px] text-center select-none">
            {Math.round(zoomScale * 100)}%
          </span>
          <button
            type="button"
            onClick={onZoomIn}
            aria-label="Zoom in"
            title="Zoom in"
            className="inline-flex items-center justify-center h-full w-7 sm:w-auto sm:px-2 text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onFitBed}
            aria-label="Fit bed to viewport"
            title="Fit bed (F)"
            className="inline-flex items-center justify-center h-full w-7 sm:w-auto sm:px-2 text-slate-600 hover:bg-slate-100 hover:text-slate-900 border-l border-slate-200 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Row 2: Live telemetry + right-aligned Optimize button directly below Zoom controls */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="relative min-w-0 flex-1">
          <div className="flex min-w-0 items-center justify-between sm:justify-start flex-nowrap overflow-x-auto sm:flex-wrap sm:overflow-visible gap-x-2 sm:gap-x-3 gap-y-1 text-[10px] sm:text-[11px] leading-tight pr-4 sm:pr-0">
            <div className="font-mono tabular-nums text-slate-700 whitespace-nowrap shrink-0">
              <span className="text-slate-500 mr-0.5">X</span>
              {currentPoint.x.toFixed(1)}
              <span className="text-slate-500 ml-1.5 mr-0.5">Y</span>
              {currentPoint.y.toFixed(1)}
              <span className="hidden sm:inline text-slate-500 ml-0.5">mm</span>
            </div>

            {kindMeta && (
              <span className={`hidden sm:inline font-medium whitespace-nowrap ${kindMeta.colorClass}`}>
                {kindMeta.label}
              </span>
            )}

            <div className="text-slate-500 font-mono tabular-nums whitespace-nowrap shrink-0">
              <span>Cut </span>
              <span className="text-slate-800">{toolpath.cutLengthMm.toFixed(0)}</span>
              <span className="hidden sm:inline text-slate-800"> mm</span>
              <span>
                {' '}· Br{' '}
                <span className="text-orange-700">
                  {(toolpath.bridgeLengthMm + toolpath.leadInLengthMm + toolpath.returnLengthMm).toFixed(0)}
                </span>
                <span className="hidden sm:inline text-orange-700"> mm</span>
              </span>
            </div>

            <div className="text-slate-600 font-mono tabular-nums whitespace-nowrap shrink-0">
              <span className={toolpath.sharpEntryCount === toolpath.totalParts && toolpath.totalParts > 0 ? 'text-emerald-700 font-medium' : 'text-amber-700 font-medium'}>
                {toolpath.sharpEntryCount}/{toolpath.totalParts}
              </span>
              <span className="font-sans text-slate-500 ml-1">sharp</span>
            </div>

            {toolpath.holeCount > 0 && (
              <span className="hidden sm:inline font-mono tabular-nums text-slate-600 whitespace-nowrap">
                {toolpath.holeCount} {toolpath.holeCount === 1 ? 'hole' : 'holes'}
              </span>
            )}

            {toolpath.detourCount > 0 && (
              <span className="hidden md:inline text-amber-700 font-medium whitespace-nowrap">
                {toolpath.detourCount} safe {toolpath.detourCount === 1 ? 'detour' : 'detours'}
              </span>
            )}

            <span className="font-mono tabular-nums text-slate-600 whitespace-nowrap shrink-0">
              ~{formatDuration(toolpath.estimatedTimeSec)}
            </span>
          </div>
          <div
            aria-hidden="true"
            className="sm:hidden pointer-events-none absolute inset-y-0 right-0 w-5 bg-gradient-to-l from-white to-transparent"
          />
        </div>

        <button
          type="button"
          onClick={onOptimize}
          disabled={!canOptimize || isOptimizing}
          title="Arrange parts and optimize cut path"
          className="ml-auto shrink-0 inline-flex items-center justify-center gap-1.5 h-9 sm:h-8 px-2.5 lg:px-3 text-xs font-semibold text-white bg-blue-700 border border-blue-700 hover:bg-blue-800 disabled:bg-slate-300 disabled:border-slate-300 disabled:text-slate-600 rounded-md transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          <Sparkles className="w-3.5 h-3.5 shrink-0" />
          <span>{isOptimizing ? 'Optimizing…' : 'Optimize'}</span>
          <span className="hidden lg:inline">{isOptimizing ? '' : 'Path'}</span>
        </button>
      </div>
    </div>
  );
}
