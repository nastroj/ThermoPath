import {
  DEFAULT_CANVAS_TOOL,
  DEFAULT_LAYERS,
  DEFAULT_MACHINE_SETTINGS,
  MAX_FEED_RATE_MM_PER_SEC,
  MIN_FEED_RATE_MM_PER_SEC,
  getDefaultRemnantSideForStartEdge,
  type CanvasTool,
  type LayerVisibility,
  type MachineSettings,
  type PartContour,
} from '../types/cad';
import { clampGridSnapMm } from './gridSnap';

const SETTINGS_KEY = 'thermopath_machine_settings_v4';
const LEGACY_SETTINGS_KEY_V3 = 'thermopath_machine_settings_v3';
const LEGACY_SETTINGS_KEY_V2 = 'thermopath_machine_settings_v2';

export function loadMachineSettings(): MachineSettings {
  try {
    const rawV4 = window.localStorage.getItem(SETTINGS_KEY);
    const rawV3 = window.localStorage.getItem(LEGACY_SETTINGS_KEY_V3);
    const raw = rawV4 ?? rawV3 ?? window.localStorage.getItem(LEGACY_SETTINGS_KEY_V2);
    if (!raw) return { ...DEFAULT_MACHINE_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<MachineSettings>;
    const isMigratingToV4 = !rawV4;
    const isMigratingFromV2 = !rawV4 && !rawV3;
    const resolvedStartEdge = isMigratingToV4
      ? DEFAULT_MACHINE_SETTINGS.startEdge
      : parsed.startEdge && [
          'top-left',
          'bottom-left',
          'top-right',
          'bottom-right',
          'origin',
          'left',
          'right',
          'top',
          'bottom',
        ].includes(parsed.startEdge)
        ? parsed.startEdge
        : DEFAULT_MACHINE_SETTINGS.startEdge;
    return {
      ...DEFAULT_MACHINE_SETTINGS,
      ...parsed,
      includeBedBoundsInExport: isMigratingFromV2
        ? false
        : Boolean(parsed.includeBedBoundsInExport),
      includeRefPartsInExport: isMigratingFromV2
        ? false
        : Boolean(parsed.includeRefPartsInExport),
      bedWidth: Math.max(100, Math.min(5000, Number(parsed.bedWidth) || DEFAULT_MACHINE_SETTINGS.bedWidth)),
      bedHeight: Math.max(100, Math.min(3000, Number(parsed.bedHeight) || DEFAULT_MACHINE_SETTINGS.bedHeight)),
      clearanceMm: isMigratingToV4
        ? DEFAULT_MACHINE_SETTINGS.clearanceMm
        : Math.max(0, Math.min(200, Number.isFinite(parsed.clearanceMm) ? Number(parsed.clearanceMm) : DEFAULT_MACHINE_SETTINGS.clearanceMm)),
      minCornerAngleDeg: isMigratingToV4
        ? DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg
        : Math.max(5, Math.min(140, Number(parsed.minCornerAngleDeg) || DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg)),
      rotationMode: isMigratingToV4
        ? DEFAULT_MACHINE_SETTINGS.rotationMode
        : parsed.rotationMode && ['free', 'step15', 'step90', 'locked'].includes(parsed.rotationMode)
          ? parsed.rotationMode
          : DEFAULT_MACHINE_SETTINGS.rotationMode,
      feedRateMmPerSec: Math.max(
        MIN_FEED_RATE_MM_PER_SEC,
        Math.min(MAX_FEED_RATE_MM_PER_SEC, Number(parsed.feedRateMmPerSec) || DEFAULT_MACHINE_SETTINGS.feedRateMmPerSec),
      ),
      gridSnapMm: clampGridSnapMm(Number(parsed.gridSnapMm), DEFAULT_MACHINE_SETTINGS.gridSnapMm),
      gridSnapAlign:
        parsed.gridSnapAlign === 'center' ||
        parsed.gridSnapAlign === 'edges' ||
        parsed.gridSnapAlign === 'both'
          ? parsed.gridSnapAlign
          : DEFAULT_MACHINE_SETTINGS.gridSnapAlign,
      allowMirroring: Boolean(parsed.allowMirroring),
      balanceGravityRotation:
        parsed.balanceGravityRotation !== undefined
          ? Boolean(parsed.balanceGravityRotation)
          : DEFAULT_MACHINE_SETTINGS.balanceGravityRotation,
      cutStrategy: 'single_corner',
      cornerLoopMode:
        parsed.cornerLoopMode && ['none', 'all', 'sharp', 'flat'].includes(parsed.cornerLoopMode)
          ? parsed.cornerLoopMode
          : DEFAULT_MACHINE_SETTINGS.cornerLoopMode,
      cornerLoopSizeMm: Math.max(
        0.5,
        Math.min(
          10,
          Number.isFinite(parsed.cornerLoopSizeMm)
            ? Number(parsed.cornerLoopSizeMm)
            : DEFAULT_MACHINE_SETTINGS.cornerLoopSizeMm,
        ),
      ),
      startEdge: resolvedStartEdge,
      kerfWidthMm: Math.max(
        0,
        Math.min(
          6,
          Number.isFinite(parsed.kerfWidthMm)
            ? Number(parsed.kerfWidthMm)
            : DEFAULT_MACHINE_SETTINGS.kerfWidthMm,
        ),
      ),
      leadInRampMm: Math.max(
        0,
        Math.min(
          40,
          Number.isFinite(parsed.leadInRampMm)
            ? Number(parsed.leadInRampMm)
            : DEFAULT_MACHINE_SETTINGS.leadInRampMm,
        ),
      ),
      remnantSide: isMigratingToV4
        ? getDefaultRemnantSideForStartEdge(resolvedStartEdge)
        : parsed.remnantSide === 'left' || parsed.remnantSide === 'right'
          ? parsed.remnantSide
          : getDefaultRemnantSideForStartEdge(resolvedStartEdge),
      minRemnantWidthMm: Math.max(
        0,
        Math.min(
          Math.max(100, Number(parsed.bedWidth) || DEFAULT_MACHINE_SETTINGS.bedWidth),
          Number.isFinite(parsed.minRemnantWidthMm)
            ? Number(parsed.minRemnantWidthMm)
            : DEFAULT_MACHINE_SETTINGS.minRemnantWidthMm,
        ),
      ),
      includeRemnantCut: Boolean(parsed.includeRemnantCut),
    };
  } catch {
    return { ...DEFAULT_MACHINE_SETTINGS };
  }
}

export function saveMachineSettings(settings: MachineSettings): void {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}

const JOB_KEY = 'thermopath_job_v1';

export function loadJob(): PartContour[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(JOB_KEY) ?? '[]');
    return Array.isArray(parsed) && parsed.every((p) => p?.localPoints && p?.transform) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveJob(parts: PartContour[]): void {
  try {
    window.localStorage.setItem(JOB_KEY, JSON.stringify(parts));
  } catch {
    // Ignore storage quota errors
  }
}

const LAYERS_KEY = 'thermopath_layers_v1';

export function loadLayerVisibility(): LayerVisibility {
  try {
    const raw = window.localStorage.getItem(LAYERS_KEY);
    if (!raw) return { ...DEFAULT_LAYERS };
    const parsed = JSON.parse(raw) as Partial<Record<keyof LayerVisibility, unknown>>;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_LAYERS };
    return {
      parts: typeof parsed.parts === 'boolean' ? parsed.parts : DEFAULT_LAYERS.parts,
      corners: typeof parsed.corners === 'boolean' ? parsed.corners : DEFAULT_LAYERS.corners,
      bridges: typeof parsed.bridges === 'boolean' ? parsed.bridges : DEFAULT_LAYERS.bridges,
      directionArrows:
        typeof parsed.directionArrows === 'boolean'
          ? parsed.directionArrows
          : DEFAULT_LAYERS.directionArrows,
      labels: typeof parsed.labels === 'boolean' ? parsed.labels : DEFAULT_LAYERS.labels,
      centerOfGravity:
        typeof parsed.centerOfGravity === 'boolean'
          ? parsed.centerOfGravity
          : DEFAULT_LAYERS.centerOfGravity,
      ghostOriginal:
        typeof parsed.ghostOriginal === 'boolean'
          ? parsed.ghostOriginal
          : DEFAULT_LAYERS.ghostOriginal,
    };
  } catch {
    return { ...DEFAULT_LAYERS };
  }
}

export function saveLayerVisibility(layers: LayerVisibility): void {
  try {
    window.localStorage.setItem(LAYERS_KEY, JSON.stringify(layers));
  } catch {
    // Ignore storage quota errors
  }
}

const ACTIVE_TOOL_KEY = 'thermopath_active_tool_v1';

export function loadCanvasTool(): CanvasTool {
  try {
    const raw = window.localStorage.getItem(ACTIVE_TOOL_KEY);
    if (raw === 'pan' || raw === 'select' || raw === 'corner') {
      return raw;
    }
    return DEFAULT_CANVAS_TOOL;
  } catch {
    return DEFAULT_CANVAS_TOOL;
  }
}

export function saveCanvasTool(tool: CanvasTool): void {
  if (tool === 'route') return;
  try {
    window.localStorage.setItem(ACTIVE_TOOL_KEY, tool);
  } catch {
    // Ignore storage quota errors
  }
}
