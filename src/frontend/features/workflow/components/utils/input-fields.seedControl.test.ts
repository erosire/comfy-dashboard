// =============================================================================
// Task T3 — buildWorkflowWithInputs advances seeds in the viewer's run document
//
// buildWorkflowWithInputs (../utils/input-fields.ts) builds the document the
// result viewer submits as an explicit run `prompt`; it bypasses
// useWorkflowEditor.serializeRunRaw, so it must execute "Control After
// Generate" itself: applySeedControls(nodes) (@presource/comfy
// src/node/seed-control.ts) runs BEFORE applyWidgetEditsToRaw (input-fields.ts
// :119-123), leaving the advanced seed in the exact document the pod receives.
//
// Fixture: a v1 graph CLIPTextEncode (the marked string Input) → KSampler →
// VAEDecode → PreviewImage, KSampler widgets_values
// [41, <control>, 20, 8, 'euler', 'normal', 1]. The graph is wired so
// sortNodesDeep keeps every node (unlinked nodes are discarded before the
// editor tree exists). The data URI is fed into the CLIPTextEncode `text`
// widget (key "1:text" after renumbering) — never into the seed.
//
// LOCK RULE (seed-control.ts:45-58, applySeedControls:477-516): a `randomize`
// pass generates the seed AND rewrites that node's control-mode widget to
// exactly `'keep'` in the SAME tree it returns. buildWorkflowWithInputs writes
// that tree back with applyWidgetEditsToRaw (workflow-serialize.ts:34-39 writes
// every widget value by index), so the RETURNED document carries
// `<generated seed>, 'keep'` — the fixed point a generation restored from its
// image needs — while the INPUT `raw` argument keeps `'randomize'` untouched.
// `increment` / `decrement` are NOT pinned, and `keep` / `fixed` are left
// byte-identical (seed-control.ts:488-492).
//
// Every assertion is an exact value:
//   increment → KSampler [42, 'increment', ...]; keep/fixed → [41, <mode>, ...];
//   decrement → [40, 'decrement', ...];
//   randomize → pinned by stubbing the platform CSPRNG seed-control.ts reads
//   (globalThis.crypto.getRandomValues): unit pairs [0, 12345<<6] and
//   [0, 67890<<6] produce the exact seeds 12345 and 67890 — one fresh value
//   per call, even though both calls start from the same raw document, and the
//   control slot in each RETURNED document is exactly 'keep'.
// =============================================================================

import { afterEach, describe, expect, it, vi } from 'vitest';
import { dataClone } from '@presource/core';
import { parseWorkflowJson, renumberNodes, sortNodesDeep } from '@presource/comfy';
import { buildWorkflowWithInputs } from './input-fields';
import { collectPromptWidgets, promptWidgetKey } from './prompt-fields';

/** The data URI the viewer feeds into every marked string-valued Input. */
const DATA_URI = 'data:image/png;base64,aGVsbG8=';

/** Raw workflow node as it lives in the returned document (matched by `type`). */
type RawNode = Record<string, unknown> & { type: string; widgets_values?: unknown[] };

// ── Fixture ─────────────────────────────────────────────────────────

/**
 * A minimal v1 workflow with one KSampler and one marked-able string widget.
 *
 * Links (50/20/40) exist so sortNodesDeep keeps all four nodes in execution
 * order: CLIPTextEncode (seed, no incoming) → KSampler (positive) →
 * VAEDecode (samples) → PreviewImage (images). KSampler's seed is NOT wired
 * to a producer, so resolveSeedControls participates it.
 */
function makeWorkflow(control: string): Record<string, unknown> {
    return {
        version: 1,
        nodes: [
            {
                id: 1,
                type: 'CLIPTextEncode',
                pos: [0, 0],
                size: [200, 100],
                flags: {},
                order: 0,
                mode: 0,
                properties: {},
                inputs: [],
                outputs: [{ name: 'CONDITIONING', type: 'CONDITIONING', links: [50], slot_index: 0 }],
                widgets_values: ['']
            },
            {
                id: 2,
                type: 'KSampler',
                pos: [0, 0],
                size: [200, 100],
                flags: {},
                order: 1,
                mode: 0,
                properties: {},
                inputs: [{ name: 'positive', type: 'CONDITIONING', link: 50 }],
                outputs: [{ name: 'LATENT', type: 'LATENT', links: [20], slot_index: 0 }],
                widgets_values: [41, control, 20, 8, 'euler', 'normal', 1]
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
                inputs: [{ name: 'samples', type: 'LATENT', link: 20 }],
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
            { id: 50, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0, type: 'CONDITIONING' },
            { id: 20, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0, type: 'LATENT' },
            { id: 40, origin_id: 3, origin_slot: 0, target_id: 4, target_slot: 0, type: 'IMAGE' }
        ]
    };
}

// ── Helpers ─────────────────────────────────────────────────────────

/**
 * Stable key of the CLIPTextEncode `text` widget, resolved through the exact
 * pipeline readSavedInputFields (input-fields.ts:37-46) validates against:
 * parse → deep sort → renumber, then collectPromptWidgets/promptWidgetKey.
 */
function textInputKey(raw: Record<string, unknown>): string {
    const nodes = renumberNodes(sortNodesDeep(parseWorkflowJson(raw)));
    for (const ref of collectPromptWidgets(nodes).values()) {
        if (ref.node.classType === 'CLIPTextEncode' && ref.widget.index === 0) {
            return promptWidgetKey(ref.node, ref.widget);
        }
    }
    throw new Error('CLIPTextEncode text widget not found');
}

/** Store the text widget's key as the workflow's only Input marking. */
function markTextInput(raw: Record<string, unknown>): void {
    const key = textInputKey(raw);
    // Exact key: renumbering orders CLIPTextEncode first (id "1") and its only
    // registry widget is `text` (CLIPTextEncode.ts:12-22). If this drifts the
    // marking would not resolve and buildWorkflowWithInputs would return null,
    // so pin the key rather than letting a different one silently pass.
    expect(key).toBe('1:text');
    raw.extra = { inputFields: [key] };
}

/** Raw nodes of the returned document, in workflow-format shape. */
function rawNodesOf(doc: Record<string, unknown>): RawNode[] {
    return doc.nodes as RawNode[];
}

/** The document's raw node of a given workflow type. */
function nodeOfType(doc: Record<string, unknown>, type: string): RawNode {
    return rawNodesOf(doc).find((node) => node.type === type)!;
}

/** Exact widgets_values array of the document's KSampler. */
function ksamplerWidgets(doc: Record<string, unknown>): unknown[] {
    return nodeOfType(doc, 'KSampler').widgets_values!;
}

/** Exact widgets_values array of the document's marked CLIPTextEncode. */
function clipWidgets(doc: Record<string, unknown>): unknown[] {
    return nodeOfType(doc, 'CLIPTextEncode').widgets_values!;
}

/**
 * Stub the CSPRNG read by @presource/comfy seed-control.ts cryptoRandomUnit
 * (seed-control.ts:135-143): high = words[0] >>> 5 (27 bits), low =
 * words[1] >>> 6 (26 bits), unit = (high * 2^26 + low) / 2^53. KSampler's
 * declared max (0xffffffffffffffff) collapses to 2^53-1, so span = 2^53 and
 * the produced seed is exactly high * 2^26 + low. Each applySeedControls pass
 * consumes the next words pair; running out of pairs throws (loud failure).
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

// Every test stubs globalThis.crypto for randomize; restore the real jsdom
// CSPRNG so a leak cannot influence another file's ordering.
afterEach(() => {
    vi.unstubAllGlobals();
});

describe('buildWorkflowWithInputs executes Control After Generate on the run document', () => {
    // ── 1. increment ───────────────────────────────────────────────────

    it('increment: KSampler seed 41 → exactly 42 and the data URI lands in the marked widget', () => {
        const raw = makeWorkflow('increment');
        markTextInput(raw);
        // Pre-call snapshot taken AFTER marking, so the deep-equal covers the
        // whole argument the caller handed over (extra.inputFields included).
        const before = dataClone(raw);
        // Array identity of the stored seed slot, captured before the call.
        const rawSeedValues = ksamplerWidgets(raw);

        const doc = buildWorkflowWithInputs(raw, DATA_URI)!;

        // Exact KSampler widgets_values: only slot 0 (seed) advanced; the
        // control string and every other widget keep their stored values —
        // `increment` is deliberately NOT pinned to `keep` (seed-control.ts:
        // 56-58), unlike randomize.
        expect(ksamplerWidgets(doc)).toEqual([42, 'increment', 20, 8, 'euler', 'normal', 1]);
        // The injected data URI is in the marked string widget, not the seed.
        expect(clipWidgets(doc)).toEqual([DATA_URI]);
        // The run document is a copy — its seed array is not the stored one.
        expect(ksamplerWidgets(doc)).not.toBe(rawSeedValues);
        // The INPUT raw argument is untouched: deep-equal to the pre-call
        // clone, and its widgets_values array is the very same object.
        expect(raw).toEqual(before);
        expect(ksamplerWidgets(raw)).toBe(rawSeedValues);
        // Markings ride through to the run document unchanged.
        expect(doc.extra).toEqual({ inputFields: ['1:text'] });
    });

    // ── 2. keep / fixed (no-op aliases) ────────────────────────────────

    it.each(['keep', 'fixed'] as const)('%s: the KSampler seed stays exactly 41', (control) => {
        const raw = makeWorkflow(control);
        markTextInput(raw);
        const before = dataClone(raw);

        const doc = buildWorkflowWithInputs(raw, DATA_URI)!;

        // Both spellings are the same no-op — ComfyUI stores `fixed`, this
        // registry lists `keep` (seed-control.ts:64-100).
        expect(ksamplerWidgets(doc)).toEqual([41, control, 20, 8, 'euler', 'normal', 1]);
        // The Input feeding still happens for a no-op seed mode.
        expect(clipWidgets(doc)).toEqual([DATA_URI]);
        expect(raw).toEqual(before);
    });

    // ── 3. decrement ───────────────────────────────────────────────────

    it('decrement: KSampler seed 41 → exactly 40', () => {
        const raw = makeWorkflow('decrement');
        markTextInput(raw);
        const before = dataClone(raw);

        const doc = buildWorkflowWithInputs(raw, DATA_URI)!;

        // Not pinned either: the control slot stays `'decrement'` so the
        // caller's tree keeps walking the seed across runs (seed-control.ts:
        // 56-58).
        expect(ksamplerWidgets(doc)).toEqual([40, 'decrement', 20, 8, 'euler', 'normal', 1]);
        expect(clipWidgets(doc)).toEqual([DATA_URI]);
        expect(raw).toEqual(before);
    });

    // ── 4. randomize (pinned CSPRNG) ───────────────────────────────────

    it('randomize: submits the exact CSPRNG seed, pins the control to keep, and randomizes again on the next call', () => {
        // Pair 1 → high 0, low 12345 ⇒ seed 12345.
        // Pair 2 → high 0, low 67890 ⇒ seed 67890.
        // 12345 << 6 = 790080, 67890 << 6 = 4344960.
        stubCryptoUnits([
            [0, 12345 * 64],
            [0, 67890 * 64]
        ]);
        const raw = makeWorkflow('randomize');
        markTextInput(raw);
        const before = dataClone(raw);

        // First call: exactly the first stubbed unit survives as the seed, and
        // the control slot the document submits is the LOCKED `'keep'`
        // (seed-control.ts:477-516) — never the stored `'randomize'`.
        const first = buildWorkflowWithInputs(raw, DATA_URI)!;
        expect(ksamplerWidgets(first)).toEqual([12345, 'keep', 20, 8, 'euler', 'normal', 1]);
        expect(clipWidgets(first)).toEqual([DATA_URI]);

        // Second call over the SAME raw document (the viewer re-feeds a run
        // per viewed media): the stored document still says `'randomize'`, so
        // a different stubbed unit yields a different exact seed — proving each
        // call executes randomize instead of re-submitting the stored 41 (a
        // `keep`-pinned document would have replayed 12345 here) — and this
        // document is pinned to `'keep'` too.
        const second = buildWorkflowWithInputs(raw, DATA_URI)!;
        expect(ksamplerWidgets(second)).toEqual([67890, 'keep', 20, 8, 'euler', 'normal', 1]);
        expect(clipWidgets(second)).toEqual([DATA_URI]);

        // Neither run mutated the stored workflow — its control slot still
        // reads `'randomize'`, which is why the second call randomized at all.
        expect(ksamplerWidgets(raw)).toEqual([41, 'randomize', 20, 8, 'euler', 'normal', 1]);
        expect(raw).toEqual(before);
    });

    // ── 5. randomize → returned document is a fixed point ──────────────

    it('randomize: the returned document is a fixed point — keep is pinned twice and the raw argument never changes', () => {
        // Exactly two pairs for exactly two randomize passes. A third pass
        // would read units[2] === undefined and throw inside the stub, so this
        // also proves the resubmission below consumes NO randomness at all.
        stubCryptoUnits([
            [0, 12345 * 64],
            [0, 67890 * 64]
        ]);
        const raw = makeWorkflow('randomize');
        markTextInput(raw);
        const before = dataClone(raw);

        // Both calls start from the SAME untouched raw (`'randomize'` stored),
        // so both generate a fresh seed and both pin the control to `'keep'`.
        const first = buildWorkflowWithInputs(raw, DATA_URI)!;
        const second = buildWorkflowWithInputs(raw, DATA_URI)!;
        expect(ksamplerWidgets(first)).toEqual([12345, 'keep', 20, 8, 'euler', 'normal', 1]);
        expect(ksamplerWidgets(second)).toEqual([67890, 'keep', 20, 8, 'euler', 'normal', 1]);

        // Fixed point at the widget level: feeding the FIRST output back in as
        // `raw` (what "restore the json from an image then run it" does) keeps
        // the exact seed 12345 — the pinned `'keep'` never advances it, and the
        // stub above is not consumed a third time because it cannot be.
        const resubmitted = buildWorkflowWithInputs(first, DATA_URI)!;
        expect(ksamplerWidgets(resubmitted)).toEqual([12345, 'keep', 20, 8, 'euler', 'normal', 1]);
        expect(clipWidgets(resubmitted)).toEqual([DATA_URI]);

        // The caller's stored document survived all three builds byte-identical
        // (deep-equal to the clone taken before the first call), so the lock is
        // applied to COPIES only.
        expect(raw).toEqual(before);
        expect(ksamplerWidgets(raw)).toEqual([41, 'randomize', 20, 8, 'euler', 'normal', 1]);
    });

    // ── 6. no Input markings ───────────────────────────────────────────

    it('returns exactly null when extra.inputFields is absent', () => {
        const raw = makeWorkflow('increment');

        expect(buildWorkflowWithInputs(raw, DATA_URI)).toBeNull();
    });

    it('returns exactly null when extra.inputFields is empty', () => {
        const raw = makeWorkflow('increment');
        raw.extra = { inputFields: [] };

        expect(buildWorkflowWithInputs(raw, DATA_URI)).toBeNull();
    });
});
