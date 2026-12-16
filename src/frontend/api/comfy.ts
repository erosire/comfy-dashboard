// API client for the ComfyUI dashboard endpoints.
//
// The dashboard is a VIEWER/CONTROLLER only: it sends user intent (the live
// editor document, a source generation id, a GPU/pod, or "auto" placement)
// in ONE run command and then renders server-owned state. Preference
// resolution, pod spawn/reuse decisions, prompt submission and least-loaded
// placement all happen server-side behind POST /workflows/:id/run.
//
// Routes (see src/server/endpoints/comfy-dashboard.yaml):
//
// Workflow collection:
//   GET    /v1/comfy/workflows       → { workflows: WorkflowMeta[] }
//   POST   /v1/comfy/workflows       → { workflow: WorkflowMeta }
//
// Workflow detail:
//   GET    /v1/comfy/workflows/:id   → { workflow: Workflow }
//   PATCH  /v1/comfy/workflows/:id   → { workflow: Workflow }
//   DELETE /v1/comfy/workflows/:id   → { success: boolean, id: string }
//
// Generation orchestration (the single run command):
//   POST   /v1/comfy/workflows/:id/run                     → 202 { generation: GenerationEntry }
//
// Generations (lightweight list + full single-entry fetch):
//   GET    /v1/comfy/workflows/:id/generate                → { generations: GenerationSummary[] }
//   GET    /v1/comfy/workflows/:id/generate/:generate_id   → { generation: GenerationEntry }
//   PUT    /v1/comfy/workflows/:id/generate/:generate_id   → { generation: GenerationEntry }
//   DELETE /v1/comfy/workflows/:id/generate/:generate_id   → { success: boolean, id: string }
//
// Generation result media (streamable binary — <img src> / <video src> ready):
//   GET    /v1/comfy/workflows/:id/generate/:generate_id/result/:index → raw bytes (image/*, video/*)
//
// Global result asset search (gallery, asset picker):
//   GET    /v1/comfy/results?tags=&q=&type=&limit=&offset= → { results, total, limit, offset }
//
// Generation log (the run's timestamped event trail, for debugging):
//   GET    /v1/comfy/workflows/:id/generate/:generate_id/log           → { log: string }

// ── Types ──────────────────────────────────────────────────────────────

export type WorkflowMeta = {
    id: string;
    name: string;
    description?: string;
    nodeCount: number;
    createdDate: string;
    modifiedDate: string;
    tags?: string[];
    /**
     * Widget keys ("<nodeId>:<inputName>") marked as workflow Inputs in
     * the PROMPT tab (persisted in the workflow json as extra.inputFields
     * and mirrored into meta.json). Workflows with Inputs appear in the
     * result viewer's preview dropdown — picking one feeds the viewed
     * image's base64 data stream into the marked fields and runs it.
     */
    inputFields?: string[];
};

export type WorkflowNode = {
    id: string;
    type: string;
    position: { x: number; y: number };
    inputs: Record<string, unknown>;
};

export type Workflow = WorkflowMeta & {
    nodes: WorkflowNode[];
    raw: Record<string, unknown>; // the raw ComfyUI workflow JSON
};

/**
 * Server-owned orchestration phase of a run. The server walks
 * preparing → spawning → submitting → running → completed/failed; the
 * dashboard renders it verbatim while a generation is pending/processing
 * (no client-side phase inference).
 */
export type GenerationPhase =
    | 'preparing'
    | 'spawning'
    | 'submitting'
    | 'running'
    | 'completed'
    | 'failed';

export type GenerationResultItem = {
    type: 'image' | 'video' | 'audio';
    url: string;
    mimeType: string;
    size: number;
    nodeId: string;
    /**
     * User-assigned tags for this individual result item. ABSENT means "no
     * tags" (older server records); an empty array means "cleared". Tags are
     * per image/result, never per generation: a multi-result run tags each
     * result independently. The server owns normalization (trim,
     * case-insensitive dedupe preserving first spelling/order, max 16 tags,
     * max 64 chars/tag); the update route replaces the whole set in one PUT.
     */
    tags?: string[];
};

/**
 * A result item WITHOUT its heavy `url` payload — what GenerationSummary
 * entries carry so the UI can label/count results (and pick <img> vs
 * <video>) without pulling megabytes of base64. The bytes themselves are
 * streamed on demand via `generationResultUrl()`.
 */
export type GenerationResultMeta = Omit<GenerationResultItem, 'url'>;

// NOTE: the raw NDJSON event stream of a run is intentionally NOT part of
// the entry — the server writes a timestamped .log file next to the
// generation json with the full chronological trail (a line per status
// change and per streamed event). Keeping transient event megabytes out of
// the json keeps it small and quick to read/write.
export type GenerationEntry = {
    id: string;
    /**
     * User-assigned DISPLAY title (set from the OUTPUT tab's rename flow).
     * The id, result paths, log route and every other identifier stay
     * stable — only the human-facing label changes. Absent until renamed;
     * render `title ?? id` so the id remains the fallback label.
     */
    title?: string;
    status: 'pending' | 'processing' | 'completed' | 'failed';
    createdDate: string;
    completedDate: string | null;
    generatedTime: string | null;
    error: string | null;
    /**
     * The ORIGINAL workflow json snapshot (v0.4/v1 editor format — the
     * lossless document). The server converts it to the flat API prompt
     * when submitting to a Comfy Cloud pod, so it also doubles as the
     * verbatim copy source for "create a workflow from this generation".
     */
    prompt: Record<string, unknown>;
    result: GenerationResultItem[];
    /**
     * Server-owned orchestration phase (see GenerationPhase) — where the
     * server's run pipeline currently is. Optional so records written by an
     * older server build still parse; render it only when present.
     */
    phase?: GenerationPhase;
    /** True while the server holds a run request it has not finished preparing. */
    runRequested?: boolean;
    /** Pod URL the server spawned or reused for this run, once chosen. */
    podUrl?: string;
    /** ComfyUI prompt id assigned when the server submitted to the pod. */
    promptId?: string;
    /** ISO timestamp when the server started executing the run. */
    startedDate?: string;
};

/**
 * Lightweight summary of a generation entry — what the list endpoint
 * (GET /v1/comfy/workflows/{id}/generate) returns.
 *
* Excludes the heavy `prompt` (full workflow JSON) and `result` payloads
* (image/video data: URLs, often megabytes) so the list loads fast.
* `resultItems` carries the per-result display metadata (no payloads), and
* `resultCount` lets the UI render "N items" — previews stream straight from
* `generationResultUrl()` without fetching the full entry. The full entry
* (prompt, result) is still available with `fetchGeneration` when actually
* needed. (The raw NDJSON event trail is intentionally NOT part of the entry
* — the server stores it in a sidecar .log file.)
 */
export type GenerationSummary = {
    id: string;
    /**
     * User-assigned display title (see GenerationEntry.title). The list
     * endpoint returns the server-persisted value on every poll, so a
     * renamed generation keeps its title; absent → the UI falls back to id.
     */
    title?: string;
    status: 'pending' | 'processing' | 'completed' | 'failed';
    createdDate: string;
    completedDate: string | null;
    generatedTime: string | null;
    error: string | null;
    /** Number of result items (images/videos) in the full entry. */
    resultCount: number;
    /** Per-result display metadata — everything except the heavy url payload. */
    resultItems: GenerationResultMeta[];
    /** Server-owned orchestration phase — rendered verbatim while pending. */
    phase?: GenerationPhase;
    /** True while the server holds a run request it has not finished preparing. */
    runRequested?: boolean;
    /** Pod URL the server spawned or reused for this run, once chosen. */
    podUrl?: string;
    /** ComfyUI prompt id assigned when the server submitted to the pod. */
    promptId?: string;
    /** ISO timestamp when the server started executing the run. */
    startedDate?: string;
};

/**
 * Body of the single run command — POST /workflows/:id/run.
 *
 * The dashboard sends USER INTENT only:
 *   - `prompt` — the live editor document (v0.4/v1 editor format), sent as
 *     a document payload for today's input-feeding/editor runs;
 *   - `sourceGenerationId` — rerun/retry an existing generation (the server
 *     already stores its document, so no prompt is sent);
 *   - `gpu` + `placement: 'new'` — spawn a fresh pod on that GPU;
 *   - `podUrl` + `placement: 'reuse'` — run on a specific existing pod;
 *   - `placement: 'auto'` — let the server pick the least-loaded pod.
 * Optional `name`, `namePrefix`, `profile` and `podUrl` are forwarded as-is
 * when present.
 */
export type WorkflowRunRequest = {
    /** Live editor document to run; omit for a stored/source generation. */
    prompt?: Record<string, unknown>;
    /** Existing generation id for rerun/retry — the server owns its document. */
    sourceGenerationId?: string;
    /**
     * Optional COMPLETE generation name chosen by the caller. Keeps its old
     * semantics (used verbatim as the generation label) and has priority over
     * `namePrefix`.
     */
    name?: string;
    /**
     * Optional naming PREFIX for the server-created generation. The SERVER
     * owns the generation timestamp: it appends the generation-specific
     * `DDHHMMSS` stamp, so the resulting label is `<namePrefix>_DDHHMMSS`.
     * Ignored when an explicit `name` is supplied. The dashboard never
     * generates a timestamp itself — the result viewer only sends the prefix
     * ("Default", or the selected input workflow's name).
     */
    namePrefix?: string;
    /** Optional preference profile resolved server-side. */
    profile?: string;
    /** GPU to spawn a fresh pod on (`placement: 'new'`). */
    gpu?: string;
    /** Explicit existing pod to reuse (`placement: 'reuse'`). */
    podUrl?: string;
    /** Placement intent — the server makes the actual pod decision. */
    placement?: 'auto' | 'new' | 'reuse';
};

// ── API Functions ──────────────────────────────────────────────────────

// Fetch the list of all workflows, optionally filtered by search query.
export async function fetchWorkflows(
    baseUrl: string,
    options?: { query?: string }
): Promise<{ workflows: WorkflowMeta[] }> {
    let url = baseUrl;
    if (options?.query && options.query.trim()) {
        const params = new URLSearchParams({ q: options.query });
        url = `${baseUrl}?${params.toString()}`;
    }
    const response = await fetch(url);
    if (!response.ok) {
        let message = `Failed to list workflows (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch { /* ignore */ }
        throw new Error(message);
    }
    const data = await response.json() as { workflows: WorkflowMeta[] };
    return { workflows: Array.isArray(data.workflows) ? data.workflows : [] };
}

// Fetch a single workflow by ID.
export async function fetchWorkflow(baseUrl: string, id: string): Promise<{ workflow: Workflow }> {
    const url = `${baseUrl}/${encodeURIComponent(id)}`;
    const response = await fetch(url);
    if (!response.ok) {
        let message = `Failed to fetch workflow (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch { /* ignore */ }
        throw new Error(message);
    }
    return (await response.json()) as { workflow: Workflow };
}

// Create (upload) a new workflow.
export async function createWorkflow(
    baseUrl: string,
    body: { name: string; description?: string; raw: Record<string, unknown> }
): Promise<{ workflow: WorkflowMeta }> {
    const response = await fetch(baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    if (!response.ok) {
        let message = `Failed to create workflow (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch { /* ignore */ }
        throw new Error(message);
    }
    return (await response.json()) as { workflow: WorkflowMeta };
}

// Update (patch) an existing workflow.
export async function updateWorkflow(
    baseUrl: string,
    id: string,
    body: { name?: string; description?: string; raw?: Record<string, unknown>; tags?: string[] }
): Promise<{ workflow: Workflow }> {
    const url = `${baseUrl}/${encodeURIComponent(id)}`;
    const response = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    if (!response.ok) {
        let message = `Failed to update workflow (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch { /* ignore */ }
        throw new Error(message);
    }
    return (await response.json()) as { workflow: Workflow };
}

// Delete a workflow.
export async function deleteWorkflow(
    baseUrl: string,
    id: string
): Promise<{ success: boolean; id: string }> {
    const url = `${baseUrl}/${encodeURIComponent(id)}`;
    const response = await fetch(url, { method: 'DELETE' });
    if (!response.ok) {
        let message = `Failed to delete workflow (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch { /* ignore */ }
        throw new Error(message);
    }
    return (await response.json()) as { success: boolean; id: string };
}

// ── Run command (the ONE orchestration call) ─────────────────────────
//
// POST /workflows/:id/run — accepts 202 with the freshly created generation
// entry. The server owns everything after this point: preference
// resolution, pod spawn/reuse (or least-loaded placement for 'auto'),
// prompt submission and generation/log updates. The dashboard only polls
// the server-owned generation/pod state to render progress.
//
// The request carries intent only:
//   { prompt?, sourceGenerationId?, gpu?, podUrl?, placement?, name?, namePrefix?, profile? }
// JSON keys are camelCase (unlike the legacy cloud prompt body). The body is
// forwarded unchanged — `namePrefix` reaches the server as-is and the server
// appends its own generation-specific DDHHMMSS timestamp.
export async function runWorkflow(
    baseUrl: string,
    workflowId: string,
    request: WorkflowRunRequest
): Promise<GenerationEntry> {
    const url = `${baseUrl}/workflows/${encodeURIComponent(workflowId)}/run`;
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request)
    });
    if (!response.ok) {
        let message = `Failed to run workflow (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch { /* ignore */ }
        throw new Error(message);
    }
    const data = (await response.json()) as { generation: GenerationEntry };
    return data.generation;
}

// Fetch all generations for a workflow (lightweight summaries — no prompt or
// result payloads). Use fetchGeneration to load a single generation's full
// data when previewing its outputs.
export async function fetchGenerations(
    baseUrl: string,
    workflowId: string
): Promise<{ generations: GenerationSummary[] }> {
    const url = `${baseUrl}/workflows/${encodeURIComponent(workflowId)}/generate`;
    const response = await fetch(url);
    if (!response.ok) {
        let message = `Failed to fetch generations (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch { /* ignore */ }
        throw new Error(message);
    }
    const data = (await response.json()) as { generations: GenerationSummary[] };
    return { generations: Array.isArray(data.generations) ? data.generations : [] };
}

// Fetch a single generation's full data (prompt, result) by id.
//
// Read helper retained for the viewer's "Fork" action, which copies
// the stored lossless document verbatim into a new workflow. Reruns/retries no
// longer fetch it — they send `sourceGenerationId` to runWorkflow and the
// server resubmits its own stored document.
export async function fetchGeneration(
    baseUrl: string,
    workflowId: string,
    generateId: string
): Promise<{ generation: GenerationEntry }> {
    const url = `${baseUrl}/workflows/${encodeURIComponent(workflowId)}/generate/${encodeURIComponent(generateId)}`;
    const response = await fetch(url);
    if (!response.ok) {
        let message = `Failed to fetch generation (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch { /* ignore */ }
        throw new Error(message);
    }
    return (await response.json()) as { generation: GenerationEntry };
}

// Rename a generation (DISPLAY title only) — PUT .../generate/{generateId}
// with `{ title }`. The server merges the field and returns the updated full
// entry, matching the existing update-generation convention. The stored id,
// result asset paths, delete route and log trail are untouched: only the
// human-facing label changes. Callers must not report success before this
// request resolves; a later list poll re-reads the persisted title.
export async function updateGeneration(
    baseUrl: string,
    workflowId: string,
    generateId: string,
    body: { title: string }
): Promise<{ generation: GenerationEntry }> {
    const url = `${baseUrl}/workflows/${encodeURIComponent(workflowId)}/generate/${encodeURIComponent(generateId)}`;
    const response = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    if (!response.ok) {
        let message = `Failed to update generation (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch { /* ignore */ }
        throw new Error(message);
    }
    return (await response.json()) as { generation: GenerationEntry };
}

/**
 * Response of the per-result tag update — the server echoes which generation
 * result was tagged and the NORMALIZED set it persisted (trimmed, deduped
 * case-insensitively, first spelling/order kept).
 */
export type GenerationResultTagsUpdate = {
    generationId: string;
    resultIndex: number;
    tags: string[];
};

// Replace one result item's tag set — PUT
// .../generate/{generateId}/result/{resultIndex}/tags with exactly `{ tags }`.
//
// The set is replaced WHOLE: `[]` clears the tags. The server trims, dedupes
// case-insensitively (first spelling/order wins), caps the list at 16 tags and
// each tag at 64 characters, and rejects invalid input with `{ error }` —
// callers must surface that message and must not report success before this
// request resolves. Only the tags change: the result asset (id, index, media)
// is untouched, and `resultIndex` addresses the generation's `result` array.
export async function updateGenerationResultTags(
    baseUrl: string,
    workflowId: string,
    generateId: string,
    resultIndex: number,
    tags: string[]
): Promise<GenerationResultTagsUpdate> {
    const url =
        `${baseUrl}/workflows/${encodeURIComponent(workflowId)}/generate/${encodeURIComponent(generateId)}` +
        `/result/${resultIndex}/tags`;
    const response = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tags })
    });
    if (!response.ok) {
        let message = `Failed to update result tags (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch { /* ignore */ }
        throw new Error(message);
    }
    return (await response.json()) as GenerationResultTagsUpdate;
}

// Build the URL that serves a single generation result (image/video/audio)
// with its real Content-Type. Point <img src> / <video src> / <audio src>
// straight at it — no need to fetch the full generation entry and convert
// base64 data: URLs into blob URLs. File-backed results are 302-redirected
// to the server's static media mount (which streams them off disk with
// range support, so <video> playback + seeking works, including on Safari);
// the browser follows that redirect transparently.
export function generationResultUrl(
    baseUrl: string,
    workflowId: string,
    generateId: string,
    index: number
): string {
    return `${baseUrl}/workflows/${encodeURIComponent(workflowId)}/generate/${encodeURIComponent(generateId)}/result/${index}`;
}

// ── Global result assets ───────────────────────────────────────────────
//
// The Gallery page and the Data URI asset picker both list generated result
// items through GET <baseUrl>/results. Each entry carries its owning workflow
// and generation identities plus display metadata; `result.url` is a
// root-relative serving path and MUST NOT be stored in a widget or naively
// joined onto a baseUrl that already ends in `/v1/comfy`. Media streams are
// addressed with generationResultUrl(baseUrl, workflowId, generationId,
// resultIndex) instead.

export type ResultAssetType = GenerationResultItem['type'];

/** One generated result asset returned by GET <baseUrl>/results. */
export type ResultAsset = {
    workflowId: string;
    generationId: string;
    resultIndex: number;
    title?: string;
    createdDate: string;
    result: {
        type: ResultAssetType;
        /** Root-relative serving path — display metadata only, never archived in a widget. */
        url: string;
        mimeType: string;
        size: number;
        nodeId: string;
        tags: string[];
    };
};

export type ResultAssetListOptions = {
    /** Tags are AND-combined server-side; joined with commas in the query string. */
    tags?: string[];
    /** Free-text query; case-insensitive server-side. */
    q?: string;
    /** Restrict to one media kind (the Data URI picker sends 'image'). */
    type?: ResultAssetType;
    /** Page size (server default 100, max 200). */
    limit?: number;
    /** Page offset (server default 0). */
    offset?: number;
    /** Optional abort signal for callers superseding an in-flight search. */
    signal?: AbortSignal;
};

export type ResultAssetListResponse = {
    results: ResultAsset[];
    /** Filtered total before pagination. */
    total: number;
    limit: number;
    offset: number;
};

// List generated result assets (optionally filtered). Missing filters request
// the unfiltered collection and produce the bare `<baseUrl>/results` URL; all
// supplied criteria are encoded through URLSearchParams. Errors surface the
// server's structured `{ error }` message, fall back to the HTTP status for
// non-JSON error bodies, and turn an unreadable success body into a readable
// error instead of an uncaught SyntaxError.
export async function listResultAssets(
    baseUrl: string,
    options: ResultAssetListOptions = {}
): Promise<ResultAssetListResponse> {
    const params = new URLSearchParams();
    const tags = (options.tags ?? []).map((tag) => tag.trim()).filter((tag) => tag.length > 0);
    if (tags.length > 0) params.set('tags', tags.join(','));
    const query = options.q?.trim();
    if (query) params.set('q', query);
    if (options.type) params.set('type', options.type);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset !== undefined) params.set('offset', String(options.offset));

    const queryString = params.toString();
    const url = queryString.length > 0 ? `${baseUrl}/results?${queryString}` : `${baseUrl}/results`;
    const response =
        options.signal !== undefined ? await fetch(url, { signal: options.signal }) : await fetch(url);
    if (!response.ok) {
        let message = `Failed to list result assets (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (typeof data?.error === 'string' && data.error.length > 0) {
                message = data.error;
            }
        } catch {
            // Non-JSON error body (proxy/HTML/text) — keep the status fallback.
        }
        throw new Error(message);
    }

    let data: unknown;
    try {
        data = await response.json();
    } catch {
        throw new Error(
            `Failed to list result assets: server returned invalid JSON (HTTP ${response.status})`
        );
    }
    if (data === null || typeof data !== 'object') {
        throw new Error('Failed to list result assets: invalid response shape');
    }
    const payload = data as Partial<ResultAssetListResponse>;
    const results = Array.isArray(payload.results) ? payload.results : [];
    return {
        results,
        total: typeof payload.total === 'number' ? payload.total : results.length,
        limit:
            typeof payload.limit === 'number'
                ? payload.limit
                : typeof options.limit === 'number'
                  ? options.limit
                  : results.length,
        offset: typeof payload.offset === 'number' ? payload.offset : (options.offset ?? 0)
    };
}

// Fetch a generation's .log event trail — the timestamped line-per-event
// record the server writes next to the generation json while it processes
// the run. Failed runs surface their terminal error here; generations
// without a .log file get a trail synthesized from their json (status +
// error), so a log always comes back. Opened from a failed generation on
// the OUTPUT tab for debugging.
export async function fetchGenerationLog(
    baseUrl: string,
    workflowId: string,
    generateId: string
): Promise<{ log: string }> {
    const url = `${baseUrl}/workflows/${encodeURIComponent(workflowId)}/generate/${encodeURIComponent(generateId)}/log`;
    const response = await fetch(url);
    if (!response.ok) {
        let message = `Failed to fetch generation log (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch { /* ignore */ }
        throw new Error(message);
    }
    const data = (await response.json()) as { log?: unknown };
    return { log: typeof data.log === 'string' ? data.log : '' };
}

// Delete a generation snapshot (json + its sibling .log event trail).
// Deleting a still-processing generation does not cancel its pod run —
// the server's background orchestrator simply stops updating the file.
export async function deleteGeneration(
    baseUrl: string,
    workflowId: string,
    generateId: string
): Promise<{ success: boolean; id: string }> {
    const url = `${baseUrl}/workflows/${encodeURIComponent(workflowId)}/generate/${encodeURIComponent(generateId)}`;
    const response = await fetch(url, { method: 'DELETE' });
    if (!response.ok) {
        let message = `Failed to delete generation (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch { /* ignore */ }
        throw new Error(message);
    }
    return (await response.json()) as { success: boolean; id: string };
}
