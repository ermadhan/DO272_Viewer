import { OsmFeature } from '../types/do272';

export interface OsmTypeOption {
  type: string;
  label: string;
  count: number;
}

const AEROWAY_PRIORITY = [
  'runway',
  'taxiway',
  'taxilane',
  'apron',
  'parking_position',
  'holding_position',
  'gate',
  'helipad',
  'terminal',
  'hangar',
  'control_tower',
  'windsock',
  'navigationaid',
  'jet_bridge',
  'stopway',
  'aerodrome',
];

const AEROWAY_LABELS: Record<string, string> = {
  runway: 'Runways',
  taxiway: 'Taxiways',
  taxilane: 'Taxilanes',
  apron: 'Aprons',
  parking_position: 'Parking Positions',
  holding_position: 'Holding Positions',
  gate: 'Gates',
  helipad: 'Helipads',
  terminal: 'Terminals',
  hangar: 'Hangars',
  control_tower: 'Control Towers',
  windsock: 'Windsocks',
  navigationaid: 'NAVAIDs',
  jet_bridge: 'Jet Bridges',
  stopway: 'Stopways',
  aerodrome: 'Aerodrome Boundary',
  other: 'Other',
};

export function getOsmFeatureType(feature: OsmFeature): string {
  const raw = (feature.aeroway || feature.tags?.aeroway || 'other').trim().toLowerCase();
  return raw || 'other';
}

export function formatOsmFeatureTypeLabel(type: string): string {
  const normalized = type.trim().toLowerCase();
  if (AEROWAY_LABELS[normalized]) {
    return AEROWAY_LABELS[normalized];
  }
  return normalized
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function summarizeOsmFeatureTypes(features: OsmFeature[]): OsmTypeOption[] {
  const counts = new Map<string, number>();
  for (const feature of features) {
    const type = getOsmFeatureType(feature);
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }

  return Array.from(counts.entries())
    .sort(([a], [b]) => {
      const idxA = AEROWAY_PRIORITY.indexOf(a);
      const idxB = AEROWAY_PRIORITY.indexOf(b);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.localeCompare(b);
    })
    .map(([type, count]) => ({
      type,
      label: formatOsmFeatureTypeLabel(type),
      count,
    }));
}

export function filterSupplementalOsmFeatures(
  features: OsmFeature[],
  showOsm: boolean,
  enabledTypes: string[] | null
): OsmFeature[] {
  if (!showOsm) return [];
  if (enabledTypes === null) return features;
  if (enabledTypes.length === 0) return [];
  const enabledSet = new Set(enabledTypes);
  return features.filter((feature) => enabledSet.has(getOsmFeatureType(feature)));
}

export function toggleOsmTypeSelection(
  enabledTypes: string[] | null,
  allTypes: string[],
  targetType: string
): string[] | null {
  const current = new Set(enabledTypes === null ? allTypes : enabledTypes);
  if (current.has(targetType)) {
    current.delete(targetType);
  } else {
    current.add(targetType);
  }
  if (allTypes.length > 0 && allTypes.every((t) => current.has(t))) {
    return null;
  }
  return allTypes.filter((t) => current.has(t));
}
