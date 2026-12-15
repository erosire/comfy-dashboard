// Workflow editor state — owns the parsed node tree, the raw JSON backing
// it, the PROMPT-tab field selection, the content tab switcher, and all
// load / drop / save / copy flows.
//
// The editor tree (via useNodeTree) is the source of truth while the user
// edits; both Generate and Save build from it, never from rawJson.
//
// Extracted from the original CloudTab.tsx — every behaviour is identical:
//   - selectedWorkflow → parse → restore prompt fields (+ content tab)
//   - drop a .json file → parse + auto-save with the filename as the name
//   - Save → widget edits + prompt field selection persisted into the json
//   - Copy → modern Clipboard API with a textarea/execCommand fallback
//   - resetEditor → wipe everything (used after a successful Delete)

import React from 'react';
import { isObject } from '@presource/core';
import type { Workflow, WorkflowMeta } from '../../../../api';
import {
    applySeedControls,
    applyWidgetEditsToRaw,
    parseWorkflowJson,
    renumberNodes,
    sortNodesDeep,
    type UINode
} from '@presource/comfy';
import type { EditorContentTab, PromptWidgetRef } from './types';
import {
    collectPromptWidgets,
    promptWidgetKey,
    readSavedPromptFieldLabels,
    readSavedPromptFields,
    writePromptFieldLabelsToRaw,
    writePromptFieldsToRaw
} from './prompt-fields';
import { readSavedInputFields, writeInputFieldsToRaw } from './input-fields';
import { useNodeTree } from './useNodeTree';

// The editor's canonical document → tree pipeline: parse (auto-detecting the
// v1 / v0.4 / API-prompt shapes), sort into execution order, renumber node ids.
// Shared by the selectedWorkflow load effect AND by restore, so a restored
// generation snapshot becomes exactly the tree the editor would have loaded
// from it (prompt keys — `<nodeId>:<apiInputName>` — are derived from that
// tree, so both paths must agree).
function parseEditorNodes(raw: Record<string, unknown>): UINode[] {
    return renumberNodes(sortNodesDeep(parseWorkflowJson(raw)));
}

export type UseWorkflowEditorParams = {
    /**
     * The workflow currently loaded for editing (store.selectedWorkflow)
     * — changes re-parse its raw JSON into the node tree.
     */
    selectedWorkflow: Workflow | null;
    /** Id of the workflow being edited (store.selectedId). */
    editingWorkflowId: string | null;
    createWorkflow: (body: {
        name: string;
        description?: string;
        raw: Record<string, unknown>;
    }) => Promise<WorkflowMeta>;
    updateWorkflow: (
        id: string,
        body: { name?: string; description?: string; raw?: Record<string, unknown>; tags?: string[] }
    ) => Promise<Workflow>;
    selectWorkflow: (id: string | null) => Promise<void>;
};

export function useWorkflowEditor({
    selectedWorkflow,
    editingWorkflowId,
    createWorkflow,
    updateWorkflow,
    selectWorkflow
}: UseWorkflowEditorParams) {
    const { nodes, setNodes, updateNodeWidget, toggleNodeBypass } = useNodeTree();
    const [rawJson, setRawJson] = React.useState<Record<string, unknown> | null>(null);
    const [fileName, setFileName] = React.useState('');
    const [dragOver, setDragOver] = React.useState(false);
    // Content area switcher — "json" shows the workflow node layout;
    // "prompt" shows the quick-edit fields picked via label clicks.
    const [contentTab, setContentTab] = React.useState<EditorContentTab>('json');
    // Keys of widgets promoted into the PROMPT quick-edit tab. Clicking a
    // widget label in the JSON layout toggles its key here. Persisted into
    // the workflow json (extra.promptFields) via Save so it survives reload.
    const [promptFields, setPromptFields] = React.useState<Set<string>>(new Set());
    // Optional user-facing labels for PROMPT cards. The underlying widget
    // names and serialized API keys remain unchanged by these display-only
    // overrides.
    const [promptFieldLabels, setPromptFieldLabels] = React.useState(new Map<string, string>());
    // Keys of widgets marked as workflow "Inputs" from the PROMPT tab —
    // external data entry points the result viewer can feed (a Universal
    // Data Input takes the viewed image's base64 stream). Persisted into
    // the workflow json (extra.inputFields) via Save, like promptFields.
    const [inputFields, setInputFields] = React.useState<Set<string>>(new Set());
    const [saving, setSaving] = React.useState(false);

    // When selectedWorkflow changes, parse its raw JSON into nodes.
    //
    // Pods are intentionally NOT reset here: a pod is an independent Beam
    // cloud instance — switching workflows must not destroy it. The pod
    // buttons (and their monotonic pod-number counter) persist across
    // workflow loads, so a pod spawned while editing one workflow can be
    // reused to queue a generation on any other workflow.
    React.useEffect(() => {
        if (selectedWorkflow && selectedWorkflow.raw) {
            const parsed = parseEditorNodes(selectedWorkflow.raw);
            setRawJson(selectedWorkflow.raw);
            setNodes(parsed);
            setFileName(`${selectedWorkflow.name}.json`);
            // Restore the saved PROMPT field selection; with fields present
            // the PROMPT tab becomes the active view.
            const fields = readSavedPromptFields(selectedWorkflow.raw, parsed);
            setPromptFields(fields);
            // Restore display-only PROMPT labels independently of field
            // selection so a temporarily removed field keeps its rename.
            setPromptFieldLabels(readSavedPromptFieldLabels(selectedWorkflow.raw, parsed));
            // Restore the saved Input markings alongside.
            setInputFields(readSavedInputFields(selectedWorkflow.raw, parsed));
            setContentTab(fields.size > 0 ? 'prompt' : 'json');
        }
    }, [selectedWorkflow, setNodes]);

    // ── Auto-save workflow on drop ──────────────────────────────────

    const autoSaveWorkflow = React.useCallback(
        async (raw: Record<string, unknown>, name: string) => {
            try {
                const created = await createWorkflow({
                    name,
                    raw
                });
                selectWorkflow(created.id);
            } catch (err: any) {
                alert(`Failed to auto-save: ${err.message ?? String(err)}`);
            }
        },
        [createWorkflow, selectWorkflow]
    );

    // ── File handling ────────────────────────────────────────────────

    const handleFile = React.useCallback(
        (file: File) => {
            const reader = new FileReader();
            reader.onload = () => {
                try {
                    const parsed = JSON.parse(reader.result as string) as Record<string, unknown>;
                    const uiNodes = renumberNodes(sortNodesDeep(parseWorkflowJson(parsed)));
                    setRawJson(parsed);
                    setNodes(uiNodes);
                    const name = file.name.replace(/\.json$/i, '') || 'Untitled Workflow';
                    setFileName(file.name);
                    // Auto-save the workflow with the filename as the name.
                    // Pods are independent of workflows — do not reset them.
                    autoSaveWorkflow(parsed, name);
                    // Dropped files may carry a saved PROMPT selection too.
                    const fields = readSavedPromptFields(parsed, uiNodes);
                    setPromptFields(fields);
                    setPromptFieldLabels(readSavedPromptFieldLabels(parsed, uiNodes));
                    // …and saved Input markings.
                    setInputFields(readSavedInputFields(parsed, uiNodes));
                    setContentTab(fields.size > 0 ? 'prompt' : 'json');
                } catch {
                    alert('Invalid JSON file');
                }
            };
            reader.readAsText(file);
        },
        [autoSaveWorkflow, setNodes]
    );

    const handleDrop = React.useCallback(
        (e: React.DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            setDragOver(false);
            const file = e.dataTransfer.files[0];
            if (file) handleFile(file);
        },
        [handleFile]
    );

    const handleDragOver = React.useCallback((e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setDragOver(true);
    }, []);

    const handleDragLeave = React.useCallback((e: React.DragEvent) => {
        const related = e.relatedTarget as HTMLElement | null;
        if (related && e.currentTarget.contains(related)) return;
        setDragOver(false);
    }, []);

    // ── PROMPT tab field toggling ──────────────────────────────────────
    // Clicking a widget label (in either tab) toggles the field in/out of
    // the PROMPT quick-edit list. Both tabs bind to the same tree state, so
    // edits on one side are instantly reflected on the other.

    const togglePromptField = React.useCallback((node: UINode, widgetIdx: number) => {
        const widget = node.widgets.find((w) => w.index === widgetIdx);
        if (!widget) return;
        const key = promptWidgetKey(node, widget);
        setPromptFields((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    }, []);

    // Update one display label without changing the widget value or its stable
    // selection key. Empty drafts remain in the map while the input is being
    // edited so the controlled field can be cleared before new text is typed;
    // serialization trims and omits empty overrides.
    const updatePromptFieldLabel = React.useCallback((key: string, label: string) => {
        setPromptFieldLabels((previous) => {
            const next = new Map(previous);
            next.set(key, label);
            return next;
        });
    }, []);

    // Input marking toggle — the "Input" chip on a PROMPT-tab card. Marks
    // the field as an external data entry point (used by the result
    // viewer's workflow dropdown); the marking persists via Save.
    const toggleInputField = React.useCallback((node: UINode, widgetIdx: number) => {
        const widget = node.widgets.find((w) => w.index === widgetIdx);
        if (!widget) return;
        const key = promptWidgetKey(node, widget);
        setInputFields((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    }, []);

    /** Selected fields resolved against the current tree, in display order. */
    const promptEntries = React.useMemo(() => {
        const all = collectPromptWidgets(nodes);
        const refs: PromptWidgetRef[] = [];
        for (const [key, ref] of all) {
            if (promptFields.has(key)) refs.push(ref);
        }
        return refs;
    }, [nodes, promptFields]);

    // The PROMPT tab only makes sense with something in it — fall back to
    // JSON when the last field is removed while PROMPT is active.
    React.useEffect(() => {
        if (contentTab === 'prompt' && promptFields.size === 0) {
            setContentTab('json');
        }
    }, [contentTab, promptFields]);

    // ── Copy JSON to clipboard ───────────────────────────────────────

    const handleCopyJson = React.useCallback(async () => {
        if (!rawJson) return;
        const text = JSON.stringify(rawJson, null, 2);
        try {
            // Try modern Clipboard API first (requires secure context: HTTPS or localhost)
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(text);
                return;
            }
        } catch {
            // Fall through to legacy approach
        }
        // Fallback: temporary textarea + execCommand (works over plain HTTP)
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.left = '-9999px';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
        } catch {
            alert('Failed to copy to clipboard');
        }
    }, [rawJson]);

    // ── Serialize the current page state ──────────────────────────────
    // Widget edits AND the PROMPT field selection packed into a workflow
    // json (widget values into widgets_values, the field selection into
    // extra.promptFields). The tree — not rawJson — holds the user's
    // edits, so this captures exactly what's on the page right now,
    // including unsaved changes. Both Save and Clone build from it.

    const serializeCurrentRaw = React.useCallback((): Record<string, unknown> | null => {
        if (!rawJson) return null;
        return writeInputFieldsToRaw(
            writePromptFieldLabelsToRaw(
                writePromptFieldsToRaw(applyWidgetEditsToRaw(rawJson, nodes), promptFields),
                promptFieldLabels
            ),
            inputFields
        );
    }, [rawJson, nodes, promptFields, promptFieldLabels, inputFields]);

    // ── Serialize the run document (executes Control After Generate) ────
    //
    // "Control After Generate" is a UI-only ComfyUI widget: the pod never
    // receives a mode, only the seed VALUE (@presource/comfy
    // src/node/seed-control.ts holds the whole contract). So the client is the
    // only place the modes can happen — and it has to happen HERE, at submit
    // time, because that is the last moment before the document is snapshotted.
    //
    // Order matters: advance seeds on the TREE, commit the tree, then
    // serialize THAT tree. The result is one number doing three jobs — the
    // value the editor shows, the value widgets_values is saved with, and the
    // value the pod executes — which is what makes a randomized seed
    // copyable/auditable after a run. Serializing first and advancing after
    // would submit the old seed (the original bug: "randomize" did nothing).
    //
    // applySeedControls also PINS a randomize mode to `keep` in the same pass,
    // so the payload is a fixed point: the generation being stored can later be
    // restored from its image and resubmitted as-is to reproduce that image
    // (a still-`randomize` document would roll a fresh seed instead). After one
    // Generate the card reads "<the seed that ran> + keep".
    //
    // Deliberately NOT used by Save or Clone: those snapshot the page exactly
    // as the user left it and must never advance a seed behind their back.
    // Reruns by sourceGenerationId do not pass through here either — the
    // server replays the stored document, so the same seeds run again.
    const serializeRunRaw = React.useCallback((): Record<string, unknown> | null => {
        if (!rawJson) return null;
        const { nodes: runNodes, changes } = applySeedControls(nodes);
        // No seeds in "randomize/increment/decrement" (or all at a bound, or
        // already pinned) — skip the setState so an ordinary run re-renders
        // nothing. A randomize pin alone still counts as a change.
        if (changes.length > 0) setNodes(runNodes);
        return writeInputFieldsToRaw(
            writePromptFieldLabelsToRaw(
                writePromptFieldsToRaw(applyWidgetEditsToRaw(rawJson, runNodes), promptFields),
                promptFieldLabels
            ),
            inputFields
        );
    }, [rawJson, nodes, promptFields, promptFieldLabels, inputFields, setNodes]);

    // ── Save workflow edits ────────────────────────────────────────────
    // Persist the editor tree's widget edits back into the stored workflow
    // json (the tree — not rawJson — holds the user's edits).

    const handleSave = React.useCallback(async () => {
        const updatedRaw = serializeCurrentRaw();
        if (!editingWorkflowId || !updatedRaw || saving) return;
        setSaving(true);
        try {
            await updateWorkflow(editingWorkflowId, { raw: updatedRaw });
            // Keep the local copy in sync so a subsequent Save builds from it.
            setRawJson(updatedRaw);
        } catch (err: any) {
            alert(`Failed to save: ${err.message ?? String(err)}`);
        } finally {
            setSaving(false);
        }
    }, [editingWorkflowId, serializeCurrentRaw, saving, updateWorkflow]);

    // ── Restore the edited workflow from a generation snapshot ────────
    //
    // A generation's stored `prompt` IS the lossless editor document that was
    // submitted (the same source Fork copies VERBATIM — see
    // WorkflowDashboard's handleViewerForkWorkflow). Restore is the in-place
    // sibling: it overwrites the CURRENT workflow's raw document instead of
    // creating a new workflow.
    //
    // Prompt-tab reconciliation: the tab's selection belongs to the workflow
    // being edited, so the CURRENT selection/labels are carried across and
    // only those whose `<nodeId>:<apiInputName>` key still resolves in the
    // restored tree survive. Invalid keys disappear from the in-memory state
    // (the store mirror re-runs the loader, which re-reads the persisted sets
    // — so tab counts and rendered entries shrink with them), and the filtered
    // sets are written into a CLONED restored document. The snapshot's own
    // `extra.promptFields` / `extra.promptFieldLabels` are therefore replaced,
    // never adopted: selection is deliberately not copied from the snapshot.
    //
    // Everything else in the restored graph — widget values, links, groups,
    // position — is PATCHed exactly as stored (no re-serialization round
    // trip). Other metadata (Input markings etc.) is read back by the existing
    // loader pruning after the store mirrors the PATCH response; no new merge
    // behavior is invented for it.
    //
    // `targetWorkflowId` is captured by the CALLER before the snapshot fetch
    // resolves, so an async completion can never patch whichever workflow the
    // user selected afterwards. context/store.tsx's updateWorkflow reinforces
    // this: it only replaces selectedWorkflow when the id is still selected.
    const handleRestoreFromSnapshot = React.useCallback(
        async (targetWorkflowId: string, snapshot: Record<string, unknown>): Promise<void> => {
            // Narrow validity guard, consistent with parseWorkflowJson: that
            // parser returns [] for `{}` or any arbitrary non-workflow object,
            // and PATCHing such a document would replace a valid workflow with
            // an empty graph. Reject BEFORE touching the workflow.
            if (!isObject(snapshot)) {
                throw new Error('The generation has no stored workflow document to restore.');
            }
            let restoredNodes: UINode[];
            try {
                restoredNodes = parseEditorNodes(snapshot);
            } catch (err: any) {
                throw new Error(
                    `The stored workflow document could not be parsed: ${err?.message ?? String(err)}`
                );
            }
            if (restoredNodes.length === 0) {
                // Zero nodes means this document would load as an EMPTY
                // editor (the load pipeline drops unlinked nodes, and a
                // non-workflow object yields none at all), so it is just as
                // destructive as `{}`. Refuse instead of wiping the workflow.
                throw new Error('The stored workflow document contains no nodes to restore.');
            }

            // Reconcile the CURRENT prompt-tab metadata against the restored
            // tree. Labels are preserved independently of selection (a valid
            // but temporarily unselected widget keeps its rename), matching
            // readSavedPromptFieldLabels' semantics.
            const validWidgets = collectPromptWidgets(restoredNodes);
            const restoredFields = new Set<string>();
            for (const key of promptFields) {
                if (validWidgets.has(key)) restoredFields.add(key);
            }
            const restoredLabels = new Map<string, string>();
            for (const [key, label] of promptFieldLabels) {
                if (validWidgets.has(key)) restoredLabels.set(key, label);
            }

            // The write helpers clone `raw` (and its `extra`) — the restored
            // graph itself is untouched. Empty sets delete the stored keys.
            const restoredRaw = writePromptFieldLabelsToRaw(
                writePromptFieldsToRaw(snapshot, restoredFields),
                restoredLabels
            );

            // Only reached after fetch + guard + parse + reconciliation all
            // succeeded, so a failure can never half-patch the workflow.
            await updateWorkflow(targetWorkflowId, { raw: restoredRaw });
        },
        [promptFields, promptFieldLabels, updateWorkflow]
    );

    // ── Reset (after Delete) ─────────────────────────────────────────
    // Pods are independent Beam cloud instances — deleting a workflow must
    // not destroy them; they remain usable with whichever workflow loads
    // next, so this only clears the editor state.

    const resetEditor = React.useCallback(() => {
        setNodes([]);
        setRawJson(null);
        setFileName('');
        setPromptFields(new Set());
        setPromptFieldLabels(new Map());
        setInputFields(new Set());
        setContentTab('json');
    }, [setNodes]);

    return {
        nodes,
        rawJson,
        fileName,
        dragOver,
        contentTab,
        setContentTab,
        promptFields,
        promptEntries,
        promptFieldLabels,
        inputFields,
        saving,
        updateNodeWidget,
        toggleNodeBypass,
        togglePromptField,
        updatePromptFieldLabel,
        toggleInputField,
        handleDrop,
        handleDragOver,
        handleDragLeave,
        handleCopyJson,
        serializeCurrentRaw,
        serializeRunRaw,
        handleSave,
        handleRestoreFromSnapshot,
        resetEditor
    };
}
