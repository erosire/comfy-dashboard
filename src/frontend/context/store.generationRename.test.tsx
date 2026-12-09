// DashboardStore — generation display-title wiring.
//
// The OUTPUT pane renders store.generations, which is rebuilt on every poll.
// These tests pin the integration points that keep a rename visible:
//   1. updateGeneration PUTs `{ title }` through the API helper and mirrors
//      the server-returned title into the local summaries immediately;
//   2. a later refreshGenerations (the poll path) keeps displaying the
//      server-persisted title — list summaries carry `title`;
//   3. a rejected rename leaves the previously displayed title untouched
//      (no optimistic mutation / no false success);
//   4. a list request that STARTED before a successful PUT cannot restore
//      its pre-rename payload when it resolves afterwards, while requests
//      that start after the confirmation remain authoritative;
//   5. a successful response that unexpectedly omits `title` falls back to
//      the submitted title locally (the PUT body itself is unchanged).

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import type { GenerationEntry, GenerationSummary } from '../api';
import { DashboardStoreProvider, useDashboardStore } from './store';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_URL = 'http://api.example/v1/comfy';

let container: HTMLDivElement;
let root: Root;
// Latest store context captured by the probe (refreshed on each render).
let latest: ReturnType<typeof useDashboardStore> | null = null;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    latest = null;
    vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
});

// Manually settled promise: a list request can be held in flight across a
// rename PUT and then resolved with its stale payload on demand.
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function summary(id: string, title?: string): GenerationSummary {
    return {
        id,
        title,
        status: 'completed',
        createdDate: '2026-08-01T00:00:00.000Z',
        completedDate: '2026-08-01T00:00:10.000Z',
        generatedTime: '10.0s',
        error: null,
        resultCount: 1,
        resultItems: [{ type: 'image', mimeType: 'image/png', size: 1, nodeId: '9' }]
    };
}

function entry(id: string, title?: string): GenerationEntry {
    return {
        id,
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

// The probe renders exactly what the OUTPUT pane's display rule would show
// (`title ?? id`) for every summary, so a state update is observable as text.
const Probe: React.FC = () => {
    latest = useDashboardStore();
    return (
        <div data-testid="generation-titles">
            {latest.store.generations.map((g) => `${g.id}:${g.title ?? g.id}`).join('|')}
        </div>
    );
};

function mount(): void {
    act(() =>
        root.render(
            <DashboardStoreProvider
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: 60_000 }}
                initialStore={{
                    workflows: [],
                    selectedId: null,
                    selectedWorkflow: null,
                    searchQuery: '',
                    generations: [summary('gen-a', 'Old label'), summary('gen-b')]
                }}
            >
                <Probe />
            </DashboardStoreProvider>
        )
    );
}

function titles(): string | null {
    return container.querySelector('[data-testid="generation-titles"]')?.textContent ?? null;
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' }
    });
}

describe('DashboardStore — generation rename integration', () => {
    it('mirrors the server-returned title after PUT and keeps it across the list poll', async () => {
        mount();
        expect(titles()).toBe('gen-a:Old label|gen-b:gen-b');

        const fetchMock = vi.mocked(fetch);
        fetchMock.mockResolvedValueOnce(jsonResponse({ generation: entry('gen-a', 'New label') }));

        await act(async () => {
            await latest!.updateGeneration('wf-1', 'gen-a', 'New label');
        });

        // Exact PUT contract: title-only body, id/routes unchanged.
        expect(fetchMock.mock.calls).toEqual([
            [
                `${BASE_URL}/workflows/wf-1/generate/gen-a`,
                {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ title: 'New label' })
                }
            ]
        ]);
        expect(titles()).toBe('gen-a:New label|gen-b:gen-b');

        // The poll replaces the list with server summaries — the persisted
        // title must still render (the server list carries `title`).
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ generations: [summary('gen-a', 'New label'), summary('gen-b')] })
        );
        await act(async () => {
            await latest!.refreshGenerations('wf-1');
        });

        expect(fetchMock.mock.calls[1]).toEqual([`${BASE_URL}/workflows/wf-1/generate`]);
        expect(titles()).toBe('gen-a:New label|gen-b:gen-b');
    });

    it('leaves the previous title on screen when the rename request fails', async () => {
        mount();

        vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ error: 'generation not found' }, 404));

        await act(async () => {
            await expect(latest!.updateGeneration('wf-1', 'gen-a', 'New label')).rejects.toThrow(
                'generation not found'
            );
        });

        // No optimistic change: the old custom title is still displayed.
        expect(titles()).toBe('gen-a:Old label|gen-b:gen-b');
    });

    it('prevents a list response begun before the PUT from restoring the old title', async () => {
        mount();
        const fetchMock = vi.mocked(fetch);

        // A poll leaves before the rename; its payload will be pre-rename.
        const stalePoll = deferred<Response>();
        fetchMock.mockReturnValueOnce(stalePoll.promise);
        let stalePollDone!: Promise<void>;
        act(() => {
            stalePollDone = latest!.refreshGenerations('wf-1');
        });

        // The rename PUT succeeds while that poll is still in flight.
        fetchMock.mockResolvedValueOnce(jsonResponse({ generation: entry('gen-a', 'New label') }));
        await act(async () => {
            await latest!.updateGeneration('wf-1', 'gen-a', 'New label');
        });
        expect(titles()).toBe('gen-a:New label|gen-b:gen-b');

        // The stale poll now lands with the OLD title — it must not overwrite
        // the confirmed one.
        await act(async () => {
            stalePoll.resolve(jsonResponse({ generations: [summary('gen-a', 'Old label'), summary('gen-b')] }));
            await stalePollDone;
        });
        expect(titles()).toBe('gen-a:New label|gen-b:gen-b');

        // The next poll starts AFTER the confirmation, so it is authoritative:
        // a newer server-side title replaces the local one normally.
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ generations: [summary('gen-a', 'Server later'), summary('gen-b')] })
        );
        await act(async () => {
            await latest!.refreshGenerations('wf-1');
        });
        expect(titles()).toBe('gen-a:Server later|gen-b:gen-b');
    });

    it('falls back to the submitted title when the successful response omits it, even across a stale poll', async () => {
        mount();
        const fetchMock = vi.mocked(fetch);

        // A poll leaves before the rename and will report the pre-rename list.
        const stalePoll = deferred<Response>();
        fetchMock.mockReturnValueOnce(stalePoll.promise);
        let stalePollDone!: Promise<void>;
        act(() => {
            stalePollDone = latest!.refreshGenerations('wf-1');
        });

        // Contract stays `{ generation }`; the entry itself has no title.
        fetchMock.mockResolvedValueOnce(jsonResponse({ generation: entry('gen-a') }));
        await act(async () => {
            await latest!.updateGeneration('wf-1', 'gen-a', 'Fallback label');
        });

        // Local mirror keeps the confirmed submitted value rather than
        // regressing to the raw id fallback.
        expect(titles()).toBe('gen-a:Fallback label|gen-b:gen-b');

        // The pre-PUT poll must not undo the fallback either.
        await act(async () => {
            stalePoll.resolve(jsonResponse({ generations: [summary('gen-a', 'Old label'), summary('gen-b')] }));
            await stalePollDone;
        });
        expect(titles()).toBe('gen-a:Fallback label|gen-b:gen-b');
    });

    it('lets a pre-PUT poll apply normally when the rename failed', async () => {
        mount();
        const fetchMock = vi.mocked(fetch);

        const stalePoll = deferred<Response>();
        fetchMock.mockReturnValueOnce(stalePoll.promise);
        let stalePollDone!: Promise<void>;
        act(() => {
            stalePollDone = latest!.refreshGenerations('wf-1');
        });

        fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'generation not found' }, 404));
        await act(async () => {
            await expect(latest!.updateGeneration('wf-1', 'gen-a', 'New label')).rejects.toThrow(
                'generation not found'
            );
        });
        expect(titles()).toBe('gen-a:Old label|gen-b:gen-b');

        // No confirmation happened, so the normal list result is still the
        // truth — no stale protection may pin a never-confirmed title.
        await act(async () => {
            stalePoll.resolve(jsonResponse({ generations: [summary('gen-a', 'Polled label'), summary('gen-b')] }));
            await stalePollDone;
        });
        expect(titles()).toBe('gen-a:Polled label|gen-b:gen-b');
    });
});
