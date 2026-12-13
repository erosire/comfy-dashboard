// =============================================================================
// Result viewer rerun NAMING — full composition tests
//
// The viewer's rerun controls carry a `namePrefix` for the server to stamp:
//   - Default option:      namePrefix "Default" (sourceGenerationId rerun);
//   - Input target armed:  namePrefix = the SELECTED target workflow's name
//                          (the name buildViewerInputSnapshot returns), with
//                          the input-fed copy sent as the run's `prompt` —
//                          never the currently open workflow's name.
// The server owns the timestamp; no timestamp is built in the dashboard. The
// tests mount the real <App /> composition (same harness as
// WorkflowDashboard.viewerMobileDelete.test.tsx) and mock only the API module
// boundary so the request body the run command sends is asserted verbatim.
// =============================================================================

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { App } from '../../App';
import { fetchWorkflow, runWorkflow } from '../../api';
import { clearViewerInputTargetMemory } from './components/utils';

const BASE_URL = 'http://api.example/v1/comfy';

// ── Fixtures (vi.hoisted — the vi.mock factory runs before this module body) ──
const fixtures = vi.hoisted(() => {
    const WORKFLOW_ID = 'wf-viewed-1';
    const TARGET_ID = 'wf-input-target';
    const GENERATION_ID = 'gen-a';

    // The workflow currently OPEN in the editor. Its name must never be used
    // as the run prefix: the viewer labels are "Default" or the TARGET name.
    const WORKFLOW_META: import('../../api').WorkflowMeta = {
        id: WORKFLOW_ID,
        name: 'Viewed runner',
        nodeCount: 2,
        createdDate: '2026-10-06T00:00:00.000Z',
        modifiedDate: '2026-10-06T00:00:00.000Z'
    };

    // The saved workflow that declares Input markings — the only dropdown
    // target. The list meta and the fetched detail carry the same name.
    const TARGET_META: import('../../api').WorkflowMeta = {
        id: TARGET_ID,
        name: 'Input feeder',
        nodeCount: 2,
        createdDate: '2026-10-05T00:00:00.000Z',
        modifiedDate: '2026-10-05T00:00:00.000Z',
        inputFields: ['1:data_uri']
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

    // The target document carries its Input marking exactly as saved.
    const TARGET_RAW: Record<string, unknown> = {
        ...WORKFLOW_RAW,
        extra: { inputFields: ['1:data_uri'] }
    };

    const WORKFLOW_DETAIL: import('../../api').Workflow = {
        ...WORKFLOW_META,
        nodes: [],
        raw: WORKFLOW_RAW
    };

    const TARGET_DETAIL: import('../../api').Workflow = {
        ...TARGET_META,
        nodes: [],
        raw: TARGET_RAW
    };

    // One completed generation with a single image result — the viewed item.
    const GENERATION: import('../../api').GenerationSummary = {
        id: GENERATION_ID,
        status: 'completed',
        createdDate: '2026-10-06T00:00:00.000Z',
        completedDate: '2026-10-06T00:00:10.000Z',
        generatedTime: '10.0s',
        error: null,
        resultCount: 1,
        resultItems: [{ type: 'image', mimeType: 'image/png', size: 1, nodeId: '901' }]
    };

    // The 202 answer from POST /:id/run — the server-created generation.
    const ACCEPTED_GENERATION: import('../../api').GenerationEntry = {
        id: 'gen-new',
        status: 'pending',
        createdDate: '2026-10-06T00:01:00.000Z',
        completedDate: null,
        generatedTime: null,
        error: null,
        prompt: {},
        result: [],
        phase: 'preparing',
        runRequested: true
    };

    // One server-listed pod → one GPU-labeled rerun button (viewer-pod-generate-1).
    const SERVER_POD: import('../../api').CloudPodListEntry = {
        pod_url: 'https://pod.example/',
        gpu: '4090',
        client_id: 'aaaaaaaabbbbccccddddeeeeffff0001',
        active: true,
        prompts: 0,
        queue: [],
        connectedAt: '2026-10-06T00:00:00.000Z'
    };

    return {
        WORKFLOW_ID,
        TARGET_ID,
        GENERATION_ID,
        WORKFLOW_META,
        TARGET_META,
        WORKFLOW_RAW,
        TARGET_RAW,
        WORKFLOW_DETAIL,
        TARGET_DETAIL,
        GENERATION,
        ACCEPTED_GENERATION,
        SERVER_POD
    };
});

vi.mock('../../api', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../api')>();
    return {
        ...actual,
        fetchWorkflows: vi.fn(async () => ({ workflows: [fixtures.WORKFLOW_META, fixtures.TARGET_META] })),
        // The viewed workflow's bootstrap detail AND the target's snapshot
        // detail both go through this one call.
        fetchWorkflow: vi.fn(async (_baseUrl: string, id: string) => ({
            workflow: id === fixtures.TARGET_ID ? fixtures.TARGET_DETAIL : fixtures.WORKFLOW_DETAIL
        })),
        cloudListPods: vi.fn(async () => ({ available_gpus: ['4090'], pods: [fixtures.SERVER_POD] })),
        fetchGenerations: vi.fn(async () => ({ generations: [fixtures.GENERATION] })),
        runWorkflow: vi.fn(async () => fixtures.ACCEPTED_GENERATION)
    };
});

// ── Mount harness ───────────────────────────────────────────────────────

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let mediaFetch: ReturnType<typeof vi.fn>;
let alertMock: ReturnType<typeof vi.fn>;

// Desktop chrome: every min-width/max-width media query reports false, so
// isMobile is false and the viewer controls render immediately.
function stubDesktopMatchMedia(): void {
    vi.stubGlobal(
        'matchMedia',
        (query: string) =>
            ({
                matches: false,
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
    // The dropdown selection memory survives viewer mounts by design — reset
    // it so each test starts on the Default option.
    clearViewerInputTargetMemory();
    alertMock = vi.fn();
    vi.stubGlobal('alert', alertMock);
    // The only real fetch left in the composition is the target branch's
    // result-bytes read. Two bytes ("hi") → data:image/png;base64,aGk=.
    mediaFetch = vi.fn(async () => new Response(new Uint8Array([104, 105]), { status: 200 }));
    vi.stubGlobal('fetch', mediaFetch);
    stubDesktopMatchMedia();
    vi.clearAllMocks();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    localStorage.clear();
    clearViewerInputTargetMemory();
});

async function flushAsync(turns = 4): Promise<void> {
    await act(async () => {
        for (let i = 0; i < turns; i += 1) await Promise.resolve();
    });
}

async function renderApp(): Promise<void> {
    await act(async () => {
        root.render(<App configOverrides={{ baseUrl: BASE_URL }} />);
        await Promise.resolve();
    });
    await flushAsync(4);
    await flushAsync(4);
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

// Change a controlled <select> the way a browser does.
function selectOption(select: HTMLSelectElement, value: string): void {
    const setValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    act(() => {
        setValue.call(select, value);
        select.dispatchEvent(new Event('change', { bubbles: true }));
    });
}

// OUTPUT tab → open the viewed generation in the preview.
async function openViewer(): Promise<void> {
    click(byTestId('tab-results'));
    click(byTestId(`gen-item-${fixtures.GENERATION_ID}`));
    await flushAsync();
    expect(byTestId('viewer-root')).toBeTruthy();
    // One server-listed pod must be mirrored into a rerun button.
    expect(byTestId('viewer-pod-generate-1')).toBeTruthy();
}

// The exact document buildWorkflowWithInputs produces for TARGET_RAW: the
// saved extra.inputFields rides along and the marked data_uri widget receives
// the result bytes' base64 stream. Everything else stays byte-identical.
const FED_TARGET_RAW: Record<string, unknown> = {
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
            widgets_values: ['data:image/png;base64,aGk=']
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
    extra: { inputFields: ['1:data_uri'] }
};

describe('WorkflowDashboard viewer rerun naming', () => {
    it('Default rerun sends sourceGenerationId + namePrefix "Default" and no prompt', async () => {
        await renderApp();
        await openViewer();

        click(byTestId('viewer-pod-generate-1'));
        await flushAsync(8);

        // Exactly one run command, carrying the viewed generation id and the
        // literal Default prefix. The server appends the timestamp.
        expect(vi.mocked(runWorkflow).mock.calls).toEqual([
            [
                BASE_URL,
                fixtures.WORKFLOW_ID,
                {
                    sourceGenerationId: fixtures.GENERATION_ID,
                    namePrefix: 'Default',
                    podUrl: 'https://pod.example/',
                    placement: 'reuse'
                }
            ]
        ]);
        // Default reruns upload NO prompt and read no target/media bytes.
        const request = vi.mocked(runWorkflow).mock.calls[0][2];
        expect('prompt' in request).toBe(false);
        expect(mediaFetch.mock.calls).toEqual([]);
        expect(vi.mocked(fetchWorkflow).mock.calls).toEqual([[`${BASE_URL}/workflows`, fixtures.WORKFLOW_ID]]);
        expect(alertMock.mock.calls).toEqual([]);
    });

    it('armed Input target sends the fed document + namePrefix of the TARGET workflow name', async () => {
        await renderApp();
        await openViewer();

        // Dropdown lists Default plus exactly the Input-declaring workflow.
        const select = byTestId('viewer-input-workflow') as HTMLSelectElement | null;
        expect(select).toBeTruthy();
        expect([...select!.options].map((option) => [option.value, option.textContent])).toEqual([
            ['default', 'Default'],
            [fixtures.TARGET_ID, 'Input feeder']
        ]);

        selectOption(select!, fixtures.TARGET_ID);
        click(byTestId('viewer-pod-generate-1'));
        await flushAsync(10);

        // The target branch reads the viewed image's bytes, then the SELECTED
        // target workflow's saved document.
        expect(mediaFetch.mock.calls).toEqual([
            [`${BASE_URL}/workflows/${fixtures.WORKFLOW_ID}/generate/${fixtures.GENERATION_ID}/result/0`]
        ]);
        expect(vi.mocked(fetchWorkflow).mock.calls).toEqual([
            [`${BASE_URL}/workflows`, fixtures.WORKFLOW_ID],
            [`${BASE_URL}/workflows`, fixtures.TARGET_ID]
        ]);

        // One run command: the fed copy as prompt, the TARGET's name as the
        // prefix (never the open workflow's "Viewed runner"), no source id.
        expect(vi.mocked(runWorkflow).mock.calls).toEqual([
            [
                BASE_URL,
                fixtures.WORKFLOW_ID,
                {
                    prompt: FED_TARGET_RAW,
                    namePrefix: 'Input feeder',
                    podUrl: 'https://pod.example/',
                    placement: 'reuse'
                }
            ]
        ]);
        const request = vi.mocked(runWorkflow).mock.calls[0][2];
        expect('sourceGenerationId' in request).toBe(false);
        expect(alertMock.mock.calls).toEqual([]);
    });
});
