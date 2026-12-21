import { Download } from 'lucide-react';
import type { AppView } from '../types/cad';

interface TopBarProps {
  activeView: AppView;
  onChangeView: (view: AppView) => void;
  hasParts: boolean;
  onQuickExport: () => void;
}

const NAV_ITEMS: { id: AppView; label: string }[] = [
  { id: 'workspace', label: 'Workspace' },
  { id: 'export', label: 'Export' },
  { id: 'samples', label: 'Samples' },
];

export function TopBar({ activeView, onChangeView, hasParts, onQuickExport }: TopBarProps) {
  return (
    <header className="h-13 sm:h-14 shrink-0 flex items-center justify-between gap-2 sm:gap-8 px-3 sm:px-6 bg-white border-b border-slate-200 select-none">
      {/* Zone 1: Single text wordmark */}
      <button
        type="button"
        onClick={() => onChangeView('workspace')}
        className="text-sm sm:text-base font-semibold tracking-tight text-slate-900 whitespace-nowrap shrink-0 hover:text-blue-700 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded-sm"
      >
        ThermoPath
      </button>

      {/* Zone 2: Clean single-line text nav links */}
      <nav aria-label="Primary navigation" className="flex items-center gap-3.5 sm:gap-7 h-full">
        {NAV_ITEMS.map((item) => {
          const isActive = activeView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onChangeView(item.id)}
              className={`relative h-full flex items-center text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:text-blue-700 ${
                isActive ? 'text-slate-900' : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              {item.label}
              {isActive && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-blue-700" />
              )}
            </button>
          );
        })}
      </nav>

      {/* Zone 3: Single primary action */}
      <div className="flex items-center shrink-0">
        <button
          type="button"
          onClick={onQuickExport}
          disabled={!hasParts}
          className="inline-flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-4 py-1.5 sm:py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 disabled:text-slate-500 rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1"
        >
          <Download className="w-3.5 h-3.5" />
          <span>
            Export<span className="hidden sm:inline"> DXF / PLT</span>
          </span>
        </button>
      </div>
    </header>
  );
}
