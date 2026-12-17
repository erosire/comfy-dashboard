// ResultViewer media defaults — video previews autoplay silently so opening a
// generated result never unexpectedly plays audio; native controls can unmute.
// Once unmuted, the choice is remembered across remounted videos for the rest
// of the browser session (utils/viewer-audio.ts) — until the next refresh.

import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ResultViewer } from './ResultViewer';
import { getViewerAudioMuted, setViewerAudioMuted, type PodEntry, type ViewerEntry } from './utils';

// React 18 requires this flag for deterministic synchronous act() rendering.
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    // Each test receives a fresh DOM tree so media properties cannot leak.
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    // Reset the session mute memory so tests cannot leak it into each other
    // (the flag is module-level and survives renders by design).
    setViewerAudioMuted(true);
});

afterEach(() => {
    // Unmount before removing the host to release React's event handlers.
    act(() => root.unmount());
    container.remove();
    // Restore the default for any test file sharing this module instance.
    setViewerAudioMuted(true);
});

const videoEntry: ViewerEntry = {
    type: 'video',
    mimeType: 'video/mp4',
    size: 1,
    nodeId: 'node-video',
    generationId: 'generation-video',
    resultIndex: 0
};

// Render the smallest valid viewer state showing the given video entry.
function renderViewer(entry: ViewerEntry) {
    act(() =>
        root.render(
            <ResultViewer
                isMobile={false}
                entriesCount={1}
                current={entry}
                currentIndex={0}
                mediaUrl="/result/video.mp4"
                onClose={() => undefined}
                onNavigate={() => undefined}
            />
        )
    );
}

// Simulate the native mute toggle: native controls mutate the element's
// muted property directly, then the browser fires volumechange.
function toggleNativeMute(video: HTMLVideoElement, muted: boolean) {
    act(() => {
        video.muted = muted;
        // volumechange bubbles to React's root listener (onVolumeChange).
        video.dispatchEvent(new Event('volumechange', { bubbles: true }));
    });
}

describe('ResultViewer video preview', () => {
    it('renders video previews muted by default', () => {
        renderViewer(videoEntry);

        const video = container.querySelector('video');

        // The media element property is the playback engine's effective mute
        // state; React applies the boolean prop directly to that property.
        expect(video).not.toBeNull();
        expect(video?.muted).toBe(true);
        expect(video?.loop).toBe(true);
    });

    it('starts the next remounted video unmuted after the user unmutes once', () => {
        renderViewer(videoEntry);
        const first = container.querySelector('video');
        expect(first).not.toBeNull();

        // User unmutes via the native controls on the first video.
        toggleNativeMute(first as HTMLVideoElement, false);
        expect(getViewerAudioMuted()).toBe(false);

        // Navigating remounts the video (key = generationId:resultIndex) —
        // the fresh mount must start with the remembered unmuted state.
        renderViewer({ ...videoEntry, resultIndex: 1 });
        const second = container.querySelector('video');
        expect(second).not.toBeNull();
        expect(second?.muted).toBe(false);
    });

    it('starts the next remounted video muted after the user re-mutes', () => {
        renderViewer(videoEntry);
        const first = container.querySelector('video');
        expect(first).not.toBeNull();

        // Unmute, then re-mute via the native controls on the same video.
        toggleNativeMute(first as HTMLVideoElement, false);
        toggleNativeMute(first as HTMLVideoElement, true);
        expect(getViewerAudioMuted()).toBe(true);

        // The next remounted video returns to the muted default.
        renderViewer({ ...videoEntry, resultIndex: 1 });
        const second = container.querySelector('video');
        expect(second).not.toBeNull();
        expect(second?.muted).toBe(true);
    });
});

// ── Chrome reveal / mobile Delete ──────────────────────────────────────
//
// Mobile: every optional control (dropdown, Fork, rerun/pod/Auto bar, arrows,
// Delete) starts hidden. The first tap anywhere except the X reveals them and
// must NOT close the viewer; X only closes. Desktop keeps its always-visible
// chrome, backdrop-close behavior and never gains the mobile Delete button.
// Delete itself only reports the current generationId — the parent deletes
// that generation immediately and advances the viewer (which these component
// tests pin by asserting onClose is NOT called here).

const imageEntry: ViewerEntry = {
    type: 'image',
    mimeType: 'image/png',
    size: 1,
    nodeId: 'node-image',
    generationId: 'gen-viewer',
    resultIndex: 0
};

const viewerPod: PodEntry = {
    id: 'pod-1',
    podNumber: 1,
    name: 'A',
    gpu: '4090',
    pod_url: 'https://pod.example',
    status: 'ready',
    queue: [],
    run: { status: 'idle' }
};

type ChromeSpies = ReturnType<typeof makeChromeSpies>;

function makeChromeSpies() {
    return {
        onClose: vi.fn<() => void>(),
        onNavigate: vi.fn<(delta: 1 | -1) => void>(),
        onGenerate: vi.fn<() => void>(),
        onPodGenerate: vi.fn<(pod: PodEntry) => void>(),
        onAutoGenerate: vi.fn<() => void>(),
        onForkWorkflow: vi.fn<() => void>(),
        onInputTargetChange: vi.fn<(workflowId: string | null) => void>(),
        onDeleteGeneration: vi.fn<(generationId: string) => void>()
    };
}

function renderChrome(isMobile: boolean): ChromeSpies {
    const spies = makeChromeSpies();
    act(() =>
        root.render(
            <ResultViewer
                isMobile={isMobile}
                entriesCount={2}
                current={imageEntry}
                currentIndex={0}
                mediaUrl="/result/image.png"
                onClose={spies.onClose}
                onNavigate={spies.onNavigate}
                pods={[viewerPod]}
                onGenerate={spies.onGenerate}
                onPodGenerate={spies.onPodGenerate}
                onAutoGenerate={spies.onAutoGenerate}
                onForkWorkflow={spies.onForkWorkflow}
                inputTargets={[{ id: 'wf-input', name: 'Input workflow' }]}
                inputTargetId={null}
                onInputTargetChange={spies.onInputTargetChange}
                onDeleteGeneration={spies.onDeleteGeneration}
            />
        )
    );
    return spies;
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

// The optional chrome testids — everything except the always-visible X.
const OPTIONAL_CHROME = [
    'viewer-input-workflow',
    'viewer-fork-workflow',
    'viewer-generate',
    'viewer-pod-generate-1',
    'viewer-auto-generate',
    'viewer-delete'
];

function expectOptionalChrome(visible: boolean): void {
    const present = OPTIONAL_CHROME.filter((testId) => byTestId(testId) !== null);
    if (visible) {
        expect(present).toEqual(OPTIONAL_CHROME);
        expect(container.querySelector('button[title="Previous"]')).toBeTruthy();
        expect(container.querySelector('button[title="Next"]')).toBeTruthy();
    } else {
        expect(present).toEqual([]);
        expect(container.querySelector('button[title="Previous"]')).toBeNull();
        expect(container.querySelector('button[title="Next"]')).toBeNull();
    }
}

describe('ResultViewer — mobile chrome reveal', () => {
    it('starts with only the X visible', () => {
        renderChrome(true);

        expect(byTestId('viewer-close')).toBeTruthy();
        expectOptionalChrome(false);
    });

    it('the first tap on the media reveals the chrome without closing the viewer', () => {
        const spies = renderChrome(true);

        click(byTestId('viewer-content'));

        expect(spies.onClose).not.toHaveBeenCalled();
        expectOptionalChrome(true);
        expect(byTestId('viewer-delete')?.textContent).toBe('Delete');
        expect(byTestId('viewer-fork-workflow')?.textContent).toBe('Fork');
    });

    it('the first tap on the backdrop reveals the chrome without closing the viewer', () => {
        const spies = renderChrome(true);

        click(byTestId('viewer-root'));

        expect(spies.onClose).not.toHaveBeenCalled();
        expectOptionalChrome(true);
    });

    it('X only closes — it does not reveal or navigate', () => {
        const spies = renderChrome(true);

        click(byTestId('viewer-close'));

        expect(spies.onClose).toHaveBeenCalledTimes(1);
        expect(spies.onNavigate).not.toHaveBeenCalled();
        expectOptionalChrome(false);
    });

    it('revealed controls act without closing the viewer; Delete reports the current generationId', () => {
        const spies = renderChrome(true);
        click(byTestId('viewer-content'));

        click(byTestId('viewer-fork-workflow'));
        click(byTestId('viewer-generate'));
        click(byTestId('viewer-pod-generate-1'));
        click(byTestId('viewer-auto-generate'));
        click(container.querySelector('button[title="Previous"]'));
        click(container.querySelector('button[title="Next"]'));
        click(byTestId('viewer-delete'));

        expect(spies.onForkWorkflow).toHaveBeenCalledTimes(1);
        expect(spies.onGenerate).toHaveBeenCalledTimes(1);
        expect(spies.onPodGenerate).toHaveBeenCalledWith(viewerPod);
        expect(spies.onAutoGenerate).toHaveBeenCalledTimes(1);
        expect(spies.onNavigate.mock.calls).toEqual([[-1], [1]]);
        // Delete is a normal revealed option: it reports intent and does NOT
        // close the viewer at the component level (the parent deletes and
        // advances the viewer).
        expect(spies.onDeleteGeneration).toHaveBeenCalledWith('gen-viewer');
        expect(spies.onClose).not.toHaveBeenCalled();
    });
});

describe('ResultViewer — desktop chrome', () => {
    it('keeps every control visible immediately and never renders the mobile Delete', () => {
        renderChrome(false);

        expect(byTestId('viewer-input-workflow')).toBeTruthy();
        expect(byTestId('viewer-fork-workflow')?.textContent).toBe('Fork');
        expect(byTestId('viewer-generate')).toBeTruthy();
        expect(byTestId('viewer-pod-generate-1')).toBeTruthy();
        expect(byTestId('viewer-auto-generate')).toBeTruthy();
        expect(container.querySelector('button[title="Previous"]')).toBeTruthy();
        expect(container.querySelector('button[title="Next"]')).toBeTruthy();
        // Desktop must not gain the mobile-only Delete affordance.
        expect(byTestId('viewer-delete')).toBeNull();
    });

    it('keeps backdrop-close and content-click-is-not-close behavior', () => {
        const spies = renderChrome(false);

        click(byTestId('viewer-content'));
        expect(spies.onClose).not.toHaveBeenCalled();

        click(byTestId('viewer-root'));
        expect(spies.onClose).toHaveBeenCalledTimes(1);
    });

    it('renders desktop Delete only when opt-in desktopDelete is enabled, with whole-generation title', () => {
        const onDeleteGeneration = vi.fn<(generationId: string) => void>();
        const onClose = vi.fn<() => void>();
        act(() =>
            root.render(
                <ResultViewer
                    isMobile={false}
                    entriesCount={1}
                    current={imageEntry}
                    currentIndex={0}
                    mediaUrl="/result/image.png"
                    onClose={onClose}
                    onNavigate={() => undefined}
                    onDeleteGeneration={onDeleteGeneration}
                    desktopDelete
                />
            )
        );

        const deleteBtn = byTestId('viewer-delete');
        expect(deleteBtn).toBeTruthy();
        expect(deleteBtn?.textContent).toBe('Delete');
        expect(deleteBtn?.getAttribute('title')).toBe(
            'Delete this generation and all of its results'
        );
        click(deleteBtn);
        expect(onDeleteGeneration).toHaveBeenCalledWith('gen-viewer');
        expect(onClose).not.toHaveBeenCalled();
    });
});
