// ── Workflow "Input" fields ───────────────────────────────────────────
//
// Any field on the PROMPT tab can be marked as an "Input" — a declaration
// that the field is an external data entry point for the workflow. The
// marking is stored in the workflow json itself (extra.inputFields — same
// convention as extra.promptFields; ComfyUI tolerates and preserves
// unknown extra keys) so it rides along with Save and is restored on load.
//
// The result viewer uses these markings: every saved workflow whose
// extra.inputFields is non-empty appears in the preview's workflow
// dropdown (the list endpoint surfaces the marking as meta.inputFields so
// no per-workflow fetch is needed). Picking one feeds the viewed image
// into the workflow's marked fields and triggers a run.
//
// Data URI input (specifically the ComfyUI-CloudClient Universal Data
// Input — UniversalDataToImage / UniversalDataToAudioVideo, widget
// `data_uri`) takes the image's base64 data stream: the viewed image's
// bytes are fetched, base64-encoded and written as a
// `data:<mime>;base64,...` URI into every marked string-valued widget
// before the run is submitted. Non-string marked widgets (numbers,
// booleans) are skipped — a base64 stream is not a valid value for them.

import {
    applySeedControls,
    applyWidgetEditsToRaw,
    parseWorkflowJson,
    renumberNodes,
    sortNodesDeep,
    type UINode
} from '@presource/comfy';
import { collectPromptWidgets, promptWidgetKey } from './prompt-fields';

/** Where the Input markings live inside the workflow json's `extra` object. */
export const INPUT_FIELDS_EXTRA_KEY = 'inputFields' as const;

/** Read the saved Input markings from raw.extra, dropping keys that no longer exist in the tree. */
export function readSavedInputFields(raw: Record<string, unknown>, nodes: UINode[]): Set<string> {
    const saved = (raw.extra as Record<string, unknown> | undefined)?.[INPUT_FIELDS_EXTRA_KEY];
    if (!Array.isArray(saved)) return new Set();
    const valid = collectPromptWidgets(nodes);
    const set = new Set<string>();
    for (const key of saved) {
        if (typeof key === 'string' && valid.has(key)) set.add(key);
    }
    return set;
}

/** Copy of raw with the Input markings stored under extra (removed entirely when empty). */
export function writeInputFieldsToRaw(raw: Record<string, unknown>, fields: Set<string>): Record<string, unknown> {
    const extra = { ...((raw.extra as Record<string, unknown> | undefined) ?? {}) };
    if (fields.size > 0) {
        extra[INPUT_FIELDS_EXTRA_KEY] = [...fields].sort();
    } else {
        delete extra[INPUT_FIELDS_EXTRA_KEY];
    }
    const clone: Record<string, unknown> = { ...raw };
    if (Object.keys(extra).length > 0) {
        clone.extra = extra;
    } else {
        delete clone.extra;
    }
    return clone;
}

/**
 * Build a runnable copy of a workflow with external data fed into its
 * marked Input fields.
 *
 * Re-parses `raw` through the exact same pipeline the editor uses
 * (parse → deep sort → renumber), so the saved extra.inputFields keys
 * re-resolve to their widgets. Every marked widget whose current value is
 * a string receives `dataUri` — this is what a Universal Data Input
 * (`data_uri`) consumes as its base64 data stream. Marked widgets with
 * non-string values are left untouched.
 *
 * The result is a RUN document, so it also executes "Control After
 * Generate" (applySeedControls) before being written back: this copy never
 * passes through useWorkflowEditor.serializeRunRaw — the viewer sends it as
 * an explicit `prompt` payload, which usePods.resolveIntent prefers over
 * getCurrentRaw — so without this step a randomize/increment workflow fed
 * from the result viewer would keep re-submitting the seed stored in its
 * json. Same rule as every other submit path: the seed is advanced BEFORE
 * the document reaches the server, never after, and a randomize seed is
 * submitted together with its mode pinned to `keep` so this document stays a
 * fixed point (restoring a generation from its image resubmits it as-is).
 *
 * Returns null when the workflow has no (resolvable) Input markings, so
 * the caller can surface "this workflow has no Inputs" instead of running
 * an unmodified document.
 */
export function buildWorkflowWithInputs(
    raw: Record<string, unknown>,
    dataUri: string
): Record<string, unknown> | null {
    const nodes = renumberNodes(sortNodesDeep(parseWorkflowJson(raw)));
    const inputKeys = readSavedInputFields(raw, nodes);
    if (inputKeys.size === 0) return null;

    let injected = 0;
    const walk = (list: UINode[]): void => {
        for (const node of list) {
            for (const widget of node.widgets) {
                if (typeof widget.value === 'string' && inputKeys.has(promptWidgetKey(node, widget))) {
                    widget.value = dataUri;
                    injected += 1;
                }
            }
            if (node.subgraphNodes && node.subgraphNodes.length > 0) {
                walk(node.subgraphNodes);
            }
        }
    };
    walk(nodes);
    if (injected === 0) return null;

    // Advance seeds on the TREE, then write that tree back (see the function
    // comment): the document we hand to the run carries the seed the pod will
    // actually use. `nodes` is already a freshly renumbered copy of `raw`, so
    // this cannot touch the stored workflow. Nothing to advance (keep/fixed,
    // or every seed connected to a producer) returns the same array.
    const runNodes = applySeedControls(nodes).nodes;

    // Write the mutated tree back into a clone of the original document —
    // everything else (positions, links, groups, definitions) untouched.
    return applyWidgetEditsToRaw(raw, runNodes);
}

/**
 * Fetch media bytes from a streaming URL and return them as a base64 data
 * URI (`data:<mimeType>;base64,...`) — the exact shape a Universal Data
 * Input widget consumes. Reads the response as an ArrayBuffer and encodes
 * in chunks so multi-megabyte results don't blow the call stack.
 */
export async function fetchMediaAsDataUri(url: string, mimeType: string): Promise<string> {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`Failed to fetch media bytes (HTTP ${response.status})`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = '';
    const CHUNK_SIZE = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
        binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE));
    }
    return `data:${mimeType};base64,${btoa(binary)}`;
}
