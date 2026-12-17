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
//   - Deleting a generation removes every loaded sibling immediately, shifts
//     the pagination cursor, then reconciles the filtered total from the
//     server for the SAME criteria (limit 1 offset 0) so partially loaded
//     multi-result generations cannot leave a stale total/hasMore. The
//     reconciliation is sequence-guarded against criteria changes, unmount,
//     later mutations and newer page requests; failure falls back to the
//     existing full reload/error/retry state rather than claiming an
//     unverified exact total.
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
import type { ViewerAssetTarget, ViewerEntry } from '../../workflow/components/utils';

// Re-export the media-kind union for gallery components/tests.
export type { ResultAssetType };

/** Adapt one Gallery asset to the universal ResultViewer entry shape. */
export function resultAssetToViewerEntry(asset: ResultAsset): ViewerEntry {
    return {
        workflowId: asset.workflowId,
        generationId: asset.generationId,
        resultIndex: asset.resultIndex,
        type: asset.result.type,
        mimeType: asset.result.mimeType,
        size: asset.result.size,
        nodeId: asset.result.nodeId,
        tags: asset.result.tags
    };
}

/** Capture the exact source identity for one Gallery asset action. */
export function resultAssetToActionTarget(asset: ResultAsset): ViewerAssetTarget {
    return {
        workflowId: asset.workflowId,
        generationId: asset.generationId,
        resultIndex: asset.resultIndex,
        type: asset.result.type,
        mimeType: asset.result.mimeType,
        title: asset.title
    };
}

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
    /**
     * After a successful server delete, immediately remove every loaded asset
     * belonging to that source generation (all sibling result indices), shift
     * the pagination cursor, preserve the loaded search/pages, and reconcile
     * the exact filtered total for the SAME criteria from the server. The
     * Promise resolves once reconciliation finishes (or the recoverable
     * full-reload fallback is scheduled); it never rejects, so a successful
     * DELETE is not reported as a delete failure.
     */
    removeGenerationAssets: (workflowId: string, generationId: string) => Promise<void>;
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

    // Refs hold the latest values for async continuations (load more /
    // total reconciliation) and sequence guards without requiring every
    // callback to re-create.
    const criteriaRef = React.useRef(criteria);
    criteriaRef.current = criteria;
    const criteriaKeyRef = React.useRef(criteriaKey);
    criteriaKeyRef.current = criteriaKey;
    const loadingRef = React.useRef(loading);
    loadingRef.current = loading;
    const resultsRef = React.useRef<ResultAsset[]>([]);
    const totalRef = React.useRef(0);
    const pageLimitRef = React.useRef<number | null>(null);
    const nextOffsetRef = React.useRef(0);
    const loadingMoreRef = React.useRef(false);
    const requestSeqRef = React.useRef(0);
    // Incremented by criteria/reload effects, newer page requests and later
    // generation deletions; a post-delete total reconciliation only commits
    // while its captured token is still current.
    const reconcileSeqRef = React.useRef(0);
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
        reconcileSeqRef.current += 1;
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
        // A newer page request supersedes any in-flight post-delete total
        // reconciliation; its response total is authoritative for the loaded
        // pages and the older reconciliation must not overwrite it.
        reconcileSeqRef.current += 1;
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

    // Local deletion mirror + authoritative total reconciliation: the backend
    // has no result-index granularity, so deleting one asset removes its whole
    // generation. Immediately drop every loaded sibling result of that
    // (workflowId, generationId) pair and shift total/cursor by the removed
    // count, preserving search text, loaded pages and the current view. Then
    // ask the server for the filtered total of the CURRENT criteria (limit 1,
    // offset 0) because an unloaded sibling result from the same generation
    // also disappeared from the server total. Sequence + criteria + token
    // guards ensure stale responses never overwrite newer state; on failure
    // fall back to the existing full reload (loading/error/retry contract).
    const removeGenerationAssets = React.useCallback(
        async (workflowId: string, generationId: string): Promise<void> => {
            const reconcileToken = ++reconcileSeqRef.current;
            const criteriaAtStart = criteriaKeyRef.current;
            const criteriaOptions = buildCriteriaOptions(criteriaRef.current);

            const previous = resultsRef.current;
            const remaining = previous.filter(
                (asset) => !(asset.workflowId === workflowId && asset.generationId === generationId)
            );
            const removed = previous.length - remaining.length;
            if (removed > 0) {
                resultsRef.current = remaining;
                setResults(remaining);
                const nextTotal = Math.max(0, totalRef.current - removed);
                totalRef.current = nextTotal;
                setTotal(nextTotal);
                nextOffsetRef.current = Math.max(0, nextOffsetRef.current - removed);
            }
            if (loadingMoreRef.current) {
                // Supersede any in-flight page request (even when the deleted
                // generation had no loaded sibling) and clear its busy flag;
                // its stale response cannot re-add deleted entries.
                requestSeqRef.current += 1;
                loadingMoreRef.current = false;
                setLoadingMore(false);
            }
            const activeSeq = requestSeqRef.current;
            try {
                const response = await listResultAssets(baseUrl, {
                    ...criteriaOptions,
                    limit: 1,
                    offset: 0
                });
                if (!mountedRef.current || activeSeq !== requestSeqRef.current) return;
                if (reconcileToken !== reconcileSeqRef.current) return;
                if (criteriaAtStart !== criteriaKeyRef.current) return;
                // The list API contract always supplies a numeric filtered
                // total; if a malformed response lacks it, treat the
                // reconciliation as failed instead of inventing an exact total.
                if (typeof response.total !== 'number') {
                    throw new Error('Failed to reconcile asset total: missing server total');
                }
                const reconciledTotal = Math.max(0, response.total);
                totalRef.current = reconciledTotal;
                setTotal(reconciledTotal);
            } catch {
                if (!mountedRef.current || activeSeq !== requestSeqRef.current) return;
                if (reconcileToken !== reconcileSeqRef.current) return;
                if (criteriaAtStart !== criteriaKeyRef.current) return;
                // Recoverable fallback: clear the approximate immediate state
                // right away (so no frame presents an unverified count) and
                // reuse the existing full list reload + loading/error/retry UI.
                setLoading(true);
                setError(null);
                setResults([]);
                resultsRef.current = [];
                setTotal(0);
                totalRef.current = 0;
                setReloadToken((value) => value + 1);
            }
        },
        [baseUrl]
    );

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
        retry,
        removeGenerationAssets
    };
}
