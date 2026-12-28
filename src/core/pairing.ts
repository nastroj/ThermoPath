import type { MachineSettings, PartContour, Point2D } from '../types/cad';
import { createPartContour, getBoundingBox, getWorldPoints, hasTopSharpCornerAtAngle } from './geometry';
import { packUnlockedParts, simplifyLoop } from './optimizerNesting';

const rotate = (p: Point2D, deg: number): Point2D => {
  const a = (deg * Math.PI) / 180;
  return { x: p.x * Math.cos(a) - p.y * Math.sin(a), y: p.x * Math.sin(a) + p.y * Math.cos(a) };
};

function hull(points: Point2D[]): Point2D[] {
  const s = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Point2D, a: Point2D, b: Point2D) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const half = (list: Point2D[]) => {
    const out: Point2D[] = [];
    for (const p of list) {
      while (out.length > 1 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop();
      out.push(p);
    }
    return out.slice(0, -1);
  };
  return [...half(s), ...half([...s].reverse())];
}

/** Smallest box around a convex outline: the angle that aligns it and its area. */
function minBox(outline: Point2D[]) {
  let best = { area: Infinity, deg: 0 };
  outline.forEach((a, i) => {
    const b = outline[(i + 1) % outline.length];
    const deg = (-Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
    const box = getBoundingBox(outline.map((p) => rotate(p, deg)));
    if (box.width * box.height < best.area) best = { area: box.width * box.height, deg };
  });
  return best;
}

/** How to join two copies of one shape along a hull edge, if that saves at least 15 % of space. */
function findPair(part: PartContour, gap: number) {
  const rawBase = getWorldPoints(part, { ...part.transform, x: 0, y: 0, rotationDeg: 0 });
  const rawBb = getBoundingBox(rawBase);
  if (
    part.corners.length === 0 &&
    Math.abs(rawBb.width - rawBb.height) < Math.min(rawBb.width, rawBb.height) * 0.08
  ) {
    return null;
  }
  const base = simplifyLoop(rawBase, 24);
  const outline = hull(base);
  const single = minBox(outline).area;
  let best: { area: number; deg: number; shift: Point2D } | null = null;
  outline.forEach((a, i) => {
    const b = outline[(i + 1) % outline.length];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 1) return;
    // The hull runs counter-clockwise, so this normal points away from the part.
    const shift = {
      x: a.x + b.x + ((b.y - a.y) / len) * gap,
      y: a.y + b.y - ((b.x - a.x) / len) * gap,
    };
    const twin = base.map((p) => ({ x: shift.x - p.x, y: shift.y - p.y }));
    const box = minBox(hull([...base, ...twin]));
    if (box.area < (best?.area ?? single * 1.7)) best = { ...box, shift };
  });
  return best as { area: number; deg: number; shift: Point2D } | null;
}

const pairingShapeSigCache = new WeakMap<Point2D[], string>();

function getPairingShapeSignature(pts: Point2D[]): string {
  let cached = pairingShapeSigCache.get(pts);
  if (!cached) {
    if (pts.length <= 64) {
      cached = JSON.stringify(pts.map((v) => [Math.round(v.x), Math.round(v.y)]));
    } else {
      let h1 = 2166136261;
      let h2 = 2166136261;
      for (let i = 0; i < pts.length; i++) {
        const rx = Math.round(pts[i].x);
        const ry = Math.round(pts[i].y);
        h1 = Math.imul(h1 ^ rx, 16777619);
        h1 = Math.imul(h1 ^ ry, 16777619);
        h2 = Math.imul(h2 ^ (rx * 31 + ry), 16777619);
      }
      cached = `${pts.length}:${h1 >>> 0}:${h2 >>> 0}`;
    }
    pairingShapeSigCache.set(pts, cached);
  }
  return cached;
}

/** Packs identical parts as rotated pairs. Returns null when pairing does not apply. */
export function packAsPairs(parts: PartContour[], settings: MachineSettings): PartContour[] | null {
  if (settings.rotationMode === 'locked') return null;
  const gap = Math.max(1, settings.clearanceMm + Math.max(0, settings.kerfWidthMm || 0)) + 0.2;
  const groups = new Map<string, PartContour[]>();
  for (const p of parts.filter((q) => !q.locked).sort((a, b) => a.id.localeCompare(b.id))) {
    const key = `${getPairingShapeSignature(p.localPoints)}|${p.transform.flipX ? 1 : 0}|${p.transform.flipY ? 1 : 0}`;
    const group = groups.get(key);
    if (group) group.push(p);
    else groups.set(key, [p]);
  }
  const members = new Map<string, { part: PartContour; offset: Point2D; deg: number }[]>();
  const units: PartContour[] = [];
  for (const group of groups.values()) {
    const pair = group.length > 1 ? findPair(group[0], gap) : null;
    const sharpMemberCount = group[0].corners.some((c) => c.isSharp);
    const pairHasValidSharpTop =
      !pair ||
      !sharpMemberCount ||
      [0, 90, 180, 270].some(
        (uDeg) =>
          hasTopSharpCornerAtAngle(group[0], pair.deg + uDeg, group[0].transform.flipX) &&
          hasTopSharpCornerAtAngle(group[1], pair.deg + 180 + uDeg, group[1].transform.flipX),
      );
    const usable =
      pair &&
      pairHasValidSharpTop &&
      (settings.rotationMode !== 'step90' || Math.abs(pair.deg / 90 - Math.round(pair.deg / 90)) < 0.01);
    for (let i = 0; i < group.length; i += 2) {
      if (!pair || !usable || i + 1 >= group.length) {
        units.push(...group.slice(i, i + 2));
        continue;
      }
      const placed = [
        { part: group[i], centre: rotate({ x: 0, y: 0 }, pair.deg), deg: pair.deg },
        { part: group[i + 1], centre: rotate(pair.shift, pair.deg), deg: pair.deg + 180 },
      ];
      const outline = hull(
        placed.flatMap((m) =>
          getWorldPoints(m.part, { ...m.part.transform, ...m.centre, rotationDeg: m.deg }),
        ),
      );
      const unit = createPartContour({
        id: `pair_${group[i].id}`, name: 'pair', source: group[i].source, rawPoints: outline,
        order: units.length, minCornerAngleDeg: settings.minCornerAngleDeg,
      });
      members.set(unit.id, placed.map((m) => ({
        part: m.part, deg: m.deg,
        offset: { x: m.centre.x - unit.transform.x, y: m.centre.y - unit.transform.y },
      })));
      units.push(unit);
    }
  }
  if (members.size === 0) return null;
  const packed = packUnlockedParts(
    [...units, ...parts.filter((p) => p.locked)],
    { ...settings, rotationMode: 'step90', allowMirroring: false },
  );
  const result = packed.flatMap((unit) => {
    const list = members.get(unit.id);
    if (!list) return [unit];
    return list.map((m) => {
      const o = rotate(m.offset, unit.transform.rotationDeg);
      return {
        ...m.part,
        transform: {
          ...m.part.transform,
          x: unit.transform.x + o.x,
          y: unit.transform.y + o.y,
          rotationDeg: (((unit.transform.rotationDeg + m.deg) % 360) + 360) % 360,
        },
      };
    });
  });
  // If orthogonal rotation of a paired hull left any cornered member on a smooth curve top, skip pairing.
  const lostSharpTop = result.some(
    (p) => p.corners.some((c) => c.isSharp) && !hasTopSharpCornerAtAngle(p, p.transform.rotationDeg, p.transform.flipX),
  );
  return lostSharpTop ? null : result;
}
