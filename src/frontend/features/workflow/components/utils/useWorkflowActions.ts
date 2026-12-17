// Workflow action flows — Clone, Rename, Delete, and per-generation Delete.
//
// Deleting a WORKFLOW is destructive, so its button only opens a
// confirmation dialog — an accidental click can never wipe a workflow.
// Custom modals are used instead of window.confirm, which some embedded
// webviews silently suppress. Per-generation Delete is the opposite: it
// removes the snapshot immediately (quick-deleting), with no dialog.
//
// Extracted from the original CloudTab.tsx.

import React from 'react';
import type { GenerationEntry, Workflow, WorkflowMeta } from '../../../../api';

export type UseWorkflowActionsParams = {
    /** Id of the workflow being edited (store.selectedId). */
    editingWorkflowId: string | null;
    /** The loaded workflow (store.selectedWorkflow) — rename seeds its name. */
    selectedWorkflow: Workflow | null;
    cloneWorkflow: (id: string, rawOverride?: Record<string, unknown>) => Promise<WorkflowMeta>;
    /** Snapshots the editor's current page state (widget edits + PROMPT
        field selection, saved or not) — the clone is built from it, so
        Clone mirrors exactly what's on screen. Returns null with nothing
        loaded; the clone then falls back to the stored json. */
    getCurrentRaw: () => Record<string, unknown> | null;
    deleteWorkflow: (id: string) => Promise<void>;
    /** Deletes a generation snapshot of the workflow being edited. */
    deleteGeneration: (workflowId: string, generateId: string) => Promise<void>;
    /**
     * Renames a generation's display title (PUT .../generate/{id}).
     * Resolves only once the server accepted the change.
     */
    updateGeneration: (workflowId: string, generateId: string, title: string) => Promise<GenerationEntry>;
    updateWorkflow: (
        id: string,
        body: { name?: string; description?: string; raw?: Record<string, unknown>; tags?: string[] }
    ) => Promise<Workflow>;
    selectWorkflow: (id: string | null) => Promise<void>;
    /** Clears the editor tree/json after a successful delete. */
    resetEditor: () => void;
};

export function useWorkflowActions({
    editingWorkflowId,
    selectedWorkflow,
    cloneWorkflow,
    getCurrentRaw,
    deleteWorkflow,
    deleteGeneration,
    updateGeneration,
    updateWorkflow,
    selectWorkflow,
    resetEditor
}: UseWorkflowActionsParams) {
    const [renameOpen, setRenameOpen] = React.useState(false);
    const [renameValue, setRenameValue] = React.useState('');
    const [deleteConfirmOpen, setDeleteConfirmOpen] = React.useState(false);

    // ── Clone workflow ───────────────────────────────────────────────
    // The clone is built from the current page state (unsaved edits
    // included), NOT from the stored json — cloning keeps every change
    // made on this page even if it was never saved.

    const handleClone = React.useCallback(async () => {
        if (!editingWorkflowId) return;
        try {
            const cloned = await cloneWorkflow(editingWorkflowId, getCurrentRaw() ?? undefined);
            // Select the clone
            selectWorkflow(cloned.id);
        } catch (err: any) {
            alert(`Failed to clone: ${err.message ?? String(err)}`);
        }
    }, [editingWorkflowId, cloneWorkflow, getCurrentRaw, selectWorkflow]);

    // ── Delete workflow ──────────────────────────────────────────────

    const handleDelete = React.useCallback(() => {
        if (!editingWorkflowId) return;
        setDeleteConfirmOpen(true);
    }, [editingWorkflowId]);

    const confirmDelete = React.useCallback(async () => {
        if (!editingWorkflowId) return;
        setDeleteConfirmOpen(false);
        try {
            await deleteWorkflow(editingWorkflowId);
            // Clear editor. Pods are independent Beam cloud instances —
            // deleting a workflow must not destroy them; they remain usable
            // with whichever workflow is loaded next.
            resetEditor();
        } catch (err: any) {
            alert(`Failed to delete: ${err.message ?? String(err)}`);
        }
    }, [editingWorkflowId, deleteWorkflow, resetEditor]);

    const cancelDelete = React.useCallback(() => setDeleteConfirmOpen(false), []);

    // ── Delete generation ────────────────────────────────────────────
    // Thumb/viewer Delete removes the snapshot IMMEDIATELY — no
    // confirmation dialog (quick-deleting is the point). Resolves true once
    // the server accepted the delete, so the viewer can advance to the next
    // available entry. A still-processing generation stops being recorded
    // but keeps running on its pod — see the API docs.

    // `workflowId` is optional so Gallery/Preview asset actions can delete a
    // generation from its own source workflow even when the editor has a
    // different workflow selected (or none at all). Omitted callers keep the
    // selected-editor-workflow behavior.
    const handleDeleteGeneration = React.useCallback(
        async (generateId: string, workflowId?: string): Promise<boolean> => {
            const targetWorkflowId = workflowId ?? editingWorkflowId;
            if (!targetWorkflowId) return false;
            try {
                await deleteGeneration(targetWorkflowId, generateId);
                return true;
            } catch (err: any) {
                alert(`Failed to delete generation: ${err.message ?? String(err)}`);
                return false;
            }
        },
        [editingWorkflowId, deleteGeneration]
    );

    // ── Rename generation (OUTPUT tab display title) ─────────────────
    // Clicking a generation's NAME opens the same style of edit modal as the
    // workflow title. The modal is seeded with the CURRENT display title
    // (`title ?? id`) and selects it all, so Enter replaces the whole label.
    // Blank/whitespace Enter is a CANCEL: close without calling the server,
    // leaving the previous title (custom or id fallback) untouched.

    // Id of the generation being renamed — null while the modal is closed.
    const [generationRenameTarget, setGenerationRenameTarget] = React.useState<string | null>(null);
    const [generationRenameValue, setGenerationRenameValue] = React.useState('');

    // Monotonic rename-SESSION token. Opening, cancelling, blank-cancelling
    // and submitting each claim a new session by bumping this ref; an awaited
    // PUT may only close/clear/alert while its captured token is still current.
    // A target-id comparison is NOT enough: reopening the SAME generation
    // (cancel → click its name again) must also invalidate the old request.
    // The stale HTTP request itself is never cancelled or rolled back — the
    // server may still persist it; only this modal session is protected.
    const generationRenameRequestRef = React.useRef(0);

    const openGenerationRename = React.useCallback((generateId: string, currentTitle: string) => {
        // A newly opened editor owns the modal from this point on, so any
        // still-pending submit (same or different target) becomes stale.
        generationRenameRequestRef.current += 1;
        setGenerationRenameTarget(generateId);
        setGenerationRenameValue(currentTitle);
    }, []);

    const submitGenerationRename = React.useCallback(async () => {
        if (!editingWorkflowId || !generationRenameTarget) return;
        // Claim this submit as the current session; an earlier in-flight
        // submit can no longer close, clear, or alert over the state below.
        const requestId = ++generationRenameRequestRef.current;
        const trimmed = generationRenameValue.trim();
        // Blank input means "cancel", NOT "reset to id" — no mutation.
        if (!trimmed) {
            setGenerationRenameTarget(null);
            setGenerationRenameValue('');
            return;
        }
        try {
            await updateGeneration(editingWorkflowId, generationRenameTarget, trimmed);
            // The user cancelled or opened another rename while this request
            // was in flight — that newer session owns the modal, so a stale
            // success must not close or clear its value. The PUT result was
            // still mirrored into the store by updateGeneration (server truth).
            if (requestId !== generationRenameRequestRef.current) return;
            setGenerationRenameTarget(null);
            setGenerationRenameValue('');
        } catch (err: any) {
            // A stale failure must not alert after the user moved on to a
            // later rename session.
            if (requestId !== generationRenameRequestRef.current) return;
            // Keep the modal open with the entered text so the user can retry
            // or cancel; the previous title is still the rendered one.
            alert(`Failed to rename generation: ${err.message ?? String(err)}`);
        }
    }, [editingWorkflowId, generationRenameTarget, generationRenameValue, updateGeneration]);

    const cancelGenerationRename = React.useCallback(() => {
        // Closing the editor invalidates any in-flight submit for the same
        // modal; a later open (even of the same generation) gets a new token.
        generationRenameRequestRef.current += 1;
        setGenerationRenameTarget(null);
        setGenerationRenameValue('');
    }, []);

    // ── Rename workflow ────────────────────────────────────────────

    const openRename = React.useCallback(() => {
        if (!editingWorkflowId || !selectedWorkflow) return;
        setRenameValue(selectedWorkflow.name);
        setRenameOpen(true);
    }, [editingWorkflowId, selectedWorkflow]);

    const submitRename = React.useCallback(async () => {
        if (!editingWorkflowId) return;
        const trimmed = renameValue.trim();
        if (!trimmed) return;
        try {
            await updateWorkflow(editingWorkflowId, { name: trimmed });
            setRenameOpen(false);
        } catch (err: any) {
            alert(`Failed to rename: ${err.message ?? String(err)}`);
        }
    }, [editingWorkflowId, renameValue, updateWorkflow]);

    const cancelRename = React.useCallback(() => setRenameOpen(false), []);

    return {
        handleClone,
        renameOpen,
        renameValue,
        setRenameValue,
        openRename,
        submitRename,
        cancelRename,
        deleteConfirmOpen,
        handleDelete,
        confirmDelete,
        cancelDelete,
        handleDeleteGeneration,
        generationRenameTarget,
        generationRenameValue,
        setGenerationRenameValue,
        openGenerationRename,
        submitGenerationRename,
        cancelGenerationRename
    };
}
