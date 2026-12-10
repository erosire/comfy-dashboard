// CopyableTextarea tests — the PROMPT/JSON textarea corner control.
//
// Pins the user-visible contracts: the icon writes the field's CURRENT value
// verbatim, the check glyph appears only after a truthful copy result and
// reverts after the shared feedback delay, and the control switches to PASTE
// when the field is empty or has a highlighted selection.

import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COPY_FEEDBACK_MS, CopyableTextarea } from './CopyableTextarea';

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
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
});

/** Stub the async clipboard and return its write spy. */
function stubClipboard(behavior: 'resolve' | 'reject' = 'resolve') {
    const writeText = vi.fn(() =>
        behavior === 'resolve' ? Promise.resolve() : Promise.reject(new Error('Copy blocked'))
    );
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    return writeText;
}

/** Flush the clipboard promise and React's state update. */
async function settle() {
    await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
    });
}

function renderTextarea(
    value: string,
    onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => void = () => undefined
): {
    textarea: HTMLTextAreaElement;
    button: HTMLButtonElement;
} {
    act(() =>
        root.render(
            <CopyableTextarea
                value={value}
                onChange={onChange}
                data-testid="copy-field"
                copyTestId="copy-field-button"
            />
        )
    );
    return {
        textarea: container.querySelector<HTMLTextAreaElement>('[data-testid="copy-field"]')!,
        button: container.querySelector<HTMLButtonElement>('[data-testid="copy-field-button"]')!
    };
}

describe('CopyableTextarea', () => {
    it('copies the current value and holds the check glyph for the feedback delay', async () => {
        vi.useFakeTimers();
        const writeText = stubClipboard('resolve');
        const { textarea, button } = renderTextarea('first line\nsecond line');

        expect(textarea.value).toBe('first line\nsecond line');
        expect(button.getAttribute('aria-label')).toBe('Copy text');
        expect(button.getAttribute('data-copied')).toBe('false');
        expect(button.querySelector('svg[data-icon="copy"]')).not.toBeNull();

        act(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        await settle();

        expect(writeText).toHaveBeenCalledWith('first line\nsecond line');
        expect(button.getAttribute('data-copied')).toBe('true');
        expect(button.getAttribute('aria-label')).toBe('Copied');
        expect(button.querySelector('svg[data-icon="check"]')).not.toBeNull();

        act(() => vi.advanceTimersByTime(COPY_FEEDBACK_MS - 1));
        expect(button.getAttribute('data-copied')).toBe('true');

        act(() => vi.advanceTimersByTime(1));
        expect(button.getAttribute('data-copied')).toBe('false');
        expect(button.getAttribute('aria-label')).toBe('Copy text');
    });

    it('never ticks when no clipboard route accepted the write', async () => {
        stubClipboard('reject');
        // jsdom has no legacy copy command, so the fallback is a clean failure.
        const { button } = renderTextarea('not copied');

        act(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        await settle();

        expect(button.getAttribute('data-copied')).toBe('false');
        expect(button.getAttribute('aria-label')).toBe('Copy text');
    });

    it('shows a paste icon for an empty field and commits clipboard text', async () => {
        const readText = vi.fn(() => Promise.resolve('pasted value'));
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: vi.fn(), readText },
            configurable: true
        });
        const onChange = vi.fn();
        const { button } = renderTextarea('', onChange);

        expect(button.getAttribute('data-paste')).toBe('true');
        expect(button.getAttribute('aria-label')).toBe('Paste text');
        expect(button.querySelector('svg[data-icon="paste"]')).not.toBeNull();

        act(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        await settle();

        expect(readText).toHaveBeenCalledTimes(1);
        expect(onChange).toHaveBeenCalledTimes(1);
        expect(onChange.mock.calls[0][0].target.value).toBe('pasted value');
    });

    it('shows a paste icon for a highlighted selection and replaces it', async () => {
        const readText = vi.fn(() => Promise.resolve('HI'));
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: vi.fn(), readText },
            configurable: true
        });
        const onChange = vi.fn();
        const { textarea, button } = renderTextarea('hello world', onChange);

        textarea.setSelectionRange(0, 5);
        act(() => textarea.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })));

        expect(button.getAttribute('data-paste')).toBe('true');
        expect(button.getAttribute('aria-label')).toBe('Paste text');
        expect(button.querySelector('svg[data-icon="paste"]')).not.toBeNull();

        act(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        await settle();

        expect(onChange).toHaveBeenCalledTimes(1);
        expect(onChange.mock.calls[0][0].target.value).toBe('HI world');
    });

    it('keeps the copy icon after a selection is collapsed', () => {
        const onChange = vi.fn();
        const { textarea, button } = renderTextarea('hello world', onChange);

        textarea.setSelectionRange(0, 5);
        act(() => textarea.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })));
        expect(button.getAttribute('data-paste')).toBe('true');

        textarea.setSelectionRange(5, 5);
        act(() => textarea.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })));

        expect(button.getAttribute('data-paste')).toBe('false');
        expect(button.getAttribute('aria-label')).toBe('Copy text');
        expect(button.querySelector('svg[data-icon="copy"]')).not.toBeNull();
    });
});
