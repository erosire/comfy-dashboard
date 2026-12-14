// GenerationsPane — completed entry label color by media kind.
//
// The OUTPUT label follows the kind badge palette for completed runs:
//   - video → theme.accent (same color as the VIDEO badge),
//   - image → theme.success (the existing correct green),
//   - audio → theme.warning (same color as the AUDIO badge).
// Failed entries (including "completed" with no output) stay theme.danger and
// pending/processing stays theme.textDim regardless of partial results.
//
// Both list rows and thumb overlays are covered; the color lives on the name
// container (inherited by the label text) while the time suffix keeps its own
// faint color.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { GenerationsPane } from './components';
import { theme } from '../../styles';
import type { GenerationResultMeta, GenerationSummary } from '../../api';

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

const img: GenerationResultMeta = { type: 'image', mimeType: 'image/png', size: 1, nodeId: '1' };
const aud: GenerationResultMeta = { type: 'audio', mimeType: 'audio/mp3', size: 1, nodeId: '2' };
const vid: GenerationResultMeta = { type: 'video', mimeType: 'video/mp4', size: 1, nodeId: '3' };

function makeGen(overrides: Partial<GenerationSummary>): GenerationSummary {
    return {
        id: 'gen-x',
        status: 'completed',
        createdDate: '2026-08-01T00:00:00.000Z',
        completedDate: '2026-08-01T00:00:10.000Z',
        generatedTime: '10.0s',
        error: null,
        resultCount: 1,
        resultItems: [img],
        ...overrides
    };
}

const imageGen = makeGen({ id: 'gen-image' });
const videoGen = makeGen({ id: 'gen-video', resultItems: [vid] });
const audioGen = makeGen({ id: 'gen-audio', resultItems: [aud] });
const failedGen = makeGen({ id: 'gen-failed', status: 'failed', error: 'boom', resultItems: [img] });
const pendingGen = makeGen({ id: 'gen-pending', status: 'pending', completedDate: null, generatedTime: null, resultItems: [] });

function renderPane(view: 'list' | 'thumbs'): void {
    act(() =>
        root.render(
            <GenerationsPane
                generations={[imageGen, videoGen, audioGen, failedGen, pendingGen]}
                onOpenViewer={vi.fn()}
                onShowError={vi.fn()}
                onOpenGenerationSettings={vi.fn()}
                onRenameGeneration={vi.fn()}
                onDeleteGeneration={vi.fn()}
                view={view}
                isMobile={false}
                getResultMediaUrl={() => '/media'}
            />
        )
    );
}

// jsdom normalizes CSS colors through CSSOM; normalize the expected theme
// token the same way before comparing inline `style.color` values.
function cssColor(value: string): string {
    const probe = document.createElement('span');
    probe.style.color = value;
    return probe.style.color;
}

function labelColor(id: string): string {
    const label = container.querySelector<HTMLElement>(`[data-testid="gen-rename-${id}"]`);
    expect(label, `label for ${id} missing`).toBeTruthy();
    const nameContainer = label!.parentElement as HTMLElement;
    return nameContainer.style.color;
}

describe.each(['list', 'thumbs'] as const)('GenerationsPane %s — completed label color', (view) => {
    it('videos use the accent color, images success, audio warning', () => {
        renderPane(view);

        expect(labelColor(videoGen.id)).toBe(cssColor(theme.accent));
        expect(labelColor(imageGen.id)).toBe(cssColor(theme.success));
        expect(labelColor(audioGen.id)).toBe(cssColor(theme.warning));
    });

    it('failed keeps danger precedence and pending stays dim', () => {
        renderPane(view);

        // The failed entry still has an image result, but failure wins.
        expect(labelColor(failedGen.id)).toBe(cssColor(theme.danger));
        expect(labelColor(pendingGen.id)).toBe(cssColor(theme.textDim));
    });
});
