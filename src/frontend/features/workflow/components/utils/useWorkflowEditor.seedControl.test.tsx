// Task T2 — "Control After Generate" executes at RUN time, never at Save time.
//
// useWorkflowEditor (./useWorkflowEditor.ts) exposes two serializers:
//   • serializeCurrentRaw — the Save / Clone page snapshot. It must NEVER
//     advance a seed: the stored document is exactly what the user left.
//   • serializeRunRaw — the Generate document. It runs applySeedControls()
//     (@presource/comfy src/node/seed-control.ts) over the editor tree,
//     commits the returned tree with setNodes, then serializes THAT tree —
//     so the number the pod receives is also the number the editor shows.
//
// Every assertion is an exact value. Fixture KSampler seed is 41:
//   increment → 42, then 43 on the next run (slot 1 keeps the mode string);
//   keep / fixed → 41 and untouched node identity;
//   randomize → pinned by stubbing the platform CSPRNG seed-control.ts reads
//   (globalThis.crypto.getRandomValues): unit pairs [0, 12345<<6] and
//   [0, 67890<<6] produce seeds 12345 and 67890 exactly.
//
// A KSampler whose seed input is wired to a real producer node is skipped:
// the pod receives the producer's output, so advancing the dead widget would
// only churn the document.

import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UINode } from '@presource/comfy';
import type { Workflow } from '../../../../api';
import { useWorkflowEditor, type UseWorkflowEditorParams } from './useWorkflowEditor';

// React 18: createRoot + act need the act environment flag (matches the
// sibling hook tests usePods.test.tsx / useNodeTree.test.tsx).
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
// The latest hook return value, reassigned on every render so a test always
// calls the serializer built from the CURRENT nodes state (important for the
// second run: its useCallback captures the first run's committed tree).
let editor: ReturnType<typeof useWorkflowEditor> | null = null;

// ── Fixtures ────────────────────────────────────────────────────────
//
// v1 graph (same shape the existing widget tests use): the KSampler is on
// links in both directions, so sortNodesDeep keeps it — an unlinked node is
// discarded before the editor tree ever sees it. KSampler inputs order is
// model, positive, negative, latent_image, seed; widgets_values order is
// seed, control_after_generate, steps, cfg, sampler, scheduler, denoise.
function seedWorkflowRaw(control: string): Record<string, unknown> {
    return {
        version: 1,
        nodes: [
            {
                id: 1,
                type: 'KSampler',
                pos: [0, 0],
                size: [200, 100],
                flags: {},
                order: 0,
                mode: 0,
                properties: {},
                inputs: [
                    { name: 'model', type: 'MODEL', link: null },
                    { name: 'positive', type: 'CONDITIONING', link: null },
                    { name: 'negative', type: 'CONDITIONING', link: null },
                    { name: 'latent_image', type: 'LATENT', link: 30 },
                    { name: 'seed', type: 'INT', widget: { name: 'seed' }, link: null }
                ],
                outputs: [{ name: 'LATENT', type: 'LATENT', links: [20], slot_index: 0 }],
                widgets_values: [41, control, 20, 8, 'euler', 'normal', 1]
            },
            {
                id: 2,
                type: 'EmptyLatentImage',
                pos: [0, 0],
                size: [200, 100],
                flags: {},
                order: 1,
                mode: 0,
                properties: {},
                inputs: [],
                outputs: [{ name: 'LATENT', type: 'LATENT', links: [30], slot_index: 0 }],
                widgets_values: [512, 512, 1]
            },
            {
                id: 3,
                type: 'VAEDecode',
                pos: [0, 0],
                size: [200, 100],
                flags: {},
                order: 2,
                mode: 0,
                properties: {},
                inputs: [
                    { name: 'samples', type: 'LATENT', link: 20 },
                    { name: 'vae', type: 'VAE', link: null }
                ],
                outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [40], slot_index: 0 }],
                widgets_values: []
            },
            {
                id: 4,
                type: 'PreviewImage',
                pos: [0, 0],
                size: [200, 100],
                flags: {},
                order: 3,
                mode: 0,
                properties: {},
                inputs: [{ name: 'images', type: 'IMAGE', link: 40 }],
                outputs: []
            }
        ],
        links: [
            { id: 30, origin_id: 2, origin_slot: 0, target_id: 1, target_slot: 3, type: 'LATENT' },
            { id: 20, origin_id: 1, origin_slot: 0, target_id: 3, target_slot: 0, type: 'LATENT' },
            { id: 40, origin_id: 3, origin_slot: 0, target_id: 4, target_slot: 0, type: 'IMAGE' }
        ]
    };
}

// Same graph, but the KSampler seed is converted to an input fed by a real
// producer (Seed (rgthree), link 10 → KSampler input slot 4). The widget
// therefore never reaches the prompt — resolveSeedControls must skip it.
function wiredSeedWorkflowRaw(): Record<string, unknown> {
    const raw = seedWorkflowRaw('increment');
    const rawNodes = raw.nodes as Array<Record<string, unknown>>;
    rawNodes[0].inputs = [
        { name: 'model', type: 'MODEL', link: null },
        { name: 'positive', type: 'CONDITIONING', link: null },
        { name: 'negative', type: 'CONDITIONING', link: null },
        { name: 'latent_image', type: 'LATENT', link: 30 },
        { name: 'seed', type: 'INT', widget: { name: 'seed' }, link: 10 }
    ];
    rawNodes.push({
        id: 5,
        type: 'Seed (rgthree)',
        pos: [0, 0],
        size: [200, 100],
        flags: {},
        order: 4,
        mode: 0,
        properties: {},
        inputs: [],
        outputs: [{ name: 'SEED', type: 'INT', links: [10], slot_index: 0 }],
        widgets_values: [12345, 'fixed']
    });
    (raw.links as Array<Record<string, unknown>>).push({
        id: 10,
        origin_id: 5,
        origin_slot: 0,
        target_id: 1,
        target_slot: 4,
        type: 'INT'
    });
    return raw;
}

function workflowWith(raw: Record<string, unknown>): Workflow {
    return {
        id: 'workflow-1',
        name: 'Seed Control',
        nodeCount: (raw.nodes as unknown[]).length,
        createdDate: '2026-12-15T00:00:00.000Z',
        modifiedDate: '2026-12-15T00:00:00.000Z',
        nodes: [],
        raw
    };
}

// ── Harness / helpers ───────────────────────────────────────────────

// Network-facing params are stubs that fail loudly if the hook ever calls
// one during these tests — the editor never talks to the server here.
function forbiddenCall(name: string): never {
    throw new Error(`${name} must not be called: these tests render the editor without a server`);
}

function paramsFor(selectedWorkflow: Workflow | null): UseWorkflowEditorParams {
    return {
        selectedWorkflow,
        editingWorkflowId: 'workflow-1',
        createWorkflow: async () => forbiddenCall('createWorkflow'),
        updateWorkflow: async () => forbiddenCall('updateWorkflow'),
        selectWorkflow: async () => forbiddenCall('selectWorkflow')
    };
}

const Harness: React.FC<{ params: UseWorkflowEditorParams }> = ({ params }) => {
    editor = useWorkflowEditor(params);
    return null;
};

function mount(params: UseWorkflowEditorParams): void {
    act(() => {
        root.render(<Harness params={params} />);
    });
}

// Call a serializer inside act so any setNodes commit is flushed before the
// test reads the hook state. Both serializers return null only when no
// workflow is loaded — that exact null case has its own test below.
function serializeRun(): Record<string, unknown> {
    let raw: Record<string, unknown> | null = null;
    act(() => {
        raw = editor!.serializeRunRaw();
    });
    expect(raw).not.toBeNull();
    return raw!;
}

function serializeCurrent(): Record<string, unknown> {
    let raw: Record<string, unknown> | null = null;
    act(() => {
        raw = editor!.serializeCurrentRaw();
    });
    expect(raw).not.toBeNull();
    return raw!;
}

/** widgets_values of the raw JSON KSampler node (matched by its raw type). */
function rawKSamplerWidgets(raw: Record<string, unknown>): unknown[] {
    const rawNodes = raw.nodes as Array<{ type: string; widgets_values?: unknown[] }>;
    return rawNodes.find((node) => node.type === 'KSampler')!.widgets_values!;
}

/** The editor-tree KSampler (ids are renumbered, the class type is stable). */
function treeKSampler(nodes: UINode[]): UINode {
    return nodes.find((node) => node.classType === 'KSampler')!;
}

/**
 * Stub the CSPRNG read by @presource/comfy seed-control.ts cryptoRandomUnit:
 * high = words[0] >>> 5 (27 bits), low = words[1] >>> 6 (26 bits),
 * unit = (high * 2^26 + low) / 2^53. KSampler's declared max
 * (0xffffffffffffffff) collapses to 2^53-1, so span = 2^53 and the produced
 * seed is exactly high * 2^26 + low. Each call consumes the next words pair.
 */
function stubCryptoUnits(units: ReadonlyArray<readonly [number, number]>): void {
    let call = 0;
    vi.stubGlobal('crypto', {
        getRandomValues: (words: Uint32Array): Uint32Array => {
            const [highWord, lowWord] = units[call];
            call += 1;
            words[0] = highWord;
            words[1] = lowWord;
            return words;
        }
    });
}

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    editor = null;
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    editor = null;
});

describe('useWorkflowEditor — serializeRunRaw executes Control After Generate', () => {
    it('advances an increment seed 41 → 42 in the run document', () => {
        const raw = seedWorkflowRaw('increment');
        mount(paramsFor(workflowWith(raw)));

        const runRaw = serializeRun();

        // Exact widgets_values: only slot 0 changed; slot 1 still carries the
        // mode string the editor round-trips.
        expect(rawKSamplerWidgets(runRaw)).toEqual([42, 'increment', 20, 8, 'euler', 'normal', 1]);
        // The run document is a copy: the loaded page document is untouched.
        expect(rawKSamplerWidgets(raw)).toEqual([41, 'increment', 20, 8, 'euler', 'normal', 1]);
        expect(editor!.rawJson).toBe(raw);
    });

    it('commits the advanced seed to the editor tree, so the next run advances 42 → 43', () => {
        mount(paramsFor(workflowWith(seedWorkflowRaw('increment'))));

        const first = serializeRun();
        expect(rawKSamplerWidgets(first)).toEqual([42, 'increment', 20, 8, 'euler', 'normal', 1]);
        // What the field shows after run 1 is the seed run 1 submitted.
        expect(treeKSampler(editor!.nodes).widgets[0].value).toBe(42);

        // serializeRun advances relative to the committed tree, so run 2 is
        // 42 + 1 — not a repeat of 42 (the original "randomize did nothing" bug).
        const second = serializeRun();
        expect(rawKSamplerWidgets(second)).toEqual([43, 'increment', 20, 8, 'euler', 'normal', 1]);
        expect(treeKSampler(editor!.nodes).widgets[0].value).toBe(43);
    });

    it.each(['keep', 'fixed'] as const)('%s leaves the seed untouched and keeps node identity', (control) => {
        mount(paramsFor(workflowWith(seedWorkflowRaw(control))));

        const beforeNodes = editor!.nodes;
        const beforeKSampler = treeKSampler(beforeNodes);

        const runRaw = serializeRun();

        expect(rawKSamplerWidgets(runRaw)).toEqual([41, control, 20, 8, 'euler', 'normal', 1]);
        // A no-op mode produces zero changes, so the hook skips setNodes and
        // the exact same node objects survive — no re-render churn.
        expect(editor!.nodes).toBe(beforeNodes);
        expect(treeKSampler(editor!.nodes)).toBe(beforeKSampler);
        expect(treeKSampler(editor!.nodes).widgets[0].value).toBe(41);
    });

    it('randomize submits and stores the exact CSPRNG value, a new one per run', () => {
        // Pair 1: high=0, low=12345 → seed 12345. Pair 2: high=0, low=67890
        // → seed 67890. 12345 << 6 = 790080, 67890 << 6 = 4344960.
        stubCryptoUnits([
            [0, 12345 * 64],
            [0, 67890 * 64]
        ]);
        mount(paramsFor(workflowWith(seedWorkflowRaw('randomize'))));

        const first = serializeRun();
        expect(rawKSamplerWidgets(first)).toEqual([12345, 'randomize', 20, 8, 'euler', 'normal', 1]);
        expect(treeKSampler(editor!.nodes).widgets[0].value).toBe(12345);

        const second = serializeRun();
        expect(rawKSamplerWidgets(second)).toEqual([67890, 'randomize', 20, 8, 'euler', 'normal', 1]);
        expect(treeKSampler(editor!.nodes).widgets[0].value).toBe(67890);
    });

    it('returns exactly null when no workflow is loaded', () => {
        mount(paramsFor(null));

        expect(editor!.rawJson).toBeNull();
        expect(editor!.serializeRunRaw()).toBeNull();
        expect(editor!.serializeCurrentRaw()).toBeNull();
    });

    it('does not advance a KSampler seed wired to a real producer node', () => {
        mount(paramsFor(workflowWith(wiredSeedWorkflowRaw())));

        const beforeNodes = editor!.nodes;
        const producer = editor!.nodes.find((node) => node.classType === 'Seed (rgthree)')!;
        const latentSource = editor!.nodes.find((node) => node.classType === 'EmptyLatentImage')!;
        // The tree carries the reason the widget is dead: the prompt input is
        // the producer's link, never widgets_values[0].
        expect(treeKSampler(editor!.nodes).connections).toEqual([
            { name: 'latent_image', type: 'LATENT', sourceNodeId: latentSource.id, sourceSlot: 0, linkId: 30 },
            { name: 'seed', type: 'INT', sourceNodeId: producer.id, sourceSlot: 0, linkId: 10 }
        ]);

        const runRaw = serializeRun();

        // Exact seed and mode unchanged; the tree was not even replaced.
        expect(rawKSamplerWidgets(runRaw)).toEqual([41, 'increment', 20, 8, 'euler', 'normal', 1]);
        expect(editor!.nodes).toBe(beforeNodes);
        expect(treeKSampler(editor!.nodes).widgets[0].value).toBe(41);
    });
});

describe('useWorkflowEditor — serializeCurrentRaw (Save / Clone) never advances a seed', () => {
    it('snapshots an increment seed exactly as the user left it', () => {
        mount(paramsFor(workflowWith(seedWorkflowRaw('increment'))));

        const beforeNodes = editor!.nodes;

        const saveRaw = serializeCurrent();

        expect(rawKSamplerWidgets(saveRaw)).toEqual([41, 'increment', 20, 8, 'euler', 'normal', 1]);
        // Save must also leave the tree — and rawJson — exactly as loaded.
        expect(editor!.nodes).toBe(beforeNodes);
        expect(treeKSampler(editor!.nodes).widgets[0].value).toBe(41);
        expect(rawKSamplerWidgets(editor!.rawJson!)).toEqual([41, 'increment', 20, 8, 'euler', 'normal', 1]);
    });
});
