import type { MachineSettings, PartContour, ValidationResult } from '../types/cad';
import { getBoundingBox, getWorldPoints } from './geometry';
import { computeToolpath, validateLayoutAndToolpath } from './optimizer';
import { optimizeSequenceOrder } from './optimizerOrdering';
import { runOptimizeAsync } from './runOptimizeAsync';

export function isExportBlocked(v: ValidationResult): boolean {
  return (
    v.outOfBoundsPartIds.length > 0 ||
    v.uncompletedPartWirePassViolations.length > 0 ||
    v.overlappingPairs.length > 0 ||
    v.bridgeCrossings.length > 0 ||
    v.cutPathClearanceIssues.length > 0 ||
    v.unroutedTravelCount > 0
  );
}

/** Nest parts onto as many sheets as needed. Locks and custom routes are not carried over. */
export async function splitIntoSheets(parts: PartContour[], settings: MachineSettings) {
  let rest = parts.map((p) => ({ ...p, locked: false, customTravelRoutes: undefined }));
  const sheets: PartContour[][] = [];
  while (rest.length > 0) {
    const result = await runOptimizeAsync(rest, settings);
    const fits = (p: PartContour) => {
      const b = getBoundingBox(getWorldPoints(p));
      return b.minX >= -0.1 && b.minY >= -0.1 && b.maxX <= settings.bedWidth + 0.1 && b.maxY <= settings.bedHeight + 0.1;
    };
    const placed = result.parts.filter(fits);
    if (placed.length === 0) break;
    sheets.push(optimizeSequenceOrder(placed, settings, false));
    const done = new Set(placed.map((p) => p.id));
    rest = rest.filter((p) => !done.has(p.id));
  }
  const built = sheets.map((sheet) => {
    const toolpath = computeToolpath(sheet, settings);
    const blocked = isExportBlocked(validateLayoutAndToolpath(sheet, toolpath, settings));
    return { parts: sheet, toolpath, blocked };
  });
  return { sheets: built, tooBig: rest.map((p) => p.name) };
}
