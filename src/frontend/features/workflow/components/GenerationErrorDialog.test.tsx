// GenerationErrorDialog — the failed-generation error view.
//
// Failed entries (explicit `failed`, or "completed" with no output) open this
// dialog instead of the rename editor. It must:
//   1. show the generation's terminal `error` verbatim, or the established
//      no-output fallback when the summary carries no message;
//   2. wrap long/unbroken server text — `pre-wrap` + `overflow-wrap:anywhere`
//      with no horizontal overflow — so stack traces and token dumps stay
//      readable;
//   3. keep the existing debugging path: the View log action is offered and
//      reports the generation id (the parent opens GenerationLogDialog with
//      Copy + retry);
//   4. dismiss from Close, the backdrop and Escape, never from inside clicks.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { GenerationErrorDialog } from './GenerationErrorDialog';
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

function makeGen(overrides: Partial<GenerationSummary> = {}): GenerationSummary {
    return {
        id: 'gen-failed',
        title: 'Broken run',
        status: 'failed',
        createdDate: '2026-08-01T00:00:00.000Z',
        completedDate: null,
        generatedTime: null,
        error: 'KSampler exploded',
        resultCount: 0,
        resultItems: [],
        ...overrides
    };
}

function render(
    generation: GenerationSummary = makeGen(),
    onViewLog: () => void = vi.fn(),
    onClose: () => void = vi.fn()
) {
    act(() =>
        root.render(
            <GenerationErrorDialog generation={generation} onViewLog={onViewLog} onClose={onClose} />
        )
    );
    return { onViewLog, onClose };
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

describe('GenerationErrorDialog', () => {
    it('shows the terminal error verbatim and wraps it without horizontal overflow', () => {
        const longMessage = `Terminal error: ${'x'.repeat(400)}`;
        render(makeGen({ error: longMessage }));

        const message = byTestId('generation-error-message')!;
        expect(message.textContent).toBe(longMessage);
        // The exact wrap recipe: preserve server newlines, break anywhere a
        // long token has no spaces, and never scroll horizontally. Emotion
        // applies these through a generated class, so read computed style.
        const computed = getComputedStyle(message);
        expect(computed.whiteSpace).toBe('pre-wrap');
        expect(computed.overflowWrap).toBe('anywhere');
        expect(computed.wordBreak).toBe('break-word');
        expect(computed.overflowX).toBe('hidden');

        // Status + identifier stay visible for context.
        expect(byTestId('generation-error-status')!.textContent).toBe('failed');
        expect(container.textContent).toContain('gen-failed');
    });

    it('falls back to the existing no-output message when error is null', () => {
        render(makeGen({ status: 'completed', error: null }));

        expect(byTestId('generation-error-message')!.textContent).toBe(
            'Completed with no output — treated as failed'
        );
    });

    it('offers View log, which reports the id without closing itself first', () => {
        const { onViewLog, onClose } = render();

        click(byTestId('generation-error-view-log'));

        // The PARENT closes this dialog and opens the log dialog; the
        // component only dispatches the intent.
        expect(onViewLog).toHaveBeenCalledTimes(1);
        expect(onClose).not.toHaveBeenCalled();
    });

    it('moves initial focus onto the dialog panel so real keydowns stay inside the modal', () => {
        render();

        const panel = byTestId('generation-error-panel')!;
        expect(panel.getAttribute('role')).toBe('dialog');
        expect(panel.getAttribute('tabindex')).toBe('-1');
        expect(document.activeElement).toBe(panel);
    });

    it('dismisses from Close, the backdrop and Escape; inside clicks do not dismiss', () => {
        const first = render();
        click(byTestId('generation-error-close'));
        expect(first.onClose).toHaveBeenCalledTimes(1);
        expect(first.onViewLog).not.toHaveBeenCalled();

        const second = render();
        click(byTestId('generation-error-dialog'));
        expect(second.onClose).toHaveBeenCalledTimes(1);

        // Escape from the focused panel, not a synthetic event on the overlay.
        const third = render();
        const focused = document.activeElement as HTMLElement;
        expect(byTestId('generation-error-dialog')!.contains(focused)).toBe(true);
        act(() => {
            focused.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(third.onClose).toHaveBeenCalledTimes(1);

        const fourth = render();
        const panel = byTestId('generation-error-panel')!;
        click(panel);
        expect(fourth.onClose).not.toHaveBeenCalled();
    });
});
