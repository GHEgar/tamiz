import type { DownloadRequest, FeatureBackend } from './backend.js';
import type { AtlasSource, ColumnFamily, Field, Schema } from './types.js';
import { WfsError, type GeoJsonCollection, type GeoJsonFeature, type GetFeatureQuery } from './wfs.js';

const GEOMETRY = 'geometry';
const RADIUS = 6378137;
const MERCATOR = new Set(['EPSG:3857', 'EPSG:900913', 'urn:ogc:def:crs:EPSG::3857']);
const NUMBERS = new Set(['int2', 'int4', 'int8', 'float4', 'float8', 'numeric']);
const DATES = new Set(['date', 'timestamp', 'timestamptz', 'time']);

const familyOf = (type: string): ColumnFamily => {
    if (NUMBERS.has(type)) return 'number';
    if (DATES.has(type)) return 'date';
    return type === 'bool' ? 'boolean' : 'text';
};

const toMercator = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    if (typeof value[0] === 'number') {
        const [lon, lat, ...rest] = value as number[];
        const y = Math.log(Math.tan(Math.PI / 4 + ((lat ?? 0) * Math.PI) / 360)) * RADIUS;
        return [((lon ?? 0) * Math.PI * RADIUS) / 180, y, ...rest];
    }
    return value.map(toMercator);
};

const project = (feature: GeoJsonFeature): GeoJsonFeature => {
    const geometry = feature.geometry as { type: string; coordinates?: unknown } | null;
    if (!geometry?.coordinates) return feature;
    return { ...feature, geometry: { ...geometry, coordinates: toMercator(geometry.coordinates) } };
};

export const atlasBackend = (source: AtlasSource): FeatureBackend => {
    const base = `${source.url.replace(/\/+$/, '')}/datasets/${encodeURIComponent(source.dataset)}`;
    const request = async (url: string, init: RequestInit = {}): Promise<Response> => {
        const fetcher = source.fetch ?? globalThis.fetch.bind(globalThis);
        const response = await fetcher(url, { ...init, headers: { ...source.headers, ...init.headers } });
        if (!response.ok) {
            const body = await response.json().catch(() => null) as { code?: string } | null;
            throw new WfsError(body?.code ?? `Atlas request failed with HTTP ${response.status}`, response.status);
        }
        return response;
    };
    const filterOf = (cql: string | null | undefined): unknown => source.toFilter(cql ?? null);
    const properties = (query: GetFeatureQuery): string[] | undefined => {
        const names = query.propertyNames?.filter(name => name !== GEOMETRY);
        return names && names.length > 0 ? names : undefined;
    };
    const exportUrl = (query: DownloadRequest): string => {
        if (query.outputFormat !== 'application/json') throw new WfsError(`Atlas only exports GeoJSON, not ${query.outputFormat}`);
        const params = new URLSearchParams({ format: 'geojson' });
        const filter = filterOf(query.cql);
        if (filter === false) throw new WfsError('Nothing to export');
        if (filter) params.set('filter', JSON.stringify(filter));
        const names = properties(query);
        if (names) params.set('properties', names.join(','));
        return `${base}/export?${params.toString()}`;
    };

    return {
        name: source.dataset,
        wfs: null,
        async describe(signal) {
            const init: RequestInit = signal ? { signal } : {};
            const body = await (await request(base, init)).json() as { attributes?: { name: string; type: string }[]; geometry_type?: string };
            if (!Array.isArray(body.attributes)) throw new WfsError('Atlas dataset has no attributes');
            const fields: Field[] = body.attributes.map(({ name, type }) => ({ name, type, family: familyOf(type) }));
            return { fields, geometryField: GEOMETRY, geometryType: body.geometry_type ?? null };
        },
        async getCollection(query, signal) {
            const offset = query.startIndex ?? 0;
            const filter = filterOf(query.cql);
            if (filter === false) return { type: 'FeatureCollection', features: [], numberMatched: 0 };
            const body: Record<string, unknown> = { offset };
            if (filter) body.filter = filter;
            if (query.count !== null && query.count !== undefined) body.limit = query.count;
            if (query.sort) body.sort = [query.sort];
            const names = properties(query);
            if (names) body.properties = names;
            const init: RequestInit = { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } };
            if (signal) init.signal = signal;
            const page = await (await request(`${base}/query`, init)).json() as { features?: GeoJsonFeature[]; hasMore?: boolean };
            if (!Array.isArray(page.features)) throw new WfsError('Atlas response is not a FeatureCollection');
            const features = query.srsName && MERCATOR.has(query.srsName) ? page.features.map(project) : page.features;
            const collection: GeoJsonCollection = { type: 'FeatureCollection', features };
            if (page.hasMore === false) collection.numberMatched = offset + features.length;
            return collection;
        },
        hits: () => Promise.resolve(null),
        downloadUrl: exportUrl,
        download: (query, signal) => request(exportUrl(query), signal ? { signal } : {}),
    };
};
