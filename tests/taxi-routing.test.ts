import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { executeMCPTool, runMCPAgent } from '../src/services/mcpAgentService';
import { calculateTaxiRoute, haversineDistanceMeters } from '../src/services/spatialEngine';
import type { AerodromeDataset, OsmFeature } from '../src/types/do272';

function makeDataset(overrides: Partial<AerodromeDataset> = {}): AerodromeDataset {
  return {
    icao: 'TEST',
    iata: 'TST',
    name: 'Test Aerodrome',
    city: 'Testville',
    country: 'US',
    center: [37.62, -122.38],
    elevationMeters: 4,
    magneticVariation: '13E',
    transitionAltitudeFt: 18000,
    source: 'Curated Hub (DO-272/ED-99)',
    features: [
      {
        id: 'STAND-A1',
        aerodromeId: 'TEST',
        featureClass: 'ParkingStandArea',
        designator: 'Gate A1',
        status: 'Active',
        geometryType: 'Polygon',
        coordinates: [
          [37.6199, -122.3851],
          [37.6201, -122.3851],
          [37.6201, -122.3849],
          [37.6199, -122.3849],
          [37.6199, -122.3851],
        ],
        properties: {},
        standNumber: 'A1',
        hasJetBridge: true,
        icaoCodeLetter: 'E',
      },
      {
        id: 'HOLD-28L',
        aerodromeId: 'TEST',
        featureClass: 'RunwayHoldingPosition',
        designator: 'HOLD RWY 28L',
        status: 'Active',
        geometryType: 'Point',
        coordinates: [37.625, -122.375],
        properties: { associatedRunway: '28L', distanceFromCenterlineMeters: 75 },
        holdingCategory: 'CAT III',
      },
      // Coarse synthetic straight shortcut directly connecting Gate A1 to HOLD RWY 28L
      {
        id: 'TGL-SHORTCUT',
        aerodromeId: 'TEST',
        featureClass: 'TaxiwayGuidanceLine',
        designator: 'Seed Shortcut',
        status: 'Active',
        geometryType: 'LineString',
        coordinates: [
          [37.62, -122.385],
          [37.625, -122.375],
        ],
        properties: { isReversible: true },
        isReversible: true,
      },
    ],
    ...overrides,
  };
}

function makeOsmTaxiway(
  id: number,
  ref: string,
  coordinates: [number, number][],
  aeroway: 'taxiway' | 'taxilane' = 'taxiway'
): OsmFeature {
  return {
    id: `OSM-way-${id}`,
    osmType: 'way',
    osmId: id,
    version: 1,
    timestamp: null,
    aeroway,
    designator: ref,
    geometryType: 'LineString',
    coordinates,
    tags: { aeroway, ref },
  };
}

test('prefers actual OSM taxiways over coarse curated guidance lines by default and supports curated override', () => {
  const dataset = makeDataset();

  // Real curved L-shaped taxiway path (East along Alpha, then North along Bravo)
  // deliberately detouring around an apron/runway obstacle at [37.6225, -122.38]
  const osmFeatures: OsmFeature[] = [
    makeOsmTaxiway(101, 'A', [
      [37.62, -122.385],
      [37.62, -122.38],
      [37.62, -122.375],
    ]),
    makeOsmTaxiway(102, 'B', [
      [37.62, -122.375],
      [37.6225, -122.375],
      [37.625, -122.375],
    ]),
  ];

  const osmRoute = calculateTaxiRoute(dataset, 'STAND-A1', 'HOLD-28L', osmFeatures, 'auto');
  assert.ok(osmRoute.pathCoordinates.length >= 4, 'Expected multi-waypoint OSM taxiway path');
  assert.ok(
    osmRoute.routeSteps.some((s) => s.includes('Taxiway A')) &&
      osmRoute.routeSteps.some((s) => s.includes('Taxiway B')),
    `Expected Taxiway A and Taxiway B in route steps, got: ${osmRoute.routeSteps.join(' | ')}`
  );
  // Corner vertex [37.62, -122.375] must be traversed instead of the diagonal Seed Shortcut
  assert.ok(
    osmRoute.pathCoordinates.some(
      (pt) => haversineDistanceMeters(pt, [37.62, -122.375]) < 10
    ),
    'Expected route to turn via actual taxiway corner [37.62, -122.375]'
  );

  const curatedRoute = calculateTaxiRoute(dataset, 'STAND-A1', 'HOLD-28L', osmFeatures, 'curated');
  assert.ok(
    curatedRoute.routeSteps.some((s) => s.includes('Seed Shortcut')),
    `Expected curated override to use Seed Shortcut, got: ${curatedRoute.routeSteps.join(' | ')}`
  );
  assert.ok(curatedRoute.totalDistanceMeters < osmRoute.totalDistanceMeters);
});

test('splits T-junctions and snaps endpoints onto the nearest segment interior instead of far vertices', () => {
  const dataset = makeDataset({
    features: [
      {
        id: 'STAND-MID',
        aerodromeId: 'TEST',
        featureClass: 'ParkingStandArea',
        designator: 'Bay 12',
        status: 'Active',
        geometryType: 'Point',
        // Positioned right beside the middle of a long horizontal Taxiway M segment (offset ~11m south)
        coordinates: [37.6199, -122.38],
        properties: {},
        standNumber: '12',
        hasJetBridge: false,
        icaoCodeLetter: 'C',
      },
      {
        id: 'HOLD-NORTH',
        aerodromeId: 'TEST',
        featureClass: 'RunwayHoldingPosition',
        designator: 'HOLD NORTH',
        status: 'Active',
        geometryType: 'Point',
        coordinates: [37.624, -122.378],
        properties: { associatedRunway: '28R', distanceFromCenterlineMeters: 60 },
        holdingCategory: 'CAT I',
      },
    ],
  });

  // Main spine M runs from -122.390 to -122.370 without any vertex near -122.380 or -122.378.
  // Branch N starts mid-segment at [37.62002, -122.378] (T-junction within 5m tolerance) and runs North.
  const osmFeatures: OsmFeature[] = [
    makeOsmTaxiway(201, 'M', [
      [37.62, -122.39],
      [37.62, -122.37],
    ]),
    makeOsmTaxiway(202, 'N', [
      [37.62002, -122.378],
      [37.624, -122.378],
    ]),
  ];

  const route = calculateTaxiRoute(dataset, 'STAND-MID', 'HOLD-NORTH', osmFeatures);
  assert.ok(
    route.routeSteps.some((s) => s.includes('Taxiway M')) &&
      route.routeSteps.some((s) => s.includes('Taxiway N')),
    `Expected T-junction transition Taxiway M -> Taxiway N, got: ${route.routeSteps.join(' | ')}`
  );
  // Path length should be roughly 11m (entry) + 177m (along M from -122.380 to -122.378) + 445m (along N) = ~635m,
  // NOT ~2200m detouring to vertex -122.390 or -122.370.
  assert.ok(
    route.totalDistanceMeters < 750,
    `Expected segment projection + T-junction route < 750m, got ${route.totalDistanceMeters}m`
  );
});

test('resolves OSM parking positions and runways in executeMCPTool and runMCPAgent when curated holds/stands are absent', async () => {
  const dataset = makeDataset({
    icao: 'VOBL_SYN',
    features: [
      {
        id: 'RWY-09R',
        aerodromeId: 'VOBL_SYN',
        featureClass: 'RunwayElement',
        designator: '09R/27L',
        status: 'Active',
        geometryType: 'Polygon',
        coordinates: [
          [13.195, 77.702],
          [13.1955, 77.702],
          [13.1955, 77.71],
          [13.195, 77.71],
          [13.195, 77.702],
        ],
        properties: {},
        surface: 'Asphalt',
        lengthMeters: 4000,
        widthMeters: 45,
        pcnRating: '100/F/B/W/T',
      },
    ],
  });

  const osmFeatures: OsmFeature[] = [
    makeOsmTaxiway(301, 'A', [
      [13.199, 77.704],
      [13.199, 77.708],
      [13.196, 77.708],
    ]),
    makeOsmTaxiway(302, 'A2', [
      [13.196, 77.708],
      [13.1955, 77.708],
    ]),
    {
      id: 'OSM-node-901',
      osmType: 'node',
      osmId: 901,
      version: 1,
      timestamp: null,
      aeroway: 'parking_position',
      designator: 'Bay 1',
      geometryType: 'Point',
      coordinates: [13.199, 77.704],
      tags: { aeroway: 'parking_position', ref: 'Bay 1' },
    },
    {
      id: 'OSM-node-912',
      osmType: 'node',
      osmId: 912,
      version: 1,
      timestamp: null,
      aeroway: 'parking_position',
      designator: 'Bay 12',
      geometryType: 'Point',
      coordinates: [13.199, 77.706],
      tags: { aeroway: 'parking_position', ref: 'Bay 12' },
    },
  ];

  const toolRes = executeMCPTool(
    'do272_find_taxi_route',
    { icao: dataset.icao, origin: 'Bay 12', destination: '09R/27L' },
    dataset,
    osmFeatures
  );
  assert.equal(toolRes.response.error, undefined);
  const result = toolRes.response.result as {
    origin: string;
    destination: string;
    route_instructions: string[];
    waypoints_count: number;
  };
  assert.equal(result.origin, 'Bay 12');
  assert.equal(result.destination, '09R/27L');
  assert.ok(result.route_instructions.some((s) => s.includes('Taxiway A')));
  assert.ok(result.waypoints_count >= 4);

  const agentMsg = await runMCPAgent(
    'Provide taxi route clearance from Bay 12 to 09R/27L',
    dataset,
    [],
    osmFeatures
  );
  assert.equal(agentMsg.toolInvocations?.[0]?.toolName, 'do272_find_taxi_route');
  assert.equal(agentMsg.mapSyncPayload?.type, 'route');
  assert.equal(agentMsg.mapSyncPayload?.taxiRoute?.origin, 'Bay 12');
  assert.ok(
    agentMsg.mapSyncPayload?.taxiRoute?.routeSteps.some((s) => s.includes('Taxiway A'))
  );
});

test('routes along actual persisted OSM taxiways in local SQLite DB for KSFO and VOBL when available', () => {
  const dbPath = path.resolve(process.cwd(), 'python_backend', 'do272_aerodromes.db');
  if (!fs.existsSync(dbPath)) {
    return;
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const loadAerodrome = (icao: string): AerodromeDataset | null => {
      const aero = db
        .prepare(
          'SELECT icao, iata, name, city, country, center_lat, center_lng, elevation_m, magnetic_variation, transition_altitude_ft, source FROM do272_aerodromes WHERE icao = ?'
        )
        .get(icao) as Record<string, any> | undefined;
      if (!aero) return null;
      const featureRows = db
        .prepare('SELECT payload FROM do272_features WHERE aerodrome_id = ? ORDER BY feature_index')
        .all(icao) as Array<{ payload: string }>;
      return {
        icao: aero.icao,
        iata: aero.iata,
        name: aero.name,
        city: aero.city,
        country: aero.country,
        center: [aero.center_lat, aero.center_lng],
        elevationMeters: aero.elevation_m,
        magneticVariation: aero.magnetic_variation,
        transitionAltitudeFt: aero.transition_altitude_ft,
        source: aero.source,
        features: featureRows.map((r) => JSON.parse(r.payload)),
      };
    };

    const loadLatestOsmFeatures = (icao: string): OsmFeature[] => {
      const row = db
        .prepare(
          'SELECT payload FROM do272_source_snapshots WHERE aerodrome_id = ? AND source_kind = ? ORDER BY id DESC LIMIT 1'
        )
        .get(icao, 'osm') as { payload: string } | undefined;
      if (!row) return [];
      const parsed = JSON.parse(row.payload) as { legacy?: boolean; dataset?: { features?: any[] } };
      const rawFeatures = parsed.dataset?.features ?? [];
      if (parsed.legacy && rawFeatures.some((f) => !('osmType' in f))) {
        return rawFeatures.map((f) => {
          const coords = f.coordinates;
          const isPoint = Array.isArray(coords) && typeof coords[0] === 'number';
          const parts = String(f.id ?? '').split('-');
          const osmId = Number(parts[parts.length - 1] ?? 0);
          const tags = f.properties?.osmTags ?? {};
          return {
            id: `OSM-${isPoint ? 'node' : 'way'}-${osmId}`,
            osmType: isPoint ? 'node' : 'way',
            osmId,
            version: null,
            timestamp: null,
            aeroway: tags.aeroway ?? '',
            designator: tags.ref || tags.name || '',
            geometryType: isPoint ? 'Point' : 'LineString',
            coordinates: coords,
            tags,
          } satisfies OsmFeature;
        });
      }
      return rawFeatures as OsmFeature[];
    };

    const ksfo = loadAerodrome('KSFO');
    const ksfoOsm = loadLatestOsmFeatures('KSFO');
    if (ksfo && ksfoOsm.length > 0) {
      const route = calculateTaxiRoute(ksfo, 'STAND-A1', 'HOLD-28L', ksfoOsm);
      assert.ok(
        route.pathCoordinates.length > 20,
        `Expected dense real OSM taxiway trajectory for KSFO, got ${route.pathCoordinates.length} points`
      );
      assert.ok(
        route.routeSteps.some((s) => s.startsWith('Taxi via Taxiway')),
        `Expected named OSM taxiway turns for KSFO, got: ${route.routeSteps.join(' | ')}`
      );
    }

    const vobl = loadAerodrome('VOBL');
    const voblOsm = loadLatestOsmFeatures('VOBL');
    if (vobl && voblOsm.length > 0) {
      const bay1 = voblOsm.find(
        (f) => f.aeroway === 'parking_position' && f.designator
      );
      const rwy = vobl.features.find((f) => f.featureClass === 'RunwayElement');
      if (bay1 && rwy) {
        const route = calculateTaxiRoute(vobl, bay1.id, rwy.id, voblOsm);
        assert.ok(
          route.pathCoordinates.length > 10,
          `Expected connected OSM taxiway trajectory for VOBL, got ${route.pathCoordinates.length} points`
        );
        assert.ok(
          !route.routeSteps.some((s) => s.includes('no connected taxiway segment found')),
          `Expected VOBL route to follow connected OSM taxiways, got: ${route.routeSteps.join(' | ')}`
        );
      }
    }
  } finally {
    db.close();
  }
});
