// GenerationSettingsDialog — the OUTPUT-tab per-generation settings modal.
//
// Pins the editable surface and its save/restore contract:
//   - completed entries expose the name input seeded with `title ?? id` and
//     ONE tag input per IMAGE result (video/audio results are not tag-editable);
//   - failed entries (and output-less "completed" entries) never render the
//     name input — failed generations cannot be renamed — but their partial
//     image results stay taggable;
//   - the footer holds Restore at the FAR LEFT and Save at the far right; the
//     old Cancel button and the id line under the title are gone;
//   - Save submits ONLY changed fields: trimmed title (blank/unchanged is
//     skipped) and one tag set per changed result index;
//   - tag input is normalized to the server contract for early feedback
//     (trim, case-insensitive dedupe, 16-tag and 64-char caps) and validation
//     errors keep the dialog open without calling onSave;
//   - an awaited onSave rejection keeps the dialog open with the error text;
//   - Restore awaits onRestore and closes on success; a rejection keeps the
//     dialog open with the restore error; Restore/Save are mutually exclusive
//     while either is in flight;
//   - run details read straight off the GenerationSummary.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import {
    GenerationSettingsDialog,
    normalizeGenerationTags,
    type GenerationSettingsSave
} from './GenerationSettingsDialog';
import type { GenerationResultMeta, GenerationSummary } from '../../../api';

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

function image(tags?: string[]): GenerationResultMeta {
    return { type: 'image', mimeType: 'image/png', size: 1, nodeId: '1', tags };
}

function makeGen(overrides: Partial<GenerationSummary> = {}): GenerationSummary {
    return {
        id: 'gen-settings',
        title: 'Old label',
        status: 'completed',
        createdDate: '2026-08-01T00:00:00.000Z',
        completedDate: '2026-08-01T00:00:10.000Z',
        generatedTime: '10.0s',
        error: null,
        resultCount: 3,
        resultItems: [
            image(['existing']),
            { type: 'video', mimeType: 'video/mp4', size: 1, nodeId: '2' },
            image()
        ],
        podUrl: 'https://pod.example',
        promptId: 'prompt-1',
        ...overrides
    };
}

function render(
    generation: GenerationSummary,
    onSave: (changes: GenerationSettingsSave) => Promise<void> = vi.fn(async () => undefined),
    onClose: () => void = vi.fn(),
    onRestore: () => Promise<void> = vi.fn(async () => undefined)
) {
    act(() =>
        root.render(
            <GenerationSettingsDialog
                generation={generation}
                onSave={onSave}
                onRestore={onRestore}
                onClose={onClose}
            />
        )
    );
    return { onSave, onClose, onRestore };
}

function byTestId(testId: string): HTMLElement | null {
    return container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function inputByTestId(testId: string): HTMLInputElement {
    const el = container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
    expect(el, `input ${testId} missing`).toBeTruthy();
    return el!;
}

// Native setter + input event — how the browser reports typing to a controlled
// React input (bypasses React's value tracker).
function typeInto(input: HTMLInputElement, value: string): void {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
        setValue.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

async function clickAndFlush(el: Element | null): Promise<void> {
    expect(el, 'expected element to exist').toBeTruthy();
    await act(async () => {
        el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
    });
}

describe('normalizeGenerationTags', () => {
    it('trims, drops empties and dedupes case-insensitively preserving first spelling', () => {
        expect(normalizeGenerationTags(' Portrait , night, portrait ,, NIGHT ')).toEqual({
            tags: ['Portrait', 'night'],
            error: null
        });
        expect(normalizeGenerationTags('   ')).toEqual({ tags: [], error: null });
        // Clearing is a valid [] set, never an error.
        expect(normalizeGenerationTags('')).toEqual({ tags: [], error: null });
    });

    it('enforces the 64-code-point per-tag and 16-tag caps', () => {
        expect(normalizeGenerationTags('x'.repeat(65))).toEqual({
            tags: [],
            error: 'Tags must be 64 characters or fewer.'
        });
        const seventeen = Array.from({ length: 17 }, (_, index) => `tag-${index}`).join(',');
        expect(normalizeGenerationTags(seventeen)).toEqual({
            tags: [],
            error: 'A result can have at most 16 tags.'
        });
        // Exactly at the caps is accepted.
        expect(normalizeGenerationTags('x'.repeat(64)).tags).toEqual(['x'.repeat(64)]);
    });

    it('counts tag length in Unicode scalar values — 64 astral chars pass, 65 fail', () => {
        const astral64 = '😀'.repeat(64);
        // Proof this is a real UTF-16 mismatch: `.length` counts the surrogate
        // pair twice (128), while the server counts code points (64).
        expect(astral64.length).toBe(128);
        expect(normalizeGenerationTags(astral64)).toEqual({ tags: [astral64], error: null });
        expect(normalizeGenerationTags('😀'.repeat(65))).toEqual({
            tags: [],
            error: 'Tags must be 64 characters or fewer.'
        });
    });
});

describe('GenerationSettingsDialog — completed generation', () => {
    it('renders the seeded name, one tag input per image result, and run details', () => {
        render(makeGen());

        expect(inputByTestId('generation-settings-name').value).toBe('Old label');

        // Only the two IMAGE results are tag-editable; the video at index 1
        // has no input. Testids carry the original resultIndex.
        const tagInputs = Array.from(
            container.querySelectorAll<HTMLInputElement>('[data-testid^="generation-tag-input-"]')
        );
        expect(tagInputs.map((el) => el.getAttribute('data-testid'))).toEqual([
            'generation-tag-input-0',
            'generation-tag-input-2'
        ]);
        expect(tagInputs[0].value).toBe('existing');
        expect(tagInputs[1].value).toBe('');

        // Run details come straight from the summary.
        expect(byTestId('generation-detail-status')!.textContent).toBe('completed');
        expect(byTestId('generation-detail-created')!.textContent).toBe('2026-08-01T00:00:00.000Z');
        expect(byTestId('generation-detail-completed')!.textContent).toBe('2026-08-01T00:00:10.000Z');
        expect(byTestId('generation-detail-duration')!.textContent).toBe('10.0s');
        expect(byTestId('generation-detail-results')!.textContent).toBe('3');
        expect(byTestId('generation-detail-pod')!.textContent).toBe('https://pod.example');
        expect(byTestId('generation-detail-prompt')!.textContent).toBe('prompt-1');
    });

    it('saves the trimmed title and only changed, normalized per-result tag sets', async () => {
        const { onSave, onClose } = render(makeGen());

        typeInto(inputByTestId('generation-settings-name'), '  New label  ');
        typeInto(inputByTestId('generation-tag-input-0'), ' Portrait , night, portrait ');
        typeInto(inputByTestId('generation-tag-input-2'), 'clear');

        await clickAndFlush(byTestId('generation-settings-save'));

        // Result 0 changed (existing → Portrait/night); result 2 changed
        // (absent → clear). The video result is never included.
        expect(onSave).toHaveBeenCalledTimes(1);
        expect(onSave).toHaveBeenCalledWith({
            title: 'New label',
            tags: [
                { resultIndex: 0, tags: ['Portrait', 'night'] },
                { resultIndex: 2, tags: ['clear'] }
            ]
        });
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('closes without calling onSave when nothing changed', async () => {
        const { onSave, onClose } = render(makeGen());

        await clickAndFlush(byTestId('generation-settings-save'));

        expect(onSave).not.toHaveBeenCalled();
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('skips the title for a blank input but still saves a changed tag', async () => {
        const { onSave } = render(makeGen());

        typeInto(inputByTestId('generation-settings-name'), '   ');
        typeInto(inputByTestId('generation-tag-input-0'), '');
        await clickAndFlush(byTestId('generation-settings-save'));

        // Blank name mirrors the rename dialog's cancel semantics (no PUT for
        // the title); the tag set still replaces the previous tags with [].
        expect(onSave).toHaveBeenCalledWith({
            title: undefined,
            tags: [{ resultIndex: 0, tags: [] }]
        });
    });

    it('shows an explicit validation error and stays open without calling onSave', async () => {
        const { onSave, onClose } = render(makeGen());

        typeInto(
            inputByTestId('generation-tag-input-0'),
            Array.from({ length: 17 }, (_, index) => `tag-${index}`).join(',')
        );
        await clickAndFlush(byTestId('generation-settings-save'));

        expect(byTestId('generation-settings-error')!.textContent).toBe(
            'Result 1: A result can have at most 16 tags.'
        );
        expect(onSave).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('keeps the dialog open with the server message when onSave rejects', async () => {
        const onSave = vi.fn(async () => {
            throw new Error('server exploded');
        });
        const { onClose } = render(makeGen(), onSave);

        typeInto(inputByTestId('generation-tag-input-2'), 'new-tag');
        await clickAndFlush(byTestId('generation-settings-save'));

        expect(byTestId('generation-settings-error')!.textContent).toBe(
            'Failed to save generation settings: server exploded'
        );
        expect(onClose).not.toHaveBeenCalled();
        // Saving state is cleared so the user can retry.
        expect(byTestId('generation-settings-save')!.textContent).toBe('Save');
        expect((byTestId('generation-settings-save') as HTMLButtonElement).disabled).toBe(false);
    });

    it('shows a clear no-images state and sends no tag updates', async () => {
        const { onSave, onClose } = render(
            makeGen({
                resultCount: 1,
                resultItems: [{ type: 'video', mimeType: 'video/mp4', size: 1, nodeId: '2' }]
            })
        );

        expect(byTestId('generation-settings-no-images')!.textContent).toBe(
            'No image results to tag.'
        );
        expect(container.querySelector('[data-testid^="generation-tag-input-"]')).toBeNull();

        await clickAndFlush(byTestId('generation-settings-save'));
        expect(onSave).not.toHaveBeenCalled();
        expect(onClose).toHaveBeenCalledTimes(1);
    });
});

describe('GenerationSettingsDialog — failed generation', () => {
    it('never renders the name input, but keeps partial image tags editable', async () => {
        const { onSave } = render(
            makeGen({
                status: 'failed',
                error: 'KSampler exploded',
                completedDate: null,
                resultCount: 1,
                resultItems: [image(['old'])],
                podUrl: undefined,
                promptId: undefined
            })
        );

        expect(byTestId('generation-settings-name')).toBeNull();
        expect(byTestId('generation-settings-name-readonly')!.textContent).toBe('Old label');
        expect(container.textContent).toContain('Failed generations cannot be renamed.');
        expect(byTestId('generation-detail-status')!.textContent).toBe('failed');

        typeInto(inputByTestId('generation-tag-input-0'), 'new');
        await clickAndFlush(byTestId('generation-settings-save'));

        // Only the tag set is submitted — no title reaches the API.
        expect(onSave).toHaveBeenCalledWith({
            title: undefined,
            tags: [{ resultIndex: 0, tags: ['new'] }]
        });
    });

    it('treats an output-less "completed" run as failed for the name rule', () => {
        render(makeGen({ status: 'completed', resultCount: 0, resultItems: [] }));

        expect(byTestId('generation-settings-name')).toBeNull();
        expect(byTestId('generation-settings-name-readonly')!.textContent).toBe('Old label');
    });
});

describe('GenerationSettingsDialog — focus and dismissal', () => {
    it('moves initial focus onto the dialog panel, never into the name input', () => {
        render(makeGen());

        const panel = byTestId('generation-settings-panel')!;
        expect(panel.getAttribute('role')).toBe('dialog');
        expect(panel.getAttribute('tabindex')).toBe('-1');
        // Focus is INSIDE the modal, so real keydowns (Escape/Tab) reach the
        // overlay's handler instead of staying on the ||| grip trigger.
        expect(document.activeElement).toBe(panel);
        // No unintended text-editing side effect on open.
        expect(document.activeElement).not.toBe(inputByTestId('generation-settings-name'));
    });

    it('dismisses from the backdrop and Escape; inside clicks do not dismiss', () => {
        const first = render(makeGen());
        act(() => {
            byTestId('generation-settings-dialog')!.dispatchEvent(
                new MouseEvent('click', { bubbles: true })
            );
        });
        expect(first.onClose).toHaveBeenCalledTimes(1);

        // Escape is dispatched from the ACTUALLY FOCUSED element (the panel),
        // not synthetically on the overlay — this is the regression the focus
        // fix guards.
        const second = render(makeGen());
        const focused = document.activeElement as HTMLElement;
        expect(byTestId('generation-settings-dialog')!.contains(focused)).toBe(true);
        act(() => {
            focused.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(second.onClose).toHaveBeenCalledTimes(1);

        const third = render(makeGen());
        const panel = byTestId('generation-settings-panel')!;
        act(() => {
            panel.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        expect(third.onClose).not.toHaveBeenCalled();
    });
});

describe('GenerationSettingsDialog — restore and footer', () => {
    it('renders Restore at the far left and Save at the far right, without Cancel or the id line', () => {
        render(makeGen());

        const save = byTestId('generation-settings-save')!;
        const actions = save.parentElement!;
        expect(actions.firstElementChild!.getAttribute('data-testid')).toBe(
            'generation-settings-restore'
        );
        expect(actions.lastElementChild!.getAttribute('data-testid')).toBe(
            'generation-settings-save'
        );
        // Cancel is gone; dismissal lives on the backdrop/Escape only.
        expect(byTestId('generation-settings-cancel')).toBeNull();
        // The redundant identifier line under the title is gone…
        expect(container.textContent).not.toContain('gen-settings');
        // …while the editable Name field and the rest of settings survive.
        expect(inputByTestId('generation-settings-name').value).toBe('Old label');
        expect(byTestId('generation-detail-status')!.textContent).toBe('completed');
    });

    it('awaits onRestore and closes on success without touching onSave', async () => {
        const { onRestore, onSave, onClose } = render(makeGen());

        await clickAndFlush(byTestId('generation-settings-restore'));

        expect(onRestore).toHaveBeenCalledTimes(1);
        expect(onSave).not.toHaveBeenCalled();
        expect(onClose).toHaveBeenCalledTimes(1);
        // No validation/submit side effects fired either.
        expect(byTestId('generation-settings-error')).toBeNull();
    });

    it('shows the restoring busy state, blocks Save, then closes when it resolves', async () => {
        let resolveRestore!: () => void;
        const onRestore = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    resolveRestore = resolve;
                })
        );
        const { onSave, onClose } = render(makeGen(), undefined, undefined, onRestore);

        await clickAndFlush(byTestId('generation-settings-restore'));

        // Both footer actions are gated while the workflow PATCH is in flight.
        const restoreBtn = byTestId('generation-settings-restore') as HTMLButtonElement;
        const saveBtn = byTestId('generation-settings-save') as HTMLButtonElement;
        expect(restoreBtn.textContent).toBe('Restoring…');
        expect(restoreBtn.disabled).toBe(true);
        expect(saveBtn.disabled).toBe(true);
        expect(onClose).not.toHaveBeenCalled();

        // A Save click during restore must not start the generation PUTs.
        typeInto(inputByTestId('generation-tag-input-0'), 'changed');
        await clickAndFlush(saveBtn);
        expect(onSave).not.toHaveBeenCalled();

        await act(async () => {
            resolveRestore();
            await Promise.resolve();
        });
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('keeps the dialog open with the restore error and re-enables both actions', async () => {
        const onRestore = vi.fn(async () => {
            throw new Error('snapshot unreadable');
        });
        const { onSave, onClose } = render(makeGen(), undefined, undefined, onRestore);

        await clickAndFlush(byTestId('generation-settings-restore'));

        expect(byTestId('generation-settings-error')!.textContent).toBe(
            'Failed to restore workflow: snapshot unreadable'
        );
        expect(onClose).not.toHaveBeenCalled();
        expect(onSave).not.toHaveBeenCalled();
        expect((byTestId('generation-settings-restore') as HTMLButtonElement).textContent).toBe(
            'Restore'
        );
        expect((byTestId('generation-settings-restore') as HTMLButtonElement).disabled).toBe(false);
        expect((byTestId('generation-settings-save') as HTMLButtonElement).disabled).toBe(false);
    });

    it('blocks Restore while a Save is in flight', async () => {
        let resolveSave!: () => void;
        const onSave = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    resolveSave = resolve;
                })
        );
        const { onRestore, onClose } = render(makeGen(), onSave);

        typeInto(inputByTestId('generation-tag-input-0'), 'changed');
        await clickAndFlush(byTestId('generation-settings-save'));

        const saveBtn = byTestId('generation-settings-save') as HTMLButtonElement;
        const restoreBtn = byTestId('generation-settings-restore') as HTMLButtonElement;
        expect(saveBtn.textContent).toBe('Saving…');
        expect(restoreBtn.disabled).toBe(true);

        await clickAndFlush(restoreBtn);
        expect(onRestore).not.toHaveBeenCalled();

        await act(async () => {
            resolveSave();
            await Promise.resolve();
        });
        expect(onClose).toHaveBeenCalledTimes(1);
    });
});
