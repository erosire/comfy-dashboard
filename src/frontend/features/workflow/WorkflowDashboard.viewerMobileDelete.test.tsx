// =============================================================================
// Mobile viewer Delete + OUTPUT rename — full composition tests
//
// Two interactions are only correct when WorkflowDashboard's wiring is
// involved, so these tests mount the REAL <App /> composition (the
// WorkflowDashboard.title.test.tsx / gpuSelect.test.tsx harness) and mock
// only the API module boundary:
//
//   1. QUICK DELETE: the mobile viewer's Delete control reports the CURRENT
//      generationId; the parent deletes it IMMEDIATELY (no confirmation
//      dialog) and advances the open viewer to the next available image. When
//      no viewable generation remains, the viewer closes.
//   2. RENAME: clicking the generation name opens the edit view seeded with
//      the full current display title; blank Enter cancels with NO request
//      and the previous title stays; a trimmed save hits PUT .../generate/id
//      and the rendered label updates to the server-returned title.
//
// The matchMedia stub forces the dashboard's mobile breakpoint (767px).
// =============================================================================

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { App } from '../../App';
import { deleteGeneration, updateGeneration } from '../../api';

const BASE_URL = 'http://api.example/v1/comfy';

// ── Fixtures (vi.hoisted — the vi.mock factory runs before this module body) ──
const fixtures = vi.hoisted(() => {
    const WORKFLOW_ID = 'wf-mobile-1';
    const GENERATION_ID = 'gen-a';
    const NEXT_GENERATION_ID = 'gen-b';

    const WORKFLOW_META: import('../../api').WorkflowMeta = {
        id: WORKFLOW_ID,
        name: 'Mobile runner',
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

    // The OUTPUT list summary: custom title, image result, known time.
    const GENERATION: import('../../api').GenerationSummary = {
        id: GENERATION_ID,
        title: 'Old label',
        status: 'completed',
        createdDate: '2026-10-06T00:00:00.000Z',
        completedDate: '2026-10-06T00:00:10.000Z',
        generatedTime: '10.0s',
        error: null,
        resultCount: 1,
        resultItems: [{ type: 'image', mimeType: 'image/png', size: 1, nodeId: '901' }]
    };

    // The next available image after gen-a is quick-deleted.
    const NEXT_GENERATION: import('../../api').GenerationSummary = {
        id: NEXT_GENERATION_ID,
        title: 'Next label',
        status: 'completed',
        createdDate: '2026-10-06T00:00:00.000Z',
        completedDate: '2026-10-06T00:00:12.000Z',
        generatedTime: '12.0s',
        error: null,
        resultCount: 1,
        resultItems: [{ type: 'image', mimeType: 'image/png', size: 1, nodeId: '901' }]
    };

    // Deleted ids are withheld from every refetch so the store keeps mirroring
    // server truth (the delete endpoint removed them).
    const deletedIds = new Set<string>();

    const GENERATION_ENTRY: import('../../api').GenerationEntry = {
        id: GENERATION_ID,
        title: 'Old label',
        status: 'completed',
        createdDate: '2026-10-06T00:00:00.000Z',
        completedDate: '2026-10-06T00:00:10.000Z',
        generatedTime: '10.0s',
        error: null,
        prompt: {},
        result: []
    };

    return {
        WORKFLOW_ID,
        GENERATION_ID,
        NEXT_GENERATION_ID,
        WORKFLOW_META,
        WORKFLOW_DETAIL,
        GENERATION,
        NEXT_GENERATION,
        GENERATION_ENTRY,
        deletedIds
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
            generations: [fixtures.GENERATION, fixtures.NEXT_GENERATION].filter(
                (generation) => !fixtures.deletedIds.has(generation.id)
            )
        })),
        updateGeneration: vi.fn(
            async (_baseUrl: string, _workflowId: string, _generateId: string, body: { title: string }) => ({
                generation: { ...fixtures.GENERATION_ENTRY, title: body.title }
            })
        ),
        deleteGeneration: vi.fn(async (_baseUrl: string, _workflowId: string, generateId: string) => {
            fixtures.deletedIds.add(generateId);
            return { success: true, id: generateId };
        })
    };
});

// ── Mount harness ───────────────────────────────────────────────────────

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

// Force the JS media-query hooks down the mobile path (<= 767px) for these
// tests; min-width queries (sidebar default) report false.
function stubMobileMatchMedia(): void {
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
    // jsdom does not implement scrollIntoView; WorkflowSidebar auto-scrolls
    // the selected item once the workflow loads.
    Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    localStorage.clear();
    localStorage.setItem('comfyDashboard:selectedId', fixtures.WORKFLOW_ID);
    // alert is only used by the error paths; stub so a failure is observable
    // via the request-call assertions rather than a jsdom "not implemented".
    vi.stubGlobal('alert', vi.fn());
    stubMobileMatchMedia();
    fixtures.deletedIds.clear();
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

// Type into the controlled rename input the way a browser does.
function typeInto(input: HTMLInputElement, value: string): void {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
        setValue.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

async function pressEnter(input: HTMLInputElement): Promise<void> {
    await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
    });
}

describe('WorkflowDashboard mobile viewer delete', () => {
    it('deletes immediately (no dialog) and advances to the next available image', async () => {
        await renderApp();

        // OUTPUT tab → the first generation row.
        click(byTestId('tab-results'));
        expect(byTestId(`gen-item-${fixtures.GENERATION_ID}`)).toBeTruthy();
        click(byTestId(`gen-item-${fixtures.GENERATION_ID}`));

        // Viewer is open and its optional chrome (including Delete) is hidden.
        expect(byTestId('viewer-root')).toBeTruthy();
        expect(byTestId('viewer-close')).toBeTruthy();
        expect(byTestId('viewer-delete')).toBeNull();

        // First tap reveals; Delete deletes the current generation right away.
        click(byTestId('viewer-content'));
        expect(byTestId('viewer-delete')).toBeTruthy();
        click(byTestId('viewer-delete'));
        await flushAsync();
        await flushAsync();

        // No confirmation dialog — the destructive call already happened.
        expect(vi.mocked(deleteGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.GENERATION_ID]
        ]);
        expect(container.textContent).not.toContain('permanently?');

        // The viewer stays open and shows the next available image.
        expect(byTestId('viewer-root')).toBeTruthy();
        expect(byTestId('viewer-delete')).toBeTruthy();
        expect(byTestId('viewer-content')?.querySelector('img')?.getAttribute('src')).toContain(
            `/generate/${fixtures.NEXT_GENERATION_ID}/result/0`
        );

        // Deleting the last viewable generation closes the viewer.
        click(byTestId('viewer-delete'));
        await flushAsync();
        await flushAsync();

        expect(vi.mocked(deleteGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.GENERATION_ID],
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.NEXT_GENERATION_ID]
        ]);
        expect(byTestId('viewer-root')).toBeNull();
    });
});

describe('WorkflowDashboard generation rename', () => {
    it('opens from the name with the title selected; blank cancels without a request', async () => {
        await renderApp();
        click(byTestId('tab-results'));

        click(byTestId(`gen-rename-${fixtures.GENERATION_ID}`));
        const input = container.querySelector<HTMLInputElement>('[data-testid="generation-rename-input"]');
        expect(input).toBeTruthy();
        expect(input!.value).toBe('Old label');
        expect(document.activeElement).toBe(input);
        expect(input!.selectionStart).toBe(0);
        expect(input!.selectionEnd).toBe('Old label'.length);

        // Whitespace-only Enter is a true cancel: no PUT, modal closes, the
        // previously displayed title remains verbatim.
        typeInto(input!, '   ');
        await pressEnter(input!);

        expect(vi.mocked(updateGeneration).mock.calls).toEqual([]);
        expect(byTestId('generation-rename-dialog')).toBeNull();
        expect(byTestId(`gen-rename-${fixtures.GENERATION_ID}`)?.textContent).toBe('Old label (10.0s)');
    });

    it('trims and saves through PUT, then renders the server-returned title', async () => {
        await renderApp();
        click(byTestId('tab-results'));

        click(byTestId(`gen-rename-${fixtures.GENERATION_ID}`));
        const input = container.querySelector<HTMLInputElement>('[data-testid="generation-rename-input"]');
        expect(input).toBeTruthy();

        typeInto(input!, '  New label  ');
        await pressEnter(input!);
        await flushAsync();

        expect(vi.mocked(updateGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.GENERATION_ID, { title: 'New label' }]
        ]);
        expect(byTestId('generation-rename-dialog')).toBeNull();
        expect(byTestId(`gen-rename-${fixtures.GENERATION_ID}`)?.textContent).toBe('New label (10.0s)');
    });
});
