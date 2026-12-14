// ResultViewer — intrinsic media dimensions overlay.
//
// The full-screen preview reports the REAL pixel size of the currently shown
// media at the bottom-left: image naturalWidth×naturalHeight on `load`, video
// videoWidth×videoHeight on `loadedmetadata`. The value is display-only (read
// from the element, never decoded server-side), lives inside the
// click-stopped viewer content, and resets when navigation swaps the entry
// until the next media reports its size. jsdom does not load media, so these
// tests define the intrinsic properties and dispatch the native events the
// browser would fire.

import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ResultViewer } from './ResultViewer';
import type { ViewerEntry } from './utils';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

function imageEntry(resultIndex = 0): ViewerEntry {
    return {
        type: 'image',
        mimeType: 'image/png',
        size: 1,
        nodeId: 'node-image',
        generationId: 'gen-image',
        resultIndex
    };
}

const videoEntry: ViewerEntry = {
    type: 'video',
    mimeType: 'video/mp4',
    size: 1,
    nodeId: 'node-video',
    generationId: 'gen-video',
    resultIndex: 0
};

function renderViewer(entry: ViewerEntry, isMobile = false): void {
    act(() =>
        root.render(
            <ResultViewer
                isMobile={isMobile}
                entriesCount={2}
                current={entry}
                currentIndex={entry.resultIndex}
                mediaUrl={`/result/${entry.generationId}/${entry.resultIndex}`}
                onClose={() => undefined}
                onNavigate={() => undefined}
            />
        )
    );
}

function byTestId(testId: string): HTMLElement | null {
    return container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function sizeText(): string | null {
    return byTestId('viewer-size')?.textContent ?? null;
}

// jsdom media elements never load, so the intrinsic properties are stubbed
// onto the instance and the corresponding native event is dispatched.
function reportImageSize(width: number, height: number): void {
    const img = container.querySelector('img');
    expect(img, 'expected an <img> result').toBeTruthy();
    Object.defineProperty(img!, 'naturalWidth', { configurable: true, value: width });
    Object.defineProperty(img!, 'naturalHeight', { configurable: true, value: height });
    act(() => {
        img!.dispatchEvent(new Event('load'));
    });
}

function reportVideoSize(width: number, height: number): void {
    const video = container.querySelector('video');
    expect(video, 'expected a <video> result').toBeTruthy();
    Object.defineProperty(video!, 'videoWidth', { configurable: true, value: width });
    Object.defineProperty(video!, 'videoHeight', { configurable: true, value: height });
    act(() => {
        video!.dispatchEvent(new Event('loadedmetadata'));
    });
}

describe('ResultViewer — intrinsic dimensions', () => {
    it('shows image naturalWidth × naturalHeight inside the viewer content after load', () => {
        renderViewer(imageEntry());

        // Nothing is shown before the media reports its size.
        expect(sizeText()).toBeNull();

        reportImageSize(1920, 1080);

        expect(sizeText()).toBe('1920 × 1080');
        // The overlay lives inside the click-stopped viewer content, so its
        // click can never reach the backdrop close handler.
        expect(byTestId('viewer-content')!.contains(byTestId('viewer-size'))).toBe(true);
    });

    it('shows video videoWidth × videoHeight on loadedmetadata', () => {
        renderViewer(videoEntry);

        expect(sizeText()).toBeNull();
        reportVideoSize(640, 480);
        expect(sizeText()).toBe('640 × 480');
    });

    it('ignores zero intrinsic sizes from an unloaded/failed media element', () => {
        renderViewer(imageEntry());

        reportImageSize(0, 0);
        expect(sizeText()).toBeNull();
    });

    it('resets on navigation and reports the next entry size', () => {
        renderViewer(imageEntry(0));
        reportImageSize(1920, 1080);
        expect(sizeText()).toBe('1920 × 1080');

        // Navigating swaps the entry key — the previous item's size must
        // disappear until the new image loads.
        renderViewer(imageEntry(1));
        expect(sizeText()).toBeNull();

        reportImageSize(800, 600);
        expect(sizeText()).toBe('800 × 600');
    });

    it('renders on mobile too (lifted above the mobile bottom controls)', () => {
        renderViewer(imageEntry(), true);
        reportImageSize(1080, 1920);

        expect(sizeText()).toBe('1080 × 1920');
        expect(byTestId('viewer-content')!.contains(byTestId('viewer-size'))).toBe(true);
    });
});
