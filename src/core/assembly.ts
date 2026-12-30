import type { BoundingBox, PartContour, Point2D } from '../types/cad';
import {
  detectCorners,
  getBoundingBox,
  getWorldHoles,
  getWorldPoints,
  isPointInPolygon,
  normalizeAngleDeg,
  segmentsIntersect,
  signedPolygonArea,
} from './geometry';

export interface SelectionBounds extends BoundingBox {
  center: Point2D;
  count: number;
}

export interface GroupInfo {
  groupId: string | null;
  groupName: string | null;
  isWholeGroupSelected: boolean;
  /** Number of distinct groupIds represented in the selection */
  distinctGroupCount: number;
}

/** Expand a list of part IDs to also include every member sharing a groupId with any ID in the list. */
export function expandSelectionWithGroups(
  parts: PartContour[],
  candidateIds: readonly string[],
): string[] {
  const idSet = new Set(candidateIds);
  const groupIds = new Set<string>();
  for (const p of parts) {
    if (idSet.has(p.id) && p.groupId) {
      groupIds.add(p.groupId);
    }
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    if (idSet.has(p.id) || (p.groupId && groupIds.has(p.groupId))) {
      if (!seen.has(p.id)) {
        seen.add(p.id);
        result.push(p.id);
      }
    }
  }
  return result;
}

/** Return all part IDs that belong to the target part's group, or `[partId]` if ungrouped. */
export function getTargetSelectionIds(parts: PartContour[], partId: string): string[] {
  const target = parts.find((p) => p.id === partId);
  if (!target) return [];
  if (!target.groupId) return [partId];
  return parts.filter((p) => p.groupId === target.groupId).map((p) => p.id);
}

/**
 * Toggle a part (and optionally all members of its group) in or out of `currentIds`.
 */
export function toggleSelectionTarget(
  parts: PartContour[],
  currentIds: readonly string[],
  partId: string,
  expandGroup = true,
): string[] {
  const targetIds = expandGroup ? getTargetSelectionIds(parts, partId) : [partId];
  if (targetIds.length === 0) return [...currentIds];
  const currentSet = new Set(currentIds);
  const allAlreadySelected = targetIds.every((id) => currentSet.has(id));
  if (allAlreadySelected) {
    const removeSet = new Set(targetIds);
    return currentIds.filter((id) => !removeSet.has(id));
  }
  const next = [...currentIds];
  for (const id of targetIds) {
    if (!currentSet.has(id)) {
      currentSet.add(id);
      next.push(id);
    }
  }
  return next;
}

export function getSelectionBounds(
  parts: PartContour[],
  selectedIds: readonly string[],
): SelectionBounds | null {
  if (selectedIds.length === 0) return null;
  const selSet = new Set(selectedIds);
  const pts: Point2D[] = [];
  let count = 0;
  for (const p of parts) {
    if (!selSet.has(p.id)) continue;
    count++;
    const wp = getWorldPoints(p);
    for (let i = 0; i < wp.length; i++) pts.push(wp[i]);
  }
  if (count === 0 || pts.length === 0) return null;
  const bb = getBoundingBox(pts);
  return {
    ...bb,
    center: {
      x: (bb.minX + bb.maxX) * 0.5,
      y: (bb.minY + bb.maxY) * 0.5,
    },
    count,
  };
}

export function getCommonGroupInfo(
  parts: PartContour[],
  selectedIds: readonly string[],
): GroupInfo {
  if (selectedIds.length === 0) {
    return { groupId: null, groupName: null, isWholeGroupSelected: false, distinctGroupCount: 0 };
  }
  const selSet = new Set(selectedIds);
  const selectedParts = parts.filter((p) => selSet.has(p.id));
  if (selectedParts.length === 0) {
    return { groupId: null, groupName: null, isWholeGroupSelected: false, distinctGroupCount: 0 };
  }

  const groupIds = new Set<string>();
  let ungroupedCount = 0;
  for (const p of selectedParts) {
    if (p.groupId) groupIds.add(p.groupId);
    else ungroupedCount++;
  }

  if (groupIds.size === 1 && ungroupedCount === 0) {
    const groupId = Array.from(groupIds)[0];
    const totalMembers = parts.filter((p) => p.groupId === groupId).length;
    const firstWithName = selectedParts.find((p) => p.groupName);
    return {
      groupId,
      groupName: firstWithName?.groupName ?? 'Group',
      isWholeGroupSelected: totalMembers === selectedParts.length,
      distinctGroupCount: 1,
    };
  }

  return {
    groupId: null,
    groupName: null,
    isWholeGroupSelected: false,
    distinctGroupCount: groupIds.size,
  };
}

export function nextGroupName(parts: PartContour[]): string {
  const used = new Set<string>();
  for (const p of parts) {
    if (p.groupName) used.add(p.groupName);
  }
  let idx = 1;
  while (used.has(`Group ${idx}`)) idx++;
  return `Group ${idx}`;
}

export function groupSelectedParts(
  parts: PartContour[],
  selectedIds: readonly string[],
): { parts: PartContour[]; groupId: string; groupName: string } | null {
  const selSet = new Set(selectedIds);
  const count = parts.reduce((n, p) => (selSet.has(p.id) ? n + 1 : n), 0);
  if (count < 2) return null;
  const groupId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `grp_${crypto.randomUUID()}`
      : `grp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const groupName = nextGroupName(parts);
  return {
    groupId,
    groupName,
    parts: parts.map((p) =>
      selSet.has(p.id) ? { ...p, groupId, groupName } : p,
    ),
  };
}

export function ungroupSelectedParts(
  parts: PartContour[],
  selectedIds: readonly string[],
): PartContour[] {
  const selSet = new Set(selectedIds);
  const targetGroups = new Set<string>();
  for (const p of parts) {
    if (selSet.has(p.id) && p.groupId) targetGroups.add(p.groupId);
  }
  if (targetGroups.size === 0) return parts;

  // Dissolve affected groupId(s); if a group ends up with < 2 members it is dissolved cleanly too.
  const remainingCounts = new Map<string, number>();
  for (const p of parts) {
    if (!p.groupId) continue;
    if (selSet.has(p.id)) continue;
    remainingCounts.set(p.groupId, (remainingCounts.get(p.groupId) ?? 0) + 1);
  }

  return parts.map((p) => {
    if (!p.groupId) return p;
    if (selSet.has(p.id) || (remainingCounts.get(p.groupId) ?? 0) < 2) {
      return { ...p, groupId: undefined, groupName: undefined };
    }
    return p;
  });
}

export function translateSelectedParts(
  parts: PartContour[],
  selectedIds: readonly string[],
  dx: number,
  dy: number,
): PartContour[] {
  const selSet = new Set(selectedIds);
  return parts.map((p) =>
    selSet.has(p.id)
      ? {
          ...p,
          transform: {
            ...p.transform,
            x: p.transform.x + dx,
            y: p.transform.y + dy,
          },
        }
      : p,
  );
}

export function rotateSelectedPartsAroundCenter(
  parts: PartContour[],
  selectedIds: readonly string[],
  center: Point2D,
  deltaDeg: number,
): PartContour[] {
  const selSet = new Set(selectedIds);
  const rad = (deltaDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return parts.map((p) => {
    if (!selSet.has(p.id)) return p;
    const vx = p.transform.x - center.x;
    const vy = p.transform.y - center.y;
    return {
      ...p,
      transform: {
        ...p.transform,
        x: center.x + vx * cos - vy * sin,
        y: center.y + vx * sin + vy * cos,
        rotationDeg: normalizeAngleDeg(p.transform.rotationDeg + deltaDeg),
      },
    };
  });
}

export function flipSelectedPartsAroundCenter(
  parts: PartContour[],
  selectedIds: readonly string[],
  center: Point2D,
  axis: 'x' | 'y',
): PartContour[] {
  const selSet = new Set(selectedIds);
  return parts.map((p) => {
    if (!selSet.has(p.id)) return p;
    if (axis === 'x') {
      return {
        ...p,
        transform: {
          ...p.transform,
          x: 2 * center.x - p.transform.x,
          rotationDeg: normalizeAngleDeg(-p.transform.rotationDeg),
          flipX: !p.transform.flipX,
        },
      };
    }
    return {
      ...p,
      transform: {
        ...p.transform,
        y: 2 * center.y - p.transform.y,
        rotationDeg: normalizeAngleDeg(-p.transform.rotationDeg),
        flipY: !p.transform.flipY,
      },
    };
  });
}

export function scaleSelectedPartsAroundCenter(
  parts: PartContour[],
  selectedIds: readonly string[],
  targetWidth: number,
  targetHeight: number,
  minCornerAngleDeg: number,
  bedWidth: number,
  bedHeight: number,
): { parts: PartContour[] | null; error?: string } {
  if (!Number.isFinite(targetWidth) || !Number.isFinite(targetHeight) || targetWidth <= 0 || targetHeight <= 0) {
    return { parts: null, error: 'Assembly dimensions must be positive numbers.' };
  }
  if (targetWidth > bedWidth + 0.05 || targetHeight > bedHeight + 0.05) {
    return {
      parts: null,
      error: `Resize cancelled: ${targetWidth.toFixed(1)} × ${targetHeight.toFixed(1)} mm exceeds the ${bedWidth} × ${bedHeight} mm bed.`,
    };
  }

  const bounds = getSelectionBounds(parts, selectedIds);
  if (!bounds || bounds.width <= 1e-6 || bounds.height <= 1e-6) {
    return { parts: null, error: 'Cannot resize an empty selection.' };
  }

  const scaleX = targetWidth / bounds.width;
  const scaleY = targetHeight / bounds.height;
  const isUniform = Math.abs(scaleX - scaleY) <= 1e-4;
  const cx = bounds.center.x;
  const cy = bounds.center.y;
  const selSet = new Set(selectedIds);

  let updated = parts.map((p): PartContour => {
    if (!selSet.has(p.id)) return p;

    if (isUniform) {
      const s = scaleX;
      const localPoints = p.localPoints.map((pt) => ({ x: pt.x * s, y: pt.y * s }));
      const localHoles = p.localHoles?.map((hole) =>
        hole.map((pt) => ({ x: pt.x * s, y: pt.y * s })),
      );
      return {
        ...p,
        localPoints,
        localHoles,
        transform: {
          ...p.transform,
          x: cx + (p.transform.x - cx) * s,
          y: cy + (p.transform.y - cy) * s,
        },
        corners: detectCorners(localPoints, minCornerAngleDeg),
      };
    }

    // Non-uniform scaling: bake each part's current rotation/flip into world space,
    // scale around the assembly center, and re-center local points cleanly.
    const worldOuter = getWorldPoints(p).map((pt) => ({
      x: cx + (pt.x - cx) * scaleX,
      y: cy + (pt.y - cy) * scaleY,
    }));
    const worldBb = getBoundingBox(worldOuter);
    const partCenterX = (worldBb.minX + worldBb.maxX) * 0.5;
    const partCenterY = (worldBb.minY + worldBb.maxY) * 0.5;

    let localPoints = worldOuter.map((pt) => ({
      x: pt.x - partCenterX,
      y: pt.y - partCenterY,
    }));
    let reversedOuter = false;
    if (signedPolygonArea(localPoints) < 0) {
      localPoints = localPoints.slice().reverse();
      reversedOuter = true;
    }

    const worldHoles = getWorldHoles(p);
    const localHoles =
      worldHoles.length > 0
        ? worldHoles.map((hole) => {
            const scaledHole = hole.map((pt) => ({
              x: cx + (pt.x - cx) * scaleX - partCenterX,
              y: cy + (pt.y - cy) * scaleY - partCenterY,
            }));
            return signedPolygonArea(scaledHole) > 0 ? scaledHole.slice().reverse() : scaledHole;
          })
        : undefined;

    const remapPin = (idx: number | null) => {
      if (idx === null) return null;
      if (idx < 0 || idx >= localPoints.length) return null;
      return reversedOuter ? localPoints.length - 1 - idx : idx;
    };

    return {
      ...p,
      localPoints,
      localHoles,
      transform: {
        x: partCenterX,
        y: partCenterY,
        rotationDeg: 0,
        flipX: false,
        flipY: false,
      },
      pinnedEntryCornerIndex: remapPin(p.pinnedEntryCornerIndex),
      pinnedExitCornerIndex: remapPin(p.pinnedExitCornerIndex),
      corners: detectCorners(localPoints, minCornerAngleDeg),
    };
  });

  // Clamp assembly translation so the resized group stays completely inside [0, bedWidth] x [0, bedHeight]
  const nextBounds = getSelectionBounds(updated, selectedIds);
  if (nextBounds) {
    let shiftX = 0;
    let shiftY = 0;
    if (nextBounds.minX < 0) shiftX = -nextBounds.minX;
    else if (nextBounds.maxX > bedWidth) shiftX = bedWidth - nextBounds.maxX;
    if (nextBounds.minY < 0) shiftY = -nextBounds.minY;
    else if (nextBounds.maxY > bedHeight) shiftY = bedHeight - nextBounds.maxY;
    if (Math.abs(shiftX) > 1e-6 || Math.abs(shiftY) > 1e-6) {
      updated = translateSelectedParts(updated, selectedIds, shiftX, shiftY);
    }
  }

  return { parts: updated };
}

/** Check whether an axis-aligned marquee rectangle intersects a part's world polygon. */
export function doesMarqueeIntersectPart(
  partPoints: Point2D[],
  partBounds: BoundingBox,
  boxMinX: number,
  boxMinY: number,
  boxMaxX: number,
  boxMaxY: number,
): boolean {
  if (
    partBounds.maxX < boxMinX ||
    partBounds.minX > boxMaxX ||
    partBounds.maxY < boxMinY ||
    partBounds.minY > boxMaxY
  ) {
    return false;
  }

  // Any vertex of the part inside the marquee rectangle
  for (let i = 0; i < partPoints.length; i++) {
    const p = partPoints[i];
    if (p.x >= boxMinX && p.x <= boxMaxX && p.y >= boxMinY && p.y <= boxMaxY) {
      return true;
    }
  }

  // Any marquee corner inside the part polygon
  const boxCorners: Point2D[] = [
    { x: boxMinX, y: boxMinY },
    { x: boxMaxX, y: boxMinY },
    { x: boxMaxX, y: boxMaxY },
    { x: boxMinX, y: boxMaxY },
  ];
  for (const c of boxCorners) {
    if (isPointInPolygon(c, partPoints)) return true;
  }

  // Any polygon edge intersects any marquee rectangle edge
  const n = partPoints.length;
  for (let i = 0; i < n; i++) {
    const a = partPoints[i];
    const b = partPoints[(i + 1) % n];
    for (let e = 0; e < 4; e++) {
      const c = boxCorners[e];
      const d = boxCorners[(e + 1) % 4];
      if (segmentsIntersect(a, b, c, d, false)) return true;
    }
  }

  return false;
}
