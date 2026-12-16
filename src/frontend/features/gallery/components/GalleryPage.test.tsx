// GalleryPage tests — shared gallery asset browsing/search/viewer.
//
// Pins the R2/R3 contracts:
//   - initial load uses the unfiltered listResultAssets call (no criteria,
//     no pagination) and renders metadata/tags/media for image/video/audio,
//     including untagged assets;
//   - tag/text changes reset pagination, Load more appends duplicates-safe,
//     and stale responses cannot overwrite a newer search;
//   - loading, error (+ retry), and empty states are real rendered states;
//   - clicking a card opens the larger read-only viewer using the absolute
//     generationResultUrl media path (never the root-relative result.url),
//     and close/Escape dismiss it.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import type {
    ResultAsset,
    ResultAssetListResponse,
    WorkflowMeta
} from '../../../api';
import { generationResultUrl, listResultAssets } from '../../../api';
import { GalleryPage } from './GalleryPage';

vi.mock('../../../api', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../api')>();
    return {
        ...actual,
        listResultAssets: vi.fn()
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

function deferred<T>(): Deferred<T> {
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

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    listMock.mockReset();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

async function flush(): Promise<void> {
    await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
    });
}

function renderGallery(): void {
    act(() => {
        root.render(<GalleryPage baseUrl={BASE} workflows={workflows} />);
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

describe('GalleryPage', () => {
    it('initially loads all assets unfiltered and renders media/metadata/tags including untagged assets', async () => {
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
        const request = deferred<ResultAssetListResponse>();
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
        expect(container.querySelector('[data-testid="gallery-grid"]')?.getAttribute('data-columns')).toBe('4');
        expect(container.querySelector('[data-testid="gallery-count"]')?.textContent).toBe(
            'Showing 3 of 3 assets'
        );

        // Image card metadata + media use generationResultUrl, not result.url.
        const imageKey = 'wf-1:gen-1:0';
        expect(card(imageKey)).not.toBeNull();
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

        // Video + audio cards are usable media kinds, untagged assets still render.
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
            'wf-2'
        );
    });

    it('changes search/tag criteria with reset pagination and appends Load more without duplicate identities', async () => {
        const a = makeAsset();
        const b = makeAsset({ generationId: 'gen-2', resultIndex: 0, title: 'B', result: { ...makeAsset().result, tags: [] } });
        const c = makeAsset({ generationId: 'gen-3', resultIndex: 0, title: 'C', result: { ...makeAsset().result, tags: [] } });
        const first = deferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(first.promise);

        renderGallery();
        await resolveDeferred(first, makeResponse([a, b], { total: 4, limit: 2, offset: 0 }));

        // Load more is offered while results.length < total.
        const loadMore = container.querySelector<HTMLButtonElement>('[data-testid="gallery-load-more"]')!;
        expect(loadMore).not.toBeNull();
        expect(loadMore.textContent).toBe('Load more');

        const second = deferred<ResultAssetListResponse>();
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
        const searchRequest = deferred<ResultAssetListResponse>();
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
        const tagRequest = deferred<ResultAssetListResponse>();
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
        const stale = deferred<ResultAssetListResponse>();
        listMock.mockReturnValueOnce(stale.promise);
        renderGallery();

        const search = container.querySelector<HTMLInputElement>('[data-testid="gallery-search"]')!;
        const fresh = deferred<ResultAssetListResponse>();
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
        act(() => retry.dispatchEvent(new MouseEvent('click', { bubbles: true })));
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

    it('opens the viewer with the absolute media URL and closes via button or Escape with no workflow actions', async () => {
        const image = makeAsset({
            workflowId: 'wf 1',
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
        const video = makeAsset({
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
        const audio = makeAsset({
            generationId: 'gen-audio',
            resultIndex: 0,
            title: 'Track',
            result: {
                type: 'audio',
                url: '/v1/comfy/audio-root-relative.mp3',
                mimeType: 'audio/mpeg',
                size: 10,
                nodeId: '9',
                tags: []
            }
        });
        listMock.mockResolvedValueOnce(makeResponse([image, video, audio]));
        renderGallery();
        await flush();

        act(() =>
            card('wf 1:gen 1:2')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );

        const viewer = container.querySelector('[data-testid="asset-viewer"]')!;
        expect(viewer).not.toBeNull();
        expect(container.querySelector('[data-testid="asset-viewer-title"]')?.textContent).toBe(
            'Sunset over ridge'
        );
        const expectedUrl = generationResultUrl(BASE, 'wf 1', 'gen 1', 2);
        const viewerImage = container.querySelector<HTMLImageElement>(
            '[data-testid="asset-viewer-image"]'
        )!;
        expect(viewerImage.getAttribute('src')).toBe(expectedUrl);
        expect(viewerImage.getAttribute('src')).not.toBe('/v1/comfy/should-never-be-used.png');
        // Read-only viewer: no workflow rerun/delete/generate actions.
        expect(
            Array.from(container.querySelectorAll('[data-testid="asset-viewer"] button')).map(
                (button) => button.getAttribute('aria-label')
            )
        ).toEqual(['Close asset viewer']);

        act(() =>
            container
                .querySelector<HTMLButtonElement>('[data-testid="asset-viewer-close"]')!
                .dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );
        expect(container.querySelector('[data-testid="asset-viewer"]')).toBeNull();

        // Escape closes the viewer as well.
        act(() =>
            card('wf-1:gen-video:0')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );
        expect(
            container.querySelector<HTMLVideoElement>('[data-testid="asset-viewer-video"]')!
                .getAttribute('src')
        ).toBe(generationResultUrl(BASE, 'wf-1', 'gen-video', 0));
        act(() => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(container.querySelector('[data-testid="asset-viewer"]')).toBeNull();

        act(() =>
            card('wf-1:gen-audio:0')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );
        expect(
            container.querySelector<HTMLAudioElement>('[data-testid="asset-viewer-audio"]')!
                .getAttribute('src')
        ).toBe(generationResultUrl(BASE, 'wf-1', 'gen-audio', 0));
    });
});
