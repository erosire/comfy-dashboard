// Context store for the comfy-dashboard.
//
// Manages the reactive state for workflows and their generations. Runs are
// server-owned: the UI sends one intent command (usePods) and then polls the
// generation/pod lists, so there is no local queue/status store anymore.
// Uses plain React context + useState (same pattern as the story-generator).

import React, { createContext, useContext, useState, useCallback, useEffect, useRef } from 'react';
import { GENERATION_STATUS_POLL_INTERVAL_MS, getPageProtocol, isMixedContentBlocked, resolveBaseUrl } from '../config';
import {
    deleteWorkflow as deleteWorkflowApi,
    fetchWorkflows,
    fetchWorkflow,
    createWorkflow as createWorkflowApi,
    updateWorkflow as updateWorkflowApi,
    fetchGenerations as fetchGenerationsApi,
    fetchGeneration as fetchGenerationApi,
    updateGeneration as updateGenerationApi,
    updateGenerationResultTags as updateGenerationResultTagsApi,
    deleteGeneration as deleteGenerationApi
} from '../api';
import type {
    WorkflowMeta,
    Workflow,
    GenerationEntry,
    GenerationSummary,
    GenerationResultTagsUpdate
} from '../api';

// ── localStorage helpers ──────────────────────────────────────────────
const STORAGE_KEY_WORKFLOWS = 'comfyDashboard:workflows';
const STORAGE_KEY_SELECTED = 'comfyDashboard:selectedId';

export const loadWorkflowsFromStorage = (): WorkflowMeta[] => {
    try {
        const raw = localStorage.getItem(STORAGE_KEY_WORKFLOWS);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
};

export const loadSelectedIdFromStorage = (): string | null => {
    try {
        return localStorage.getItem(STORAGE_KEY_SELECTED);
    } catch {
        return null;
    }
};

export const setSelectedIdToStorage = (id: string | null) => {
    try {
        if (id) {
            localStorage.setItem(STORAGE_KEY_SELECTED, id);
        } else {
            localStorage.removeItem(STORAGE_KEY_SELECTED);
        }
    } catch {
        // ignore
    }
};

/**
 * Keep every workflow collection in the same order as the server list route:
 * newest `modifiedDate` first. The copy prevents local state updates from
 * mutating an array owned by a caller or by a previous React state snapshot.
 */
export const sortWorkflowsByModifiedDate = (workflows: WorkflowMeta[]): WorkflowMeta[] => {
    return [...workflows].sort((a, b) => (b.modifiedDate || '').localeCompare(a.modifiedDate || ''));
};

/**
 * Apply the generation timestamp to one workflow and put that workflow first.
 * The explicit first-position seed guarantees the active workflow wins even
 * when another client supplied a future-dated metadata timestamp. A missing id
 * is retained as a no-op except for normalizing the existing collection.
 */
export const touchWorkflowInList = (
    workflows: WorkflowMeta[],
    workflowId: string,
    modifiedDate: string
): WorkflowMeta[] => {
    const workflow = workflows.find((item) => item.id === workflowId);
    if (!workflow) return sortWorkflowsByModifiedDate(workflows);

    const touched = { ...workflow, modifiedDate };
    const remaining = workflows.filter((item) => item.id !== workflowId);
    return [touched, ...sortWorkflowsByModifiedDate(remaining)];
};

// Debounced write to localStorage for workflows.
let pendingHandle: number | null = null;
export const scheduleSaveWorkflowsToStorage = (workflows: WorkflowMeta[]): void => {
    if (pendingHandle !== null) return;
    const write = () => {
        pendingHandle = null;
        try {
            const incoming = JSON.stringify(workflows);
            const raw = localStorage.getItem(STORAGE_KEY_WORKFLOWS);
            if (raw !== incoming) {
                localStorage.setItem(STORAGE_KEY_WORKFLOWS, incoming);
            }
        } catch {
            // ignore
        }
    };
    if (typeof requestIdleCallback === 'function') {
        pendingHandle = requestIdleCallback(write, { timeout: 2000 });
    } else {
        pendingHandle = setTimeout(write, 0) as unknown as number;
    }
};

// ── Store types ───────────────────────────────────────────────────────

export type DashboardStore = {
    workflows: WorkflowMeta[];
    selectedId: string | null;
    selectedWorkflow: Workflow | null;
    searchQuery: string;
    generations: GenerationSummary[];
    config: {
        baseUrl: string;
        pollIntervalMs: number;
    };
    loadWarning?: string;
};

type DashboardStoreContextValue = {
    store: DashboardStore;
    setStore: (updater: (prev: DashboardStore) => DashboardStore) => void;
    createWorkflow: (body: { name: string; description?: string; raw: Record<string, unknown> }) => Promise<WorkflowMeta>;
    updateWorkflow: (id: string, body: { name?: string; description?: string; raw?: Record<string, unknown>; tags?: string[] }) => Promise<Workflow>;
    deleteWorkflow: (id: string) => Promise<void>;
    cloneWorkflow: (id: string, rawOverride?: Record<string, unknown>) => Promise<WorkflowMeta>;
    selectWorkflow: (id: string | null) => Promise<void>;
    searchWorkflows: (query: string) => Promise<void>;
    refreshWorkflows: () => Promise<void>;
    refreshGenerations: (workflowId: string) => Promise<void>;
    /**
     * Read one generation's full entry (prompt + result). Only the viewer's
     * "Fork" copy path needs the stored document now — runs send
     * sourceGenerationId and the server resubmits its own copy.
     */
    fetchGeneration: (workflowId: string, generateId: string) => Promise<GenerationEntry>;
    /**
     * Rename a generation's DISPLAY title (PUT .../generate/{id} `{ title }`).
     * Resolves with the updated entry only after the server accepted the
     * change, then mirrors the persisted title into the local list so the
     * OUTPUT pane updates without waiting for the next poll.
     */
    updateGeneration: (workflowId: string, generateId: string, title: string) => Promise<GenerationEntry>;
    /**
     * Replace ONE result item's tag set (PUT
     * .../generate/{id}/result/{index}/tags `{ tags }`). Resolves with the
     * server-normalized set only after acceptance, then mirrors it into the
     * local summaries (and protects it from a list poll that was already in
     * flight) so the settings dialog/viewer read the persisted tags at once.
     */
    updateGenerationResultTags: (
        workflowId: string,
        generateId: string,
        resultIndex: number,
        tags: string[]
    ) => Promise<GenerationResultTagsUpdate>;
    deleteGeneration: (workflowId: string, generateId: string) => Promise<void>;
};

const DEFAULT_CONFIG: DashboardStore['config'] = {
    // Host-aware default from frontend/config.ts: localhost-hosted pages keep
    // API calls on the localhost domain; LAN/domain-hosted pages (and
    // non-browser imports) fall back to the LAN service IP. An explicit
    // `?baseUrl=` pins any other (including HTTPS) endpoint.
    baseUrl: resolveBaseUrl(),
    // Keep the store's exposed timing metadata aligned with the generation
    // polling hook, whose actual interval is sourced from frontend/config.ts.
    pollIntervalMs: GENERATION_STATUS_POLL_INTERVAL_MS
};

// ── Generation mutation sequencing ───────────────────────────────────
// A list poll can already be in flight when a rename PUT or a result-tag PUT
// succeeds: the poll started before acceptance and resolves after the local
// mirror with server data that predates the mutation. Each confirmed mutation
// takes a strictly increasing epoch and remembers the persisted value. A list
// request records the epoch it started at, and the response overlays ONLY
// values confirmed after that request started. A request that starts after
// every confirmation replaces the list wholesale, so a legitimately newer
// server value is never hidden and no override survives beyond the
// pre-confirmation response.
type ConfirmedGenerationTitle = { epoch: number; title: string };
type ConfirmedGenerationTags = { epoch: number; tags: string[] };

const generationTitleKey = (workflowId: string, generateId: string): string =>
    // NUL separator — cannot occur in ids, so workflow/generation pairs stay
    // unambiguous.
    `${workflowId}\u0000${generateId}`;

// Tags are per result item, so the key carries the result index as well.
const generationTagsKey = (workflowId: string, generateId: string, resultIndex: number): string =>
    `${workflowId}\u0000${generateId}\u0000${resultIndex}`;

/**
 * Apply a list response that may predate one or more confirmed renames.
 * Fast path (no mutation confirmed since the request started) keeps the server
 * array as-is. Otherwise only summaries whose confirmed epoch is newer than
 * the request start get the confirmed title; membership, status and every
 * other list field remain server-owned.
 */
const mergeConfirmedGenerationTitles = (
    generations: GenerationSummary[],
    workflowId: string,
    requestEpoch: number,
    confirmedTitles: Map<string, ConfirmedGenerationTitle>,
    currentEpoch: number
): GenerationSummary[] => {
    if (requestEpoch === currentEpoch) return generations;
    return generations.map((generation) => {
        const confirmed = confirmedTitles.get(generationTitleKey(workflowId, generation.id));
        if (!confirmed || confirmed.epoch <= requestEpoch) return generation;
        return { ...generation, title: confirmed.title };
    });
};

/**
 * Apply a list response that may predate confirmed per-result tag updates.
 * Same epoch rule as titles: only result items confirmed AFTER the request
 * started keep the locally confirmed tags; everything else (result ordering,
 * kinds, sizes, node ids) remains server-owned. A summary that lost the tagged
 * result item (server-side shape change) is left untouched.
 */
const mergeConfirmedGenerationTags = (
    generations: GenerationSummary[],
    workflowId: string,
    requestEpoch: number,
    confirmedTags: Map<string, ConfirmedGenerationTags>,
    currentEpoch: number
): GenerationSummary[] => {
    if (requestEpoch === currentEpoch) return generations;
    return generations.map((generation) => {
        const items = generation.resultItems ?? [];
        let changed = false;
        const resultItems = items.map((item, resultIndex) => {
            const confirmed = confirmedTags.get(generationTagsKey(workflowId, generation.id, resultIndex));
            if (!confirmed || confirmed.epoch <= requestEpoch) return item;
            changed = true;
            return { ...item, tags: confirmed.tags };
        });
        return changed ? { ...generation, resultItems } : generation;
    });
};

const DashboardStoreContext = createContext<DashboardStoreContextValue | null>(null);

export const DashboardStoreProvider: React.FC<{
    children: React.ReactNode;
    configOverrides?: Partial<DashboardStore['config']>;
    initialStore?: Partial<DashboardStore>;
}> = ({ children, configOverrides, initialStore }) => {
    const [store, setStoreState] = useState<DashboardStore>(() => ({
        workflows: initialStore?.workflows ?? loadWorkflowsFromStorage(),
        selectedId: initialStore?.selectedId ?? loadSelectedIdFromStorage(),
        selectedWorkflow: initialStore?.selectedWorkflow ?? null,
        searchQuery: initialStore?.searchQuery ?? '',
        generations: initialStore?.generations ?? [],
        config: { ...DEFAULT_CONFIG, ...configOverrides }
    }));

    const setStore = useCallback(
        (updater: (prev: DashboardStore) => DashboardStore) => setStoreState((prev) => updater(prev)),
        []
    );

    // Generation mutation sequencing state (see the helpers above
    // DEFAULT_CONFIG): ONE epoch counter covers titles and result tags so a
    // request snapshots a single "before" value. Refs keep this out of render
    // state: bumps never need to re-render, and a poll can read the values
    // when its response lands.
    const generationMutationEpochRef = useRef(0);
    const confirmedGenerationTitlesRef = useRef(new Map<string, ConfirmedGenerationTitle>());
    const confirmedGenerationTagsRef = useRef(new Map<string, ConfirmedGenerationTags>());

    // Persist selectedId whenever it changes.
    useEffect(() => {
        setSelectedIdToStorage(store.selectedId);
    }, [store.selectedId]);

    // Latest selected workflow id for async continuations (deleteGeneration):
    // decides whether a refresh/commit belongs to the currently selected
    // workflow without reading stale render state.
    const selectedIdRef = useRef<string | null>(store.selectedId);
    selectedIdRef.current = store.selectedId;

    // Auto-persist workflows to localStorage.
    const didHydrateRef = useRef(false);
    useEffect(() => {
        if (!didHydrateRef.current) {
            didHydrateRef.current = true;
            return;
        }
        scheduleSaveWorkflowsToStorage(store.workflows);
    }, [store.workflows]);

    const refreshWorkflows = useCallback(async () => {
        try {
            const { workflows } = await fetchWorkflows(`${store.config.baseUrl}/workflows`);
            setStore((prev) => ({
                ...prev,
                workflows: sortWorkflowsByModifiedDate(workflows),
                loadWarning: undefined
            }));
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            setStore((prev) => ({
                ...prev,
                loadWarning: isMixedContentBlocked(prev.config.baseUrl, getPageProtocol())
                    ? `Could not reach server: ${reason}. This page is HTTPS but the server address is HTTP (${prev.config.baseUrl}), so the browser blocks it as mixed content. Open the dashboard over HTTP on the LAN, or pin an HTTPS endpoint with ?baseUrl=https://…`
                    : `Could not reach server: ${reason}`
            }));
        }
    }, [store.config.baseUrl, setStore]);

    const createWorkflow = useCallback(
        async (body: { name: string; description?: string; raw: Record<string, unknown> }) => {
            const { workflow } = await createWorkflowApi(`${store.config.baseUrl}/workflows`, body);
            setStore((prev) => ({
                ...prev,
                workflows: sortWorkflowsByModifiedDate([workflow, ...prev.workflows])
            }));
            return workflow;
        },
        [store.config.baseUrl, setStore]
    );

    const updateWorkflow = useCallback(
        async (id: string, body: { name?: string; description?: string; raw?: Record<string, unknown>; tags?: string[] }) => {
            const { workflow } = await updateWorkflowApi(`${store.config.baseUrl}/workflows`, id, body);
            setStore((prev) => ({
                ...prev,
                workflows: sortWorkflowsByModifiedDate(
                    prev.workflows.map((w) =>
                        w.id === id
                            ? {
                                  id: workflow.id,
                                  name: workflow.name,
                                  description: workflow.description,
                                  nodeCount: workflow.nodeCount,
                                  createdDate: workflow.createdDate,
                                  modifiedDate: workflow.modifiedDate,
                                  tags: workflow.tags,
                                  inputFields: workflow.inputFields
                              }
                            : w
                    )
                ),
                selectedWorkflow: prev.selectedId === id ? workflow : prev.selectedWorkflow
            }));
            return workflow;
        },
        [store.config.baseUrl, setStore]
    );

    const deleteWorkflow = useCallback(
        async (id: string) => {
            await deleteWorkflowApi(`${store.config.baseUrl}/workflows`, id);
            setStore((prev) => ({
                ...prev,
                workflows: prev.workflows.filter((w) => w.id !== id),
                selectedId: prev.selectedId === id ? null : prev.selectedId,
                selectedWorkflow: prev.selectedId === id ? null : prev.selectedWorkflow
            }));
        },
        [store.config.baseUrl, setStore]
    );

    const cloneWorkflow = useCallback(
        async (id: string, rawOverride?: Record<string, unknown>) => {
            // Fetch the source workflow for its name/description. The
            // cloned raw comes from rawOverride when given — the editor
            // passes its current page state (unsaved edits included) so the
            // clone mirrors what's on screen; otherwise the stored json.
            const { workflow: full } = await fetchWorkflow(`${store.config.baseUrl}/workflows`, id);
            const { workflow: cloned } = await createWorkflowApi(`${store.config.baseUrl}/workflows`, {
                name: `${full.name} (Copy)`,
                description: full.description,
                raw: rawOverride ?? full.raw
            });
            setStore((prev) => ({
                ...prev,
                workflows: sortWorkflowsByModifiedDate([cloned, ...prev.workflows])
            }));
            return cloned;
        },
        [store.config.baseUrl, setStore]
    );

    const selectWorkflow = useCallback(
        async (id: string | null) => {
            setStore((prev) => ({ ...prev, selectedId: id }));
            if (!id) {
                setStore((prev) => ({ ...prev, selectedWorkflow: null }));
                return;
            }
            try {
                const { workflow } = await fetchWorkflow(`${store.config.baseUrl}/workflows`, id);
                setStore((prev) => ({ ...prev, selectedWorkflow: workflow }));
            } catch {
                // Failed to load workflow detail
            }
        },
        [store.config.baseUrl, setStore]
    );

    const searchWorkflows = useCallback(
        async (query: string) => {
            setStore((prev) => ({ ...prev, searchQuery: query }));
            try {
                const { workflows } = await fetchWorkflows(`${store.config.baseUrl}/workflows`, { query });
                setStore((prev) => ({
                    ...prev,
                    workflows: sortWorkflowsByModifiedDate(workflows),
                    loadWarning: undefined
                }));
            } catch {
                // Search failures are non-fatal
            }
        },
        [store.config.baseUrl, setStore]
    );

    const refreshGenerations = useCallback(async (workflowId: string) => {
        // Snapshot the mutation epoch BEFORE the request leaves: anything
        // confirmed while this list call is in flight postdates its payload.
        const requestEpoch = generationMutationEpochRef.current;
        try {
            const { generations } = await fetchGenerationsApi(`${store.config.baseUrl}`, workflowId);
            setStore((prev) => ({
                ...prev,
                // Titles and per-result tags follow the same epoch rule; the
                // common fast path (nothing confirmed mid-flight) returns the
                // server array untouched.
                generations: mergeConfirmedGenerationTags(
                    mergeConfirmedGenerationTitles(
                        generations,
                        workflowId,
                        requestEpoch,
                        confirmedGenerationTitlesRef.current,
                        generationMutationEpochRef.current
                    ),
                    workflowId,
                    requestEpoch,
                    confirmedGenerationTagsRef.current,
                    generationMutationEpochRef.current
                )
            }));
        } catch {
            // Non-fatal
        }
    }, [store.config.baseUrl, setStore]);

    // Fetch a single generation's full data (prompt + result). The list
    // endpoint returns lightweight summaries, result media streams via
    // generationResultUrl(), and runs send sourceGenerationId — the one
    // remaining consumer is the viewer's "Fork" verbatim copy.
    const fetchGeneration = useCallback(async (workflowId: string, generateId: string): Promise<GenerationEntry> => {
        const { generation } = await fetchGenerationApi(`${store.config.baseUrl}`, workflowId, generateId);
        return generation;
    }, [store.config.baseUrl]);

    // Rename a generation's display title. The response is the merged full
    // entry (including the persisted `title`); mirror that title into the
    // local summaries so the OUTPUT pane updates immediately. The next list
    // poll still owns the authoritative value — EXCEPT for a poll that was
    // already in flight when this PUT was accepted: refreshGenerations uses
    // the epoch recorded here to keep that pre-rename payload from restoring
    // the old title. A failed request throws and leaves the local list
    // untouched (the original title stays visible).
    const updateGeneration = useCallback(
        async (workflowId: string, generateId: string, title: string): Promise<GenerationEntry> => {
            const { generation } = await updateGenerationApi(`${store.config.baseUrl}`, workflowId, generateId, {
                title
            });
            // Confirmed display title. The server contract returns `title`,
            // but if a response unexpectedly omits it, keep the title we just
            // submitted locally instead of regressing to the id fallback; the
            // request/response contract itself is unchanged.
            const confirmedTitle = generation.title ?? title;
            // Take the new epoch and remember the confirmed title BEFORE the
            // state update, so any in-flight poll that resolves afterwards
            // sees that its payload predates this confirmation.
            const epoch = ++generationMutationEpochRef.current;
            confirmedGenerationTitlesRef.current.set(generationTitleKey(workflowId, generateId), {
                epoch,
                title: confirmedTitle
            });
            setStore((prev) => ({
                ...prev,
                generations: prev.generations.map((g) => (g.id === generateId ? { ...g, title: confirmedTitle } : g))
            }));
            return generation;
        },
        [store.config.baseUrl, setStore]
    );

    // Replace one result item's tags. The server response carries the
    // NORMALIZED set it persisted (trimmed/deduped), so that echo — not the
    // submitted input — is what gets mirrored into the local summaries. The
    // epoch is taken BEFORE the state update so an in-flight list poll that
    // resolves afterwards cannot restore the pre-update tag set. A failed
    // request throws and leaves the local list untouched (the previous tags
    // stay displayed). Tagging never touches the generation title, status or
    // media: only `resultItems[resultIndex].tags` changes.
    const updateGenerationResultTags = useCallback(
        async (
            workflowId: string,
            generateId: string,
            resultIndex: number,
            tags: string[]
        ): Promise<GenerationResultTagsUpdate> => {
            const response = await updateGenerationResultTagsApi(
                `${store.config.baseUrl}`,
                workflowId,
                generateId,
                resultIndex,
                tags
            );
            // Contract guarantees the normalized set; fall back to the
            // submitted set only if a response unexpectedly omits it (mirrors
            // the title fallback above — never report a silent empty state).
            const confirmedTags = Array.isArray(response.tags) ? response.tags : tags;
            const epoch = ++generationMutationEpochRef.current;
            confirmedGenerationTagsRef.current.set(generationTagsKey(workflowId, generateId, resultIndex), {
                epoch,
                tags: confirmedTags
            });
            setStore((prev) => ({
                ...prev,
                generations: prev.generations.map((generation) =>
                    generation.id !== generateId
                        ? generation
                        : {
                              ...generation,
                              resultItems: (generation.resultItems ?? []).map((item, itemIndex) =>
                                  itemIndex === resultIndex ? { ...item, tags: confirmedTags } : item
                              )
                          }
                )
            }));
            return { ...response, tags: confirmedTags };
        },
        [store.config.baseUrl, setStore]
    );

    // Delete a generation — drop it from the local list right away, then
    // confirm with a refresh (the delete also removes the .log trail on
    // the server; a still-processing run is NOT cancelled, it just stops
    // updating the gone file).
    //
    // `store.generations` always belongs to the currently SELECTED workflow.
    // Gallery deletes can target a different workflow (or the editor selection
    // can change while the delete/refetch is in flight), so every local
    // mutation and the refresh commit are conditional on the selected id at
    // that moment — another workflow's OUTPUT list is never replaced.
    const deleteGeneration = useCallback(async (workflowId: string, generateId: string) => {
        await deleteGenerationApi(`${store.config.baseUrl}`, workflowId, generateId);
        setStore((prev) =>
            prev.selectedId === workflowId
                ? { ...prev, generations: prev.generations.filter((g) => g.id !== generateId) }
                : prev
        );
        // Skip even the refresh request when the deleted workflow is not the
        // selected one; its list is not ours to replace.
        if (selectedIdRef.current !== workflowId) return;
        try {
            const { generations } = await fetchGenerationsApi(`${store.config.baseUrl}`, workflowId);
            setStore((prev) => (prev.selectedId === workflowId ? { ...prev, generations } : prev));
        } catch {
            // Non-fatal — the local list already dropped the entry when the
            // deleted workflow was the selected one.
        }
    }, [store.config.baseUrl, setStore]);

    return (
        <DashboardStoreContext.Provider value={{
            store,
            setStore,
            createWorkflow,
            updateWorkflow,
            deleteWorkflow,
            cloneWorkflow,
            selectWorkflow,
            searchWorkflows,
            refreshWorkflows,
            refreshGenerations,
            fetchGeneration,
            updateGeneration,
            updateGenerationResultTags,
            deleteGeneration
        }}>
            {children}
        </DashboardStoreContext.Provider>
    );
};

export function useDashboardStore(): DashboardStoreContextValue {
    const ctx = useContext(DashboardStoreContext);
    if (!ctx) {
        throw new Error('useDashboardStore must be used inside <DashboardStoreProvider>');
    }
    return ctx;
}
