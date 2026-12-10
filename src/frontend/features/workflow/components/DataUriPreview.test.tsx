// DataUriPreview tests — the PROMPT tab's Data URI image preview.
//
// Pins the value classification (URL vs data: URI vs raw base64) and the
// dialog contract: a URL goes straight into <img src>, while base64 bytes are
// wrapped in a Blob exposed through a temporary object URL that is revoked
// when the modal closes.

import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    DataUriImagePreview,
    inferBase64ImageMime,
    resolveDataUriPreviewSource
} from './DataUriPreview';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// 1×1 transparent PNG — a real image payload for the raw-base64 path.
const PNG_1PX =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

let container: HTMLDivElement;
let root: Root;
let createObjectURL: ReturnType<typeof vi.fn>;
let revokeObjectURL: ReturnType<typeof vi.fn>;
const originalCreateObjectURL = (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
const originalRevokeObjectURL = (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    createObjectURL = vi.fn(() => 'blob:data-uri-preview');
    revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    if (originalCreateObjectURL === undefined) {
        delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
    } else {
        Object.defineProperty(URL, 'createObjectURL', {
            value: originalCreateObjectURL,
            configurable: true
        });
    }
    if (originalRevokeObjectURL === undefined) {
        delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
    } else {
        Object.defineProperty(URL, 'revokeObjectURL', {
            value: originalRevokeObjectURL,
            configurable: true
        });
    }
});

function renderPreview(value: string): void {
    act(() =>
        root.render(
            <DataUriImagePreview value={value} testId="data-uri" />
        )
    );
}

describe('resolveDataUriPreviewSource', () => {
    it('classifies empty values, URLs and non-base64 data URIs', () => {
        expect(resolveDataUriPreviewSource('   ')).toEqual({ kind: 'empty' });
        expect(resolveDataUriPreviewSource('https://example.com/cat.png')).toEqual({
            kind: 'image',
            src: 'https://example.com/cat.png'
        });
        expect(resolveDataUriPreviewSource('data:image/svg+xml,<svg/>')).toEqual({
            kind: 'image',
            src: 'data:image/svg+xml,<svg/>'
        });
    });

    it('classifies base64 data URIs for blob creation with the declared mime', () => {
        expect(resolveDataUriPreviewSource('data:image/png;base64,QUJD')).toEqual({
            kind: 'blob',
            mime: 'image/png',
            payload: 'QUJD'
        });
    });

    it('classifies raw base64 and infers common image mime types', () => {
        expect(resolveDataUriPreviewSource(PNG_1PX)).toEqual({
            kind: 'blob',
            mime: 'image/png',
            payload: PNG_1PX
        });
        expect(inferBase64ImageMime('/9j/AAAA')).toBe('image/jpeg');
        expect(inferBase64ImageMime('R0lGODAAAA')).toBe('image/gif');
        expect(inferBase64ImageMime('UklGRAAAAA')).toBe('image/webp');
        expect(inferBase64ImageMime('AAAA')).toBe('application/octet-stream');
    });
});

describe('DataUriImagePreview', () => {
    it('puts a URL directly into the preview image tag', () => {
        renderPreview('https://example.com/cat.png');

        const trigger = container.querySelector<HTMLButtonElement>('[data-testid="data-uri-preview"]');
        expect(trigger).not.toBeNull();
        expect(trigger!.querySelector('svg[data-icon="image"]')).not.toBeNull();
        expect(container.querySelector('img')).toBeNull();

        act(() => trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true })));

        const image = container.querySelector<HTMLImageElement>('[data-testid="data-uri-preview-image"]');
        expect(image).not.toBeNull();
        expect(image!.getAttribute('src')).toBe('https://example.com/cat.png');
    });

    it('decodes a base64 data URI into a blob URL and revokes it on close', () => {
        renderPreview('data:image/png;base64,QUJD');

        const trigger = container.querySelector<HTMLButtonElement>('[data-testid="data-uri-preview"]')!;
        act(() => trigger.dispatchEvent(new MouseEvent('click', { bubbles: true })));

        expect(createObjectURL).toHaveBeenCalledTimes(1);
        const blob = createObjectURL.mock.calls[0][0] as Blob;
        expect(blob).toBeInstanceOf(Blob);
        expect(blob.type).toBe('image/png');
        expect(blob.size).toBe(3); // 'QUJD' decodes to 'ABC'

        const image = container.querySelector<HTMLImageElement>('[data-testid="data-uri-preview-image"]');
        expect(image).not.toBeNull();
        expect(image!.getAttribute('src')).toBe('blob:data-uri-preview');

        const close = container.querySelector<HTMLButtonElement>('[data-testid="data-uri-preview-close"]')!;
        act(() => close.dispatchEvent(new MouseEvent('click', { bubbles: true })));

        expect(revokeObjectURL).toHaveBeenCalledWith('blob:data-uri-preview');
        expect(container.querySelector('[data-testid="data-uri-preview-dialog"]')).toBeNull();
    });

    it('reports an empty value instead of rendering an image', () => {
        renderPreview('');

        const trigger = container.querySelector<HTMLButtonElement>('[data-testid="data-uri-preview"]')!;
        act(() => trigger.dispatchEvent(new MouseEvent('click', { bubbles: true })));

        expect(container.textContent).toContain('the Data URI field is empty');
        expect(container.querySelector('img')).toBeNull();
        expect(createObjectURL).not.toHaveBeenCalled();
    });
});
