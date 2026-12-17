// =============================================================================
// Gallery top-level page composition tests
//
// Pins the sidebar/page composition contract (R1):
//   - the sidebar icon navigation sits above the Workflows heading;
//   - opening Gallery swaps in GalleryPage, loads the global unfiltered asset
//     list, and hides workflow-scoped editor content + generation footer
//     controls (no broken controls presented as Gallery actions);
//   - the Workflows navigation icon returns to the editor page;
//   - selecting a workflow from the sidebar while on Gallery returns to the
//     Workflows page.
// =============================================================================

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { App } from '../../App';
import { fetchWorkflow, listResultAssets } from '../../api';

// Fixtures live inside vi.hoisted because the vi.mock factory is hoisted
// above ordinary module bindings.
const fixtures = vi.hoisted(() => {
    const WORKFLOW_ID = 'wf-gallery-1';
    const WORKFLOW_NAME = 'Pod Runner';
    const WORKFLOW_META: import('../../api').WorkflowMeta = {
        id: WORKFLOW_ID,
        name: WORKFLOW_NAME,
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
        links: [
            { id: 1, origin_id: 7, origin_slot: 0, target_id: 901, target_slot: 0, type: 'IMAGE' }
        ]
    };
    const WORKFLOW_DETAIL: import('../../api').Workflow = {
        ...WORKFLOW_META,
        nodes: [],
        raw: WORKFLOW_RAW
    };
    const ASSET: import('../../api').ResultAsset = {
        workflowId: WORKFLOW_ID,
        generationId: 'gen-gallery-1',
        resultIndex: 0,
        title: 'Gallery asset',
        createdDate: '2026-10-06T00:00:00.000Z',
        result: {
            type: 'image',
            url: '/v1/comfy/media/root-relative.png',
            mimeType: 'image/png',
            size: 3,
            nodeId: '901',
            tags: []
        }
    };
    return { WORKFLOW_ID, WORKFLOW_NAME, WORKFLOW_META, WORKFLOW_DETAIL, ASSET };
});

vi.mock('../../api', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../api')>();
    return {
        ...actual,
        fetchWorkflows: vi.fn(async () => ({ workflows: [fixtures.WORKFLOW_META] })),
        fetchWorkflow: vi.fn(async () => ({ workflow: fixtures.WORKFLOW_DETAIL })),
        fetchGenerations: vi.fn(async () => ({ generations: [] })),
        listResultAssets: vi.fn(async () => ({
            results: [fixtures.ASSET],
            total: 1,
            limit: 100,
            offset: 0
        })),
        cloudListPods: vi.fn(async () => ({ available_gpus: [], pods: [] }))
    };
});

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = 'http://dashboard.example/v1/comfy';

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
    // jsdom has no layout scrolling; WorkflowSidebar scrolls the selected row.
    Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    localStorage.clear();
    vi.clearAllMocks();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

async function flushAsync(): Promise<void> {
    await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
    });
}

async function renderApp(): Promise<void> {
    await act(async () => {
        root.render(<App configOverrides={{ baseUrl: BASE }} />);
        await Promise.resolve();
    });
    await flushAsync();
    await flushAsync();
}

function click(el: Element | null): void {
    expect(el, 'expected element to exist').toBeTruthy();
    act(() => {
        el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
}

function fireInput(el: Element, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
        setter.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

describe('WorkflowDashboard Gallery page composition', () => {
    it('shows icon navigation above Workflows, opens Gallery with its own footer toggle, hides editor controls, and returns to Workflows', async () => {
        await renderApp();

        const nav = container.querySelector('[data-testid="sidebar-nav"]')!;
        const heading = container.querySelector('[data-testid="workflow-sidebar-heading"]')!;
        expect(nav).not.toBeNull();
        expect(heading).not.toBeNull();
        expect(nav.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(container.querySelector('[data-testid="sidebar-nav-gallery"]')?.getAttribute('aria-label')).toBe(
            'Gallery'
        );
        expect(container.querySelector('[data-testid="sidebar-nav-workflows"]')?.getAttribute('aria-label')).toBe(
            'Workflows'
        );

        // Editor page is active initially: drop zone + generation footer show.
        expect(container.querySelector('[data-testid="cloud-drop-zone"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="dashboard-footer"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="gallery-page"]')).toBeNull();
        expect(vi.mocked(listResultAssets)).not.toHaveBeenCalled();

        click(container.querySelector('[data-testid="sidebar-nav-gallery"]'));

        expect(container.querySelector('[data-testid="gallery-page"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="gallery-title"]')?.textContent).toBe('Gallery');
        expect(vi.mocked(listResultAssets).mock.calls).toEqual([[BASE, {}]]);
        await flushAsync();

        // Gallery hides workflow-scoped editor tabs/content and editor-scoped
        // footer generation controls, while keeping its own footer toggle only.
        expect(container.querySelector('[data-testid="cloud-drop-zone"]')).toBeNull();
        expect(container.querySelector('[data-testid="cloud-content-area"]')).toBeNull();
        expect(container.querySelector('[data-testid="gallery-footer"]')).not.toBeNull();
        const toggle = container.querySelector<HTMLButtonElement>(
            '[data-testid="output-view-toggle"]'
        )!;
        expect(toggle).not.toBeNull();
        expect(toggle.textContent).toBe('List');
        expect(toggle.getAttribute('title')).toBe('Switch to thumbnail grid view');
        expect(container.querySelector('[data-testid="auto-generate"]')).toBeNull();
        expect(container.querySelector('[data-testid^="pod-generate-"]')).toBeNull();
        expect(
            Array.from(container.querySelectorAll('button')).some((button) => button.textContent === '+')
        ).toBe(false);
        // Gallery defaults to list view.
        expect(container.querySelector('[data-testid="gallery-list"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="gallery-grid"]')).toBeNull();
        expect(container.querySelector('[data-testid="sidebar-nav-gallery"]')?.getAttribute('data-active')).toBe(
            'true'
        );
        expect(
            container.querySelector('[data-testid="sidebar-nav-workflows"]')?.getAttribute('title')
        ).toBe('Back to Workflows');

        click(container.querySelector('[data-testid="sidebar-nav-workflows"]'));

        expect(container.querySelector('[data-testid="gallery-page"]')).toBeNull();
        expect(container.querySelector('[data-testid="gallery-footer"]')).toBeNull();
        expect(container.querySelector('[data-testid="cloud-drop-zone"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="dashboard-footer"]')).not.toBeNull();
        expect(
            container.querySelector('[data-testid="sidebar-nav-workflows"]')?.getAttribute('data-active')
        ).toBe('true');
    });

    it('owns an independent Gallery view state: toggling list/thumbs does not refetch or change Workflows OUTPUT view', async () => {
        localStorage.setItem('comfyDashboard:selectedId', fixtures.WORKFLOW_ID);
        await renderApp();

        // Workflows OUTPUT starts in list and can be switched to thumbs.
        click(container.querySelector('[data-testid="tab-results"]'));
        const outputToggle = () =>
            container.querySelector<HTMLButtonElement>('[data-testid="output-view-toggle"]')!;
        expect(outputToggle().textContent).toBe('List');
        click(outputToggle());
        expect(outputToggle().textContent).toBe('Thumbs');

        // Gallery starts at its own independent list state.
        click(container.querySelector('[data-testid="sidebar-nav-gallery"]'));
        await flushAsync();
        expect(container.querySelector('[data-testid="gallery-list"]')).not.toBeNull();
        expect(outputToggle().textContent).toBe('List');
        expect(outputToggle().getAttribute('title')).toBe('Switch to thumbnail grid view');
        expect(vi.mocked(listResultAssets).mock.calls).toEqual([[BASE, {}]]);

        // Search in gallery, then switch view repeatedly: no extra fetches and
        // the search value / loaded cards are preserved.
        const search = container.querySelector<HTMLInputElement>('[data-testid="gallery-search"]')!;
        fireInput(search, 'portrait');
        await flushAsync();
        expect(vi.mocked(listResultAssets).mock.calls).toEqual([
            [BASE, {}],
            [BASE, { q: 'portrait' }]
        ]);

        click(outputToggle());
        expect(outputToggle().textContent).toBe('Thumbs');
        expect(outputToggle().getAttribute('title')).toBe('Switch to list view');
        expect(container.querySelector('[data-testid="gallery-list"]')).toBeNull();
        expect(container.querySelector('[data-testid="gallery-grid"]')).not.toBeNull();
        expect(
            container.querySelector<HTMLInputElement>('[data-testid="gallery-search"]')?.value
        ).toBe('portrait');
        expect(container.querySelectorAll('[data-testid^="gallery-card-"]')).toHaveLength(1);
        expect(vi.mocked(listResultAssets).mock.calls).toHaveLength(2);

        click(outputToggle());
        expect(outputToggle().textContent).toBe('List');
        expect(container.querySelector('[data-testid="gallery-list"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="gallery-grid"]')).toBeNull();
        expect(vi.mocked(listResultAssets).mock.calls).toHaveLength(2);

        // Returning to Workflows keeps its own OUTPUT view state (Thumbs) —
        // Gallery's toggles never mutated it.
        click(container.querySelector('[data-testid="sidebar-nav-workflows"]'));
        expect(outputToggle().textContent).toBe('Thumbs');
        expect(outputToggle().getAttribute('title')).toBe('Switch to list view');
    });

    it('returns to the Workflows path when a workflow is selected from the sidebar while on Gallery', async () => {
        await renderApp();

        click(container.querySelector('[data-testid="sidebar-nav-gallery"]'));
        await flushAsync();
        expect(container.querySelector('[data-testid="gallery-page"]')).not.toBeNull();

        // Selecting a workflow row navigates back to the editor page.
        click(container.querySelector('[data-testid="workflow-item-wf-gallery-1"]'));
        await flushAsync();
        await flushAsync();

        expect(container.querySelector('[data-testid="gallery-page"]')).toBeNull();
        expect(
            container.querySelector('[data-testid="sidebar-nav-workflows"]')?.getAttribute('data-active')
        ).toBe('true');
        expect(vi.mocked(fetchWorkflow).mock.calls).toEqual([
            [`${BASE}/workflows`, fixtures.WORKFLOW_ID]
        ]);
        expect(container.querySelector('[data-testid="cloud-content-area"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="dashboard-footer"]')).not.toBeNull();
    });
});
