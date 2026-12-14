// =============================================================================
// Failed-generation ERROR dialog — full composition tests
//
// Mounts the REAL <App /> and mocks only the API module boundary. Pins the
// user-visible failure flow on the OUTPUT tab:
//   1. Clicking a failed generation ROW opens GenerationErrorDialog with the
//      real GenerationSummary.error text — NOT the rename editor.
//   2. Clicking a failed generation NAME follows the same error path (failed
//      generations cannot be renamed).
//   3. The dialog's View log action closes the error view and opens the
//      existing GenerationLogDialog via fetchGenerationLog, preserving the
//      Copy + retry debugging path.
// =============================================================================

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { App } from '../../App';
import { fetchGenerationLog } from '../../api';

const BASE_URL = 'http://api.example/v1/comfy';

const fixtures = vi.hoisted(() => {
    const WORKFLOW_ID = 'wf-error-1';
    const FAILED_ID = 'gen-error';
    const OK_ID = 'gen-ok';

    const WORKFLOW_META: import('../../api').WorkflowMeta = {
        id: WORKFLOW_ID,
        name: 'Error runner',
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

    // A long unbroken token pins the wrap behavior end-to-end.
    const ERROR_TEXT = `Terminal error: ${'x'.repeat(240)}`;
    const FAILED_GENERATION: import('../../api').GenerationSummary = {
        id: FAILED_ID,
        title: 'Broken label',
        status: 'failed',
        createdDate: '2026-10-06T00:00:00.000Z',
        completedDate: null,
        generatedTime: null,
        error: ERROR_TEXT,
        resultCount: 0,
        resultItems: []
    };

    const OK_GENERATION: import('../../api').GenerationSummary = {
        id: OK_ID,
        title: 'Fine label',
        status: 'completed',
        createdDate: '2026-10-06T00:00:00.000Z',
        completedDate: '2026-10-06T00:00:10.000Z',
        generatedTime: '10.0s',
        error: null,
        resultCount: 1,
        resultItems: [{ type: 'image', mimeType: 'image/png', size: 1, nodeId: '901' }]
    };

    return { WORKFLOW_ID, FAILED_ID, OK_ID, WORKFLOW_META, WORKFLOW_DETAIL, ERROR_TEXT, FAILED_GENERATION, OK_GENERATION };
});

vi.mock('../../api', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../api')>();
    return {
        ...actual,
        fetchWorkflows: vi.fn(async () => ({ workflows: [fixtures.WORKFLOW_META] })),
        fetchWorkflow: vi.fn(async () => ({ workflow: fixtures.WORKFLOW_DETAIL })),
        cloudListPods: vi.fn(async () => ({ available_gpus: [], pods: [] })),
        fetchGenerations: vi.fn(async () => ({
            generations: [fixtures.FAILED_GENERATION, fixtures.OK_GENERATION]
        })),
        fetchGenerationLog: vi.fn(async () => ({
            log: '[2026-10-06T00:00:10.000Z] Terminal error: KSampler exploded'
        }))
    };
});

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

describe('WorkflowDashboard failed-generation error dialog', () => {
    it('opens the real error from the row and name, then View log opens the log dialog', async () => {
        await renderApp();
        click(byTestId('tab-results'));

        // Row click → error dialog, not the rename editor.
        click(byTestId(`gen-item-${fixtures.FAILED_ID}`));
        expect(byTestId('generation-error-dialog')).toBeTruthy();
        expect(byTestId('generation-error-message')!.textContent).toBe(fixtures.ERROR_TEXT);
        expect(byTestId('generation-rename-dialog')).toBeNull();
        expect(byTestId('generation-error-status')!.textContent).toBe('failed');

        // The row opener leaves focus INSIDE the modal; Escape dispatched
        // from that focused panel closes it (real keydown path).
        expect(document.activeElement).toBe(byTestId('generation-error-panel'));
        act(() => {
            (document.activeElement as HTMLElement).dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
            );
        });
        expect(byTestId('generation-error-dialog')).toBeNull();

        // The NAME click follows the same error path.
        click(byTestId(`gen-rename-${fixtures.FAILED_ID}`));
        expect(byTestId('generation-error-dialog')).toBeTruthy();
        expect(byTestId('generation-rename-dialog')).toBeNull();
        expect(document.activeElement).toBe(byTestId('generation-error-panel'));

        // View log closes the error view and opens the existing log dialog
        // for the SAME generation, with the fetched trail.
        await clickAndFlush(byTestId('generation-error-view-log'));
        expect(vi.mocked(fetchGenerationLog).mock.calls).toEqual([
            [BASE_URL, fixtures.WORKFLOW_ID, fixtures.FAILED_ID]
        ]);
        expect(byTestId('generation-error-dialog')).toBeNull();
        expect(byTestId('generation-log-dialog')).toBeTruthy();
        expect(
            container.querySelector<HTMLTextAreaElement>('[data-testid="generation-log-text"]')!.value
        ).toBe('[2026-10-06T00:00:10.000Z] Terminal error: KSampler exploded');
    });

    it('routes a completed generation to the viewer instead', async () => {
        await renderApp();
        click(byTestId('tab-results'));

        click(byTestId(`gen-item-${fixtures.OK_ID}`));
        expect(byTestId('generation-error-dialog')).toBeNull();
        expect(byTestId('viewer-root')).toBeTruthy();
    });
});
