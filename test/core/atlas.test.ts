import { describe, expect, it } from 'vitest';
import { createAttributeTable, type AtlasSource, type FetchLike } from '../../src/core/index.js';

const DETAIL = {
    id: 'estados', title: 'Estados', geometry_type: 'MULTIPOLYGON', srid: 4326,
    attributes: [{ name: 'nombre', type: 'text' }, { name: 'poblacion', type: 'int8' }, { name: 'alta', type: 'date' }, { name: 'activo', type: 'bool' }],
};

const feature = (id: number) => ({
    type: 'Feature', id, geometry: { type: 'Point', coordinates: [180, 0] }, properties: { nombre: `e${id}`, poblacion: id },
});

const atlas = (pages: Record<number, { ids: number[]; hasMore: boolean }>) => {
    const calls: { url: string; method: string; body: Record<string, unknown> | null }[] = [];
    const fetch: FetchLike = async (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
        calls.push({ url, method: init?.method ?? 'GET', body });
        if (url.endsWith('/datasets/estados')) return Response.json(DETAIL);
        if (url.endsWith('/query')) {
            const page = pages[Number(body?.offset ?? 0)] ?? { ids: [], hasMore: false };
            return Response.json({ type: 'FeatureCollection', features: page.ids.map(feature), numberReturned: page.ids.length, hasMore: page.hasMore });
        }
        return Response.json({ code: 'dataset_not_found', message: 'x', request_id: '1' }, { status: 404 });
    };
    const source: AtlasSource = {
        url: '/atlas/api/v1/',
        dataset: 'estados',
        fetch,
        toFilter: cql => (cql === 'EXCLUDE' ? false : cql ? { op: 'raw', cql } : null),
    };
    return { calls, source };
};

const ready = async (table: ReturnType<typeof createAttributeTable>) => {
    table.start();
    await expect.poll(() => table.getSnapshot().status).toBe('ready');
    return table.getSnapshot();
};

describe('Atlas source', () => {
    it('reads the schema and pages without a total until the last page', async () => {
        const { calls, source } = atlas({ 0: { ids: [1, 2], hasMore: true }, 2: { ids: [3], hasMore: false } });
        const table = createAttributeTable({ source, pageSize: 2, sort: { field: 'nombre', direction: 'asc' } });
        const first = await ready(table);
        expect(first.schema?.fields.map(field => field.family)).toEqual(['text', 'number', 'date', 'boolean']);
        expect(first.rows.map(row => row.id)).toEqual(['1', '2']);
        expect(first.total).toBeNull();
        expect(first.pageCount).toBeNull();
        expect(first.more).toBe(true);
        expect(calls[1]).toEqual({
            url: '/atlas/api/v1/datasets/estados/query', method: 'POST',
            body: { offset: 0, limit: 2, sort: [{ field: 'nombre', direction: 'asc' }], properties: ['nombre', 'poblacion', 'alta', 'activo'] },
        });
        table.setPage(1);
        await expect.poll(() => table.getSnapshot().rows.map(row => row.id)).toEqual(['3']);
        expect(table.getSnapshot().total).toBe(3);
        expect(table.getSnapshot().more).toBeNull();
    });

    it('sends the translated filter and skips the request when nothing can match', async () => {
        const { calls, source } = atlas({ 0: { ids: [4], hasMore: false } });
        const table = createAttributeTable({ source, baseCql: 'poblacion > 3' });
        await ready(table);
        expect(calls[1]?.body?.filter).toEqual({ op: 'raw', cql: 'poblacion > 3' });
        const empty = await table.fetchFeatures({ ids: [], applyQuery: false });
        expect(empty).toEqual({ type: 'FeatureCollection', features: [], numberMatched: 0 });
        expect(calls).toHaveLength(2);
    });

    it('projects to web mercator when the map asks for it', async () => {
        const { source } = atlas({ 0: { ids: [5], hasMore: false } });
        const table = createAttributeTable({ source });
        await ready(table);
        const collection = await table.fetchFeatures({ ids: ['5'], srsName: 'EPSG:3857' });
        const [x, y] = (collection.features[0]?.geometry as { coordinates: number[] }).coordinates;
        expect(x).toBeCloseTo(20037508.342789244, 6);
        expect(y).toBeCloseTo(0, 6);
    });

    it('downloads GeoJSON through export and refuses other formats', async () => {
        const { source } = atlas({ 0: { ids: [6], hasMore: false } });
        const table = createAttributeTable({ source, baseCql: 'a = 1' });
        await ready(table);
        const url = new URL(table.downloadUrl({ format: 'json' }), 'http://x');
        expect(url.pathname).toBe('/atlas/api/v1/datasets/estados/export');
        expect(url.searchParams.get('format')).toBe('geojson');
        expect(JSON.parse(url.searchParams.get('filter') ?? 'null')).toEqual({ op: 'raw', cql: 'a = 1' });
        expect(() => table.downloadUrl({ format: 'csv' })).toThrow(/GeoJSON/);
        await expect(table.fetchDistinct('nombre', { counts: true })).resolves.toMatchObject({ values: ['e6'] });
    });
});
