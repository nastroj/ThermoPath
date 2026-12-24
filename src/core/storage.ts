import {
  DEFAULT_MACHINE_SETTINGS,
  MAX_FEED_RATE_MM_PER_SEC,
  MIN_FEED_RATE_MM_PER_SEC,
  type MachineSettings,
  type PartContour,
} from '../types/cad';

const SETTINGS_KEY = 'thermopath_machine_settings_v3';
const LEGACY_SETTINGS_KEY_V2 = 'thermopath_machine_settings_v2';

export function loadMachineSettings(): MachineSettings {
  try {
    const rawV3 = window.localStorage.getItem(SETTINGS_KEY);
    const raw = rawV3 ?? window.localStorage.getItem(LEGACY_SETTINGS_KEY_V2);
    if (!raw) return { ...DEFAULT_MACHINE_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<MachineSettings>;
    const isMigratingFromV2 = !rawV3;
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
      clearanceMm: Math.max(0, Math.min(200, Number.isFinite(parsed.clearanceMm) ? Number(parsed.clearanceMm) : DEFAULT_MACHINE_SETTINGS.clearanceMm)),
      minCornerAngleDeg: Math.max(5, Math.min(140, Number(parsed.minCornerAngleDeg) || DEFAULT_MACHINE_SETTINGS.minCornerAngleDeg)),
      feedRateMmPerSec: Math.max(
        MIN_FEED_RATE_MM_PER_SEC,
        Math.min(MAX_FEED_RATE_MM_PER_SEC, Number(parsed.feedRateMmPerSec) || DEFAULT_MACHINE_SETTINGS.feedRateMmPerSec),
      ),
      gridSnapMm: Math.max(1, Math.min(100, Number(parsed.gridSnapMm) || DEFAULT_MACHINE_SETTINGS.gridSnapMm)),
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
      startEdge: parsed.startEdge && [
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
        : DEFAULT_MACHINE_SETTINGS.startEdge,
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
