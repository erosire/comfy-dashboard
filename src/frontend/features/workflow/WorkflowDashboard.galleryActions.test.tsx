// =============================================================================
// Gallery Preview action-parity — full <App /> composition tests (R7/R9)
//
// Every test mounts the REAL <App /> with workflow A selected in the editor
// and acts on a Gallery asset owned by workflow B (or drives with NO selected
// workflow). Mocks only the API module boundary so request bodies, workflow
// targets, result-index media URLs, Fork payloads and delete safety are
// asserted verbatim. Covers:
//   - Default + armed Input-target New/GPU, pod reuse and Auto runs target the
//     ASSET'S source workflow (POST /workflows/B/run) with exact bodies, and
//     never overwrite the selected workflow A's generations;
//   - Fork Default copies B's stored prompt, Fork armed feeds B's image into
//     the target workflow, both close the viewer, select the created workflow
//     and return to Workflows; failure alerts and keeps the viewer open;
//   - Delete (desktop + mobile reveal) removes the whole source generation
//     across sibling result indices, advances/closes the viewer, leaves the
//     selected workflow A's OUTPUT intact (even with the same generation id),
//     preserves state + alerts on failure, and never refreshes workflow B's
//     generations while A is selected;
//   - Async actions capture their asset target before navigation/GPU picker
//     await points; and all explicit-target actions work with no selection.
// =============================================================================

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { App } from '../../App';
import {
    createWorkflow,
    deleteGeneration,
    fetchGeneration,
    fetchGenerations,
    fetchWorkflow,
    listResultAssets,
    runWorkflow
} from '../../api';
import { clearViewerInputTargetMemory } from './components/utils';
import { generationResultUrl } from '../../api';

const BASE_URL = 'http://api.example/v1/comfy';

const fixtures = vi.hoisted(() => {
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

    const TARGET_RAW: Record<string, unknown> = {
        ...WORKFLOW_RAW,
        extra: { inputFields: ['1:data_uri'] }
    };

    // buildWorkflowWithInputs(TARGET_RAW, 'data:image/jpeg;base64,aGk=')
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
                widgets_values: ['data:image/jpeg;base64,aGk=']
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

    const A_ID = 'wf-a';
    const B_ID = 'wf-b';
    const C_ID = 'wf-c';
    const INPUT_ID = 'wf-input';
    const CREATED_ID = 'wf-forked';
    const SHARED_GEN_ID = 'gen-shared';

    const A_META: import('../../api').WorkflowMeta = {
        id: A_ID,
        name: 'Editor Flow',
        nodeCount: 2,
        createdDate: '2026-10-01T00:00:00.000Z',
        modifiedDate: '2026-10-01T00:00:00.000Z'
    };
    const B_META: import('../../api').WorkflowMeta = {
        id: B_ID,
        name: 'Asset Flow',
        nodeCount: 2,
        createdDate: '2026-10-02T00:00:00.000Z',
        modifiedDate: '2026-10-02T00:00:00.000Z'
    };
    const C_META: import('../../api').WorkflowMeta = {
        id: C_ID,
        name: 'Third Flow',
        nodeCount: 2,
        createdDate: '2026-10-03T00:00:00.000Z',
        modifiedDate: '2026-10-03T00:00:00.000Z'
    };
    const INPUT_META: import('../../api').WorkflowMeta = {
        id: INPUT_ID,
        name: 'Input feeder',
        nodeCount: 2,
        createdDate: '2026-10-04T00:00:00.000Z',
        modifiedDate: '2026-10-04T00:00:00.000Z',
        inputFields: ['1:data_uri']
    };
    const CREATED_META: import('../../api').WorkflowMeta = {
        id: CREATED_ID,
        name: 'Created Flow',
        nodeCount: 2,
        createdDate: '2026-10-05T00:00:00.000Z',
        modifiedDate: '2026-10-05T00:00:00.000Z'
    };

    const A_DETAIL: import('../../api').Workflow = {
        ...A_META,
        nodes: [],
        raw: WORKFLOW_RAW
    };
    const B_DETAIL: import('../../api').Workflow = { ...B_META, nodes: [], raw: WORKFLOW_RAW };
    const C_DETAIL: import('../../api').Workflow = { ...C_META, nodes: [], raw: WORKFLOW_RAW };
    const INPUT_DETAIL: import('../../api').Workflow = {
        ...INPUT_META,
        nodes: [],
        raw: TARGET_RAW
    };
    const CREATED_DETAIL: import('../../api').Workflow = {
        ...CREATED_META,
        nodes: [],
        raw: WORKFLOW_RAW
    };

    // Same generation id exists in workflow A's OUTPUT and the Gallery asset
    // of workflow B. Titles differ so an accidental overwrite/filter is visible.
    const A_GENERATION: import('../../api').GenerationSummary = {
        id: SHARED_GEN_ID,
        title: 'Editor A generation',
        status: 'completed',
        createdDate: '2026-10-06T00:00:00.000Z',
        completedDate: '2026-10-06T00:00:10.000Z',
        generatedTime: '10.0s',
        error: null,
        resultCount: 1,
        resultItems: [{ type: 'image', mimeType: 'image/png', size: 1, nodeId: '901' }]
    };
    const B_GENERATION: import('../../api').GenerationSummary = {
        id: SHARED_GEN_ID,
        title: 'Asset B generation',
        status: 'completed',
        createdDate: '2026-10-06T00:01:00.000Z',
        completedDate: '2026-10-06T00:01:10.000Z',
        generatedTime: '10.0s',
        error: null,
        resultCount: 2,
        resultItems: [
            { type: 'image', mimeType: 'image/png', size: 1, nodeId: '901' },
            { type: 'image', mimeType: 'image/jpeg', size: 1, nodeId: '901' }
        ]
    };

    const FORK_B_RAW: Record<string, unknown> = { version: 1, marker: 'stored-B-original' };
    const WRONG_FORK_RAW: Record<string, unknown> = { version: 1, marker: 'WRONG-WORKFLOW' };

    const assetB0: import('../../api').ResultAsset = {
        workflowId: B_ID,
        generationId: SHARED_GEN_ID,
        resultIndex: 0,
        title: 'Asset B zero',
        createdDate: '2026-10-06T00:01:00.000Z',
        result: {
            type: 'image',
            url: '/v1/comfy/media/b0.png',
            mimeType: 'image/png',
            size: 3,
            nodeId: '901',
            tags: ['b0']
        }
    };
    const assetB1: import('../../api').ResultAsset = {
        workflowId: B_ID,
        generationId: SHARED_GEN_ID,
        resultIndex: 1,
        title: 'Asset B one',
        createdDate: '2026-10-06T00:01:00.000Z',
        result: {
            type: 'image',
            url: '/v1/comfy/media/b1.jpg',
            mimeType: 'image/jpeg',
            size: 3,
            nodeId: '901',
            tags: ['b1']
        }
    };
    const assetC0: import('../../api').ResultAsset = {
        workflowId: C_ID,
        generationId: 'gen-c',
        resultIndex: 0,
        title: 'Asset C zero',
        createdDate: '2026-10-07T00:00:00.000Z',
        result: {
            type: 'image',
            url: '/v1/comfy/media/c0.png',
            mimeType: 'image/png',
            size: 3,
            nodeId: '901',
            tags: []
        }
    };

    const ACCEPTED_GENERATION: import('../../api').GenerationEntry = {
        id: 'gen-new',
        status: 'pending',
        createdDate: '2026-10-06T00:02:00.000Z',
        completedDate: null,
        generatedTime: null,
        error: null,
        prompt: {},
        result: [],
        phase: 'preparing',
        runRequested: true
    };

    const SERVER_POD: import('../../api').CloudPodListEntry = {
        pod_url: 'https://pod.example/',
        gpu: '4090',
        client_id: 'aaaaaaaabbbbccccddddeeeeffff0001',
        active: true,
        prompts: 0,
        queue: [],
        connectedAt: '2026-10-06T00:00:00.000Z'
    };

    // Tracks server-side deletion so listResultAssets (including post-delete
    // total reconciliation calls) reports truthful remaining assets/total.
    const deletedGenerationKeys = new Set<string>();
    const allAssets = [assetB0, assetB1, assetC0];

    return {
        A_ID,
        B_ID,
        C_ID,
        INPUT_ID,
        CREATED_ID,
        SHARED_GEN_ID,
        A_META,
        B_META,
        C_META,
        INPUT_META,
        CREATED_META,
        A_DETAIL,
        B_DETAIL,
        C_DETAIL,
        INPUT_DETAIL,
        CREATED_DETAIL,
        A_GENERATION,
        B_GENERATION,
        FORK_B_RAW,
        WRONG_FORK_RAW,
        FED_TARGET_RAW,
        assetB0,
        assetB1,
        assetC0,
        ACCEPTED_GENERATION,
        SERVER_POD,
        WORKFLOW_RAW,
        deletedGenerationKeys,
        allAssets
    };
});

vi.mock('../../api', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../api')>();
    return {
        ...actual,
        fetchWorkflows: vi.fn(async () => ({
            workflows: [
                fixtures.A_META,
                fixtures.B_META,
                fixtures.C_META,
                fixtures.INPUT_META
            ]
        })),
        fetchWorkflow: vi.fn(async (_baseUrl: string, id: string) => {
            if (id === fixtures.A_ID) return { workflow: fixtures.A_DETAIL };
            if (id === fixtures.B_ID) return { workflow: fixtures.B_DETAIL };
            if (id === fixtures.C_ID) return { workflow: fixtures.C_DETAIL };
            if (id === fixtures.INPUT_ID) return { workflow: fixtures.INPUT_DETAIL };
            if (id === fixtures.CREATED_ID) return { workflow: fixtures.CREATED_DETAIL };
            throw new Error(`unexpected workflow ${id}`);
        }),
        fetchGenerations: vi.fn(async (_baseUrl: string, workflowId: string) => {
            if (workflowId === fixtures.A_ID) return { generations: [fixtures.A_GENERATION] };
            if (workflowId === fixtures.B_ID) return { generations: [fixtures.B_GENERATION] };
            return { generations: [] };
        }),
        listResultAssets: vi.fn(
            async (_baseUrl: string, options: { limit?: number; offset?: number } = {}) => {
                const alive = fixtures.allAssets.filter(
                    (asset) =>
                        !fixtures.deletedGenerationKeys.has(
                            `${asset.workflowId}:${asset.generationId}`
                        )
                );
                const offset = options.offset ?? 0;
                const results =
                    options.limit !== undefined
                        ? alive.slice(offset, offset + options.limit)
                        : alive.slice(offset);
                return {
                    results,
                    total: alive.length,
                    limit: options.limit ?? alive.length,
                    offset
                };
            }
        ),
        fetchGeneration: vi.fn(async (_baseUrl: string, workflowId: string) => ({
            generation: {
                id: fixtures.SHARED_GEN_ID,
                status: 'completed',
                createdDate: '2026-10-06T00:01:00.000Z',
                completedDate: '2026-10-06T00:01:10.000Z',
                generatedTime: '10.0s',
                error: null,
                prompt: workflowId === fixtures.B_ID ? fixtures.FORK_B_RAW : fixtures.WRONG_FORK_RAW,
                result: []
            }
        })),
        createWorkflow: vi.fn(
            async (
                _baseUrl: string,
                body: { name: string; description?: string; raw: Record<string, unknown> }
            ) => ({
                workflow: {
                    ...fixtures.CREATED_META,
                    name: body.name,
                    description: body.description
                }
            })
        ),
        deleteGeneration: vi.fn(async (_baseUrl: string, workflowId: string, generateId: string) => {
            fixtures.deletedGenerationKeys.add(`${workflowId}:${generateId}`);
            return {
                success: true,
                id: generateId
            };
        }),
        cloudListPods: vi.fn(async () => ({
            available_gpus: ['4090', '6000'],
            pods: [fixtures.SERVER_POD]
        })),
        runWorkflow: vi.fn(async () => fixtures.ACCEPTED_GENERATION)
    };
});

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let mediaFetch: ReturnType<typeof vi.fn>;
let alertMock: ReturnType<typeof vi.fn>;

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
    Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    localStorage.clear();
    localStorage.setItem('comfyDashboard:selectedId', fixtures.A_ID);
    fixtures.deletedGenerationKeys.clear();
    clearViewerInputTargetMemory();
    alertMock = vi.fn();
    vi.stubGlobal('alert', alertMock);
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

async function flushAsync(turns = 8): Promise<void> {
    await act(async () => {
        for (let i = 0; i < turns; i += 1) await Promise.resolve();
    });
}

async function renderApp(): Promise<void> {
    await act(async () => {
        root.render(<App configOverrides={{ baseUrl: BASE_URL }} />);
        await Promise.resolve();
    });
    await flushAsync(8);
    await flushAsync(8);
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

function selectOption(select: HTMLSelectElement, value: string): void {
    const setValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    act(() => {
        setValue.call(select, value);
        select.dispatchEvent(new Event('change', { bubbles: true }));
    });
}

function galleryCard(key: string): HTMLElement | null {
    return container.querySelector<HTMLElement>(`[data-testid="gallery-card-${key}"]`);
}

// Navigate to Gallery and open the workflow-B resultIndex-1 asset in the
// shared ResultViewer.
async function openGalleryAssetB1(expectChrome = true): Promise<void> {
    click(byTestId('sidebar-nav-gallery'));
    await flushAsync(6);
    expect(byTestId('gallery-page')).toBeTruthy();
    expect(byTestId('gallery-list')).toBeTruthy();
    click(galleryCard(`wf-b:${fixtures.SHARED_GEN_ID}:1`));
    await flushAsync(6);
    expect(byTestId('viewer-root')).toBeTruthy();
    expect(byTestId('asset-viewer-title')?.textContent).toBe('Asset B one');
    if (expectChrome) expect(byTestId('viewer-pod-generate-1')).toBeTruthy();
}

const expectedGpuDialogButton = (gpu: string) => byTestId(`gpu-select-${gpu}`);

describe('Gallery Preview action parity — runs target the asset workflow', () => {
    it('Default New/GPU, pod reuse and Auto POST to workflow B (not selected A) with exact request bodies', async () => {
        await renderApp();
        await openGalleryAssetB1();

        // Pod reuse (Default).
        click(byTestId('viewer-pod-generate-1'));
        await flushAsync(8);
        // Auto (Default).
        click(byTestId('viewer-auto-generate'));
        await flushAsync(8);
        // New/GPU picker (Default).
        click(byTestId('viewer-generate'));
        expect(expectedGpuDialogButton('4090')).toBeTruthy();
        click(expectedGpuDialogButton('4090'));
        await flushAsync(8);

        expect(vi.mocked(runWorkflow).mock.calls).toEqual([
            [
                BASE_URL,
                fixtures.B_ID,
                {
                    sourceGenerationId: fixtures.SHARED_GEN_ID,
                    namePrefix: 'Default',
                    podUrl: 'https://pod.example/',
                    placement: 'reuse'
                }
            ],
            [
                BASE_URL,
                fixtures.B_ID,
                {
                    sourceGenerationId: fixtures.SHARED_GEN_ID,
                    namePrefix: 'Default',
                    placement: 'auto'
                }
            ],
            [
                BASE_URL,
                fixtures.B_ID,
                {
                    sourceGenerationId: fixtures.SHARED_GEN_ID,
                    namePrefix: 'Default',
                    gpu: '4090',
                    placement: 'new'
                }
            ]
        ]);
        // Default runs never fetch media bytes or the target workflow.
        expect(mediaFetch.mock.calls).toEqual([]);
        // Runs targeting B must not refresh B's generations while A is selected.
        expect(
            vi.mocked(fetchGenerations).mock.calls.filter((call) => call[1] === fixtures.B_ID)
        ).toEqual([]);

        // Selected workflow A's OUTPUT remains intact (same generation id kept,
        // title not replaced by workflow B's summary).
        click(byTestId('sidebar-nav-workflows'));
        click(byTestId('tab-results'));
        expect(byTestId(`gen-item-${fixtures.SHARED_GEN_ID}`)?.textContent).toContain(
            'Editor A generation'
        );
        expect(container.textContent).not.toContain('Asset B generation');
    });

    it('armed Input target runs feed the asset image (exact B workflow/resultIndex) and name by TARGET workflow', async () => {
        await renderApp();
        await openGalleryAssetB1();

        const select = byTestId('viewer-input-workflow') as HTMLSelectElement | null;
        expect(select).toBeTruthy();
        expect([...select!.options].map((option) => [option.value, option.textContent])).toEqual([
            ['default', 'Default'],
            [fixtures.INPUT_ID, 'Input feeder']
        ]);
        selectOption(select!, fixtures.INPUT_ID);

        const expectedMediaUrl = generationResultUrl(
            BASE_URL,
            fixtures.B_ID,
            fixtures.SHARED_GEN_ID,
            1
        );

        click(byTestId('viewer-pod-generate-1'));
        await flushAsync(10);
        click(byTestId('viewer-auto-generate'));
        await flushAsync(10);
        click(byTestId('viewer-generate'));
        expect(expectedGpuDialogButton('4090')).toBeTruthy();
        click(expectedGpuDialogButton('4090'));
        await flushAsync(10);

        // Media bytes fetched from the ASSET'S source workflow + resultIndex
        // (1), once per armed run.
        expect(mediaFetch.mock.calls).toEqual([
            [expectedMediaUrl],
            [expectedMediaUrl],
            [expectedMediaUrl]
        ]);
        // The target workflow detail is read for the fed copy each time.
        expect(
            vi.mocked(fetchWorkflow).mock.calls.filter((call) => call[1] === fixtures.INPUT_ID)
        ).toEqual([
            [`${BASE_URL}/workflows`, fixtures.INPUT_ID],
            [`${BASE_URL}/workflows`, fixtures.INPUT_ID],
            [`${BASE_URL}/workflows`, fixtures.INPUT_ID]
        ]);

        expect(vi.mocked(runWorkflow).mock.calls).toEqual([
            [
                BASE_URL,
                fixtures.B_ID,
                {
                    prompt: fixtures.FED_TARGET_RAW,
                    namePrefix: 'Input feeder',
                    podUrl: 'https://pod.example/',
                    placement: 'reuse'
                }
            ],
            [
                BASE_URL,
                fixtures.B_ID,
                {
                    prompt: fixtures.FED_TARGET_RAW,
                    namePrefix: 'Input feeder',
                    placement: 'auto'
                }
            ],
            [
                BASE_URL,
                fixtures.B_ID,
                {
                    prompt: fixtures.FED_TARGET_RAW,
                    namePrefix: 'Input feeder',
                    gpu: '4090',
                    placement: 'new'
                }
            ]
        ]);
        for (const call of vi.mocked(runWorkflow).mock.calls) {
            expect('sourceGenerationId' in call[2]).toBe(false);
        }
        expect(
            vi.mocked(fetchGenerations).mock.calls.filter((call) => call[1] === fixtures.B_ID)
        ).toEqual([]);
        expect(alertMock.mock.calls).toEqual([]);
    });

    it('works with no selected workflow: explicit B target still runs and forks', async () => {
        localStorage.clear();
        await renderApp();
        await openGalleryAssetB1();

        click(byTestId('viewer-pod-generate-1'));
        await flushAsync(8);
        expect(vi.mocked(runWorkflow).mock.calls).toEqual([
            [
                BASE_URL,
                fixtures.B_ID,
                {
                    sourceGenerationId: fixtures.SHARED_GEN_ID,
                    namePrefix: 'Default',
                    podUrl: 'https://pod.example/',
                    placement: 'reuse'
                }
            ]
        ]);

        click(byTestId('viewer-fork-workflow'));
        await flushAsync(12);
        expect(vi.mocked(fetchGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.B_ID, fixtures.SHARED_GEN_ID]
        ]);
        expect(vi.mocked(createWorkflow).mock.calls).toEqual([
            [
                `${BASE_URL}/workflows`,
                {
                    name: fixtures.SHARED_GEN_ID,
                    description: `Forked from generation "${fixtures.SHARED_GEN_ID}" of workflow "Asset Flow".`,
                    raw: fixtures.FORK_B_RAW
                }
            ]
        ]);
        expect(byTestId('gallery-page')).toBeNull();
        expect(byTestId('cloud-content-area')).toBeTruthy();
    });
});

describe('Gallery Preview action parity — Fork', () => {
    it('Default Fork copies workflow B stored prompt, closes viewer, selects created workflow and returns to Workflows', async () => {
        await renderApp();
        await openGalleryAssetB1();

        click(byTestId('viewer-fork-workflow'));
        await flushAsync(12);

        expect(vi.mocked(fetchGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.B_ID, fixtures.SHARED_GEN_ID]
        ]);
        expect(vi.mocked(createWorkflow).mock.calls).toEqual([
            [
                `${BASE_URL}/workflows`,
                {
                    name: fixtures.SHARED_GEN_ID,
                    description: `Forked from generation "${fixtures.SHARED_GEN_ID}" of workflow "Asset Flow".`,
                    raw: fixtures.FORK_B_RAW
                }
            ]
        ]);
        expect(
            vi.mocked(fetchWorkflow).mock.calls.some(
                (call) => call[1] === fixtures.CREATED_ID
            )
        ).toBe(true);
        expect(byTestId('viewer-root')).toBeNull();
        expect(byTestId('gallery-page')).toBeNull();
        expect(byTestId('cloud-content-area')).toBeTruthy();
        expect(byTestId('sidebar-nav-workflows')?.getAttribute('data-active')).toBe('true');
        expect(alertMock.mock.calls).toEqual([]);
    });

    it('armed Input-target Fork feeds the B asset into the target workflow and returns to Workflows', async () => {
        await renderApp();
        await openGalleryAssetB1();

        const select = byTestId('viewer-input-workflow') as HTMLSelectElement;
        selectOption(select, fixtures.INPUT_ID);
        click(byTestId('viewer-fork-workflow'));
        await flushAsync(12);

        expect(mediaFetch.mock.calls).toEqual([
            [generationResultUrl(BASE_URL, fixtures.B_ID, fixtures.SHARED_GEN_ID, 1)]
        ]);
        expect(
            vi.mocked(fetchWorkflow).mock.calls.filter((call) => call[1] === fixtures.INPUT_ID)
        ).toEqual([[`${BASE_URL}/workflows`, fixtures.INPUT_ID]]);
        expect(vi.mocked(createWorkflow).mock.calls).toEqual([
            [
                `${BASE_URL}/workflows`,
                {
                    name: 'Input feeder (Fork)',
                    description:
                        `Fork of workflow "Input feeder" with the image of generation "${fixtures.SHARED_GEN_ID}" ` +
                        'fed into its Input fields.',
                    raw: fixtures.FED_TARGET_RAW
                }
            ]
        ]);
        expect(vi.mocked(fetchGeneration).mock.calls).toEqual([]);
        expect(byTestId('viewer-root')).toBeNull();
        expect(byTestId('gallery-page')).toBeNull();
        expect(byTestId('cloud-content-area')).toBeTruthy();
        expect(alertMock.mock.calls).toEqual([]);
    });

    it('Fork failure alerts and keeps the Gallery viewer open on the same asset', async () => {
        vi.mocked(createWorkflow).mockRejectedValueOnce(new Error('fork down'));
        await renderApp();
        await openGalleryAssetB1();

        click(byTestId('viewer-fork-workflow'));
        await flushAsync(12);

        expect(alertMock.mock.calls).toEqual([['Failed to fork workflow: fork down']]);
        expect(byTestId('viewer-root')).toBeTruthy();
        expect(byTestId('asset-viewer-title')?.textContent).toBe('Asset B one');
        expect(byTestId('gallery-page')).toBeTruthy();
        expect(
            vi.mocked(fetchWorkflow).mock.calls.some(
                (call) => call[1] === fixtures.CREATED_ID
            )
        ).toBe(false);
    });
});

describe('Gallery Preview action parity — Delete safety', () => {
    it('desktop Delete removes sibling result indices, advances then closes viewer, and never corrupts selected workflow A OUTPUT', async () => {
        await renderApp();
        await openGalleryAssetB1();

        click(byTestId('viewer-delete'));
        await flushAsync(8);

        expect(vi.mocked(deleteGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.B_ID, fixtures.SHARED_GEN_ID]
        ]);
        // Both result indices of B's generation disappear from the loaded list.
        expect(
            Array.from(container.querySelectorAll('[data-testid^="gallery-card-"]')).map((el) =>
                el.getAttribute('data-asset-key')
            )
        ).toEqual(['wf-c:gen-c:0']);
        expect(byTestId('gallery-count')?.textContent).toBe('Showing 1 of 1 assets');
        // Viewer advances to the next viewable asset from workflow C.
        expect(byTestId('viewer-root')).toBeTruthy();
        expect(byTestId('asset-viewer-title')?.textContent).toBe('Asset C zero');
        expect(
            container
                .querySelector<HTMLImageElement>('[data-testid="viewer-content"] img')!
                .getAttribute('src')
        ).toBe(generationResultUrl(BASE_URL, fixtures.C_ID, 'gen-c', 0));

        // Deleting the last remaining asset closes the viewer.
        click(byTestId('viewer-delete'));
        await flushAsync(8);
        expect(vi.mocked(deleteGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.B_ID, fixtures.SHARED_GEN_ID],
            [BASE_URL, fixtures.C_ID, 'gen-c']
        ]);
        expect(byTestId('viewer-root')).toBeNull();
        expect(byTestId('gallery-empty')?.textContent).toBe('No assets found.');

        // Store delete target-safety: no refresh of B/C lists while A selected;
        // A's OUTPUT generation (same id as B's!) is neither filtered nor replaced.
        expect(
            vi.mocked(fetchGenerations).mock.calls.filter(
                (call) => call[1] === fixtures.B_ID || call[1] === fixtures.C_ID
            )
        ).toEqual([]);
        click(byTestId('sidebar-nav-workflows'));
        click(byTestId('tab-results'));
        expect(byTestId(`gen-item-${fixtures.SHARED_GEN_ID}`)?.textContent).toContain(
            'Editor A generation'
        );
        expect(container.textContent).not.toContain('Asset B generation');
    });

    it('Delete failure preserves Gallery list/viewer state and uses the existing alert', async () => {
        vi.mocked(deleteGeneration).mockRejectedValueOnce(new Error('delete boom'));
        await renderApp();
        await openGalleryAssetB1();

        click(byTestId('viewer-delete'));
        await flushAsync(8);

        expect(vi.mocked(deleteGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.B_ID, fixtures.SHARED_GEN_ID]
        ]);
        expect(alertMock.mock.calls).toEqual([['Failed to delete generation: delete boom']]);
        expect(byTestId('viewer-root')).toBeTruthy();
        expect(byTestId('asset-viewer-title')?.textContent).toBe('Asset B one');
        expect(container.querySelectorAll('[data-testid^="gallery-card-"]')).toHaveLength(3);
        expect(byTestId('gallery-count')?.textContent).toBe('Showing 3 of 3 assets');
    });

    it('mobile viewer offers Delete after reveal, deletes the exact B generation and advances', async () => {
        stubMobileMatchMedia();
        await renderApp();
        await openGalleryAssetB1(false);

        expect(byTestId('viewer-delete')).toBeNull();
        click(byTestId('viewer-content'));
        expect(byTestId('viewer-delete')).toBeTruthy();
        click(byTestId('viewer-delete'));
        await flushAsync(8);

        expect(vi.mocked(deleteGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.B_ID, fixtures.SHARED_GEN_ID]
        ]);
        expect(
            Array.from(container.querySelectorAll('[data-testid^="gallery-card-"]')).map((el) =>
                el.getAttribute('data-asset-key')
            )
        ).toEqual(['wf-c:gen-c:0']);
        expect(byTestId('viewer-root')).toBeTruthy();
        expect(byTestId('asset-viewer-title')?.textContent).toBe('Asset C zero');
    });
});

describe('Gallery Preview action parity — async target capture', () => {
    it('armed-input run keeps the clicked B asset target even after viewer navigation during media fetch', async () => {
        await renderApp();
        await openGalleryAssetB1();

        const select = byTestId('viewer-input-workflow') as HTMLSelectElement;
        selectOption(select, fixtures.INPUT_ID);

        let resolveMedia!: (response: Response) => void;
        const mediaPromise = new Promise<Response>((resolve) => {
            resolveMedia = resolve;
        });
        mediaFetch.mockReturnValueOnce(mediaPromise);

        click(byTestId('viewer-pod-generate-1'));
        await flushAsync(4);
        expect(mediaFetch.mock.calls).toEqual([
            [generationResultUrl(BASE_URL, fixtures.B_ID, fixtures.SHARED_GEN_ID, 1)]
        ]);

        // Navigate while the media fetch is still in flight.
        click(container.querySelector('button[title="Next"]'));
        expect(byTestId('asset-viewer-title')?.textContent).toBe('Asset C zero');

        await act(async () => {
            resolveMedia(new Response(new Uint8Array([104, 105]), { status: 200 }));
            await Promise.resolve();
        });
        await flushAsync(10);

        // Action still runs against workflow B / generation gen-shared with the
        // original image bytes, NOT the newly displayed workflow C asset.
        expect(vi.mocked(runWorkflow).mock.calls).toEqual([
            [
                BASE_URL,
                fixtures.B_ID,
                {
                    prompt: fixtures.FED_TARGET_RAW,
                    namePrefix: 'Input feeder',
                    podUrl: 'https://pod.example/',
                    placement: 'reuse'
                }
            ]
        ]);
        expect(mediaFetch.mock.calls).toEqual([
            [generationResultUrl(BASE_URL, fixtures.B_ID, fixtures.SHARED_GEN_ID, 1)]
        ]);
        // The viewer remains on the navigated-to C asset.
        expect(byTestId('asset-viewer-title')?.textContent).toBe('Asset C zero');
    });

    it('GPU picker captures the B asset target when opened and ignores later viewer navigation', async () => {
        await renderApp();
        await openGalleryAssetB1();

        click(byTestId('viewer-generate'));
        expect(expectedGpuDialogButton('4090')).toBeTruthy();

        // Navigate the viewer behind the picker before choosing a GPU.
        click(container.querySelector('button[title="Next"]'));
        expect(byTestId('asset-viewer-title')?.textContent).toBe('Asset C zero');

        click(expectedGpuDialogButton('4090'));
        await flushAsync(8);

        expect(vi.mocked(runWorkflow).mock.calls).toEqual([
            [
                BASE_URL,
                fixtures.B_ID,
                {
                    sourceGenerationId: fixtures.SHARED_GEN_ID,
                    namePrefix: 'Default',
                    gpu: '4090',
                    placement: 'new'
                }
            ]
        ]);
        expect(vi.mocked(listResultAssets).mock.calls).toHaveLength(1);
    });
});

describe('Gallery Preview parity — Delete busy guard', () => {
    it('ignores Delete during an in-flight Gallery run (even same-frame) and works after busy clears', async () => {
        await renderApp();
        await openGalleryAssetB1();

        let resolveRun!: (value: import('../../api').GenerationEntry) => void;
        const pendingRun = new Promise<import('../../api').GenerationEntry>((resolve) => {
            resolveRun = resolve;
        });
        vi.mocked(runWorkflow).mockReturnValueOnce(pendingRun);

        const podButton = byTestId('viewer-pod-generate-1')!;
        const deleteButton = byTestId('viewer-delete')!;
        // Same-frame dispatch: parent busy ref flips synchronously before React
        // commits the actionBusy prop, so the Gallery guard must use the
        // synchronous current-busy getter too.
        act(() => {
            podButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            deleteButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        await flushAsync(4);

        expect(vi.mocked(deleteGeneration).mock.calls).toEqual([]);
        expect(byTestId('viewer-root')).toBeTruthy();
        expect(byTestId('asset-viewer-title')?.textContent).toBe('Asset B one');

        // Run completes → busy clears → Delete now proceeds with the exact B id.
        await act(async () => {
            resolveRun(fixtures.ACCEPTED_GENERATION);
            await Promise.resolve();
        });
        await flushAsync(10);
        click(byTestId('viewer-delete'));
        await flushAsync(10);

        expect(vi.mocked(deleteGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.B_ID, fixtures.SHARED_GEN_ID]
        ]);
        expect(alertMock.mock.calls).toEqual([]);
    });

    it('ignores Delete during an in-flight Gallery Fork and works after the fork failure clears busy', async () => {
        await renderApp();
        await openGalleryAssetB1();

        let rejectFork!: (reason: unknown) => void;
        const pendingFork = new Promise<{ workflow: import('../../api').WorkflowMeta }>(
            (_, reject) => {
                rejectFork = reject;
            }
        );
        vi.mocked(createWorkflow).mockReturnValueOnce(pendingFork);

        const forkButton = byTestId('viewer-fork-workflow')!;
        const deleteButton = byTestId('viewer-delete')!;
        act(() => {
            forkButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            deleteButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        await flushAsync(4);

        expect(vi.mocked(deleteGeneration).mock.calls).toEqual([]);
        expect(byTestId('viewer-root')).toBeTruthy();

        await act(async () => {
            rejectFork(new Error('fork failed'));
            await Promise.resolve();
        });
        await flushAsync(10);
        expect(alertMock.mock.calls).toEqual([['Failed to fork workflow: fork failed']]);
        expect(vi.mocked(deleteGeneration).mock.calls).toEqual([]);
        expect(byTestId('viewer-root')).toBeTruthy();

        // Busy cleared after the failed Fork → Delete works with exact identity.
        click(byTestId('viewer-delete'));
        await flushAsync(10);
        expect(vi.mocked(deleteGeneration).mock.calls).toEqual([
            [BASE_URL, fixtures.B_ID, fixtures.SHARED_GEN_ID]
        ]);
    });
});
