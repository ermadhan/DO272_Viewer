import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  filterSupplementalOsmFeatures,
  formatOsmFeatureTypeLabel,
  getOsmFeatureType,
  summarizeOsmFeatureTypes,
  toggleOsmTypeSelection,
} from '../src/services/osmFiltering';
import type { OsmFeature } from '../src/types/do272';

function makeOsmFeature(id: number, aeroway: string, tagAeroway?: string): OsmFeature {
  return {
    id: `OSM-way-${id}`,
    osmType: 'way',
    osmId: id,
    version: 1,
    timestamp: null,
    aeroway,
    designator: `${aeroway}-${id}`,
    geometryType: 'LineString',
    coordinates: [
      [37.61, -122.38],
      [37.62, -122.37],
    ],
    tags: tagAeroway ? { aeroway: tagAeroway } : aeroway ? { aeroway } : {},
  };
}

test('summarizes OSM feature types in priority order with counts and labels', () => {
  const features = [
    makeOsmFeature(1, 'windsock'),
    makeOsmFeature(2, 'taxiway'),
    makeOsmFeature(3, 'runway'),
    makeOsmFeature(4, 'taxiway'),
    makeOsmFeature(5, 'parking_position'),
    makeOsmFeature(6, '', 'helipad'),
  ];

  const options = summarizeOsmFeatureTypes(features);
  assert.deepEqual(
    options.map((o) => [o.type, o.label, o.count]),
    [
      ['runway', 'Runways', 1],
      ['taxiway', 'Taxiways', 2],
      ['parking_position', 'Parking Positions', 1],
      ['helipad', 'Helipads', 1],
      ['windsock', 'Windsocks', 1],
    ]
  );
  assert.equal(formatOsmFeatureTypeLabel('custom_pad'), 'Custom Pad');
  assert.equal(getOsmFeatureType(makeOsmFeature(7, '')), 'other');
});

test('filters supplemental OSM features independently by enabled types and showOsm flag', () => {
  const runway = makeOsmFeature(1, 'runway');
  const taxiway = makeOsmFeature(2, 'taxiway');
  const apron = makeOsmFeature(3, 'apron');
  const features = [runway, taxiway, apron];

  assert.deepEqual(filterSupplementalOsmFeatures(features, false, null), []);
  assert.deepEqual(filterSupplementalOsmFeatures(features, true, null), features);
  assert.deepEqual(filterSupplementalOsmFeatures(features, true, ['runway']), [runway]);
  assert.deepEqual(filterSupplementalOsmFeatures(features, true, ['taxiway', 'apron']), [taxiway, apron]);
  assert.deepEqual(filterSupplementalOsmFeatures(features, true, []), []);
});

test('toggles individual OSM types and normalizes back to null when all types are active', () => {
  const allTypes = ['runway', 'taxiway', 'apron'];

  const withoutTaxiway = toggleOsmTypeSelection(null, allTypes, 'taxiway');
  assert.deepEqual(withoutTaxiway, ['runway', 'apron']);

  const backToAll = toggleOsmTypeSelection(withoutTaxiway, allTypes, 'taxiway');
  assert.equal(backToAll, null);

  const onlyApron = toggleOsmTypeSelection(['runway', 'apron'], allTypes, 'runway');
  assert.deepEqual(onlyApron, ['apron']);
});
