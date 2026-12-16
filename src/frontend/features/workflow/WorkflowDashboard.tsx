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
import { GalleryPage } from '../gallery';
import {
    DashboardHeaderControls,
    DeleteWorkflowDialog,
    FooterActions,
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
    type RunIntent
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

        // ── Viewer rerun / create-workflow actions ────────────────────
        // Reruns no longer upload a fetched prompt: the viewer sends the
        // viewed generation's id and the server resubmits its stored document.
        // The full entry is fetched on demand ONLY for "Fork", which
        // copies that stored document verbatim into a new workflow; the copy
        // is cached per generation id while the workflow stays selected.

        const viewerSnapshotCacheRef = React.useRef<Map<string, GenerationSnapshot>>(new Map());
        const [viewerActionBusy, setViewerActionBusy] = React.useState(false);
        // The picker target distinguishes editor generation, viewer rerun, and
        // failed-generation retry while reusing one GPU selection dialog.
        const [gpuPickerTarget, setGpuPickerTarget] = React.useState<
            null | 'footer' | 'viewer' | 'generation-log'
        >(null);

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

        // Fork's entry point: the viewed generation belongs to the CURRENTLY
        // selected workflow, which may be null (nothing selected → no fetch).
        const getViewerGenerationSnapshot = React.useCallback(
            async (generationId: string): Promise<GenerationSnapshot | null> => {
                if (!editingWorkflowId) return null;
                return getGenerationSnapshot(editingWorkflowId, generationId);
            },
            [editingWorkflowId, getGenerationSnapshot]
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
            async (targetWorkflowId: string): Promise<{ snapshot: GenerationSnapshot; name: string }> => {
                const entry = viewer.viewerCurrent;
                if (!entry || entry.type !== 'image' || !viewer.viewerMediaUrl) {
                    throw new Error('Only image results can feed workflow Inputs.');
                }
                // The image's bytes as a base64 data stream — what a
                // Universal Data Input (data_uri) widget consumes.
                const dataUri = await fetchMediaAsDataUri(viewer.viewerMediaUrl, entry.mimeType || 'image/png');
                const { workflow: target } = await fetchWorkflowApi(
                    `${store.config.baseUrl}/workflows`,
                    targetWorkflowId
                );
                const injected = buildWorkflowWithInputs(target.raw, dataUri);
                if (!injected) {
                    throw new Error(
                        `Workflow "${target.name}" has no usable Input fields — ` +
                            'mark a Data URI (Universal Data Input) field as Input in its PROMPT tab first.'
                    );
                }
                return { snapshot: injected, name: target.name };
            },
            [viewer.viewerCurrent, viewer.viewerMediaUrl, store.config.baseUrl]
        );

        // Shared spine for the viewer rerun buttons. "Default" sends the
        // viewed generation's id — the server owns its stored document, so no
        // prompt is uploaded. With an Input target armed, the fed in-memory
        // copy of that workflow is sent as the run's `prompt` document.
        // Either way the generation is recorded under the CURRENTLY VIEWED
        // workflow (same as every other rerun) and carries a `namePrefix`:
        // "Default" for the Default option, the SELECTED target workflow's
        // name (from buildViewerInputSnapshot) when one is armed — never the
        // currently open workflow's name. The server appends the timestamp;
        // no timestamp is built here.
        const runViewerIntent = React.useCallback(
            async (run: (intent: RunIntent) => void) => {
                const generationId = viewer.viewerCurrent?.generationId;
                if (!generationId || viewerActionBusy) return;
                setViewerActionBusy(true);
                try {
                    if (viewerInputTargetId) {
                        const { snapshot, name } = await buildViewerInputSnapshot(viewerInputTargetId);
                        run({ prompt: snapshot, namePrefix: name });
                    } else {
                        run({ sourceGenerationId: generationId, namePrefix: 'Default' });
                    }
                } catch (err: any) {
                    alert(`Failed to regenerate: ${err.message ?? String(err)}`);
                } finally {
                    setViewerActionBusy(false);
                }
            },
            [viewer.viewerCurrent, viewerActionBusy, viewerInputTargetId, buildViewerInputSnapshot]
        );

        // A failed generation's plus button opens the existing GPU picker, but
        // selection is tagged so the chosen GPU runs the failed generation by
        // id instead of the current editor contents or a viewer generation.
        const handleGenerationLogGenerate = React.useCallback(() => {
            setGpuPickerTarget('generation-log');
        }, []);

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
                if (gpuPickerTarget === 'footer') {
                    // Fire and forget — the server lists the pod when spawned.
                    void handleGenerate(gpu);
                } else if (gpuPickerTarget === 'viewer') {
                    void runViewerIntent((intent) => void handleGenerate(gpu, intent));
                } else if (gpuPickerTarget === 'generation-log') {
                    // Retry the failed generation by id on a fresh GPU pod.
                    const generationId = generationLog.logTarget;
                    if (generationId) {
                        void handleGenerate(gpu, { sourceGenerationId: generationId });
                    }
                }
                setGpuPickerTarget(null);
            },
            [gpuPickerTarget, generationLog.logTarget, handleGenerate, runViewerIntent]
        );

        const handleViewerGenerate = React.useCallback(() => {
            // Viewer "New" routes through the same GPU picker.
            setGpuPickerTarget('viewer');
        }, []);

        const handleViewerPodGenerate = React.useCallback(
            (pod: PodEntry) => {
                // Fire and forget — the server-owned queue reports state.
                void runViewerIntent((intent) => void handlePodGenerate(pod, intent));
            },
            [runViewerIntent, handlePodGenerate]
        );

        const handleViewerAutoGenerate = React.useCallback(() => {
            // Fire and forget — the SERVER picks the least-loaded pod.
            void runViewerIntent((intent) => void handleAutoGenerate(intent));
        }, [runViewerIntent, handleAutoGenerate]);

        const handleViewerForkWorkflow = React.useCallback(async () => {
            const generationId = viewer.viewerCurrent?.generationId;
            if (!generationId || viewerActionBusy) return;
            setViewerActionBusy(true);
            try {
                let snapshot: GenerationSnapshot | null;
                let name: string;
                let description: string;
                if (viewerInputTargetId) {
                    // Fork the SELECTED workflow with the viewed image fed
                    // into its Input fields — the fed copy becomes the new
                    // workflow (the selected one stays untouched).
                    const fed = await buildViewerInputSnapshot(viewerInputTargetId);
                    snapshot = fed.snapshot;
                    name = `${fed.name} (Fork)`;
                    description =
                        `Fork of workflow "${fed.name}" with the image of generation "${generationId}" ` +
                        'fed into its Input fields.';
                } else {
                    // Copy the stored original workflow json VERBATIM — no
                    // parse → re-serialize round trip, so widgets/links/groups
                    // arrive exactly as stored.
                    snapshot = await getViewerGenerationSnapshot(generationId);
                    if (!snapshot) return;
                    name = generationId;
                    description = store.selectedWorkflow
                        ? `Forked from generation "${generationId}" of workflow "${store.selectedWorkflow.name}".`
                        : `Forked from generation "${generationId}".`;
                }
                const created = await createWorkflow({ name, description, raw: snapshot });
                // Load the new workflow the same way the sidebar does.
                viewer.closeViewer();
                await selectWorkflow(created.id);
            } catch (err: any) {
                alert(`Failed to fork workflow: ${err.message ?? String(err)}`);
            } finally {
                setViewerActionBusy(false);
            }
        }, [
            viewer.viewerCurrent,
            viewerActionBusy,
            viewerInputTargetId,
            buildViewerInputSnapshot,
            getViewerGenerationSnapshot,
            createWorkflow,
            store.selectedWorkflow,
            viewer,
            selectWorkflow
        ]);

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
        // immediately (no confirmation dialog). The viewer snapshot was
        // captured when it opened, so the accepted delete also drops that
        // generation from the snapshot; the viewer then shows the next
        // available entry (or closes when none is left).
        const handleViewerDeleteGeneration = React.useCallback(
            async (generationId: string) => {
                const deleted = await actions.handleDeleteGeneration(generationId);
                if (deleted) viewer.removeGeneration(generationId);
            },
            [actions.handleDeleteGeneration, viewer.removeGeneration]
        );

        // ── Top-level page state (workflows editor vs Gallery) ────────
        // The dashboard has no router: local page state flips between the
        // workflow editor and the Gallery asset browser. Workflow-scoped tabs
        // and FooterActions stay editor-only; Gallery mounts its own content
        // and hides the generation footer controls instead of showing broken
        // actions there.
        const [activePage, setActivePage] = React.useState<'workflows' | 'gallery'>('workflows');
        const openGallery = React.useCallback(() => setActivePage('gallery'), []);
        const openWorkflows = React.useCallback(() => setActivePage('workflows'), []);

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
                        activePage === 'gallery' ? null : (
                            <FooterActions
                                pods={pods}
                                nodeCount={editor.nodes.length}
                                onPodGenerate={handlePodGenerate}
                                onGenerate={() => setGpuPickerTarget('footer')}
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
