import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  CheckSquare,
  ChevronDown,
  Copy,
  Crosshair,
  Download,
  File as FileIcon,
  FilePlus2,
  Group,
  Hand,
  HelpCircle,
  Layers,
  LayoutGrid,
  ListOrdered,
  Lock,
  Magnet,
  MousePointer2,
  Redo2,
  Route,
  Settings2,
  SlidersHorizontal,
  Trash2,
  Undo2,
  Ungroup,
  Unlock,
  X,
} from 'lucide-react';
import { getCommonGroupInfo } from '../core/assembly';
import {
  GRID_INTERVAL_PRESETS,
  MAX_GRID_SNAP_MM,
  MIN_GRID_SNAP_MM,
  formatGridStepLabel,
} from '../core/gridSnap';
import { NumericInput } from './NumericInput';
import type {
  AppView,
  CanvasTool,
  ComputedToolpath,
  CustomTravelRouteEdit,
  GridSnapAlignMode,
  LayerVisibility,
  MachineSettings,
  PartContour,
} from '../types/cad';

interface TopBarProps {
  activeView: AppView;
  onChangeView: (view: AppView) => void;
  activeTool: CanvasTool;
  snapEnabled: boolean;
  gridSnapMm: number;
  gridSnapAlign?: GridSnapAlignMode;
  layers: LayerVisibility;
  onChangeTool: (tool: CanvasTool) => void;
  onToggleSnap: () => void;
  onUpdateGridSnap?: (
    patch: Partial<Pick<MachineSettings, 'snapEnabled' | 'gridSnapMm' | 'gridSnapAlign'>>,
  ) => void;
  onToggleLayer: (key: keyof LayerVisibility) => void;
  parts: PartContour[];
  selectedPartIds: string[];
  multiSelectMode: boolean;
  toolpath: ComputedToolpath;
  routeEdit: CustomTravelRouteEdit | null;
  canUndo: boolean;
  canRedo: boolean;
  isOptimizing?: boolean;
  onNewFile: () => void;
  onImportFiles: (files: FileList | File[]) => void;
  onUndo: () => void;
  onRedo: () => void;
  onSelectPart: (partId: string | null) => void;
  onToggleSelectPart: (partId: string) => void;
  onSelectAllParts: () => void;
  onToggleMultiSelectMode: () => void;
  onSetMultiSelectMode: (active: boolean) => void;
  onGroupSelected: () => void;
  onUngroupSelected: () => void;
  onLockSelected: (locked: boolean) => void;
  onDuplicateSelected: () => void;
  onDeleteSelected: () => void;
  onMoveOrder: (partId: string, dir: -1 | 1) => void;
  onEditTravelRoute: (fromPartId: string, toPartId: string) => void;
  onToggleLock: (partId: string) => void;
  onDeletePart: (partId: string) => void;
  onQuickExport: () => void;
  optionsOpen: boolean;
  onToggleOptions: () => void;
  propertiesOpen?: boolean;
  onOpenProperties: (partId?: string) => void;
  optionsButtonRef?: RefObject<HTMLButtonElement | null>;
}

const LAYER_ITEMS: { key: keyof LayerVisibility; label: string }[] = [
  { key: 'parts', label: 'Parts Geometry' },
  { key: 'bridges', label: 'Toolpath & Bridges' },
  { key: 'corners', label: 'Corner Markers' },
  { key: 'centerOfGravity', label: 'Center of Gravity' },
  { key: 'directionArrows', label: 'Direction Arrows' },
  { key: 'labels', label: 'Cut Order Index' },
  { key: 'ghostOriginal', label: 'Original Position' },
];

const SHORTCUTS: { keys: string; desc: string }[] = [
  { keys: 'V', desc: 'Select & move tool' },
  { keys: 'C', desc: 'Pick entry corner tool' },
  { keys: 'H / Space', desc: 'Pan canvas' },
  { keys: 'G', desc: 'Toggle snap to grid' },
  { keys: 'F', desc: 'Fit bed to viewport' },
  { keys: 'Ctrl / ⌘ + Click', desc: 'Toggle part in selection' },
  { keys: 'Shift + Drag', desc: 'Marquee box select' },
  { keys: 'Ctrl / ⌘ + G', desc: 'Group selected parts' },
  { keys: 'Ctrl / ⌘ + Shift + G', desc: 'Ungroup selection' },
  { keys: 'Arrow keys', desc: 'Nudge selected part (Shift: 10×)' },
  { keys: 'Ctrl / ⌘ + Z', desc: 'Undo' },
  { keys: 'Ctrl / ⌘ + Shift + Z', desc: 'Redo' },
  { keys: 'Esc', desc: 'Clear selection or close dialog' },
];

const ROW_BTN_BASE =
  'inline-flex items-center justify-center gap-1.5 h-9 lg:h-8 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600';
const ICON_BTN_SIZE = 'w-9 lg:w-auto lg:px-2.5';
const BTN_IDLE =
  'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900 disabled:text-slate-400 disabled:border-slate-200 disabled:hover:bg-white';
const BTN_ACTIVE = 'border-blue-600 bg-blue-50 text-blue-800';

export function TopBar({
  activeView,
  onChangeView,
  activeTool,
  snapEnabled,
  gridSnapMm,
  gridSnapAlign = 'center',
  layers,
  onChangeTool,
  onToggleSnap,
  onUpdateGridSnap,
  onToggleLayer,
  parts,
  selectedPartIds,
  multiSelectMode,
  toolpath,
  routeEdit,
  canUndo,
  canRedo,
  isOptimizing = false,
  onNewFile,
  onImportFiles,
  onUndo,
  onRedo,
  onSelectPart,
  onToggleSelectPart,
  onSelectAllParts,
  onToggleMultiSelectMode,
  onSetMultiSelectMode,
  onGroupSelected,
  onUngroupSelected,
  onLockSelected,
  onDuplicateSelected,
  onDeleteSelected,
  onMoveOrder,
  onEditTravelRoute,
  onToggleLock,
  onDeletePart,
  onQuickExport,
  optionsOpen,
  onToggleOptions,
  propertiesOpen = false,
  onOpenProperties,
  optionsButtonRef,
}: TopBarProps) {
  const [sequenceOpen, setSequenceOpen] = useState(false);
  const [selectionOpen, setSelectionOpen] = useState(false);
  const [snapOpen, setSnapOpen] = useState(false);
  const [layersOpen, setLayersOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [confirmingNewFile, setConfirmingNewFile] = useState(false);
  const [popoverTopPx, setPopoverTopPx] = useState(96);
  const [popoverLeft, setPopoverLeft] = useState<{
    sequence: number;
    selection: number;
    snap: number;
    layers: number;
  }>({
    sequence: 8,
    selection: 8,
    snap: 8,
    layers: 8,
  });
  const headerRef = useRef<HTMLElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const selectionPopoverRef = useRef<HTMLDivElement>(null);
  const snapPopoverRef = useRef<HTMLDivElement>(null);
  const layersPopoverRef = useRef<HTMLDivElement>(null);
  const shortcutsPopoverRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const newFileModalRef = useRef<HTMLDivElement>(null);
  const cancelNewFileBtnRef = useRef<HTMLButtonElement>(null);
  const prevFocusedNewFileRef = useRef<HTMLElement | null>(null);

  const row2ScrollRef = useRef<HTMLDivElement>(null);

  const updatePopoverPositions = () => {
    if (typeof window === 'undefined') return;
    if (popoverRef.current) {
      const rect = popoverRef.current.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - 412);
      setPopoverLeft((p) => ({ ...p, sequence: Math.min(Math.max(8, rect.left), maxLeft) }));
    }
    if (selectionPopoverRef.current) {
      const rect = selectionPopoverRef.current.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - 300);
      setPopoverLeft((p) => ({ ...p, selection: Math.min(Math.max(8, rect.left), maxLeft) }));
    }
    if (snapPopoverRef.current) {
      const rect = snapPopoverRef.current.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - 280);
      setPopoverLeft((p) => ({ ...p, snap: Math.min(Math.max(8, rect.left), maxLeft) }));
    }
    if (layersPopoverRef.current) {
      const rect = layersPopoverRef.current.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - 224);
      setPopoverLeft((p) => ({ ...p, layers: Math.min(Math.max(8, rect.left), maxLeft) }));
    }
  };

  const handleToggleSequence = () => {
    const next = !sequenceOpen;
    if (next && popoverRef.current) {
      const rect = popoverRef.current.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - 412);
      setPopoverLeft((p) => ({ ...p, sequence: Math.min(Math.max(8, rect.left), maxLeft) }));
    }
    setSelectionOpen(false);
    setSnapOpen(false);
    setLayersOpen(false);
    setShortcutsOpen(false);
    setSequenceOpen(next);
  };

  const handleToggleSelection = () => {
    const nextOpen = !selectionOpen;
    if (nextOpen && selectionPopoverRef.current) {
      const rect = selectionPopoverRef.current.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - 300);
      setPopoverLeft((p) => ({ ...p, selection: Math.min(Math.max(8, rect.left), maxLeft) }));
    }
    setSequenceOpen(false);
    setSnapOpen(false);
    setLayersOpen(false);
    setShortcutsOpen(false);
    setSelectionOpen(nextOpen);
    if (nextOpen && !multiSelectMode) {
      if (activeTool !== 'select') onChangeTool('select');
      onSetMultiSelectMode(true);
    } else if (!nextOpen && multiSelectMode && selectedParts.length <= 1) {
      onSetMultiSelectMode(false);
    }
  };

  const handleToggleSnapMenu = () => {
    const nextOpen = !snapOpen;
    if (nextOpen && snapPopoverRef.current) {
      const rect = snapPopoverRef.current.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - 280);
      setPopoverLeft((p) => ({ ...p, snap: Math.min(Math.max(8, rect.left), maxLeft) }));
    }
    setSequenceOpen(false);
    setSelectionOpen(false);
    setLayersOpen(false);
    setShortcutsOpen(false);
    setSnapOpen(nextOpen);
  };

  const handleToggleLayers = () => {
    const nextOpen = !layersOpen;
    if (nextOpen && layersPopoverRef.current) {
      const rect = layersPopoverRef.current.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - 224);
      setPopoverLeft((p) => ({ ...p, layers: Math.min(Math.max(8, rect.left), maxLeft) }));
    }
    setSequenceOpen(false);
    setSelectionOpen(false);
    setSnapOpen(false);
    setShortcutsOpen(false);
    setLayersOpen(nextOpen);
  };

  useEffect(() => {
    if (!sequenceOpen && !selectionOpen && !snapOpen && !layersOpen) return;
    const scrollEl = row2ScrollRef.current;
    if (!scrollEl) return;
    scrollEl.addEventListener('scroll', updatePopoverPositions, { passive: true });
    window.addEventListener('resize', updatePopoverPositions, { passive: true });
    return () => {
      scrollEl.removeEventListener('scroll', updatePopoverPositions);
      window.removeEventListener('resize', updatePopoverPositions);
    };
  }, [sequenceOpen, selectionOpen, snapOpen, layersOpen]);

  useLayoutEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const measure = () => {
      setPopoverTopPx(Math.ceil(el.getBoundingClientRect().bottom) + 4);
    };
    measure();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    ro?.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [activeView]);

  useEffect(() => {
    if (!sequenceOpen && !selectionOpen && !snapOpen && !layersOpen && !shortcutsOpen) return;
    const handlePointerDown = (e: MouseEvent | PointerEvent) => {
      const target = e.target as Node;
      if (sequenceOpen && popoverRef.current && !popoverRef.current.contains(target)) {
        setSequenceOpen(false);
      }
      if (selectionOpen && selectionPopoverRef.current && !selectionPopoverRef.current.contains(target)) {
        setSelectionOpen(false);
      }
      if (snapOpen && snapPopoverRef.current && !snapPopoverRef.current.contains(target)) {
        setSnapOpen(false);
      }
      if (layersOpen && layersPopoverRef.current && !layersPopoverRef.current.contains(target)) {
        setLayersOpen(false);
      }
      if (
        shortcutsOpen &&
        shortcutsPopoverRef.current &&
        !shortcutsPopoverRef.current.contains(target)
      ) {
        setShortcutsOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSequenceOpen(false);
        setSelectionOpen(false);
        setSnapOpen(false);
        setLayersOpen(false);
        setShortcutsOpen(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [sequenceOpen, selectionOpen, snapOpen, layersOpen, shortcutsOpen]);

  useEffect(() => {
    if (!confirmingNewFile) return;
    prevFocusedNewFileRef.current = document.activeElement as HTMLElement | null;
    cancelNewFileBtnRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setConfirmingNewFile(false);
        return;
      }
      if (e.key === 'Tab') {
        const container = newFileModalRef.current;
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
      prevFocusedNewFileRef.current?.focus();
    };
  }, [confirmingNewFile]);

  useEffect(() => {
    if (parts.length === 0) setConfirmingNewFile((prev) => (prev ? false : prev));
  }, [parts.length]);

  const orderedParts = [...parts].sort((a, b) => a.order - b.order);
  const selectedIdSet = new Set(selectedPartIds);
  const selectedParts = orderedParts.filter((p) => selectedIdSet.has(p.id));
  const commonGroup = getCommonGroupInfo(parts, selectedPartIds);
  const allSelectedLocked =
    selectedParts.length > 0 && selectedParts.every((p) => p.locked);
  const reportByPart = new Map(toolpath.partReports.map((r) => [r.partId, r]));
  const closeMenus = () => {
    setSequenceOpen(false);
    setSelectionOpen(false);
    setSnapOpen(false);
    setLayersOpen(false);
    setShortcutsOpen(false);
  };

  return (
    <>
    <header ref={headerRef} className="relative z-40 shrink-0 bg-white border-b border-slate-200 select-none">
      {/* Row 1: Brand + primary file/history/export actions + Help */}
      <div className="flex items-center gap-1.5 sm:gap-2 px-2 sm:px-4 py-1.5 bg-slate-50/90">
        {/* Wordmark (acts as Home / Back to Workspace button) */}
        <button
          type="button"
          onClick={() => {
            closeMenus();
            onChangeView('workspace');
          }}
          title={activeView === 'workspace' ? 'ThermoPath Workspace' : 'Back to Workspace'}
          aria-label={activeView === 'workspace' ? 'ThermoPath Workspace' : 'Back to Workspace'}
          className={`inline-flex items-center gap-1.5 h-9 lg:h-8 px-1.5 -ml-1 text-sm sm:text-[15px] font-semibold tracking-tight whitespace-nowrap shrink-0 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
            activeView === 'workspace'
              ? 'text-slate-900 hover:text-blue-700'
              : 'text-blue-700 hover:bg-blue-50'
          }`}
        >
          {activeView !== 'workspace' && <ArrowLeft className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
          <span>ThermoPath</span>
        </button>

        <span className="hidden sm:block h-5 w-px bg-slate-200 shrink-0" aria-hidden="true" />

        {/* Scrollable middle action strip on narrow phones; full inline row on sm+ */}
        <div className="relative flex-1 min-w-0">
          <div className="flex flex-nowrap overflow-x-auto scrollbar-none items-center gap-1 sm:gap-1.5 py-0.5">
            {/* New file */}
            <button
              type="button"
              disabled={parts.length === 0 || isOptimizing}
              onClick={() => {
                closeMenus();
                setConfirmingNewFile(true);
              }}
              title="Clear bed and start a new file"
              aria-label="New file"
              className={`${ROW_BTN_BASE} ${ICON_BTN_SIZE} border-slate-300 bg-white text-slate-700 hover:bg-red-50 hover:text-red-700 hover:border-red-200 disabled:text-slate-400 disabled:border-slate-200 disabled:hover:bg-white`}
            >
              <FileIcon className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden lg:inline">New file</span>
            </button>

            {/* Import */}
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isOptimizing}
              title="Add SVG or DXF file"
              aria-label="Import SVG or DXF file"
              className={`${ROW_BTN_BASE} w-9 sm:w-auto sm:px-2.5 ${BTN_IDLE}`}
            >
              <FilePlus2 className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden sm:inline">Add file</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".svg,.dxf,image/svg+xml"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  setSequenceOpen(false);
                  onImportFiles(e.target.files);
                  e.target.value = '';
                }
              }}
            />

            {/* Samples */}
            <button
              type="button"
              onClick={() => {
                closeMenus();
                onChangeView(activeView === 'samples' ? 'workspace' : 'samples');
              }}
              aria-pressed={activeView === 'samples'}
              title={activeView === 'samples' ? 'Back to Workspace' : 'Browse sample job library'}
              aria-label={activeView === 'samples' ? 'Back to Workspace' : 'Sample job library'}
              className={`${ROW_BTN_BASE} w-9 md:w-auto md:px-2.5 ${
                activeView === 'samples' ? BTN_ACTIVE : BTN_IDLE
              }`}
            >
              <LayoutGrid className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden md:inline">Samples</span>
            </button>

            <span className="hidden sm:block h-5 w-px bg-slate-200 mx-0.5 shrink-0" aria-hidden="true" />

            {/* Undo & Redo */}
            <button
              type="button"
              onClick={onUndo}
              disabled={!canUndo || isOptimizing}
              title="Undo (Ctrl+Z)"
              aria-label="Undo"
              className={`${ROW_BTN_BASE} w-9 xl:w-auto xl:px-2.5 ${BTN_IDLE}`}
            >
              <Undo2 className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden xl:inline">Undo</span>
            </button>

            <button
              type="button"
              onClick={onRedo}
              disabled={!canRedo || isOptimizing}
              title="Redo (Ctrl+Shift+Z)"
              aria-label="Redo"
              className={`${ROW_BTN_BASE} w-9 xl:w-auto xl:px-2.5 ${BTN_IDLE}`}
            >
              <Redo2 className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden xl:inline">Redo</span>
            </button>

            <span className="hidden sm:block h-5 w-px bg-slate-200 mx-0.5 shrink-0" aria-hidden="true" />

            {/* Export */}
            <button
              type="button"
              onClick={() => {
                closeMenus();
                if (activeView === 'export') {
                  onChangeView('workspace');
                } else {
                  onQuickExport();
                }
              }}
              disabled={parts.length === 0 && activeView !== 'export'}
              aria-pressed={activeView === 'export'}
              title={activeView === 'export' ? 'Back to Workspace' : 'Export DXF / PLT cut file'}
              aria-label={activeView === 'export' ? 'Back to Workspace' : 'Export DXF / PLT cut file'}
              className={`${ROW_BTN_BASE} w-9 sm:w-auto sm:px-2.5 ${
                activeView === 'export' ? BTN_ACTIVE : BTN_IDLE
              }`}
            >
              <Download className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden sm:inline">Export</span>
            </button>
          </div>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-4 bg-gradient-to-l from-slate-50 to-transparent"
          />
        </div>

        {/* Right-aligned Help ? button in Row 1 */}
        <div ref={shortcutsPopoverRef} className="relative shrink-0 ml-auto z-30 pl-1.5 bg-slate-50/90">
          <button
            type="button"
            onClick={() => {
              setSequenceOpen(false);
              setSelectionOpen(false);
              setSnapOpen(false);
              setLayersOpen(false);
              setShortcutsOpen((o) => !o);
            }}
            aria-expanded={shortcutsOpen}
            aria-label="Keyboard shortcuts and help"
            title="Keyboard shortcuts & help"
            className={`${ROW_BTN_BASE} w-9 lg:w-8 ${
              shortcutsOpen ? BTN_ACTIVE : BTN_IDLE
            }`}
          >
            <HelpCircle className="w-3.5 h-3.5 shrink-0" />
          </button>
          {shortcutsOpen && (
            <div className="absolute right-0 top-full mt-1.5 w-72 max-w-[calc(100vw-1.5rem)] p-3 bg-white border border-slate-200 rounded-md shadow-xl z-50">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-semibold text-slate-900">Keyboard shortcuts & tips</span>
                <button
                  type="button"
                  onClick={() => setShortcutsOpen(false)}
                  aria-label="Close shortcuts"
                  className="min-h-[32px] min-w-[32px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-0.5 text-slate-500 hover:text-slate-900 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <dl className="space-y-1.5 text-[11px]">
                {SHORTCUTS.map((s) => (
                  <div key={s.keys} className="flex items-center justify-between gap-2">
                    <dt className="text-slate-600">{s.desc}</dt>
                    <dd className="font-mono text-[10px] px-1.5 py-0.5 bg-slate-100 border border-slate-200 rounded text-slate-700 whitespace-nowrap">
                      {s.keys}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </div>
      </div>

      {/* Row 2: CAD tool, snap, layer, orientation & zoom controls (Workspace only) */}
      {activeView === 'workspace' && (
        <div className="relative flex items-center gap-1.5 sm:gap-2 px-2 sm:px-4 py-1.5 border-t border-slate-200/80 bg-white">
          <div className="relative flex-1 min-w-0">
            <div ref={row2ScrollRef} className="flex flex-nowrap overflow-x-auto scrollbar-none items-center gap-1 sm:gap-1.5 py-0.5">
              {/* Cut Sequence */}
              <div ref={popoverRef} className="relative shrink-0">
                <button
                  type="button"
                  onClick={handleToggleSequence}
                  aria-expanded={sequenceOpen}
                  aria-label={`Cut Sequence (${parts.length})`}
                  title={`Cut Sequence (${parts.length} parts)`}
                  className={`${ROW_BTN_BASE} w-9 sm:w-auto sm:px-2.5 ${
                    sequenceOpen ? BTN_ACTIVE : BTN_IDLE
                  }`}
                >
                  <ListOrdered className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden sm:inline">Cut Sequence</span>
                  <span className="hidden sm:inline font-mono tabular-nums text-[11px] text-slate-500">
                    ({parts.length})
                  </span>
                  <ChevronDown
                    className={`hidden sm:inline w-3 h-3 text-slate-500 transition-transform ${sequenceOpen ? 'rotate-180' : ''}`}
                  />
                </button>

                {sequenceOpen && (
                  <div
                    style={{
                      top: popoverTopPx,
                      left: typeof window !== 'undefined' && window.innerWidth < 640 ? 8 : popoverLeft.sequence,
                      right: typeof window !== 'undefined' && window.innerWidth < 640 ? 8 : undefined,
                    }}
                    className="fixed sm:w-[396px] max-w-[calc(100vw-1rem)] bg-white border border-slate-200 rounded-md shadow-xl z-50 flex flex-col max-h-[min(70vh,460px)]"
                  >
                    <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-slate-200 shrink-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-semibold text-slate-900">Cut Sequence</span>
                        <span className="font-mono text-[11px] tabular-nums text-slate-500">
                          ({parts.length})
                        </span>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {orderedParts.length > 1 && selectedPartIds.length < orderedParts.length && (
                          <button
                            type="button"
                            onClick={onSelectAllParts}
                            className="text-[11px] font-medium text-blue-700 hover:underline whitespace-nowrap"
                          >
                            Select all
                          </button>
                        )}
                        {selectedPartIds.length > 0 && (
                          <button
                            type="button"
                            onClick={() => onSelectPart(null)}
                            className="text-[11px] text-slate-500 hover:text-slate-900 whitespace-nowrap"
                          >
                            Clear
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setSequenceOpen(false)}
                          aria-label="Close parts list"
                          className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 -mr-1 text-slate-500 hover:text-slate-900 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {orderedParts.length === 0 ? (
                      <p className="text-xs text-slate-500 px-3.5 py-6 text-center">
                        No contours loaded yet.
                      </p>
                    ) : (
                      <ul className="overflow-y-auto cad-scroll divide-y divide-slate-200/80">
                        {orderedParts.map((part, idx) => {
                          const isSelected = selectedIdSet.has(part.id);
                          const nextPart = orderedParts[idx + 1];
                          const routeToNext = nextPart ? part.customTravelRoutes?.[nextPart.id] : undefined;
                          const isEditingRoute =
                            routeEdit?.fromPartId === part.id && routeEdit?.toPartId === nextPart?.id;
                          const report = reportByPart.get(part.id);
                          const statusText =
                            report?.entryStatus === 'pinned_sharp'
                              ? 'Pinned'
                              : report?.entryStatus === 'pinned_smooth'
                                ? 'Pin smooth'
                                : report?.entryStatus === 'fallback_smooth'
                                  ? 'Smooth'
                                  : 'Sharp';
                          const statusColor =
                            report?.entryStatus === 'fallback_smooth' || report?.entryStatus === 'pinned_smooth'
                              ? 'text-amber-700'
                              : 'text-emerald-700';

                          return (
                            <li
                              key={part.id}
                              className={`flex items-center gap-1 px-2 min-h-[44px] sm:min-h-[40px] transition-colors ${
                                isSelected ? 'bg-blue-50/90' : 'hover:bg-slate-50'
                              }`}
                            >
                              <label className="min-h-[36px] min-w-[32px] sm:min-h-[28px] sm:min-w-[24px] inline-flex items-center justify-center shrink-0 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={isSelected}
                                  onChange={() => onToggleSelectPart(part.id)}
                                  aria-label={`Select ${part.name}`}
                                  className="accent-blue-700 rounded border-slate-300"
                                />
                              </label>
                              <button
                                type="button"
                                onClick={(e) => {
                                  if (e.ctrlKey || e.metaKey || multiSelectMode) {
                                    onToggleSelectPart(part.id);
                                    return;
                                  }
                                  onSelectPart(part.id);
                                  if (typeof window !== 'undefined' && window.innerWidth < 640) {
                                    setSequenceOpen(false);
                                  }
                                }}
                                aria-pressed={isSelected}
                                className="flex items-center gap-1.5 min-w-0 flex-1 py-1.5 px-1 text-left rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600"
                              >
                                <span className="w-5 font-mono text-[11px] tabular-nums text-slate-500 shrink-0">
                                  {idx + 1}
                                </span>
                                <span className="min-w-0 flex-1 block">
                                  <span className="block text-xs text-slate-800 truncate leading-tight">
                                    {part.name}
                                  </span>
                                  <span className="block text-[10px] text-slate-500 leading-tight tabular-nums truncate">
                                    <span className={statusColor}>{statusText}</span>
                                    <span className="mx-1 text-slate-300" aria-hidden="true">·</span>
                                    <span className="font-mono">{part.transform.rotationDeg.toFixed(0)}°</span>
                                    {part.groupName && (
                                      <>
                                        <span className="mx-1 text-slate-300" aria-hidden="true">·</span>
                                        <span className="text-blue-700 font-medium">{part.groupName}</span>
                                      </>
                                    )}
                                    {part.localHoles && part.localHoles.length > 0 && (
                                      <>
                                        <span className="mx-1 text-slate-300" aria-hidden="true">·</span>
                                        <span className="text-amber-700">
                                          {part.localHoles.length} {part.localHoles.length === 1 ? 'hole' : 'holes'}
                                        </span>
                                      </>
                                    )}
                                  </span>
                                </span>
                              </button>
                              <div className="flex items-center gap-0.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => onMoveOrder(part.id, -1)}
                                  disabled={idx === 0 || Boolean(routeEdit)}
                                  aria-label={`Move ${part.name} earlier`}
                                  title="Cut earlier"
                                  className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 text-slate-500 hover:text-slate-900 disabled:text-slate-300 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                                >
                                  <ArrowUp className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onMoveOrder(part.id, 1)}
                                  disabled={idx === orderedParts.length - 1 || Boolean(routeEdit)}
                                  aria-label={`Move ${part.name} later`}
                                  title="Cut later"
                                  className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 text-slate-500 hover:text-slate-900 disabled:text-slate-300 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                                >
                                  <ArrowDown className="w-3.5 h-3.5" />
                                </button>
                                {nextPart && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      onEditTravelRoute(part.id, nextPart.id);
                                      setSequenceOpen(false);
                                    }}
                                    disabled={Boolean(routeEdit && !isEditingRoute)}
                                    aria-label={`Edit travel route from ${part.name} to ${nextPart.name}`}
                                    title={
                                      isEditingRoute
                                        ? 'Currently editing this travel route'
                                        : routeToNext?.length
                                          ? `Edit custom route to ${nextPart.name}`
                                          : `Set custom route to ${nextPart.name}`
                                    }
                                    className={`min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 rounded disabled:text-slate-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                                      isEditingRoute || routeToNext?.length
                                        ? 'text-orange-700 bg-orange-50'
                                        : 'text-slate-500 hover:text-slate-900'
                                    }`}
                                  >
                                    <Route className="w-3.5 h-3.5" />
                                  </button>
                                )}
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setSequenceOpen(false);
                                      onOpenProperties(part.id);
                                    }}
                                    aria-label={`Properties for ${part.name}`}
                                    title={`Properties for ${part.name}`}
                                    className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 text-slate-500 hover:text-blue-700 hover:bg-blue-50 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                                  >
                                    <SlidersHorizontal className="w-3.5 h-3.5" />
                                  </button>
                                <button
                                  type="button"
                                  onClick={() => onToggleLock(part.id)}
                                  aria-label={part.locked ? `Unlock ${part.name}` : `Lock ${part.name}`}
                                  aria-pressed={part.locked}
                                  title={part.locked ? 'Unlock transform' : 'Lock transform'}
                                  className={`min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                                    part.locked ? 'text-blue-700' : 'text-slate-500 hover:text-slate-900'
                                  }`}
                                >
                                  {part.locked ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onDeletePart(part.id)}
                                  aria-label={`Remove ${part.name}`}
                                  title="Remove part"
                                  className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 text-slate-500 hover:text-red-700 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </div>

              <span className="hidden sm:block h-5 w-px bg-slate-200 mx-0.5 shrink-0" aria-hidden="true" />

              <button
                type="button"
                onClick={() => {
                  closeMenus();
                  onChangeTool('select');
                }}
                title="Select & Move (V)"
                aria-label="Select and Move"
                aria-pressed={activeTool === 'select'}
                className={`${ROW_BTN_BASE} w-9 sm:w-auto sm:px-2.5 ${
                  activeTool === 'select' ? BTN_ACTIVE : BTN_IDLE
                }`}
              >
                <MousePointer2 className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden sm:inline">Move</span>
              </button>

              <div ref={selectionPopoverRef} className="relative shrink-0">
                <button
                  type="button"
                  onClick={handleToggleSelection}
                  title="Selection and grouping actions"
                  aria-label="Multi-select parts"
                  aria-pressed={multiSelectMode}
                  aria-expanded={selectionOpen}
                  className={`${ROW_BTN_BASE} w-9 sm:w-auto sm:px-2.5 ${
                    multiSelectMode || selectionOpen ? BTN_ACTIVE : BTN_IDLE
                  }`}
                >
                  <CheckSquare className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden sm:inline">Multi</span>
                  {selectedParts.length > 0 && (
                    <span className="hidden sm:inline font-mono tabular-nums text-[11px] opacity-80">
                      ({selectedParts.length})
                    </span>
                  )}
                  <ChevronDown
                    className={`hidden sm:inline w-3 h-3 text-slate-500 transition-transform ${selectionOpen ? 'rotate-180' : ''}`}
                  />
                </button>

                {selectionOpen && (
                  <div
                    role="toolbar"
                    aria-label="Selection and grouping actions"
                    style={{
                      top: popoverTopPx,
                      left: typeof window !== 'undefined' && window.innerWidth < 640 ? 8 : popoverLeft.selection,
                      right: typeof window !== 'undefined' && window.innerWidth < 640 ? 8 : undefined,
                    }}
                    className="fixed sm:w-72 max-w-[calc(100vw-1rem)] bg-white border border-slate-200 rounded-md shadow-xl z-50 flex flex-col"
                  >
                    <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-slate-200">
                      <div className="min-w-0">
                        <span className="text-xs font-semibold text-slate-900">Selection &amp; Grouping</span>
                        <span className="ml-1.5 font-mono text-[11px] tabular-nums text-slate-500">
                          {selectedParts.length} {selectedParts.length === 1 ? 'part' : 'parts'}
                          {commonGroup.groupName ? ` · ${commonGroup.groupName}` : ''}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setSelectionOpen(false)}
                        aria-label="Close selection menu"
                        className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 -mr-1 text-slate-500 hover:text-slate-900 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <div className="p-2.5 space-y-2.5">
                      <label className="flex items-center gap-2 px-1 py-1 text-xs text-slate-700 hover:bg-slate-50 rounded cursor-pointer">
                        <input
                          type="checkbox"
                          checked={multiSelectMode}
                          onChange={onToggleMultiSelectMode}
                          className="accent-blue-700 rounded"
                        />
                        <span>Multi-select mode on canvas</span>
                      </label>

                      <div className="grid grid-cols-2 gap-1.5 border-t border-slate-100 pt-2">
                        {!commonGroup.groupId && (
                          <button
                            type="button"
                            disabled={selectedParts.length < 2}
                            onClick={onGroupSelected}
                            title="Group selected parts (Ctrl+G)"
                            className="inline-flex items-center justify-center gap-1.5 min-h-[36px] sm:min-h-[30px] px-2.5 text-xs font-medium rounded border border-blue-600 bg-blue-700 text-white hover:bg-blue-800 disabled:bg-slate-100 disabled:text-slate-400 disabled:border-slate-200 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                          >
                            <Group className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            <span>Group</span>
                          </button>
                        )}
                        {commonGroup.distinctGroupCount > 0 && (
                          <button
                            type="button"
                            onClick={onUngroupSelected}
                            title="Ungroup assembly (Ctrl+Shift+G)"
                            className="inline-flex items-center justify-center gap-1.5 min-h-[36px] sm:min-h-[30px] px-2.5 text-xs font-medium rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                          >
                            <Ungroup className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            <span>Ungroup</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={selectedParts.length === 0}
                          onClick={() => onLockSelected(!allSelectedLocked)}
                          aria-pressed={allSelectedLocked}
                          title={allSelectedLocked ? 'Unlock selected parts' : 'Lock selected parts'}
                          className={`inline-flex items-center justify-center gap-1.5 min-h-[36px] sm:min-h-[30px] px-2.5 text-xs font-medium rounded border whitespace-nowrap disabled:bg-slate-100 disabled:text-slate-400 disabled:border-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                            allSelectedLocked && selectedParts.length > 0
                              ? 'border-blue-600 bg-blue-50 text-blue-800'
                              : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100'
                          }`}
                        >
                          {allSelectedLocked ? (
                            <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          ) : (
                            <Unlock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          )}
                          <span>{allSelectedLocked && selectedParts.length > 0 ? 'Locked' : 'Lock'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={selectedParts.length === 0}
                          onClick={onDuplicateSelected}
                          aria-label="Duplicate selected parts"
                          title="Duplicate selected parts"
                          className="inline-flex items-center justify-center gap-1.5 min-h-[36px] sm:min-h-[30px] px-2.5 text-xs font-medium rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 disabled:bg-slate-100 disabled:text-slate-400 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                        >
                          <Copy className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          <span>Duplicate</span>
                        </button>
                        <button
                          type="button"
                          disabled={selectedParts.length === 0}
                          onClick={onDeleteSelected}
                          aria-label="Delete selected parts"
                          title="Delete selected parts"
                          className="inline-flex items-center justify-center gap-1.5 min-h-[36px] sm:min-h-[30px] px-2.5 text-xs font-medium rounded border border-slate-200 bg-white text-slate-700 hover:text-red-700 hover:bg-red-50 hover:border-red-200 disabled:bg-slate-100 disabled:text-slate-400 disabled:border-slate-200 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
                        >
                          <Trash2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          <span>Delete</span>
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-2 border-t border-slate-100 pt-2 px-0.5">
                        <button
                          type="button"
                          disabled={orderedParts.length === 0 || selectedParts.length === orderedParts.length}
                          onClick={onSelectAllParts}
                          className="text-[11px] font-medium text-blue-700 hover:underline disabled:text-slate-400 disabled:no-underline whitespace-nowrap"
                        >
                          Select all ({orderedParts.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectionOpen(false);
                            onOpenProperties();
                          }}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700 hover:underline whitespace-nowrap"
                        >
                          <SlidersHorizontal className="w-3 h-3 shrink-0" aria-hidden="true" />
                          <span>Properties</span>
                        </button>
                        <button
                          type="button"
                          disabled={selectedParts.length === 0 && !multiSelectMode}
                          onClick={() => {
                            onSelectPart(null);
                            onSetMultiSelectMode(false);
                            setSelectionOpen(false);
                          }}
                          aria-label="Clear selection"
                          className="text-[11px] text-slate-600 hover:text-slate-900 disabled:text-slate-400 whitespace-nowrap"
                        >
                          Clear selection
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => {
                  closeMenus();
                  onChangeTool('pan');
                }}
                title="Pan Bed (H / Space)"
                aria-label="Pan Bed"
                aria-pressed={activeTool === 'pan'}
                className={`${ROW_BTN_BASE} w-9 xl:w-auto xl:px-2.5 ${
                  activeTool === 'pan' ? BTN_ACTIVE : BTN_IDLE
                }`}
              >
                <Hand className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden xl:inline">Pan</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  closeMenus();
                  onChangeTool('corner');
                }}
                title="Pick Entry Corner (C)"
                aria-label="Pick Entry Corner"
                aria-pressed={activeTool === 'corner'}
                className={`${ROW_BTN_BASE} w-9 lg:w-auto lg:px-2.5 ${
                  activeTool === 'corner' ? BTN_ACTIVE : BTN_IDLE
                }`}
              >
                <Crosshair className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden lg:inline">Pick Corner</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  closeMenus();
                  onChangeTool('route');
                }}
                title="Route Waypoints"
                aria-label="Route Waypoints"
                aria-pressed={activeTool === 'route'}
                className={`${ROW_BTN_BASE} w-9 xl:w-auto xl:px-2.5 ${
                  activeTool === 'route'
                    ? 'border-orange-500 bg-orange-50 text-orange-800'
                    : BTN_IDLE
                }`}
              >
                <Route className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden xl:inline">Route</span>
              </button>

              <span className="hidden sm:block h-5 w-px bg-slate-200 mx-0.5 shrink-0" aria-hidden="true" />

              <div ref={snapPopoverRef} className="relative shrink-0 inline-flex items-center">
                <button
                  type="button"
                  onClick={() => {
                    closeMenus();
                    onToggleSnap();
                  }}
                  title={`Toggle ${formatGridStepLabel(gridSnapMm)} mm grid snap (G)`}
                  aria-label="Toggle grid snap"
                  aria-pressed={snapEnabled}
                  className={`${ROW_BTN_BASE} w-9 xl:w-auto xl:px-2.5 rounded-r-none ${
                    snapEnabled ? BTN_ACTIVE : BTN_IDLE
                  }`}
                >
                  <Magnet className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden xl:inline">Snap</span>
                  <span className="hidden xl:inline font-mono tabular-nums text-[11px] opacity-80">
                    {formatGridStepLabel(gridSnapMm)}mm
                  </span>
                </button>
                <button
                  type="button"
                  onClick={handleToggleSnapMenu}
                  aria-expanded={snapOpen}
                  aria-label="Grid snap interval"
                  title={`Configure grid interval (${formatGridStepLabel(gridSnapMm)} mm)`}
                  className={`inline-flex items-center justify-center h-9 lg:h-8 w-5 -ml-px border rounded-r-md transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                    snapOpen || snapEnabled ? BTN_ACTIVE : BTN_IDLE
                  }`}
                >
                  <ChevronDown
                    className={`w-3 h-3 transition-transform ${snapOpen ? 'rotate-180' : ''}`}
                  />
                </button>

                {snapOpen && (
                  <div
                    role="dialog"
                    aria-label="Grid snap settings"
                    style={{
                      top: popoverTopPx,
                      left: typeof window !== 'undefined' && window.innerWidth < 640 ? 8 : popoverLeft.snap,
                      right: typeof window !== 'undefined' && window.innerWidth < 640 ? 8 : undefined,
                    }}
                    className="fixed sm:w-68 max-w-[calc(100vw-1rem)] bg-white border border-slate-200 rounded-md shadow-xl z-50 flex flex-col"
                  >
                    <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-slate-200">
                      <span className="text-xs font-semibold text-slate-900">Grid &amp; Snap</span>
                      <button
                        type="button"
                        onClick={() => setSnapOpen(false)}
                        aria-label="Close grid snap settings"
                        className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 -mr-1 text-slate-500 hover:text-slate-900 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <div className="p-3 space-y-3">
                      <label className="flex items-center justify-between gap-2 text-xs text-slate-700 cursor-pointer">
                        <span className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={snapEnabled}
                            onChange={onToggleSnap}
                            className="accent-blue-700 rounded"
                          />
                          <span>Snap parts &amp; routes to grid</span>
                        </span>
                        <kbd className="font-mono text-[10px] px-1.5 py-0.5 bg-slate-100 border border-slate-200 rounded text-slate-600">
                          G
                        </kbd>
                      </label>

                      <div className="space-y-1.5 border-t border-slate-100 pt-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-medium text-slate-600">
                            Grid interval (mm)
                          </span>
                          <span className="font-mono text-[11px] tabular-nums text-slate-500">
                            {formatGridStepLabel(gridSnapMm)} mm
                          </span>
                        </div>
                        <div className="grid grid-cols-6 gap-1">
                          {GRID_INTERVAL_PRESETS.map((preset) => {
                            const active = Math.abs(gridSnapMm - preset) < 0.01;
                            return (
                              <button
                                key={preset}
                                type="button"
                                aria-pressed={active}
                                onClick={() => onUpdateGridSnap?.({ gridSnapMm: preset })}
                                className={`h-7 text-[11px] font-mono tabular-nums rounded border transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                                  active
                                    ? 'border-blue-600 bg-blue-50 text-blue-800 font-semibold'
                                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                                }`}
                              >
                                {preset}
                              </button>
                            );
                          })}
                        </div>
                        <label className="flex items-center gap-2 pt-1">
                          <span className="text-[11px] text-slate-600 whitespace-nowrap">
                            Custom (mm)
                          </span>
                          <NumericInput
                            aria-label="Custom grid interval (mm)"
                            min={MIN_GRID_SNAP_MM}
                            max={MAX_GRID_SNAP_MM}
                            step={1}
                            decimals={1}
                            fallbackValue={5}
                            value={gridSnapMm}
                            onCommit={(next) => onUpdateGridSnap?.({ gridSnapMm: next })}
                            className="w-full px-2 py-1 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                          />
                        </label>
                      </div>

                      <div className="space-y-1.5 border-t border-slate-100 pt-2.5">
                        <span className="text-[11px] font-medium text-slate-600 block">
                          Align reference
                        </span>
                        <div
                          role="group"
                          aria-label="Grid snap alignment reference"
                          className="grid grid-cols-3 p-0.5 bg-slate-100 border border-slate-200 rounded-md"
                        >
                          {(
                            [
                              { value: 'center', label: 'Center' },
                              { value: 'edges', label: 'Edges' },
                              { value: 'both', label: 'Both' },
                            ] as const
                          ).map((opt) => {
                            const active = gridSnapAlign === opt.value;
                            return (
                              <button
                                key={opt.value}
                                type="button"
                                aria-pressed={active}
                                onClick={() => onUpdateGridSnap?.({ gridSnapAlign: opt.value })}
                                className={`py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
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
                        <p className="text-[10px] text-slate-500 leading-snug">
                          {gridSnapAlign === 'edges'
                            ? 'Snaps part outer bounding edges flush to grid lines.'
                            : gridSnapAlign === 'both'
                              ? 'Snaps whichever center or outer edge is closest.'
                              : 'Snaps part center to grid lines (hold Alt for edges).'}
                        </p>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <div ref={layersPopoverRef} className="relative shrink-0">
                <button
                  type="button"
                  onClick={handleToggleLayers}
                  aria-expanded={layersOpen}
                  title="Layer visibility"
                  aria-label="Layer visibility"
                  className={`${ROW_BTN_BASE} w-9 sm:w-auto sm:px-2.5 ${
                    layersOpen ? BTN_ACTIVE : BTN_IDLE
                  }`}
                >
                  <Layers className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden sm:inline">Layers</span>
                  <ChevronDown
                    className={`hidden sm:inline w-3 h-3 text-slate-500 transition-transform ${layersOpen ? 'rotate-180' : ''}`}
                  />
                </button>
                {layersOpen && (
                  <div
                    style={{
                      top: popoverTopPx,
                      left: typeof window !== 'undefined' && window.innerWidth < 640 ? 8 : popoverLeft.layers,
                      right: typeof window !== 'undefined' && window.innerWidth < 640 ? 8 : undefined,
                    }}
                    className="fixed sm:w-52 py-1.5 px-2 bg-white border border-slate-200 rounded-md shadow-xl z-50"
                  >
                    {LAYER_ITEMS.map((item) => (
                      <label
                        key={item.key}
                        className="flex items-center gap-2 px-1.5 py-2 sm:py-1 text-xs text-slate-700 hover:bg-slate-50 rounded cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={layers[item.key]}
                          onChange={() => onToggleLayer(item.key)}
                          className="accent-blue-700 rounded"
                        />
                        <span>{item.label}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 right-0 w-4 bg-gradient-to-l from-white to-transparent"
            />
          </div>

          {/* Right-aligned Properties & Options actions */}
          <div className="flex items-center gap-1 sm:gap-1.5 ml-auto shrink-0 z-10 pl-2 bg-white">
            <button
              type="button"
              onClick={() => {
                closeMenus();
                onOpenProperties();
              }}
              disabled={isOptimizing}
              aria-label="Part properties"
              aria-pressed={propertiesOpen}
              title={
                selectedParts.length > 0
                  ? `Properties (${selectedParts.length} selected)`
                  : 'Open part & group properties'
              }
              className={`${ROW_BTN_BASE} px-2 sm:px-2.5 ${
                propertiesOpen ? BTN_ACTIVE : BTN_IDLE
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden sm:inline">Properties</span>
              {selectedParts.length > 0 && (
                <span className="font-mono tabular-nums text-[11px] opacity-80">
                  ({selectedParts.length})
                </span>
              )}
            </button>

            <button
              ref={optionsButtonRef}
              type="button"
              onClick={() => {
                closeMenus();
                onToggleOptions();
              }}
              disabled={isOptimizing}
              aria-label="Open options"
              aria-pressed={optionsOpen}
              title="Sheet, nesting, cutting, and preset options"
              className={`${ROW_BTN_BASE} px-2 sm:px-2.5 ${
                optionsOpen
                  ? BTN_ACTIVE
                  : 'border-blue-700 bg-blue-700 text-white hover:bg-blue-800 disabled:bg-slate-200 disabled:text-slate-400 disabled:border-slate-200'
              }`}
            >
              <Settings2 className="w-3.5 h-3.5 shrink-0" />
              <span>Options</span>
            </button>
          </div>
        </div>
      )}
    </header>
    {confirmingNewFile && (
      <div
        ref={newFileModalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-file-dialog-title"
        aria-describedby="new-file-dialog-desc"
        onClick={(e) => {
          if (e.target === e.currentTarget) setConfirmingNewFile(false);
        }}
        className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/35 backdrop-blur-[2px]"
      >
        <div className="w-full max-w-sm bg-white border border-slate-200 rounded-lg shadow-xl p-5 space-y-4">
          <div className="flex items-start gap-3.5">
            <div className="w-9 h-9 rounded-md bg-red-50 border border-red-100 flex items-center justify-center shrink-0">
              <FileIcon className="w-4 h-4 text-red-700" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <h2
                id="new-file-dialog-title"
                className="text-sm font-semibold text-slate-900 leading-snug"
              >
                Start a new file?
              </h2>
              <p
                id="new-file-dialog-desc"
                className="text-xs text-slate-600 mt-1 leading-relaxed"
              >
                This will clear all <span className="font-mono tabular-nums">{parts.length}</span>{' '}
                {parts.length === 1 ? 'part' : 'parts'} from the bed. You can restore them with Undo
                (Ctrl+Z).
              </p>
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              ref={cancelNewFileBtnRef}
              type="button"
              onClick={() => setConfirmingNewFile(false)}
              className="min-h-[38px] sm:min-h-0 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                onNewFile();
                setConfirmingNewFile(false);
                setSequenceOpen(false);
                if (activeView !== 'workspace') onChangeView('workspace');
              }}
              className="inline-flex items-center gap-1.5 min-h-[38px] sm:min-h-0 px-3.5 py-2 text-xs font-semibold text-white bg-red-700 hover:bg-red-800 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Clear bed</span>
            </button>
          </div>
        </div>
      </div>
    )}
    </>
  );
}
