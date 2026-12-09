// useWorkflowActions — generation rename flow.
//
// The OUTPUT-tab name click opens an edit view seeded with the CURRENT
// display title. This test pins the action-layer contract:
//   - nonblank input is TRIMMED and sent through updateGeneration;
//   - the modal only closes AFTER the request resolves successfully;
//   - blank/whitespace Enter is a CANCEL — no mutation, modal closes, the
//     previously displayed title (custom or id fallback) survives;
//   - a rejected request keeps the modal open and leaves local state
//     untouched (no optimistic "saved" state);
//   - cancel/backdrop close without calling the server;
//   - a submit that is still in flight when the user cancels/reopens (even
//     the SAME generation) can no longer close, clear, or alert over the
//     newer rename session when it settles.
//
// The hook is exercised directly through a probe component so the assertions
// target the exact handler semantics the dashboard wires.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import type { GenerationEntry, Workflow, WorkflowMeta } from '../../../../api';
import { useWorkflowActions, type UseWorkflowActionsParams } from './useWorkflowActions';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
// Latest hook return captured by the probe; refreshed on every render.
let latest: ReturnType<typeof useWorkflowActions> | null = null;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    latest = null;
    vi.stubGlobal('alert', vi.fn());
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
});

// Manually settled promise: lets a test leave one rename request in flight
// while it cancels/reopens the editor, then settle the old request on demand.
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

// Minimal generation entry returned by a successful rename request.
function makeGeneration(title?: string): GenerationEntry {
    return {
        id: 'gen-a',
        title,
        status: 'completed',
        createdDate: '2026-08-01T00:00:00.000Z',
        completedDate: '2026-08-01T00:00:10.000Z',
        generatedTime: '10.0s',
        error: null,
        prompt: {},
        result: []
    };
}

function makeParams(updateGeneration: UseWorkflowActionsParams['updateGeneration']): UseWorkflowActionsParams {
    return {
        editingWorkflowId: 'wf-1',
        selectedWorkflow: null,
        cloneWorkflow: vi.fn(async () => ({}) as WorkflowMeta),
        getCurrentRaw: () => null,
        deleteWorkflow: vi.fn(async () => undefined),
        deleteGeneration: vi.fn(async () => undefined),
        updateGeneration,
        updateWorkflow: vi.fn(async () => ({}) as Workflow),
        selectWorkflow: vi.fn(async () => undefined),
        resetEditor: vi.fn()
    };
}

const Probe: React.FC<{ params: UseWorkflowActionsParams }> = ({ params }) => {
    latest = useWorkflowActions(params);
    return null;
};

function mount(params: UseWorkflowActionsParams): void {
    act(() => root.render(<Probe params={params} />));
}

describe('useWorkflowActions — generation rename', () => {
    it('trims and saves a nonblank title only after the request succeeds', async () => {
        const updateGeneration = vi.fn(async (_workflowId: string, _generateId: string, title: string) =>
            makeGeneration(title)
        );
        mount(makeParams(updateGeneration));

        act(() => latest!.openGenerationRename('gen-a', 'Old label'));
        expect(latest!.generationRenameTarget).toBe('gen-a');
        expect(latest!.generationRenameValue).toBe('Old label');

        act(() => latest!.setGenerationRenameValue('   New portrait   '));
        await act(async () => {
            await latest!.submitGenerationRename();
        });

        expect(updateGeneration.mock.calls).toEqual([['wf-1', 'gen-a', 'New portrait']]);
        // Only after the request resolved does the modal close.
        expect(latest!.generationRenameTarget).toBeNull();
        expect(latest!.generationRenameValue).toBe('');
    });

    it('treats blank/whitespace as cancel — closes with no mutation', async () => {
        const updateGeneration = vi.fn(async () => makeGeneration());
        mount(makeParams(updateGeneration));

        act(() => latest!.openGenerationRename('gen-a', 'Old label'));
        act(() => latest!.setGenerationRenameValue('   \n\t  '));
        await act(async () => {
            await latest!.submitGenerationRename();
        });

        expect(updateGeneration).not.toHaveBeenCalled();
        expect(latest!.generationRenameTarget).toBeNull();
        expect(latest!.generationRenameValue).toBe('');
    });

    it('keeps the modal open and leaves the old title on screen when the request rejects', async () => {
        const updateGeneration = vi.fn(async () => {
            throw new Error('server exploded');
        });
        mount(makeParams(updateGeneration));

        act(() => latest!.openGenerationRename('gen-a', 'Old label'));
        act(() => latest!.setGenerationRenameValue('New portrait'));
        await act(async () => {
            await latest!.submitGenerationRename();
        });

        expect(updateGeneration).toHaveBeenCalledWith('wf-1', 'gen-a', 'New portrait');
        // No success was reported: the edit view stays open for retry/cancel.
        expect(latest!.generationRenameTarget).toBe('gen-a');
        expect(latest!.generationRenameValue).toBe('New portrait');
        expect(vi.mocked(alert)).toHaveBeenCalledTimes(1);
    });

    it('cancels without calling the server from Cancel/backdrop', () => {
        const updateGeneration = vi.fn(async () => makeGeneration());
        mount(makeParams(updateGeneration));

        act(() => latest!.openGenerationRename('gen-a', 'Old label'));
        act(() => latest!.setGenerationRenameValue('Half typed'));
        act(() => latest!.cancelGenerationRename());

        expect(updateGeneration).not.toHaveBeenCalled();
        expect(latest!.generationRenameTarget).toBeNull();
        expect(latest!.generationRenameValue).toBe('');
    });

    it('keeps the editor open while its own request is in flight, then closes on success', async () => {
        const pendingRename = deferred<GenerationEntry>();
        const updateGeneration = vi.fn(() => pendingRename.promise);
        mount(makeParams(updateGeneration));

        act(() => latest!.openGenerationRename('gen-a', 'Old label'));
        act(() => latest!.setGenerationRenameValue('New portrait'));
        let pendingSubmit!: Promise<void>;
        act(() => {
            pendingSubmit = latest!.submitGenerationRename();
        });

        // Await-before-close: nothing is reported as saved yet.
        expect(latest!.generationRenameTarget).toBe('gen-a');
        expect(latest!.generationRenameValue).toBe('New portrait');

        await act(async () => {
            pendingRename.resolve(makeGeneration('New portrait'));
            await pendingSubmit;
        });

        expect(updateGeneration.mock.calls).toEqual([['wf-1', 'gen-a', 'New portrait']]);
        expect(latest!.generationRenameTarget).toBeNull();
        expect(latest!.generationRenameValue).toBe('');
        expect(alert).not.toHaveBeenCalled();
    });

    it('ignores a stale success after the user moves on to a different generation', async () => {
        const pendingRename = deferred<GenerationEntry>();
        const updateGeneration = vi.fn(() => pendingRename.promise);
        mount(makeParams(updateGeneration));

        act(() => latest!.openGenerationRename('gen-a', 'A old'));
        act(() => latest!.setGenerationRenameValue('A new'));
        let pendingSubmit!: Promise<void>;
        act(() => {
            pendingSubmit = latest!.submitGenerationRename();
        });

        // Move on before gen-a settles: cancel then open gen-b with a draft.
        act(() => latest!.cancelGenerationRename());
        act(() => latest!.openGenerationRename('gen-b', 'B old'));
        act(() => latest!.setGenerationRenameValue('B draft'));

        await act(async () => {
            pendingRename.resolve(makeGeneration('A new'));
            await pendingSubmit;
        });

        // The stale PUT still reached the server, but it must not touch the
        // newer editor session.
        expect(updateGeneration.mock.calls).toEqual([['wf-1', 'gen-a', 'A new']]);
        expect(latest!.generationRenameTarget).toBe('gen-b');
        expect(latest!.generationRenameValue).toBe('B draft');
        expect(alert).not.toHaveBeenCalled();
    });

    it('ignores a stale rejection after the user moves on to a different generation', async () => {
        const pendingRename = deferred<GenerationEntry>();
        const updateGeneration = vi.fn(() => pendingRename.promise);
        mount(makeParams(updateGeneration));

        act(() => latest!.openGenerationRename('gen-a', 'A old'));
        act(() => latest!.setGenerationRenameValue('A new'));
        let pendingSubmit!: Promise<void>;
        act(() => {
            pendingSubmit = latest!.submitGenerationRename();
        });

        act(() => latest!.cancelGenerationRename());
        act(() => latest!.openGenerationRename('gen-b', 'B old'));
        act(() => latest!.setGenerationRenameValue('B draft'));

        await act(async () => {
            pendingRename.reject(new Error('late failure'));
            await pendingSubmit;
        });

        // No alert over the newer session, no close, no cleared draft.
        expect(alert).not.toHaveBeenCalled();
        expect(latest!.generationRenameTarget).toBe('gen-b');
        expect(latest!.generationRenameValue).toBe('B draft');
    });

    it('ignores a stale success after reopening the SAME generation', async () => {
        const pendingRename = deferred<GenerationEntry>();
        const updateGeneration = vi
            .fn()
            .mockReturnValueOnce(pendingRename.promise)
            .mockImplementation(async (_workflowId: string, _generateId: string, title: string) =>
                makeGeneration(title)
            );
        mount(makeParams(updateGeneration));

        act(() => latest!.openGenerationRename('gen-a', 'Old label'));
        act(() => latest!.setGenerationRenameValue('First save'));
        let pendingSubmit!: Promise<void>;
        act(() => {
            pendingSubmit = latest!.submitGenerationRename();
        });

        // A token per edit session — not just the target id — must protect a
        // reopen of the same generation.
        act(() => latest!.cancelGenerationRename());
        act(() => latest!.openGenerationRename('gen-a', 'Old label'));
        act(() => latest!.setGenerationRenameValue('Second draft'));

        await act(async () => {
            pendingRename.resolve(makeGeneration('First save'));
            await pendingSubmit;
        });

        expect(latest!.generationRenameTarget).toBe('gen-a');
        expect(latest!.generationRenameValue).toBe('Second draft');

        // The new session still saves and closes normally.
        await act(async () => {
            await latest!.submitGenerationRename();
        });

        expect(updateGeneration.mock.calls).toEqual([
            ['wf-1', 'gen-a', 'First save'],
            ['wf-1', 'gen-a', 'Second draft']
        ]);
        expect(latest!.generationRenameTarget).toBeNull();
        expect(latest!.generationRenameValue).toBe('');
        expect(alert).not.toHaveBeenCalled();
    });
});
