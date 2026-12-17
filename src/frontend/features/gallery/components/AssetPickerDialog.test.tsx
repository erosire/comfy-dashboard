// AssetPickerDialog tests — image-only reusable asset browser for Data URI fields.
//
// Verifies the picker reuses the shared list/search model (initial type=image,
// text/tag criteria preserved), shows a busy state while bytes are copied,
// calls onSelect with ONLY the complete base64 data URI before closing, and
// stays open with an actionable error (field untouched) on fetch failure.
// Cancel dismisses without selecting.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import type { ResultAsset, ResultAssetListResponse } from '../../../api';
import { generationResultUrl, listResultAssets } from '../../../api';
import { AssetPickerDialog } from './AssetPickerDialog';

vi.mock('../../../api', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../api')>();
    return {
        ...actual,
        listResultAssets: vi.fn()
    };
});

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = 'http://dashboard.example/v1/comfy';

const imageAsset: ResultAsset = {
    workflowId: 'wf 1',
    generationId: 'gen 1',
    resultIndex: 2,
    title: 'Portrait',
    createdDate: '2026-08-01T10:20:30.000Z',
    result: {
        type: 'image',
        url: '/v1/comfy/root-relative-image.png',
        mimeType: 'image/png',
        size: 3,
        nodeId: '7',
        tags: ['portrait']
    }
};

function respond(results: ResultAsset[], overrides: Partial<ResultAssetListResponse> = {}): ResultAssetListResponse {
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
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    listMock.mockReset();
    listMock.mockResolvedValue(respond([imageAsset]));
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
});

async function flush(): Promise<void> {
    await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
    });
}

function renderPicker(overrides: {
    onSelect?: (dataUri: string) => void;
    onClose?: () => void;
} = {}) {
    const onSelect = overrides.onSelect ?? vi.fn();
    const onClose = overrides.onClose ?? vi.fn();
    act(() => {
        root.render(
            <AssetPickerDialog baseUrl={BASE} onSelect={onSelect} onClose={onClose} />
        );
    });
    return { onSelect, onClose };
}

function fireInput(el: Element, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
}

const card = (): HTMLElement =>
    container.querySelector<HTMLElement>('[data-testid="asset-picker-card-wf 1:gen 1:2"]')!;

describe('AssetPickerDialog', () => {
    it('requests image results initially and preserves text/tag filters as type=image queries', async () => {
        renderPicker();
        await flush();

        expect(listMock.mock.calls).toEqual([[BASE, { type: 'image' }]]);
        expect(card()).not.toBeNull();
        expect(container.querySelector('[data-testid="asset-picker-title"]')?.textContent).toBe(
            'Choose Image Asset'
        );

        listMock.mockResolvedValueOnce(respond([]));
        act(() => fireInput(container.querySelector('[data-testid="asset-picker-tags"]')!, ' portrait, night '));
        await flush();
        expect(listMock.mock.calls[1]).toEqual([
            BASE,
            { type: 'image', tags: ['portrait', 'night'] }
        ]);

        listMock.mockResolvedValueOnce(respond([]));
        act(() => fireInput(container.querySelector('[data-testid="asset-picker-search"]')!, 'cat'));
        await flush();
        expect(listMock.mock.calls[2]).toEqual([
            BASE,
            { type: 'image', tags: ['portrait', 'night'], q: 'cat' }
        ]);
    });

    it('remains an image-only thumbnail picker with no generation/delete/footer controls', async () => {
        renderPicker();
        await flush();

        // Default AssetBrowser view stays thumbs for the picker.
        expect(
            container.querySelector('[data-testid="asset-picker-browser"]')?.getAttribute('data-view')
        ).toBe('thumbs');
        expect(container.querySelector('[data-testid="asset-picker-grid"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="asset-picker-list"]')).toBeNull();
        expect(container.querySelector('[data-testid="asset-picker-card-wf 1:gen 1:2"]')?.getAttribute('data-view')).toBe(
            'thumbs'
        );

        // No shared Preview/Gallery viewer actions or footer controls appear.
        expect(container.querySelector('[data-testid="viewer-root"]')).toBeNull();
        expect(container.querySelector('[data-testid="viewer-delete"]')).toBeNull();
        expect(container.querySelector('[data-testid="viewer-fork-workflow"]')).toBeNull();
        expect(container.querySelector('[data-testid="viewer-generate"]')).toBeNull();
        expect(container.querySelector('[data-testid="viewer-input-workflow"]')).toBeNull();
        expect(container.querySelector('[data-testid="auto-generate"]')).toBeNull();
        expect(container.querySelector('[data-testid="output-view-toggle"]')).toBeNull();
        expect(container.querySelector('[data-testid="gallery-footer"]')).toBeNull();
        expect(
            Array.from(container.querySelectorAll('button')).filter((button) =>
                ['Delete', 'Fork', '+', 'Auto'].includes(button.textContent ?? '')
            )
        ).toEqual([]);
    });

    it('shows busy while fetching, selects the exact inline data URI, and only then closes', async () => {
        const { onSelect, onClose } = renderPicker();
        await flush();

        const response = deferred<Response>();
        fetchMock.mockReturnValueOnce(response.promise);

        act(() => card().dispatchEvent(new MouseEvent('click', { bubbles: true })));

        const expectedMediaUrl = generationResultUrl(BASE, 'wf 1', 'gen 1', 2);
        expect(fetchMock.mock.calls).toEqual([[expectedMediaUrl]]);
        expect(fetchMock.mock.calls[0][0]).not.toBe('/v1/comfy/root-relative-image.png');
        expect(container.querySelector('[data-testid="asset-picker-busy"]')?.textContent).toBe(
            'Copying asset…'
        );
        expect(card().getAttribute('data-busy')).toBe('true');
        expect(onSelect).not.toHaveBeenCalled();

        // Duplicate clicks while busy are ignored.
        act(() => card().dispatchEvent(new MouseEvent('click', { bubbles: true })));
        expect(fetchMock).toHaveBeenCalledTimes(1);

        await act(async () => {
            response.resolve(new Response('ABC', { status: 200 }));
            await Promise.resolve();
        });
        await flush();

        expect(onSelect).toHaveBeenCalledTimes(1);
        expect(onSelect).toHaveBeenCalledWith('data:image/png;base64,QUJD');
        expect(onClose).toHaveBeenCalledTimes(1);
        // No asset object/route/url crosses the callback boundary.
        expect(vi.mocked(onSelect).mock.calls[0]).toEqual(['data:image/png;base64,QUJD']);
    });

    it('keeps the dialog open with an actionable error when byte fetching fails', async () => {
        const { onSelect, onClose } = renderPicker();
        await flush();

        fetchMock.mockResolvedValueOnce(new Response('missing', { status: 404 }));
        act(() => card().dispatchEvent(new MouseEvent('click', { bubbles: true })));
        await flush();

        expect(fetchMock).toHaveBeenCalledWith(generationResultUrl(BASE, 'wf 1', 'gen 1', 2));
        expect(onSelect).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
        expect(container.querySelector('[data-testid="asset-picker-dialog"]')).not.toBeNull();
        const error = container.querySelector('[data-testid="asset-picker-copy-error"]')!;
        expect(error.getAttribute('role')).toBe('alert');
        expect(error.textContent).toBe(
            'Failed to copy asset: Failed to fetch media bytes (HTTP 404). The field was not changed; try again or choose another asset.'
        );
        expect(container.querySelector('[data-testid="asset-picker-busy"]')).toBeNull();

        // User cancellation after failure closes without selecting.
        act(() =>
            container
                .querySelector<HTMLButtonElement>('[data-testid="asset-picker-cancel"]')!
                .dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onSelect).not.toHaveBeenCalled();
    });

    it('cancels via cancel button or Escape without selecting and ignores a late in-flight copy', async () => {
        const { onSelect, onClose } = renderPicker();
        await flush();

        // Cancel button closes without selection.
        act(() =>
            container
                .querySelector<HTMLButtonElement>('[data-testid="asset-picker-cancel"]')!
                .dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onSelect).not.toHaveBeenCalled();

        // Re-render fresh and cancel while a copy is still in flight; the
        // late resolution must not call onSelect.
        act(() => root.unmount());
        root = createRoot(container);
        const onSelectTwo = vi.fn();
        const onCloseTwo = vi.fn();
        renderPicker({ onSelect: onSelectTwo, onClose: onCloseTwo });
        await flush();

        const response = deferred<Response>();
        fetchMock.mockReturnValueOnce(response.promise);
        act(() => card().dispatchEvent(new MouseEvent('click', { bubbles: true })));

        act(() => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(onCloseTwo).toHaveBeenCalledTimes(1);

        await act(async () => {
            response.resolve(new Response('ABC', { status: 200 }));
            await Promise.resolve();
        });
        await flush();
        expect(onSelectTwo).not.toHaveBeenCalled();
    });
});
