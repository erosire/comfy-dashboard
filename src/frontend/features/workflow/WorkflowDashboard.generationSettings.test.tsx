// =============================================================================
// Generation settings — full composition tests
//
// Mounts the REAL <App /> (like WorkflowDashboard.viewerMobileDelete) and
// mocks only the API module boundary. Pins the wiring the dialog cannot see:
//
//   1. The OUTPUT list row's far-right ||| grip opens settings for the RIGHT
//      generation, seeded with its name/tags/details.
//   2. Save applies the trimmed title first and then one tag PUT per changed
//      image result, with the exact API arguments; the store mirrors the
//      responses so reopening the dialog shows the persisted values.
//   3. Saving with no changes sends NO request and just closes.
//   4. A tag PUT failure after a successful title PUT keeps the dialog open
//      with the explicit error (the title change is already visible), never a
//      silent partial success.
//   5. A failed generation's settings have no name editor; its partial image
//      tags still save and no title request is sent.
//   6. Restore fetches THIS generation's stored snapshot and applies it to the
//      EDITOR UI ONLY (no backend write): the restored three-node graph is
//      visible, the PROMPT tab keeps valid current key + label and drops the
//      invalid ones, and no workflow/generation mutation API runs. The
//      workflow's own Save is then the FIRST writer and sends exactly the
//      restored raw (snapshot + reconciled prompt metadata) through
//      updateWorkflow.
//   7. A restore whose snapshot fetch/parse fails keeps the dialog open with
//      the error, runs no mutation, and leaves the prior editor UI untouched —
//      an empty `{}` document can never wipe the editor.
// =============================================================================

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { App } from '../../App';
import { createWorkflow, fetchGeneration, updateGeneration, updateGenerationResultTags, updateWorkflow } from '../../api';

const BASE_URL = 'http://api.example/v1/comfy';

const fixtures = vi.hoisted(() => {
    const WORKFLOW_ID = 'wf-settings-1';
    const GENERATION_ID = 'gen-a';
    const FAILED_GENERATION_ID = 'gen-failed';

    const WORKFLOW_META: import('../../api').WorkflowMeta = {
        id: WORKFLOW_ID,
        name: 'Settings runner',
        nodeCount: 2,
        createdDate: '2026-10-06T00:00:00.000Z',
        modifiedDate: '2026-10-06T00:00:00.000Z'
    };

    const WORKFLOW_RAW: Record<string, unknown> = {
        version: 1,
        nodes: [
            {
                id: 7,
                type: 'UniversalDataToImage',
                pos: [0, 0],
                size: [200, 100],
                flags: {},
                order: 0,
                mode: 0,
                properties: {},
                inputs: [],
                outputs: [{ name: 'image', type: 'IMAGE', links: [1], slot_index: 0 }],
                // TWO widgets so this workflow can select a prompt key the
                // restored snapshot no longer offers. Node 7 renumbers to 1
                // (execution order), so widget 0 is registry-named `data_uri`
                // (key "1:data_uri") and widget 1 has no registry name and
                // falls back to "1:widget_1".
                widgets_values: ['', 'current-only']
            },
            {
                id: 901,
                type: 'PreviewImage',
                pos: [0, 0],
                size: [200, 100],
                flags: {},
                order: 1,
                mode: 0,
                properties: {},
                inputs: [{ name: 'images', type: 'IMAGE', link: 1 }],
                outputs: []
            }
        ],
        links: [{ id: 1, origin_id: 7, origin_slot: 0, target_id: 901, target_slot: 0, type: 'IMAGE' }],
        // The CURRENT PROMPT-tab state. "1:data_uri" also resolves in the
        // restored snapshot (it keeps a data_uri widget on the renumbered
        // node 1) so it must survive together with its label; "1:widget_1"
        // and its label have no matching widget there and must disappear.
        extra: {
            promptFields: ['1:data_uri', '1:widget_1'],
            promptFieldLabels: { '1:data_uri': 'Prompt', '1:widget_1': 'Stale label' }
        }
    };

    // The settings target generation's stored `prompt`: a DIFFERENT, valid v1
    // document (a linked THREE-node chain — UDI → ImageScale → PreviewImage —
    // with no `current-only` widget). Proof that the current raw is REPLACED in
    // the editor and that renumbering gives its first node id 1, where
    // `data_uri` resolves but `widget_1` does not. The extra node makes the
    // restored structure visible in the JSON tab (cloud-node-3) where the
    // current workflow only has two. Links are required: the load pipeline
    // (sortNodesDeep) discards nodes with no links at all, since ComfyUI never
    // executes them.
    const RESTORED_RAW: Record<string, unknown> = {
        version: 1,
        nodes: [
            {
                id: 42,
                type: 'UniversalDataToImage',
                pos: [10, 20],
                size: [300, 120],
                flags: {},
                order: 0,
                mode: 0,
                properties: {},
                inputs: [],
                outputs: [{ name: 'image', type: 'IMAGE', links: [5], slot_index: 0 }],
                widgets_values: ['data:image/png;base64,restored']
            },
            {
                id: 43,
                type: 'ImageScale',
                pos: [10, 160],
                size: [300, 120],
                flags: {},
                order: 1,
                mode: 0,
                properties: {},
                inputs: [{ name: 'image', type: 'IMAGE', link: 5 }],
                outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [6], slot_index: 0 }],
                widgets_values: ['nearest-exact', 512, 512, 'disabled']
            },
            {
                id: 44,
                type: 'PreviewImage',
                pos: [10, 300],
                size: [300, 120],
                flags: {},
                order: 2,
                mode: 0,
                properties: {},
                inputs: [{ name: 'images', type: 'IMAGE', link: 6 }],
                outputs: []
            }
        ],
        links: [
            { id: 5, origin_id: 42, origin_slot: 0, target_id: 43, target_slot: 0, type: 'IMAGE' },
            { id: 6, origin_id: 43, origin_slot: 0, target_id: 44, target_slot: 0, type: 'IMAGE' }
        ]
    };

    // What the workflow's own Save must write once the restored document is on
    // the page: the snapshot unchanged (widgets/modes round-trip identically)
    // EXCEPT the reconciled prompt metadata — valid key + label kept, invalid
    // pair gone. Restore itself never sends this; Save does.
    const EXPECTED_RESTORED_RAW: Record<string, unknown> = {
        ...RESTORED_RAW,
        extra: {
            promptFields: ['1:data_uri'],
            promptFieldLabels: { '1:data_uri': 'Prompt' }
        }
    };

    const WORKFLOW_DETAIL: import('../../api').Workflow = {
        ...WORKFLOW_META,
        nodes: [],
        raw: WORKFLOW_RAW
    };

    const GENERATION: import('../../api').GenerationSummary = {
        id: GENERATION_ID,
        title: 'Old label',
        status: 'completed',
        createdDate: '2026-10-06T00:00:00.000Z',
        completedDate: '2026-10-06T00:00:10.000Z',
        generatedTime: '10.0s',
        error: null,
        resultCount: 2,
        resultItems: [
            { type: 'image', mimeType: 'image/png', size: 1, nodeId: '901', tags: ['existing'] },
            { type: 'image', mimeType: 'image/png', size: 1, nodeId: '901' }
        ],
        podUrl: 'https://pod.example',
        promptId: 'prompt-1'
    };

    // Failed run with a partial image result — tags stay editable, name does not.
    const FAILED_GENERATION: import('../../api').GenerationSummary = {
        id: FAILED_GENERATION_ID,
        title: 'Broken label',
        status: 'failed',
        createdDate: '2026-10-06T00:00:00.000Z',
        completedDate: null,
        generatedTime: null,
        error: 'KSampler exploded',
        resultCount: 1,
        resultItems: [{ type: 'image', mimeType: 'image/png', size: 1, nodeId: '901', tags: ['partial'] }]
    };

    const GENERATION_ENTRY: import('../../api').GenerationEntry = {
        id: GENERATION_ID,
        title: 'Old label',
        status: 'completed',
        createdDate: GENERATION.createdDate,
        completedDate: GENERATION.completedDate,
        generatedTime: GENERATION.generatedTime,
        error: null,
        prompt: {},
        result: []
    };

    return {
        WORKFLOW_ID,
        GENERATION_ID,
        FAILED_GENERATION_ID,
        WORKFLOW_META,
        WORKFLOW_DETAIL,
        WORKFLOW_RAW,
        GENERATION,
        FAILED_GENERATION,
        GENERATION_ENTRY,
        RESTORED_RAW,
        EXPECTED_RESTORED_RAW
    };
});

vi.mock('../../api', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../api')>();
    return {
        ...actual,
        fetchWorkflows: vi.fn(async () => ({ workflows: [fixtures.WORKFLOW_META] })),
        fetchWorkflow: vi.fn(async () => ({ workflow: fixtures.WORKFLOW_DETAIL })),
        cloudListPods: vi.fn(async () => ({ available_gpus: [], pods: [] })),
        fetchGenerations: vi.fn(async () => ({
            generations: [fixtures.GENERATION, fixtures.FAILED_GENERATION]
        })),
        // Restore's snapshot source: the settings target generation's full
        // entry, whose `prompt` is the lossless document applied to the editor.
        fetchGeneration: vi.fn(async (_baseUrl: string, _workflowId: string, generateId: string) => ({
            generation: {
                ...fixtures.GENERATION_ENTRY,
                id: generateId,
                prompt: fixtures.RESTORED_RAW
            }
        })),
        // The workflow Save echoes the body's raw, exactly as the server
        // merges it, so the store mirror re-loads the saved document.
        updateWorkflow: vi.fn(
            async (
                _baseUrl: string,
                id: string,
                body: { raw?: Record<string, unknown> }
            ) => ({
                workflow: {
                    ...fixtures.WORKFLOW_DETAIL,
                    id,
                    raw: body.raw ?? fixtures.WORKFLOW_RAW
                }
            })
        ),
        // Restore must never create a workflow (that is Fork's behavior).
        createWorkflow: vi.fn(async () => ({ workflow: fixtures.WORKFLOW_META })),
        updateGeneration: vi.fn(
            async (_baseUrl: string, _workflowId: string, generateId: string, body: { title: string }) => ({
                generation: { ...fixtures.GENERATION_ENTRY, id: generateId, title: body.title }
            })
        ),
        updateGenerationResultTags: vi.fn(
            async (
                _baseUrl: string,
                _workflowId: string,
                generateId: string,
                resultIndex: number,
                tags: string[]
            ) => ({ generationId: generateId, resultIndex, tags })
        )
    };
});

// ── Mount harness ───────────────────────────────────────────────────────

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function stubMatchMedia(): void {
    vi.stubGlobal(
        'matchMedia',
        (query: string) =>
            ({
                matches: query.includes('max-width: 767px'),
                media: query,
                onchange: null,
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
                addListener: vi.fn(),
                removeListener: vi.fn(),
                dispatchEvent: vi.fn()
            }) as unknown as MediaQueryList
    );
}

beforeAll(() => {
    Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    localStorage.clear();
    localStorage.setItem('comfyDashboard:selectedId', fixtures.WORKFLOW_ID);
    vi.stubGlobal('alert', vi.fn());
    stubMatchMedia();
    vi.clearAllMocks();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    localStorage.clear();
});

async function flushAsync(): Promise<void> {
    await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
    });
}

async function renderApp(): Promise<void> {
    await act(async () => {
        root.render(<App configOverrides={{ baseUrl: BASE_URL }} />);
        await Promise.resolve();
    });
    await flushAsync();
    await flushAsync();
}

function byTestId(testId: string): HTMLElement | null {
    return container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function click(el: Element | null): void {
    expect(el, 'expected element to exist').toBeTruthy();
    act(() => {
        el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
}

async function clickAndFlush(el: Element | null): Promise<void> {
    expect(el, 'expected element to exist').toBeTruthy();
    await act(async () => {
        el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
    });
    await flushAsync();
}

function inputByTestId(testId: string): HTMLInputElement {
    const el = container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
    expect(el, `input ${testId} missing`).toBeTruthy();
    return el!;
}

function typeInto(input: HTMLInputElement, value: string): void {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
        setValue.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

async function openResultsAndSettings(generationId: string): Promise<void> {
    await renderApp();
    click(byTestId('tab-results'));
    click(byTestId(`gen-settings-${generationId}`));
    expect(byTestId('generation-settings-dialog')).toBeTruthy();
    // The real trigger click must leave focus INSIDE the modal: the dialog
    // panel takes it on mount, never the row's ||| grip behind the overlay.
    expect(document.activeElement).toBe(byTestId('generation-settings-panel'));
}

describe('WorkflowDashboard generation settings', () => {
    it('opens the correct generation, saves title + changed tags, and mirrors them back', async () => {
        await openResultsAndSettings(fixtures.GENERATION_ID);

        // Seed values from the clicked generation.
        expect(inputByTestId('generation-settings-name').value).toBe('Old label');
        expect(inputByTestId('generation-tag-input-0').value).toBe('existing');
        expect(inputByTestId('generation-tag-input-1').value).toBe('');

        typeInto(inputByTestId('generation-settings-name'), '  New label  ');
        typeInto(inputByTestId('generation-tag-input-0'), ' Portrait , night ');
        typeInto(inputByTestId('generation-tag-input-1'), 'clear');

        await clickAndFlush(byTestId('generation-settings-save'));

        // Title first, then result 0, then result 1 — exact API contract.
        expect(vi.mocked(updateGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.GENERATION_ID, { title: 'New label' }]
        ]);
        expect(vi.mocked(updateGenerationResultTags).mock.calls).toEqual([
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.GENERATION_ID, 0, ['Portrait', 'night']],
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.GENERATION_ID, 1, ['clear']]
        ]);
        expect(byTestId('generation-settings-dialog')).toBeNull();
        expect(byTestId(`gen-rename-${fixtures.GENERATION_ID}`)?.textContent).toBe(
            'New label (10.0s)'
        );

        // Reopening reads the mirrored store state: normalized tags and the
        // server-returned title, not the raw drafts.
        click(byTestId(`gen-settings-${fixtures.GENERATION_ID}`));
        expect(inputByTestId('generation-settings-name').value).toBe('New label');
        expect(inputByTestId('generation-tag-input-0').value).toBe('Portrait, night');
        expect(inputByTestId('generation-tag-input-1').value).toBe('clear');

        // Saving unchanged fields issues NO further requests and closes.
        await clickAndFlush(byTestId('generation-settings-save'));
        expect(vi.mocked(updateGeneration)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(updateGenerationResultTags)).toHaveBeenCalledTimes(2);
        expect(byTestId('generation-settings-dialog')).toBeNull();
    });

    it('closes on Escape dispatched from the initially focused panel without saving', async () => {
        await openResultsAndSettings(fixtures.GENERATION_ID);

        const focused = document.activeElement as HTMLElement;
        expect(focused).toBe(byTestId('generation-settings-panel'));
        act(() => {
            focused.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });

        expect(byTestId('generation-settings-dialog')).toBeNull();
        expect(vi.mocked(updateGeneration)).not.toHaveBeenCalled();
        expect(vi.mocked(updateGenerationResultTags)).not.toHaveBeenCalled();
    });

    it('keeps the first successful tag echo when the second tag update fails, without extra calls', async () => {
        vi.mocked(updateGenerationResultTags)
            // Result 0 succeeds and the server normalizes the spelling.
            .mockImplementationOnce(async (_baseUrl, _workflowId, generateId, resultIndex) => ({
                generationId: generateId,
                resultIndex,
                tags: ['ServerFirst']
            }))
            // Result 1 then fails — the dialog must keep the partial success.
            .mockRejectedValueOnce(new Error('server rejected second tags'));

        await openResultsAndSettings(fixtures.GENERATION_ID);

        typeInto(inputByTestId('generation-tag-input-0'), 'first-tag');
        typeInto(inputByTestId('generation-tag-input-1'), 'second-tag');
        await clickAndFlush(byTestId('generation-settings-save'));

        // Exactly the two changed image results, in order; the title was
        // unchanged so no unrelated update-generation call is made.
        expect(vi.mocked(updateGeneration)).not.toHaveBeenCalled();
        expect(vi.mocked(updateGenerationResultTags).mock.calls).toEqual([
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.GENERATION_ID, 0, ['first-tag']],
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.GENERATION_ID, 1, ['second-tag']]
        ]);
        expect(byTestId('generation-settings-error')!.textContent).toBe(
            'Failed to save generation settings: server rejected second tags'
        );
        expect(byTestId('generation-settings-dialog')).toBeTruthy();

        // The FIRST server echo is already in app state: reopening shows the
        // normalized tag; the failed second result keeps its original empty
        // set. No retry/no extra API call happened on close (backdrop click —
        // Cancel no longer exists).
        click(byTestId('generation-settings-dialog'));
        expect(byTestId('generation-settings-dialog')).toBeNull();
        click(byTestId(`gen-settings-${fixtures.GENERATION_ID}`));
        expect(inputByTestId('generation-tag-input-0').value).toBe('ServerFirst');
        expect(inputByTestId('generation-tag-input-1').value).toBe('');
        expect(vi.mocked(updateGenerationResultTags)).toHaveBeenCalledTimes(2);
        expect(vi.mocked(updateGeneration)).not.toHaveBeenCalled();
    });

    it('keeps the dialog open with the error when a tag update fails after the title saved', async () => {
        vi.mocked(updateGenerationResultTags).mockRejectedValueOnce(new Error('server rejected tags'));

        await openResultsAndSettings(fixtures.GENERATION_ID);

        typeInto(inputByTestId('generation-settings-name'), 'Renamed');
        typeInto(inputByTestId('generation-tag-input-1'), 'new-tag');
        await clickAndFlush(byTestId('generation-settings-save'));

        expect(vi.mocked(updateGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.GENERATION_ID, { title: 'Renamed' }]
        ]);
        expect(vi.mocked(updateGenerationResultTags).mock.calls).toEqual([
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.GENERATION_ID, 1, ['new-tag']]
        ]);

        // Explicit failure, dialog stays open, and the successful title edit
        // is already reflected in the OUTPUT pane behind the modal.
        expect(byTestId('generation-settings-error')!.textContent).toBe(
            'Failed to save generation settings: server rejected tags'
        );
        expect(byTestId('generation-settings-dialog')).toBeTruthy();
        expect(byTestId(`gen-rename-${fixtures.GENERATION_ID}`)?.textContent).toBe(
            'Renamed (10.0s)'
        );
    });

    it('never renders the name editor for a failed generation; tags still save alone', async () => {
        await openResultsAndSettings(fixtures.FAILED_GENERATION_ID);

        expect(byTestId('generation-settings-name')).toBeNull();
        expect(byTestId('generation-settings-name-readonly')!.textContent).toBe('Broken label');
        expect(inputByTestId('generation-tag-input-0').value).toBe('partial');

        typeInto(inputByTestId('generation-tag-input-0'), 'salvaged');
        await clickAndFlush(byTestId('generation-settings-save'));

        // No title request at all; only the result tags change.
        expect(vi.mocked(updateGeneration)).not.toHaveBeenCalled();
        expect(vi.mocked(updateGenerationResultTags).mock.calls).toEqual([
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.FAILED_GENERATION_ID, 0, ['salvaged']]
        ]);
        expect(byTestId('generation-settings-dialog')).toBeNull();
    });
});

// The workflow editor's OWN Save (WorkflowActionBar) — distinct from the
// settings modal's Save (generation name/tags). Identified by its title.
function saveWorkflowButton(): HTMLElement | null {
    return container.querySelector<HTMLElement>('button[title="Save changes to the workflow"]');
}

describe('WorkflowDashboard generation settings — restore', () => {
    it('applies the target generation snapshot to the editor UI only; the workflow Save persists it', async () => {
        await openResultsAndSettings(fixtures.GENERATION_ID);

        // Pre-state: the current workflow's PROMPT tab holds BOTH keys —
        // "1:data_uri" (also present in the restored snapshot) and
        // "1:widget_1" (absent there) — and the JSON tab has only its two
        // nodes (the restored snapshot has three).
        click(byTestId('tab-prompt'));
        expect(byTestId('prompt-field-1:data_uri')).toBeTruthy();
        expect(inputByTestId('prompt-field-label-1:data_uri').value).toBe('Prompt');
        expect(byTestId('prompt-field-1:widget_1')).toBeTruthy();
        expect(inputByTestId('prompt-field-label-1:widget_1').value).toBe('Stale label');
        click(byTestId('tab-json'));
        expect(byTestId('cloud-node-1')).toBeTruthy();
        expect(byTestId('cloud-node-2')).toBeTruthy();
        expect(byTestId('cloud-node-3')).toBeNull();
        click(byTestId('tab-results'));

        await clickAndFlush(byTestId('generation-settings-restore'));

        // The RIGHT generation snapshot was fetched, for the selected workflow.
        expect(vi.mocked(fetchGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.GENERATION_ID]
        ]);
        // Restore is UI-ONLY: no workflow or generation mutation ran, even
        // after the action fully settled and the modal dismissed.
        expect(vi.mocked(updateWorkflow)).not.toHaveBeenCalled();
        expect(vi.mocked(createWorkflow)).not.toHaveBeenCalled();
        expect(vi.mocked(updateGeneration)).not.toHaveBeenCalled();
        expect(vi.mocked(updateGenerationResultTags)).not.toHaveBeenCalled();

        // Success dismisses the settings modal so the user can review the
        // restored editor and use its Save.
        expect(byTestId('generation-settings-dialog')).toBeNull();

        // Restored PROMPT state: the tab is active with ONLY the valid key,
        // keeping the current label; the invalid key and its label are gone
        // from state, counts and rendering.
        expect(byTestId('tab-prompt')!.getAttribute('aria-selected')).toBe('true');
        expect(inputByTestId('prompt-field-label-1:data_uri').value).toBe('Prompt');
        expect(byTestId('prompt-field-1:widget_1')).toBeNull();
        expect(container.querySelectorAll('[data-testid^="prompt-field-1:"]').length).toBe(1);

        // The restored GRAPH loaded in the editor: the JSON tab now renders
        // the snapshot's three-node chain (cloud-node-3 did not exist before).
        click(byTestId('tab-json'));
        expect(byTestId('cloud-node-1')).toBeTruthy();
        expect(byTestId('cloud-node-2')).toBeTruthy();
        expect(byTestId('cloud-node-3')).toBeTruthy();
        // Still nothing persisted at this point.
        expect(vi.mocked(updateWorkflow)).not.toHaveBeenCalled();

        // The workflow's OWN Save is the FIRST (and only) writer: it
        // serializes the restored graph + reconciled prompt metadata and sends
        // exactly the expected restored raw.
        await clickAndFlush(saveWorkflowButton());
        expect(vi.mocked(updateWorkflow).mock.calls).toEqual([
            [`${BASE_URL}/workflows`, fixtures.WORKFLOW_ID, { raw: fixtures.EXPECTED_RESTORED_RAW }]
        ]);
        // Saving the workflow never turns into a generation-settings write or
        // a create.
        expect(vi.mocked(updateGeneration)).not.toHaveBeenCalled();
        expect(vi.mocked(updateGenerationResultTags)).not.toHaveBeenCalled();
        expect(vi.mocked(createWorkflow)).not.toHaveBeenCalled();
    });

    it('keeps the dialog open with the restore error when the snapshot fetch fails, changing nothing', async () => {
        vi.mocked(fetchGeneration).mockRejectedValueOnce(new Error('generation unavailable'));

        await openResultsAndSettings(fixtures.GENERATION_ID);
        await clickAndFlush(byTestId('generation-settings-restore'));

        expect(byTestId('generation-settings-error')!.textContent).toBe(
            'Failed to restore workflow: generation unavailable'
        );
        expect(byTestId('generation-settings-dialog')).toBeTruthy();
        expect(vi.mocked(updateWorkflow)).not.toHaveBeenCalled();
        expect(vi.mocked(createWorkflow)).not.toHaveBeenCalled();
        expect(vi.mocked(updateGeneration)).not.toHaveBeenCalled();
        expect(vi.mocked(updateGenerationResultTags)).not.toHaveBeenCalled();

        // The prior editor UI is intact: dismissing shows the original
        // two-node graph and both original PROMPT keys/labels.
        click(byTestId('generation-settings-dialog'));
        click(byTestId('tab-json'));
        expect(byTestId('cloud-node-3')).toBeNull();
        click(byTestId('tab-prompt'));
        expect(inputByTestId('prompt-field-label-1:data_uri').value).toBe('Prompt');
        expect(inputByTestId('prompt-field-label-1:widget_1').value).toBe('Stale label');
    });

    it('refuses an empty stored document instead of wiping the editor', async () => {
        // `{}` parses to zero nodes — restoring it would replace a valid graph
        // with nothing, so the guard must surface an error and change nothing.
        vi.mocked(fetchGeneration).mockResolvedValueOnce({
            generation: { ...fixtures.GENERATION_ENTRY, prompt: {} }
        });

        await openResultsAndSettings(fixtures.GENERATION_ID);
        await clickAndFlush(byTestId('generation-settings-restore'));

        expect(byTestId('generation-settings-error')!.textContent).toBe(
            'Failed to restore workflow: The stored workflow document contains no nodes to restore.'
        );
        expect(byTestId('generation-settings-dialog')).toBeTruthy();
        expect(vi.mocked(updateWorkflow)).not.toHaveBeenCalled();
        // The editor still holds the original workflow: dismissing the modal
        // shows the untouched PROMPT selection (both original keys).
        click(byTestId('generation-settings-dialog'));
        click(byTestId('tab-prompt'));
        expect(byTestId('prompt-field-1:data_uri')).toBeTruthy();
        expect(byTestId('prompt-field-1:widget_1')).toBeTruthy();
    });
});
