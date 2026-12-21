import { Pause, Play, RotateCcw } from 'lucide-react';
import type { ComputedToolpath, Point2D, SegmentKind } from '../types/cad';

interface SimulationBarProps {
  toolpath: ComputedToolpath;
  isPlaying: boolean;
  progressDistMm: number;
  speedMultiplier: number;
  currentPoint: Point2D;
  currentKind: SegmentKind | null;
  onTogglePlay: () => void;
  onRestart: () => void;
  onScrub: (distMm: number) => void;
  onChangeSpeed: (speed: number) => void;
}

const SPEEDS = [0.5, 1, 2, 4, 8];

const KIND_LABELS: Record<SegmentKind, { label: string; colorClass: string }> = {
  lead_in: { label: 'Lead-in', colorClass: 'text-orange-700' },
  perimeter: { label: 'Contour cut', colorClass: 'text-blue-700' },
  bridge: { label: 'Corner bridge', colorClass: 'text-orange-700' },
  slit: { label: 'Hole slit', colorClass: 'text-amber-700' },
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
  onTogglePlay,
  onRestart,
  onScrub,
  onChangeSpeed,
}: SimulationBarProps) {
  const hasPath = toolpath.totalLengthMm > 0.1;
  const maxDist = Math.max(1, toolpath.totalLengthMm);
  const kindMeta = currentKind ? KIND_LABELS[currentKind] : null;

  return (
    <div className="shrink-0 flex flex-col md:flex-row md:items-center gap-2 md:gap-4 px-3 sm:px-4 py-2 md:py-0 md:h-14 bg-white border-t border-slate-200 select-none">
      {/* Row 1 (Mobile) / Left (Desktop): Transport + Scrubber + Speed */}
      <div className="flex items-center gap-2.5 sm:gap-3 flex-1 min-w-0">
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onTogglePlay}
            disabled={!hasPath}
            aria-label={isPlaying ? 'Pause simulation' : 'Play simulation'}
            className="w-8 h-8 inline-flex items-center justify-center rounded-md bg-orange-600 hover:bg-orange-700 disabled:bg-slate-200 disabled:text-slate-400 text-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500"
          >
            {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
          </button>
          <button
            type="button"
            onClick={onRestart}
            disabled={!hasPath}
            aria-label="Restart simulation"
            title="Restart simulation"
            className="w-8 h-8 inline-flex items-center justify-center rounded-md border border-slate-200 text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:text-slate-300 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-2 sm:gap-3 flex-1 min-w-0">
          <input
            type="range"
            min={0}
            max={maxDist}
            step={Math.max(0.5, maxDist / 500)}
            value={Math.min(progressDistMm, maxDist)}
            disabled={!hasPath}
            aria-label="Simulation progress"
            onChange={(e) => onScrub(Number(e.target.value))}
            className="cad-slider flex-1 min-w-[60px] disabled:opacity-40"
          />
          <span className="hidden sm:inline font-mono text-[11px] text-slate-600 tabular-nums whitespace-nowrap shrink-0 w-[96px] text-right">
            {progressDistMm.toFixed(0)} / {toolpath.totalLengthMm.toFixed(0)} mm
          </span>
        </div>

        <div className="flex items-center gap-0.5 p-0.5 bg-slate-100 rounded-md shrink-0">
          {SPEEDS.map((spd) => (
            <button
              key={spd}
              type="button"
              onClick={() => onChangeSpeed(spd)}
              className={`px-1.5 sm:px-2 py-1 text-[11px] font-mono tabular-nums rounded transition-colors whitespace-nowrap shrink-0 ${
                speedMultiplier === spd
                  ? 'bg-white text-slate-900 font-medium shadow-xs'
                  : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              {spd}×
            </button>
          ))}
        </div>
      </div>

      <div className="hidden md:block h-6 w-px bg-slate-200 shrink-0" aria-hidden="true" />

      {/* Row 2 (Mobile) / Right (Desktop): Live wire coordinate & metrics */}
      <div className="flex items-center gap-2.5 sm:gap-4 text-[11px] shrink-0 overflow-x-auto whitespace-nowrap">
        <div className="font-mono tabular-nums text-slate-700">
          <span className="text-slate-400 mr-0.5">X</span>
          {currentPoint.x.toFixed(1)}
          <span className="text-slate-400 ml-1.5 mr-0.5">Y</span>
          {currentPoint.y.toFixed(1)}
          <span className="text-slate-400 ml-0.5">mm</span>
        </div>

        {kindMeta && (
          <>
            <span className="text-slate-300" aria-hidden="true">·</span>
            <span className={`font-medium ${kindMeta.colorClass}`}>{kindMeta.label}</span>
          </>
        )}

        <span className="text-slate-300" aria-hidden="true">·</span>
        <div className="text-slate-500 font-mono tabular-nums">
          <span>Cut </span>
          <span className="text-slate-800">{toolpath.cutLengthMm.toFixed(0)}</span>
          <span className="mx-1 text-slate-300">/</span>
          <span>Br </span>
          <span className="text-orange-700">
            {(toolpath.bridgeLengthMm + toolpath.leadInLengthMm + toolpath.returnLengthMm).toFixed(0)}
          </span>
          <span className="text-slate-400 ml-0.5">mm</span>
        </div>

        <span className="text-slate-300" aria-hidden="true">·</span>
        <div className="text-slate-600 font-mono tabular-nums">
          <span className={toolpath.sharpEntryCount === toolpath.totalParts && toolpath.totalParts > 0 ? 'text-emerald-700 font-medium' : 'text-amber-700 font-medium'}>
            {toolpath.sharpEntryCount}/{toolpath.totalParts}
          </span>
          <span className="font-sans text-slate-500 ml-1">sharp</span>
        </div>

        {toolpath.holeCount > 0 && (
          <>
            <span className="text-slate-300" aria-hidden="true">·</span>
            <span className="text-slate-600 font-mono tabular-nums">
              {toolpath.holeCount}{' '}
              <span className="font-sans text-slate-500">{toolpath.holeCount === 1 ? 'hole' : 'holes'}</span>
            </span>
          </>
        )}

        {toolpath.detourCount > 0 && (
          <>
            <span className="text-slate-300" aria-hidden="true">·</span>
            <span className="text-amber-700 font-medium">
              {toolpath.detourCount} safe {toolpath.detourCount === 1 ? 'detour' : 'detours'}
            </span>
          </>
        )}

        <span className="text-slate-300" aria-hidden="true">·</span>
        <span className="font-mono tabular-nums text-slate-600">
          ~{formatDuration(toolpath.estimatedTimeSec)}
        </span>
      </div>
    </div>
  );
}
