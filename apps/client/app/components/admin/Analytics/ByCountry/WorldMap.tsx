import { geoNaturalEarth1, geoPath } from 'd3-geo';
import { feature } from 'topojson-client';
import type { GeometryCollection, Topology } from 'topojson-specification';
import type { Feature, Geometry } from 'geojson';
import countriesTopology from 'world-atlas/countries-110m.json';
import { BORDER } from '../../shared/chartParts';
import { ISO_NUMERIC_TO_ALPHA2 } from './isoNumeric';
import { countryFill } from './mapScale';
import { countryName } from './countryFormat';

const WIDTH = 960;
const HEIGHT = 470;

// Shapes without an ISO numeric code; CloudFront reports Kosovo as XK.
const ALPHA2_BY_NAME: Readonly<Record<string, string>> = { Kosovo: 'XK' };

type CountryShape = { id: string; alpha2: string | null; d: string };

// Projected once per page load: the atlas is static, only the fills change.
let shapes: CountryShape[] | null = null;
function countryShapes(): CountryShape[] {
  if (shapes) return shapes;
  const topology = countriesTopology as unknown as Topology<{ countries: GeometryCollection }>;
  const collection = feature(topology, topology.objects.countries);
  // Antarctica only adds height.
  const features = collection.features.filter(f => f.id !== '010') as Feature<Geometry, { name?: string }>[];
  const projection = geoNaturalEarth1().fitSize([WIDTH, HEIGHT], { type: 'FeatureCollection', features });
  const path = geoPath(projection);
  shapes = features.map((f, index) => {
    const id = String(f.id ?? `shape-${index}`);
    const alpha2 = ISO_NUMERIC_TO_ALPHA2[id] ?? ALPHA2_BY_NAME[f.properties?.name ?? ''] ?? null;
    return { id, alpha2, d: path(f) ?? '' };
  });
  return shapes;
}

export type WorldMapProps = {
  /** Count per ISO alpha-2 code. */
  values: Readonly<Record<string, number>>;
  max: number;
  /** Accessible summary of what the shading shows, e.g. "Active users by country". */
  label: string;
  formatValue: (value: number) => string;
  testId: string;
  /** Pointer shortcut only; the table beside the map is the keyboard path to the same action. */
  onSelectCountry?: (country: string) => void;
};

/** Choropleth of `values`; loaded lazily (CountryMap.tsx) so d3-geo and the atlas stay out of the admin bundle. */
export default function WorldMap({ values, max, label, formatValue, testId, onSelectCountry }: WorldMapProps) {
  const countries = countryShapes();
  return (
    <svg
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      role="img"
      aria-label={label}
      data-testid={testId}
      style={{ width: '100%', height: 'auto', display: 'block' }}
    >
      {countries.map(shape => {
        const value = shape.alpha2 ? (values[shape.alpha2] ?? 0) : 0;
        const alpha2 = shape.alpha2;
        const select = alpha2 && onSelectCountry ? () => onSelectCountry(alpha2) : undefined;
        return (
          <path
            key={shape.id}
            d={shape.d}
            fill={countryFill(value, max)}
            stroke={BORDER}
            strokeWidth={0.5}
            data-country={shape.alpha2 ?? undefined}
            onClick={select}
            style={select ? { cursor: 'pointer' } : undefined}
          >
            {shape.alpha2 && <title>{`${countryName(shape.alpha2)}: ${formatValue(value)}`}</title>}
          </path>
        );
      })}
    </svg>
  );
}
