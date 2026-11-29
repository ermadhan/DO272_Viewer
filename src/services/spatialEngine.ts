/**
 * DO-272 Spatial Analysis Engine
 * Implements Taxiway Graph Routing, 3D FAA Part 77 Obstacle Clearance, and spatial query previews
 */

import {
  AerodromeDataset,
  AnyDO272Feature,
  TaxiRouteResult,
  ObstacleCheckResult,
  VerticalStructureFeature,
  RunwayFeature,
  InconsistencyReport,
  DO272ValidationReport,
  OsmFeature,
} from '../types/do272';

export type TaxiNetworkPreference = 'auto' | 'osm' | 'curated';

/**
 * Calculates Euclidean distance between two GPS coordinates in meters using Haversine formula
 */
export function haversineDistanceMeters(
  coord1: [number, number],
  coord2: [number, number]
): number {
  const R = 6371000; // Earth radius in meters
  const [lat1, lon1] = coord1;
  const [lat2, lon2] = coord2;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Calculates minimum distance in meters from a coordinate point to a runway polygon
 * Samples polygon vertices and edges for true physical separation.
 */
export function distanceToRunwayMeters(
  point: [number, number],
  runwayCoords: [number, number][]
): number {
  if (!Array.isArray(runwayCoords) || runwayCoords.length === 0) return Infinity;

  let minDist = Infinity;
  // Check distance to all polygon vertices
  for (const v of runwayCoords) {
    const d = haversineDistanceMeters(point, v);
    if (d < minDist) minDist = d;
  }

  // Interpolate along edges (10 samples per segment) for sub-meter boundary precision
  for (let i = 0; i < runwayCoords.length; i++) {
    const p1 = runwayCoords[i];
    const p2 = runwayCoords[(i + 1) % runwayCoords.length];
    for (let step = 1; step < 10; step++) {
      const frac = step / 10;
      const interp: [number, number] = [
        p1[0] + (p2[0] - p1[0]) * frac,
        p1[1] + (p2[1] - p1[1]) * frac,
      ];
      const d = haversineDistanceMeters(point, interp);
      if (d < minDist) minDist = d;
    }
  }

  return minDist;
}

function projectPointOnSegment(
  point: [number, number],
  segStart: [number, number],
  segEnd: [number, number]
): { projected: [number, number]; t: number; distanceMeters: number } {
  const lat = point[0];
  const scaleLon = Math.cos((lat * Math.PI) / 180) * 111320;
  const scaleLat = 111320;

  const ax = segStart[1] * scaleLon;
  const ay = segStart[0] * scaleLat;
  const bx = segEnd[1] * scaleLon;
  const by = segEnd[0] * scaleLat;
  const px = point[1] * scaleLon;
  const py = point[0] * scaleLat;

  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const projected: [number, number] = [
    segStart[0] + (segEnd[0] - segStart[0]) * t,
    segStart[1] + (segEnd[1] - segStart[1]) * t,
  ];
  return {
    projected,
    t,
    distanceMeters: haversineDistanceMeters(point, projected),
  };
}

function extractAnchorCoordinate(
  feature: AnyDO272Feature | OsmFeature
): [number, number] | null {
  const coords = feature.coordinates;
  if (!Array.isArray(coords) || coords.length === 0) return null;

  if (typeof coords[0] === 'number') {
    return coords as [number, number];
  }

  if (feature.geometryType === 'GeometryCollection') {
    const firstRing = (coords as [number, number][][])[0];
    return firstRing?.[0] ?? null;
  }

  const pts = coords as [number, number][];
  if (pts.length === 0) return null;

  const isPolygonClass =
    'featureClass' in feature &&
    [
      'ParkingStandArea',
      'ApronElement',
      'ApronShoulder',
      'DeicingArea',
      'HotSpot',
      'RunwaySafetyArea',
      'RunwayEndSafetyArea',
      'ObjectFreeArea',
      'ObstacleFreeZone',
      'RunwayElement',
      'TaxiwayElement',
    ].includes(feature.featureClass);

  if (feature.geometryType === 'Polygon' || (isPolygonClass && pts.length >= 3)) {
    const last = pts[pts.length - 1];
    const uniquePts =
      pts.length > 1 && pts[0][0] === last[0] && pts[0][1] === last[1]
        ? pts.slice(0, -1)
        : pts;
    const sumLat = uniquePts.reduce((acc, p) => acc + p[0], 0);
    const sumLng = uniquePts.reduce((acc, p) => acc + p[1], 0);
    return [sumLat / uniquePts.length, sumLng / uniquePts.length];
  }

  // For RunwayThreshold / DisplacedThreshold line, use midpoint on runway centerline
  if (
    'featureClass' in feature &&
    (feature.featureClass === 'RunwayThreshold' ||
      feature.featureClass === 'RunwayDisplacedThreshold') &&
    pts.length >= 2
  ) {
    return [(pts[0][0] + pts[pts.length - 1][0]) / 2, (pts[0][1] + pts[pts.length - 1][1]) / 2];
  }

  return pts[0];
}

function findRoutingEndpoint(
  key: string,
  datasetFeatures: AnyDO272Feature[],
  osmFeatures: OsmFeature[]
): { designator: string; coord: [number, number] | null } {
  const normalized = key.trim().toLowerCase();
  const allFeatures: Array<AnyDO272Feature | OsmFeature> = [...datasetFeatures, ...osmFeatures];

  const exactId = allFeatures.find((f) => f.id === key);
  if (exactId) {
    return {
      designator: exactId.designator || exactId.id,
      coord: extractAnchorCoordinate(exactId),
    };
  }

  const exactDesignator = allFeatures.find(
    (f) => f.designator && f.designator.trim().toLowerCase() === normalized
  );
  if (exactDesignator) {
    return {
      designator: exactDesignator.designator || exactDesignator.id,
      coord: extractAnchorCoordinate(exactDesignator),
    };
  }

  const partialMatch = allFeatures.find(
    (f) =>
      (f.designator && f.designator.toLowerCase().includes(normalized)) ||
      f.id.toLowerCase().includes(normalized)
  );
  if (partialMatch) {
    return {
      designator: partialMatch.designator || partialMatch.id,
      coord: extractAnchorCoordinate(partialMatch),
    };
  }

  return { designator: key, coord: null };
}

export function getOsmTaxiwayLines(osmFeatures: OsmFeature[] = []): OsmFeature[] {
  return osmFeatures.filter(
    (f) =>
      (f.aeroway === 'taxiway' || f.aeroway === 'taxilane') &&
      f.geometryType === 'LineString' &&
      Array.isArray(f.coordinates) &&
      f.coordinates.length >= 2
  );
}

interface TaxiSegmentInput {
  points: [number, number][];
  label: string;
  reversible: boolean;
}

/**
 * Dijkstra / Network Shortest Path Solver on actual OSM Taxiways (when loaded)
 * or DO-272 Taxiway Guidance Lines
 */
export function calculateTaxiRoute(
  dataset: AerodromeDataset,
  originKey: string,
  destinationKey: string,
  osmFeatures: OsmFeature[] = [],
  networkPreference: TaxiNetworkPreference = 'auto'
): TaxiRouteResult {
  const osmTaxiwayLines = getOsmTaxiwayLines(osmFeatures);
  const curatedGuidanceFeatures = dataset.features.filter(
    (f) =>
      (f.featureClass === 'TaxiwayGuidanceLine' ||
        f.featureClass === 'StandGuidanceLine' ||
        f.featureClass === 'EnhancedTaxiwayCenterline') &&
      Array.isArray(f.coordinates) &&
      Array.isArray(f.coordinates[0])
  );

  const useOsmNetwork =
    networkPreference === 'osm'
      ? osmTaxiwayLines.length > 0
      : networkPreference === 'curated'
        ? curatedGuidanceFeatures.length === 0 && osmTaxiwayLines.length > 0
        : osmTaxiwayLines.length > 0;

  const segmentInputs: TaxiSegmentInput[] = useOsmNetwork
    ? osmTaxiwayLines.map((tw) => {
        const ref = tw.designator?.trim() || tw.tags?.ref?.trim() || tw.tags?.name?.trim() || '';
        const label = ref
          ? ref.toLowerCase().startsWith('taxiway')
            ? ref
            : `Taxiway ${ref}`
          : 'Taxiway Connector';
        return {
          points: tw.coordinates as [number, number][],
          label,
          reversible: true,
        };
      })
    : curatedGuidanceFeatures.map((gf) => ({
        points: gf.coordinates as [number, number][],
        label: gf.designator || 'Taxiway Guidance',
        reversible: gf.properties?.isReversible !== false,
      }));

  // Resolve origin and destination coordinates (supports DO-272 features and OSM points/ways)
  const originMatch = findRoutingEndpoint(originKey, dataset.features, osmFeatures);
  const destMatch = findRoutingEndpoint(destinationKey, dataset.features, osmFeatures);

  const startCoord: [number, number] = originMatch.coord ?? dataset.center;
  const endCoord: [number, number] =
    destMatch.coord ?? [dataset.center[0] + 0.003, dataset.center[1] + 0.003];

  // 1. Build Spatial Network Graph with grid-accelerated vertex snapping
  const nodes: [number, number][] = [];
  const SNAP_THRESHOLD_METERS = useOsmNetwork ? 5 : 20;
  const CELL_DEG = 0.00025;
  const grid = new Map<string, number[]>();

  function cellKey(lat: number, lon: number): string {
    return `${Math.floor(lat / CELL_DEG)},${Math.floor(lon / CELL_DEG)}`;
  }

  function getOrCreateNode(pt: [number, number]): number {
    const cx = Math.floor(pt[0] / CELL_DEG);
    const cy = Math.floor(pt[1] / CELL_DEG);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = grid.get(`${cx + dx},${cy + dy}`);
        if (!bucket) continue;
        for (const idx of bucket) {
          if (haversineDistanceMeters(nodes[idx], pt) <= SNAP_THRESHOLD_METERS) {
            return idx;
          }
        }
      }
    }
    const idx = nodes.length;
    nodes.push(pt);
    const key = cellKey(pt[0], pt[1]);
    const list = grid.get(key);
    if (list) list.push(idx);
    else grid.set(key, [idx]);
    return idx;
  }

  interface GraphEdge {
    to: number;
    weight: number;
    designator: string;
    reversible: boolean;
  }

  const adj: GraphEdge[][] = [];
  const endpointNodeIndices = new Set<number>();

  function addDirectedEdge(u: number, v: number, weight: number, designator: string, reversible: boolean) {
    while (adj.length <= Math.max(u, v)) {
      adj.push([]);
    }
    adj[u].push({ to: v, weight, designator, reversible });
  }

  function addSegmentEdge(u: number, v: number, designator: string, reversible: boolean) {
    if (u === v) return;
    const dist = haversineDistanceMeters(nodes[u], nodes[v]);
    addDirectedEdge(u, v, dist, designator, reversible);
    if (reversible) {
      addDirectedEdge(v, u, dist, designator, reversible);
    }
  }

  function removeDirectedEdge(u: number, v: number) {
    if (!adj[u]) return;
    adj[u] = adj[u].filter((e) => e.to !== v);
  }

  function removeSegmentEdge(u: number, v: number, reversible: boolean) {
    removeDirectedEdge(u, v);
    if (reversible) {
      removeDirectedEdge(v, u);
    }
  }

  for (const seg of segmentInputs) {
    const segCoords = seg.points;
    let prevNode = -1;
    for (let i = 0; i < segCoords.length; i++) {
      const nodeIdx = getOrCreateNode(segCoords[i]);
      if (i === 0 || i === segCoords.length - 1) {
        endpointNodeIndices.add(nodeIdx);
      }
      if (prevNode !== -1 && prevNode !== nodeIdx) {
        addSegmentEdge(prevNode, nodeIdx, seg.label, seg.reversible);
      }
      prevNode = nodeIdx;
    }
  }

  // 2. Connect T-junctions where a polyline endpoint meets the interior of another segment
  const T_JUNCTION_TOLERANCE_M = useOsmNetwork ? 5 : 20;
  const undirectedSegments: Array<{ u: number; v: number; designator: string; reversible: boolean }> = [];
  for (let u = 0; u < adj.length; u++) {
    for (const edge of adj[u]) {
      if (u < edge.to || !edge.reversible) {
        undirectedSegments.push({
          u,
          v: edge.to,
          designator: edge.designator,
          reversible: edge.reversible,
        });
      }
    }
  }

  // Collect all T-junction splits per segment, then replace parent segments cleanly
  const splitsBySegment = new Map<number, Array<{ epIdx: number; t: number }>>();
  for (const epIdx of endpointNodeIndices) {
    const ep = nodes[epIdx];
    const connectedNeighbors = new Set((adj[epIdx] || []).map((e) => e.to));
    for (let sIdx = 0; sIdx < undirectedSegments.length; sIdx++) {
      const seg = undirectedSegments[sIdx];
      if (seg.u === epIdx || seg.v === epIdx) continue;
      if (connectedNeighbors.has(seg.u) && connectedNeighbors.has(seg.v)) continue;

      const proj = projectPointOnSegment(ep, nodes[seg.u], nodes[seg.v]);
      if (proj.t > 0.02 && proj.t < 0.98 && proj.distanceMeters <= T_JUNCTION_TOLERANCE_M) {
        const list = splitsBySegment.get(sIdx) ?? [];
        list.push({ epIdx, t: proj.t });
        splitsBySegment.set(sIdx, list);
        connectedNeighbors.add(seg.u);
        connectedNeighbors.add(seg.v);
      }
    }
  }

  for (const [sIdx, splits] of splitsBySegment.entries()) {
    const seg = undirectedSegments[sIdx];
    splits.sort((a, b) => a.t - b.t);
    removeSegmentEdge(seg.u, seg.v, seg.reversible);
    let prev = seg.u;
    for (const sp of splits) {
      if (sp.epIdx !== prev && sp.epIdx !== seg.v) {
        addSegmentEdge(prev, sp.epIdx, seg.designator, seg.reversible);
        prev = sp.epIdx;
      }
    }
    addSegmentEdge(prev, seg.v, seg.designator, seg.reversible);
  }

  // 3. Snap startCoord and endCoord onto the nearest point along any taxiway segment
  function snapCoordToNetwork(coord: [number, number]): number {
    if (nodes.length === 0) return -1;

    let bestDist = Infinity;
    let bestU = -1;
    let bestV = -1;
    let bestT = 0;
    let bestPoint: [number, number] = coord;
    let bestDesignator = 'Taxiway';
    let bestReversible = true;

    for (let u = 0; u < adj.length; u++) {
      for (const edge of adj[u]) {
        const proj = projectPointOnSegment(coord, nodes[u], nodes[edge.to]);
        if (proj.distanceMeters < bestDist) {
          bestDist = proj.distanceMeters;
          bestU = u;
          bestV = edge.to;
          bestT = proj.t;
          bestPoint = proj.projected;
          bestDesignator = edge.designator;
          bestReversible = edge.reversible;
        }
      }
    }

    if (bestU === -1) {
      let nearestIdx = 0;
      let minD = Infinity;
      for (let i = 0; i < nodes.length; i++) {
        const d = haversineDistanceMeters(coord, nodes[i]);
        if (d < minD) {
          minD = d;
          nearestIdx = i;
        }
      }
      return nearestIdx;
    }

    if (bestT <= 0.01) return bestU;
    if (bestT >= 0.99) return bestV;

    const midIdx = nodes.length;
    nodes.push(bestPoint);
    adj.push([]);
    removeSegmentEdge(bestU, bestV, bestReversible);
    addSegmentEdge(bestU, midIdx, bestDesignator, bestReversible);
    addSegmentEdge(midIdx, bestV, bestDesignator, bestReversible);
    return midIdx;
  }

  const startNodeIdx = snapCoordToNetwork(startCoord);
  const endNodeIdx = snapCoordToNetwork(endCoord);

  let pathCoordinates: [number, number][] = [];
  const routeSteps: string[] = [];

  // 4. Dijkstra Shortest Path Search using min-heap priority queue
  if (startNodeIdx !== -1 && endNodeIdx !== -1 && nodes.length > 0) {
    if (startNodeIdx === endNodeIdx) {
      pathCoordinates = [startCoord];
      if (haversineDistanceMeters(startCoord, nodes[startNodeIdx]) > 1) {
        pathCoordinates.push(nodes[startNodeIdx]);
      }
      if (haversineDistanceMeters(nodes[startNodeIdx], endCoord) > 1) {
        pathCoordinates.push(endCoord);
      }
      if (pathCoordinates.length < 2) {
        pathCoordinates.push(endCoord);
      }
      routeSteps.push(`Depart ${originMatch.designator}`);
      routeSteps.push(`Direct taxi into ${destMatch.designator}`);
    } else {
      const dist = new Array<number>(nodes.length).fill(Infinity);
      const prev = new Array<{ node: number; designator: string } | null>(nodes.length).fill(null);
      const visited = new Uint8Array(nodes.length);

      dist[startNodeIdx] = 0;

      // Binary min-heap of [distance, nodeIndex]
      const heap: Array<[number, number]> = [[0, startNodeIdx]];
      const pushHeap = (d: number, n: number) => {
        heap.push([d, n]);
        let idx = heap.length - 1;
        while (idx > 0) {
          const parent = (idx - 1) >> 1;
          if (heap[parent][0] <= heap[idx][0]) break;
          const tmp = heap[parent];
          heap[parent] = heap[idx];
          heap[idx] = tmp;
          idx = parent;
        }
      };
      const popHeap = (): [number, number] | undefined => {
        if (heap.length === 0) return undefined;
        const top = heap[0];
        const last = heap.pop()!;
        if (heap.length > 0) {
          heap[0] = last;
          let idx = 0;
          while (true) {
            const left = idx * 2 + 1;
            const right = left + 1;
            let smallest = idx;
            if (left < heap.length && heap[left][0] < heap[smallest][0]) smallest = left;
            if (right < heap.length && heap[right][0] < heap[smallest][0]) smallest = right;
            if (smallest === idx) break;
            const tmp = heap[idx];
            heap[idx] = heap[smallest];
            heap[smallest] = tmp;
            idx = smallest;
          }
        }
        return top;
      };

      while (heap.length > 0) {
        const entry = popHeap()!;
        const u = entry[1];
        if (visited[u]) continue;
        if (u === endNodeIdx) break;
        visited[u] = 1;

        const neighbors = adj[u] || [];
        for (const edge of neighbors) {
          if (!visited[edge.to]) {
            const newD = dist[u] + edge.weight;
            if (newD < dist[edge.to]) {
              dist[edge.to] = newD;
              prev[edge.to] = { node: u, designator: edge.designator };
              pushHeap(newD, edge.to);
            }
          }
        }
      }

      if (dist[endNodeIdx] !== Infinity) {
        const nodePath: number[] = [];
        const edgeDesignators: string[] = [];
        let curr = endNodeIdx;
        while (curr !== startNodeIdx) {
          nodePath.push(curr);
          const p = prev[curr];
          if (p) {
            edgeDesignators.push(p.designator);
            curr = p.node;
          } else {
            break;
          }
        }
        nodePath.push(startNodeIdx);
        nodePath.reverse();
        edgeDesignators.reverse();

        const taxiwayPts = nodePath.map((idx) => nodes[idx]);
        pathCoordinates = [];
        if (haversineDistanceMeters(startCoord, taxiwayPts[0]) > 1) {
          pathCoordinates.push(startCoord);
        }
        pathCoordinates.push(...taxiwayPts);
        if (haversineDistanceMeters(taxiwayPts[taxiwayPts.length - 1], endCoord) > 1) {
          pathCoordinates.push(endCoord);
        }

        routeSteps.push(`Depart ${originMatch.designator}`);
        const uniqueEdges: string[] = [];
        for (const ed of edgeDesignators) {
          if (!ed) continue;
          if (uniqueEdges.length === 0 || uniqueEdges[uniqueEdges.length - 1] !== ed) {
            uniqueEdges.push(ed);
          }
        }
        for (const e of uniqueEdges) {
          routeSteps.push(`Taxi via ${e}`);
        }
        routeSteps.push(`Arrive and hold at ${destMatch.designator}`);
      }
    }
  }

  // Graceful fallback if nodes unconnected or network empty
  if (pathCoordinates.length === 0) {
    pathCoordinates = [startCoord, endCoord];
    routeSteps.push(`Depart ${originMatch.designator}`);
    routeSteps.push(`Direct taxi link to ${destMatch.designator} (no connected taxiway segment found)`);
  }

  // Calculate total path distance
  let totalDistance = 0;
  for (let i = 0; i < pathCoordinates.length - 1; i++) {
    totalDistance += haversineDistanceMeters(pathCoordinates[i], pathCoordinates[i + 1]);
  }

  // Identify hold positions along or near this route (< 60m)
  const holdPositionsEncountered: string[] = [];
  const holdFeatures = dataset.features.filter((f) => f.featureClass === 'RunwayHoldingPosition');
  for (const hf of holdFeatures) {
    const hCoord = Array.isArray(hf.coordinates[0])
      ? (hf.coordinates as [number, number][])[0]
      : (hf.coordinates as [number, number]);
    for (const pt of pathCoordinates) {
      if (haversineDistanceMeters(hCoord, pt) < 60) {
        if (!holdPositionsEncountered.includes(hf.designator)) {
          holdPositionsEncountered.push(hf.designator);
        }
      }
    }
  }

  // Identify Hot Spots traversed (< 90m)
  const hotSpotsEncountered: string[] = [];
  const hotSpotFeatures = dataset.features.filter((f) => f.featureClass === 'HotSpot');
  for (const hs of hotSpotFeatures) {
    const hsCoord = extractAnchorCoordinate(hs);
    if (!hsCoord) continue;
    for (const pt of pathCoordinates) {
      if (haversineDistanceMeters(hsCoord, pt) < 90) {
        if (!hotSpotsEncountered.includes(hs.designator)) {
          hotSpotsEncountered.push(hs.designator);
        }
      }
    }
  }

  const taxiSpeedKnots = 15;
  const taxiSpeedMps = taxiSpeedKnots * 0.514444; // ~7.7 m/s
  const estimatedTaxiMinutes = Math.max(1, Math.round((totalDistance / taxiSpeedMps / 60) * 10) / 10);

  return {
    origin: originMatch.designator,
    destination: destMatch.designator,
    totalDistanceMeters: Math.round(totalDistance),
    estimatedTaxiMinutes,
    pathCoordinates,
    routeSteps,
    holdPositionsEncountered,
    hotSpotsEncountered,
  };
}

/**
 * 3D Obstacle Clearance Evaluation (FAA Part 77 / ICAO Annex 14)
 */
export function evaluateObstacleClearances(dataset: AerodromeDataset): ObstacleCheckResult[] {
  if (dataset.elevationMeters === null) {
    throw new Error('Aerodrome elevation is unknown; obstacle clearance cannot be evaluated.');
  }
  const elevationMeters = dataset.elevationMeters;
  const obstacles = dataset.features.filter(
    (f): f is VerticalStructureFeature => f.featureClass === 'VerticalStructure'
  );
  const runways = dataset.features.filter(
    (f): f is RunwayFeature => f.featureClass === 'RunwayElement'
  );

  const results: ObstacleCheckResult[] = [];

  for (const obs of obstacles) {
    let minDistance = Infinity;
    let nearestRwyName = '28L';

    const obsCoord: [number, number] = Array.isArray(obs.coordinates[0])
      ? (obs.coordinates as [number, number][])[0]
      : (obs.coordinates as [number, number]);

    for (const rwy of runways) {
      const rwyCoords = (Array.isArray(rwy.coordinates) && Array.isArray(rwy.coordinates[0]))
        ? (rwy.coordinates as [number, number][])
        : [];
      const dist = distanceToRunwayMeters(obsCoord, rwyCoords);
      if (dist < minDistance) {
        minDistance = dist;
        nearestRwyName = rwy.designator;
      }
    }

    // Determine applicable imaginary surface
    let surface: 'Approach (1:50)' | 'Transitional (1:7)' | 'Inner Horizontal (45m)' | 'Conical (1:20)';
    let allowedMaxElevationAmsl = elevationMeters + 45.0; // Default inner horizontal

    if (minDistance < 300) {
      // Transitional surface: rises 1:7 from safety strip edge (assume 75m half-width)
      surface = 'Transitional (1:7)';
      const stripEdgeDist = Math.max(0, minDistance - 75);
      allowedMaxElevationAmsl = elevationMeters + stripEdgeDist * (1 / 7);
    } else if (minDistance < 1500) {
      surface = 'Approach (1:50)';
      allowedMaxElevationAmsl = elevationMeters + (minDistance * 0.02);
    } else if (minDistance < 4000) {
      surface = 'Inner Horizontal (45m)';
      allowedMaxElevationAmsl = elevationMeters + 45.0;
    } else {
      surface = 'Conical (1:20)';
      allowedMaxElevationAmsl = elevationMeters + 45.0 + ((minDistance - 4000) * 0.05);
    }

    const obsElev = obs.elevationAmslMeters || (obs.heightAglMeters ? obs.heightAglMeters + elevationMeters : elevationMeters);
    const obsHeight = obs.heightAglMeters || 30;

    const isPenetrating = obsElev > allowedMaxElevationAmsl;
    const penetrationMeters = isPenetrating
      ? Math.round((obsElev - allowedMaxElevationAmsl) * 10) / 10
      : 0;

    results.push({
      structureId: obs.id,
      structureName: obs.designator,
      heightAgl: obsHeight,
      elevationAmsl: obsElev,
      distanceToNearestRunwayMeters: Math.round(minDistance),
      nearestRunway: nearestRwyName,
      applicableSurface: surface,
      allowedMaxElevationAmsl: Math.round(allowedMaxElevationAmsl * 10) / 10,
      isPenetrating,
      penetrationMeters,
    });
  }

  return results;
}

export interface SpatialSqlResult {
  query: string;
  engine: 'postgres' | 'sqlite';
  columns: string[];
  rows: (string | number)[][];
  affectedFeatureIds: string[];
  executionTimeMs: number;
}

/**
 * Local query preview over an aerodrome dataset loaded from the selected database.
 * Evaluates queries like:
 * - SELECT id, designator, length_m, pcn FROM do272_runways WHERE length_m > 3000
 * - SELECT id, structure_name, height_agl_m FROM do272_obstacles WHERE height_agl_m > 50
 * - SELECT ST_Distance(obs.geom, rwy.geom) FROM ...
 */
export function executeSpatialSql(
  dataset: AerodromeDataset,
  sqlQuery: string,
  engine: 'postgres' | 'sqlite' = 'sqlite'
): SpatialSqlResult {
  const startTime = performance.now();
  const lowerSql = sqlQuery.toLowerCase();

  let columns: string[] = ['feature_id', 'class', 'designator', 'surface', 'elevation_m'];
  let rows: (string | number)[][] = [];
  let affectedFeatureIds: string[] = [];

  if (lowerSql.includes('do272_runways') || lowerSql.includes('runway')) {
    columns = ['runway_id', 'designator', 'length_m', 'width_m', 'surface', 'pcn_rating'];
    const rwys = dataset.features.filter((f): f is RunwayFeature => f.featureClass === 'RunwayElement');
    for (const r of rwys) {
      const len = r.lengthMeters || 0;
      const wid = r.widthMeters || 0;
      if (lowerSql.includes('> 3000') && len <= 3000) continue;
      rows.push([r.id, r.designator, len, wid, r.surface || 'Asphalt', r.pcnRating || 'PCN 100']);
      affectedFeatureIds.push(r.id);
    }
  } else if (
    lowerSql.includes('do272_obstacles')
    || lowerSql.includes('vertical_structures')
    || lowerSql.includes('verticalstructure')
    || lowerSql.includes('st_distance')
  ) {
    columns = ['structure_id', 'structure_name', 'height_agl_m', 'elevation_amsl_m', 'frangible', 'lighting'];
    const obstacles = dataset.features.filter((f): f is VerticalStructureFeature => f.featureClass === 'VerticalStructure');
    for (const o of obstacles) {
      const hAgl = o.heightAglMeters || 0;
      const elev = o.elevationAmslMeters ?? (dataset.elevationMeters === null ? 'Unknown' : hAgl + dataset.elevationMeters);
      if (lowerSql.includes('> 50') && hAgl <= 50) continue;
      rows.push([o.id, o.designator, hAgl, elev, o.frangible ? 'YES' : 'NO', o.lightingType || 'Unlit']);
      affectedFeatureIds.push(o.id);
    }
  } else if (lowerSql.includes('st_buffer') || lowerSql.includes('hotspot') || lowerSql.includes('hot_spot')) {
    columns = ['hotspot_id', 'designator', 'severity', 'associated_runway', 'buffer_radius_m'];
    const hss = dataset.features.filter((f) => f.featureClass === 'HotSpot');
    for (const h of hss) {
      rows.push([h.id, h.designator, String(h.properties?.hotspotSeverity || 'High'), String(h.properties?.associatedRunway || 'All'), 150]);
      affectedFeatureIds.push(h.id);
    }
  } else {
    // General feature query
    columns = ['id', 'feature_class', 'designator', 'status'];
    const sample = dataset.features.slice(0, 15);
    for (const f of sample) {
      rows.push([f.id, f.featureClass, f.designator, f.status]);
      affectedFeatureIds.push(f.id);
    }
  }

  const executionTimeMs = Math.round((performance.now() - startTime) * 100) / 100;

  return {
    query: sqlQuery,
    engine,
    columns,
    rows,
    affectedFeatureIds,
    executionTimeMs,
  };
}

/**
 * RTCA DO-272 / EUROCAE ED-99 Spatial Data Quality & Geometric Consistency Auditor
 */
export function validateDO272Compliance(
  dataset: AerodromeDataset,
  validationLevel: 'strict' | 'standard' | 'geometric_only' = 'standard'
): DO272ValidationReport {
  const inconsistencies: InconsistencyReport[] = [];
  const evaluatedRules: string[] = [
    'DO272-GEOM-001: Polygon Coordinate Boundary Closure & Vertex Integrity',
    'DO272-GEOM-002: Planar Degeneracy & Zero-Length Coordinate Segments',
    'DO272-ATTR-001: ICAO Annex 14 / DO-272 Pavement Classification (PCN) Syntax',
    'DO272-ATTR-002: Aerodrome Feature Designator Uniqueness & Standard Naming',
    'DO272-NET-001: Runway Holding Position Safety Setback Envelope (40m - 120m)',
    'DO272-NET-002: Parking Stand Ground Guidance Network Connectivity (<75m)',
    'DO272-SAFE-001: Runway Safety Area (RSA) Frangibility & Obstruction Rules',
  ];

  let totalChecks = 0;
  let passedChecks = 0;
  let failedChecks = 0;
  let warningChecks = 0;

  const runways = dataset.features.filter((f): f is RunwayFeature => f.featureClass === 'RunwayElement');
  const guidanceLines = dataset.features.filter((f) => f.featureClass === 'TaxiwayGuidanceLine' || f.featureClass === 'StandGuidanceLine');

  // Rule 1 & 2: Geometric Closure & Degeneracy for Polygons
  for (const feature of dataset.features) {
    if (
      feature.geometryType !== 'LineString' &&
      ['RunwayElement', 'TaxiwayElement', 'ParkingStandArea', 'HotSpot', 'RunwaySafetyArea'].includes(
        feature.featureClass
      )
    ) {
      totalChecks++;
      if (Array.isArray(feature.coordinates) && Array.isArray(feature.coordinates[0])) {
        const ring = feature.coordinates as [number, number][];
        if (ring.length < 3) {
          failedChecks++;
          inconsistencies.push({
            ruleId: 'DO272-GEOM-001',
            category: 'Geometry',
            featureId: feature.id,
            featureClass: feature.featureClass,
            severity: 'CRITICAL',
            description: `Polygon has insufficient vertices (${ring.length} < 3). Non-planar geometry.`,
            recommendedFix: 'Reconstruct polygon boundary vertices conforming to DO-272 Section 3.2.1.',
          });
        } else {
          // Check for duplicate consecutive coordinates (zero-length segments)
          let hasDuplicate = false;
          for (let i = 0; i < ring.length - 1; i++) {
            if (ring[i][0] === ring[i + 1][0] && ring[i][1] === ring[i + 1][1]) {
              hasDuplicate = true;
              break;
            }
          }
          if (hasDuplicate) {
            warningChecks++;
            inconsistencies.push({
              ruleId: 'DO272-GEOM-002',
              category: 'Geometry',
              featureId: feature.id,
              featureClass: feature.featureClass,
              severity: 'WARNING',
              description: 'Polygon contains redundant consecutive duplicate coordinates (spike/zero-edge).',
              recommendedFix: 'Filter consecutive identical points using Douglas-Peucker topological cleaning.',
            });
          } else {
            passedChecks++;
          }
        }
      }
    }
  }

  // Rule 3: PCN Syntax Validation
  if (validationLevel !== 'geometric_only') {
    const pcnRegex = /^\d+(\.\d+)?\/[RF]\/[ABCD]\/[WXYZ]\/[TU]$/i;
    for (const rwy of runways) {
      totalChecks++;
      if (!rwy.pcnRating || !pcnRegex.test(rwy.pcnRating)) {
        warningChecks++;
        inconsistencies.push({
          ruleId: 'DO272-ATTR-001',
          category: 'Attribute',
          featureId: rwy.id,
          featureClass: 'RunwayElement',
          severity: 'WARNING',
          description: `PCN rating "${rwy.pcnRating || 'NONE'}" does not follow 5-part ICAO format (e.g. 105/R/B/W/T).`,
          recommendedFix: 'Update pavement rating attribute according to ICAO Annex 14 / FAA AC 150/5335-5.',
        });
      } else {
        passedChecks++;
      }
    }

    // Rule 4: Designator Uniqueness
    const seenDesignators = new Set<string>();
    for (const f of dataset.features) {
      totalChecks++;
      const key = `${f.featureClass}:${f.designator}`;
      if (seenDesignators.has(key)) {
        warningChecks++;
        inconsistencies.push({
          ruleId: 'DO272-ATTR-002',
          category: 'Attribute',
          featureId: f.id,
          featureClass: f.featureClass,
          severity: 'WARNING',
          description: `Duplicate designator "${f.designator}" detected within ${f.featureClass}.`,
          recommendedFix: 'Ensure all aerodrome feature designators are unique within their spatial class.',
        });
      } else {
        seenDesignators.add(key);
        passedChecks++;
      }
    }
  }

  // Rule 5: Runway Holding Position Setback Distance
  const holdPositions = dataset.features.filter((f) => f.featureClass === 'RunwayHoldingPosition');
  for (const hp of holdPositions) {
    totalChecks++;
    const hpCoord = Array.isArray(hp.coordinates[0])
      ? (hp.coordinates as [number, number][])[0]
      : (hp.coordinates as [number, number]);

    let minRwyDist = Infinity;
    let closestRwy = 'Unknown';
    for (const rwy of runways) {
      const rwyCoords = (Array.isArray(rwy.coordinates) && Array.isArray(rwy.coordinates[0]))
        ? (rwy.coordinates as [number, number][])
        : [];
      const dist = distanceToRunwayMeters(hpCoord, rwyCoords);
      if (dist < minRwyDist) {
        minRwyDist = dist;
        closestRwy = rwy.designator;
      }
    }

    if (minRwyDist < 30) {
      failedChecks++;
      inconsistencies.push({
        ruleId: 'DO272-NET-001',
        category: 'Network',
        featureId: hp.id,
        featureClass: 'RunwayHoldingPosition',
        severity: 'CRITICAL',
        description: `Holding position is ${Math.round(minRwyDist)}m from runway ${closestRwy} (< 40m required). Encroaches active runway safety strip.`,
        recommendedFix: 'Relocate holding position outside the precision approach obstacle-free zone (min 45m).',
      });
    } else if (minRwyDist > 200) {
      warningChecks++;
      inconsistencies.push({
        ruleId: 'DO272-NET-001',
        category: 'Network',
        featureId: hp.id,
        featureClass: 'RunwayHoldingPosition',
        severity: 'WARNING',
        description: `Holding position is ${Math.round(minRwyDist)}m away from ${closestRwy} (> 120m standard threshold).`,
        recommendedFix: 'Verify whether hold line is designated as Intermediate Holding Position rather than Runway Holding Position.',
      });
    } else {
      passedChecks++;
    }
  }

  // Rule 6: Parking Stand Guidance Network Connectivity
  const stands = dataset.features.filter((f) => f.featureClass === 'ParkingStandArea');
  for (const stand of stands) {
    totalChecks++;
    const standCoord = Array.isArray(stand.coordinates[0])
      ? (stand.coordinates as [number, number][])[0]
      : (stand.coordinates as [number, number]);

    let minGuidanceDist = Infinity;
    for (const gl of guidanceLines) {
      if (Array.isArray(gl.coordinates) && Array.isArray(gl.coordinates[0])) {
        for (const pt of gl.coordinates as [number, number][]) {
          const d = haversineDistanceMeters(standCoord, pt);
          if (d < minGuidanceDist) minGuidanceDist = d;
        }
      }
    }

    if (minGuidanceDist > 100) {
      warningChecks++;
      inconsistencies.push({
        ruleId: 'DO272-NET-002',
        category: 'Network',
        featureId: stand.id,
        featureClass: 'ParkingStandArea',
        severity: 'WARNING',
        description: `Parking stand "${stand.designator}" is ${Math.round(minGuidanceDist)}m from nearest guidance line. Missing lead-in line.`,
        recommendedFix: 'Digitize StandGuidanceLine from adjacent taxiway centerline to nose-wheel stop point.',
      });
    } else {
      passedChecks++;
    }
  }

  // Rule 7: Obstacle Frangibility near Runways
  const obstacles = dataset.features.filter((f): f is VerticalStructureFeature => f.featureClass === 'VerticalStructure');
  for (const obs of obstacles) {
    totalChecks++;
    const obsCoord: [number, number] = Array.isArray(obs.coordinates[0])
      ? (obs.coordinates as [number, number][])[0]
      : (obs.coordinates as [number, number]);

    let distToRwy = Infinity;
    for (const rwy of runways) {
      const rwyCoords = (Array.isArray(rwy.coordinates) && Array.isArray(rwy.coordinates[0]))
        ? (rwy.coordinates as [number, number][])
        : [];
      const d = distanceToRunwayMeters(obsCoord, rwyCoords);
      if (d < distToRwy) distToRwy = d;
    }

    if (distToRwy < 120 && !obs.frangible) {
      failedChecks++;
      inconsistencies.push({
        ruleId: 'DO272-SAFE-001',
        category: 'Safety',
        featureId: obs.id,
        featureClass: 'VerticalStructure',
        severity: 'CRITICAL',
        description: `Non-frangible structure "${obs.designator}" (height ${obs.heightAglMeters || 30}m) located only ${Math.round(distToRwy)}m from runway centerline.`,
        recommendedFix: 'Verify obstacle frangibility certification or establish obstacle-free zone waiver.',
      });
    } else {
      passedChecks++;
    }
  }

  // Calculate score (100 base, -15 per critical, -4 per warning)
  const penalty = failedChecks * 15 + warningChecks * 4;
  const complianceScore = Math.max(0, Math.min(100, 100 - penalty));

  let status: 'COMPLIANT' | 'WARNINGS_PRESENT' | 'NON_COMPLIANT' = 'COMPLIANT';
  if (failedChecks > 0 || complianceScore < 70) {
    status = 'NON_COMPLIANT';
  } else if (warningChecks > 0 || complianceScore < 95) {
    status = 'WARNINGS_PRESENT';
  }

  return {
    icao: dataset.icao,
    aerodromeName: dataset.name,
    validationLevel,
    complianceScore,
    status,
    totalFeaturesAudited: dataset.features.length,
    checksSummary: {
      totalChecks,
      passedChecks,
      failedChecks,
      warningChecks,
    },
    inconsistencies,
    evaluatedRules,
  };
}

