// GenerationsPane — display-title rename affordance.
//
// The OUTPUT tab renders `title ?? id` (never the id unconditionally), keeps
// the generated-time suffix, and clicking a NON-FAILED name opens the rename
// edit view with the CURRENT display title as its seed. Failed names route to
// the generation ERROR dialog instead (failed generations cannot be renamed).
// Either name click must NOT bubble to the row/card open-viewer/error handler.
//
// Both presentation modes are covered: the LIST row name and the THUMB card
// overlay name are separate elements and can regress independently.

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
        resultItems: [{ type: 'image', mimeType: 'image/png', size: 123, nodeId: '9' }],
        ...overrides
    };
}

const renamedGen = makeGen({ id: 'gen-renamed', title: 'Portrait sweep' });
const fallbackGen = makeGen({ id: 'gen-fallback' });
const failedGen = makeGen({
    id: 'gen-failed',
    title: 'Broken run',
    status: 'failed',
    error: 'KSampler exploded',
    generatedTime: null,
    resultItems: []
});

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
                generations={[renamedGen, fallbackGen, failedGen]}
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

function nameEl(id: string): HTMLElement {
    const el = container.querySelector<HTMLElement>(`[data-testid="gen-rename-${id}"]`);
    expect(el, `rename element for ${id} missing`).toBeTruthy();
    return el!;
}

function click(el: Element): void {
    act(() => {
        el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
}

describe.each(['list', 'thumbs'] as const)('GenerationsPane %s view — rename name', (view) => {
    it('renders title ?? id and keeps the generated-time suffix', () => {
        renderPane(view);

        // Renamed: the custom title replaces the id, time stays appended.
        expect(nameEl('gen-renamed').textContent).toBe('Portrait sweep (10.0s)');
        // Never renamed: the stable id remains the fallback label.
        expect(nameEl('gen-fallback').textContent).toBe('gen-fallback (10.0s)');
        // Failed row also uses the renamed title (no time when unknown).
        expect(nameEl('gen-failed').textContent).toBe('Broken run');
    });

    it('successful name clicks seed the rename; a failed name opens the error dialog instead', () => {
        const spies = renderPane(view);

        click(nameEl('gen-renamed'));
        expect(spies.onRenameGeneration).toHaveBeenCalledTimes(1);
        expect(spies.onRenameGeneration).toHaveBeenCalledWith('gen-renamed', 'Portrait sweep');
        // The row/card click handler must not fire through the name.
        expect(spies.onOpenViewer).not.toHaveBeenCalled();
        expect(spies.onShowError).not.toHaveBeenCalled();

        // Fallback label seeds the id itself.
        click(nameEl('gen-fallback'));
        expect(spies.onRenameGeneration).toHaveBeenLastCalledWith('gen-fallback', 'gen-fallback');
        expect(spies.onOpenViewer).not.toHaveBeenCalled();
        expect(spies.onShowError).not.toHaveBeenCalled();

        // A failed row's name opens the ERROR dialog (failed generations
        // cannot be renamed) and never the rename editor.
        click(nameEl('gen-failed'));
        expect(spies.onShowError).toHaveBeenLastCalledWith('gen-failed');
        expect(spies.onRenameGeneration).toHaveBeenCalledTimes(2);
        expect(spies.onOpenViewer).not.toHaveBeenCalled();
    });
});
