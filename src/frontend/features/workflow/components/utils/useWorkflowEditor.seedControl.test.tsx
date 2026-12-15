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
//   increment → 42, then 43 on the next run (slot 1 keeps the mode string —
//   increment/decrement are deliberately NOT pinned, see seed-control.ts);
//   keep / fixed → 41 and untouched node identity;
//   randomize → a ONE-SHOT that ends in `keep` (seed-control.ts LOCK RULE):
//   the pass that rolls the seed also rewrites slot 1 to 'keep', so the run
//   document it returns is a fixed point and an immediate second Generate
//   re-submits the SAME seed. Pinned by stubbing the platform CSPRNG that
//   seed-control.ts reads (globalThis.crypto.getRandomValues): the unit pair
//   [0, 12345<<6] produces seed 12345 exactly.
//
// The lock is PER DOCUMENT: the hook never mutates rawJson, so a freshly
// loaded `randomize` document randomizes once again (unit [0, 67890<<6] →
// seed 67890) — nothing about the consumed mode is stored globally.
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

// Tear the current hook instance down and mount a brand-new one on a fresh
// root. Used to prove the randomize lock lives in the committed tree and the
// serialized document — not in any module-level state: a second instance that
// loads the SAME `randomize` raw (rawJson is never mutated) randomizes again.
function remountFresh(params: UseWorkflowEditorParams): void {
    act(() => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mount(params);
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
 * seed is exactly high * 2^26 + low. Each randomized pass consumes one pair;
 * a pass beyond the supplied pairs throws (destructuring undefined), so a
 * one-pair stub also proves that only one random draw happened.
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

    it('randomize submits and stores the exact CSPRNG value, then locks the mode to keep', () => {
        // ONE stub pair: high=0, low=12345 → unit 12345/2^26 → seed exactly
        // 12345. 12345 << 6 = 790080. A second CSPRNG draw would exhaust the
        // array and throw, so a green locked run proves randomize fired once.
        stubCryptoUnits([[0, 12345 * 64]]);
        mount(paramsFor(workflowWith(seedWorkflowRaw('randomize'))));

        const first = serializeRun();
        // The run document is the fixed point the LOCK RULE promises: slot 0
        // is the rolled seed and slot 1 — 'randomize' in the loaded raw — has
        // been rewritten to 'keep' by the same pass (seed-control.ts
        // applySeedControls, the `pinControl` block).
        expect(rawKSamplerWidgets(first)).toEqual([12345, 'keep', 20, 8, 'euler', 'normal', 1]);
        // The committed tree shows exactly what was submitted.
        expect(treeKSampler(editor!.nodes).widgets[0].value).toBe(12345);
        expect(treeKSampler(editor!.nodes).widgets[1].value).toBe('keep');

        // Second Generate: the tree now reads "<seed> + keep", so the SAME
        // seed is submitted again — the "new random seed per run" contract is
        // obsolete.
        const lockedNodes = editor!.nodes;
        const second = serializeRun();
        expect(rawKSamplerWidgets(second)).toEqual([12345, 'keep', 20, 8, 'euler', 'normal', 1]);
        // A keep-only pass reports zero changes, so setNodes is skipped and the
        // committed tree keeps its identity.
        expect(editor!.nodes).toBe(lockedNodes);
        expect(treeKSampler(editor!.nodes).widgets[0].value).toBe(12345);
        expect(treeKSampler(editor!.nodes).widgets[1].value).toBe('keep');
    });

    it('locks per document: a freshly loaded randomize document rolls its own seed', () => {
        // Instance A randomizes once and locks; its single stub pair proves no
        // second draw even though Generate runs twice.
        stubCryptoUnits([[0, 12345 * 64]]);
        mount(paramsFor(workflowWith(seedWorkflowRaw('randomize'))));

        expect(rawKSamplerWidgets(serializeRun())).toEqual([12345, 'keep', 20, 8, 'euler', 'normal', 1]);
        expect(rawKSamplerWidgets(serializeRun())).toEqual([12345, 'keep', 20, 8, 'euler', 'normal', 1]);

        // useWorkflowEditor never mutates rawJson (asserted by the increment
        // test), so a brand-new editor instance loading the SAME `randomize`
        // document is a separate randomize→keep pass: the lock is committed
        // into each document's own tree, never into module state. 67890 << 6
        // = 4344960 → seed exactly 67890.
        stubCryptoUnits([[0, 67890 * 64]]);
        remountFresh(paramsFor(workflowWith(seedWorkflowRaw('randomize'))));

        const freshRun = serializeRun();
        expect(rawKSamplerWidgets(freshRun)).toEqual([67890, 'keep', 20, 8, 'euler', 'normal', 1]);
        expect(treeKSampler(editor!.nodes).widgets[0].value).toBe(67890);
        expect(treeKSampler(editor!.nodes).widgets[1].value).toBe('keep');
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
