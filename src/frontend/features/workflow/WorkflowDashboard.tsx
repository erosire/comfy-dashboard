// WorkflowDashboard — Beam cloud workflow runner.
//
// Two-panel layout:
//   Left sidebar: saved workflows list (from store) with search
//   Right content: workflow editor (drop, edit, submit)
//
// Integrates with DashboardStore for CRUD operations on workflows.
// Runs are SERVER-OWNED: every control sends one intent command
// (POST /workflows/:id/run via usePods) and the UI renders the polled
// generation phase/status + server pod list. No client-side preference
// resolution, spawning, submission or placement lives here.
//
// Originally CloudTab.tsx — split into the components/ folder (standalone
// UI pieces) and components/utils/ (hooks & logic); everything is barreled
// upwards through ./components and imported here.

import React from 'react';
import { useStateHook } from '@presource/react';
import type { WorkflowMeta } from '../../api';
import { fetchWorkflow as fetchWorkflowApi, generationResultUrl } from '../../api';
import { formatBuildStamp, formatComfyDashboardUiLabel } from '../../build-label';
import { ComfyDashboard } from '../../components';
import { resolveBaseUrl } from '../../config';
import { useDashboardStore } from '../../context';
import { GalleryPage, type GalleryViewerActions } from '../gallery';
import {
    DashboardHeaderControls,
    DeleteWorkflowDialog,
    FooterActions,
    GalleryFooterActions,
    GenerationErrorDialog,
    GenerationLogDialog,
    GenerationSettingsDialog,
    GpuSelectDialog,
    PreferencesDialog,
    RenameGenerationDialog,
    RenameWorkflowDialog,
    ResultViewer,
    WorkflowEditorContent,
    WorkflowSidebar,
    buildWorkflowWithInputs,
    fetchMediaAsDataUri,
    useDebouncedSearch,
    useGenerationLog,
    useGenerationsPolling,
    useMediaQuery,
    usePods,
    useResultViewer,
    useWorkflowActions,
    useWorkflowEditor,
    getViewerInputTargetId,
    setViewerInputTargetId as rememberViewerInputTargetId,
    type GenerationSettingsSave,
    type GenerationSnapshot,
    type OutputViewMode,
    type PodEntry,
    type RunIntent,
    type ViewerAssetTarget
} from './components';

// Header app-name fallback: the deployed build's date stamp
// ("Comfy Dashboard 12.11.143022"), not the package version. The build
// timestamp is injected by vite.config.ts / vitest.config.ts; formatting
// happens here so the stamp renders in the VIEWER's local timezone. A host
// that does not define the constant gets the bare app name.
const APP_TITLE =
    typeof __APP_BUILD_TIMESTAMP__ === 'number'
        ? formatComfyDashboardUiLabel(formatBuildStamp(new Date(__APP_BUILD_TIMESTAMP__)))
        : 'Comfy Dashboard';

export type WorkflowDashboardProps = {
    baseUrl?: string;
};

// GPU picker target discriminates footer/editor runs, viewer (Preview or
// Gallery) asset runs and failed-generation retries. Viewer targets capture
// the full source asset identity when the dialog opens, never reading a
// potentially navigated current viewer entry after awaiting selection.
type GpuPickerTarget =
    | { kind: 'footer' }
    | { kind: 'viewer'; target: ViewerAssetTarget }
    | { kind: 'generation-log'; generationId: string; workflowId: string };

export const WorkflowDashboard: React.FC<WorkflowDashboardProps> = React.memo(
    // Default mirrors the store's host-aware resolution (frontend/config.ts):
    // localhost pages use the localhost domain, everything else the LAN IP.
    ({ baseUrl = resolveBaseUrl() }) => {
        const {
            store,
            createWorkflow,
            updateWorkflow,
            deleteWorkflow,
            cloneWorkflow,
            selectWorkflow,
            searchWorkflows,
            refreshGenerations,
            fetchGeneration,
            updateGeneration,
            updateGenerationResultTags,
            deleteGeneration
        } = useDashboardStore();

        // ── Editor state (node tree, raw json, prompt fields, tabs) ──

        const editingWorkflowId = store.selectedId;
        const editor = useWorkflowEditor({
            selectedWorkflow: store.selectedWorkflow,
            editingWorkflowId,
            createWorkflow,
            updateWorkflow,
            selectWorkflow
        });
        // Determine if we're editing a saved workflow (loaded from sidebar)
        const isEditingSaved = editingWorkflowId !== null && editor.rawJson !== null;

        // ── Pods / runs (server-owned orchestration) ──────────────────
        // Every control sends ONE intent payload to POST /:id/run and then
        // refreshes the server-owned pod + generation snapshots. Preferences,
        // spawning, submission and placement are NOT resolved here.

        const { pods, availableGpus, handleGenerate, handlePodGenerate, handleAutoGenerate } = usePods({
            baseUrl,
            nodes: editor.nodes,
            editingWorkflowId,
            generations: store.generations,
            // Every editor-driven run sends this lossless document as the
            // prompt payload; the server resolves preferences + converts it.
            // Runs use the RUN serializer, not the Save/Clone one: it executes
            // "Control After Generate" (randomize/increment/decrement) on the
            // editor tree first, so the pod gets the advanced seed — see
            // @presource/comfy seed-control.ts and editor.serializeRunRaw.
            getCurrentRaw: editor.serializeRunRaw,
            // Immediate post-202 refresh so the accepted generation appears
            // before the next poll tick.
            refreshGenerations
        });

        // The failed-generation dialog and its retry controls share the same
        // log target, workflow id, and close behavior as the OUTPUT pane. Keep
        // this hook near the pod handlers so retry callbacks can use its
        // server-selected generation id without duplicating dialog state.
        const generationLog = useGenerationLog({
            baseUrl: store.config.baseUrl,
            workflowId: editingWorkflowId
        });

        // ── Result viewer (image/video modal) ─────────────────────────

        const viewer = useResultViewer({
            selectedId: store.selectedId,
            generations: store.generations,
            baseUrl: store.config.baseUrl
        });

        // ── Top-level page + Gallery presentation state ──────────────
        // The dashboard has no router: local page state flips between the
        // workflow editor and the Gallery asset browser. Gallery's list/thumbs
        // view is INDEPENDENT of the Workflows OUTPUT view state and starts
        // on list for the session.
        const [activePage, setActivePage] = React.useState<'workflows' | 'gallery'>('workflows');
        const openGallery = React.useCallback(() => setActivePage('gallery'), []);
        const openWorkflows = React.useCallback(() => setActivePage('workflows'), []);
        const [galleryView, setGalleryView] = React.useState<OutputViewMode>('list');

        // ── Viewer rerun / create-workflow actions ────────────────────
        // Reruns no longer upload a fetched prompt: the viewer sends the
        // viewed generation's id and the server resubmits its stored document.
        // The full entry is fetched on demand ONLY for "Fork", which
        // copies that stored document verbatim into a new workflow; the copy
        // is cached per workflow/generation pair.

        const viewerSnapshotCacheRef = React.useRef<Map<string, GenerationSnapshot>>(new Map());
        const [viewerActionBusy, setViewerActionBusy] = React.useState(false);
        // Synchronous busy guard: two clicks in the same frame must not start
        // two target actions before React commits the disabled state.
        const viewerActionBusyRef = React.useRef(false);
        const setViewerBusy = React.useCallback((busy: boolean) => {
            viewerActionBusyRef.current = busy;
            setViewerActionBusy(busy);
        }, []);
        // The picker target distinguishes editor generation, viewer rerun, and
        // failed-generation retry while reusing one GPU selection dialog.
        const [gpuPickerTarget, setGpuPickerTarget] = React.useState<GpuPickerTarget | null>(null);

        // Cached snapshots belong to the currently loaded workflow.
        React.useEffect(() => {
            viewerSnapshotCacheRef.current.clear();
        }, [editingWorkflowId]);

        const getGenerationSnapshot = React.useCallback(
            async (workflowId: string, generationId: string): Promise<GenerationSnapshot | null> => {
                // The cache is scoped to one workflow at a time (cleared when
                // editingWorkflowId changes below), but the key still includes
                // the workflow id so an explicit target can never read another
                // workflow's snapshot.
                const cacheKey = `${workflowId}:${generationId}`;
                const cached = viewerSnapshotCacheRef.current.get(cacheKey);
                if (cached) return cached;
                const full = await fetchGeneration(workflowId, generationId);
                // The stored prompt IS the original workflow json — a lossless
                // document copied byte-for-byte by "Fork" and applied to the
                // editor state by the generation-settings "Restore". Reruns do
                // NOT read it; they send sourceGenerationId to the server.
                const snapshot: GenerationSnapshot = full.prompt;
                viewerSnapshotCacheRef.current.set(cacheKey, snapshot);
                return snapshot;
            },
            [fetchGeneration]
        );

        // ── Viewer Input-target selection ────────────────────────────
        // Workflows that declare Input markings (extra.inputFields —
        // surfaced by the list endpoint as meta.inputFields) populate the
        // preview dropdown. The dropdown only ARMS a target: nothing
        // fires until New / #N / Auto is pressed, the target workflow is
        // never modified or navigated to, and the resulting generation is
        // saved on the workflow being viewed.

        const inputTargets = React.useMemo(
            () =>
                store.workflows
                    .filter((w) => (w.inputFields?.length ?? 0) > 0)
                    .map((w) => ({ id: w.id, name: w.name })),
            [store.workflows]
        );

        // Selected dropdown target — null means "Default" (rerun the viewed
        // generation). The module-level session memory keeps this choice when
        // another gallery is opened or this viewer remounts; it still resets
        // naturally on a full browser refresh.
        const viewerInputTarget = useStateHook<string | null>(getViewerInputTargetId());
        const viewerInputTargetId = viewerInputTarget();
        const setViewerInputTargetId = React.useCallback((targetId: string | null) => {
            viewerInputTarget(targetId);
            rememberViewerInputTargetId(targetId);
        }, [viewerInputTarget]);

        // Build the fed snapshot for an armed Input target: an in-memory
        // COPY of the selected workflow's document with the viewed image's
        // base64 data stream written into its marked Input fields (Data
        // URI / Universal Data Input widgets). The target workflow itself
        // is never modified, saved, or navigated to. Returns the injected
        // document plus the target's display name (for forking/naming).
        // Input-field injection stays client-side for now; the resulting
        // document is sent as the run's `prompt` payload.
        const buildViewerInputSnapshot = React.useCallback(
            async (
                assetTarget: ViewerAssetTarget,
                targetWorkflowId: string
            ): Promise<{ snapshot: GenerationSnapshot; name: string }> => {
                // Target-neutral: the viewed image's bytes are addressed by
                // the captured asset's OWN workflow/generation/result index.
                if (assetTarget.type !== 'image') {
                    throw new Error('Only image results can feed workflow Inputs.');
                }
                const mediaUrl = generationResultUrl(
                    store.config.baseUrl,
                    assetTarget.workflowId,
                    assetTarget.generationId,
                    assetTarget.resultIndex
                );
                // The image's bytes as a base64 data stream — what a
                // Universal Data Input (data_uri) widget consumes.
                const dataUri = await fetchMediaAsDataUri(mediaUrl, assetTarget.mimeType || 'image/png');
                const { workflow: targetWorkflow } = await fetchWorkflowApi(
                    `${store.config.baseUrl}/workflows`,
                    targetWorkflowId
                );
                const injected = buildWorkflowWithInputs(targetWorkflow.raw, dataUri);
                if (!injected) {
                    throw new Error(
                        `Workflow "${targetWorkflow.name}" has no usable Input fields — ` +
                            'mark a Data URI (Universal Data Input) field as Input in its PROMPT tab first.'
                    );
                }
                return { snapshot: injected, name: targetWorkflow.name };
            },
            [store.config.baseUrl]
        );

        // Shared spine for viewer rerun buttons (Preview + Gallery). The
        // caller passes the asset target captured synchronously at click time.
        // "Default" sends the viewed generation's id — the server owns its
        // stored document, so no prompt is uploaded. With an Input target
        // armed, the fed in-memory copy of that workflow is sent as the run's
        // `prompt` document. Either way the generation is recorded under the
        // VIEWED ASSET'S source workflow (explicit target workflow id, even if
        // the editor has another workflow selected) and carries a `namePrefix`:
        // "Default" for Default, the SELECTED target workflow's name when armed.
        const runTargetIntent = React.useCallback(
            async (
                assetTarget: ViewerAssetTarget,
                run: (intent: RunIntent) => void | Promise<void>
            ) => {
                if (viewerActionBusyRef.current) return;
                setViewerBusy(true);
                // Capture the dropdown selection before awaiting bytes/fetches.
                const inputTargetId = viewerInputTargetId;
                try {
                    if (inputTargetId) {
                        const { snapshot, name } = await buildViewerInputSnapshot(
                            assetTarget,
                            inputTargetId
                        );
                        await run({ prompt: snapshot, namePrefix: name });
                    } else {
                        await run({ sourceGenerationId: assetTarget.generationId, namePrefix: 'Default' });
                    }
                } catch (err: any) {
                    alert(`Failed to regenerate: ${err.message ?? String(err)}`);
                } finally {
                    setViewerBusy(false);
                }
            },
            [viewerInputTargetId, buildViewerInputSnapshot, setViewerBusy]
        );

        // A failed generation's plus button opens the existing GPU picker, but
        // selection is tagged so the chosen GPU runs the failed generation by
        // id instead of the current editor contents or a viewer generation.
        const handleGenerationLogGenerate = React.useCallback(() => {
            const generationId = generationLog.logTarget;
            if (!generationId || !editingWorkflowId) return;
            setGpuPickerTarget({ kind: 'generation-log', generationId, workflowId: editingWorkflowId });
        }, [generationLog.logTarget, editingWorkflowId]);

        // Existing pod buttons retry the failed generation directly: the run
        // command sends its id (sourceGenerationId) + this pod, and the server
        // resubmits the stored document.
        const handleGenerationLogPodGenerate = React.useCallback(
            (pod: PodEntry) => {
                const generationId = generationLog.logTarget;
                if (!generationId) return;
                void handlePodGenerate(pod, { sourceGenerationId: generationId });
            },
            [generationLog.logTarget, handlePodGenerate]
        );

        // ── GPU selection dialog state ──────────────────────────────
        // Footer "New" and viewer "New" both open this picker; the chosen
        // GPU is forwarded to usePods.handleGenerate as placement 'new'.
        const handleGpuSelected = React.useCallback(
            (gpu: string) => {
                const pickerTarget = gpuPickerTarget;
                if (!pickerTarget) return;
                if (pickerTarget.kind === 'footer') {
                    // Fire and forget — the server lists the pod when spawned.
                    void handleGenerate(gpu);
                } else if (pickerTarget.kind === 'viewer') {
                    // Run against the full asset target CAPTURED when the
                    // picker opened — never the currently navigated viewer item.
                    const assetTarget = pickerTarget.target;
                    void runTargetIntent(assetTarget, (intent) =>
                        handleGenerate(gpu, intent, assetTarget.workflowId)
                    );
                } else {
                    // Retry the failed generation by id on a fresh GPU pod.
                    void handleGenerate(
                        gpu,
                        { sourceGenerationId: pickerTarget.generationId },
                        pickerTarget.workflowId
                    );
                }
                setGpuPickerTarget(null);
            },
            [gpuPickerTarget, handleGenerate, runTargetIntent]
        );

        // Target-neutral Preview asset identity for the current viewer entry.
        // Uses the entry's own snapshot workflow id (never blindly the editor's
        // current selection) and fallback only for legacy entries.
        const getCurrentViewerTarget = React.useCallback((): ViewerAssetTarget | null => {
            const current = viewer.viewerCurrent;
            if (!current) return null;
            const workflowId = current.workflowId ?? editingWorkflowId;
            if (!workflowId) return null;
            return {
                workflowId,
                generationId: current.generationId,
                resultIndex: current.resultIndex,
                type: current.type,
                mimeType: current.mimeType
            };
        }, [viewer.viewerCurrent, editingWorkflowId]);

        // Shared Fork spine for Preview and Gallery. Captures target/input
        // selection synchronously; on success closes via caller-provided
        // onCreated, returns to Workflows editor and selects the new workflow.
        const forkTargetWorkflow = React.useCallback(
            async (assetTarget: ViewerAssetTarget, onCreated: () => void): Promise<boolean> => {
                if (viewerActionBusyRef.current) return false;
                setViewerBusy(true);
                const inputTargetId = viewerInputTargetId;
                try {
                    let snapshot: GenerationSnapshot | null;
                    let name: string;
                    let description: string;
                    if (inputTargetId) {
                        // Fork the SELECTED target workflow with the viewed
                        // image fed into its Input fields — the fed copy
                        // becomes the new workflow (target stays untouched).
                        const fed = await buildViewerInputSnapshot(assetTarget, inputTargetId);
                        snapshot = fed.snapshot;
                        name = `${fed.name} (Fork)`;
                        description =
                            `Fork of workflow "${fed.name}" with the image of generation "${assetTarget.generationId}" ` +
                            'fed into its Input fields.';
                    } else {
                        // Copy the stored original workflow json VERBATIM from
                        // the ASSET'S source workflow — no parse/serialize.
                        snapshot = await getGenerationSnapshot(
                            assetTarget.workflowId,
                            assetTarget.generationId
                        );
                        if (!snapshot) return false;
                        name = assetTarget.generationId;
                        const sourceWorkflowMeta = store.workflows.find(
                            (workflow) => workflow.id === assetTarget.workflowId
                        );
                        const sourceWorkflowName =
                            sourceWorkflowMeta?.name ??
                            (store.selectedWorkflow?.id === assetTarget.workflowId
                                ? store.selectedWorkflow.name
                                : undefined);
                        description = sourceWorkflowName
                            ? `Forked from generation "${assetTarget.generationId}" of workflow "${sourceWorkflowName}".`
                            : `Forked from generation "${assetTarget.generationId}".`;
                    }
                    const created = await createWorkflow({ name, description, raw: snapshot });
                    // Close the viewer first (matches Preview's existing flow),
                    // return to the Workflows editor and load the new workflow.
                    onCreated();
                    setActivePage('workflows');
                    await selectWorkflow(created.id);
                    return true;
                } catch (err: any) {
                    alert(`Failed to fork workflow: ${err.message ?? String(err)}`);
                    return false;
                } finally {
                    setViewerBusy(false);
                }
            },
            [
                viewerInputTargetId,
                buildViewerInputSnapshot,
                getGenerationSnapshot,
                store.workflows,
                store.selectedWorkflow,
                createWorkflow,
                selectWorkflow,
                setViewerBusy
            ]
        );

        const handleViewerGenerate = React.useCallback(() => {
            // Viewer "New" captures the full source target when opening the
            // GPU picker so navigation while the dialog is open can't drift.
            const target = getCurrentViewerTarget();
            if (!target) return;
            setGpuPickerTarget({ kind: 'viewer', target });
        }, [getCurrentViewerTarget]);

        const handleViewerPodGenerate = React.useCallback(
            (pod: PodEntry) => {
                const target = getCurrentViewerTarget();
                if (!target) return;
                // Fire and forget — the server-owned queue reports state.
                void runTargetIntent(target, (intent) =>
                    handlePodGenerate(pod, intent, target.workflowId)
                );
            },
            [getCurrentViewerTarget, runTargetIntent, handlePodGenerate]
        );

        const handleViewerAutoGenerate = React.useCallback(() => {
            const target = getCurrentViewerTarget();
            if (!target) return;
            // Fire and forget — the SERVER picks the least-loaded pod.
            void runTargetIntent(target, (intent) =>
                handleAutoGenerate(intent, target.workflowId)
            );
        }, [getCurrentViewerTarget, runTargetIntent, handleAutoGenerate]);

        const handleViewerForkWorkflow = React.useCallback(async () => {
            const target = getCurrentViewerTarget();
            if (!target) return;
            await forkTargetWorkflow(target, viewer.closeViewer);
        }, [getCurrentViewerTarget, forkTargetWorkflow, viewer.closeViewer]);

        // ── OUTPUT tab view mode (list vs thumbnail masonry grid) ──────

        const [outputView, setOutputView] = React.useState<OutputViewMode>('list');

        // Streams a result item's raw bytes — the thumbnail grid points
        // its <img>/<video> straight at the generation result endpoint.
        const getResultMediaUrl = React.useCallback(
            (generationId: string, resultIndex: number) =>
                generationResultUrl(store.config.baseUrl, editingWorkflowId ?? '', generationId, resultIndex),
            [store.config.baseUrl, editingWorkflowId]
        );

        // ── Workflow actions (clone / rename / delete / generation delete) ──

        const actions = useWorkflowActions({
            editingWorkflowId,
            selectedWorkflow: store.selectedWorkflow,
            cloneWorkflow,
            // Clone snapshots the page as-is — unsaved widget edits and
            // PROMPT field selection included.
            getCurrentRaw: editor.serializeCurrentRaw,
            deleteWorkflow,
            deleteGeneration,
            updateGeneration,
            updateWorkflow,
            selectWorkflow,
            resetEditor: editor.resetEditor
        });

        // ── OUTPUT-tab generation dialogs (settings / error) ──────────
        //
        // Both dialogs read the CURRENT summary from store state by id: a
        // poll updates their props while open, and a deleted target simply
        // stops rendering. Failed row/card/name clicks come from
        // GenerationsPane as openGenerationError (never rename).

        const [generationSettingsTarget, setGenerationSettingsTarget] = React.useState<string | null>(null);
        const generationSettings = generationSettingsTarget
            ? (store.generations.find((generation) => generation.id === generationSettingsTarget) ?? null)
            : null;
        const openGenerationSettings = React.useCallback((generationId: string) => {
            setGenerationSettingsTarget(generationId);
        }, []);
        const closeGenerationSettings = React.useCallback(() => setGenerationSettingsTarget(null), []);

        // Apply the title first, then each changed image-result tag set, in
        // order and awaiting every request. Each store call mirrors its own
        // successful server response into state before the next one runs; a
        // later failure therefore leaves earlier successes visible and
        // rethrows so GenerationSettingsDialog stays open with the message.
        const saveGenerationSettings = React.useCallback(
            async (changes: GenerationSettingsSave) => {
                if (!editingWorkflowId || !generationSettingsTarget) return;
                if (changes.title !== undefined) {
                    await updateGeneration(editingWorkflowId, generationSettingsTarget, changes.title);
                }
                for (const tagChange of changes.tags) {
                    await updateGenerationResultTags(
                        editingWorkflowId,
                        generationSettingsTarget,
                        tagChange.resultIndex,
                        tagChange.tags
                    );
                }
            },
            [editingWorkflowId, generationSettingsTarget, updateGeneration, updateGenerationResultTags]
        );

        // Restore: apply the settings target generation's stored snapshot to
        // the EDITOR state (the same lossless source Fork copies, but applied
        // in place and never written to the backend). Both identities are
        // captured BEFORE the fetch resolves; the editor hook refuses to apply
        // the snapshot if another workflow is selected by then. Persistence
        // stays with the workflow editor's own Save — this flow performs no
        // createWorkflow/updateWorkflow call. A throw reaches the dialog,
        // which stays open with the restore error.
        const restoreGenerationSettings = React.useCallback(async () => {
            const targetWorkflowId = editingWorkflowId;
            const targetGenerationId = generationSettingsTarget;
            if (!targetWorkflowId || !targetGenerationId) {
                throw new Error('No workflow or generation selected to restore.');
            }
            const snapshot = await getGenerationSnapshot(targetWorkflowId, targetGenerationId);
            if (!snapshot) {
                throw new Error('The generation has no stored workflow document to restore.');
            }
            // UI-only: no await — the hook parses/reconciles into local state.
            editor.handleRestoreFromSnapshot(targetWorkflowId, snapshot);
        }, [
            editingWorkflowId,
            generationSettingsTarget,
            getGenerationSnapshot,
            editor.handleRestoreFromSnapshot
        ]);

        const [generationErrorTarget, setGenerationErrorTarget] = React.useState<string | null>(null);
        const generationError = generationErrorTarget
            ? (store.generations.find((generation) => generation.id === generationErrorTarget) ?? null)
            : null;
        const openGenerationError = React.useCallback((generationId: string) => {
            setGenerationErrorTarget(generationId);
        }, []);
        const closeGenerationError = React.useCallback(() => setGenerationErrorTarget(null), []);

        // "View log" in the error dialog: close it and hand the id to the
        // EXISTING log dialog, keeping Copy + retry/pod controls intact.
        const viewGenerationErrorLog = React.useCallback(() => {
            const generationId = generationErrorTarget;
            setGenerationErrorTarget(null);
            if (generationId) void generationLog.openGenerationLog(generationId);
        }, [generationErrorTarget, generationLog.openGenerationLog]);

        // Viewer's Delete: quick-delete — the generation is removed
        // immediately (no confirmation dialog). Capture the exact source
        // target (workflow + generation) synchronously before awaiting; the
        // viewer snapshot was captured at open, so the accepted delete drops
        // that generation and advances/closes the viewer.
        const handleViewerDeleteGeneration = React.useCallback(
            async (generationId: string) => {
                if (viewerActionBusyRef.current) return;
                const current = viewer.viewerCurrent;
                if (!current || current.generationId !== generationId) return;
                const workflowId = current.workflowId ?? editingWorkflowId;
                if (!workflowId) return;
                const target: ViewerAssetTarget = {
                    workflowId,
                    generationId: current.generationId,
                    resultIndex: current.resultIndex,
                    type: current.type,
                    mimeType: current.mimeType
                };
                setViewerBusy(true);
                try {
                    const deleted = await actions.handleDeleteGeneration(
                        target.generationId,
                        target.workflowId
                    );
                    if (deleted) viewer.removeGeneration(target.generationId);
                } finally {
                    setViewerBusy(false);
                }
            },
            [
                viewer.viewerCurrent,
                viewer.removeGeneration,
                editingWorkflowId,
                actions.handleDeleteGeneration,
                setViewerBusy
            ]
        );

        // Gallery viewer action bundle — same target-neutral handlers wired to
        // the Gallery ResultViewer. Delete resolves through the store-safe
        // target path (an asset from workflow B never mutates workflow A's
        // OUTPUT list); run/fork capture the exact passed target.
        const galleryViewerActions = React.useMemo<GalleryViewerActions>(
            () => ({
                actionBusy: viewerActionBusy,
                // Synchronous busy getter for same-frame Gallery viewer clicks.
                isActionBusy: () => viewerActionBusyRef.current,
                pods,
                inputTargets,
                inputTargetId: viewerInputTargetId,
                onInputTargetChange: setViewerInputTargetId,
                onGenerate: (target) => setGpuPickerTarget({ kind: 'viewer', target }),
                onPodGenerate: (target, pod) => {
                    void runTargetIntent(target, (intent) =>
                        handlePodGenerate(pod, intent, target.workflowId)
                    );
                },
                onAutoGenerate: (target) => {
                    void runTargetIntent(target, (intent) =>
                        handleAutoGenerate(intent, target.workflowId)
                    );
                },
                onForkWorkflow: (target, onCreated) => forkTargetWorkflow(target, onCreated),
                onDeleteGeneration: (target) =>
                    actions.handleDeleteGeneration(target.generationId, target.workflowId)
            }),
            [
                viewerActionBusy,
                pods,
                inputTargets,
                viewerInputTargetId,
                setViewerInputTargetId,
                runTargetIntent,
                handlePodGenerate,
                handleAutoGenerate,
                forkTargetWorkflow,
                actions.handleDeleteGeneration
            ]
        );

        // ── Sidebar & search ──────────────────────────────────────────

        // Mobile breakpoint — matches ComfyDashboard's (max-width: 767px).
        // Drives all JS-side responsive behavior (viewer chrome, editor padding).
        const isMobile = useMediaQuery('(max-width: 767px)');

        const [sidebarOpen, setSidebarOpen] = React.useState(() => {
            if (typeof window !== 'undefined' && window.matchMedia) {
                return window.matchMedia('(min-width: 768px)').matches;
            }
            return true;
        });
        const toggleSidebar = React.useCallback(() => setSidebarOpen((prev) => !prev), []);

        // Preferences are kept as a modal session so opening the person icon
        // always reloads the selected runtime profile from the API.
        const [preferencesOpen, setPreferencesOpen] = React.useState(false);
        const openPreferences = React.useCallback(() => setPreferencesOpen(true), []);
        const closePreferences = React.useCallback(() => setPreferencesOpen(false), []);

        const { searchText, handleSearchChange } = useDebouncedSearch(store.searchQuery, searchWorkflows);

        // Poll generations for the selected workflow
        useGenerationsPolling(editingWorkflowId, refreshGenerations);

        // ── Load a saved workflow from sidebar ───────────────────────────
        // selectWorkflow loads the full workflow into store.selectedWorkflow;
        // the editor hook parses its raw JSON into nodes.

        const handleLoadWorkflow = React.useCallback(
            (wf: WorkflowMeta) => {
                // Selecting a workflow always returns to the Workflows page.
                setActivePage('workflows');
                selectWorkflow(wf.id);
            },
            [selectWorkflow]
        );

        // ── Layout ───────────────────────────────────────────────────────

        return (
            <>
                <ComfyDashboard
                    sidebarOpen={sidebarOpen}
                    onOverlayClick={toggleSidebar}
                    headerControls={
                        <DashboardHeaderControls
                            onToggleSidebar={toggleSidebar}
                            // App-name fallback carries the build's date stamp
                            // so the visible header always identifies the
                            // deployed artifact (e.g. "Comfy Dashboard
                            // 12.11.143022"); a selected saved workflow's name
                            // still replaces it verbatim. The timestamp is the
                            // compile-time __APP_BUILD_TIMESTAMP__ constant
                            // injected by vite.config.ts `define` (declared
                            // ambient in src/vite-env.d.ts).
                            title={
                                activePage === 'gallery'
                                    ? 'Gallery'
                                    : isEditingSaved && store.selectedWorkflow
                                      ? store.selectedWorkflow.name
                                      : APP_TITLE
                            }
                            titleClickable={activePage !== 'gallery' && isEditingSaved}
                            onTitleClick={actions.openRename}
                            loadWarning={store.loadWarning}
                            onPreferencesClick={openPreferences}
                        />
                    }
                    sidebar={
                        <WorkflowSidebar
                            workflows={store.workflows}
                            selectedId={editingWorkflowId}
                            searchText={searchText}
                            onSearchChange={handleSearchChange}
                            onSelect={handleLoadWorkflow}
                            activePage={activePage}
                            onOpenGallery={openGallery}
                            onOpenWorkflows={openWorkflows}
                        />
                    }
                    content={
                        activePage === 'gallery' ? (
                            <GalleryPage
                                baseUrl={store.config.baseUrl}
                                workflows={store.workflows}
                                view={galleryView}
                                viewerActions={galleryViewerActions}
                            />
                        ) : (
                            <WorkflowEditorContent
                                nodes={editor.nodes}
                                dragOver={editor.dragOver}
                                onDrop={editor.handleDrop}
                                onDragOver={editor.handleDragOver}
                                onDragLeave={editor.handleDragLeave}
                                isEditingSaved={isEditingSaved}
                                selectedWorkflowName={store.selectedWorkflow?.name}
                                workflowId={editingWorkflowId ?? undefined}
                                historyBaseUrl={baseUrl}
                                isMobile={isMobile}
                                contentTab={editor.contentTab}
                                onSelectTab={editor.setContentTab}
                                promptFields={editor.promptFields}
                                promptEntries={editor.promptEntries}
                                promptFieldLabels={editor.promptFieldLabels}
                                inputFields={editor.inputFields}
                                updateNodeWidget={editor.updateNodeWidget}
                                toggleNodeBypass={editor.toggleNodeBypass}
                                togglePromptField={editor.togglePromptField}
                                updatePromptFieldLabel={editor.updatePromptFieldLabel}
                                toggleInputField={editor.toggleInputField}
                                onCopyJson={editor.handleCopyJson}
                                onClone={actions.handleClone}
                                generations={store.generations}
                                onOpenViewer={viewer.openViewer}
                                onShowGenerationError={openGenerationError}
                                onOpenGenerationSettings={openGenerationSettings}
                                onRenameGeneration={actions.openGenerationRename}
                                onDeleteGeneration={actions.handleDeleteGeneration}
                                outputView={outputView}
                                getResultMediaUrl={getResultMediaUrl}
                                saving={editor.saving}
                                onSave={editor.handleSave}
                                onDelete={actions.handleDelete}
                            />
                        )
                    }
                    footer={
                        activePage === 'gallery' ? (
                            <GalleryFooterActions
                                view={galleryView}
                                onViewChange={setGalleryView}
                            />
                        ) : (
                            <FooterActions
                                pods={pods}
                                nodeCount={editor.nodes.length}
                                onPodGenerate={handlePodGenerate}
                                onGenerate={() => setGpuPickerTarget({ kind: 'footer' })}
                                onAutoGenerate={handleAutoGenerate}
                                contentTab={editor.contentTab}
                                outputView={outputView}
                                onOutputViewChange={setOutputView}
                            />
                        )
                    }
                />

                {/* GPU picker dialog — opened by the footer/viewer "New"
                    buttons; the picked GPU is sent as run intent and the
                    SERVER spawns/reuses the pod. */}
                {gpuPickerTarget && (
                    <GpuSelectDialog
                        onSelect={handleGpuSelected}
                        onCancel={() => setGpuPickerTarget(null)}
                        availableGpus={availableGpus}
                    />
                )}

                {/* Rename dialog */}
                {actions.renameOpen && (
                    <RenameWorkflowDialog
                        value={actions.renameValue}
                        onChange={actions.setRenameValue}
                        onSubmit={actions.submitRename}
                        onCancel={actions.cancelRename}
                    />
                )}

                {/* Generation rename dialog (OUTPUT tab name click) — same
                    edit-view style as the workflow title, with the full
                    current display title selected. Blank Enter cancels in
                    the action layer without mutating the title. */}
                {actions.generationRenameTarget && (
                    <RenameGenerationDialog
                        value={actions.generationRenameValue}
                        onChange={actions.setGenerationRenameValue}
                        onSubmit={actions.submitGenerationRename}
                        onCancel={actions.cancelGenerationRename}
                    />
                )}

                {/* Generation settings dialog — opened from the OUTPUT list
                    row's far-right ||| grip. Keyed by id so switching targets
                    reseeds the name/tag drafts; saving applies the title and
                    only the changed per-image tag sets, awaiting the API.
                    Restore (footer far left) fetches the generation snapshot
                    and applies it to the EDITOR state only — the workflow's
                    own Save is what persists it. */}
                {generationSettings && (
                    <GenerationSettingsDialog
                        key={generationSettings.id}
                        generation={generationSettings}
                        onSave={saveGenerationSettings}
                        onRestore={restoreGenerationSettings}
                        onClose={closeGenerationSettings}
                    />
                )}

                {/* Failed-generation ERROR dialog — opened by a failed/error
                    row, card or name click in BOTH views. Shows the terminal
                    error (or the no-output fallback) with wrapping text, and
                    its View log action leads to the existing log/retry dialog. */}
                {generationError && (
                    <GenerationErrorDialog
                        generation={generationError}
                        onViewLog={viewGenerationErrorLog}
                        onClose={closeGenerationError}
                    />
                )}

                {/* Workflow delete confirmation dialog — guards against accidental clicks */}
                {actions.deleteConfirmOpen && (
                    <DeleteWorkflowDialog
                        workflowName={store.selectedWorkflow?.name}
                        onConfirm={actions.confirmDelete}
                        onCancel={actions.cancelDelete}
                    />
                )}

                {/* Generation .log viewer — opened from failed/error
                    generations on the OUTPUT tab; read-only text + Copy. */}
                {generationLog.logTarget && (
                    <GenerationLogDialog
                        generationId={generationLog.logTarget}
                        displayText={generationLog.displayText}
                        loading={generationLog.loading}
                        copied={generationLog.copied}
                        onCopy={generationLog.copyGenerationLog}
                        onGenerate={handleGenerationLogGenerate}
                        onPodGenerate={handleGenerationLogPodGenerate}
                        pods={pods}
                        actionBusy={viewerActionBusy}
                        onClose={generationLog.closeGenerationLog}
                    />
                )}

                {/* Runtime preference profile editor — mounted only while open
                    so every new session fetches the currently selected profile. */}
                {preferencesOpen && (
                    <PreferencesDialog
                        baseUrl={store.config.baseUrl}
                        onClose={closePreferences}
                    />
                )}

                {/* ── Image/Video Viewer Modal ──────────────────────────── */}
                {viewer.viewerOpen && viewer.viewerEntries.length > 0 && (
                    <ResultViewer
                        isMobile={isMobile}
                        entriesCount={viewer.viewerEntries.length}
                        current={viewer.viewerCurrent}
                        currentIndex={viewer.viewerIndex}
                        mediaUrl={viewer.viewerMediaUrl}
                        onClose={viewer.closeViewer}
                        onNavigate={viewer.navigateViewer}
                        pods={pods}
                        onGenerate={handleViewerGenerate}
                        onPodGenerate={handleViewerPodGenerate}
                        onAutoGenerate={handleViewerAutoGenerate}
                        onForkWorkflow={handleViewerForkWorkflow}
                        inputTargets={inputTargets}
                        inputTargetId={viewerInputTargetId}
                        onInputTargetChange={setViewerInputTargetId}
                        onDeleteGeneration={handleViewerDeleteGeneration}
                        actionBusy={viewerActionBusy}
                    />
                )}
            </>
        );
    }
);
