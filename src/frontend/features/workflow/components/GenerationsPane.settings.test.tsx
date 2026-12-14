// GenerationsPane — the far-right ||| settings grip.
//
// Requested placement: in LIST rows the grip moved from the row's LEFT edge to
// the FAR RIGHT, AFTER the phase/kind badges (with the thin divider still
// separating it from the metadata). Clicking it opens the settings dialog for
// THAT generation and stops propagation, so neither the row's viewer handler
// nor the failed-row error handler fires. THUMBS cards carry no grip.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { GenerationsPane } from './GenerationsPane';
import type { GenerationSummary } from '../../../api';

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

function makeGen(overrides: Partial<GenerationSummary>): GenerationSummary {
    return {
        id: 'gen-x',
        status: 'completed',
        createdDate: '2026-08-01T00:00:00.000Z',
        completedDate: '2026-08-01T00:00:10.000Z',
        generatedTime: '10.0s',
        error: null,
        resultCount: 1,
        resultItems: [{ type: 'image', mimeType: 'image/png', size: 1, nodeId: '9' }],
        ...overrides
    };
}

const videoGen = makeGen({
    id: 'gen-video',
    resultItems: [{ type: 'video', mimeType: 'video/mp4', size: 1, nodeId: '2' }]
});
const failedGen = makeGen({ id: 'gen-failed', status: 'failed', error: 'KSampler exploded' });

type Spies = ReturnType<typeof makeSpies>;

function makeSpies() {
    return {
        onOpenViewer: vi.fn<(generationId: string) => void>(),
        onShowError: vi.fn<(generationId: string) => void>(),
        onOpenGenerationSettings: vi.fn<(generationId: string) => void>(),
        onRenameGeneration: vi.fn<(generationId: string, currentTitle: string) => void>()
    };
}

function renderPane(view: 'list' | 'thumbs'): Spies {
    const spies = makeSpies();
    act(() =>
        root.render(
            <GenerationsPane
                generations={[videoGen, failedGen]}
                onOpenViewer={spies.onOpenViewer}
                onShowError={spies.onShowError}
                onOpenGenerationSettings={spies.onOpenGenerationSettings}
                onRenameGeneration={spies.onRenameGeneration}
                onDeleteGeneration={vi.fn()}
                view={view}
                isMobile={false}
                getResultMediaUrl={() => '/media'}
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

describe('GenerationsPane — settings grip (list)', () => {
    it('renders the grip as the FAR-RIGHT row child, after the kind badge and divider', () => {
        renderPane('list');
        const row = byTestId(`gen-item-${videoGen.id}`)!;

        const grip = byTestId(`gen-settings-${videoGen.id}`)!;
        expect(row.lastElementChild).toBe(grip);
        expect(grip.getAttribute('aria-label')).toBe(`Generation ${videoGen.id} settings`);
        expect(grip.getAttribute('title')).toBe('Generation settings');

        // Kind badge → divider → grip, in that exact DOM order.
        const divider = grip.previousElementSibling!;
        expect(divider.tagName).toBe('SPAN');
        const kind = divider.previousElementSibling!;
        expect(kind.getAttribute('data-testid')).toBe(`gen-kind-${videoGen.id}`);
        expect(kind.textContent).toBe('video');
    });

    it('clicking the grip opens that generation settings and not the row viewer/error/rename', () => {
        const spies = renderPane('list');

        click(byTestId(`gen-settings-${videoGen.id}`));
        expect(spies.onOpenGenerationSettings).toHaveBeenCalledTimes(1);
        expect(spies.onOpenGenerationSettings).toHaveBeenCalledWith(videoGen.id);
        expect(spies.onOpenViewer).not.toHaveBeenCalled();
        expect(spies.onShowError).not.toHaveBeenCalled();
        expect(spies.onRenameGeneration).not.toHaveBeenCalled();

        // A failed row's grip still opens SETTINGS (the error dialog owns the
        // row/name click); the stopPropagation prevents the error handler.
        click(byTestId(`gen-settings-${failedGen.id}`));
        expect(spies.onOpenGenerationSettings).toHaveBeenLastCalledWith(failedGen.id);
        expect(spies.onShowError).not.toHaveBeenCalled();
        expect(spies.onOpenViewer).not.toHaveBeenCalled();
    });
});

describe('GenerationsPane — settings grip (thumbs)', () => {
    it('does not add a grip to thumbnail cards', () => {
        renderPane('thumbs');

        expect(byTestId(`gen-settings-${videoGen.id}`)).toBeNull();
        expect(byTestId(`gen-settings-${failedGen.id}`)).toBeNull();
    });
});
