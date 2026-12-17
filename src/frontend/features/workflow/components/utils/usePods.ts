// Server-owned run controls — the dashboard side of the pod/run workflow.
//
// The dashboard is a VIEWER/CONTROLLER only. Every user action becomes ONE
// intent payload on POST /v1/comfy/workflows/:id/run (api/comfy.ts
// runWorkflow):
//   - New / GPU pick → { prompt, gpu, placement: 'new' }
//   - pod button     → { prompt, podUrl, placement: 'reuse' }
//   - Auto           → { prompt, placement: 'auto' }
//   - viewer rerun / failed retry → { sourceGenerationId, ...same placement }
// Viewer reruns also carry an optional `namePrefix` ("Default", or the
// selected input workflow's name) that the server stamps into the new
// generation's label; every other run omits it and keeps old naming.
// The server resolves preferences, spawns/reuses the pod, creates the
// generation, submits the prompt and advances the generation's `phase`.
// The client never performs any of that (no preference fetch, no cloud
// create, no cloud prompt, no generation snapshot create, no least-loaded
// placement).
//
// What the UI still owns:
//   - GET /v1/comfy/cloud polling: pod button liveness, GPU keys and the
//     per-pod queue badge (server-tracked queue length, read verbatim).
//   - The derived run-state RING on those buttons, settled only from the
//     server's queue snapshot draining + the polled generation statuses.
//   - Pod numbering/letters, used purely as display labels.
// After a run is accepted (202) the hook refreshes the pod registry and the
// generation list immediately so the server's new state appears without
// waiting for the next poll tick.

import React from 'react';
import type { CloudPodListEntry, GenerationEntry, GenerationSummary, WorkflowRunRequest } from '../../../../api';
import { GPU_LIST_POLL_INTERVAL_MS } from '../../../../config';
import { cloudListPods, runWorkflow } from '../../../../api';
import type { UINode } from '@presource/comfy';
import type { PodEntry, RunState } from './types';
import { podLetter } from './pod-utils';

/**
 * Normalize a pod URL for cross-side comparisons. The server registry keys
 * pods by URL.toString() (a bare host gains a trailing slash), while the
 * server's run echo may carry either form — raw string equality would miss.
 */
function normalizePodUrl(url: string): string {
    try {
        return new URL(url).toString();
    } catch {
        return url;
    }
}

/**
 * A client-side document payload (v0.4/v1 editor format) — today's way to
 * send the live editor page, or the viewer's input-fed copy of a target
 * workflow, to the server as the run's `prompt`.
 */
export type GenerationSnapshot = Record<string, unknown>;

/**
 * Intent shared by every run control. Exactly one of the two document
 * sources is sent:
 *   - sourceGenerationId — rerun/retry an existing generation; the server
 *     already stores its document, so no prompt is uploaded;
 *   - prompt — a document payload (live editor page or input-fed copy).
 * `namePrefix` is an OPTIONAL naming hint that rides along with either one.
 */
export type RunIntent = {
    prompt?: GenerationSnapshot;
    sourceGenerationId?: string;
    /**
     * Optional generation-naming PREFIX (e.g. "Default" or a target
     * workflow's name). The SERVER owns the generation timestamp: it appends
     * the generation-specific DDHHMMSS stamp, so `<namePrefix>_DDHHMMSS` is
     * the resulting label. The dashboard never builds a timestamp itself, and
     * an explicit request `name` still keeps its old complete-id semantics and
     * takes priority over this prefix. Ordinary editor/footer runs omit it.
     */
    namePrefix?: string;
};

export type UsePodsParams = {
    baseUrl: string;
    /** The live editor tree — guards editor-driven runs (need a workflow). */
    nodes: UINode[];
    /** Id of the workflow being edited (store.selectedId). */
    editingWorkflowId: string | null;
    /**
     * Polled generations (store.generations) — the verdict source for
     * settling a pod's run state once its server-reported queue drains.
     */
    generations: GenerationSummary[];
    /**
     * Serialize the CURRENT editor page (same snapshot Clone takes:
     * raw json + widget edits + PROMPT field selection). Sent as the run's
     * document payload; the server resolves preferences and converts it to
     * the flat API prompt.
     */
    getCurrentRaw?: () => Record<string, unknown> | null;
    /**
     * Store generation refresher — called immediately after the server
     * accepts a run so the new entry appears before the next poll tick.
     */
    refreshGenerations?: (workflowId: string) => Promise<void>;
};

/**
 * Verdict for a pod whose server-reported queue drained: all watched
 * generation ids settled → done / error; any still pending/processing →
 * keep waiting (the generations poll runs on the same 3 s cadence and
 * re-evaluates). Ids unknown to this workflow's generation list are
 * foreign (another workflow's jobs) — they carry NO local verdict.
 */
type SettleVerdict = { state: 'pending' } | { state: 'settled'; run: RunState };

function evaluateSettledGenerations(ids: string[], generations: GenerationSummary[]): SettleVerdict {
    let failed: GenerationSummary | null = null;
    let waiting = false;
    for (const id of ids) {
        const generation = generations.find((g) => g.id === id);
        if (!generation) continue; // foreign workflow — dropped from the watch
        if (generation.status === 'pending' || generation.status === 'processing') {
            waiting = true;
            continue;
        }
        if (generation.status === 'failed' && !failed) failed = generation;
    }
    if (waiting) return { state: 'pending' };
    if (failed) {
        return { state: 'settled', run: { status: 'error', events: [], message: failed.error ?? 'Generation failed' } };
    }
    return { state: 'settled', run: { status: 'done', events: [] } };
}

/**
 * Merge one listed pod's SERVER-REPORTED queue into its button entry.
 * Queue membership is replaced verbatim (the UI tracks nothing); the only
 * derived concern is the run-state ring:
 *   - queue non-empty → running (busy ring);
 *   - queue drained → entries that vanished since the last poll are joined
 *     into the pod's settle-watch and evaluated against the generations
 *     poll (see evaluateSettledGenerations); while a verdict is pending the
 *     ring stays running.
 * `watch` is the per-pod-id settle-watch map (lost, not-yet-settled
 * generation ids) — snapshot-diff data, never queue bookkeeping.
 */
function reconcilePodQueue(
    pod: PodEntry,
    serverPod: CloudPodListEntry,
    generations: GenerationSummary[],
    watch: Map<string, string[]>
): PodEntry {
    const nextQueue = serverPod.queue ?? [];
    const nextIds = new Set(nextQueue.map((q) => q.prompt_id));
    // Entries present in the last snapshot but gone now settled server-side
    // — remember their generation ids until the generations poll answers.
    const lostGenerationIds = pod.queue
        .filter((q) => !nextIds.has(q.prompt_id) && typeof q.generation_id === 'string' && q.generation_id)
        .map((q) => q.generation_id as string);
    const watched = watch.get(pod.id) ?? [];
    for (const id of lostGenerationIds) {
        if (!watched.includes(id)) watched.push(id);
    }

    if (nextQueue.length > 0) {
        // Busy (again) — an open settle verdict is superseded.
        if (watch.has(pod.id)) watch.delete(pod.id);
        const run: RunState = pod.run.status === 'running' ? pod.run : { status: 'running', events: [] };
        return { ...pod, queue: nextQueue, run };
    }

    if (watched.length > 0) {
        watch.set(pod.id, watched);
        const verdict = evaluateSettledGenerations(watched, generations);
        if (verdict.state === 'pending') {
            // The generations poll has not caught up with the settled
            // server queue yet — keep the ring spinning and re-evaluate
            // from the generations-change effect.
            const run: RunState = pod.run.status === 'running' ? pod.run : { status: 'running', events: [] };
            return { ...pod, queue: nextQueue, run };
        }
        watch.delete(pod.id);
        return { ...pod, queue: nextQueue, run: verdict.run };
    }

    return { ...pod, queue: nextQueue };
}

export function usePods({ baseUrl, nodes, editingWorkflowId, generations, getCurrentRaw, refreshGenerations }: UsePodsParams) {
    const [pods, setPods] = React.useState<PodEntry[]>([]);
    // Latest selected workflow id for async target safety: a run accepted for
    // another workflow (Gallery viewer asset from workflow B while editor A is
    // selected) must never refresh/overwrite the selected workflow's list.
    const editingWorkflowIdRef = React.useRef(editingWorkflowId);
    editingWorkflowIdRef.current = editingWorkflowId;
    // GPU choices are server configuration, so the picker reads this state
    // from GET /v1/comfy/cloud instead of importing or duplicating secrets.
    const [availableGpus, setAvailableGpus] = React.useState<string[]>([]);
    // Monotonic counter for naming pod buttons ("A", "B", …) — display only.
    const podCounterRef = React.useRef(0);
    const podsRef = React.useRef(pods);
    podsRef.current = pods;
    // Fresh generations for the poll closure — the poll's cadence is
    // decoupled from the generations poll, so the reconcile path reads
    // the newest snapshot through this ref instead of a stale closure.
    const generationsRef = React.useRef(generations);
    generationsRef.current = generations;
    // Per-pod ids of generations that left the server queue and have not
    // settled in the generations poll yet (see reconcilePodQueue).
    const settleWatchRef = React.useRef(new Map<string, string[]>());

    // ── Settle runs whose queue entries settled while the generations
    // poll was lagging behind the pod-list poll ───────────────────────
    // The pod-list reconcile defers to this effect whenever a watched id
    // is still pending/processing in the generations snapshot; each fresh
    // generations snapshot re-evaluates until the verdict lands.
    React.useEffect(() => {
        const watch = settleWatchRef.current;
        if (watch.size === 0) return;
        setPods((prev) => {
            let changed = false;
            const next = prev.map((p) => {
                const ids = watch.get(p.id);
                if (!ids || ids.length === 0 || p.queue.length > 0) return p;
                const verdict = evaluateSettledGenerations(ids, generations);
                if (verdict.state === 'pending') return p;
                watch.delete(p.id);
                changed = true;
                return { ...p, run: verdict.run };
            });
            return changed ? next : prev;
        });
    }, [generations]);

    // ── Server pod-list poll — liveness AND queue truth ──────────────
    // GET /v1/comfy/cloud returns every pod whose persistent websocket the
    // server still holds, each with its server-tracked queue. The pod
    // buttons are a pure mirror:
    //   * unknown listed pods are ADDED as ready buttons (spawned by the
    //     run orchestration, another client, or a page refresh);
    //   * local pods that STOP being listed are REMOVED (idle-timeout or
    //     unreachable termination — both are definitive server verdicts);
    //   * listed known pods get their `queue` replaced verbatim and their
    //     run-state ring settled from the snapshot diff.
    // A failed LIST request skips the tick: an unreachable server never
    // clears or rewrites local buttons (removals need a definitive answer).
    const refreshPods = React.useCallback(async () => {
        const { pods: serverPods, available_gpus } = await cloudListPods(baseUrl);
        // Replace the complete list on every authoritative response so removed
        // secret keys disappear from the UI on the next poll as well.
        setAvailableGpus(available_gpus ?? []);
        // The authoritative liveness set, keyed the same way the server
        // keys its registry (URL.toString() normalization).
        const serverUrls = new Set(serverPods.map((sp) => normalizePodUrl(sp.pod_url)));
        const serverByUrl = new Map(serverPods.map((sp) => [normalizePodUrl(sp.pod_url), sp] as const));

        // Additions are computed against the freshest state (ref) — a slow
        // poll must not re-add a pod the user lost since; the commit below
        // re-dedupes atomically.
        const knownUrls = new Set(podsRef.current.map((p) => normalizePodUrl(p.pod_url)));
        const additions: PodEntry[] = [];
        for (const serverPod of serverPods) {
            const normalized = normalizePodUrl(serverPod.pod_url);
            if (knownUrls.has(normalized)) continue;
            knownUrls.add(normalized);
            podCounterRef.current += 1;
            const podNumber = podCounterRef.current;
            const queue = serverPod.queue ?? [];
            additions.push({
                id: `gen-pod-${Date.now()}-${podNumber}`,
                podNumber,
                name: podLetter(podNumber),
                gpu: serverPod.gpu,
                pod_url: serverPod.pod_url,
                status: 'ready',
                queue,
                // An adopted pod with a loaded queue already spins.
                run: queue.length > 0 ? { status: 'running', events: [] } : { status: 'idle' }
            });
        }

        setPods((prev) => {
            // Removals: pods the server stopped listing. The registry is the
            // only liveness source — absence is a definitive server verdict.
            const kept = prev.filter((p) => serverUrls.has(normalizePodUrl(p.pod_url)));

            // Queue reconcile: replace each kept pod's queue with the
            // server answer and settle/advance its run-state ring.
            const merged = kept.map((p) => {
                const serverPod = serverByUrl.get(normalizePodUrl(p.pod_url));
                if (!serverPod) return p;
                return reconcilePodQueue(p, serverPod, generationsRef.current, settleWatchRef.current);
            });

            // Re-dedupe the additions against the commit-time state: a pod
            // added between the fetch and this commit (earlier poll) must
            // not duplicate.
            const prevUrls = new Set(merged.map((p) => normalizePodUrl(p.pod_url)));
            const fresh = additions.filter((a) => {
                const normalized = normalizePodUrl(a.pod_url);
                if (prevUrls.has(normalized)) return false;
                prevUrls.add(normalized);
                return true;
            });

            const queueChanged = merged.some((p, i) => p !== kept[i]);
            if (kept.length === prev.length && fresh.length === 0 && !queueChanged) return prev;
            return [...merged, ...fresh];
        });
    }, [baseUrl]);

    React.useEffect(() => {
        let running = false;
        const tick = async () => {
            if (running) return; // previous tick still in flight — skip
            running = true;
            try {
                await refreshPods();
            } catch {
                // The LIST endpoint itself failed — skip the tick. Buttons
                // are only ever reconciled from a definitive server answer.
            } finally {
                running = false;
            }
        };
        void tick();
        const interval = setInterval(() => void tick(), GPU_LIST_POLL_INTERVAL_MS);
        return () => clearInterval(interval);
    }, [refreshPods]);

    // ── The ONE run command ───────────────────────────────────────────
    // Translate a RunIntent into the document/source half of the request.
    // A source rerun sends NO prompt (the server owns the stored document);
    // otherwise the explicit payload document wins, then the live editor.
    // The optional `namePrefix` rides along with either document source; it
    // is included ONLY when the caller supplied one, so ordinary editor and
    // footer payloads stay byte-identical (and the server's default naming
    // is untouched). The server appends the generation-specific DDHHMMSS
    // timestamp.
    const resolveIntent = React.useCallback(
        (
            intent?: RunIntent
        ): Pick<WorkflowRunRequest, 'prompt' | 'sourceGenerationId' | 'namePrefix'> | null => {
            const namePrefix = intent?.namePrefix !== undefined ? { namePrefix: intent.namePrefix } : {};
            if (intent?.sourceGenerationId) {
                return { sourceGenerationId: intent.sourceGenerationId, ...namePrefix };
            }
            const document = intent?.prompt ?? getCurrentRaw?.() ?? null;
            if (!document) return null;
            return { prompt: document, ...namePrefix };
        },
        [getCurrentRaw]
    );

    // Submit the intent and hand ownership to the server. The 202 answer is
    // the ONLY client-side acknowledgement: from here on the pod registry
    // and generation list are refreshed from server answers, and progress is
    // rendered from the polled generation `phase`/status.
    const submitRun = React.useCallback(
        async (request: WorkflowRunRequest, targetWorkflowId: string | null): Promise<GenerationEntry | null> => {
            if (!targetWorkflowId) return null;
            const generation = await runWorkflow(baseUrl, targetWorkflowId, request);
            console.log(
                `[Generate] Server accepted run ${generation.id} ` +
                    `(phase=${generation.phase ?? 'unknown'}, pod=${generation.podUrl ?? 'pending'})`
            );
            // Server-owned state changed: pull the pod registry (spawn/reuse)
            // and the generation list immediately, then let the polls continue.
            refreshPods().catch(() => undefined);
            // The store's generations list belongs to the CURRENTLY selected
            // workflow: only refresh when the run's target is still selected.
            if (editingWorkflowIdRef.current === targetWorkflowId) {
                refreshGenerations?.(targetWorkflowId).catch(() => undefined);
            }
            return generation;
        },
        [baseUrl, refreshPods, refreshGenerations]
    );

    // ── New / GPU pick: spawn a fresh pod on the chosen GPU ─────────
    // gpu: the GPU key chosen from the API-backed dialog — sent to the run
    // endpoint, whose server walks that GPU's spawner server list. The pod
    // button appears when the server lists the pod, not before.
    // `workflowId` is an optional explicit run target (Gallery/Preview asset
    // source); omitted callers keep today's selected-editor-workflow behavior.
    const handleGenerate = React.useCallback(
        async (gpu: string, intent?: RunIntent, workflowId?: string) => {
            const runWorkflowId = workflowId ?? editingWorkflowId;
            // Editor-driven runs need a loaded workflow; source reruns and
            // explicit document payloads carry their own document.
            if (!runWorkflowId || (!intent?.sourceGenerationId && !intent?.prompt && nodes.length === 0)) return;
            const documentIntent = resolveIntent(intent);
            if (!documentIntent) return;
            try {
                await submitRun({ ...documentIntent, gpu, placement: 'new' }, runWorkflowId);
            } catch (err: any) {
                alert(`Failed to generate: ${err.message ?? String(err)}`);
            }
        },
        [nodes.length, editingWorkflowId, resolveIntent, submitRun]
    );

    // ── Pod button: reuse a specific server-listed pod ──────────────
    // Never blocked while running — the server queues each accepted run
    // behind the others on the pod and tracks it in its own queue.
    const handlePodGenerate = React.useCallback(
        async (pod: PodEntry, intent?: RunIntent, workflowId?: string) => {
            const runWorkflowId = workflowId ?? editingWorkflowId;
            if (!runWorkflowId || (!intent?.sourceGenerationId && !intent?.prompt && nodes.length === 0)) return;
            if (!pod.pod_url || pod.status !== 'ready') return;
            const documentIntent = resolveIntent(intent);
            if (!documentIntent) return;
            try {
                await submitRun({ ...documentIntent, podUrl: pod.pod_url, placement: 'reuse' }, runWorkflowId);
            } catch (err: any) {
                alert(`Failed to generate: ${err.message ?? String(err)}`);
            }
        },
        [nodes.length, editingWorkflowId, resolveIntent, submitRun]
    );

    // ── Auto: let the SERVER choose the pod ─────────────────────────
    // No client-side load balancing: the request says only "auto" and the
    // server picks the least-loaded (or spawns) pod. The button's visibility
    // is a separate presentation concern owned by the callers.
    const handleAutoGenerate = React.useCallback(
        async (intent?: RunIntent, workflowId?: string) => {
            const runWorkflowId = workflowId ?? editingWorkflowId;
            if (!runWorkflowId || (!intent?.sourceGenerationId && !intent?.prompt && nodes.length === 0)) return;
            const documentIntent = resolveIntent(intent);
            if (!documentIntent) return;
            try {
                await submitRun({ ...documentIntent, placement: 'auto' }, runWorkflowId);
            } catch (err: any) {
                alert(`Failed to generate: ${err.message ?? String(err)}`);
            }
        },
        [nodes.length, editingWorkflowId, resolveIntent, submitRun]
    );

    // Return the API-derived GPU keys with the pod handlers so the dashboard
    // dialog and generation flow share one server-authoritative snapshot.
    return { pods, availableGpus, handleGenerate, handlePodGenerate, handleAutoGenerate };
}
