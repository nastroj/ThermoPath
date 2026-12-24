import { useEffect, useRef, useState } from 'react';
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
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);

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

  // Focus management, Escape to cancel, and focus trap while open
  useEffect(() => {
    if (!open) return;
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null;
    cancelBtnRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancelOptimize();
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

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      previouslyFocusedRef.current?.focus();
    };
  }, [open]);

  if (!open) return null;

  const percent = Math.round(Math.max(0, Math.min(1, progress)) * 100);

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="optimize-progress-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/35 backdrop-blur-[2px]"
    >
      <div className="w-full max-w-sm bg-white border border-slate-200 rounded-lg shadow-xl p-5 space-y-4">
        <div className="flex items-start gap-3.5">
          <div className="w-9 h-9 rounded-md bg-blue-50 border border-blue-100 flex items-center justify-center shrink-0">
            <Loader2
              className="w-5 h-5 text-blue-700 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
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
          <div
            role="progressbar"
            aria-label="Optimization progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className="relative h-1.5 w-full overflow-hidden rounded-full bg-slate-100"
          >
            <div
              className="h-full rounded-full bg-blue-700 transition-[width] motion-reduce:transition-none"
              style={{ width: `${Math.max(3, percent)}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-[11px] text-slate-500 tabular-nums">
            <span>Nesting sheet &amp; routing non-crossing bridges</span>
            <span className="font-mono text-slate-700">
              {(elapsedMs / 1000).toFixed(1)}s
            </span>
          </div>
        </div>
        <button
          ref={cancelBtnRef}
          type="button"
          onClick={cancelOptimize}
          className="w-full min-h-[40px] sm:min-h-0 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
