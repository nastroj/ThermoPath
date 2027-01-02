import type { RefObject } from 'react';
import {
  Activity,
  AlertTriangle,
  Maximize2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { ComputedToolpath } from '../types/cad';

interface SimulationBarProps {
  toolpath: ComputedToolpath;
  isPlaying: boolean;
  progressDistMm: number;
  speedMultiplier: number;
  canOptimize: boolean;
  isOptimizing?: boolean;
  zoomScale: number;
  hasValidationIssues: boolean;
  hasRemnantWarning: boolean;
  statsOpen: boolean;
  statsButtonRef?: RefObject<HTMLButtonElement | null>;
  autoRotatePortrait: boolean;
  onToggleRotatePortrait: () => void;
  onOpenStats: () => void;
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

export function SimulationBar({
  toolpath,
  isPlaying,
  progressDistMm,
  speedMultiplier,
  canOptimize,
  isOptimizing = false,
  zoomScale,
  hasValidationIssues,
  hasRemnantWarning,
  statsOpen,
  statsButtonRef,
  autoRotatePortrait,
  onToggleRotatePortrait,
  onOpenStats,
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

  const pathStatsButton = (
    <button
      ref={statsButtonRef}
      type="button"
      onClick={onOpenStats}
      aria-pressed={statsOpen}
      aria-label={
        hasValidationIssues
          ? 'Open path stats and status (validation issues found)'
          : 'Open path stats and status'
      }
      title="View path lengths, remnant, validation, and simulation stats"
      className={`inline-flex items-center justify-center gap-1.5 h-9 sm:h-8 px-2 sm:px-2.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
        statsOpen
          ? 'border-blue-600 bg-blue-50 text-blue-800'
          : hasValidationIssues
            ? 'border-red-300 bg-red-50/80 text-red-800 hover:bg-red-100/70'
            : hasRemnantWarning
              ? 'border-amber-300 bg-amber-50/80 text-amber-900 hover:bg-amber-100/70'
              : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900'
      }`}
    >
      {hasValidationIssues || hasRemnantWarning ? (
        <AlertTriangle
          className={`w-3.5 h-3.5 shrink-0 ${hasValidationIssues ? 'text-red-600' : 'text-amber-600'}`}
          aria-hidden="true"
        />
      ) : (
        <Activity className="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true" />
      )}
      <span>Path Stats</span>
    </button>
  );

  return (
    <div className="shrink-0 flex flex-col md:flex-row md:items-center md:justify-between gap-1.5 sm:gap-2 px-2 sm:px-4 pt-1.5 sm:pt-2 pb-[calc(0.375rem+env(safe-area-inset-bottom))] sm:pb-2 bg-white border-t border-slate-200 select-none">
      {/* Transport + Speed + Progress Slider (+ Path Stats on mobile row 1) */}
      <div className="flex items-center gap-1 sm:gap-2 min-w-0 flex-1 justify-between md:justify-start">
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

        <input
          type="range"
          min={0}
          max={maxDist}
          step={Math.max(0.5, maxDist / 500)}
          value={Math.min(progressDistMm, maxDist)}
          disabled={!hasPath}
          aria-label="Simulation progress"
          onChange={(e) => onScrub(Number(e.target.value))}
          className="cad-slider flex-1 min-w-[50px] md:max-w-[360px] disabled:opacity-40"
        />

        {/* On mobile (< md), Path Stats button is placed on the right of Row 1, directly above Optimize */}
        <div className="md:hidden shrink-0">
          {pathStatsButton}
        </div>
      </div>

      {/* Footer Actions: 0°/90° + Zoom Controls + Optimize Path (and Path Stats on md+) */}
      <div className="flex items-center justify-between md:justify-end gap-1.5 sm:gap-2 shrink-0">
        <div className="hidden md:block shrink-0">
          {pathStatsButton}
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {/* Bed orientation rotation toggle (0° / 90°) */}
          <button
            type="button"
            onClick={onToggleRotatePortrait}
            aria-pressed={autoRotatePortrait}
            aria-label={
              autoRotatePortrait
                ? 'Bed view is rotated 90° for portrait — click to set upright (0°)'
                : 'Bed view is upright (0°) — click to rotate 90°'
            }
            title={
              autoRotatePortrait
                ? 'Bed view rotated 90° for portrait — click for upright (0°)'
                : 'Click to rotate bed 90°'
            }
            className={`inline-flex items-center justify-center gap-1 sm:gap-1.5 h-9 sm:h-8 px-2 sm:px-2.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
              autoRotatePortrait
                ? 'border-blue-600 bg-blue-50 text-blue-800'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            <RotateCw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span className="font-mono text-[11px] sm:text-xs tabular-nums">
              {autoRotatePortrait ? '90°' : '0°'}
            </span>
          </button>

          <div
            role="group"
            aria-label="Canvas zoom controls"
            className="inline-flex items-center h-9 sm:h-8 border border-slate-300 bg-white rounded-md overflow-hidden shrink-0"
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

        <button
          type="button"
          onClick={onOptimize}
          disabled={!canOptimize || isOptimizing}
          title="Arrange parts and optimize cut path"
          className="shrink-0 inline-flex items-center justify-center gap-1.5 h-9 sm:h-8 px-2.5 lg:px-3 text-xs font-semibold text-white bg-blue-700 border border-blue-700 hover:bg-blue-800 disabled:bg-slate-300 disabled:border-slate-300 disabled:text-slate-600 rounded-md transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          <Sparkles className="w-3.5 h-3.5 shrink-0" />
          <span>{isOptimizing ? 'Optimizing…' : 'Optimize'}</span>
          <span className="hidden sm:inline">{isOptimizing ? '' : 'Path'}</span>
        </button>
      </div>
    </div>
  );
}
