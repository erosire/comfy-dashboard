// CopyableTextarea tests — the PROMPT/JSON textarea corner controls.
//
// Pins the user-visible contracts: the icon writes the field's CURRENT value
// verbatim, the check glyph appears only after a truthful copy result and
// reverts after the shared feedback delay, and the control switches to PASTE
// when the field is empty or has a highlighted selection.
//
// It also pins the generation-action layout: copy owns the TOP-right corner,
// the wand owns the BOTTOM-right corner (separate absolutely-positioned
// controls), both use identical dimensions, the wand is icon-only with the
// accessible name on the button, the textarea reserves room for both only when
// generation exists, and the wand's exact path data is a canonical diagonal
// shaft + sparkles (never the old diamond/gem silhouette).
//
// Every corner glyph (paste / check / copy / wand / stop) is an
// `@rightless/icons` export — the stop pin documents the filled-rect → stroke-
// square normalization the shared StopIcon brings with it.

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

/** Render a field with the wand generation action in the bottom-right corner. */
function renderWithGenerate(
    value = 'prompt value',
    onGenerate: () => void = () => undefined
): {
    textarea: HTMLTextAreaElement;
    copyButton: HTMLButtonElement;
    wandButton: HTMLButtonElement;
    copyCorner: HTMLElement;
    wandCorner: HTMLElement;
} {
    act(() =>
        root.render(
            <CopyableTextarea
                value={value}
                onChange={() => undefined}
                data-testid="copy-field"
                copyTestId="copy-field-button"
                onGenerate={onGenerate}
                generateLabel="Generate text for URL"
                generateTitle="Generate text with a chat model"
                generateTestId="copy-field-generate"
            />
        )
    );
    const copyButton = container.querySelector<HTMLButtonElement>(
        '[data-testid="copy-field-button"]'
    )!;
    const wandButton = container.querySelector<HTMLButtonElement>(
        '[data-testid="copy-field-generate"]'
    )!;
    return {
        textarea: container.querySelector<HTMLTextAreaElement>('[data-testid="copy-field"]')!,
        copyButton,
        wandButton,
        copyCorner: copyButton.parentElement as HTMLElement,
        wandCorner: wandButton.parentElement as HTMLElement
    };
}

/**
 * Resolve one CSS declaration from the emotion stylesheet for an element.
 * jsdom's getComputedStyle does not apply class-based rules, so tests read the
 * generated CSS rules directly; the LAST matching declaration mirrors cascade
 * order for the simple selectors emotion emits.
 */
function resolvedStyle(element: Element, property: string): string | undefined {
    const classes = [...element.classList];
    const values: string[] = [];
    for (const sheet of Array.from(document.styleSheets)) {
        let rules: CSSRuleList;
        try {
            rules = sheet.cssRules;
        } catch {
            continue;
        }
        for (const rule of Array.from(rules)) {
            if (!(rule instanceof CSSStyleRule)) continue;
            if (!classes.some((name) => rule.selectorText.includes(`.${name}`))) continue;
            const value = rule.style.getPropertyValue(property);
            if (value.length > 0) values.push(value);
        }
    }
    return values[values.length - 1];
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

// ── Wand generation action layout ───────────────────────────────────────────

describe('CopyableTextarea generation action', () => {
    it('keeps the copy-only layout and padding when no generation action exists', () => {
        const { textarea } = renderTextarea('copy only');

        expect(textarea.style.paddingRight).toBe('40px');
        expect(container.querySelector('svg[data-icon="wand"]')).toBeNull();
        expect(container.querySelectorAll('button')).toHaveLength(1);
    });

    it('puts the copy control top-right and the wand bottom-right, not stacked together', () => {
        const { textarea, copyButton, wandButton, copyCorner, wandCorner } = renderWithGenerate();

        // Copy and the wand are SEPARATE absolutely-positioned controls in
        // opposite corners — neither shares the other's parent.
        expect(wandCorner).not.toBe(copyCorner);
        expect(copyCorner.getAttribute('data-testid')).toBeNull();
        expect(wandCorner.getAttribute('data-testid')).toBe('copy-field-generate-corner');
        expect([...copyCorner.children]).toEqual([copyButton]);
        expect([...wandCorner.children]).toEqual([wandButton]);

        // Copy: top-right.
        expect(resolvedStyle(copyCorner, 'position')).toBe('absolute');
        expect(resolvedStyle(copyCorner, 'top')).toBe('4px');
        expect(resolvedStyle(copyCorner, 'right')).toBe('14px');
        expect(resolvedStyle(copyCorner, 'display')).toBe('flex');
        // Wand: bottom-right.
        expect(resolvedStyle(wandCorner, 'position')).toBe('absolute');
        expect(resolvedStyle(wandCorner, 'bottom')).toBe('6px');
        expect(resolvedStyle(wandCorner, 'right')).toBe('14px');
        expect(resolvedStyle(wandCorner, 'top')).toBeUndefined();
        expect(resolvedStyle(wandCorner, 'display')).toBe('flex');

        // Identical dimensions and internal centering on both buttons.
        for (const button of [wandButton, copyButton]) {
            expect(resolvedStyle(button, 'display')).toBe('inline-flex');
            expect(resolvedStyle(button, 'align-items')).toBe('center');
            expect(resolvedStyle(button, 'justify-content')).toBe('center');
            expect(resolvedStyle(button, 'width')).toBe('20px');
            expect(resolvedStyle(button, 'height')).toBe('18px');
            expect(resolvedStyle(button, 'padding')).toBe('0px');
        }

        // Icon-only: the button owns the accessible name; the SVG is hidden.
        expect(wandButton.textContent).toBe('');
        expect(wandButton.getAttribute('aria-label')).toBe('Generate text for URL');
        expect(wandButton.getAttribute('title')).toBe('Generate text with a chat model');
        const glyph = wandButton.querySelector('svg[data-icon="wand"]')!;
        expect(glyph).not.toBeNull();
        expect(glyph.getAttribute('aria-hidden')).toBe('true');
        expect(glyph.getAttribute('focusable')).toBe('false');
        expect(glyph.querySelectorAll('path')).toHaveLength(2);

        // The textarea reserves room for BOTH corner buttons.
        expect(textarea.style.paddingRight).toBe('64px');
    });

    it('draws a canonical diagonal wand shaft with surrounding sparkles, not a gem', () => {
        const { wandButton } = renderWithGenerate();
        const glyph = wandButton.querySelector<SVGSVGElement>('svg[data-icon="wand"]')!;

        // The glyph keeps the shared 12px icon conventions: a 24-unit viewBox
        // stroke drawing whose color follows the button.
        expect(glyph.getAttribute('width')).toBe('12');
        expect(glyph.getAttribute('height')).toBe('12');
        expect(glyph.getAttribute('viewBox')).toBe('0 0 24 24');
        expect(glyph.getAttribute('fill')).toBe('none');
        expect(glyph.getAttribute('stroke')).toBe('currentColor');
        expect(glyph.getAttribute('stroke-width')).toBe('2');
        expect(glyph.getAttribute('stroke-linecap')).toBe('round');
        expect(glyph.getAttribute('stroke-linejoin')).toBe('round');

        // Exact geometry identity. Path 0 is the ONE long rounded shaft/handle
        // running from the bottom-left (2.36 18.64) to the top-right
        // (21.64 3.64) — the dominant diagonal that makes the icon read as a
        // wand. Path 1 is the shine slash + three plus-shaped sparkles around
        // it. Pinning the literal path data (rather than a screenshot) makes
        // any silent swap back to the old diamond/gem geometry fail here.
        const paths = [...glyph.querySelectorAll('path')];
        expect(paths.map((path) => path.getAttribute('d'))).toEqual([
            'm21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72Z',
            'm14 7 3 3M5 6v4M7 8H3M19 14v4M21 16h-4M10 2v2M11 3H9'
        ]);
    });

    it('invokes generation from the wand while copy still writes the value', async () => {
        const writeText = stubClipboard('resolve');
        const onGenerate = vi.fn();
        const { copyButton, wandButton } = renderWithGenerate('prompt value', onGenerate);

        act(() => wandButton.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        expect(onGenerate).toHaveBeenCalledTimes(1);
        expect(writeText).not.toHaveBeenCalled();

        act(() => copyButton.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        await settle();

        expect(writeText).toHaveBeenCalledWith('prompt value');
        expect(copyButton.getAttribute('aria-label')).toBe('Copied');
        expect(onGenerate).toHaveBeenCalledTimes(1);
    });

    it('swaps the wand for the shared stroke-square stop icon while streaming', () => {
        act(() =>
            root.render(
                <CopyableTextarea
                    value="prompt value"
                    onChange={() => undefined}
                    data-testid="copy-field"
                    copyTestId="copy-field-button"
                    onGenerate={() => undefined}
                    generateLabel="Stop generation"
                    generateTestId="copy-field-generate"
                    generateStreaming
                />
            )
        );

        const button = container.querySelector<HTMLButtonElement>(
            '[data-testid="copy-field-generate"]'
        )!;
        const stop = button.querySelector<SVGSVGElement>('svg[data-icon="stop"]')!;

        expect(stop).not.toBeNull();
        // The wand is gone and the control reports the streaming state.
        expect(button.querySelector('svg[data-icon="wand"]')).toBeNull();
        expect(button.getAttribute('data-generating')).toBe('true');

        // @rightless/icons' StopIcon normalizes the old FILLED rect to the
        // family stroke square: 12px edge, 24-unit grid, stroke-only geometry in
        // currentColor with a single rx=1 square — no fill, no stroke override.
        expect(stop.getAttribute('width')).toBe('12');
        expect(stop.getAttribute('height')).toBe('12');
        expect(stop.getAttribute('viewBox')).toBe('0 0 24 24');
        expect(stop.getAttribute('fill')).toBe('none');
        expect(stop.getAttribute('stroke')).toBe('currentColor');
        expect(stop.getAttribute('stroke-width')).toBe('2');
        const rect = stop.querySelector('rect')!;
        expect([...rect.attributes].map((attr) => [attr.name, attr.value])).toEqual([
            ['x', '6'],
            ['y', '6'],
            ['width', '12'],
            ['height', '12'],
            ['rx', '1'],
            ['fill', 'none'],
            ['stroke', 'currentColor'],
            ['stroke-width', '2'],
            ['stroke-linecap', 'round'],
            ['stroke-linejoin', 'round']
        ]);
    });
});
