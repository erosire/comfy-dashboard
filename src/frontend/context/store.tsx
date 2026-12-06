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
    deleteGeneration as deleteGenerationApi
} from '../api';
import type { WorkflowMeta, Workflow, GenerationEntry, GenerationSummary } from '../api';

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
     * "Fork Workflow" copy path needs the stored document now — runs send
     * sourceGenerationId and the server resubmits its own copy.
     */
    fetchGeneration: (workflowId: string, generateId: string) => Promise<GenerationEntry>;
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

    // Persist selectedId whenever it changes.
    useEffect(() => {
        setSelectedIdToStorage(store.selectedId);
    }, [store.selectedId]);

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
        try {
            const { generations } = await fetchGenerationsApi(`${store.config.baseUrl}`, workflowId);
            setStore((prev) => ({ ...prev, generations }));
        } catch {
            // Non-fatal
        }
    }, [store.config.baseUrl, setStore]);

    // Fetch a single generation's full data (prompt + result). The list
    // endpoint returns lightweight summaries, result media streams via
    // generationResultUrl(), and runs send sourceGenerationId — the one
    // remaining consumer is the viewer's "Fork Workflow" verbatim copy.
    const fetchGeneration = useCallback(async (workflowId: string, generateId: string): Promise<GenerationEntry> => {
        const { generation } = await fetchGenerationApi(`${store.config.baseUrl}`, workflowId, generateId);
        return generation;
    }, [store.config.baseUrl]);

    // Delete a generation — drop it from the local list right away, then
    // confirm with a refresh (the delete also removes the .log trail on
    // the server; a still-processing run is NOT cancelled, it just stops
    // updating the gone file).
    const deleteGeneration = useCallback(async (workflowId: string, generateId: string) => {
        await deleteGenerationApi(`${store.config.baseUrl}`, workflowId, generateId);
        setStore((prev) => ({ ...prev, generations: prev.generations.filter((g) => g.id !== generateId) }));
        try {
            const { generations } = await fetchGenerationsApi(`${store.config.baseUrl}`, workflowId);
            setStore((prev) => ({ ...prev, generations }));
        } catch {
            // Non-fatal — the local list already dropped the entry.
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
