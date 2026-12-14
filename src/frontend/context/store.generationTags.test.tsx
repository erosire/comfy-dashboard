// DashboardStore — per-result tag wiring.
//
// The settings dialog writes through the store so tag edits behave like
// renames: the PUT resolves only once the server accepted the set and returns
// the NORMALIZED tags; the store mirrors that echo into the local summaries
// immediately, and a list poll that was already in flight cannot restore the
// pre-update tag set. A rejected PUT leaves the previous tags displayed.
//
// Tags are per result item: updating index 0 must never touch index 1.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import type { GenerationResultMeta, GenerationSummary } from '../api';
import { DashboardStoreProvider, useDashboardStore } from './store';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_URL = 'http://api.example/v1/comfy';

let container: HTMLDivElement;
let root: Root;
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

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function image(tags?: string[]): GenerationResultMeta {
    return { type: 'image', mimeType: 'image/png', size: 1, nodeId: '9', tags };
}

function summary(id: string, resultItems: GenerationResultMeta[]): GenerationSummary {
    return {
        id,
        status: 'completed',
        createdDate: '2026-08-01T00:00:00.000Z',
        completedDate: '2026-08-01T00:00:10.000Z',
        generatedTime: '10.0s',
        error: null,
        resultCount: resultItems.length,
        resultItems
    };
}

// Observable projection: `id:tags-of-item-0|tags-of-item-1`.
const Probe: React.FC = () => {
    latest = useDashboardStore();
    const rendered = latest.store.generations
        .map(
            (generation) =>
                `${generation.id}:${(generation.resultItems ?? [])
                    .map((item) => ((item.tags ?? []).length > 0 ? (item.tags ?? []).join('+') : '—'))
                    .join('|')}`
        )
        .join('/');
    return <div data-testid="generation-tags">{rendered}</div>;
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
                    generations: [summary('gen-a', [image(['old']), image()]), summary('gen-b', [image(['b'])])]
                }}
            >
                <Probe />
            </DashboardStoreProvider>
        )
    );
}

function tags(): string | null {
    return container.querySelector('[data-testid="generation-tags"]')?.textContent ?? null;
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' }
    });
}

describe('DashboardStore — generation result tags', () => {
    it('PUTs the result tag set and mirrors the server-normalized echo', async () => {
        mount();
        expect(tags()).toBe('gen-a:old|—/gen-b:b');

        const fetchMock = vi.mocked(fetch);
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ generationId: 'gen-a', resultIndex: 0, tags: ['Portrait', 'night'] })
        );

        await act(async () => {
            await latest!.updateGenerationResultTags('wf-1', 'gen-a', 0, [' Portrait ', 'night', 'PORTRAIT']);
        });

        // Exact route/body contract: the WHOLE set is replaced for this one
        // result index.
        expect(fetchMock.mock.calls).toEqual([
            [
                `${BASE_URL}/workflows/wf-1/generate/gen-a/result/0/tags`,
                {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ tags: [' Portrait ', 'night', 'PORTRAIT'] })
                }
            ]
        ]);
        // The echo (normalized) is what the UI displays, not the raw input.
        expect(tags()).toBe('gen-a:Portrait+night|—/gen-b:b');
    });

    it('updates only the addressed result and leaves sibling results untouched', async () => {
        mount();

        vi.mocked(fetch).mockResolvedValueOnce(
            jsonResponse({ generationId: 'gen-a', resultIndex: 1, tags: ['second'] })
        );
        await act(async () => {
            await latest!.updateGenerationResultTags('wf-1', 'gen-a', 1, ['second']);
        });

        expect(tags()).toBe('gen-a:old|second/gen-b:b');

        // Clearing index 0 is an empty array replacement, not a deletion of
        // the result item itself.
        vi.mocked(fetch).mockResolvedValueOnce(
            jsonResponse({ generationId: 'gen-a', resultIndex: 0, tags: [] })
        );
        await act(async () => {
            await latest!.updateGenerationResultTags('wf-1', 'gen-a', 0, []);
        });
        expect(tags()).toBe('gen-a:—|second/gen-b:b');
    });

    it('leaves the previous tags on screen when the update is rejected', async () => {
        mount();

        vi.mocked(fetch).mockResolvedValueOnce(
            jsonResponse({ error: 'tag "x" exceeds 64 characters' }, 400)
        );
        await act(async () => {
            await expect(
                latest!.updateGenerationResultTags('wf-1', 'gen-a', 0, ['x'.repeat(65)])
            ).rejects.toThrow('tag "x" exceeds 64 characters');
        });

        expect(tags()).toBe('gen-a:old|—/gen-b:b');
    });

    it('prevents a list response begun before the PUT from restoring old tags', async () => {
        mount();
        const fetchMock = vi.mocked(fetch);

        // A poll leaves before the tag update; its payload will be pre-update.
        const stalePoll = deferred<Response>();
        fetchMock.mockReturnValueOnce(stalePoll.promise);
        let stalePollDone!: Promise<void>;
        act(() => {
            stalePollDone = latest!.refreshGenerations('wf-1');
        });

        fetchMock.mockResolvedValueOnce(
            jsonResponse({ generationId: 'gen-a', resultIndex: 0, tags: ['fresh'] })
        );
        await act(async () => {
            await latest!.updateGenerationResultTags('wf-1', 'gen-a', 0, ['fresh']);
        });
        expect(tags()).toBe('gen-a:fresh|—/gen-b:b');

        // The stale poll now lands with the OLD tags — it must not overwrite
        // the confirmed set.
        await act(async () => {
            stalePoll.resolve(
                jsonResponse({ generations: [summary('gen-a', [image(['old']), image()]), summary('gen-b', [image(['b'])])] })
            );
            await stalePollDone;
        });
        expect(tags()).toBe('gen-a:fresh|—/gen-b:b');

        // A poll that starts AFTER the confirmation is authoritative: a newer
        // server-side tag set replaces the local one normally.
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                generations: [summary('gen-a', [image(['server-later']), image()]), summary('gen-b', [image(['b'])])]
            })
        );
        await act(async () => {
            await latest!.refreshGenerations('wf-1');
        });
        expect(tags()).toBe('gen-a:server-later|—/gen-b:b');
    });

    it('falls back to the submitted set when a successful response omits tags', async () => {
        mount();

        // Contract violation tolerated like the title fallback: never regress
        // to an empty display for a request the server accepted.
        vi.mocked(fetch).mockResolvedValueOnce(
            jsonResponse({ generationId: 'gen-a', resultIndex: 0 } as unknown)
        );
        await act(async () => {
            await latest!.updateGenerationResultTags('wf-1', 'gen-a', 0, ['fallback']);
        });

        expect(tags()).toBe('gen-a:fallback|—/gen-b:b');
    });
});
