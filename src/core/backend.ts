import { atlasBackend } from './atlas.js';
import { buildUrl, describe, getCollection, getFeatureParams, hits, send, type GeoJsonCollection, type GetFeatureQuery } from './wfs.js';
import type { AtlasSource, Schema, TableSource, WfsSource } from './types.js';

export interface DownloadRequest extends GetFeatureQuery {
    filename: string;
}

export interface FeatureBackend {
    readonly name: string;
    readonly wfs: WfsSource | null;
    describe(signal?: AbortSignal): Promise<Schema>;
    getCollection(query: GetFeatureQuery, signal?: AbortSignal): Promise<GeoJsonCollection>;
    hits(cql: string | null, signal?: AbortSignal): Promise<number | null>;
    downloadUrl(request: DownloadRequest): string;
    download(request: DownloadRequest, signal?: AbortSignal): Promise<Response>;
}

export const isAtlasSource = (source: TableSource): source is AtlasSource => 'dataset' in source;

const wfsBackend = (source: WfsSource): FeatureBackend => {
    const params = (request: DownloadRequest): Record<string, string> =>
        getFeatureParams(source, { ...request, formatOptions: `filename:${request.filename}` });
    return {
        name: source.typeName,
        wfs: source,
        describe: signal => describe(source, signal),
        getCollection: (query, signal) => getCollection(source, query, signal),
        hits: (cql, signal) => hits(source, cql, signal),
        downloadUrl: request => buildUrl(source, params(request)),
        download: (request, signal) => send(source, params(request), signal),
    };
};

export const backendOf = (source: TableSource): FeatureBackend =>
    (isAtlasSource(source) ? atlasBackend(source) : wfsBackend(source));
