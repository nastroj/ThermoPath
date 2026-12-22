import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Crosshair,
  Hand,
  Layers,
  Magnet,
  Maximize2,
  MousePointer2,
  PanelRightClose,
  PanelRightOpen,
  Route,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  CanvasTool,
  ComputedToolpath,
  CustomTravelRouteEdit,
  LayerVisibility,
  MachineSettings,
  PartContour,
  Point2D,
  ValidationResult,
} from '../types/cad';
import {
  dist,
  getBoundingBox,
  getCandidateCorners,
  getOriginalWorldHoles,
  getOriginalWorldPoints,
  getPartCenterOfGravity,
  getWorldHoles,
  getWorldPoints,
  isPointInPolygon,
  normalizeAngleDeg,
  samplePointAtDistance,
} from '../core/geometry';

interface DraftingCanvasProps {
  parts: PartContour[];
  selectedPartId: string | null;
  settings: MachineSettings;
  toolpath: ComputedToolpath;
  validation: ValidationResult;
  activeTool: CanvasTool;
  layers: LayerVisibility;
  simulationDistMm: number;
  isSimulating: boolean;
  isDwelling?: boolean;
  isSidebarOpen: boolean;
  onToggleSidebar: () => void;
  onChangeTool: (tool: CanvasTool) => void;
  onToggleSnap: () => void;
  onToggleLayer: (key: keyof LayerVisibility) => void;
  onSelectPart: (partId: string | null) => void;
  onUpdatePartTransform: (partId: string, patch: Partial<PartContour['transform']>) => void;
  onBeginDragHistory: () => void;
  onPinCorner: (partId: string, cornerIndex: number, asExit: boolean) => void;
  routeEdit: CustomTravelRouteEdit | null;
  onAddRouteWaypoint: (point: Point2D) => boolean;
  onRemoveLastRouteWaypoint: () => void;
  onFinishTravelRoute: (action: 'save' | 'clear' | 'cancel') => void;
}

interface ViewState {
  scale: number; // px per mm
  panX: number; // screen px offset of world origin (0,0)
  panY: number;
}

const RULER_SIZE = 26;

function pickGridStep(scalePxPerMm: number): { major: number; minor: number } {
  const targetPx = 90;
  const rawMm = targetPx / Math.max(0.05, scalePxPerMm);
  const candidates = [5, 10, 20, 25, 50, 100, 200, 250, 500];
  let major = 100;
  for (const c of candidates) {
    if (c >= rawMm) {
      major = c;
      break;
    }
  }
  const minor = major >= 100 ? major / 5 : major >= 25 ? major / 5 : major / 2;
  return { major, minor };
}

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  from: Point2D,
  to: Point2D,
  size: number,
  color: string,
) {
  const ang = Math.atan2(to.y - from.y, to.x - from.x);
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - size * Math.cos(ang - 0.42), to.y - size * Math.sin(ang - 0.42));
  ctx.lineTo(to.x - size * Math.cos(ang + 0.42), to.y - size * Math.sin(ang + 0.42));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export function DraftingCanvas({
  parts,
  selectedPartId,
  settings,
  toolpath,
  validation,
  activeTool,
  layers,
  simulationDistMm,
  isSimulating,
  isDwelling = false,
  isSidebarOpen,
  onToggleSidebar,
  onChangeTool,
  onToggleSnap,
  onToggleLayer,
  onSelectPart,
  onUpdatePartTransform,
  onBeginDragHistory,
  onPinCorner,
  routeEdit,
  onAddRouteWaypoint,
  onRemoveLastRouteWaypoint,
  onFinishTravelRoute,
}: DraftingCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 900, height: 560 });
  const [view, setView] = useState<ViewState>({ scale: 0.65, panX: 64, panY: 500 });
  const [cursorMm, setCursorMm] = useState<Point2D | null>(null);
  const [hoverCorner, setHoverCorner] = useState<{
    partId: string;
    cornerIndex: number;
    turnAngleDeg: number;
    isSharp: boolean;
    screenPt: Point2D;
  } | null>(null);
  const [routeFeedback, setRouteFeedback] = useState<string | null>(null);
  const [layersOpen, setLayersOpen] = useState(false);
  const [spacePressed, setSpacePressed] = useState(false);
  const hasAutoFittedRef = useRef(false);

  const dragRef = useRef<
    | { kind: 'none' }
    | { kind: 'pan'; startX: number; startY: number; startPanX: number; startPanY: number }
    | {
        kind: 'move';
        partId: string;
        startMm: Point2D;
        origX: number;
        origY: number;
      }
    | {
        kind: 'rotate';
        partId: string;
        centerMm: Point2D;
        startAngleDeg: number;
        origRotDeg: number;
      }
  >({ kind: 'none' });

  const fitBedToView = useCallback(() => {
    const availW = Math.max(200, size.width - RULER_SIZE - 56);
    const availH = Math.max(200, size.height - RULER_SIZE - 76);
    const scale = Math.min(availW / settings.bedWidth, availH / settings.bedHeight);
    const clampedScale = Math.max(0.15, Math.min(4, scale));
    const bedPxW = settings.bedWidth * clampedScale;
    const bedPxH = settings.bedHeight * clampedScale;
    const panX = RULER_SIZE + (size.width - RULER_SIZE - bedPxW) * 0.5;
    const panY = RULER_SIZE + (size.height - RULER_SIZE + bedPxH) * 0.5;
    setView({ scale: clampedScale, panX, panY });
  }, [size.width, size.height, settings.bedWidth, settings.bedHeight]);

  // Observe container resize
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 50 && rect.height > 50) {
        const nextW = Math.floor(rect.width);
        const nextH = Math.floor(rect.height);
        setSize((prev) => (prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }));
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Auto-fit once container size settles
  useEffect(() => {
    if (!hasAutoFittedRef.current && size.width > 200 && size.height > 200) {
      hasAutoFittedRef.current = true;
      fitBedToView();
    }
  }, [size.width, size.height, fitBedToView]);

  // Keyboard shortcuts (Space pan, V select, C corner, F fit)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (e.code === 'Space') {
        setSpacePressed(true);
      } else if (e.key === 'v' || e.key === 'V') {
        onChangeTool('select');
      } else if (e.key === 'c' || e.key === 'C') {
        onChangeTool('corner');
      } else if (e.key === 'h' || e.key === 'H') {
        onChangeTool('pan');
      } else if (e.key === 'f' || e.key === 'F') {
        fitBedToView();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpacePressed(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [onChangeTool, fitBedToView]);

  const mmToScreen = useCallback(
    (p: Point2D): Point2D => ({
      x: view.panX + p.x * view.scale,
      y: view.panY - p.y * view.scale,
    }),
    [view],
  );

  const screenToMm = useCallback(
    (sx: number, sy: number): Point2D => ({
      x: (sx - view.panX) / view.scale,
      y: (view.panY - sy) / view.scale,
    }),
    [view],
  );

  const getRotateHandleScreen = useCallback(
    (part: PartContour): Point2D => {
      const wPts = getWorldPoints(part);
      const bb = getBoundingBox(wPts);
      const topMid = mmToScreen({ x: (bb.minX + bb.maxX) * 0.5, y: bb.maxY });
      return { x: topMid.x, y: topMid.y - 26 };
    },
    [mmToScreen],
  );

  // Main High-DPI Canvas Render Loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(size.width * dpr);
    canvas.height = Math.floor(size.height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 1. Subtle drafting-table backdrop outside bed
    ctx.fillStyle = '#f1f5f9';
    ctx.fillRect(0, 0, size.width, size.height);

    // 2. Machine Bed Sheet (crisp white paper surface)
    const bedBL = mmToScreen({ x: 0, y: 0 });
    const bedTR = mmToScreen({ x: settings.bedWidth, y: settings.bedHeight });
    const bedX = bedBL.x;
    const bedY = bedTR.y;
    const bedW = bedTR.x - bedBL.x;
    const bedH = bedBL.y - bedTR.y;

    ctx.save();
    ctx.shadowColor = 'rgba(15, 23, 42, 0.06)';
    ctx.shadowBlur = 12;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(bedX, bedY, bedW, bedH);
    ctx.restore();

    // Grid clipped inside bed
    const { major, minor } = pickGridStep(view.scale);
    ctx.save();
    ctx.beginPath();
    ctx.rect(bedX, bedY, bedW, bedH);
    ctx.clip();

    // Minor grid lines
    ctx.strokeStyle = '#f1f5f9';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= settings.bedWidth; x += minor) {
      const sx = Math.round(view.panX + x * view.scale) + 0.5;
      ctx.moveTo(sx, bedY);
      ctx.lineTo(sx, bedY + bedH);
    }
    for (let y = 0; y <= settings.bedHeight; y += minor) {
      const sy = Math.round(view.panY - y * view.scale) + 0.5;
      ctx.moveTo(bedX, sy);
      ctx.lineTo(bedX + bedW, sy);
    }
    ctx.stroke();

    // Major grid lines
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= settings.bedWidth; x += major) {
      const sx = Math.round(view.panX + x * view.scale) + 0.5;
      ctx.moveTo(sx, bedY);
      ctx.lineTo(sx, bedY + bedH);
    }
    for (let y = 0; y <= settings.bedHeight; y += major) {
      const sy = Math.round(view.panY - y * view.scale) + 0.5;
      ctx.moveTo(bedX, sy);
      ctx.lineTo(bedX + bedW, sy);
    }
    ctx.stroke();
    ctx.restore();

    // Bed border
    ctx.strokeStyle = '#64748b';
    ctx.lineWidth = 1.25;
    ctx.strokeRect(bedX, bedY, bedW, bedH);

    // Subtle vertical guillotine cut line highlighting reusable right-hand Styrodur remnant
    if (parts.length > 0) {
      let maxPartX = 0;
      for (const p of parts) {
        const bb = getBoundingBox(getWorldPoints(p));
        if (bb.maxX > maxPartX) maxPartX = bb.maxX;
      }
      const cutLineX = Math.min(
        settings.bedWidth,
        Math.ceil(maxPartX + Math.max(4, settings.clearanceMm)),
      );
      const remnantW = settings.bedWidth - cutLineX;
      if (remnantW >= 80) {
        const cutSx = mmToScreen({ x: cutLineX, y: 0 }).x;
        const remPxW = bedX + bedW - cutSx;
        ctx.save();
        ctx.fillStyle = 'rgba(16, 185, 129, 0.04)';
        ctx.fillRect(cutSx, bedY, remPxW, bedH);
        ctx.setLineDash([5, 5]);
        ctx.strokeStyle = 'rgba(5, 150, 105, 0.55)';
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(cutSx, bedY);
        ctx.lineTo(cutSx, bedY + bedH);
        ctx.stroke();
        ctx.setLineDash([]);
        if (remPxW >= 110) {
          ctx.font = '500 10px "IBM Plex Mono", monospace';
          ctx.fillStyle = 'rgba(4, 120, 87, 0.78)';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(
            `Remnant ${remnantW} × ${settings.bedHeight} mm`,
            cutSx + remPxW * 0.5,
            bedY + bedH * 0.5,
          );
        }
        ctx.restore();
      }
    }

    // Subtle bed dimension tag in bottom-right of sheet
    ctx.font = '500 10px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#94a3b8';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText(
      `Bed  ${settings.bedWidth} × ${settings.bedHeight} mm`,
      bedX + bedW - 4,
      bedY + bedH + 6,
    );

    const oobSet = new Set(validation.outOfBoundsPartIds);
    const overlapSet = new Set<string>();
    for (const pair of validation.overlappingPairs) {
      overlapSet.add(pair.partAId);
      overlapSet.add(pair.partBId);
    }
    const crossingSegSet = new Set(validation.bridgeCrossings.map((c) => c.segmentIndex));
    const reportByPart = new Map(toolpath.partReports.map((r) => [r.partId, r]));

    // 3. Original unoptimized ghost outlines
    if (layers.ghostOriginal) {
      for (const part of parts) {
        const moved =
          dist(part.transform, part.originalTransform) > 1.5 ||
          Math.abs(part.transform.rotationDeg - part.originalTransform.rotationDeg) > 0.5;
        if (!moved) continue;
        const origPts = getOriginalWorldPoints(part).map(mmToScreen);
        const origHoles = getOriginalWorldHoles(part).map((h) => h.map(mmToScreen));
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(100, 116, 139, 0.35)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        origPts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
        ctx.closePath();
        for (const hole of origHoles) {
          hole.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
          ctx.closePath();
        }
        ctx.stroke();
        ctx.restore();
      }
    }

    // 4. Parts geometry (with hollow inner holes via evenodd fill)
    if (layers.parts) {
      const sortedParts = [...parts].sort((a, b) => a.order - b.order);
      for (const part of sortedParts) {
        const wPts = getWorldPoints(part);
        const sPts = wPts.map(mmToScreen);
        const sHoles = getWorldHoles(part).map((h) => h.map(mmToScreen));
        const isSelected = part.id === selectedPartId;
        const hasError = oobSet.has(part.id) || overlapSet.has(part.id);

        ctx.save();
        ctx.beginPath();
        sPts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
        ctx.closePath();
        for (const hole of sHoles) {
          hole.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
          ctx.closePath();
        }

        if (hasError) {
          ctx.fillStyle = 'rgba(220, 38, 38, 0.08)';
          ctx.strokeStyle = '#dc2626';
          ctx.lineWidth = isSelected ? 2.2 : 1.5;
        } else if (isSelected) {
          ctx.fillStyle = 'rgba(29, 78, 216, 0.09)';
          ctx.strokeStyle = '#1d4ed8';
          ctx.lineWidth = 2;
        } else {
          ctx.fillStyle = 'rgba(15, 23, 42, 0.05)';
          ctx.strokeStyle = '#334155';
          ctx.lineWidth = 1.3;
        }
        ctx.fill('evenodd');
        ctx.stroke();
        ctx.restore();
      }
    }

    // 5. Continuous toolpath (bridges, lead-in, return, perimeters)
    if (layers.bridges && toolpath.segments.length > 0) {
      toolpath.segments.forEach((seg, segIdx) => {
        const isCrossing = crossingSegSet.has(segIdx);
        const isTravel = seg.kind === 'bridge' || seg.kind === 'lead_in' || seg.kind === 'return';
        const sPts = seg.points.map(mmToScreen);
        if (sPts.length < 2) return;

        ctx.save();
        ctx.beginPath();
        sPts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));

        if (isCrossing) {
          ctx.strokeStyle = '#dc2626';
          ctx.lineWidth = 2.1;
          ctx.setLineDash([6, 4]);
        } else if (seg.detoured) {
          ctx.strokeStyle = seg.kind === 'return' ? '#64748b' : '#d97706';
          ctx.lineWidth = 1.85;
          ctx.setLineDash([5, 3]);
        } else if (seg.kind === 'lead_in' || seg.kind === 'return') {
          ctx.strokeStyle = seg.kind === 'lead_in' ? '#ea580c' : '#64748b';
          ctx.lineWidth = 1.6;
          ctx.setLineDash([5, 4]);
        } else if (seg.kind === 'slit') {
          ctx.strokeStyle = '#b45309';
          ctx.lineWidth = 1.45;
          ctx.setLineDash([3, 3]);
        } else if (seg.kind === 'loop') {
          ctx.strokeStyle = '#0d9488';
          ctx.lineWidth = 1.55;
        } else if (seg.kind === 'bridge') {
          ctx.strokeStyle = '#ea580c';
          ctx.lineWidth = 1.9;
        } else {
          // Perimeter cut trace overlay
          ctx.strokeStyle = 'rgba(29, 78, 216, 0.52)';
          ctx.lineWidth = 1.4;
        }
        ctx.stroke();
        ctx.restore();

        // Subtle bend dots on obstacle-avoiding detours
        if (seg.detoured && sPts.length > 2) {
          ctx.save();
          ctx.fillStyle = seg.kind === 'return' ? '#64748b' : '#d97706';
          for (let i = 1; i < sPts.length - 1; i++) {
            ctx.beginPath();
            ctx.arc(sPts[i].x, sPts[i].y, 2.3, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
        }

        // Direction arrowhead placed on the longest actual sub-segment of the bridge
        if (layers.directionArrows && isTravel && sPts.length >= 2) {
          let bestA = sPts[0];
          let bestB = sPts[1];
          let bestLen = Math.hypot(bestB.x - bestA.x, bestB.y - bestA.y);
          for (let i = 1; i + 1 < sPts.length; i++) {
            const pA = sPts[i];
            const pB = sPts[i + 1];
            const len = Math.hypot(pB.x - pA.x, pB.y - pA.y);
            if (len > bestLen) {
              bestLen = len;
              bestA = pA;
              bestB = pB;
            }
          }
          if (bestLen > 24) {
            const mid = { x: (bestA.x + bestB.x) * 0.5, y: (bestA.y + bestB.y) * 0.5 };
            drawArrowHead(
              ctx,
              bestA,
              mid,
              7,
              isCrossing
                ? '#dc2626'
                : seg.detoured
                  ? seg.kind === 'return'
                    ? '#64748b'
                    : '#d97706'
                  : seg.kind === 'return'
                    ? '#64748b'
                    : '#ea580c',
            );
          }
        }
      });

      // Start origin anchor mark
      const sp = mmToScreen(toolpath.startPoint);
      ctx.save();
      ctx.fillStyle = '#ea580c';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.font = '600 9px "IBM Plex Mono", monospace';
      ctx.fillStyle = '#c2410c';
      ctx.textAlign = sp.x > bedX + bedW * 0.5 ? 'right' : 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText('START', sp.x + (sp.x > bedX + bedW * 0.5 ? -8 : 8), sp.y - 4);
      ctx.restore();
    }

    // 6. Sharp corner markers & active entry/exit vertices
    if (layers.corners) {
      for (const part of parts) {
        const wPts = getWorldPoints(part);
        const report = reportByPart.get(part.id);
        const candidates = getCandidateCorners(part);

        // Draw subtle candidate corner dots when Corner tool is active or part is selected
        if (activeTool === 'corner' || part.id === selectedPartId) {
          const candidateIndices = new Set(candidates.map((corner) => corner.index));
          if (activeTool === 'corner') {
            for (let index = 0; index < wPts.length; index++) {
              if (candidateIndices.has(index)) continue;
              const sp = mmToScreen(wPts[index]);
              ctx.save();
              ctx.fillStyle = 'rgba(100, 116, 139, 0.3)';
              ctx.beginPath();
              ctx.arc(sp.x, sp.y, 1.8, 0, Math.PI * 2);
              ctx.fill();
              ctx.restore();
            }
          }
          for (const c of candidates) {
            const sp = mmToScreen(wPts[c.index]);
            const isHovered =
              hoverCorner?.partId === part.id && hoverCorner.cornerIndex === c.index;
            ctx.save();
            ctx.fillStyle = c.isSharp ? 'rgba(5, 150, 105, 0.25)' : 'rgba(217, 119, 6, 0.25)';
            ctx.strokeStyle = c.isSharp ? '#059669' : '#d97706';
            ctx.lineWidth = isHovered ? 2.2 : 1.2;
            const r = isHovered ? 6 : 3.5;
            ctx.beginPath();
            if (c.isSharp) {
              ctx.moveTo(sp.x, sp.y - r);
              ctx.lineTo(sp.x + r, sp.y);
              ctx.lineTo(sp.x, sp.y + r);
              ctx.lineTo(sp.x - r, sp.y);
              ctx.closePath();
            } else {
              ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
            }
            ctx.fill();
            ctx.stroke();
            ctx.restore();
          }
        }

        if (routeEdit) {
          ctx.save();
          ctx.setLineDash([4, 3]);
          ctx.strokeStyle = '#ea580c';
          ctx.lineWidth = 1.8;
          ctx.fillStyle = '#ea580c';
          ctx.font = '600 10px "IBM Plex Mono", monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          routeEdit.waypoints.forEach((waypoint, index) => {
            const sp = mmToScreen(waypoint);
            ctx.beginPath();
            ctx.arc(sp.x, sp.y, 6, 0, Math.PI * 2);
            ctx.fill();
            ctx.setLineDash([]);
            ctx.fillStyle = '#ffffff';
            ctx.fillText(String(index + 1), sp.x, sp.y);
            ctx.fillStyle = '#ea580c';
            ctx.setLineDash([4, 3]);
          });
          ctx.restore();
        }

        // Draw active entry corner marker prominently
        if (report) {
          const entrySp = mmToScreen(wPts[report.entryCornerIndex]);
          const isPinned =
            report.entryStatus === 'pinned_sharp' || report.entryStatus === 'pinned_smooth';
          const isSmooth =
            report.entryStatus === 'fallback_smooth' || report.entryStatus === 'pinned_smooth';
          ctx.save();
          ctx.fillStyle = isSmooth ? '#d97706' : '#059669';
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.6;
          const r = isPinned ? 5.5 : 4.2;
          ctx.beginPath();
          if (isSmooth) {
            ctx.arc(entrySp.x, entrySp.y, r, 0, Math.PI * 2);
          } else {
            ctx.moveTo(entrySp.x, entrySp.y - r);
            ctx.lineTo(entrySp.x + r, entrySp.y);
            ctx.lineTo(entrySp.x, entrySp.y + r);
            ctx.lineTo(entrySp.x - r, entrySp.y);
            ctx.closePath();
          }
          ctx.fill();
          ctx.stroke();
          if (isPinned) {
            ctx.strokeStyle = '#0f172a';
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            ctx.arc(entrySp.x, entrySp.y, r + 3.2, 0, Math.PI * 2);
            ctx.stroke();
          }
          ctx.restore();

          // Distinct exit corner for Split Pass mode
          if (settings.cutStrategy === 'split_pass' && report.exitCornerIndex !== report.entryCornerIndex) {
            const exitSp = mmToScreen(wPts[report.exitCornerIndex]);
            ctx.save();
            ctx.fillStyle = '#1d4ed8';
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.rect(exitSp.x - 3.5, exitSp.y - 3.5, 7, 7);
            ctx.fill();
            ctx.stroke();
            ctx.restore();
          }
        }
      }

      // Corner dwell hold dots when cornerDwellMs > 0
      if (settings.cornerDwellMs > 0 && toolpath.dwellEvents.length > 0) {
        ctx.save();
        ctx.fillStyle = 'rgba(217, 119, 6, 0.25)';
        ctx.strokeStyle = '#d97706';
        ctx.lineWidth = 1.1;
        for (const ev of toolpath.dwellEvents) {
          const sp = mmToScreen(ev.point);
          ctx.beginPath();
          ctx.arc(sp.x, sp.y, 2.7, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    // 6.5. Center of Gravity (CoG) reticles + breakout plumb reference
    if (layers.centerOfGravity) {
      for (const part of parts) {
        const report = reportByPart.get(part.id);
        const cog = report?.centerOfGravity ?? getPartCenterOfGravity(part);
        const sp = mmToScreen(cog);
        const isSel = part.id === selectedPartId;

        ctx.save();
        // For selected part, show breakout finish plumb drop & horizontal lever arm
        if (isSel && report) {
          const finishSp = mmToScreen(report.entryPoint);
          const plumbSp = mmToScreen({ x: report.entryPoint.x, y: cog.y });
          ctx.setLineDash([3, 3]);
          ctx.strokeStyle = 'rgba(124, 58, 237, 0.5)';
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.moveTo(finishSp.x, finishSp.y);
          ctx.lineTo(plumbSp.x, plumbSp.y);
          ctx.lineTo(sp.x, sp.y);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Standard CAD CoG symbol: alternating filled quadrants + extended crosshair
        const r = isSel ? 6.5 : 5;
        const tick = r + 3.5;

        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.moveTo(sp.x - tick, sp.y);
        ctx.lineTo(sp.x + tick, sp.y);
        ctx.moveTo(sp.x, sp.y - tick);
        ctx.lineTo(sp.x, sp.y + tick);
        ctx.stroke();

        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#7c3aed';
        ctx.beginPath();
        ctx.moveTo(sp.x, sp.y);
        ctx.arc(sp.x, sp.y, r, -Math.PI * 0.5, 0);
        ctx.closePath();
        ctx.moveTo(sp.x, sp.y);
        ctx.arc(sp.x, sp.y, r, Math.PI * 0.5, Math.PI);
        ctx.closePath();
        ctx.fill();

        ctx.strokeStyle = '#5b21b6';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
        ctx.moveTo(sp.x - tick, sp.y);
        ctx.lineTo(sp.x + tick, sp.y);
        ctx.moveTo(sp.x, sp.y - tick);
        ctx.lineTo(sp.x, sp.y + tick);
        ctx.stroke();

        if (isSel) {
          ctx.font = '600 9px "IBM Plex Mono", monospace';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'top';
          ctx.fillStyle = '#ffffff';
          ctx.fillText('CoG', sp.x + r + 4, sp.y + 3);
          ctx.fillStyle = '#5b21b6';
          ctx.fillText('CoG', sp.x + r + 3, sp.y + 2);
        }
        ctx.restore();
      }
    }

    // 7. Sequence index labels on parts
    if (layers.labels) {
      const sortedParts = [...parts].sort((a, b) => a.order - b.order);
      for (const part of sortedParts) {
        const sp = mmToScreen({ x: part.transform.x, y: part.transform.y });
        ctx.save();
        ctx.font = '600 11px "IBM Plex Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const label = `${part.order + 1}`;
        const metrics = ctx.measureText(label);
        const bw = Math.max(18, metrics.width + 10);
        const bh = 18;
        ctx.fillStyle = part.id === selectedPartId ? '#1d4ed8' : 'rgba(255,255,255,0.9)';
        ctx.strokeStyle = part.id === selectedPartId ? '#1d4ed8' : '#cbd5e1';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(sp.x - bw * 0.5, sp.y - bh * 0.5, bw, bh, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = part.id === selectedPartId ? '#ffffff' : '#0f172a';
        ctx.fillText(label, sp.x, sp.y + 0.5);
        ctx.restore();
      }
    }

    // 8. Selected part bounding box & rotation handle
    if (selectedPartId && activeTool === 'select') {
      const sel = parts.find((p) => p.id === selectedPartId);
      if (sel) {
        const wPts = getWorldPoints(sel);
        const bb = getBoundingBox(wPts);
        const tl = mmToScreen({ x: bb.minX, y: bb.maxY });
        const br = mmToScreen({ x: bb.maxX, y: bb.minY });
        const handle = getRotateHandleScreen(sel);
        const topMid = { x: (tl.x + br.x) * 0.5, y: tl.y };

        ctx.save();
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = 'rgba(29, 78, 216, 0.55)';
        ctx.lineWidth = 1;
        ctx.strokeRect(tl.x - 4, tl.y - 4, br.x - tl.x + 8, br.y - tl.y + 8);
        ctx.setLineDash([]);

        // Rotation stem & knob
        ctx.beginPath();
        ctx.moveTo(topMid.x, topMid.y - 4);
        ctx.lineTo(handle.x, handle.y);
        ctx.strokeStyle = '#1d4ed8';
        ctx.lineWidth = 1.25;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(handle.x, handle.y, 5.5, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = '#1d4ed8';
        ctx.lineWidth = 2;
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }

    // 9. Animated Hot-Wire Cut Simulation Overlay
    if ((isSimulating || simulationDistMm > 0.1) && toolpath.polyline.length >= 2) {
      const clamped = Math.min(simulationDistMm, toolpath.totalLengthMm);
      const sample = samplePointAtDistance(toolpath.polyline, toolpath.cumulativeDist, clamped);

      // Already traversed path highlighted crisply in thermal orange
      ctx.save();
      ctx.strokeStyle = '#ea580c';
      ctx.lineWidth = 2.8;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      const first = mmToScreen(toolpath.polyline[0]);
      ctx.moveTo(first.x, first.y);
      for (let i = 1; i <= sample.vertexIndex && i < toolpath.polyline.length; i++) {
        const pt = mmToScreen(toolpath.polyline[i]);
        ctx.lineTo(pt.x, pt.y);
      }
      const tipScreen = mmToScreen(sample.point);
      ctx.lineTo(tipScreen.x, tipScreen.y);
      ctx.stroke();

      // Hot-wire cursor glow ring (expanded amber thermal dwell halo when pausing at a corner)
      if (isDwelling) {
        ctx.strokeStyle = '#d97706';
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.arc(tipScreen.x, tipScreen.y, 17, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = 'rgba(217, 119, 6, 0.26)';
        ctx.beginPath();
        ctx.arc(tipScreen.x, tipScreen.y, 15, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = 'rgba(234, 88, 12, 0.22)';
        ctx.beginPath();
        ctx.arc(tipScreen.x, tipScreen.y, 12, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.fillStyle = isDwelling ? '#d97706' : '#ea580c';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(tipScreen.x, tipScreen.y, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // 10. Hovered corner tooltip in Pick Corner mode
    if (hoverCorner && activeTool === 'corner') {
      const text = hoverCorner.isSharp
        ? `Sharp corner · ${hoverCorner.turnAngleDeg.toFixed(0)}° turn`
        : 'Outline vertex · smooth';
      ctx.save();
      ctx.font = '500 11px "IBM Plex Sans", sans-serif';
      const tw = ctx.measureText(text).width + 14;
      const tx = Math.min(size.width - tw - 8, hoverCorner.screenPt.x + 12);
      const ty = Math.max(RULER_SIZE + 8, hoverCorner.screenPt.y - 26);
      ctx.fillStyle = '#0f172a';
      ctx.beginPath();
      ctx.roundRect(tx, ty, tw, 22, 4);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, tx + 7, ty + 11);
      ctx.restore();
    }

    // 11. Precision millimeter rulers (top X axis & left Y axis)
    ctx.save();
    // Ruler strips background
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size.width, RULER_SIZE);
    ctx.fillRect(0, 0, RULER_SIZE, size.height);

    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, RULER_SIZE - 0.5);
    ctx.lineTo(size.width, RULER_SIZE - 0.5);
    ctx.moveTo(RULER_SIZE - 0.5, 0);
    ctx.lineTo(RULER_SIZE - 0.5, size.height);
    ctx.stroke();

    ctx.font = '400 10px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#64748b';
    ctx.strokeStyle = '#94a3b8';

    // X ticks
    const minWorldX = Math.floor(screenToMm(RULER_SIZE, 0).x / major) * major;
    const maxWorldX = Math.ceil(screenToMm(size.width, 0).x / major) * major;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    for (let x = minWorldX; x <= maxWorldX; x += major) {
      const sx = Math.round(view.panX + x * view.scale) + 0.5;
      if (sx < RULER_SIZE || sx > size.width) continue;
      ctx.beginPath();
      ctx.moveTo(sx, RULER_SIZE - 8);
      ctx.lineTo(sx, RULER_SIZE);
      ctx.stroke();
      ctx.fillText(String(x), sx + 3, 4);
    }

    // Y ticks
    const minWorldY = Math.floor(screenToMm(0, size.height).y / major) * major;
    const maxWorldY = Math.ceil(screenToMm(0, RULER_SIZE).y / major) * major;
    for (let y = minWorldY; y <= maxWorldY; y += major) {
      const sy = Math.round(view.panY - y * view.scale) + 0.5;
      if (sy < RULER_SIZE || sy > size.height) continue;
      ctx.beginPath();
      ctx.moveTo(RULER_SIZE - 8, sy);
      ctx.lineTo(RULER_SIZE, sy);
      ctx.stroke();
      ctx.save();
      ctx.translate(4, sy - 3);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(String(y), 0, 0);
      ctx.restore();
    }

    // Ruler corner square unit label
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, RULER_SIZE - 1, RULER_SIZE - 1);
    ctx.fillStyle = '#64748b';
    ctx.font = '500 9px "IBM Plex Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('mm', RULER_SIZE * 0.5, RULER_SIZE * 0.5);
    ctx.restore();
  }, [
    size,
    view,
    parts,
    selectedPartId,
    settings,
    toolpath,
    validation,
    layers,
    activeTool,
    hoverCorner,
    routeEdit,
    simulationDistMm,
    isSimulating,
    isDwelling,
    mmToScreen,
    screenToMm,
    getRotateHandleScreen,
  ]);

  const findNearestCornerHit = (sx: number, sy: number) => {
    let best: {
      partId: string;
      cornerIndex: number;
      turnAngleDeg: number;
      isSharp: boolean;
      screenPt: Point2D;
      d: number;
    } | null = null;
    for (const part of parts) {
      const wPts = getWorldPoints(part);
      const candidateByIndex = new Map(getCandidateCorners(part).map((corner) => [corner.index, corner]));
      for (let cornerIndex = 0; cornerIndex < wPts.length; cornerIndex++) {
        const corner = candidateByIndex.get(cornerIndex);
        const sp = mmToScreen(wPts[cornerIndex]);
        const d = Math.hypot(sx - sp.x, sy - sp.y);
        if (d <= 15 && (!best || d < best.d)) {
          best = {
            partId: part.id,
            cornerIndex,
            turnAngleDeg: corner?.turnAngleDeg ?? 0,
            isSharp: corner?.isSharp ?? false,
            screenPt: sp,
            d,
          };
        }
      }
    }
    return best;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const mm = screenToMm(sx, sy);

    e.currentTarget.setPointerCapture(e.pointerId);

    // Middle button, Space key, or Pan tool -> pan
    if (e.button === 1 || spacePressed || activeTool === 'pan') {
      dragRef.current = {
        kind: 'pan',
        startX: sx,
        startY: sy,
        startPanX: view.panX,
        startPanY: view.panY,
      };
      return;
    }

    if (activeTool === 'route') {
      const added = routeEdit ? onAddRouteWaypoint(mm) : false;
      setRouteFeedback(
        added ? null : 'Choose an open point on the bed, at least 2 mm from part outlines.',
      );
      return;
    }

    if (activeTool === 'corner') {
      const hit = findNearestCornerHit(sx, sy);
      if (hit) {
        onSelectPart(hit.partId);
        onPinCorner(hit.partId, hit.cornerIndex, e.shiftKey && settings.cutStrategy === 'split_pass');
      }
      return;
    }

    // Select tool: check rotation knob first
    if (selectedPartId) {
      const sel = parts.find((p) => p.id === selectedPartId);
      if (sel) {
        const handle = getRotateHandleScreen(sel);
        if (Math.hypot(sx - handle.x, sy - handle.y) <= 10) {
          onBeginDragHistory();
          const startAng = (Math.atan2(mm.y - sel.transform.y, mm.x - sel.transform.x) * 180) / Math.PI;
          dragRef.current = {
            kind: 'rotate',
            partId: sel.id,
            centerMm: { x: sel.transform.x, y: sel.transform.y },
            startAngleDeg: startAng,
            origRotDeg: sel.transform.rotationDeg,
          };
          return;
        }
      }
    }

    // Hit-test parts in reverse order (topmost)
    const revParts = [...parts].sort((a, b) => b.order - a.order);
    let hitPart: PartContour | null = null;
    for (const part of revParts) {
      if (isPointInPolygon(mm, getWorldPoints(part))) {
        hitPart = part;
        break;
      }
    }

    if (hitPart) {
      onSelectPart(hitPart.id);
      onBeginDragHistory();
      dragRef.current = {
        kind: 'move',
        partId: hitPart.id,
        startMm: mm,
        origX: hitPart.transform.x,
        origY: hitPart.transform.y,
      };
    } else {
      onSelectPart(null);
      dragRef.current = {
        kind: 'pan',
        startX: sx,
        startY: sy,
        startPanX: view.panX,
        startPanY: view.panY,
      };
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const mm = screenToMm(sx, sy);
    setCursorMm(mm);

    if (activeTool === 'corner') {
      const hit = findNearestCornerHit(sx, sy);
      setHoverCorner(hit);
    } else if (hoverCorner) {
      setHoverCorner(null);
    }

    const d = dragRef.current;
    if (d.kind === 'pan') {
      setView((prev) => ({
        ...prev,
        panX: d.startPanX + (sx - d.startX),
        panY: d.startPanY + (sy - d.startY),
      }));
    } else if (d.kind === 'move') {
      let nx = d.origX + (mm.x - d.startMm.x);
      let ny = d.origY + (mm.y - d.startMm.y);
      if (settings.snapEnabled && settings.gridSnapMm > 0) {
        nx = Math.round(nx / settings.gridSnapMm) * settings.gridSnapMm;
        ny = Math.round(ny / settings.gridSnapMm) * settings.gridSnapMm;
      }
      onUpdatePartTransform(d.partId, { x: nx, y: ny });
    } else if (d.kind === 'rotate') {
      const curAng = (Math.atan2(mm.y - d.centerMm.y, mm.x - d.centerMm.x) * 180) / Math.PI;
      let nextRot = d.origRotDeg + (curAng - d.startAngleDeg);
      if (e.shiftKey) {
        nextRot = Math.round(nextRot / 15) * 15;
      } else if (settings.snapEnabled) {
        nextRot = Math.round(nextRot / 5) * 5;
      }
      onUpdatePartTransform(d.partId, { rotationDeg: normalizeAngleDeg(nextRot) });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    dragRef.current = { kind: 'none' };
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if already released
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    setView((prev) => {
      const nextScale = Math.max(0.15, Math.min(8, prev.scale * factor));
      const worldX = (sx - prev.panX) / prev.scale;
      const worldY = (prev.panY - sy) / prev.scale;
      return {
        scale: nextScale,
        panX: sx - worldX * nextScale,
        panY: sy + worldY * nextScale,
      };
    });
  };

  const zoomStep = (multiplier: number) => {
    const cx = RULER_SIZE + (size.width - RULER_SIZE) * 0.5;
    const cy = RULER_SIZE + (size.height - RULER_SIZE) * 0.5;
    setView((prev) => {
      const nextScale = Math.max(0.15, Math.min(8, prev.scale * multiplier));
      const worldX = (cx - prev.panX) / prev.scale;
      const worldY = (prev.panY - cy) / prev.scale;
      return {
        scale: nextScale,
        panX: cx - worldX * nextScale,
        panY: cy + worldY * nextScale,
      };
    });
  };

  const cursorClass =
    spacePressed || activeTool === 'pan'
      ? 'cursor-grab active:cursor-grabbing'
      : activeTool === 'corner' || activeTool === 'route'
        ? 'cursor-crosshair'
        : 'cursor-default';

  const layerItems: { key: keyof LayerVisibility; label: string }[] = [
    { key: 'parts', label: 'Parts Geometry' },
    { key: 'bridges', label: 'Toolpath & Bridges' },
    { key: 'corners', label: 'Corner Markers' },
    { key: 'centerOfGravity', label: 'Center of Gravity' },
    { key: 'directionArrows', label: 'Direction Arrows' },
    { key: 'ghostOriginal', label: 'Original Position' },
    { key: 'labels', label: 'Cut Order Index' },
  ];

  return (
    <div ref={containerRef} className="relative flex-1 min-w-0 min-h-0 overflow-hidden bg-slate-100">
      <canvas
        ref={canvasRef}
        style={{ width: size.width, height: size.height }}
        className={`block touch-none ${cursorClass}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={() => {
          setCursorMm(null);
          setHoverCorner(null);
        }}
        onWheel={handleWheel}
      />

      {/* Floating top-left CAD tool strip (compact icon-only on narrow phones) */}
      <div className="absolute top-8 sm:top-9 left-8 sm:left-9 flex items-center gap-0.5 sm:gap-1 p-1 bg-white/95 backdrop-blur-xs border border-slate-200 rounded-md shadow-xs select-none">
        <button
          type="button"
          onClick={() => onChangeTool('select')}
          title="Select & Move (V)"
          aria-label="Select and Move"
          className={`inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
            activeTool === 'select'
              ? 'bg-blue-50 text-blue-700'
              : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
          }`}
        >
          <MousePointer2 className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Move</span>
        </button>
        <button
          type="button"
          onClick={() => onChangeTool('corner')}
          title="Pick Entry Corner (C)"
          aria-label="Pick Entry Corner"
          className={`inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
            activeTool === 'corner'
              ? 'bg-blue-50 text-blue-700'
              : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
          }`}
        >
          <Crosshair className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Pick Corner</span>
        </button>
        <button
          type="button"
          onClick={() => onChangeTool('route')}
          title="Route Waypoints"
          aria-label="Route Waypoints"
          className={`inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
            activeTool === 'route'
              ? 'bg-orange-50 text-orange-700'
              : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
          }`}
        >
          <Route className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Route</span>
        </button>
        <button
          type="button"
          onClick={() => onChangeTool('pan')}
          title="Pan Bed (H / Space)"
          aria-label="Pan Bed"
          className={`inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
            activeTool === 'pan'
              ? 'bg-blue-50 text-blue-700'
              : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
          }`}
        >
          <Hand className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Pan</span>
        </button>

        <div className="w-px h-5 bg-slate-200 mx-0.5" aria-hidden="true" />

        <button
          type="button"
          onClick={onToggleSnap}
          title={`Toggle ${settings.gridSnapMm} mm grid snap`}
          aria-label="Toggle grid snap"
          className={`inline-flex items-center gap-1 px-2 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
            settings.snapEnabled
              ? 'bg-blue-50 text-blue-700'
              : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900'
          }`}
        >
          <Magnet className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Snap</span>
        </button>

        <div className="relative">
          <button
            type="button"
            onClick={() => setLayersOpen((o) => !o)}
            title="Layer visibility"
            aria-label="Layer visibility"
            className={`inline-flex items-center gap-1 px-2 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
              layersOpen
                ? 'bg-slate-100 text-slate-900'
                : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Layers</span>
          </button>
          {layersOpen && (
            <div className="absolute left-0 top-full mt-1.5 w-48 py-1.5 px-2 bg-white border border-slate-200 rounded-md shadow-md z-20">
              {layerItems.map((item) => (
                <label
                  key={item.key}
                  className="flex items-center gap-2 px-1.5 py-1 text-xs text-slate-700 hover:bg-slate-50 rounded cursor-pointer"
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

      {/* Top-right inspector toggle + zoom controls */}
      <div className="absolute top-8 sm:top-9 right-2.5 sm:right-3 flex items-center gap-1.5 select-none">
        <div className="hidden md:flex items-center gap-0.5 p-1 bg-white/95 backdrop-blur-xs border border-slate-200 rounded-md shadow-xs">
          <button
            type="button"
            onClick={() => zoomStep(1 / 1.25)}
            aria-label="Zoom out"
            title="Zoom out"
            className="p-1.5 text-slate-600 hover:bg-slate-100 hover:text-slate-900 rounded"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="px-1.5 font-mono text-[11px] tabular-nums text-slate-600 min-w-[42px] text-center">
            {Math.round(view.scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => zoomStep(1.25)}
            aria-label="Zoom in"
            title="Zoom in"
            className="p-1.5 text-slate-600 hover:bg-slate-100 hover:text-slate-900 rounded"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={fitBedToView}
            aria-label="Fit bed to viewport"
            title="Fit bed (F)"
            className="p-1.5 text-slate-600 hover:bg-slate-100 hover:text-slate-900 rounded"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
        </div>

        <button
          type="button"
          onClick={onToggleSidebar}
          aria-label={isSidebarOpen ? 'Hide inspector panel' : 'Show inspector panel'}
          aria-expanded={isSidebarOpen}
          title={isSidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
          className={`inline-flex items-center gap-2 px-3 py-2.5 text-xs font-semibold border rounded-md shadow-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1 ${
            isSidebarOpen
              ? 'border-blue-300 bg-white text-blue-800 hover:bg-blue-50'
              : 'border-blue-700 bg-blue-700 text-white hover:bg-blue-800'
          }`}
        >
          {isSidebarOpen ? (
            <PanelRightClose className="w-3.5 h-3.5" />
          ) : (
            <PanelRightOpen className="w-3.5 h-3.5" />
          )}
          <span>Inspector</span>
        </button>
      </div>

      {/* Mobile bottom-right zoom cluster */}
      <div className="md:hidden absolute bottom-2.5 right-2.5 flex items-center gap-0.5 p-1 bg-white/95 backdrop-blur-xs border border-slate-200 rounded-md shadow-xs select-none">
        <button
          type="button"
          onClick={() => zoomStep(1 / 1.25)}
          aria-label="Zoom out"
          className="p-1.5 text-slate-600 hover:bg-slate-100 rounded"
        >
          <ZoomOut className="w-3.5 h-3.5" />
        </button>
        <span className="px-1 font-mono text-[10px] tabular-nums text-slate-600 min-w-[34px] text-center">
          {Math.round(view.scale * 100)}%
        </span>
        <button
          type="button"
          onClick={() => zoomStep(1.25)}
          aria-label="Zoom in"
          className="p-1.5 text-slate-600 hover:bg-slate-100 rounded"
        >
          <ZoomIn className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={fitBedToView}
          aria-label="Fit bed to viewport"
          className="p-1.5 text-slate-600 hover:bg-slate-100 rounded"
        >
          <Maximize2 className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Subtle corner mode guidance banner when Pick Corner tool is active */}
      {activeTool === 'corner' && (
        <div className="absolute bottom-12 md:bottom-3 left-8 sm:left-9 right-8 md:right-auto px-3 py-1.5 bg-slate-900/90 text-white text-[11px] sm:text-xs rounded-md pointer-events-none select-none">
          Click any outline vertex to pin entry point
          {settings.cutStrategy === 'split_pass' ? ' · Shift-click to pin exit corner' : ''}
        </div>
      )}
      {activeTool === 'route' && (
        <div className="absolute bottom-12 md:bottom-3 left-8 sm:left-9 right-8 md:right-auto max-w-md px-3 py-2 bg-slate-900/95 text-white text-[11px] sm:text-xs rounded-md shadow-md select-none space-y-2">
          <div>
            {routeEdit
              ? `Click open bed points for ${parts.find((part) => part.id === routeEdit.fromPartId)?.name ?? 'part'} → ${parts.find((part) => part.id === routeEdit.toPartId)?.name ?? 'part'} (${routeEdit.waypoints.length} pts)`
              : 'Choose a transition in the top Parts list to edit its custom route.'}
            {routeFeedback && <span className="text-amber-300"> · {routeFeedback}</span>}
          </div>
          {routeEdit && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={onRemoveLastRouteWaypoint}
                disabled={routeEdit.waypoints.length === 0}
                className="px-2 py-1 text-[11px] font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-40 rounded text-white"
              >
                Undo point
              </button>
              <button
                type="button"
                onClick={() => onFinishTravelRoute('cancel')}
                className="px-2 py-1 text-[11px] font-medium bg-slate-800 hover:bg-slate-700 rounded text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => onFinishTravelRoute('clear')}
                className="px-2 py-1 text-[11px] font-medium bg-slate-800 hover:bg-slate-700 rounded text-amber-200"
              >
                Auto route
              </button>
              <button
                type="button"
                onClick={() => onFinishTravelRoute('save')}
                disabled={routeEdit.waypoints.length === 0}
                className="px-2.5 py-1 text-[11px] font-medium bg-orange-600 hover:bg-orange-700 disabled:opacity-40 rounded text-white"
              >
                Save route
              </button>
            </div>
          )}
        </div>
      )}

      {/* Empty canvas guidance */}
      {parts.length === 0 && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none p-4">
          <div className="text-center px-5 py-4 bg-white/95 border border-slate-200 rounded-md shadow-xs max-w-xs">
            <p className="text-sm font-semibold text-slate-800">Plotter Bed Empty</p>
            <p className="text-xs text-slate-500 mt-1">
              Open the Inspector to drop an SVG or DXF file, or load a pack from Samples.
            </p>
          </div>
        </div>
      )}

      {/* Bottom-right live mouse crosshair readout (desktop) */}
      {cursorMm && (
        <div className="hidden md:block absolute bottom-3 right-3 px-2 py-1 bg-white/95 border border-slate-200 rounded font-mono text-[11px] tabular-nums text-slate-600 pointer-events-none select-none">
          {cursorMm.x.toFixed(1)}, {cursorMm.y.toFixed(1)} mm
        </div>
      )}
    </div>
  );
}
