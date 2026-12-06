// API client for the ComfyUI cloud dashboard endpoints.
//
// The dashboard is a VIEWER here: it only READS the server's pod registry.
// Pod spawning, pod reuse, prompt submission and generation creation are
// owned by the server's run orchestration (POST
// /v1/comfy/workflows/:id/run — see ./comfy.ts). The browser never calls
// /cloud or /cloud/prompt with a write body.
//
// All calls go through the dashboard service at baseUrl (default resolved by
// frontend/config.ts `resolveBaseUrl()` — `?baseUrl=` when present, otherwise
// http://localhost:9000/v1/comfy when the page's host domain is localhost, and
// the LAN deployment http://192.168.50.109:9000/v1/comfy for every other host).
// Port 9000 is the Rust-native gateway, hosted by `typecrate-services`; the
// TypeScript service keeps 5000 so both can run concurrently.
// See src/server/endpoints/comfy-dashboard.yaml.
//
// Routes:
//   GET  /v1/comfy/cloud          → { available_gpus, pods } — the GPU keys
//                                from the server secret registry and the
//                                server's active pods (one persistent
//                                websocket per pod) with in-flight prompt
//                                counts. THE ONLY pod-liveness source the UI
//                                uses: the pod buttons mirror this list
//                                (unknown → added, unlisted → removed); there
//                                are no per-pod status probes client-side.
//
// The spawner creates a fresh native ComfyUI pod; the server then keeps ONE
// websocket per pod in memory until the pod dies (pods are designed to
// terminate when idle; a dropped socket first gets a bounded reconnect
// window before the pod is deregistered). Every prompt rides that single
// socket — jobs are isolated by prompt_id, not by connection.

// ── Types ──────────────────────────────────────────────────────────────

/**
 * One prompt queued on a cloud pod — the server's authoritative queue
 * record (server pod-socket.ts PodQueueEntry). The UI reads this verbatim;
 * it never tracks queue state itself.
 */
export type CloudPodQueueEntry = {
    /** ComfyUI prompt_id — the routing key on the pod's shared socket. */
    prompt_id: string;
    /** ComfyUI queue position from the POST /prompt ack, when numeric. */
    number: number | null;
    /** queued = accepted, awaiting execution; running = execution_start seen. */
    status: 'queued' | 'running';
    /** Dashboard ids lifted from the submission's extra_data, when present. */
    workflow_id?: string;
    generation_id?: string;
    /** ISO timestamp when the server registered the prompt on this pod. */
    queuedAt: string;
    /** ISO timestamp of the execution_start flip (null while queued). */
    startedAt: string | null;
};

/**
 * One active cloud pod reported by GET /v1/comfy/cloud — the server's
 * single persistent websocket per pod, with its in-flight prompt count and
 * its server-tracked queue.
 */
export type CloudPodListEntry = {
    /**
     * Normalized native ComfyUI URL (the server's registry key —
     * URL.toString() form, so a bare host carries a trailing slash).
     * Compare with `new URL(u).toString()` normalization, not raw strings.
     */
    pod_url: string;
    /** GPU the pod was spawned on (create echo), when known. */
    gpu?: string;
    /** Optional spawn-time pod name. */
    name?: string;
    /** The shared websocket's client id — every prompt on the pod uses it. */
    client_id: string;
    /** The pod's server-managed websocket is currently connected. */
    active: boolean;
    /** How many prompts the pod is currently processing (all generations). */
    prompts: number;
    /**
     * The pod's queued prompts — the server's authoritative record
     * (insertion-ordered, oldest first). Badge counts read this list's
     * length; nothing is tracked client-side.
     */
    queue: CloudPodQueueEntry[];
    /** ISO timestamp when the persistent websocket connected. */
    connectedAt: string;
};

export type CloudPodListResult = {
    /** GPU keys copied from runtime/secret/private/modal/comfy.ts by the API. */
    available_gpus: string[];
    pods: CloudPodListEntry[];
};

/**
 * One run-stream event. The dashboard no longer opens the prompt NDJSON
 * stream (the server consumes it), but the pod run-state type and the
 * eventSummary formatter still carry these shapes for display/tooltips.
 */
export type CloudStreamEvent = {
    type: string;
    data: Record<string, unknown>;
};

// ── Pod listing ───────────────────────────────────────────────────────

/**
 * List the server's available GPU keys and active cloud pods (GET
 * <baseUrl>/cloud).
 *
 * Pure registry read on the server — every pod whose persistent websocket
 * is currently held, each with its `active` flag and the number of prompts
 * it is processing. The UI polls this to keep its pod buttons in sync —
 * listed pods get buttons, unlisted pods' buttons are removed (the server
 * only deregisters a pod whose socket is definitively dead).
 */
export async function cloudListPods(baseUrl: string): Promise<CloudPodListResult> {
    const response = await fetch(`${baseUrl}/cloud`, { method: 'GET' });

    if (!response.ok) {
        let message = `Failed to list cloud pods (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch { /* ignore */ }
        throw new Error(message);
    }

    const data = (await response.json()) as Partial<CloudPodListResult>;
    // Normalize both arrays at the API boundary so a malformed/older server
    // response cannot make the picker or pod reconciliation crash. A missing
    // GPU list intentionally becomes empty rather than reintroducing a local
    // fallback list that could drift from the secret registry.
    return {
        available_gpus: Array.isArray(data.available_gpus) ? data.available_gpus : [],
        pods: Array.isArray(data.pods) ? data.pods : []
    };
}
