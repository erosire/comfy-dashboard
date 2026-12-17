// GalleryPage tests — shared gallery asset browsing/search/viewer.
//
// Pins the R2/R3/R8/R9 contracts:
//   - initial load uses the unfiltered listResultAssets call (no criteria,
//     no pagination), defaults to the compact LIST view, and renders media/
//     metadata/tags for image/video/audio including untagged assets;
//   - tag/text changes reset pagination, Load more appends duplicates-safe,
//     and stale responses cannot overwrite a newer search;
//   - loading, error (+ retry), and empty states are real rendered states;
//   - the view prop switches list ⇄ thumbs without refetching or resetting
//     search/loaded pagination; thumbs keeps the established 4/2 grid;
//   - clicking a card in either view opens the shared ResultViewer with the
//     absolute generationResultUrl media path and Gallery metadata, navigates
//     by wrapping across loaded results from DIFFERENT workflows, and closes;
//   - quick-delete (desktop + mobile reveal) removes the whole source
//     generation across sibling result indices, advances/closes the viewer,
//     and preserves state + alerts on failure.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import type {
    ResultAsset,
    ResultAssetListResponse,
    WorkflowMeta
} from '../../../api';
import { deleteGeneration, generationResultUrl, listResultAssets } from '../../../api';
import { GalleryPage } from './GalleryPage';

vi.mock('../../../api', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../api')>();
    return {
        ...actual,
        listResultAssets: vi.fn(),
        deleteGeneration: vi.fn()
    };
});

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = 'http://dashboard.example/v1/comfy';

const workflows: WorkflowMeta[] = [
    {
        id: 'wf-1',
        name: 'Portrait Flow',
        nodeCount: 2,
        createdDate: '2026-08-01T00:00:00.000Z',
        modifiedDate: '2026-08-01T00:00:00.000Z'
    },
    {
        id: 'wf-2',
        name: 'Second Flow',
        nodeCount: 2,
        createdDate: '2026-08-01T00:00:00.000Z',
        modifiedDate: '2026-08-01T00:00:00.000Z'
    }
];

function makeAsset(overrides: Partial<ResultAsset> = {}): ResultAsset {
    return {
        workflowId: 'wf-1',
        generationId: 'gen-1',
        resultIndex: 0,
        title: 'Sunset over ridge',
        createdDate: '2026-08-01T10:20:30.000Z',
        result: {
            type: 'image',
            url: '/v1/comfy/media/result-root-relative.png',
            mimeType: 'image/png',
            size: 3,
            nodeId: '7',
            tags: ['portrait', 'night']
        },
        ...overrides
    };
}

function makeResponse(
    results: ResultAsset[],
    overrides: Partial<ResultAssetListResponse> = {}
): ResultAssetListResponse {
    return {
        results,
        total: results.length,
        limit: 100,
        offset: 0,
        ...overrides
    };
}

type Deferred<T> = {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason: unknown) => void;
};

function makeDeferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

let container: HTMLDivElement;
let root: Root;
const listMock = vi.mocked(listResultAssets);
const deleteMock = vi.mocked(deleteGeneration);
let alertMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    listMock.mockReset();
    deleteMock.mockReset();
    alertMock = vi.fn();
    vi.stubGlobal('alert', alertMock);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
});

async function flush(turns = 4): Promise<void> {
    await act(async () => {
        for (let i = 0; i < turns; i += 1) await Promise.resolve();
    });
}

function renderGallery(view?: 'list' | 'thumbs'): void {
    act(() => {
        root.render(<GalleryPage baseUrl={BASE} workflows={workflows} view={view} />);
    });
}

async function resolveDeferred<T>(item: Deferred<T>, value: T): Promise<void> {
    await act(async () => {
        item.resolve(value);
        await Promise.resolve();
    });
    await flush();
}

function fireInput(el: Element, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
}

function card(key: string): HTMLElement | null {
    return container.querySelector<HTMLElement>(`[data-testid="gallery-card-${key}"]`);
}

function click(el: Element | null): void {
    expect(el, 'expected element to exist').toBeTruthy();
    act(() => {
        el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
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

describe('GalleryPage', () => {
    it('initially loads all assets unfiltered in list view and renders media/metadata/tags including untagged assets', async () => {
        const image = makeAsset();
        const video = makeAsset({
            generationId: 'gen-2',
            resultIndex: 1,
            title: 'Ridge loop',
            createdDate: '2026-08-02T11:00:00.000Z',
            result: {
                type: 'video',
                url: '/v1/comfy/media/result-root-relative.mp4',
                mimeType: 'video/mp4',
                size: 2048,
                nodeId: '8',
                tags: []
            }
        });
        const audio = makeAsset({
            workflowId: 'wf-2',
            generationId: 'gen-3',
            resultIndex: 0,
            title: 'Ambient track',
            createdDate: '2026-08-03T12:00:00.000Z',
            result: {
                type: 'audio',
                url: '/v1/comfy/media/result-root-relative.wav',
                mimeType: 'audio/wav',
                size: 1024,
                nodeId: '9',
                tags: []
            }
        });
        const request = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(request.promise);

        renderGallery();

        // Initial load is the unfiltered source call and starts in loading state.
        expect(listMock.mock.calls).toEqual([[BASE, {}]]);
        expect(container.querySelector('[data-testid="gallery-loading"]')?.textContent).toBe(
            'Loading assets…'
        );
        expect(container.querySelectorAll('[data-testid^="gallery-card-"]')).toHaveLength(0);

        await resolveDeferred(request, makeResponse([image, video, audio]));

        expect(container.querySelector('[data-testid="gallery-loading"]')).toBeNull();
        expect(container.querySelectorAll('[data-testid^="gallery-card-"]')).toHaveLength(3);
        // Gallery defaults to LIST (no thumbs grid); rows carry identical
        // activation roles and asset keys.
        expect(container.querySelector('[data-testid="gallery-browser"]')?.getAttribute('data-view')).toBe(
            'list'
        );
        expect(container.querySelector('[data-testid="gallery-list"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="gallery-grid"]')).toBeNull();
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 3 of 3 assets'
        );

        // Image row metadata + media use generationResultUrl, not result.url.
        const imageKey = 'wf-1:gen-1:0';
        expect(card(imageKey)).not.toBeNull();
        expect(card(imageKey)?.getAttribute('role')).toBe('button');
        expect(card(imageKey)?.getAttribute('data-view')).toBe('list');
        expect(container.querySelector(`[data-testid="gallery-title-${imageKey}"]`)?.textContent).toBe(
            'Sunset over ridge'
        );
        expect(container.querySelector(`[data-testid="gallery-workflow-${imageKey}"]`)?.textContent).toBe(
            'Portrait Flow'
        );
        expect(container.querySelector(`[data-testid="gallery-date-${imageKey}"]`)?.textContent).toBe(
            '2026-08-01T10:20:30.000Z'
        );
        expect(
            Array.from(container.querySelectorAll(`[data-testid^="gallery-tag-${imageKey}-"]`)).map(
                (el) => el.textContent
            )
        ).toEqual(['portrait', 'night']);
        const expectedImageUrl = generationResultUrl(BASE, 'wf-1', 'gen-1', 0);
        const imageMedia = container.querySelector<HTMLImageElement>(
            `[data-testid="gallery-media-${imageKey}"]`
        )!;
        expect(imageMedia.tagName).toBe('IMG');
        expect(imageMedia.getAttribute('src')).toBe(expectedImageUrl);
        expect(imageMedia.getAttribute('src')).not.toBe('/v1/comfy/media/result-root-relative.png');

        // Video + audio rows are usable media kinds, untagged assets still render.
        const videoKey = 'wf-1:gen-2:1';
        const audioKey = 'wf-2:gen-3:0';
        expect(
            container.querySelector<HTMLVideoElement>(`[data-testid="gallery-media-${videoKey}"]`)!
                .getAttribute('src')
        ).toBe(generationResultUrl(BASE, 'wf-1', 'gen-2', 1));
        expect(
            container.querySelector<HTMLAudioElement>(`[data-testid="gallery-media-${audioKey}"]`)!
                .getAttribute('src')
        ).toBe(generationResultUrl(BASE, 'wf-2', 'gen-3', 0));
        expect(container.querySelector(`[data-testid="gallery-untagged-${videoKey}"]`)?.textContent).toBe(
            'untagged'
        );
        expect(container.querySelector(`[data-testid="gallery-untagged-${audioKey}"]`)?.textContent).toBe(
            'untagged'
        );
        expect(container.querySelector(`[data-testid="gallery-workflow-${audioKey}"]`)?.textContent).toBe(
            'Second Flow'
        );
    });

    it('switches list ⇄ thumbs without refetching or resetting search/pages, and opens the viewer from both views', async () => {
        const a = makeAsset();
        const b = makeAsset({
            generationId: 'gen-2',
            resultIndex: 0,
            title: 'B',
            result: { ...makeAsset().result, tags: [] }
        });
        const c = makeAsset({
            generationId: 'gen-3',
            resultIndex: 0,
            title: 'C',
            result: { ...makeAsset().result, tags: [] }
        });

        const first = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(first.promise);
        renderGallery();
        await resolveDeferred(first, makeResponse([a, b], { total: 3, limit: 2, offset: 0 }));

        // Search while staying in list view: criteria resets pagination.
        const search = container.querySelector<HTMLInputElement>('[data-testid="gallery-search"]')!;
        const searchRequest = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(searchRequest.promise);
        act(() => fireInput(search, 'portrait'));
        expect(listMock.mock.calls[1]).toEqual([BASE, { q: 'portrait' }]);
        await resolveDeferred(
            searchRequest,
            makeResponse([a, b], { total: 3, limit: 2, offset: 0 })
        );

        // Load a second page in list view.
        const loadMore = container.querySelector<HTMLButtonElement>(
            '[data-testid="gallery-load-more"]'
        )!;
        const second = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(second.promise);
        act(() => loadMore.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        expect(listMock.mock.calls[2]).toEqual([BASE, { q: 'portrait', limit: 2, offset: 2 }]);
        await resolveDeferred(
            second,
            makeResponse([b, c], { total: 3, limit: 2, offset: 2 })
        );
        expect(
            Array.from(container.querySelectorAll('[data-testid^="gallery-card-"]')).map((el) =>
                el.getAttribute('data-asset-key')
            )
        ).toEqual(['wf-1:gen-1:0', 'wf-1:gen-2:0', 'wf-1:gen-3:0']);

        // Re-render with thumbs: no refetch, search/count/results preserved.
        act(() => {
            root.render(<GalleryPage baseUrl={BASE} workflows={workflows} view="thumbs" />);
        });
        expect(listMock.mock.calls).toHaveLength(3);
        expect(container.querySelector<HTMLInputElement>('[data-testid="gallery-search"]')?.value).toBe(
            'portrait'
        );
        expect(container.querySelector('[data-testid="gallery-list"]')).toBeNull();
        const grid = container.querySelector('[data-testid="gallery-grid"]')!;
        expect(grid).not.toBeNull();
        expect(grid.getAttribute('data-columns')).toBe('4');
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 3 of 3 assets'
        );
        expect(
            Array.from(container.querySelectorAll('[data-testid^="gallery-card-"]')).map((el) => [
                el.getAttribute('data-asset-key'),
                el.getAttribute('data-view')
            ])
        ).toEqual([
            ['wf-1:gen-1:0', 'thumbs'],
            ['wf-1:gen-2:0', 'thumbs'],
            ['wf-1:gen-3:0', 'thumbs']
        ]);
        expect(
            container
                .querySelector<HTMLImageElement>('[data-testid="gallery-media-wf-1:gen-1:0"]')!
                .getAttribute('src')
        ).toBe(generationResultUrl(BASE, 'wf-1', 'gen-1', 0));

        // Viewer opens from the thumbs grid.
        click(card('wf-1:gen-2:0'));
        expect(container.querySelector('[data-testid="viewer-root"]')).not.toBeNull();
        expect(
            container
                .querySelector<HTMLImageElement>('[data-testid="viewer-content"] img')!
                .getAttribute('src')
        ).toBe(generationResultUrl(BASE, 'wf-1', 'gen-2', 0));
        click(container.querySelector('[data-testid="viewer-root"]'));
        expect(container.querySelector('[data-testid="viewer-root"]')).toBeNull();

        // Back to list: still no refetch, same loaded pages/search.
        act(() => {
            root.render(<GalleryPage baseUrl={BASE} workflows={workflows} view="list" />);
        });
        expect(listMock.mock.calls).toHaveLength(3);
        expect(container.querySelector('[data-testid="gallery-grid"]')).toBeNull();
        expect(container.querySelector('[data-testid="gallery-list"]')).not.toBeNull();
        expect(container.querySelector<HTMLInputElement>('[data-testid="gallery-search"]')?.value).toBe(
            'portrait'
        );
        expect(
            Array.from(container.querySelectorAll('[data-testid^="gallery-card-"]')).map((el) =>
                el.getAttribute('data-asset-key')
            )
        ).toEqual(['wf-1:gen-1:0', 'wf-1:gen-2:0', 'wf-1:gen-3:0']);

        // Viewer also opens from the list rows.
        click(card('wf-1:gen-3:0'));
        expect(container.querySelector('[data-testid="viewer-root"]')).not.toBeNull();
        expect(
            container
                .querySelector<HTMLImageElement>('[data-testid="viewer-content"] img')!
                .getAttribute('src')
        ).toBe(generationResultUrl(BASE, 'wf-1', 'gen-3', 0));
    });

    it('renders thumbs grid with 4 columns on desktop and 2 columns on mobile', async () => {
        listMock.mockResolvedValue(makeResponse([makeAsset()]));
        renderGallery('thumbs');
        await flush();
        expect(container.querySelector('[data-testid="gallery-grid"]')?.getAttribute('data-columns')).toBe(
            '4'
        );

        act(() => root.unmount());
        root = createRoot(container);
        stubMobileMatchMedia();
        listMock.mockReset();
        listMock.mockResolvedValue(makeResponse([makeAsset()]));
        renderGallery('thumbs');
        await flush();
        expect(container.querySelector('[data-testid="gallery-grid"]')?.getAttribute('data-columns')).toBe(
            '2'
        );
    });

    it('changes search/tag criteria with reset pagination and appends Load more without duplicate identities', async () => {
        const a = makeAsset();
        const b = makeAsset({ generationId: 'gen-2', resultIndex: 0, title: 'B', result: { ...makeAsset().result, tags: [] } });
        const c = makeAsset({ generationId: 'gen-3', resultIndex: 0, title: 'C', result: { ...makeAsset().result, tags: [] } });
        const first = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(first.promise);

        renderGallery();
        await resolveDeferred(first, makeResponse([a, b], { total: 4, limit: 2, offset: 0 }));

        // Load more is offered while results.length < total.
        const loadMore = container.querySelector<HTMLButtonElement>('[data-testid="gallery-load-more"]')!;
        expect(loadMore).not.toBeNull();
        expect(loadMore.textContent).toBe('Load more');

        const second = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(second.promise);
        act(() => loadMore.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        expect(listMock.mock.calls[1]).toEqual([BASE, { limit: 2, offset: 2 }]);
        await resolveDeferred(second, makeResponse([b, c], { total: 4, limit: 2, offset: 2 }));

        // Page overlap is de-duplicated by workflow/generation/result identity.
        expect(
            Array.from(container.querySelectorAll('[data-testid^="gallery-card-"]')).map((el) =>
                el.getAttribute('data-asset-key')
            )
        ).toEqual(['wf-1:gen-1:0', 'wf-1:gen-2:0', 'wf-1:gen-3:0']);
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 3 of 4 assets'
        );

        // Search criteria reset pagination (no limit/offset) and clear old results while loading.
        const search = container.querySelector<HTMLInputElement>('[data-testid="gallery-search"]')!;
        const searchRequest = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(searchRequest.promise);
        act(() => fireInput(search, 'cat'));
        expect(listMock.mock.calls[2]).toEqual([BASE, { q: 'cat' }]);
        expect(container.querySelector('[data-testid="gallery-loading"]')).not.toBeNull();
        expect(container.querySelectorAll('[data-testid^="gallery-card-"]')).toHaveLength(0);

        const fresh = makeAsset({
            generationId: 'gen-fresh',
            resultIndex: 0,
            title: 'Cat portrait',
            result: { ...makeAsset().result, tags: [] }
        });
        await resolveDeferred(searchRequest, makeResponse([fresh]));

        // Tag criteria combine with text; again offset/limit are absent.
        const tags = container.querySelector<HTMLInputElement>('[data-testid="gallery-tags"]')!;
        const tagRequest = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(tagRequest.promise);
        act(() => fireInput(tags, ' portrait, night '));
        expect(listMock.mock.calls[3]).toEqual([
            BASE,
            { tags: ['portrait', 'night'], q: 'cat' }
        ]);
        await resolveDeferred(tagRequest, makeResponse([]));

        expect(container.querySelector('[data-testid="gallery-empty"]')?.textContent).toBe(
            'No assets match your search.'
        );
    });

    it('ignores a stale response that resolves after a newer search', async () => {
        const stale = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(stale.promise);
        renderGallery();

        const search = container.querySelector<HTMLInputElement>('[data-testid="gallery-search"]')!;
        const fresh = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(fresh.promise);
        act(() => fireInput(search, 'cat'));
        expect(listMock.mock.calls).toEqual([
            [BASE, {}],
            [BASE, { q: 'cat' }]
        ]);

        const newAsset = makeAsset({ generationId: 'gen-new', title: 'New result' });
        const oldAsset = makeAsset({ generationId: 'gen-old', title: 'Old result' });
        await resolveDeferred(fresh, makeResponse([newAsset]));
        await resolveDeferred(stale, makeResponse([oldAsset]));

        expect(
            Array.from(container.querySelectorAll('[data-testid^="gallery-card-"]')).map((el) =>
                el.getAttribute('data-asset-key')
            )
        ).toEqual(['wf-1:gen-new:0']);
        expect(container.textContent).toContain('New result');
        expect(container.textContent).not.toContain('Old result');
    });

    it('renders error state with retry and empty state after a successful empty response', async () => {
        listMock.mockRejectedValueOnce(new Error('network down'));
        renderGallery();
        await flush();

        const error = container.querySelector('[data-testid="gallery-error"]')!;
        expect(error.getAttribute('role')).toBe('alert');
        expect(error.textContent).toContain('Failed to load assets: network down');
        expect(container.querySelector('[data-testid="gallery-empty"]')).toBeNull();

        listMock.mockResolvedValueOnce(makeResponse([]));
        const retry = container.querySelector<HTMLButtonElement>('[data-testid="gallery-retry"]')!;
        click(retry);
        await flush();

        expect(listMock.mock.calls).toEqual([
            [BASE, {}],
            [BASE, {}]
        ]);
        expect(container.querySelector('[data-testid="gallery-error"]')).toBeNull();
        expect(container.querySelector('[data-testid="gallery-empty"]')?.textContent).toBe(
            'No assets found.'
        );
    });

    it('opens the universal viewer with Gallery metadata, absolute media URL, and desktop delete affordance', async () => {
        const image = makeAsset({
            workflowId: 'wf-2',
            generationId: 'gen 1',
            resultIndex: 2,
            result: {
                type: 'image',
                url: '/v1/comfy/should-never-be-used.png',
                mimeType: 'image/png',
                size: 3,
                nodeId: '7',
                tags: ['portrait']
            }
        });
        listMock.mockResolvedValueOnce(makeResponse([image]));
        renderGallery();
        await flush();

        click(card('wf-2:gen 1:2'));

        expect(container.querySelector('[data-testid="viewer-root"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="asset-viewer-title"]')?.textContent).toBe(
            'Sunset over ridge'
        );
        expect(container.querySelector('[data-testid="asset-viewer-workflow"]')?.textContent).toBe(
            'Second Flow'
        );
        expect(container.querySelector('[data-testid="asset-viewer-date"]')?.textContent).toBe(
            '2026-08-01T10:20:30.000Z'
        );
        expect(container.querySelector('[data-testid="asset-viewer-kind"]')?.textContent).toBe(
            'image · image/png · 3 B'
        );
        expect(container.querySelector('[data-testid="asset-viewer-tag-0"]')?.textContent).toBe(
            'portrait'
        );
        const expectedUrl = generationResultUrl(BASE, 'wf-2', 'gen 1', 2);
        const viewerImage = container.querySelector<HTMLImageElement>(
            '[data-testid="viewer-content"] img'
        )!;
        expect(viewerImage.getAttribute('src')).toBe(expectedUrl);
        expect(viewerImage.getAttribute('src')).not.toBe('/v1/comfy/should-never-be-used.png');

        // Desktop Delete is an opt-in ResultViewer affordance for Gallery and
        // makes the whole-generation semantics explicit in its title.
        const deleteButton = container.querySelector<HTMLButtonElement>('[data-testid="viewer-delete"]')!;
        expect(deleteButton).not.toBeNull();
        expect(deleteButton.textContent).toBe('Delete');
        expect(deleteButton.getAttribute('title')).toBe(
            'Delete this generation and all of its results'
        );

        // Backdrop click closes the desktop viewer.
        click(container.querySelector('[data-testid="viewer-root"]'));
        expect(container.querySelector('[data-testid="viewer-root"]')).toBeNull();
    });

    it('navigates wrapped across loaded assets from distinct workflows with per-asset media URLs (including shared generation ids)', async () => {
        // Same generationId/resultIndex in TWO workflows must address each
        // workflow's own media URL and metadata when navigating.
        const first = makeAsset({
            workflowId: 'wf-1',
            generationId: 'gen-shared',
            resultIndex: 1,
            title: 'First workflow',
            createdDate: '2026-08-01T10:20:30.000Z',
            result: { ...makeAsset().result, tags: ['one'] }
        });
        const second = makeAsset({
            workflowId: 'wf-2',
            generationId: 'gen-shared',
            resultIndex: 1,
            title: 'Second workflow',
            createdDate: '2026-08-02T08:00:00.000Z',
            result: { ...makeAsset().result, tags: ['two'] }
        });
        const third = makeAsset({
            workflowId: 'wf-2',
            generationId: 'gen-video',
            resultIndex: 0,
            title: 'Clip',
            result: {
                type: 'video',
                url: '/v1/comfy/video-root-relative.mp4',
                mimeType: 'video/mp4',
                size: 10,
                nodeId: '8',
                tags: []
            }
        });
        listMock.mockResolvedValueOnce(makeResponse([first, second, third]));
        renderGallery();
        await flush();

        click(card('wf-1:gen-shared:1'));
        expect(container.querySelector('[data-testid="asset-viewer-title"]')?.textContent).toBe(
            'First workflow'
        );
        expect(
            container
                .querySelector<HTMLImageElement>('[data-testid="viewer-content"] img')!
                .getAttribute('src')
        ).toBe(generationResultUrl(BASE, 'wf-1', 'gen-shared', 1));

        const next = () => container.querySelector<HTMLButtonElement>('button[title="Next"]')!;
        const prev = () => container.querySelector<HTMLButtonElement>('button[title="Previous"]')!;

        click(next());
        expect(container.querySelector('[data-testid="asset-viewer-title"]')?.textContent).toBe(
            'Second workflow'
        );
        expect(container.querySelector('[data-testid="asset-viewer-workflow"]')?.textContent).toBe(
            'Second Flow'
        );
        expect(container.querySelector('[data-testid="asset-viewer-tag-0"]')?.textContent).toBe('two');
        expect(
            container
                .querySelector<HTMLImageElement>('[data-testid="viewer-content"] img')!
                .getAttribute('src')
        ).toBe(generationResultUrl(BASE, 'wf-2', 'gen-shared', 1));

        click(next());
        expect(container.querySelector('[data-testid="asset-viewer-title"]')?.textContent).toBe('Clip');
        expect(
            container
                .querySelector<HTMLVideoElement>('[data-testid="viewer-content"] video')!
                .getAttribute('src')
        ).toBe(generationResultUrl(BASE, 'wf-2', 'gen-video', 0));

        // Wrapping: next from last → first; previous from first → last.
        click(next());
        expect(container.querySelector('[data-testid="asset-viewer-title"]')?.textContent).toBe(
            'First workflow'
        );
        click(prev());
        expect(container.querySelector('[data-testid="asset-viewer-title"]')?.textContent).toBe('Clip');

        // Escape on the focused viewer closes it.
        act(() => {
            document
                .querySelector<HTMLElement>('[data-testid="viewer-root"]')!
                .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(container.querySelector('[data-testid="viewer-root"]')).toBeNull();
    });

    it('quick-deletes the whole source generation across sibling result indices, advances then closes, and preserves state on failure', async () => {
        const target0 = makeAsset({
            workflowId: 'wf-2',
            generationId: 'gen-shared',
            resultIndex: 0,
            title: 'Target zero'
        });
        const target1 = makeAsset({
            workflowId: 'wf-2',
            generationId: 'gen-shared',
            resultIndex: 1,
            title: 'Target one'
        });
        const other = makeAsset({
            workflowId: 'wf-1',
            generationId: 'gen-other',
            resultIndex: 0,
            title: 'Other'
        });
        listMock.mockResolvedValueOnce(makeResponse([target0, target1, other], { total: 3 }));
        renderGallery();
        await flush();

        // Failure first: state is preserved and the alert matches Preview.
        deleteMock.mockRejectedValueOnce(new Error('server refused'));
        click(card('wf-2:gen-shared:1'));
        click(container.querySelector('[data-testid="viewer-delete"]'));
        await flush();
        expect(deleteMock.mock.calls).toEqual([[BASE, 'wf-2', 'gen-shared']]);
        expect(alertMock.mock.calls).toEqual([
            ['Failed to delete generation: server refused']
        ]);
        expect(container.querySelector('[data-testid="viewer-root"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="asset-viewer-title"]')?.textContent).toBe(
            'Target one'
        );
        expect(container.querySelectorAll('[data-testid^="gallery-card-"]')).toHaveLength(3);
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 3 of 3 assets'
        );

        // Success: backend deletes the generation; BOTH sibling result indices
        // disappear from Gallery and the viewer advances to the next asset.
        deleteMock.mockReset();
        deleteMock.mockResolvedValueOnce({ success: true, id: 'gen-shared' });
        listMock.mockResolvedValueOnce(makeResponse([other], { total: 1, limit: 1, offset: 0 }));
        click(container.querySelector('[data-testid="viewer-delete"]'));
        await flush();
        expect(deleteMock.mock.calls).toEqual([[BASE, 'wf-2', 'gen-shared']]);
        expect(
            Array.from(container.querySelectorAll('[data-testid^="gallery-card-"]')).map((el) =>
                el.getAttribute('data-asset-key')
            )
        ).toEqual(['wf-1:gen-other:0']);
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 1 of 1 assets'
        );
        expect(container.querySelector('[data-testid="viewer-root"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="asset-viewer-title"]')?.textContent).toBe('Other');
        expect(
            container
                .querySelector<HTMLImageElement>('[data-testid="viewer-content"] img')!
                .getAttribute('src')
        ).toBe(generationResultUrl(BASE, 'wf-1', 'gen-other', 0));

        // Deleting the last remaining viewable asset closes the viewer.
        deleteMock.mockReset();
        deleteMock.mockResolvedValueOnce({ success: true, id: 'gen-other' });
        listMock.mockResolvedValueOnce(makeResponse([], { total: 0, limit: 1, offset: 0 }));
        click(container.querySelector('[data-testid="viewer-delete"]'));
        await flush();
        expect(deleteMock.mock.calls).toEqual([[BASE, 'wf-1', 'gen-other']]);
        expect(container.querySelector('[data-testid="viewer-root"]')).toBeNull();
        expect(container.querySelector('[data-testid="gallery-empty"]')?.textContent).toBe(
            'No assets found.'
        );
    });

    it('offers mobile Delete after the reveal tap and deletes the exact asset generation', async () => {
        stubMobileMatchMedia();
        const asset = makeAsset({ workflowId: 'wf-2', generationId: 'gen-mobile', resultIndex: 1 });
        listMock.mockResolvedValueOnce(makeResponse([asset]));
        listMock.mockResolvedValueOnce(makeResponse([], { total: 0, limit: 1, offset: 0 }));
        deleteMock.mockResolvedValueOnce({ success: true, id: 'gen-mobile' });
        renderGallery();
        await flush();

        click(card('wf-2:gen-mobile:1'));
        expect(container.querySelector('[data-testid="viewer-root"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="viewer-delete"]')).toBeNull();

        click(container.querySelector('[data-testid="viewer-content"]'));
        const deleteBtn = container.querySelector<HTMLButtonElement>('[data-testid="viewer-delete"]')!;
        expect(deleteBtn).not.toBeNull();
        expect(deleteBtn.getAttribute('title')).toBe(
            'Delete this generation and all of its results'
        );
        click(deleteBtn);
        await flush();

        expect(deleteMock.mock.calls).toEqual([[BASE, 'wf-2', 'gen-mobile']]);
        expect(container.querySelector('[data-testid="viewer-root"]')).toBeNull();
        expect(container.querySelector('[data-testid="gallery-empty"]')).not.toBeNull();
    });

    it('reconciles truthful total when a deleted generation has one loaded and one unloaded sibling result', async () => {
        const others = Array.from({ length: 99 }, (_, index) =>
            makeAsset({
                generationId: `gen-other-${index}`,
                resultIndex: 0,
                title: `Other ${index}`,
                result: { ...makeAsset().result, tags: [] }
            })
        );
        const target = makeAsset({
            workflowId: 'wf-2',
            generationId: 'gen-multi',
            resultIndex: 0,
            title: 'Multi zero'
        });
        // First page is 100 of 101: target result0 is loaded at position 99;
        // its sibling result1 is the unloaded position 100.
        listMock.mockResolvedValueOnce(
            makeResponse([...others, target], { total: 101, limit: 100, offset: 0 })
        );
        renderGallery();
        await flush();
        expect(container.querySelector('[data-testid="gallery-load-more"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 100 of 101 assets'
        );

        click(card('wf-2:gen-multi:0'));
        deleteMock.mockResolvedValueOnce({ success: true, id: 'gen-multi' });
        const reconciliation = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(reconciliation.promise);
        click(container.querySelector('[data-testid="viewer-delete"]'));
        await flush(4);
        // Targeted reconciliation uses the SAME criteria with limit 1 offset 0.
        expect(listMock.mock.calls[1]).toEqual([BASE, { limit: 1, offset: 0 }]);

        await resolveDeferred(
            reconciliation,
            makeResponse([], { total: 99, limit: 1, offset: 0 })
        );
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 99 of 99 assets'
        );
        // No false Load more after the unloaded sibling disappeared server-side.
        expect(container.querySelector('[data-testid="gallery-load-more"]')).toBeNull();
        expect(container.querySelectorAll('[data-testid^="gallery-card-"]')).toHaveLength(99);
        expect(card('wf-2:gen-multi:0')).toBeNull();
        expect(alertMock.mock.calls).toEqual([]);
    });

    it('reconciles filtered total across loaded pages while preserving search, remaining assets and shifted cursor', async () => {
        const a = makeAsset({
            generationId: 'gen-a',
            resultIndex: 0,
            title: 'A',
            result: { ...makeAsset().result, tags: [] }
        });
        const target0 = makeAsset({
            generationId: 'gen-multi',
            resultIndex: 0,
            title: 'Multi zero',
            result: { ...makeAsset().result, tags: [] }
        });
        const target1 = makeAsset({
            generationId: 'gen-multi',
            resultIndex: 1,
            title: 'Multi one',
            result: { ...makeAsset().result, tags: [] }
        });
        const c = makeAsset({
            generationId: 'gen-c',
            resultIndex: 0,
            title: 'C',
            result: { ...makeAsset().result, tags: [] }
        });
        const d = makeAsset({
            generationId: 'gen-d',
            resultIndex: 0,
            title: 'D',
            result: { ...makeAsset().result, tags: [] }
        });

        listMock.mockResolvedValueOnce(makeResponse([], { total: 0 }));
        renderGallery();
        await flush();

        const search = container.querySelector<HTMLInputElement>('[data-testid="gallery-search"]')!;
        listMock.mockResolvedValueOnce(
            makeResponse([a, target0], { total: 5, limit: 2, offset: 0 })
        );
        act(() => fireInput(search, 'portrait'));
        await flush();

        listMock.mockResolvedValueOnce(
            makeResponse([target1, c], { total: 5, limit: 2, offset: 2 })
        );
        click(container.querySelector('[data-testid="gallery-load-more"]'));
        await flush();
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 4 of 5 assets'
        );

        click(card('wf-1:gen-multi:0'));
        deleteMock.mockResolvedValueOnce({ success: true, id: 'gen-multi' });
        const reconciliation = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(reconciliation.promise);
        click(container.querySelector('[data-testid="viewer-delete"]'));
        await flush(4);
        // Reconciliation preserves the active q filter and sets limit/offset.
        expect(listMock.mock.calls[3]).toEqual([
            BASE,
            { q: 'portrait', limit: 1, offset: 0 }
        ]);

        await resolveDeferred(
            reconciliation,
            makeResponse([a], { total: 3, limit: 1, offset: 0 })
        );
        expect(
            Array.from(container.querySelectorAll('[data-testid^="gallery-card-"]')).map((el) =>
                el.getAttribute('data-asset-key')
            )
        ).toEqual(['wf-1:gen-a:0', 'wf-1:gen-c:0']);
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 2 of 3 assets'
        );
        expect(container.querySelector<HTMLInputElement>('[data-testid="gallery-search"]')?.value).toBe(
            'portrait'
        );

        // Close viewer, then Load more uses the cursor shifted by the two
        // removed loaded siblings (old next offset 4 → 2).
        click(container.querySelector('[data-testid="viewer-root"]'));
        expect(container.querySelector('[data-testid="viewer-root"]')).toBeNull();
        listMock.mockResolvedValueOnce(
            makeResponse([d], { total: 3, limit: 2, offset: 2 })
        );
        click(container.querySelector('[data-testid="gallery-load-more"]'));
        await flush();
        expect(listMock.mock.calls[4]).toEqual([
            BASE,
            { q: 'portrait', limit: 2, offset: 2 }
        ]);
        expect(
            Array.from(container.querySelectorAll('[data-testid^="gallery-card-"]')).map((el) =>
                el.getAttribute('data-asset-key')
            )
        ).toEqual(['wf-1:gen-a:0', 'wf-1:gen-c:0', 'wf-1:gen-d:0']);
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 3 of 3 assets'
        );
        expect(container.querySelector('[data-testid="gallery-load-more"]')).toBeNull();
        expect(container.querySelector<HTMLInputElement>('[data-testid="gallery-search"]')?.value).toBe(
            'portrait'
        );
    });

    it('ignores a stale reconciliation that resolves after a newer criteria search', async () => {
        const target = makeAsset({
            generationId: 'gen-old',
            resultIndex: 0,
            title: 'Old target'
        });
        listMock.mockResolvedValueOnce(makeResponse([target], { total: 1 }));
        renderGallery();
        await flush();

        click(card('wf-1:gen-old:0'));
        deleteMock.mockResolvedValueOnce({ success: true, id: 'gen-old' });
        const staleReconciliation = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(staleReconciliation.promise);
        click(container.querySelector('[data-testid="viewer-delete"]'));
        await flush(4);
        expect(listMock.mock.calls[1]).toEqual([BASE, { limit: 1, offset: 0 }]);

        const fresh = makeAsset({
            generationId: 'gen-new',
            resultIndex: 0,
            title: 'Fresh result'
        });
        listMock.mockResolvedValueOnce(makeResponse([fresh], { total: 1 }));
        const search = container.querySelector<HTMLInputElement>('[data-testid="gallery-search"]')!;
        act(() => fireInput(search, 'cat'));
        await flush();
        expect(listMock.mock.calls[2]).toEqual([BASE, { q: 'cat' }]);
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 1 of 1 assets'
        );
        expect(card('wf-1:gen-new:0')).not.toBeNull();

        // Late stale reconciliation with an old total must not overwrite the
        // newer search state.
        await resolveDeferred(
            staleReconciliation,
            makeResponse([], { total: 50, limit: 1, offset: 0 })
        );
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 1 of 1 assets'
        );
        expect(card('wf-1:gen-new:0')).not.toBeNull();
        expect(card('wf-1:gen-old:0')).toBeNull();
        expect(container.querySelector<HTMLInputElement>('[data-testid="gallery-search"]')?.value).toBe(
            'cat'
        );
    });

    it('newer Load more supersedes an in-flight reconciliation and keeps the shifted cursor truthful', async () => {
        const target = makeAsset({
            generationId: 'gen-target',
            resultIndex: 0,
            title: 'Target'
        });
        const a = makeAsset({ generationId: 'gen-a', resultIndex: 0, title: 'A' });
        const c = makeAsset({ generationId: 'gen-c', resultIndex: 0, title: 'C' });
        listMock.mockResolvedValueOnce(
            makeResponse([target, a], { total: 3, limit: 2, offset: 0 })
        );
        renderGallery();
        await flush();

        click(card('wf-1:gen-target:0'));
        deleteMock.mockResolvedValueOnce({ success: true, id: 'gen-target' });
        const reconciliation = makeDeferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(reconciliation.promise);
        click(container.querySelector('[data-testid="viewer-delete"]'));
        await flush(4);
        expect(listMock.mock.calls[1]).toEqual([BASE, { limit: 1, offset: 0 }]);

        // Immediate local mirror: one removed loaded sibling, total lowered and
        // cursor shifted so Load more is available while reconcile is pending.
        click(container.querySelector('[data-testid="viewer-root"]'));
        expect(container.querySelector('[data-testid="viewer-root"]')).toBeNull();
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 1 of 2 assets'
        );

        listMock.mockResolvedValueOnce(
            makeResponse([c], { total: 2, limit: 2, offset: 1 })
        );
        click(container.querySelector('[data-testid="gallery-load-more"]'));
        await flush();
        expect(listMock.mock.calls[2]).toEqual([BASE, { limit: 2, offset: 1 }]);
        expect(
            Array.from(container.querySelectorAll('[data-testid^="gallery-card-"]')).map((el) =>
                el.getAttribute('data-asset-key')
            )
        ).toEqual(['wf-1:gen-a:0', 'wf-1:gen-c:0']);
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 2 of 2 assets'
        );

        await resolveDeferred(
            reconciliation,
            makeResponse([], { total: 999, limit: 1, offset: 0 })
        );
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 2 of 2 assets'
        );
        expect(container.querySelector('[data-testid="gallery-load-more"]')).toBeNull();
    });

    it('exposes the recoverable reload/error/retry state when reconciliation fails without reporting a failed DELETE', async () => {
        const target = makeAsset({
            generationId: 'gen-target',
            resultIndex: 0,
            title: 'Target'
        });
        const survivor = makeAsset({
            generationId: 'gen-survivor',
            resultIndex: 0,
            title: 'Survivor'
        });
        listMock.mockResolvedValueOnce(makeResponse([target], { total: 1 }));
        renderGallery();
        await flush();

        click(card('wf-1:gen-target:0'));
        deleteMock.mockResolvedValueOnce({ success: true, id: 'gen-target' });
        // Reconciliation fails → fallback full reload also fails → existing
        // error + Retry UI is shown (never a false exact total).
        listMock.mockRejectedValueOnce(new Error('reconcile down'));
        listMock.mockRejectedValueOnce(new Error('reload down'));
        click(container.querySelector('[data-testid="viewer-delete"]'));
        await flush(12);

        expect(deleteMock.mock.calls).toEqual([[BASE, 'wf-1', 'gen-target']]);
        expect(alertMock.mock.calls).toEqual([]);
        expect(listMock.mock.calls).toEqual([
            [BASE, {}],
            [BASE, { limit: 1, offset: 0 }],
            [BASE, {}]
        ]);
        const error = container.querySelector('[data-testid="gallery-error"]')!;
        expect(error.getAttribute('role')).toBe('alert');
        expect(error.textContent).toContain('Failed to load assets: reload down');
        expect(container.querySelector('[data-testid="gallery-count"]')).toBeNull();
        expect(container.querySelector('[data-testid="gallery-retry"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="viewer-root"]')).toBeNull();

        // Existing Retry recovers to the truthful server list.
        listMock.mockResolvedValueOnce(makeResponse([survivor], { total: 1 }));
        click(container.querySelector('[data-testid="gallery-retry"]'));
        await flush(8);
        expect(listMock.mock.calls[3]).toEqual([BASE, {}]);
        expect(container.querySelector('[data-testid="gallery-error"]')).toBeNull();
        expect(card('wf-1:gen-survivor:0')).not.toBeNull();
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 1 of 1 assets'
        );
    });
});
