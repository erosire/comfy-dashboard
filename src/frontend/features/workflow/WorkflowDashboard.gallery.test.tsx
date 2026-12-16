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
    return { WORKFLOW_ID, WORKFLOW_NAME, WORKFLOW_META, WORKFLOW_DETAIL };
});

vi.mock('../../api', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../api')>();
    return {
        ...actual,
        fetchWorkflows: vi.fn(async () => ({ workflows: [fixtures.WORKFLOW_META] })),
        fetchWorkflow: vi.fn(async () => ({ workflow: fixtures.WORKFLOW_DETAIL })),
        fetchGenerations: vi.fn(async () => ({ generations: [] })),
        listResultAssets: vi.fn(async () => ({ results: [], total: 0, limit: 100, offset: 0 })),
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

describe('WorkflowDashboard Gallery page composition', () => {
    it('shows icon navigation above Workflows, opens Gallery, hides editor/footer controls, and returns to Workflows', async () => {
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

        // Gallery hides workflow-scoped editor tabs/content and the generation footer.
        expect(container.querySelector('[data-testid="cloud-drop-zone"]')).toBeNull();
        expect(container.querySelector('[data-testid="cloud-content-area"]')).toBeNull();
        expect(container.querySelector('[data-testid="dashboard-footer"]')).toBeNull();
        expect(container.querySelector('[data-testid="output-view-toggle"]')).toBeNull();
        expect(container.querySelector('[data-testid="auto-generate"]')).toBeNull();
        expect(
            Array.from(container.querySelectorAll('button')).some((button) => button.textContent === '+')
        ).toBe(false);
        expect(container.querySelector('[data-testid="sidebar-nav-gallery"]')?.getAttribute('data-active')).toBe(
            'true'
        );
        expect(
            container.querySelector('[data-testid="sidebar-nav-workflows"]')?.getAttribute('title')
        ).toBe('Back to Workflows');

        click(container.querySelector('[data-testid="sidebar-nav-workflows"]'));

        expect(container.querySelector('[data-testid="gallery-page"]')).toBeNull();
        expect(container.querySelector('[data-testid="cloud-drop-zone"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="dashboard-footer"]')).not.toBeNull();
        expect(
            container.querySelector('[data-testid="sidebar-nav-workflows"]')?.getAttribute('data-active')
        ).toBe('true');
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
