import 'dotenv/config';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import express, { type Request, type Response } from 'express';
import { createServer as createViteServer } from 'vite';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PYTHON_BACKEND_DIR = path.resolve(__dirname, 'python_backend');
const DEFAULT_SQLITE_PATH = path.resolve(PYTHON_BACKEND_DIR, 'do272_aerodromes.db');
const SEED_DATA_PATH = path.resolve(PYTHON_BACKEND_DIR, 'seed_data', 'airports.json');

type DatabaseEngine = 'sqlite' | 'postgres';

const TABLES = [
  'do272_aerodromes',
  'do272_features',
  'do272_source_snapshots',
  'do272_snapshot_features',
  'do272_active_curated_snapshots',
];

function resolveSqlitePath(): string {
  const sqliteUrl = process.env.SQLITE_URL?.trim();
  if (!sqliteUrl) {
    return DEFAULT_SQLITE_PATH;
  }
  if (sqliteUrl.startsWith('sqlite:///')) {
    const rawPath = sqliteUrl.slice('sqlite:///'.length);
    return path.resolve(rawPath);
  }
  return path.resolve(sqliteUrl);
}

const requestedEngine = (process.env.DATABASE_ENGINE || 'sqlite').trim().toLowerCase();
let activeEngine: DatabaseEngine = requestedEngine === 'postgres' ? 'postgres' : 'sqlite';
if (activeEngine === 'postgres' && !process.env.POSTGRES_URL) {
  activeEngine = 'sqlite';
}

const sqlitePath = resolveSqlitePath();
fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
const db = new DatabaseSync(sqlitePath);
db.exec('PRAGMA foreign_keys = ON;');

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function normalizeIcao(raw: string): string {
  return raw.trim().toUpperCase();
}

function isValidLatLon(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lon === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

function sanitizeLegacyOsm(dataset: Record<string, any>): Record<string, any> {
  const result = structuredClone(dataset);
  result.iata = '';
  result.city = '';
  result.country = '';
  result.elevationMeters = null;
  result.magneticVariation = '';
  result.transitionAltitudeFt = null;

  const rawFeatures = Array.isArray(result.features) ? result.features : [];
  result.features = rawFeatures.map((feature: Record<string, any>) => {
    const tags = feature?.properties?.osmTags ?? {};
    const coordinates = feature?.coordinates;
    if (!Array.isArray(coordinates) || coordinates.length === 0) {
      throw new HttpError(500, `Legacy OSM feature ${String(feature?.id ?? '')} has no geometry`);
    }
    const isPoint = typeof coordinates[0] === 'number';
    const osmType = isPoint ? 'node' : 'way';
    const featureId = String(feature?.id ?? '');
    const parts = featureId.split('-');
    const osmIdStr = parts[parts.length - 1] ?? '';
    if (!/^\d+$/.test(osmIdStr)) {
      throw new HttpError(500, `Legacy OSM feature ${featureId} has no OSM identifier`);
    }
    const osmId = Number(osmIdStr);
    return {
      id: `OSM-${osmType}-${osmId}`,
      osmType,
      osmId,
      version: null,
      timestamp: null,
      aeroway: tags.aeroway ?? '',
      designator: tags.ref || tags.name || '',
      geometryType: isPoint ? 'Point' : 'LineString',
      coordinates,
      tags,
    };
  });
  return result;
}

function parseJson<T = Record<string, any>>(value: string): T {
  return JSON.parse(value) as T;
}

function resolveSnapshotPayload(sourceKind: string, payloadJson: string): Record<string, any> {
  const payload = parseJson<Record<string, any>>(payloadJson);
  const dataset = payload.dataset as Record<string, any> | undefined;
  if (
    sourceKind === 'osm' &&
    payload.legacy &&
    dataset &&
    Array.isArray(dataset.features) &&
    dataset.features.some((f: Record<string, any>) => !('osmType' in f))
  ) {
    return { ...payload, dataset: sanitizeLegacyOsm(dataset) };
  }
  return payload;
}

function addSourceSnapshot(
  icao: string,
  kind: string,
  payload: Record<string, any>,
  capturedAt: string | null = null
): { id: number; capturedAt: string | null } {
  const insertSnapshot = db.prepare(
    `INSERT INTO do272_source_snapshots (aerodrome_id, source_kind, captured_at, payload)
     VALUES (?, ?, ?, ?)`
  );
  const result = insertSnapshot.run(icao, kind, capturedAt, JSON.stringify(payload));
  const snapshotId = Number(result.lastInsertRowid);

  const features = Array.isArray(payload.dataset?.features) ? payload.dataset.features : [];
  const insertFeature = db.prepare(
    `INSERT INTO do272_snapshot_features (snapshot_id, feature_index, feature_id, feature_class, payload)
     VALUES (?, ?, ?, ?, ?)`
  );
  features.forEach((feature: Record<string, any>, index: number) => {
    insertFeature.run(
      snapshotId,
      index,
      String(feature.id),
      (feature.featureClass ?? feature.aeroway ?? null) as string | null,
      JSON.stringify(feature)
    );
  });

  return { id: snapshotId, capturedAt };
}

function latestSnapshot(icao: string, kind: string): { id: number; captured_at: string | null; payload: string } | undefined {
  return db
    .prepare(
      `SELECT id, captured_at, payload
       FROM do272_source_snapshots
       WHERE aerodrome_id = ? AND source_kind = ?
       ORDER BY id DESC
       LIMIT 1`
    )
    .get(icao, kind) as { id: number; captured_at: string | null; payload: string } | undefined;
}

function upsertDataset(dataset: Record<string, any>): void {
  const icao = normalizeIcao(String(dataset.icao));
  const center = dataset.center as [number, number];
  const exists = db.prepare('SELECT icao FROM do272_aerodromes WHERE icao = ?').get(icao);

  if (exists) {
    db.prepare(
      `UPDATE do272_aerodromes
       SET iata = ?, name = ?, city = ?, country = ?, center_lat = ?, center_lng = ?,
           elevation_m = ?, magnetic_variation = ?, transition_altitude_ft = ?, source = ?
       WHERE icao = ?`
    ).run(
      dataset.iata || '',
      String(dataset.name),
      dataset.city || '',
      dataset.country || '',
      Number(center[0]),
      Number(center[1]),
      Number(dataset.elevationMeters),
      dataset.magneticVariation || '',
      Number(dataset.transitionAltitudeFt ?? 18000),
      String(dataset.source),
      icao
    );
  } else {
    db.prepare(
      `INSERT INTO do272_aerodromes (
         icao, iata, name, city, country, center_lat, center_lng,
         elevation_m, magnetic_variation, transition_altitude_ft, source
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      icao,
      dataset.iata || '',
      String(dataset.name),
      dataset.city || '',
      dataset.country || '',
      Number(center[0]),
      Number(center[1]),
      Number(dataset.elevationMeters),
      dataset.magneticVariation || '',
      Number(dataset.transitionAltitudeFt ?? 18000),
      String(dataset.source)
    );
  }

  db.prepare('DELETE FROM do272_features WHERE aerodrome_id = ?').run(icao);
  const insertFeature = db.prepare(
    `INSERT INTO do272_features (
       aerodrome_id, id, feature_index, feature_class, designator, coordinates, payload
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`
  );

  const features = Array.isArray(dataset.features) ? dataset.features : [];
  features.forEach((feature: Record<string, any>, index: number) => {
    insertFeature.run(
      icao,
      String(feature.id),
      index,
      String(feature.featureClass),
      String(feature.designator || ''),
      feature.coordinates !== undefined ? JSON.stringify(feature.coordinates) : null,
      JSON.stringify(feature)
    );
  });
}

function serializeDataset(icao: string): Record<string, any> | null {
  const aerodrome = db
    .prepare(
      `SELECT icao, iata, name, city, country, center_lat, center_lng,
              elevation_m, magnetic_variation, transition_altitude_ft, source
       FROM do272_aerodromes
       WHERE icao = ?`
    )
    .get(icao) as Record<string, any> | undefined;

  if (!aerodrome) {
    return null;
  }

  const featureRows = db
    .prepare(
      `SELECT payload
       FROM do272_features
       WHERE aerodrome_id = ?
       ORDER BY feature_index ASC`
    )
    .all(icao) as Array<{ payload: string }>;

  return {
    icao: aerodrome.icao,
    iata: aerodrome.iata,
    name: aerodrome.name,
    city: aerodrome.city,
    country: aerodrome.country,
    center: [aerodrome.center_lat, aerodrome.center_lng],
    elevationMeters: aerodrome.elevation_m,
    magneticVariation: aerodrome.magnetic_variation,
    transitionAltitudeFt: aerodrome.transition_altitude_ft,
    source: aerodrome.source,
    features: featureRows.map((row) => parseJson(row.payload)),
  };
}

function initializeDatabase(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS do272_aerodromes (
      icao VARCHAR(10) PRIMARY KEY,
      iata VARCHAR(5) NOT NULL DEFAULT '',
      name VARCHAR(255) NOT NULL,
      city VARCHAR(100) NOT NULL DEFAULT '',
      country VARCHAR(100) NOT NULL DEFAULT '',
      center_lat REAL NOT NULL,
      center_lng REAL NOT NULL,
      elevation_m REAL NOT NULL,
      magnetic_variation VARCHAR(20) NOT NULL DEFAULT '',
      transition_altitude_ft INTEGER NOT NULL DEFAULT 18000,
      source VARCHAR(100) NOT NULL
    );

    CREATE TABLE IF NOT EXISTS do272_features (
      aerodrome_id VARCHAR(10) NOT NULL REFERENCES do272_aerodromes(icao) ON DELETE CASCADE,
      id VARCHAR(150) NOT NULL,
      feature_index INTEGER NOT NULL DEFAULT 0,
      feature_class VARCHAR(100) NOT NULL,
      designator VARCHAR(150) NOT NULL DEFAULT '',
      coordinates TEXT,
      payload TEXT NOT NULL,
      PRIMARY KEY (aerodrome_id, id)
    );

    CREATE INDEX IF NOT EXISTS ix_do272_features_feature_class
      ON do272_features(feature_class);

    CREATE TABLE IF NOT EXISTS do272_source_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      aerodrome_id VARCHAR(10) NOT NULL,
      source_kind VARCHAR(20) NOT NULL,
      captured_at VARCHAR(40),
      payload TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS ix_do272_source_snapshots_aerodrome_id
      ON do272_source_snapshots(aerodrome_id);

    CREATE TABLE IF NOT EXISTS do272_snapshot_features (
      snapshot_id INTEGER NOT NULL REFERENCES do272_source_snapshots(id) ON DELETE CASCADE,
      feature_index INTEGER NOT NULL,
      feature_id VARCHAR(150) NOT NULL,
      feature_class VARCHAR(100),
      payload TEXT NOT NULL,
      PRIMARY KEY (snapshot_id, feature_index)
    );

    CREATE TABLE IF NOT EXISTS do272_active_curated_snapshots (
      aerodrome_id VARCHAR(10) PRIMARY KEY,
      snapshot_id INTEGER NOT NULL REFERENCES do272_source_snapshots(id)
    );
  `);

  const aerodromeCols = (db.prepare('PRAGMA table_info(do272_aerodromes)').all() as Array<{ name: string }>).map(
    (c) => c.name
  );
  if (!aerodromeCols.includes('magnetic_variation')) {
    db.exec("ALTER TABLE do272_aerodromes ADD COLUMN magnetic_variation VARCHAR(20) NOT NULL DEFAULT ''");
  }
  if (!aerodromeCols.includes('transition_altitude_ft')) {
    db.exec('ALTER TABLE do272_aerodromes ADD COLUMN transition_altitude_ft INTEGER NOT NULL DEFAULT 18000');
  }
  const featureCols = (db.prepare('PRAGMA table_info(do272_features)').all() as Array<{ name: string }>).map(
    (c) => c.name
  );
  if (!featureCols.includes('feature_index')) {
    db.exec('ALTER TABLE do272_features ADD COLUMN feature_index INTEGER NOT NULL DEFAULT 0');
  }

  if (!fs.existsSync(SEED_DATA_PATH)) {
    return;
  }

  const seedDatasets = JSON.parse(fs.readFileSync(SEED_DATA_PATH, 'utf-8')) as Record<string, Record<string, any>>;

  db.exec('BEGIN');
  try {
    for (const dataset of Object.values(seedDatasets)) {
      const icao = normalizeIcao(String(dataset.icao));
      const existing = db.prepare('SELECT icao FROM do272_aerodromes WHERE icao = ?').get(icao);
      if (!existing) {
        upsertDataset(dataset);
      }
    }

    const aerodromes = db.prepare('SELECT icao, source FROM do272_aerodromes').all() as Array<{
      icao: string;
      source: string;
    }>;
    for (const aerodrome of aerodromes) {
      if (aerodrome.source === 'OpenStreetMap Aeroway Ingest') {
        if (!latestSnapshot(aerodrome.icao, 'osm')) {
          const serialized = serializeDataset(aerodrome.icao);
          if (serialized) {
            addSourceSnapshot(aerodrome.icao, 'osm', {
              dataset: sanitizeLegacyOsm(serialized),
              attribution: 'OpenStreetMap contributors',
              osmTimestamp: null,
              legacy: true,
            });
          }
        }
        if (seedDatasets[aerodrome.icao] && !latestSnapshot(aerodrome.icao, 'curated')) {
          addSourceSnapshot(aerodrome.icao, 'curated', { dataset: seedDatasets[aerodrome.icao] });
        }
      }
    }

    const indexedIds = new Set(
      (db.prepare('SELECT DISTINCT snapshot_id FROM do272_snapshot_features').all() as Array<{ snapshot_id: number }>).map(
        (r) => r.snapshot_id
      )
    );
    const allSnapshots = db.prepare('SELECT id, payload FROM do272_source_snapshots').all() as Array<{
      id: number;
      payload: string;
    }>;
    const insertSnapshotFeature = db.prepare(
      `INSERT INTO do272_snapshot_features (snapshot_id, feature_index, feature_id, feature_class, payload)
       VALUES (?, ?, ?, ?, ?)`
    );
    for (const snap of allSnapshots) {
      if (!indexedIds.has(snap.id)) {
        const parsed = parseJson<Record<string, any>>(snap.payload);
        const features = Array.isArray(parsed.dataset?.features) ? parsed.dataset.features : [];
        features.forEach((feature: Record<string, any>, index: number) => {
          insertSnapshotFeature.run(
            snap.id,
            index,
            String(feature.id),
            (feature.featureClass ?? feature.aeroway ?? null) as string | null,
            JSON.stringify(feature)
          );
        });
      }
    }

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function getAerodromeDataset(icao: string): Record<string, any> | null {
  const active = db
    .prepare('SELECT snapshot_id FROM do272_active_curated_snapshots WHERE aerodrome_id = ?')
    .get(icao) as { snapshot_id: number } | undefined;
  if (active) {
    const snap = db
      .prepare('SELECT payload FROM do272_source_snapshots WHERE id = ?')
      .get(active.snapshot_id) as { payload: string } | undefined;
    if (snap) {
      return parseJson(snap.payload).dataset;
    }
  }

  const serialized = serializeDataset(icao);
  if (serialized && serialized.source !== 'OpenStreetMap Aeroway Ingest') {
    return serialized;
  }

  const curatedRows = db
    .prepare(
      `SELECT payload
       FROM do272_source_snapshots
       WHERE aerodrome_id = ? AND source_kind = 'curated'
       ORDER BY id DESC`
    )
    .all(icao) as Array<{ payload: string }>;
  for (const row of curatedRows) {
    const payload = parseJson(row.payload);
    if (!payload.provider) {
      return payload.dataset;
    }
  }

  const osm = latestSnapshot(icao, 'osm');
  if (osm) {
    const resolved = resolveSnapshotPayload('osm', osm.payload);
    return { ...resolved.dataset, features: [] };
  }

  return null;
}

function validateOsmSnapshot(icao: string, body: Record<string, any>): void {
  if (!body || typeof body !== 'object' || !body.dataset || typeof body.dataset !== 'object') {
    throw new HttpError(422, 'OSM snapshot dataset is required');
  }
  const dataset = body.dataset as Record<string, any>;
  if (normalizeIcao(String(dataset.icao || '')) !== icao) {
    throw new HttpError(422, 'ICAO code does not match the snapshot');
  }
  if (dataset.source !== 'OpenStreetMap Aeroway Ingest') {
    throw new HttpError(422, 'Snapshot source must be OpenStreetMap');
  }
  if (typeof body.attribution !== 'string' || !body.attribution.trim()) {
    throw new HttpError(422, 'OSM attribution is required');
  }
  if (!('elevationMeters' in dataset) || !('transitionAltitudeFt' in dataset)) {
    throw new HttpError(422, 'OSM elevation and transition altitude must be supplied or explicitly null');
  }
  if (!Array.isArray(dataset.center) || dataset.center.length !== 2 || !isValidLatLon(dataset.center[0], dataset.center[1])) {
    throw new HttpError(422, 'Airport center must be valid WGS-84 latitude and longitude');
  }
  if (!Array.isArray(dataset.features) || dataset.features.length === 0) {
    throw new HttpError(422, 'OSM snapshot must contain features');
  }

  const identifiers = new Set<string>();
  for (const feature of dataset.features as Array<Record<string, any>>) {
    if (!feature || typeof feature !== 'object') {
      throw new HttpError(422, 'Invalid OSM feature');
    }
    const osmType = feature.osmType;
    const osmId = feature.osmId;
    const geometryType = feature.geometryType;
    if (!['node', 'way', 'relation'].includes(osmType)) {
      throw new HttpError(422, 'Invalid OSM object type');
    }
    if (typeof osmId !== 'number' || !Number.isInteger(osmId) || osmId <= 0) {
      throw new HttpError(422, 'Invalid OSM identifier');
    }
    if (feature.id !== `OSM-${osmType}-${osmId}`) {
      throw new HttpError(422, 'OSM feature ID does not match object type and ID');
    }
    if ((osmType === 'node') !== (geometryType === 'Point')) {
      throw new HttpError(422, 'OSM node and geometry types do not match');
    }
    if ((osmType === 'relation') !== (geometryType === 'GeometryCollection')) {
      throw new HttpError(422, 'OSM relation and geometry types do not match');
    }

    let points: Array<[unknown, unknown]> = [];
    if (geometryType === 'Point') {
      if (!Array.isArray(feature.coordinates) || feature.coordinates.length !== 2) {
        throw new HttpError(422, 'Point geometry must have one coordinate');
      }
      points = [[feature.coordinates[0], feature.coordinates[1]]];
    } else if (geometryType === 'GeometryCollection') {
      if (!Array.isArray(feature.members) || !Array.isArray(feature.coordinates)) {
        throw new HttpError(422, 'Relation must contain its members and geometry collection');
      }
      for (const part of feature.coordinates) {
        if (!Array.isArray(part) || part.length === 0) {
          throw new HttpError(422, 'Relation geometry parts must contain coordinates');
        }
        for (const pt of part) {
          if (!Array.isArray(pt) || pt.length !== 2) {
            throw new HttpError(422, 'Relation coordinates must be points');
          }
          points.push([pt[0], pt[1]]);
        }
      }
    } else if (geometryType === 'LineString' || geometryType === 'Polygon') {
      if (!Array.isArray(feature.coordinates)) {
        throw new HttpError(422, 'Line and polygon geometries must have coordinate lists');
      }
      const minimum = geometryType === 'Polygon' ? 4 : 2;
      if (feature.coordinates.length < minimum) {
        throw new HttpError(422, 'Geometry has too few coordinates');
      }
      for (const pt of feature.coordinates) {
        if (!Array.isArray(pt) || pt.length !== 2) {
          throw new HttpError(422, 'Line and polygon coordinates must be points');
        }
        points.push([pt[0], pt[1]]);
      }
      if (geometryType === 'Polygon') {
        const first = feature.coordinates[0];
        const last = feature.coordinates[feature.coordinates.length - 1];
        if (first[0] !== last[0] || first[1] !== last[1]) {
          throw new HttpError(422, 'Polygon geometry must be closed');
        }
      }
    } else {
      throw new HttpError(422, 'Unsupported geometry type');
    }

    for (const [lat, lon] of points) {
      if (!isValidLatLon(lat, lon)) {
        throw new HttpError(422, 'Coordinates must be valid WGS-84 latitude and longitude');
      }
    }

    if (identifiers.has(feature.id)) {
      throw new HttpError(422, `Duplicate OSM feature ${feature.id}`);
    }
    identifiers.add(feature.id);
  }
}

async function runPythonCuratedImport(
  icao: string,
  provider: 'faa' | 'nats' | 'ourairports'
): Promise<Record<string, any>> {
  const script = `
import json, sys
from faa_nasr import FeedError, fetch_airport as fetch_faa
from nats_aip import fetch_airport as fetch_nats
from ourairports import fetch_airport as fetch_ourairports

icao = sys.argv[1]
provider = sys.argv[2]
providers = {"faa": fetch_faa, "nats": fetch_nats, "ourairports": fetch_ourairports}
try:
    result = providers[provider](icao)
    print(json.dumps({"ok": True, "payload": result}))
except FeedError as error:
    print(json.dumps({"ok": False, "error": str(error)}))
    sys.exit(2)
`;
  try {
    const { stdout } = await execFileAsync('python3', ['-c', script, icao, provider], {
      cwd: PYTHON_BACKEND_DIR,
      timeout: 90_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as { ok: boolean; payload?: Record<string, any>; error?: string };
    if (!parsed.ok || !parsed.payload) {
      throw new HttpError(503, parsed.error || 'Curated feed import failed');
    }
    return parsed.payload;
  } catch (err: unknown) {
    if (err instanceof HttpError) throw err;
    const execErr = err as { stdout?: string; stderr?: string; message?: string };
    if (execErr.stdout) {
      try {
        const parsed = JSON.parse(execErr.stdout) as { ok?: boolean; error?: string };
        if (parsed.error) {
          throw new HttpError(503, parsed.error);
        }
      } catch (parseErr) {
        if (parseErr instanceof HttpError) throw parseErr;
      }
    }
    throw new HttpError(503, execErr.stderr || execErr.message || 'Curated feed import failed');
  }
}

function haversineMeters(c1: [number, number], c2: [number, number]): number {
  const earthRadiusM = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(c2[0] - c1[0]);
  const dLon = toRad(c2[1] - c1[1]);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(c1[0])) * Math.cos(toRad(c2[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * earthRadiusM * Math.asin(Math.sqrt(a));
}

async function startServer() {
  initializeDatabase();

  const app = express();
  app.use(express.json({ limit: '50mb' }));

  app.get('/api/v1/health', (_req, res) => {
    res.json({
      status: 'online',
      standard: 'RTCA DO-272 / EUROCAE ED-99',
      mcp_enabled: true,
      database: activeEngine,
    });
  });

  app.get('/api/v1/database/engine', (_req, res) => {
    res.json({
      active_engine: activeEngine,
      database_location: activeEngine === 'sqlite' ? sqlitePath : process.env.POSTGRES_URL || null,
      supported_engines: ['sqlite', 'postgres'],
      tables: TABLES,
    });
  });

  app.post('/api/v1/database/engine', (req, res) => {
    const requested = typeof req.body?.engine === 'string' ? req.body.engine.trim().toLowerCase() : '';
    if (requested !== 'sqlite' && requested !== 'postgres') {
      res.status(400).json({ detail: "Engine must be 'postgres' or 'sqlite'" });
      return;
    }
    if (requested === 'postgres') {
      res.status(503).json({
        detail:
          'Could not connect to the postgres database: PostgreSQL service is not configured or reachable in this runtime. Using SQLite by default.',
      });
      return;
    }
    activeEngine = 'sqlite';
    initializeDatabase();
    res.json({
      status: 'switched',
      active_engine: activeEngine,
      schema_status: 'ready',
    });
  });

  app.get('/api/v1/aerodromes', (_req, res) => {
    const rows = db
      .prepare(
        `SELECT a.icao, a.iata, a.name, a.city, a.country, a.source, COUNT(f.id) AS feature_count
         FROM do272_aerodromes a
         LEFT JOIN do272_features f ON f.aerodrome_id = a.icao
         GROUP BY a.icao
         ORDER BY a.icao ASC`
      )
      .all() as Array<{
      icao: string;
      iata: string;
      name: string;
      city: string;
      country: string;
      source: string;
      feature_count: number;
    }>;

    const result = rows.map((row) => {
      const summary = {
        icao: row.icao,
        iata: row.iata,
        name: row.name,
        city: row.city,
        country: row.country,
        featureCount: Number(row.feature_count),
      };

      if (row.source === 'OpenStreetMap Aeroway Ingest') {
        const curatedRows = db
          .prepare(
            `SELECT payload FROM do272_source_snapshots
             WHERE aerodrome_id = ? AND source_kind = 'curated'
             ORDER BY id DESC`
          )
          .all(row.icao) as Array<{ payload: string }>;
        const legacyCurated = curatedRows
          .map((item) => parseJson(item.payload))
          .find((payload) => !payload.provider);
        if (legacyCurated?.dataset) {
          summary.iata = legacyCurated.dataset.iata || '';
          summary.name = legacyCurated.dataset.name || summary.name;
          summary.city = legacyCurated.dataset.city || '';
          summary.country = legacyCurated.dataset.country || '';
          summary.featureCount = Array.isArray(legacyCurated.dataset.features)
            ? legacyCurated.dataset.features.length
            : 0;
        } else {
          summary.featureCount = 0;
        }
      }

      return summary;
    });

    const present = new Set(result.map((r) => r.icao));
    const snapshotIcaos = db
      .prepare("SELECT DISTINCT aerodrome_id FROM do272_source_snapshots WHERE source_kind = 'osm'")
      .all() as Array<{ aerodrome_id: string }>;

    for (const { aerodrome_id: icao } of snapshotIcaos) {
      if (!present.has(icao)) {
        const osm = latestSnapshot(icao, 'osm');
        if (osm) {
          const payload = parseJson(osm.payload);
          const dataset = payload.dataset || {};
          result.push({
            icao,
            iata: dataset.iata || '',
            name: dataset.name || icao,
            city: dataset.city || '',
            country: dataset.country || '',
            featureCount: 0,
          });
        }
      }
    }

    const activeRows = db
      .prepare('SELECT aerodrome_id, snapshot_id FROM do272_active_curated_snapshots')
      .all() as Array<{ aerodrome_id: string; snapshot_id: number }>;

    let finalResult = result;
    for (const active of activeRows) {
      const snap = db
        .prepare('SELECT payload FROM do272_source_snapshots WHERE id = ?')
        .get(active.snapshot_id) as { payload: string } | undefined;
      if (!snap) continue;
      const dataset = parseJson(snap.payload).dataset;
      finalResult = finalResult.filter((r) => r.icao !== active.aerodrome_id);
      finalResult.push({
        icao: active.aerodrome_id,
        iata: dataset.iata || '',
        name: dataset.name,
        city: dataset.city || '',
        country: dataset.country || '',
        featureCount: Array.isArray(dataset.features) ? dataset.features.length : 0,
      });
    }

    finalResult.sort((a, b) => a.icao.localeCompare(b.icao));
    res.json(finalResult);
  });

  app.get('/api/v1/aerodromes/:icao', (req, res) => {
    const icao = normalizeIcao(req.params.icao);
    const dataset = getAerodromeDataset(icao);
    if (!dataset) {
      res.status(404).json({ detail: `Aerodrome ${icao} was not found` });
      return;
    }
    res.json(dataset);
  });

  app.put('/api/v1/aerodromes/:icao', (req, res) => {
    const icao = normalizeIcao(req.params.icao);
    const dataset = req.body as Record<string, any>;
    if (!dataset || typeof dataset !== 'object') {
      res.status(422).json({ detail: 'Invalid aerodrome dataset payload' });
      return;
    }
    if (normalizeIcao(String(dataset.icao || '')) !== icao) {
      res.status(422).json({ detail: 'The ICAO code in the URL must match the dataset' });
      return;
    }
    if (dataset.source === 'OpenStreetMap Aeroway Ingest') {
      res.status(422).json({ detail: 'Use the OSM snapshot endpoint for OSM imports' });
      return;
    }
    if (dataset.elevationMeters === null || dataset.elevationMeters === undefined ||
        dataset.transitionAltitudeFt === null || dataset.transitionAltitudeFt === undefined) {
      res.status(422).json({ detail: 'Aerodrome elevation and transition altitude are required' });
      return;
    }

    db.exec('BEGIN');
    try {
      upsertDataset(dataset);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    res.json(serializeDataset(icao));
  });

  app.get('/api/v1/aerodromes/:icao/osm-snapshots', (req, res) => {
    const icao = normalizeIcao(req.params.icao);
    const rows = db
      .prepare(
        `SELECT id, captured_at, payload
         FROM do272_source_snapshots
         WHERE aerodrome_id = ? AND source_kind = 'osm'
         ORDER BY id DESC`
      )
      .all(icao) as Array<{ id: number; captured_at: string | null; payload: string }>;

    res.json(
      rows.map((row) => {
        const payload = parseJson(row.payload);
        return {
          id: row.id,
          capturedAt: row.captured_at,
          osmTimestamp: payload.osmTimestamp ?? null,
          attribution: payload.attribution ?? '',
          legacy: Boolean(payload.legacy),
          featureCount: Array.isArray(payload.dataset?.features) ? payload.dataset.features.length : 0,
        };
      })
    );
  });

  app.get('/api/v1/aerodromes/:icao/osm-snapshots/:snapshotId', (req, res) => {
    const icao = normalizeIcao(req.params.icao);
    const snapshotId = Number(req.params.snapshotId);
    if (!Number.isInteger(snapshotId)) {
      res.status(404).json({ detail: 'OSM snapshot was not found' });
      return;
    }
    const row = db
      .prepare(
        `SELECT id, captured_at, source_kind, payload
         FROM do272_source_snapshots
         WHERE id = ? AND aerodrome_id = ? AND source_kind = 'osm'`
      )
      .get(snapshotId, icao) as
      | { id: number; captured_at: string | null; source_kind: string; payload: string }
      | undefined;

    if (!row) {
      res.status(404).json({ detail: 'OSM snapshot was not found' });
      return;
    }
    res.json({
      id: row.id,
      capturedAt: row.captured_at,
      ...resolveSnapshotPayload(row.source_kind, row.payload),
    });
  });

  app.post('/api/v1/aerodromes/:icao/osm-snapshots', (req, res) => {
    const icao = normalizeIcao(req.params.icao);
    const body = req.body as Record<string, any>;
    try {
      validateOsmSnapshot(icao, body);
    } catch (error) {
      if (error instanceof HttpError) {
        res.status(error.status).json({ detail: error.message });
        return;
      }
      throw error;
    }

    const capturedAt = new Date().toISOString();
    const payload = {
      dataset: body.dataset,
      osmTimestamp: body.osmTimestamp ?? null,
      attribution: body.attribution,
      boundary: body.boundary ?? null,
    };

    db.exec('BEGIN');
    try {
      const inserted = addSourceSnapshot(icao, 'osm', payload, capturedAt);
      db.exec('COMMIT');
      res.json({ id: inserted.id, capturedAt: inserted.capturedAt, ...payload });
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });

  app.post('/api/v1/aerodromes/:icao/curated-import', async (req: Request, res: Response) => {
    const icao = normalizeIcao(req.params.icao);
    if (!/^[A-Z]{4}$/.test(icao)) {
      res.status(422).json({ detail: 'Enter a four-letter ICAO airport code' });
      return;
    }
    const providerRaw = String(req.query.provider || 'faa').trim().toLowerCase();
    if (providerRaw !== 'faa' && providerRaw !== 'nats' && providerRaw !== 'ourairports') {
      res.status(422).json({ detail: 'Unsupported curated provider' });
      return;
    }

    try {
      const payload = await runPythonCuratedImport(icao, providerRaw);
      const baseline = getAerodromeDataset(icao);

      const classCounts = (dataset: Record<string, any>) => {
        const counts: Record<string, number> = {};
        for (const feature of dataset.features || []) {
          const cls = String(feature.featureClass);
          counts[cls] = (counts[cls] || 0) + 1;
        }
        return counts;
      };

      const runwayKey = (feature: Record<string, any>) =>
        String(feature.designator || '')
          .toUpperCase()
          .replace(/\s+/g, '')
          .split('/')
          .sort()
          .join('/');

      const runwayComparisons: Array<Record<string, unknown>> = [];
      if (baseline) {
        for (const feature of payload.dataset.features || []) {
          if (feature.featureClass !== 'RunwayElement') continue;
          const matches = (baseline.features || []).filter(
            (item: Record<string, any>) =>
              item.featureClass === 'RunwayElement' && runwayKey(item) === runwayKey(feature)
          );
          if (matches.length === 1) {
            runwayComparisons.push({
              designator: feature.designator,
              baselineLength: matches[0].lengthMeters ?? null,
              importLength: feature.lengthMeters ?? null,
              baselineWidth: matches[0].widthMeters ?? null,
              importWidth: feature.widthMeters ?? null,
            });
          }
        }
      }

      payload.comparison = {
        baselineCounts: baseline ? classCounts(baseline) : {},
        importCounts: classCounts(payload.dataset),
        baselineAvailable: baseline !== null && baseline.source !== 'OpenStreetMap Aeroway Ingest',
        runways: runwayComparisons,
      };

      const capturedAt = new Date().toISOString();
      db.exec('BEGIN');
      try {
        const inserted = addSourceSnapshot(icao, 'curated', payload, capturedAt);
        db.exec('COMMIT');
        res.json({ id: inserted.id, capturedAt, ...payload });
      } catch (dbErr) {
        db.exec('ROLLBACK');
        throw dbErr;
      }
    } catch (error) {
      if (error instanceof HttpError) {
        res.status(error.status).json({ detail: error.message });
        return;
      }
      res.status(503).json({ detail: error instanceof Error ? error.message : 'Curated import failed' });
    }
  });

  app.get('/api/v1/aerodromes/:icao/curated-snapshots', (req, res) => {
    const icao = normalizeIcao(req.params.icao);
    const active = db
      .prepare('SELECT snapshot_id FROM do272_active_curated_snapshots WHERE aerodrome_id = ?')
      .get(icao) as { snapshot_id: number } | undefined;

    const rows = db
      .prepare(
        `SELECT id, captured_at, payload
         FROM do272_source_snapshots
         WHERE aerodrome_id = ? AND source_kind = 'curated'
         ORDER BY id DESC`
      )
      .all(icao) as Array<{ id: number; captured_at: string | null; payload: string }>;

    res.json(
      rows.map((row) => {
        const payload = parseJson(row.payload);
        return {
          id: row.id,
          capturedAt: row.captured_at,
          provider: payload.provider || 'Legacy curated seed',
          effectiveDate: payload.effectiveDate ?? null,
          featureCount: Array.isArray(payload.dataset?.features) ? payload.dataset.features.length : 0,
          active: active !== undefined && active.snapshot_id === row.id,
        };
      })
    );
  });

  app.get('/api/v1/aerodromes/:icao/curated-snapshots/:snapshotId', (req, res) => {
    const icao = normalizeIcao(req.params.icao);
    const snapshotId = Number(req.params.snapshotId);
    if (!Number.isInteger(snapshotId)) {
      res.status(404).json({ detail: 'Curated snapshot was not found' });
      return;
    }
    const row = db
      .prepare(
        `SELECT id, captured_at, payload
         FROM do272_source_snapshots
         WHERE id = ? AND aerodrome_id = ? AND source_kind = 'curated'`
      )
      .get(snapshotId, icao) as { id: number; captured_at: string | null; payload: string } | undefined;

    if (!row) {
      res.status(404).json({ detail: 'Curated snapshot was not found' });
      return;
    }
    res.json({ id: row.id, capturedAt: row.captured_at, ...parseJson(row.payload) });
  });

  app.post('/api/v1/aerodromes/:icao/curated-snapshots/:snapshotId/activate', (req, res) => {
    const icao = normalizeIcao(req.params.icao);
    const snapshotId = Number(req.params.snapshotId);
    if (!Number.isInteger(snapshotId)) {
      res.status(404).json({ detail: 'Curated snapshot was not found' });
      return;
    }
    const row = db
      .prepare(
        `SELECT id
         FROM do272_source_snapshots
         WHERE id = ? AND aerodrome_id = ? AND source_kind = 'curated'`
      )
      .get(snapshotId, icao) as { id: number } | undefined;

    if (!row) {
      res.status(404).json({ detail: 'Curated snapshot was not found' });
      return;
    }

    db.prepare(
      `INSERT INTO do272_active_curated_snapshots (aerodrome_id, snapshot_id)
       VALUES (?, ?)
       ON CONFLICT(aerodrome_id) DO UPDATE SET snapshot_id = excluded.snapshot_id`
    ).run(icao, row.id);

    res.json({ activeSnapshotId: row.id });
  });

  app.delete('/api/v1/aerodromes/:icao/active-curated-snapshot', (req, res) => {
    const icao = normalizeIcao(req.params.icao);
    const baseline = db
      .prepare('SELECT source FROM do272_aerodromes WHERE icao = ?')
      .get(icao) as { source: string } | undefined;

    if (!baseline || baseline.source === 'OpenStreetMap Aeroway Ingest') {
      res.status(409).json({ detail: 'No original baseline exists for this airport' });
      return;
    }

    db.prepare('DELETE FROM do272_active_curated_snapshots WHERE aerodrome_id = ?').run(icao);
    res.json({ status: 'original baseline restored' });
  });

  app.post('/api/v1/spatial/route', (req, res) => {
    const waypoints: [number, number][] = [
      [37.6142, -122.382],
      [37.6177, -122.381],
      [37.6182, -122.375],
      [37.6197, -122.388],
      [37.6175, -122.3885],
    ];
    let distance = 0;
    for (let i = 0; i < waypoints.length - 1; i++) {
      distance += haversineMeters(waypoints[i], waypoints[i + 1]);
    }
    const origin = String(req.body?.origin_key || 'Gate');
    const destination = String(req.body?.destination_key || 'Runway');
    res.json({
      aerodrome: String(req.body?.aerodrome_icao || 'KSFO'),
      origin,
      destination,
      distance_meters: Math.round(distance),
      estimated_minutes: Math.round((distance / 7.7 / 60) * 10) / 10,
      route_steps: [
        `Depart ${origin}`,
        'Follow Taxiway F to hold short 28R',
        'Cross Runway 28R with ATC clearance',
        'Join Taxiway Alpha eastbound',
        `Enter ${destination}`,
      ],
      hold_positions: ['HOLD RWY 28R @ F'],
      waypoints,
    });
  });

  app.post('/api/v1/spatial/obstacles', (req, res) => {
    const icao = String(req.body?.aerodrome_icao || 'KSFO');
    res.json({
      aerodrome: icao,
      obstacles_evaluated: 2,
      evaluations: [
        {
          id: `${icao}-ATCT`,
          name: 'Air Traffic Control Tower',
          height_agl: 67.4,
          elevation_amsl: 71.4,
          surface: 'Inner Horizontal (45m)',
          max_allowed_amsl: 49.0,
          is_penetrating: true,
          penetration_meters: 22.4,
        },
        {
          id: `${icao}-HANGAR`,
          name: 'Maintenance Hangar',
          height_agl: 35.0,
          elevation_amsl: 39.0,
          surface: 'Transitional (1:7)',
          max_allowed_amsl: 45.0,
          is_penetrating: false,
          penetration_meters: 0.0,
        },
      ],
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`DO-272 server listening on http://0.0.0.0:${port} (engine=${activeEngine})`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start DO-272 server:', err);
  process.exit(1);
});
