# ThermoPath — Technical Architecture & Data Strategy

## 1. System Overview

ThermoPath is a **100% client-side CAD/CAM Single-Page Application** for arranging 2D parts and planning continuous hot-wire plotter toolpaths. There is no backend server, database, or external API dependency: geometry parsing, nesting, routing, toolpath validation, simulation, and DXF/PLT export all execute locally in the browser.

| Layer | Technology | Role |
| :--- | :--- | :--- |
| **UI & Styling** | React 19, TypeScript, Tailwind CSS v4, `lucide-react` | Workspace shell, modals, sidebars, lazy views |
| **Rendering** | HTML5 2D `<canvas>` + inline SVG previews | Interactive drafting bed, thumbnails, export preview |
| **Geometry** | Custom TypeScript + `clipper2-ts` (`inflatePathsD`) | Offsetting, kerf, polygon predicates, CoG, corner detection |
| **Acceleration** | `BoundingBoxSpatialIndex`, `FlatBoxRTree`, `Float64Array` + `WeakMap` caches | Broad-phase collision, clearance, and routing queries |
| **Concurrency** | Module Web Worker pool (`up to 4` workers) | Non-blocking wave-based nesting & optimization |
| **Persistence** | `window.localStorage` + JSON/DXF/PLT File I/O | Local job autosave, settings, presets, portable projects |
| **Build & Test** | Vite 8 (`base: './'`), `tsc --noEmit`, Node `--test` + `tsx` + `happy-dom` | Static bundle (GitHub Pages ready), unit & DOM tests |

---

## 2. Architecture & Component Diagram

```mermaid
flowchart TB
  subgraph Browser["Browser Runtime (100% Client-Side SPA)"]
    subgraph Shell["Application Orchestrator (src/App.tsx)"]
      State["Canonical State<br/>parts: PartContour[] · settings: MachineSettings<br/>selectedPartIds · multiSelectMode · routeEdit<br/>activeTool · layers · activeView · modals<br/>undoStack / redoStack (max 30)"]
      Derived["Memoized Pipeline<br/>computeToolpath(parts, settings)<br/>validateLayoutAndToolpath(parts, toolpath, settings)"]
      State --> Derived
    end

    subgraph UI["UI Components (src/components/)"]
      direction TB
      TopBar["TopBar.tsx<br/>Row 1: Brand, New File modal, Add File, Samples, Undo/Redo, Export, Help<br/>Row 2: Cut Sequence popover, Move, Multi popover, Pan, Corner, Route, Snap, Layers, Properties, Options"]
      Canvas["DraftingCanvas.tsx<br/>2D Canvas viewport: Pan/Zoom, Fit Bed, Portrait 90°,<br/>Marquee & Long-Press select, Assembly drag,<br/>Corner pinning, Waypoint routing, Sim wire"]
      SimBar["SimulationBar.tsx<br/>Play/Pause, Scrubber, Speed,<br/>Zoom controls, Auto-Optimize trigger"]
      Inspector["InspectorPanel.tsx (Options)<br/>Machine Bed · Nesting · Cutting & Precision<br/>ProjectAndPresets · Path Status & Alerts"]
      PropsModal["PropertiesModal.tsx<br/>Single-part, Multi-part & Grouped assembly<br/>Position/Angle, CoG, Resize, Flip, Lock,<br/>Group/Ungroup, QuantityControl, Corner Anchors"]
      ImportModal["ImportFileModal.tsx<br/>Staged SVG/DXF parse, Unit auto-detection,<br/>Proportional pre-import resize"]
      OptModal["OptimizeProgressModal.tsx<br/>Progress bar, elapsed timer, Cancel (Esc)"]
      LazyViews["React.lazy Views<br/>ExportView.tsx + SheetsPanel.tsx<br/>SamplesView.tsx (SVG thumbnails)"]
      SharedInputs["Shared Inputs<br/>NumericInput.tsx · QuantityControl.tsx · ProjectAndPresets.tsx"]
    end

    subgraph Core["Domain & Geometry Engine (src/core/)"]
      direction TB
      Ingest["Ingestion & Fixtures<br/>svgParser.ts · dxfParser.ts<br/>placement.ts · notoFont.ts · samples.ts"]
      Geo["Geometry & Assemblies<br/>geometry.ts (clipper2-ts, flat caches)<br/>assembly.ts (groups, rigid transforms, marquee)<br/>spatialIndex.ts (Uniform Grid & FlatBoxRTree)<br/>router.ts (visibility detour routing)"]
      CAM["Optimizer, Validation & Export<br/>optimizer.ts · optimizerNesting.ts<br/>optimizerOrdering.ts · optimizerPath.ts<br/>optimizerValidation.ts · pairing.ts<br/>sheets.ts · exporters.ts"]
    end

    subgraph Pool["Parallel Execution Layer"]
      Coord["runOptimizeAsync.ts<br/>Pool manager (1..4 workers),<br/>cancelEpoch, progress bus,<br/>rAF main-thread fallback"]
      Workers["optimizer.worker.ts (×1..4)<br/>Per-job WorkerJobInit cache<br/>Compact PartLayoutPatch[] messages"]
    end

    subgraph Storage["Local Persistence & File I/O"]
      LS["window.localStorage (storage.ts)<br/>thermopath_job_v1<br/>thermopath_machine_settings_v3<br/>thermopath_layers_v1<br/>thermopath_active_tool_v1<br/>thermopath_material_presets_v1"]
      IO["Client File I/O<br/>In: .svg, .dxf, .json project<br/>Out: DXF R12 (mm), HPGL/PLT (40 u/mm), .json"]
    end
  end

  TopBar & Canvas & SimBar & Inspector & PropsModal & ImportModal & LazyViews <--> State
  Derived --> Canvas & SimBar & Inspector & PropsModal & LazyViews
  PropsModal & Inspector --> SharedInputs
  OptModal <--> Coord
  ImportModal <--> Ingest
  Ingest & Derived --> Geo & CAM
  State <--> Coord
  Coord <--> Workers
  Workers --> CAM & Geo
  LazyViews --> CAM
  State <--> LS
  SharedInputs <--> LS
  ImportModal & LazyViews & SharedInputs <--> IO
```

---

## 3. Component & Module Breakdown

### UI Layer (`src/components/`)

| Component | Responsibility |
| :--- | :--- |
| **`App.tsx`** | Single source of truth for canonical state, undo/redo history, keyboard shortcuts (`Ctrl/⌘+Z/Y/G/A`, `Esc`), file staging, worker dispatch, playback `requestAnimationFrame` loop, and debounced persistence. |
| **`TopBar.tsx`** | Two-row CAD toolbar. Manages `Cut Sequence` (checkbox multi-select, reorder, route edit, per-row **Properties** button, lock, delete), `Multi` selection/grouping popover, `Layers` popover, keyboard help, `New file` confirmation dialog, **Properties** modal trigger, and **Options** drawer toggle. |
| **`DraftingCanvas.tsx`** | High-DPI HTML5 2D canvas handling coordinate transforms, grid snapping, portrait 90° view rotation, marquee box selection, long-press multi-select, rigid single/group dragging, corner pinning, custom travel waypoint placement, and live wire simulation cursor. |
| **`SimulationBar.tsx`** | Bottom control strip for hot-wire playback scrubbing, speed multiplier, canvas zoom/fit controls, and triggering Auto-Optimize. |
| **`InspectorPanel.tsx`** | **Options** sidebar (docked panel on `≥ 1024px`, accessible bottom-sheet drawer on mobile). Strictly scoped to global settings: **Machine Bed**, **Nesting**, **Cutting & Precision**, **Presets & Project**, and live **Path Status / Validation** alerts. |
| **`PropertiesModal.tsx`** | Accessible modal (`role="dialog"`, `aria-modal="true"`) containing all controls for a **single part, multi-part selection, or grouped assembly**: `X/Y/Angle`, `Center X/Y`, 90°/custom rotation, H/V flips, proportional/non-proportional resizing, `Group`/`Ungroup`, `Lock`, `Duplicate`, stacked-board `QuantityControl`, `Entry`/`Exit` corner pins, and an empty-selection part picker. |
| **`ImportFileModal.tsx`** | Pre-import staging dialog. Parses SVG/DXF, auto-selects detected units (`mm`, `cm`, `in`, `px96`, or `auto`), surfaces parser warnings, and scales batch dimensions proportionally or independently before bed placement. |
| **`OptimizeProgressModal.tsx`** | Modal overlay during background optimization displaying elapsed time, wave progress from `onOptimizeProgress`, and instant cancellation (`Esc` or button). |
| **`ExportView.tsx` & `SheetsPanel.tsx`** | Lazy-loaded export workspace for DXF R12 and HPGL/PLT output with SVG toolpath preview, validation blocking gate (`isExportBlocked`), and automatic multi-sheet splitting (`splitIntoSheets`). |
| **`SamplesView.tsx`** | Lazy-loaded sample job library rendering inline SVG thumbnails for built-in foam cutting and lettering fixtures. |
| **`NumericInput.tsx`** | Controlled numeric field supporting partial typing, decimal commas, clamping on commit, Arrow stepping, and single-history-entry `onFirstEditInFocus`. |
| **`QuantityControl.tsx`** | Calculates required cut positions from `piecesNeeded` and `1–3` stacked boards (`ceil(pieces / boards)`). |
| **`ProjectAndPresets.tsx`** | Material preset CRUD (`localStorage`) and full JSON project save/load. |

### Core Engine (`src/core/`)

| Module Group | Modules & Responsibility |
| :--- | :--- |
| **Parsing & Placement** | `svgParser.ts`, `dxfParser.ts` (handles DXF `INSERT` block expansion, `$INSUNITS`, skips text with warning), `placement.ts` (left-strip bed placement), `notoFont.ts` & `samples.ts`. |
| **Geometry & Indexing** | `geometry.ts` (polygon normalization CCW outer / CW holes, `clipper2-ts` kerf offsetting, corner detection, CoG centroid, `Float64Array` caches), `spatialIndex.ts` (allocation-free uniform grid + `FlatBoxRTree`), `router.ts` (offset-hull visibility detour routing), `assembly.ts` (group expansion, rigid center transforms, uniform vs. baked non-uniform scaling, marquee intersection). |
| **Optimization & Export** | `optimizer.ts` (orchestrator & patch extraction), `optimizerNesting.ts` (multi-strategy left-strip nesting), `optimizerOrdering.ts` (top-down order, bridge/CoG rotation refinement), `optimizerPath.ts` (single continuous toolpath, lead-ins, slits, corner loops, detours), `optimizerValidation.ts` (exact geometric validation), `pairing.ts` (paired part packing), `sheets.ts` (multi-sheet splitting & export gate), `exporters.ts` (DXF R12 / HPGL PLT writers). |

---

## 4. Parallel Optimization Pipeline (Web Worker Pool)

```mermaid
sequenceDiagram
  participant UI as App.tsx / OptimizeProgressModal
  participant Pool as runOptimizeAsync.ts
  participant W0 as Worker 0 (Coordinator)
  participant Wn as Workers 1..3

  UI->>Pool: runOptimizeAsync(parts, settings)
  Note over Pool: Trivial jobs (<=2 unlocked & <400 verts)<br/>or custom travel routes use single-worker mode.
  Pool->>W0: init_plan (with WorkerJobInit cache)
  Pool->>Wn: eval_before (concurrent baseline stats)
  W0-->>Pool: strategyIndices[]
  par Wave 1: Parallel Nesting
    Pool->>W0: pack_strategies (bucket A)
    Pool->>Wn: pack_strategies (buckets B..D)
  end
  Pool->>Pool: Deduplicate & select top <=3 candidate patches
  par Wave 2: Parallel Refinement
    Pool->>W0: refine_candidate (compact PartLayoutPatch[])
    Pool->>Wn: refine_candidate
  end
  opt Winning rotated layout exists
    Pool->>Wn: pack_pairs (concurrent)
    Pool->>W0: repack_refined
  end
  par Wave 3: Conditional Fallbacks
    Pool->>W0: optimize_variant (step90 ortho)
    Pool->>Wn: optimize_variant (unmirrored) + beforeStats
  end
  Pool->>W0: finalize_optimize (arbitrate best + summary)
  W0-->>Pool: { parts, summary }
  Pool-->>UI: Resolve result (or cancelEpoch terminates pool)
```

- **Minimal Serialization Overhead**: Full polygon vertex arrays (`WorkerJobInit`) are sent **once per worker per `jobKey`**. Intermediate waves exchange compact `PartLayoutPatch[]` (`id`, `order`, `transform`).
- **Cancellation & Resilience**: `cancelOptimize()` increments `cancelEpoch`, terminates all pool workers, and rejects pending promises with `OptimizeCancelledError`. Environments without `Worker` transparently fall back to `runOnMainThreadDeferred`.

---

## 5. Data Strategy & Persistence

### Storage Map

| Data Domain | Location / Key | Write Strategy | Schema & Migration |
| :--- | :--- | :--- | :--- |
| **Active Job (`PartContour[]`)** | `localStorage['thermopath_job_v1']` | 250 ms debounce + synchronous `pagehide` flush | JSON array validated for `localPoints` & `transform`. |
| **Machine Settings (`MachineSettings`)** | `localStorage['thermopath_machine_settings_v3']` | Immediate effect on change | Auto-migrates legacy `v2` key (resets export reference overlays to `false`); clamps numeric limits on load. |
| **Layer Visibility (`LayerVisibility`)** | `localStorage['thermopath_layers_v1']` | Immediate effect on change | Per-key boolean validation; defaults `ghostOriginal` to `false`. |
| **Active CAD Tool (`CanvasTool`)** | `localStorage['thermopath_active_tool_v1']` | Immediate effect on change | Accepts `pan` (default), `select`, `corner`; transient `route` mode is never persisted. |
| **Material Presets** | `localStorage['thermopath_material_presets_v1']` | Immediate on save/delete | `{ name, kerfWidthMm, feedRateMmPerSec, clearanceMm }[]`. |
| **Undo / Redo History** | In-memory (`App.tsx`) | On user commit / drag start | Capped at `MAX_HISTORY = 30`. Clones transform/route objects while sharing immutable `localPoints`/`localHoles`/`corners` references until resized. |
| **Transient UI & Viewport** | In-memory (`App.tsx` / refs) | Never persisted | `selectedPartIds`, `multiSelectMode`, `propertiesModalOpen`, `pendingImport`, `routeEdit`, pan/zoom matrix, simulation `progressDistMm`. |
| **Portable Project / CAM I/O** | User filesystem | On-demand download/upload | Project `.json` (`{ settings, parts }`, reloads state after import), AutoCAD R12 `.dxf` (mm, `CUT_PATH`), HPGL `.plt` (`40 u/mm`). |

### Key Data & Consistency Invariants

1. **Single Source of Truth**: `toolpath` and `validation` are purely derived via `useMemo` from `(parts, settings)`. Drafting canvas, Options status, simulation scrubber, and the Export gate can never drift out of sync.
2. **Broad-Phase Filter vs. Exact Authority**: `BoundingBoxSpatialIndex` and `FlatBoxRTree` act strictly as broad-phase accelerators; final overlap, clearance, bridge-crossing, and containment checks always execute exact polygon predicates (`docs/performance-benchmarks.md`).
3. **Storage Quota Safety**: All `localStorage` access is wrapped in `try/catch`; large undo snapshots stay strictly in RAM to prevent quota exhaustion on complex SVGs/DXFs.
4. **Export Safety Gate**: `isExportBlocked(validation)` disables DXF/PLT export when any part is out of bounds, overlaps/violates clearance, has a wire pass under an unfinished part, crosses a part with a bridge, or contains an unrouted transition.
5. **Group Behavior**: Grouping attaches shared `groupId` / `groupName` metadata on `PartContour` records so selection, dragging, rotating, flipping, and scaling act as a single assembly, while Auto-Optimize still optimizes unlocked parts individually unless locked.
