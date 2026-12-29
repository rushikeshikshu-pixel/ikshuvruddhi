export interface GeoJsonPosition extends Array<number> {
  0: number;
  1: number;
}

export interface ConvertedBoundary {
  geometry: {
    type: "MultiPolygon";
    coordinates: number[][][][];
  } | null;
  areaHa: number | null;
  rings: { type: string; passable: boolean; pointCount: number }[];
  notes: string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function closeRing(points: number[][]): number[][] {
  if (points.length === 0) return points;
  const first = points[0];
  const last = points[points.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) return points;
  return [...points, [first[0], first[1]]];
}

function ringPoints(ring: Record<string, unknown>): number[][] {
  const raw = Array.isArray(ring.points) ? ring.points : [];
  const coords: number[][] = [];
  for (const point of raw) {
    const item = asRecord(point);
    if (!item) continue;
    const lat = Number(item.lat);
    const lon = Number(item.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    coords.push([lon, lat]);
  }
  return closeRing(coords);
}

export function areaToHectares(area: unknown): number | null {
  const item = asRecord(area);
  if (!item) return null;
  const value = Number(item.valueAsDouble ?? item.value);
  if (!Number.isFinite(value)) return null;
  const unit = String(item.unit || "").trim().toLowerCase();
  if (!unit) return null;
  if (unit === "ha" || unit === "[ha]" || unit === "hectare" || unit === "hectares") return value;
  if (unit === "ac" || unit === "acre" || unit === "acres" || unit === "[acr_us]" || unit === "acr") return value * 0.40468564224;
  if (unit === "m2" || unit === "sqm" || unit === "m^2" || unit === "[m2]") return value / 10000;
  return null;
}

export function convertDeereBoundary(boundary: unknown): ConvertedBoundary {
  const notes: string[] = [];
  const ringsMeta: { type: string; passable: boolean; pointCount: number }[] = [];
  const body = asRecord(boundary);
  if (!body) return { geometry: null, areaHa: null, rings: [], notes: ["boundary_missing"] };

  const polygons = Array.isArray(body.multipolygons)
    ? body.multipolygons
    : Array.isArray(body.multipolygon)
      ? body.multipolygon
      : [];
  const coordinates: number[][][][] = [];

  for (const polygon of polygons) {
    const poly = asRecord(polygon);
    if (!poly) continue;
    const rings = Array.isArray(poly.rings) ? poly.rings : [];
    const exteriors: number[][][] = [];
    const interiors: number[][][] = [];
    for (const ring of rings) {
      const item = asRecord(ring);
      if (!item) continue;
      const type = String(item.type || "exterior").toLowerCase();
      const passable = item.passable === undefined ? true : Boolean(item.passable);
      const points = ringPoints(item);
      ringsMeta.push({ type, passable, pointCount: points.length });
      if (points.length < 4) {
        notes.push("ring_too_short");
        continue;
      }
      if (type === "interior") interiors.push(points);
      else exteriors.push(points);
    }
    if (exteriors.length === 0) {
      notes.push("polygon_missing_exterior");
      continue;
    }
    for (let i = 0; i < exteriors.length; i += 1) {
      const polyCoords = [exteriors[i]];
      if (i === 0) polyCoords.push(...interiors);
      else if (interiors.length) notes.push("interior_attached_to_first_exterior");
      coordinates.push(polyCoords);
    }
  }

  if (coordinates.length === 0) notes.push("no_usable_rings");
  return {
    geometry: coordinates.length ? { type: "MultiPolygon", coordinates } : null,
    areaHa: areaToHectares(body.area),
    rings: ringsMeta,
    notes,
  };
}

export function fieldIdFromBoundary(boundary: unknown): string | null {
  const body = asRecord(boundary);
  if (!body) return null;
  const links = Array.isArray(body.links) ? body.links : [];
  for (const link of links) {
    const item = asRecord(link);
    if (!item || item.rel !== "field") continue;
    const uri = String(item.uri || "");
    const match = uri.match(/\/fields\/([^/?\s]+)/);
    if (match) return match[1];
  }
  return null;
}

export function farmNameFromField(field: unknown): string {
  const body = asRecord(field);
  if (!body) return "";
  const farms = asRecord(body.farms);
  const list = farms && Array.isArray(farms.farms) ? farms.farms : Array.isArray(body.farms) ? body.farms : [];
  for (const farm of list) {
    const item = asRecord(farm);
    const name = item ? String(item.name || "").trim() : "";
    if (name) return name;
  }
  return String(body.farmName || "").trim();
}
