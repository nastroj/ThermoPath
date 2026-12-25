import { ArrowLeft, ArrowRight } from 'lucide-react';
import { SAMPLE_SETS } from '../core/samples';
import { getWorldHoles, getWorldPoints } from '../core/geometry';
import type { Point2D, SampleSet } from '../types/cad';

interface SamplesViewProps {
  minCornerAngleDeg: number;
  isOptimizing?: boolean;
  onLoadSample: (sample: SampleSet, autoOptimize: boolean) => void;
  onBackToWorkspace?: () => void;
}

function SampleThumbnail({ sample, minCornerAngleDeg }: { sample: SampleSet; minCornerAngleDeg: number }) {
  const parts = sample.buildParts(minCornerAngleDeg);
  const w = sample.bedPreset.width;
  const h = sample.bedPreset.height;

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      className="w-full h-auto bg-white border-b border-slate-200 block"
      role="img"
      aria-label={`${sample.title} vector preview`}
    >
      {/* Subtle drafting grid lines */}
      <g stroke="#f1f5f9" strokeWidth="4">
        {[250, 500, 750, 1000].map((x) => (
          <line key={x} x1={x} y1={0} x2={x} y2={h} />
        ))}
        {[150, 300, 450].map((y) => (
          <line key={y} x1={0} y1={y} x2={w} y2={y} />
        ))}
      </g>
      {parts.map((part) => {
        const ringToPath = (pts: Point2D[]) =>
          pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${(h - p.y).toFixed(1)}`).join(' ') + ' Z';
        const d = [getWorldPoints(part), ...getWorldHoles(part)].map(ringToPath).join(' ');
        return (
          <path
            key={part.id}
            d={d}
            fill="rgba(29, 78, 216, 0.08)"
            fillRule="evenodd"
            stroke="#334155"
            strokeWidth="6"
            strokeLinejoin="round"
          />
        );
      })}
    </svg>
  );
}

export function SamplesView({
  minCornerAngleDeg,
  isOptimizing = false,
  onLoadSample,
  onBackToWorkspace,
}: SamplesViewProps) {
  return (
    <main className="flex-1 min-h-0 overflow-y-auto cad-scroll bg-slate-50">
      <div className="max-w-5xl mx-auto px-4 sm:px-8 py-5 sm:py-8 pb-[calc(1.5rem+env(safe-area-inset-bottom))]">
        <div className="border-b border-slate-200 pb-5 mb-6 sm:mb-8">
          {onBackToWorkspace && (
            <button
              type="button"
              onClick={onBackToWorkspace}
              className="inline-flex items-center gap-1.5 mb-3 h-8 px-2.5 -ml-0.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 hover:text-slate-900 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
              Back to Workspace
            </button>
          )}
          <h1 className="text-xl font-semibold tracking-tight text-slate-900">Sample Job Library</h1>
          <p className="text-sm text-slate-500 mt-1">
            Load ready-made foam cutting layouts to test left-strip nesting and corner-to-corner chaining.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 items-stretch">
          {SAMPLE_SETS.map((sample) => (
            <article
              key={sample.id}
              className="flex flex-col bg-white border border-slate-200 rounded-md overflow-hidden"
            >
              <SampleThumbnail sample={sample} minCornerAngleDeg={minCornerAngleDeg} />
              <div className="p-5 flex-1 flex flex-col">
                <div className="text-xs text-slate-500 mb-1.5">
                  {sample.category}
                  <span className="mx-1.5 text-slate-300">·</span>
                  <span className="font-mono tabular-nums">{sample.partCount} parts</span>
                  {sample.holeCount ? (
                    <>
                      <span className="mx-1.5 text-slate-300">·</span>
                      <span className="font-mono tabular-nums">{sample.holeCount} holes</span>
                    </>
                  ) : null}
                </div>
                <h2 className="text-sm font-semibold text-slate-900">{sample.title}</h2>
                <p className="text-xs text-slate-600 leading-relaxed mt-2 flex-1">
                  {sample.description}
                </p>

                <div className="flex items-center gap-2 mt-5 pt-4 border-t border-slate-100">
                  <button
                    type="button"
                    disabled={isOptimizing}
                    onClick={() => onLoadSample(sample, false)}
                    className="flex-1 min-h-[40px] sm:min-h-0 py-2 px-3 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-md transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                  >
                    Load raw
                  </button>
                  <button
                    type="button"
                    disabled={isOptimizing}
                    onClick={() => onLoadSample(sample, true)}
                    className="flex-1 min-h-[40px] sm:min-h-0 inline-flex items-center justify-center gap-1.5 py-2 px-3 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 disabled:text-slate-500 rounded-md transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                  >
                    Optimize
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </article>
          ))}
        </div>
      </div>
    </main>
  );
}
