import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { cancelOptimize, onOptimizeProgress } from '../core/runOptimizeAsync';

interface OptimizeProgressModalProps {
  open: boolean;
  label: string;
  partCount: number;
}

export function OptimizeProgressModal({
  open,
  label,
  partCount,
}: OptimizeProgressModalProps) {
  const [elapsedMs, setElapsedMs] = useState(0);

  const [progress, setProgress] = useState(0);

  useEffect(() => {
    setProgress(0);
    onOptimizeProgress(open ? setProgress : null);
    return () => onOptimizeProgress(null);
  }, [open]);

  useEffect(() => {
    if (!open) {
      setElapsedMs(0);
      return;
    }
    const start = performance.now();
    const timer = window.setInterval(() => {
      setElapsedMs(Math.round(performance.now() - start));
    }, 80);
    return () => window.clearInterval(timer);
  }, [open]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="optimize-progress-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/35 backdrop-blur-[2px]"
    >
      <div className="w-full max-w-sm bg-white border border-slate-200 rounded-lg shadow-xl p-5 space-y-4">
        <div className="flex items-start gap-3.5">
          <div className="w-9 h-9 rounded-md bg-blue-50 border border-blue-100 flex items-center justify-center shrink-0">
            <Loader2 className="w-5 h-5 text-blue-700 animate-spin" />
          </div>
          <div className="min-w-0 flex-1">
            <h2
              id="optimize-progress-title"
              className="text-sm font-semibold text-slate-900 leading-snug"
            >
              Optimizing cutting path…
            </h2>
            <p className="text-xs text-slate-500 mt-1 leading-relaxed">
              {label}
              {partCount > 0 && (
                <>
                  {' '}
                  · <span className="font-mono tabular-nums">{partCount}</span>{' '}
                  {partCount === 1 ? 'part' : 'parts'}
                </>
              )}
            </p>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
            <div
              className="h-full rounded-full bg-blue-700 transition-[width]"
              style={{ width: `${Math.max(3, progress * 100)}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-[11px] text-slate-500 tabular-nums">
            <span>Nesting sheet & routing non-crossing bridges</span>
            <span className="font-mono text-slate-700">
              {(elapsedMs / 1000).toFixed(1)}s
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={cancelOptimize}
          className="w-full py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-100"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
