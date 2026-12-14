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
// =============================================================================

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { App } from '../../App';
import { updateGeneration, updateGenerationResultTags } from '../../api';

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
                widgets_values: ['']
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
        links: [{ id: 1, origin_id: 7, origin_slot: 0, target_id: 901, target_slot: 0, type: 'IMAGE' }]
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
        GENERATION,
        FAILED_GENERATION,
        GENERATION_ENTRY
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
        // set. No retry/no extra API call happened on close.
        click(byTestId('generation-settings-cancel'));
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
