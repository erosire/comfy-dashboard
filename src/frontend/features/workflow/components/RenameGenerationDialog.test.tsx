// RenameGenerationDialog — the OUTPUT-tab rename edit view.
//
// Pins the two behaviors the generation flow added on top of the workflow
// title dialog:
//   1. The FULL current display title is focused AND selected when the modal
//      opens, so the first keystroke replaces it (blank-on-Enter is a cancel
//      decided by the caller, not by the dialog).
//   2. Enter submits, Cancel / backdrop / Escape dismiss. Clicks inside the
//      panel must not dismiss.
//
// The blank-trim / no-mutation semantics live in useWorkflowActions and are
// pinned separately by useWorkflowActions.renameGeneration.test.tsx.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { RenameGenerationDialog } from './RenameGenerationDialog';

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

type Spies = ReturnType<typeof makeSpies>;

function makeSpies() {
    return {
        onChange: vi.fn<(value: string) => void>(),
        onSubmit: vi.fn<() => void>(),
        onCancel: vi.fn<() => void>()
    };
}

function renderDialog(value: string, overrides: Partial<Spies> = {}): Spies {
    const spies: Spies = { ...makeSpies(), ...overrides };
    act(() =>
        root.render(
            <RenameGenerationDialog
                value={value}
                onChange={spies.onChange}
                onSubmit={spies.onSubmit}
                onCancel={spies.onCancel}
            />
        )
    );
    return spies;
}

function input(): HTMLInputElement {
    const el = container.querySelector<HTMLInputElement>('[data-testid="generation-rename-input"]');
    expect(el, 'rename input missing').toBeTruthy();
    return el!;
}

function key(el: Element, keyName: string): void {
    act(() => {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: keyName, bubbles: true }));
    });
}

describe('RenameGenerationDialog', () => {
    it('focuses the input and selects the entire current display title on open', () => {
        renderDialog('Portrait sweep');

        const el = input();
        expect(el.value).toBe('Portrait sweep');
        // The full title is highlighted — typing immediately clears it.
        expect(document.activeElement).toBe(el);
        expect(el.selectionStart).toBe(0);
        expect(el.selectionEnd).toBe('Portrait sweep'.length);
    });

    it('submits on Enter and passes edits through onChange', () => {
        const spies = renderDialog('Portrait sweep');
        const el = input();

        // Native setter + input event is how the browser reports typing to a
        // controlled React input (bypasses React's value tracker).
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        act(() => {
            setValue.call(el, 'New title');
            el.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(spies.onChange).toHaveBeenCalledWith('New title');

        key(el, 'Enter');
        expect(spies.onSubmit).toHaveBeenCalledTimes(1);
        expect(spies.onCancel).not.toHaveBeenCalled();
    });

    it('cancels from the Cancel button, the backdrop, and Escape', () => {
        const first = renderDialog('Portrait sweep');
        const cancelButton = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Cancel');
        expect(cancelButton).toBeTruthy();
        act(() => {
            cancelButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        expect(first.onCancel).toHaveBeenCalledTimes(1);
        expect(first.onSubmit).not.toHaveBeenCalled();

        const second = renderDialog('Portrait sweep');
        const backdrop = container.querySelector('[data-testid="generation-rename-dialog"]');
        expect(backdrop).toBeTruthy();
        act(() => {
            backdrop!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        expect(second.onCancel).toHaveBeenCalledTimes(1);

        const third = renderDialog('Portrait sweep');
        key(input(), 'Escape');
        expect(third.onCancel).toHaveBeenCalledTimes(1);
        expect(third.onSubmit).not.toHaveBeenCalled();
    });

    it('does not dismiss when clicking inside the panel', () => {
        const spies = renderDialog('Portrait sweep');

        const panel = container.querySelector('[data-testid="generation-rename-dialog"]')?.firstElementChild;
        expect(panel).toBeTruthy();
        act(() => {
            panel!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        expect(spies.onCancel).not.toHaveBeenCalled();
    });
});
