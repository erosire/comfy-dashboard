// Shared global result-asset browser model (Gallery page + Data URI picker).
//
// Both surfaces list the SAME server-owned asset collection through
// GET <baseUrl>/results (api/comfy.ts listResultAssets). Keeping search,
// pagination, request sequencing and duplicate-proof appending here means the
// Gallery and the picker render the same source with the same stale-response
// guarantees instead of maintaining two drifting query clients.
//
// Key contracts:
//   - The initial unfiltered request carries no query criteria (no q/tags/type)
//     and no pagination params, so the server's default listing (including
//     untagged assets) is what appears first.
//   - Changing free-text search or comma-separated tags resets pagination and
//     starts a new request sequence; an older response landing afterwards is
//     ignored by identity (sequence token) rather than painted over newer data.
//   - Load more is offered only while results.length < total and appends pages
//     without duplicating an asset identity (workflowId/generationId/resultIndex).
//   - Media URLs are built from generationResultUrl(baseUrl, ...) — never from
//     the root-relative `result.url` serving path returned by the API.

import React from 'react';
import {
    generationResultUrl,
    listResultAssets,
    type ResultAsset,
    type ResultAssetListOptions,
    type ResultAssetType
} from '../../../api';

// Re-export the media-kind union for gallery components/tests.
export type { ResultAssetType };

/** Split the comma-separated tag field into trimmed, non-empty tags. */
export function parseAssetTagsText(input: string): string[] {
    return input
        .split(',')
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0);
}

/** Stable identity of one result asset (unique per workflow/generation/index). */
export function resultAssetKey(asset: ResultAsset): string {
    return `${asset.workflowId}:${asset.generationId}:${asset.resultIndex}`;
}

/**
 * Absolute streaming URL for an asset's bytes. Uses generationResultUrl so a
 * root-relative `result.url` path is never concatenated onto the API base
 * (which already ends in `/v1/comfy`).
 */
export function resultAssetMediaUrl(baseUrl: string, asset: ResultAsset): string {
    return generationResultUrl(baseUrl, asset.workflowId, asset.generationId, asset.resultIndex);
}

/** Append incoming assets to existing ones while preserving identity uniqueness. */
export function appendUniqueResultAssets(
    existing: ResultAsset[],
    incoming: ResultAsset[]
): ResultAsset[] {
    const seen = new Set(existing.map(resultAssetKey));
    const merged = [...existing];
    for (const asset of incoming) {
        const key = resultAssetKey(asset);
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(asset);
    }
    return merged;
}

/** Normalized criteria sent to the list endpoint (empty fields omitted). */
export type ResultAssetSearchCriteria = {
    q: string;
    tags: string[];
    type?: ResultAssetType;
};

/** Build listResultAssets options for the first page of a criteria set. */
function buildCriteriaOptions(criteria: ResultAssetSearchCriteria): ResultAssetListOptions {
    const options: ResultAssetListOptions = {};
    if (criteria.tags.length > 0) options.tags = criteria.tags;
    if (criteria.q.length > 0) options.q = criteria.q;
    if (criteria.type) options.type = criteria.type;
    return options;
}

/** Build listResultAssets options for the next page (keeps the page size). */
function buildPageOptions(
    criteria: ResultAssetSearchCriteria,
    limit: number | null,
    offset: number
): ResultAssetListOptions {
    const options = buildCriteriaOptions(criteria);
    if (limit !== null && limit > 0) options.limit = limit;
    options.offset = offset;
    return options;
}

export type UseResultAssetsOptions = {
    /** Comfy API root (ends in /v1/comfy). */
    baseUrl: string;
    /** Fixed media filter for the whole surface (the picker passes 'image'). */
    fixedType?: ResultAssetType;
};

export type ResultAssetsBrowserState = {
    results: ResultAsset[];
    total: number;
    loading: boolean;
    loadingMore: boolean;
    error: string | null;
    searchText: string;
    tagsText: string;
    criteria: ResultAssetSearchCriteria;
    hasActiveFilters: boolean;
    hasMore: boolean;
    setSearchText: (value: string) => void;
    setTagsText: (value: string) => void;
    clearFilters: () => void;
    loadMore: () => Promise<void>;
    retry: () => void;
};

export function useResultAssets({ baseUrl, fixedType }: UseResultAssetsOptions): ResultAssetsBrowserState {
    const [searchText, setSearchText] = React.useState('');
    const [tagsText, setTagsText] = React.useState('');
    const [results, setResults] = React.useState<ResultAsset[]>([]);
    const [total, setTotal] = React.useState(0);
    const [loading, setLoading] = React.useState(true);
    const [loadingMore, setLoadingMore] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [reloadToken, setReloadToken] = React.useState(0);

    const criteria = React.useMemo<ResultAssetSearchCriteria>(() => {
        const q = searchText.trim();
        const tags = parseAssetTagsText(tagsText);
        return { q, tags, ...(fixedType ? { type: fixedType } : {}) };
    }, [searchText, tagsText, fixedType]);

    // Stable string identity for the effect: whitespace-only edits that do not
    // change the normalized criteria do not restart the request.
    const criteriaKey = JSON.stringify(criteria);

    // Refs hold the latest values for async continuations (load more) and
    // sequence guards without requiring every callback to re-create.
    const criteriaRef = React.useRef(criteria);
    criteriaRef.current = criteria;
    const loadingRef = React.useRef(loading);
    loadingRef.current = loading;
    const resultsRef = React.useRef<ResultAsset[]>([]);
    const totalRef = React.useRef(0);
    const pageLimitRef = React.useRef<number | null>(null);
    const nextOffsetRef = React.useRef(0);
    const loadingMoreRef = React.useRef(false);
    const requestSeqRef = React.useRef(0);
    const mountedRef = React.useRef(true);

    // Unmount/replay guard: increments the sequence so every late response is
    // ignored and resets the mounted flag checked inside both async paths.
    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            requestSeqRef.current += 1;
        };
    }, []);

    // First-page / criteria effect. Each criteria change or retry bumps the
    // sequence token, clears the old results and pagination cursor, and
    // starts a fresh offset-0 request. An older request that resolves later
    // fails the sequence check and never overwrites this newer search.
    React.useEffect(() => {
        const seq = ++requestSeqRef.current;
        loadingMoreRef.current = false;
        setLoadingMore(false);
        setLoading(true);
        setError(null);
        setResults([]);
        resultsRef.current = [];
        setTotal(0);
        totalRef.current = 0;
        pageLimitRef.current = null;
        nextOffsetRef.current = 0;

        const activeCriteria = criteriaRef.current;
        const options = buildCriteriaOptions(activeCriteria);

        void listResultAssets(baseUrl, options).then(
            (response) => {
                if (!mountedRef.current || seq !== requestSeqRef.current) return;
                const incoming = Array.isArray(response.results) ? response.results : [];
                const nextTotal =
                    typeof response.total === 'number' ? response.total : incoming.length;
                setResults(incoming);
                resultsRef.current = incoming;
                setTotal(nextTotal);
                totalRef.current = nextTotal;
                pageLimitRef.current =
                    typeof response.limit === 'number' && response.limit > 0
                        ? response.limit
                        : null;
                nextOffsetRef.current =
                    (typeof response.offset === 'number' ? response.offset : 0) + incoming.length;
                setLoading(false);
            },
            (err: unknown) => {
                if (!mountedRef.current || seq !== requestSeqRef.current) return;
                const message = err instanceof Error ? err.message : String(err);
                setResults([]);
                resultsRef.current = [];
                setTotal(0);
                totalRef.current = 0;
                setError(message);
                setLoading(false);
            }
        );
    }, [baseUrl, criteriaKey, reloadToken]);

    // Load the next page. Captures the sequence at click time; if criteria
    // changed (or the component unmounted) before the response arrives, the
    // response is dropped and the new criteria search owns the state.
    const loadMore = React.useCallback(async () => {
        if (loadingRef.current || loadingMoreRef.current) return;
        if (resultsRef.current.length >= totalRef.current) return;
        const seq = requestSeqRef.current;
        const offset = nextOffsetRef.current;
        loadingMoreRef.current = true;
        setLoadingMore(true);
        setError(null);
        try {
            const response = await listResultAssets(
                baseUrl,
                buildPageOptions(criteriaRef.current, pageLimitRef.current, offset)
            );
            if (!mountedRef.current || seq !== requestSeqRef.current) return;
            const incoming = Array.isArray(response.results) ? response.results : [];
            const merged = appendUniqueResultAssets(resultsRef.current, incoming);
            const nextTotal =
                typeof response.total === 'number' ? response.total : totalRef.current;
            resultsRef.current = merged;
            setResults(merged);
            totalRef.current = nextTotal;
            setTotal(nextTotal);
            // Advance by the RAW page slice (response.offset + response length)
            // so a server overlap that was de-duplicated in state cannot stall
            // pagination on the same offset.
            nextOffsetRef.current =
                (typeof response.offset === 'number' ? response.offset : offset) + incoming.length;
        } catch (err: unknown) {
            if (!mountedRef.current || seq !== requestSeqRef.current) return;
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            if (seq === requestSeqRef.current) {
                loadingMoreRef.current = false;
                setLoadingMore(false);
            }
        }
    }, [baseUrl]);

    const clearFilters = React.useCallback(() => {
        setSearchText('');
        setTagsText('');
    }, []);

    const retry = React.useCallback(() => {
        setReloadToken((value) => value + 1);
    }, []);

    return {
        results,
        total,
        loading,
        loadingMore,
        error,
        searchText,
        tagsText,
        criteria,
        hasActiveFilters: criteria.q.length > 0 || criteria.tags.length > 0,
        hasMore: results.length < total,
        setSearchText,
        setTagsText,
        clearFilters,
        loadMore,
        retry
    };
}
