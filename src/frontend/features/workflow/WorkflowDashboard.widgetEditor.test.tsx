// =============================================================================
// WidgetValueEditor tests — registry-driven widget controls.
//
// Verifies that each registry widgetType renders the control that restricts
// input to what the node accepts:
//   1. COMBO with options renders a dropdown limited to those options (and
//      keeps a stale current value selectable instead of snapping away).
//   2. COMBO with an EMPTY options list (runtime-populated, e.g. LoadImage)
//      keeps the free-text field.
//   3. INT/FLOAT render number inputs carrying min/max/step, with blur-time
//      clamping to the defined range; display "slider" adds a range track.
//   4. BOOLEAN renders a click toggle that flips the stored value.
//   5. STRING keeps the free-text field and surfaces the registry
//      placeholder.
//   6. Unregistered nodes fall back to the free-text field.
// =============================================================================

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { FIELD_STREAM_WRITE_INTERVAL_MS, WidgetValueEditor } from './components';
import type { UINode, UIWidget } from '@presource/comfy';
import { generationResultUrl, listResultAssets } from '../../api';

vi.mock('../../api', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../api')>();
    return {
        ...actual,
        listResultAssets: vi.fn()
    };
});

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// ── SSE helpers (streaming sample route) ────────────────────────────────────
// The field-directed Generate streams `data: <json>\n\n` frames. `sseResponse`
// is a complete reply; `openSseStream` lets a test feed one delta at a time and
// assert the controlled field value between frames.

const sseFrame = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;

const sseResponse = (...frames: unknown[]): Response => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const frame of frames) controller.enqueue(encoder.encode(sseFrame(frame)));
            controller.close();
        }
    });
    return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
    });
};

const openSseStream = () => {
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const response = new Response(
        new ReadableStream<Uint8Array>({
            start(controller) {
                streamController = controller;
            }
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    );
    return {
        response,
        send(value: unknown) {
            streamController!.enqueue(encoder.encode(sseFrame(value)));
        },
        error(reason: unknown) {
            streamController!.error(reason);
        }
    };
};

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Minimal UINode fixture — WidgetValueEditor only reads id/classType/widgets. */
function makeNode(classType: string, widgetValue: unknown, widgetIndex = 0): { node: UINode; widget: UIWidget } {
    const widget: UIWidget = { value: widgetValue, index: widgetIndex };
    const node = { id: '7', classType, widgets: [widget] } as unknown as UINode;
    return { node, widget };
}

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
});

function render(ui: React.ReactElement): void {
    act(() => root.render(ui));
}

/** Fire a React-compatible change on a form element after setting its value. */
function fireValueChange(el: HTMLElement, prototype: typeof HTMLInputElement | typeof HTMLSelectElement | typeof HTMLTextAreaElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(prototype.prototype, 'value')!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}

const fireInput = (el: HTMLElement, value: string) => fireValueChange(el, HTMLInputElement, value);
const fireSelect = (el: HTMLElement, value: string) => fireValueChange(el, HTMLSelectElement, value);
const fireBlur = (el: HTMLElement) => el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));

/**
 * Stateful harness — mirrors the real app loop where updateNodeWidget
 * writes back into the widget tree: the editor's parent re-renders with the
 * new value after every commit, so controlled inputs keep what was typed.
 * (The raw string is stored as-is; type coercion happens inside the real
 * updateNodeWidget and isn't needed to exercise the controls.)
 */
const Harness: React.FC<{
    classType: string;
    widgetIndex: number;
    initial: unknown;
    spy: (...args: unknown[]) => void;
    /** Saved workflow id — enables the per-chatbox history integration. */
    workflowId?: string;
    /** Explicit Comfy API root for the asset picker (tests pin the URL). */
    historyBaseUrl?: string;
    /** Prefix for widget test ids (base64 summary / asset picker). */
    testId?: string;
}> = ({ classType, widgetIndex, initial, spy, workflowId, historyBaseUrl, testId }) => {
    const [value, setValue] = React.useState<unknown>(initial);
    const widget: UIWidget = { value, index: widgetIndex };
    const node = { id: '7', classType, widgets: [widget] } as unknown as UINode;
    return (
        <WidgetValueEditor
            node={node}
            widget={widget}
            updateNodeWidget={(id, idx, raw) => {
                spy(id, idx, raw);
                setValue(raw);
            }}
            workflowId={workflowId}
            historyBaseUrl={historyBaseUrl}
            testId={testId}
        />
    );
};

// ── COMBO ─────────────────────────────────────────────────────────────

describe('WidgetValueEditor — COMBO', () => {
    it('renders a dropdown with exactly the registry options for ResolutionSelector', () => {
        const { node, widget } = makeNode('ResolutionSelector', '3:2 (Photo)', 0);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} />);

        const select = container.querySelector<HTMLSelectElement>('select');
        expect(select).not.toBeNull();
        const options = Array.from(select!.querySelectorAll('option')).map((o) => o.value);
        expect(options).toEqual([
            '1:1 (Square)',
            '2:3 (Portrait Photo)',
            '3:2 (Photo)',
            '3:4 (Portrait Standard)',
            '4:3 (Standard)',
            '9:16 (Portrait Widescreen)',
            '16:9 (Widescreen)',
            '21:9 (Ultrawide)',
        ]);
        expect(select!.value).toBe('3:2 (Photo)');
        // No free-text fallback for a constrained field.
        expect(container.querySelector<HTMLTextAreaElement>('textarea')).toBeNull();
    });

    it('keeps a stale value selectable by adding it as an extra option', () => {
        const { node, widget } = makeNode('ResolutionSelector', '5:4 (Legacy)', 0);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} />);

        const select = container.querySelector<HTMLSelectElement>('select')!;
        const options = Array.from(select.querySelectorAll('option')).map((o) => o.value);
        expect(options.length).toBe(9);
        expect(options[0]).toBe('5:4 (Legacy)');
        expect(select.value).toBe('5:4 (Legacy)');
    });

    it('commits the chosen option on change', () => {
        const update = vi.fn();
        const { node, widget } = makeNode('ResolutionSelector', '1:1 (Square)', 0);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={update} />);

        const select = container.querySelector<HTMLSelectElement>('select')!;
        act(() => fireSelect(select, '16:9 (Widescreen)'));
        expect(update).toHaveBeenCalledWith('7', 0, '16:9 (Widescreen)');
    });

    it('renders sampler dropdown for KSampler (widget index 4)', () => {
        const { node, widget } = makeNode('KSampler', 'euler', 4);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} />);

        const select = container.querySelector<HTMLSelectElement>('select')!;
        const options = Array.from(select.querySelectorAll('option')).map((o) => o.value);
        expect(options).toContain('dpmpp_2m_sde');
        expect(select.value).toBe('euler');
    });

    it('keeps the free-text field for a COMBO with an empty option list (LoadImage)', () => {
        const { node, widget } = makeNode('LoadImage', 'example.png', 0);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} />);

        expect(container.querySelector<HTMLSelectElement>('select')).toBeNull();
        const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
        expect(textarea).not.toBeNull();
        expect(textarea.value).toBe('example.png');
    });
});

// ── INT / FLOAT ───────────────────────────────────────────────────────

describe('WidgetValueEditor — INT/FLOAT', () => {
    it('renders a number input carrying min/max/step from the registry', () => {
        const { node, widget } = makeNode('RemoteImageLoader', 30, 1); // timeout: INT 5..120 step 1
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} />);

        const input = container.querySelector<HTMLInputElement>('input[type=number]')!;
        expect(input).not.toBeNull();
        expect(input.min).toBe('5');
        expect(input.max).toBe('120');
        expect(input.step).toBe('1');
        expect(input.value).toBe('30');
    });

    it('clamps an out-of-range value on blur', () => {
        const spy = vi.fn();
        render(<Harness classType="RemoteImageLoader" widgetIndex={1} initial={30} spy={spy} />);

        const input = container.querySelector<HTMLInputElement>('input[type=number]')!;
        act(() => fireInput(input, '999'));
        act(() => fireBlur(input));
        // change commits raw; blur commits the clamped value (max 120),
        // and the field re-displays the clamped value.
        expect(spy).toHaveBeenCalledWith('7', 1, '999');
        expect(spy).toHaveBeenLastCalledWith('7', 1, '120');
        expect((container.querySelector<HTMLInputElement>('input[type=number]') as HTMLInputElement).value).toBe('120');
    });

    it('clamps below the minimum on blur', () => {
        const spy = vi.fn();
        render(<Harness classType="RemoteImageLoader" widgetIndex={1} initial={30} spy={spy} />);

        const input = container.querySelector<HTMLInputElement>('input[type=number]')!;
        act(() => fireInput(input, '-50'));
        act(() => fireBlur(input));
        expect(spy).toHaveBeenLastCalledWith('7', 1, '5');
        expect((container.querySelector<HTMLInputElement>('input[type=number]') as HTMLInputElement).value).toBe('5');
    });

    it('applies the registry round precision on blur (KSampler cfg, round 0.01)', () => {
        const spy = vi.fn();
        render(<Harness classType="KSampler" widgetIndex={3} initial={8.0} spy={spy} />);

        const input = container.querySelector<HTMLInputElement>('input[type=number]')!;
        act(() => fireInput(input, '8.456'));
        act(() => fireBlur(input));
        expect(spy).toHaveBeenLastCalledWith('7', 3, '8.46');
        expect((container.querySelector<HTMLInputElement>('input[type=number]') as HTMLInputElement).value).toBe('8.46');
    });

    it('renders a slider alongside the number field when display is "slider"', () => {
        const { node, widget } = makeNode('KSampler', 0.5, 6); // denoise: FLOAT 0..1 slider
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} />);

        const range = container.querySelector<HTMLInputElement>('input[type=range]')!;
        expect(range).not.toBeNull();
        expect(range.min).toBe('0');
        expect(range.max).toBe('1');
        expect(container.querySelector<HTMLInputElement>('input[type=number]')).not.toBeNull();
    });

    it('commits via the slider with constraints applied', () => {
        const spy = vi.fn();
        render(<Harness classType="KSampler" widgetIndex={6} initial={0.5} spy={spy} />);

        const range = container.querySelector<HTMLInputElement>('input[type=range]')!;
        act(() => fireInput(range, '0.42'));
        expect(spy).toHaveBeenLastCalledWith('7', 6, '0.42');
        expect((container.querySelector<HTMLInputElement>('input[type=range]') as HTMLInputElement).value).toBe('0.42');
    });

    it('does not clamp the seed widget against its beyond-safe-integer max', () => {
        const spy = vi.fn();
        render(<Harness classType="KSampler" widgetIndex={0} initial={0} spy={spy} />);

        const input = container.querySelector<HTMLInputElement>('input[type=number]')!;
        // No usable max attribute — the registry max exceeds the safe range.
        expect(input.max).toBe('');
        act(() => fireInput(input, '123456789'));
        act(() => fireBlur(input));
        expect(spy).toHaveBeenLastCalledWith('7', 0, '123456789');
        expect((container.querySelector<HTMLInputElement>('input[type=number]') as HTMLInputElement).value).toBe('123456789');
    });
});

// ── BOOLEAN ───────────────────────────────────────────────────────────

describe('WidgetValueEditor — BOOLEAN', () => {
    it('renders a toggle button showing the current state', () => {
        const { node, widget } = makeNode('PrimitiveBoolean', false, 0);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} />);

        const button = container.querySelector<HTMLButtonElement>('button')!;
        expect(button.textContent).toBe('false');
        expect(container.querySelector<HTMLTextAreaElement>('textarea')).toBeNull();
    });

    it('flips the value on click', () => {
        const update = vi.fn();
        const { node, widget } = makeNode('PrimitiveBoolean', false, 0);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={update} />);

        const button = container.querySelector<HTMLButtonElement>('button')!;
        act(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        expect(update).toHaveBeenCalledWith('7', 0, 'true');
    });
});

// ── STRING & fallbacks ────────────────────────────────────────────────

describe('WidgetValueEditor — STRING & fallbacks', () => {
    it('keeps the free-text field and surfaces the registry placeholder', () => {
        const { node, widget } = makeNode('RemoteImageLoader', '', 0); // url: STRING w/ placeholder
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} />);

        const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
        expect(textarea).not.toBeNull();
        expect(textarea.placeholder).toBe('https://example.com/image.png');
    });

    it('falls back to the free-text field for unregistered node types', () => {
        const { node, widget } = makeNode('TotallyUnknownNode', 'anything', 0);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} />);

        expect(container.querySelector<HTMLSelectElement>('select')).toBeNull();
        expect(container.querySelector<HTMLInputElement>('input[type=number]')).toBeNull();
        // Two corner buttons in SEPARATE corners: copy top-right, the wand
        // generation action bottom-right — no free-text sibling generate button
        // and no widget toggle control.
        const buttons = container.querySelectorAll<HTMLButtonElement>('button');
        expect(buttons).toHaveLength(2);
        expect(buttons[0].getAttribute('aria-label')).toBe('Copy text');
        expect(buttons[1].getAttribute('aria-label')).toBe('Generate text for #1');
        expect(buttons[0].parentElement).not.toBe(buttons[1].parentElement);
        expect(buttons[1].querySelector('svg[data-icon="wand"]')).not.toBeNull();
        expect(container.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('anything');
        // Without a saved workflow id there is no revision selector and no
        // chat-history request.
        expect(container.querySelector('select')).toBeNull();
    });

    it('still commits free-text edits for unknown widgets', () => {
        const update = vi.fn();
        const { node, widget } = makeNode('TotallyUnknownNode', 'old', 0);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={update} />);

        const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
        act(() => fireValueChange(textarea, HTMLTextAreaElement, 'new'));
        expect(update).toHaveBeenCalledWith('7', 0, 'new');
    });
});

// ── base64 data: URI values ─────────────────────────────────────────────────
//
// A pasted image lands in a STRING widget as a multi-megabyte base64 data:
// URI — rendering the raw payload in the textarea stalls the browser, so the
// editor shows a compact read-only summary instead, with an on-demand raw
// view and a clear action (clear → empty field → fresh paste works again).

describe('WidgetValueEditor — base64 data: URI values', () => {
    // 'QUJD' decodes to 'ABC' → 3 bytes.
    const dataUri = 'data:image/png;base64,QUJD';
    // 4000-char payload → exactly 3000 bytes → "2.9 KB".
    const bigUri = `data:video/mp4;base64,${'AAAA'.repeat(1000)}`;

    it('renders a compact summary instead of the raw payload', () => {
        const { node, widget } = makeNode('UniversalDataToImage', bigUri, 0);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} />);

        // No editable textarea holding megabytes of base64.
        expect(container.querySelector<HTMLTextAreaElement>('textarea')).toBeNull();
        // The compact summary states it is base64, with mime + decoded size.
        expect(container.textContent).toContain('base64');
        expect(container.textContent).toContain('video/mp4');
        expect(container.textContent).toContain('≈2.9 KB');
    });

    it('keeps the full payload out of the DOM (no megabyte text nodes)', () => {
        const { node, widget } = makeNode('UniversalDataToImage', bigUri, 0);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} />);

        expect(container.textContent!.length).toBeLessThan(200);
        expect(container.textContent).not.toContain(bigUri);
        expect(container.textContent).toContain('data:video/mp4;base64,AAAA');
    });

    it('clear (close glyph) commits an empty value', () => {
        const update = vi.fn();
        const { node, widget } = makeNode('UniversalDataToImage', dataUri, 0);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={update} />);

        // The clear control renders the inline SVG close glyph (data-icon)
        const clear = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
            (b) => b.querySelector('svg[data-icon="close"]') !== null
        )!;
        expect(clear).toBeDefined();
        act(() => clear.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        expect(update).toHaveBeenCalledWith('7', 0, '');
    });

    it('"raw" reveals the full payload in the editable field; "▾" collapses back', () => {
        const spy = vi.fn();
        render(<Harness classType="UniversalDataToImage" widgetIndex={0} initial={dataUri} spy={spy} />);

        // Compact first: no textarea.
        expect(container.querySelector<HTMLTextAreaElement>('textarea')).toBeNull();

        const rawBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
            (b) => b.textContent === 'raw'
        )!;
        act(() => rawBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })));

        const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
        expect(textarea).not.toBeNull();
        expect(textarea.value).toBe(dataUri);

        // Edits in raw mode still commit through the same channel.
        act(() => fireValueChange(textarea, HTMLTextAreaElement, 'plain text now'));
        expect(spy).toHaveBeenCalledWith('7', 0, 'plain text now');

        // After committing a non-base64 value the editor is back to plain
        // free-text (harness re-renders with the stored value).
        expect(container.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('plain text now');
    });

    it('a cleared value returns to the plain free-text field (paste-ready)', () => {
        const spy = vi.fn();
        render(<Harness classType="UniversalDataToImage" widgetIndex={0} initial={dataUri} spy={spy} />);

        // The clear control renders the inline SVG close glyph (data-icon)
        const clear = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
            (b) => b.querySelector('svg[data-icon="close"]') !== null
        )!;
        act(() => clear.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        expect(spy).toHaveBeenCalledWith('7', 0, '');

        // Harness re-rendered with '' → plain free-text textarea again.
        const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
        expect(textarea).not.toBeNull();
        expect(textarea.value).toBe('');
    });

    it('does not trigger the compact view for non-base64 data URIs or URLs', () => {
        const plain = makeNode('UniversalDataToImage', 'data:image/svg+xml,<svg/>', 0);
        render(<WidgetValueEditor node={plain.node} widget={plain.widget} updateNodeWidget={() => {}} />);
        expect(container.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe(
            'data:image/svg+xml,<svg/>'
        );
    });
});

// ── Power Lora Loader (rgthree) ─────────────────────────────────────────────
//
// The node's widget values are OBJECTS with a fixed shape (lora entries
// `{on, lora, strength, strengthTwo}`, a header widget, divider spacers and
// a trailing "➕ Add Lora" button string), so they render as dedicated
// controls instead of the generic JSON editor:
//   - lora entry → on/off toggle + filename field + strength number field
//     (clip strength field only in "Separate Model & Clip" mode)
//   - header     → a "toggle all" control flipping every lora on the node
//   - dividers   → read-only spacer
//   - add-lora   → read-only hint (rows are added in ComfyUI)
// Edits commit the whole entry as JSON text (parseInputValue re-parses it
// into a real object downstream).

describe('WidgetValueEditor — Power Lora Loader (rgthree) lora entries', () => {
    const NODE_TYPE = 'Power Lora Loader (rgthree)';

    const makeLoraNode = (
        entry: Record<string, unknown>,
        widgetIndex = 2,
        properties: Record<string, unknown> = { 'Show Strengths': 'Single Strength' }
    ) => {
        const widget: UIWidget = { value: entry, index: widgetIndex };
        const node = {
            id: '7',
            classType: NODE_TYPE,
            properties,
            widgets: [widget]
        } as unknown as UINode;
        return { node, widget };
    };

    it('renders toggle + filename + strength — no JSON textarea', () => {
        const { node, widget } = makeLoraNode({
            on: false,
            lora: 'LTX23_DR34ML4Y_v2.safetensors',
            strength: 0.7,
            strengthTwo: null
        });
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} testId="w" />);

        const toggle = container.querySelector<HTMLButtonElement>('[data-testid="w-toggle"]')!;
        expect(toggle.textContent).toBe('off');
        expect(container.querySelector<HTMLInputElement>('input[type=text]')!.value).toBe(
            'LTX23_DR34ML4Y_v2.safetensors'
        );
        const strength = container.querySelector<HTMLInputElement>('[data-testid="w-strength"]')!;
        expect(strength.value).toBe('0.7');
        // Single-strength mode: no clip strength field, and never a JSON editor.
        expect(container.querySelector('[data-testid="w-strengthTwo"]')).toBeNull();
        expect(container.querySelector('textarea')).toBeNull();
    });

    it('dimmed controls signal an off entry', () => {
        const { node, widget } = makeLoraNode({ on: false, lora: 'a.safetensors', strength: 1, strengthTwo: null });
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} testId="w" />);
        const text = container.querySelector<HTMLInputElement>('input[type=text]')!;
        expect(text.style.opacity).toBe('0.45');
    });

    it('toggle click commits the whole entry with on flipped, preserving strengthTwo: null', () => {
        const update = vi.fn();
        const entry = { on: false, lora: 'a.safetensors', strength: 0.7, strengthTwo: null };
        const { node, widget } = makeLoraNode(entry, 2);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={update} testId="w" />);

        act(() =>
            container
                .querySelector<HTMLButtonElement>('[data-testid="w-toggle"]')!
                .dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );
        expect(update).toHaveBeenCalledWith('7', 2, JSON.stringify({ ...entry, on: true }));
        // Round-trips back into an object via parseInputValue downstream.
        expect(JSON.parse(update.mock.calls[0][2] as string)).toEqual({
            on: true,
            lora: 'a.safetensors',
            strength: 0.7,
            strengthTwo: null
        });
    });

    it('commits filename edits as the entry lora', () => {
        const update = vi.fn();
        const { node, widget } = makeLoraNode({ on: true, lora: 'old.safetensors', strength: 1, strengthTwo: null });
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={update} testId="w" />);

        const text = container.querySelector<HTMLInputElement>('input[type=text]')!;
        act(() => fireInput(text, 'new.safetensors'));
        expect(JSON.parse(update.mock.calls[update.mock.calls.length - 1][2] as string)).toEqual({
            on: true,
            lora: 'new.safetensors',
            strength: 1,
            strengthTwo: null
        });
    });

    it('commits strength edits as numbers', () => {
        const update = vi.fn();
        const { node, widget } = makeLoraNode({ on: true, lora: 'a.safetensors', strength: 1, strengthTwo: null });
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={update} testId="w" />);

        const strength = container.querySelector<HTMLInputElement>('[data-testid="w-strength"]')!;
        act(() => fireInput(strength, '0.35'));
        expect(JSON.parse(update.mock.calls[update.mock.calls.length - 1][2] as string)).toEqual({
            on: true,
            lora: 'a.safetensors',
            strength: 0.35,
            strengthTwo: null
        });
    });

    it('ignores an emptied strength field instead of committing NaN', () => {
        const update = vi.fn();
        const { node, widget } = makeLoraNode({ on: true, lora: 'a.safetensors', strength: 1, strengthTwo: null });
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={update} testId="w" />);

        const strength = container.querySelector<HTMLInputElement>('[data-testid="w-strength"]')!;
        act(() => fireInput(strength, ''));
        expect(update).not.toHaveBeenCalled();
    });

    it('shows the clip strength field in "Separate Model & Clip" mode and edits strengthTwo', () => {
        const update = vi.fn();
        const { node, widget } = makeLoraNode(
            { on: true, lora: 'a.safetensors', strength: 0.5, strengthTwo: null },
            2,
            { 'Show Strengths': 'Separate Model & Clip' }
        );
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={update} testId="w" />);

        // A null strengthTwo initialises to the model strength (rgthree mirrors this).
        const clip = container.querySelector<HTMLInputElement>('[data-testid="w-strengthTwo"]')!;
        expect(clip).not.toBeNull();
        expect(clip.value).toBe('0.5');

        act(() => fireInput(clip, '0.25'));
        expect(JSON.parse(update.mock.calls[update.mock.calls.length - 1][2] as string)).toEqual({
            on: true,
            lora: 'a.safetensors',
            strength: 0.5,
            strengthTwo: 0.25
        });
    });

    it('shows the clip field when a saved strengthTwo exists even without the property', () => {
        const { node, widget } = makeLoraNode(
            { on: true, lora: 'a.safetensors', strength: 0.5, strengthTwo: 0.25 },
            2,
            {}
        );
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} testId="w" />);
        expect(container.querySelector<HTMLInputElement>('[data-testid="w-strengthTwo"]')!.value).toBe('0.25');
    });

    it('toggle-all header flips every lora entry (mixed → all on)', () => {
        const update = vi.fn();
        const entryA = { on: true, lora: 'a.safetensors', strength: 1, strengthTwo: null };
        const entryB = { on: false, lora: 'b.safetensors', strength: 0.7, strengthTwo: null };
        const header: UIWidget = { value: { type: 'PowerLoraLoaderHeaderWidget' }, index: 1 };
        const node = {
            id: '7',
            classType: NODE_TYPE,
            properties: {},
            widgets: [
                { value: {}, index: 0 },
                header,
                { value: entryA, index: 2 },
                { value: entryB, index: 3 },
                { value: {}, index: 4 },
                { value: '', index: 5 }
            ]
        } as unknown as UINode;
        render(<WidgetValueEditor node={node} widget={header} updateNodeWidget={update} testId="w" />);

        const toggle = container.querySelector<HTMLButtonElement>('[data-testid="w"]')!;
        expect(toggle.textContent).toBe('◐ mixed');
        act(() => toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })));

        // Only the off entry needs a commit — the on one is already right.
        expect(update).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledWith('7', 3, JSON.stringify({ ...entryB, on: true }));
    });

    it('toggle-all header flips all-on entries off', () => {
        const update = vi.fn();
        const entryA = { on: true, lora: 'a.safetensors', strength: 1, strengthTwo: null };
        const entryB = { on: true, lora: 'b.safetensors', strength: 0.7, strengthTwo: null };
        const header: UIWidget = { value: { type: 'PowerLoraLoaderHeaderWidget' }, index: 1 };
        const node = {
            id: '7',
            classType: NODE_TYPE,
            properties: {},
            widgets: [header, { value: entryA, index: 2 }, { value: entryB, index: 3 }]
        } as unknown as UINode;
        render(<WidgetValueEditor node={node} widget={header} updateNodeWidget={update} testId="w" />);

        const toggle = container.querySelector<HTMLButtonElement>('[data-testid="w"]')!;
        expect(toggle.textContent).toBe('● all on');
        act(() => toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })));

        expect(update).toHaveBeenCalledTimes(2);
        expect(update).toHaveBeenCalledWith('7', 2, JSON.stringify({ ...entryA, on: false }));
        expect(update).toHaveBeenCalledWith('7', 3, JSON.stringify({ ...entryB, on: false }));
    });

    it('renders the trailing "➕ Add Lora" button string as a read-only hint', () => {
        const buttonWidget: UIWidget = { value: '', index: 6 };
        const node = { id: '7', classType: NODE_TYPE, properties: {}, widgets: [buttonWidget] } as unknown as UINode;
        render(<WidgetValueEditor node={node} widget={buttonWidget} updateNodeWidget={() => {}} />);

        expect(container.querySelector('textarea')).toBeNull();
        expect(container.querySelector('input')).toBeNull();
        expect(container.textContent).toContain('➕ Add Lora');
    });

    it('keeps the generic JSON editor for object values that are not lora-shaped', () => {
        const { node, widget } = makeNode('SomeOtherNode', { foo: 'bar', count: 3 }, 0);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => {}} />);

        const jsonBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
            (b) => b.textContent === 'json'
        )!;
        expect(jsonBtn).toBeDefined();
        act(() => jsonBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        expect(container.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe(
            JSON.stringify({ foo: 'bar', count: 3 }, null, 2)
        );
    });
});

// ── Data URI image entry points (native paste + gallery asset picker) ───
//
// Native Ctrl/Cmd+V on a copied image still runs through AutoGrowTextarea's
// paste handler (items AND files clipboard shapes), and the CopyableTextarea
// corner text-paste control stays in place. The old explicit async-clipboard
// "paste" button and hidden file-picker "img" path are gone; the Data URI
// field's single icon-only image button opens the shared gallery asset picker
// (image-only global result list), which writes a complete inline base64 data
// URI through updateNodeWidget and never commits an asset route/URL.

describe('WidgetValueEditor — Data URI image entry points', () => {
    const BASE = 'http://dashboard.example/v1/comfy';
    const listMock = vi.mocked(listResultAssets);
    const listedImage = {
        workflowId: 'wf-1',
        generationId: 'gen-1',
        resultIndex: 0,
        title: 'Portrait',
        createdDate: '2026-08-01T10:20:30.000Z',
        result: {
            type: 'image' as const,
            url: '/v1/comfy/root-relative-image.png',
            mimeType: 'image/png',
            size: 3,
            nodeId: '7',
            tags: ['portrait']
        }
    };

    beforeEach(() => {
        listMock.mockReset();
    });

    afterEach(() => {
        Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    /** Dispatch a native paste event carrying the supplied clipboard payload. */
    function firePaste(target: HTMLElement, clipboardData: { items?: unknown[]; files?: unknown[] }): Event {
        const event = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: clipboardData, configurable: true });
        act(() => {
            target.dispatchEvent(event);
        });
        return event;
    }

    /**
     * Flush the clipboard promise chain plus the FileReader's async load.
     *
     * jsdom's FileReader fires through THREE nested `setImmediate` tasks, and
     * the first is queued only after the async clipboard promise chain. Two
     * `setTimeout(0)` turns were timing-sensitive: on a loaded suite the second
     * timer could fire between FileReader's setImmediate stages, leaving the
     * paste uncommitted (observed as an intermittent full-suite failure once
     * another test file changed worker scheduling). Four bounded macrotask
     * turns guarantee the whole chain lands without any wall-clock sleeps.
     */
    async function flushAsync(): Promise<void> {
        await act(async () => {
            for (let turn = 0; turn < 4; turn += 1) {
                await new Promise<void>((resolve) => setTimeout(resolve, 0));
            }
        });
    }

    it('renders one accessible icon-only asset button and no text paste/img or file picker', () => {
        render(
            <Harness
                classType="UniversalDataToImage"
                widgetIndex={0}
                initial=""
                spy={vi.fn()}
                historyBaseUrl={BASE}
                testId="w"
            />
        );

        const trigger = container.querySelector<HTMLButtonElement>('[data-testid="w-asset"]')!;
        expect(trigger).not.toBeNull();
        expect(trigger.textContent).toBe('');
        expect(trigger.getAttribute('aria-label')).toBe('Choose image asset');
        expect(trigger.getAttribute('title')).toBe(
            'Choose a gallery image asset — its bytes are copied into this field as a data URI'
        );
        const glyph = trigger.querySelector('svg[data-icon="image"]')!;
        expect(glyph).not.toBeNull();
        expect(glyph.getAttribute('aria-hidden')).toBe('true');
        expect(glyph.getAttribute('focusable')).toBe('false');

        // Obsolete explicit actions/file input are gone.
        const buttonTexts = Array.from(container.querySelectorAll('button')).map(
            (button) => button.textContent
        );
        expect(buttonTexts).not.toContain('paste');
        expect(buttonTexts).not.toContain('img');
        expect(container.querySelector('input[type="file"]')).toBeNull();

        // The CopyableTextarea corner text-paste control remains intact on the
        // empty field (paste glyph, same accessible name).
        const copyCorner = container.querySelector<HTMLButtonElement>('[data-testid="w-copy"]')!;
        expect(copyCorner.getAttribute('aria-label')).toBe('Paste text');
        expect(copyCorner.querySelector('svg[data-icon="paste"]')).not.toBeNull();

        // Raw base64 mode exposes the same icon-only trigger, no file input.
        render(
            <Harness
                key="raw"
                classType="UniversalDataToImage"
                widgetIndex={0}
                initial="data:image/png;base64,QUJD"
                spy={vi.fn()}
                historyBaseUrl={BASE}
                testId="raw"
            />
        );
        const rawButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
            (button) => button.textContent === 'raw'
        )!;
        act(() => rawButton.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        expect(container.querySelector('[data-testid="raw-asset"]')).not.toBeNull();
        expect(container.querySelector('input[type="file"]')).toBeNull();

        // Non-Data-URI string widgets keep no asset action.
        const { node, widget } = makeNode('TotallyUnknownNode', '', 0);
        render(<WidgetValueEditor node={node} widget={widget} updateNodeWidget={() => undefined} />);
        expect(container.querySelector('[aria-label="Choose image asset"]')).toBeNull();
        expect(container.querySelector('input[type="file"]')).toBeNull();
    });

    it('copies the selected asset bytes into the widget as an exact full data URI, never the asset URL', async () => {
        listMock.mockResolvedValueOnce({
            results: [listedImage],
            total: 1,
            limit: 100,
            offset: 0
        });
        const fetchMock = vi.fn(async (_input: RequestInfo | URL) => new Response('ABC', { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        const spy = vi.fn();
        render(
            <Harness
                classType="UniversalDataToImage"
                widgetIndex={0}
                initial=""
                spy={spy}
                historyBaseUrl={BASE}
                testId="w"
            />
        );

        const trigger = container.querySelector<HTMLButtonElement>('[data-testid="w-asset"]')!;
        act(() => trigger.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        await flushAsync();

        expect(listMock.mock.calls).toEqual([[BASE, { type: 'image' }]]);
        expect(container.querySelector('[data-testid="w-asset-picker-dialog"]')).not.toBeNull();
        const pickCard = container.querySelector<HTMLElement>(
            '[data-testid="w-asset-picker-card-wf-1:gen-1:0"]'
        )!;
        expect(pickCard).not.toBeNull();
        act(() => pickCard.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        await flushAsync();

        const expectedMediaUrl = generationResultUrl(BASE, 'wf-1', 'gen-1', 0);
        expect(fetchMock.mock.calls).toEqual([[expectedMediaUrl]]);
        expect(fetchMock.mock.calls[0][0]).not.toBe('/v1/comfy/root-relative-image.png');
        expect(spy.mock.calls).toEqual([['7', 0, 'data:image/png;base64,QUJD']]);
        expect(container.querySelector('[data-testid="w-asset-picker-dialog"]')).toBeNull();
        // Compact base64 summary shows the short data URI verbatim; no asset
        // route/URL was committed anywhere.
        expect(container.querySelector('[data-testid="w-datauri"]')?.textContent).toBe(
            'data:image/png;base64,QUJD'
        );
        expect(container.textContent).not.toContain('/v1/comfy/root-relative-image.png');
    });

    it('leaves the old field value intact and shows an actionable error on fetch failure', async () => {
        listMock.mockResolvedValueOnce({
            results: [listedImage],
            total: 1,
            limit: 100,
            offset: 0
        });
        vi.stubGlobal('fetch', vi.fn(async () => new Response('missing', { status: 404 })));
        const spy = vi.fn();
        render(
            <Harness
                classType="UniversalDataToImage"
                widgetIndex={0}
                initial="https://old.example/image.png"
                spy={spy}
                historyBaseUrl={BASE}
                testId="w"
            />
        );

        act(() =>
            container
                .querySelector<HTMLButtonElement>('[data-testid="w-asset"]')!
                .dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );
        await flushAsync();
        act(() =>
            container
                .querySelector<HTMLElement>('[data-testid="w-asset-picker-card-wf-1:gen-1:0"]')!
                .dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );
        await flushAsync();

        expect(spy).not.toHaveBeenCalled();
        expect(container.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe(
            'https://old.example/image.png'
        );
        expect(container.querySelector('[data-testid="w-asset-picker-dialog"]')).not.toBeNull();
        expect(
            container.querySelector('[data-testid="w-asset-picker-copy-error"]')?.textContent
        ).toBe(
            'Failed to copy asset: Failed to fetch media bytes (HTTP 404). The field was not changed; try again or choose another asset.'
        );
    });

    it('leaves the old field value intact and shows an actionable error on encoding failure', async () => {
        listMock.mockResolvedValueOnce({
            results: [listedImage],
            total: 1,
            limit: 100,
            offset: 0
        });
        vi.stubGlobal('fetch', vi.fn(async () => new Response('ABC', { status: 200 })));
        const btoaSpy = vi.spyOn(globalThis, 'btoa').mockImplementation(() => {
            throw new Error('encode failed');
        });
        const spy = vi.fn();
        render(
            <Harness
                classType="UniversalDataToImage"
                widgetIndex={0}
                initial="data:image/png;base64,T0xE"
                spy={spy}
                historyBaseUrl={BASE}
                testId="w"
            />
        );

        // Compact base64 view: open raw mode where the asset trigger lives.
        const rawButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
            (button) => button.textContent === 'raw'
        )!;
        act(() => rawButton.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        act(() =>
            container
                .querySelector<HTMLButtonElement>('[data-testid="w-asset"]')!
                .dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );
        await flushAsync();
        act(() =>
            container
                .querySelector<HTMLElement>('[data-testid="w-asset-picker-card-wf-1:gen-1:0"]')!
                .dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );
        await flushAsync();

        expect(btoaSpy).toHaveBeenCalled();
        expect(spy).not.toHaveBeenCalled();
        // Old inline payload stays intact in raw mode.
        expect(container.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe(
            'data:image/png;base64,T0xE'
        );
        expect(container.querySelector('[data-testid="w-asset-picker-dialog"]')).not.toBeNull();
        expect(
            container.querySelector('[data-testid="w-asset-picker-copy-error"]')?.textContent
        ).toBe(
            'Failed to copy asset: encode failed. The field was not changed; try again or choose another asset.'
        );
        btoaSpy.mockRestore();
    });

    it('pastes an image exposed only through clipboardData.files (mobile/WebKit shape)', async () => {
        const spy = vi.fn();
        render(<Harness classType="UniversalDataToImage" widgetIndex={0} initial="" spy={spy} />);

        const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
        // Some mobile/WebKit clipboard payloads expose no `items` at all.
        const event = firePaste(textarea, {
            files: [new File(['ABC'], 'clipboard.png', { type: 'image/png' })]
        });

        expect(event.defaultPrevented).toBe(true);
        await flushAsync();
        expect(spy).toHaveBeenCalledWith('7', 0, 'data:image/png;base64,QUJD');
    });

    it('pastes a desktop clipboard image carried by clipboardData.items', async () => {
        const spy = vi.fn();
        render(<Harness classType="UniversalDataToImage" widgetIndex={0} initial="" spy={spy} />);

        const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
        firePaste(textarea, {
            items: [
                {
                    kind: 'file',
                    type: 'image/png',
                    getAsFile: () => new File(['ABC'], 'clipboard.png', { type: 'image/png' })
                }
            ],
            files: []
        });

        await flushAsync();
        expect(spy).toHaveBeenCalledWith('7', 0, 'data:image/png;base64,QUJD');
    });

    it('does not swallow a paste when an image-typed item yields no file', () => {
        render(<Harness classType="UniversalDataToImage" widgetIndex={0} initial="" spy={() => undefined} />);

        const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
        const event = firePaste(textarea, {
            items: [{ kind: 'file', type: 'image/png', getAsFile: () => null }],
            files: []
        });

        // A string flavour or an unreadable mobile keyboard entry must fall
        // through to the browser's normal text paste instead of being eaten.
        expect(event.defaultPrevented).toBe(false);
        expect(container.querySelector('textarea')).toBe(textarea);
    });
});

// ── widgetLabel — Power Lora Loader labels ────────────────────────────────

describe('widgetLabel — Power Lora Loader (rgthree)', () => {
    it('labels each widget slot by its role, numbering lora entries only', async () => {
        const { widgetLabel } = await import('./components/utils');
        const widgets = [
            { value: {}, index: 0 },
            { value: { type: 'PowerLoraLoaderHeaderWidget' }, index: 1 },
            { value: { on: false, lora: 'a.safetensors', strength: 1, strengthTwo: null }, index: 2 },
            { value: { on: true, lora: 'b.safetensors', strength: 0.7, strengthTwo: null }, index: 3 },
            { value: { on: true, lora: 'c.safetensors', strength: 1, strengthTwo: null }, index: 4 },
            { value: {}, index: 5 },
            { value: '', index: 6 }
        ];
        const node = { id: '7', classType: 'Power Lora Loader (rgthree)', widgets } as unknown as UINode;

        expect(widgetLabel(node, widgets[0] as UIWidget)).toBe('—');
        expect(widgetLabel(node, widgets[1] as UIWidget)).toBe('Toggle All');
        expect(widgetLabel(node, widgets[2] as UIWidget)).toBe('LoRA 1');
        expect(widgetLabel(node, widgets[3] as UIWidget)).toBe('LoRA 2');
        expect(widgetLabel(node, widgets[4] as UIWidget)).toBe('LoRA 3');
        expect(widgetLabel(node, widgets[5] as UIWidget)).toBe('—');
        expect(widgetLabel(node, widgets[6] as UIWidget)).toBe('➕ Add Lora');
    });

    it('falls back to #N for unregistered node types', async () => {
        const { widgetLabel } = await import('./components/utils');
        const widget = { value: 'x', index: 3 } as UIWidget;
        const node = { id: '7', classType: 'TotallyUnknownNode', widgets: [widget] } as unknown as UINode;
        expect(widgetLabel(node, widget)).toBe('#4');
    });
});

// ── Model text generation action (R1/R2/R3/R5) ──────────────────────────────
//
// Every eligible workflow text widget (JSON tab, PROMPT tab and recursively
// nested subgraph cards all render through WidgetValueEditor) gets the explicit
// "Generate text" action. It must NOT appear on controls whose value the model
// cannot replace: numbers, booleans, fixed dropdowns, dynamic COMBO name
// pickers, structured objects, the Data URI field and base64 payloads.

describe('WidgetValueEditor — model generation eligibility', () => {
    const renderWidget = (classType: string, value: unknown, index = 0) => {
        const { node, widget } = makeNode(classType, value, index);
        render(
            <WidgetValueEditor
                node={node}
                widget={widget}
                updateNodeWidget={() => undefined}
                testId="w"
            />
        );
    };

    const generateAction = () =>
        container.querySelector<HTMLButtonElement>('[aria-label^="Generate text"]');

    it('adds the action to STRING widgets and unregistered free-text widgets', () => {
        renderWidget('RemoteImageLoader', '', 0); // url: STRING
        expect(generateAction()).not.toBeNull();
        expect(container.querySelector('[data-testid="w-generate"]')).not.toBeNull();

        renderWidget('TotallyUnknownNode', 'anything', 0);
        expect(generateAction()).not.toBeNull();
    });

    it('keeps a registered STRING field eligible when its legacy value is not a string', () => {
        // RemoteImageLoader widget 0 is a declared STRING ("URL"); a stale
        // workflow may still hold a number there. The editor renders the safe
        // displayValue conversion and the generation action stays available.
        renderWidget('RemoteImageLoader', 30, 0);
        const action = generateAction()!;
        expect(action).not.toBeNull();
        expect(action.getAttribute('aria-label')).toBe('Generate text for URL');
        expect(container.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('30');

        // A non-string value on an UNREGISTERED node still has no declared type
        // to justify coercion, so it remains ineligible.
        renderWidget('TotallyUnknownNode', 30, 0);
        expect(generateAction()).toBeNull();
    });

    it('omits the action from fixed COMBO, number, boolean, object and dynamic COMBO controls', () => {
        renderWidget('ResolutionSelector', '1:1 (Square)', 0); // fixed COMBO
        expect(generateAction()).toBeNull();

        renderWidget('RemoteImageLoader', 30, 1); // INT
        expect(generateAction()).toBeNull();

        renderWidget('KSampler', 0.5, 6); // FLOAT slider
        expect(generateAction()).toBeNull();

        renderWidget('PrimitiveBoolean', false, 0); // BOOLEAN
        expect(generateAction()).toBeNull();

        renderWidget(
            'Power Lora Loader (rgthree)',
            { on: true, lora: 'a.safetensors', strength: 1, strengthTwo: null },
            2
        ); // structured object entry
        expect(generateAction()).toBeNull();

        renderWidget('LoadImage', 'example.png', 0); // runtime-populated COMBO
        expect(generateAction()).toBeNull();
    });

    it('omits the action from Data URI values and base64 payloads', () => {
        renderWidget('UniversalDataToImage', 'https://example.com/cat.png', 0);
        expect(generateAction()).toBeNull();

        renderWidget('TotallyUnknownNode', 'data:image/png;base64,QUJD', 0);
        expect(generateAction()).toBeNull();

        // An unregistered widget whose INFERRED name is the Data URI payload
        // field is still excluded even for a non-base64 URL value.
        const inferredWidget: UIWidget = {
            value: 'https://example.com/cat.png',
            index: 0,
            inferredName: 'data_uri'
        };
        const inferredNode = {
            id: '8',
            classType: 'TotallyUnknownNode',
            widgets: [inferredWidget]
        } as unknown as UINode;
        render(
            <WidgetValueEditor
                node={inferredNode}
                widget={inferredWidget}
                updateNodeWidget={() => undefined}
            />
        );
        expect(generateAction()).toBeNull();
    });

    it('renders the action inside recursively nested subgraph node cards and accepts into the inner widget', async () => {
        localStorage.clear();
        const { SubgraphNodeCard } = await import('./components');
        const innerWidget: UIWidget = { value: 'inner prompt', index: 0 };
        const deepWidget: UIWidget = { value: 3, index: 1 };
        const deepNode = {
            id: '30',
            classType: 'RemoteImageLoader',
            widgets: [deepWidget],
            connections: [],
            outputs: [],
            properties: {},
            mode: 0
        } as unknown as UINode;
        const innerNode = {
            id: '20',
            classType: 'TotallyUnknownNode',
            widgets: [innerWidget],
            connections: [],
            outputs: [],
            properties: {},
            mode: 0,
            subgraphNodes: [deepNode]
        } as unknown as UINode;
        const outerNode = {
            id: '10',
            classType: 'SubgraphNode',
            widgets: [],
            connections: [],
            outputs: [],
            properties: {},
            mode: 0,
            subgraphDef: {},
            subgraphNodes: [innerNode]
        } as unknown as UINode;

        // Routed fetch mock: conversations → one chat, models → an empty
        // catalog, sample → the generated reply. No real network.
        vi.stubGlobal(
            'fetch',
            vi.fn(async (input: RequestInfo | URL) => {
                const url = String(input);
                const json = (body: unknown) =>
                    new Response(JSON.stringify(body), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' }
                    });
                if (url.endsWith('/sample/stream')) {
                    return sseResponse({ type: 'done', message: { content: 'nested reply' } });
                }
                if (url.endsWith('/health')) {
                    return json({
                        ok: true,
                        service: 'noobscript-chat-assistant',
                        api_version: 'v1',
                        api_root: '/v1/chat-assistant',
                        port: 5182,
                        epoch: 'widget-editor-epoch'
                    });
                }
                if (url.endsWith('/models')) {
                    return json({ models: [], observed_at: 1 });
                }
                if (url.includes('/conversations?')) {
                    return json({
                        items: [{ id: 's1', title: 'Chat one', updated_at: 1 }],
                        next_cursor: null
                    });
                }
                throw new Error(`unexpected fetch: ${url}`);
            })
        );

        const flushAsync = async () => {
            await act(async () => {
                for (let index = 0; index < 10; index += 1) await Promise.resolve();
            });
        };
        const updateNodeWidget = vi.fn();

        render(
            <SubgraphNodeCard
                node={outerNode}
                updateNodeWidget={updateNodeWidget}
                toggleNodeBypass={() => undefined}
                promptFields={new Set()}
                togglePromptField={() => undefined}
            />
        );

        // Exactly one eligible free-text field exists in the nested tree (the
        // deep INT field has no action).
        const actions = container.querySelectorAll<HTMLButtonElement>(
            '[aria-label^="Generate text"]'
        );
        expect(actions).toHaveLength(1);

        act(() => actions[0].dispatchEvent(new MouseEvent('click', { bubbles: true })));
        await flushAsync();

        // The dialog is seeded with the INNER field's value.
        expect(
            container.querySelector<HTMLTextAreaElement>('[data-testid="generate-text-content-0"]')!
                .value
        ).toBe('inner prompt');

        const search = container.querySelector<HTMLInputElement>(
            '[data-testid="generate-text-session-search"]'
        )!;
        act(() => search.focus());
        const option = container.querySelector('[role="option"]')!;
        act(() => option.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        await flushAsync();
        act(() =>
            container
                .querySelector('[data-testid="generate-text-generate"]')!
                .dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );
        await flushAsync();

        // Generate now closes the dialog and streams into the field owned by
        // the recursively nested node/widget.
        expect(container.querySelector('[role="dialog"]')).toBeNull();
        expect(updateNodeWidget).toHaveBeenCalledWith('20', 0, 'nested reply');

        vi.unstubAllGlobals();
        localStorage.clear();
    });
});

describe('WidgetValueEditor — chat revisions', () => {
    const jsonResponse = (body: unknown, status = 200): Response =>
        new Response(JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' }
        });

    const flushAsync = async () => {
        await act(async () => {
            for (let index = 0; index < 10; index += 1) await Promise.resolve();
        });
    };

    it('lazily lists nonblank assistant revisions and choosing one writes it into the widget', async () => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('/chat/')) {
                return jsonResponse({
                    chatboxKey: '7:0',
                    messages: [
                        { role: 'assistant', content: 'Revision zero' },
                        { role: 'user', content: 'user note' },
                        { role: 'assistant', content: '   ' },
                        { role: 'assistant', content: 'Revision one' }
                    ],
                    updatedDate: 'saved'
                });
            }
            throw new Error(`unexpected fetch: ${url}`);
        });
        vi.stubGlobal('fetch', fetchMock);

        const spy = vi.fn();
        render(
            <Harness
                classType="TotallyUnknownNode"
                widgetIndex={0}
                initial="current"
                spy={spy}
                workflowId="wf-1"
            />
        );

        // Nothing is fetched until the field is actually interacted with.
        expect(container.querySelector('select')).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();

        act(() => container.querySelector<HTMLTextAreaElement>('textarea')!.focus());
        await flushAsync();

        // One GET for this chatbox, with the key as a single encoded segment.
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(String(fetchMock.mock.calls[0][0])).toBe(
            'http://localhost:9000/v1/comfy/workflows/wf-1/chat/7%3A0'
        );

        // Only nonblank ASSISTANT messages become revisions, oldest → newest.
        const select = container.querySelector<HTMLSelectElement>('select')!;
        expect(select).not.toBeNull();
        expect(select.getAttribute('aria-label')).toBe('Assistant revisions for this field');
        expect([...select.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
            'Revisions',
            'Revision 1',
            'Revision 2'
        ]);
        expect(select.value).toBe('');

        // Selecting a revision writes its exact content through the widget path.
        fireSelect(select, '1');
        expect(spy).toHaveBeenLastCalledWith('7', 0, 'Revision one');
        // The control snaps back so re-choosing the same revision fires again.
        expect(select.value).toBe('');

        // A second interaction must not refetch (the one-shot lazy read).
        act(() => container.querySelector<HTMLTextAreaElement>('textarea')!.focus());
        await flushAsync();
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('ignores the placeholder option and out-of-range indices without writing', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () =>
                jsonResponse({
                    chatboxKey: '7:0',
                    messages: [{ role: 'assistant', content: 'Only revision' }],
                    updatedDate: 'saved'
                })
            )
        );

        const spy = vi.fn();
        render(
            <Harness
                classType="TotallyUnknownNode"
                widgetIndex={0}
                initial="current"
                spy={spy}
                workflowId="wf-1"
            />
        );

        act(() => container.querySelector<HTMLTextAreaElement>('textarea')!.focus());
        await flushAsync();

        const select = container.querySelector<HTMLSelectElement>('select')!;
        expect(select).not.toBeNull();

        // The empty placeholder must never resolve to revision 0.
        fireSelect(select, '');
        expect(spy).not.toHaveBeenCalled();

        // Out-of-range values are ignored too (a synthetic/injected change).
        fireSelect(select, '9');
        fireSelect(select, '-1');
        fireSelect(select, 'abc');
        expect(spy).not.toHaveBeenCalled();

        // The real option still writes exactly its content.
        fireSelect(select, '0');
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith('7', 0, 'Only revision');

        vi.unstubAllGlobals();
    });

    it('shows no selector when the history read fails or has no nonblank assistant blocks', async () => {
        const fetchMock = vi.fn(async () => jsonResponse({ error: 'history down' }, 503));
        vi.stubGlobal('fetch', fetchMock);

        const spy = vi.fn();
        render(
            <Harness
                classType="TotallyUnknownNode"
                widgetIndex={0}
                initial="current"
                spy={spy}
                workflowId="wf-1"
            />
        );

        act(() => container.querySelector<HTMLTextAreaElement>('textarea')!.focus());
        await flushAsync();

        // The field keeps working; a failed history read only hides the selector.
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(container.querySelector('select')).toBeNull();
        expect(container.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('current');
    });
});

describe('WidgetValueEditor — model generation choose/history', () => {
    const jsonResponse = (body: unknown): Response =>
        new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
        });

    const page = (items: unknown[]): Response =>
        jsonResponse({ items, limit: 100, next_cursor: null, observed_at: 1, revision: 1 });

    // The per-chatbox history the mock server stores between dialog opens.
    let savedHistory: Array<{ role: 'assistant' | 'user'; content: string }> = [];

    // Routed fetch mock: no real network, deterministic replies. The history
    // route mirrors the fixed contract (GET reads, PUT replaces) so reopening
    // can be asserted end-to-end.
    const stubChatFetch = () =>
        vi.stubGlobal(
            'fetch',
            vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = String(input);
                const request = init ?? {};
                if (url.includes('/chat/')) {
                    if (request.method === 'PUT') {
                        savedHistory = (
                            JSON.parse(String(request.body)) as {
                                messages: Array<{ role: 'assistant' | 'user'; content: string }>;
                            }
                        ).messages;
                        return jsonResponse({
                            chatboxKey: '7:0',
                            messages: savedHistory,
                            updatedDate: 'saved'
                        });
                    }
                    return jsonResponse({
                        chatboxKey: '7:0',
                        messages: savedHistory,
                        updatedDate: savedHistory.length > 0 ? 'saved' : null
                    });
                }
                if (url.endsWith('/sample')) {
                    return jsonResponse({ message: { content: 'generated reply' } });
                }
                if (url.endsWith('/health')) {
                    return jsonResponse({
                        ok: true,
                        service: 'noobscript-chat-assistant',
                        api_version: 'v1',
                        api_root: '/v1/chat-assistant',
                        port: 5182,
                        epoch: 'widget-editor-epoch'
                    });
                }
                if (url.endsWith('/models')) {
                    return jsonResponse({ models: [], observed_at: 1 });
                }
                if (url.includes('/conversations?')) {
                    return page([{ id: 's1', title: 'Chat one', updated_at: 1 }]);
                }
                throw new Error(`unexpected fetch: ${url}`);
            })
        );

    const flushAsync = async () => {
        await act(async () => {
            for (let index = 0; index < 10; index += 1) await Promise.resolve();
        });
    };

    const click = (element: Element | null) => {
        expect(element).not.toBeNull();
        act(() => element!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    };

    const dialogContents = () =>
        [
            ...container.querySelectorAll<HTMLTextAreaElement>('[data-testid^="generate-text-content-"]')
        ].map((element) => element.value);

    it('chooses a block, persists the chatbox history and restores it on reopen', async () => {
        localStorage.clear();
        savedHistory = [];
        stubChatFetch();
        const spy = vi.fn();
        render(
            <Harness
                classType="TotallyUnknownNode"
                widgetIndex={0}
                initial="seed text"
                spy={spy}
                workflowId="wf-1"
            />
        );

        click(container.querySelector('[aria-label^="Generate text"]'));
        await flushAsync();

        // Dialog seeded with the field's current value in the FIRST of two
        // assistant blocks (the second is empty for typing).
        expect(container.querySelector('[role="dialog"]')).not.toBeNull();
        expect(dialogContents()).toEqual(['seed text', '']);

        // Type the block that will be chosen. Choosing is independent of the
        // Generate handoff: the dialog's queue is persisted either way.
        const message = container.querySelector<HTMLTextAreaElement>(
            '[data-testid="generate-text-content-1"]'
        )!;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        setter.call(message, 'chosen block');
        act(() => message.dispatchEvent(new Event('input', { bubbles: true })));
        click(container.querySelector('[data-testid="generate-text-choose-1"]'));
        await flushAsync();

        // The per-block "→" writes exactly that block into the SAME node +
        // widget and closes the dialog (no workflow save is triggered here).
        expect(spy).toHaveBeenLastCalledWith('7', 0, 'chosen block');
        expect(container.querySelector('[role="dialog"]')).toBeNull();
        expect(container.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe(
            'chosen block'
        );
        expect(savedHistory).toEqual([
            { role: 'assistant', content: 'seed text' },
            { role: 'assistant', content: 'chosen block' }
        ]);

        // Closing (choose or plain close) also refetches the front field's
        // revisions: both nonblank assistant blocks are selectable (the blank
        // typing block is filtered).
        expect(
            [...container.querySelectorAll<HTMLOptionElement>('select option')].map(
                (option) => option.textContent
            )
        ).toEqual(['Revisions', 'Revision 1', 'Revision 2']);

        // Reopening RESTORES the saved history verbatim instead of resetting the
        // queue to the current widget value.
        click(container.querySelector('[aria-label^="Generate text"]'));
        await flushAsync();
        expect(dialogContents()).toEqual(['seed text', 'chosen block']);

        // Close never writes the widget, even after local dialog edits; it DOES
        // flush the history save.
        const reopened = container.querySelector<HTMLTextAreaElement>(
            '[data-testid="generate-text-content-0"]'
        )!;
        setter.call(reopened, 'edited but not accepted');
        act(() => reopened.dispatchEvent(new Event('input', { bubbles: true })));
        click(container.querySelector('[aria-label="Close text generation dialog"]'));
        await flushAsync();

        expect(container.querySelector('[role="dialog"]')).toBeNull();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(container.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe(
            'chosen block'
        );
        expect(savedHistory[0]).toEqual({ role: 'assistant', content: 'edited but not accepted' });

        // The third open proves the close-flushed edit survived too.
        click(container.querySelector('[aria-label^="Generate text"]'));
        await flushAsync();
        expect(dialogContents()).toEqual(['edited but not accepted', 'chosen block']);

        vi.unstubAllGlobals();
        localStorage.clear();
    });

    it('refetches revisions when the dialog closes WITHOUT choosing a block', async () => {
        localStorage.clear();
        savedHistory = [];
        stubChatFetch();
        const spy = vi.fn();
        render(
            <Harness
                classType="TotallyUnknownNode"
                widgetIndex={0}
                initial="seed text"
                spy={spy}
                workflowId="wf-1"
            />
        );

        // First field interaction consumes the one-shot lazy read while the
        // history is empty: no selector is rendered and no further lazy read is
        // allowed for the rest of the session.
        act(() =>
            container
                .querySelector<HTMLTextAreaElement>('textarea')!
                .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
        );
        await flushAsync();
        expect(container.querySelector('select')).toBeNull();

        // Type a revision, then CLOSE without choosing any block.
        click(container.querySelector('[aria-label^="Generate text"]'));
        await flushAsync();
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        const message = container.querySelector<HTMLTextAreaElement>(
            '[data-testid="generate-text-content-1"]'
        )!;
        setter.call(message, 'typed revision');
        act(() => message.dispatchEvent(new Event('input', { bubbles: true })));

        click(container.querySelector('[aria-label="Close text generation dialog"]'));
        await flushAsync();

        // Close flushed the PUT (and awaited it), then the parent's forced
        // refetch listed the saved assistant revisions. The widget value itself
        // was not written.
        expect(container.querySelector('[role="dialog"]')).toBeNull();
        expect(spy).not.toHaveBeenCalled();
        expect(container.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('seed text');
        expect(
            [...container.querySelectorAll<HTMLOptionElement>('select option')].map(
                (option) => option.textContent
            )
        ).toEqual(['Revisions', 'Revision 1', 'Revision 2']);

        vi.unstubAllGlobals();
        localStorage.clear();
    });

    it('awaits the flushed PUT before invoking the parent, so its refetch sees the save', async () => {
        localStorage.clear();
        savedHistory = [];
        let releasePut: ((response: Response) => void) | null = null;
        let pendingPutMessages: Array<{ role: 'assistant' | 'user'; content: string }> = [];
        const requestLog: string[] = [];

        vi.stubGlobal(
            'fetch',
            vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = String(input);
                const request = init ?? {};
                if (url.includes('/chat/')) {
                    if (request.method === 'PUT') {
                        requestLog.push('PUT');
                        pendingPutMessages = (
                            JSON.parse(String(request.body)) as {
                                messages: Array<{ role: 'assistant' | 'user'; content: string }>;
                            }
                        ).messages;
                        return new Promise<Response>((resolve) => {
                            releasePut = resolve;
                        });
                    }
                    requestLog.push('GET');
                    return jsonResponse({
                        chatboxKey: '7:0',
                        messages: savedHistory,
                        updatedDate: savedHistory.length > 0 ? 'saved' : null
                    });
                }
                if (url.endsWith('/health')) {
                    return jsonResponse({
                        ok: true,
                        service: 'noobscript-chat-assistant',
                        api_version: 'v1',
                        api_root: '/v1/chat-assistant',
                        port: 5182,
                        epoch: 'widget-editor-epoch'
                    });
                }
                if (url.endsWith('/models')) {
                    return jsonResponse({ models: [], observed_at: 1 });
                }
                if (url.includes('/conversations?')) {
                    return page([{ id: 's1', title: 'Chat one', updated_at: 1 }]);
                }
                throw new Error(`unexpected fetch: ${url}`);
            })
        );

        const spy = vi.fn();
        render(
            <Harness
                classType="TotallyUnknownNode"
                widgetIndex={0}
                initial="seed text"
                spy={spy}
                workflowId="wf-1"
            />
        );

        click(container.querySelector('[aria-label^="Generate text"]'));
        await flushAsync();
        // Only the dialog's initial history GET has happened.
        expect(requestLog).toEqual(['GET']);

        // Edit the seeded block and choose it; the flush PUT is deferred.
        const message = container.querySelector<HTMLTextAreaElement>(
            '[data-testid="generate-text-content-0"]'
        )!;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        setter.call(message, 'edited seed');
        act(() => message.dispatchEvent(new Event('input', { bubbles: true })));
        click(container.querySelector('[data-testid="generate-text-choose-0"]'));
        await flushAsync();

        // The parent has NOT been invoked and no revision refetch has run while
        // the PUT is still pending.
        expect(spy).not.toHaveBeenCalled();
        expect(container.querySelector('[role="dialog"]')).not.toBeNull();
        expect(requestLog).toEqual(['GET', 'PUT']);

        // Resolving the PUT lets the awaited flush finish: then (and only then)
        // the parent writes the widget, closes and refetches revisions.
        act(() =>
            releasePut!(
                jsonResponse({
                    chatboxKey: '7:0',
                    messages: pendingPutMessages,
                    updatedDate: 'saved'
                })
            )
        );
        savedHistory = pendingPutMessages;
        await flushAsync();

        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith('7', 0, 'edited seed');
        expect(container.querySelector('[role="dialog"]')).toBeNull();
        expect(requestLog).toEqual(['GET', 'PUT', 'GET']);
        expect(
            [...container.querySelectorAll<HTMLOptionElement>('select option')].map(
                (option) => option.textContent
            )
        ).toEqual(['Revisions', 'Revision 1']);

        vi.unstubAllGlobals();
        localStorage.clear();
    });
});

describe('WidgetValueEditor — Generate into the field (R10)', () => {
    const jsonResponse = (body: unknown, status = 200): Response =>
        new Response(JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' }
        });

    const page = (items: unknown[]): Response =>
        jsonResponse({ items, limit: 100, next_cursor: null, observed_at: 1, revision: 1 });

    // The per-chatbox history the mock server stores between requests.
    let savedHistory: Array<{ role: 'assistant' | 'user'; content: string }> = [];

    // Route every dialog/stream request: the streaming sample route answers
    // with the supplied SSE response, the history route mirrors GET/PUT.
    const stubFieldFetch = (stream: Response) =>
        vi.stubGlobal(
            'fetch',
            vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = String(input);
                const request = init ?? {};
                if (url.includes('/chat/')) {
                    if (request.method === 'PUT') {
                        savedHistory = (
                            JSON.parse(String(request.body)) as {
                                messages: Array<{ role: 'assistant' | 'user'; content: string }>;
                            }
                        ).messages;
                        return jsonResponse({
                            chatboxKey: '7:0',
                            messages: savedHistory,
                            updatedDate: 'saved'
                        });
                    }
                    return jsonResponse({
                        chatboxKey: '7:0',
                        messages: savedHistory,
                        updatedDate: savedHistory.length > 0 ? 'saved' : null
                    });
                }
                if (url.endsWith('/sample/stream')) return stream;
                if (url.endsWith('/health')) {
                    return jsonResponse({
                        ok: true,
                        service: 'noobscript-chat-assistant',
                        api_version: 'v1',
                        api_root: '/v1/chat-assistant',
                        port: 5182,
                        epoch: 'field-stream-epoch'
                    });
                }
                if (url.endsWith('/models')) return jsonResponse({ models: [], observed_at: 1 });
                if (url.includes('/conversations?')) {
                    return page([{ id: 's1', title: 'Chat one', updated_at: 1 }]);
                }
                throw new Error(`unexpected fetch: ${url}`);
            })
        );

    const flushAsync = async () => {
        await act(async () => {
            for (let index = 0; index < 12; index += 1) await Promise.resolve();
        });
    };

    const click = (element: Element | null) => {
        expect(element).not.toBeNull();
        act(() => element!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    };

    const fieldText = () =>
        container.querySelector<HTMLTextAreaElement>('textarea')!.value;

    /** Open the dialog, select the only conversation, and start Generate. */
    const startHandoff = async () => {
        click(container.querySelector('[aria-label^="Generate text"]'));
        await flushAsync();
        const search = container.querySelector<HTMLInputElement>(
            '[data-testid="generate-text-session-search"]'
        )!;
        act(() => search.focus());
        click(container.querySelector('[role="option"]'));
        await flushAsync();
        click(container.querySelector('[data-testid="generate-text-generate"]'));
        await flushAsync();
    };

    it('closes the dialog and streams throttled deltas into the controlled field, then persists the final answer', async () => {
        vi.useFakeTimers();
        localStorage.clear();
        savedHistory = [];
        const live = openSseStream();
        stubFieldFetch(live.response);
        const spy = vi.fn();
        render(
            <Harness
                classType="TotallyUnknownNode"
                widgetIndex={0}
                initial="seed text"
                spy={spy}
                workflowId="wf-1"
            />
        );

        await startHandoff();

        // Generate is a HANDOFF: the dialog is gone before any token arrives and
        // the wand has become the stop control.
        expect(container.querySelector('[role="dialog"]')).toBeNull();
        expect(container.querySelector('[aria-label="Stop generating text"]')).not.toBeNull();
        expect(fieldText()).toBe('seed text');

        // One delta schedules a throttled write; two rapid deltas coalesce into
        // the ACCUMULATED snapshot without a write per chunk.
        live.send({ type: 'delta', delta: 'Stream' });
        await flushAsync();
        expect(fieldText()).toBe('seed text');
        act(() => vi.advanceTimersByTime(FIELD_STREAM_WRITE_INTERVAL_MS));
        await flushAsync();
        expect(fieldText()).toBe('Stream');

        live.send({ type: 'delta', delta: 'ed answer' });
        await flushAsync();
        act(() => vi.advanceTimersByTime(FIELD_STREAM_WRITE_INTERVAL_MS));
        await flushAsync();
        expect(fieldText()).toBe('Streamed answer');

        // `done` content is authoritative and is written outside the throttle.
        live.send({ type: 'done', message: { content: 'Streamed answer.' } });
        await flushAsync();
        expect(fieldText()).toBe('Streamed answer.');

        // The reply was appended to the handed history and persisted, then the
        // field refetched its revisions (the dialog is unmounted by now).
        expect(savedHistory).toEqual([
            { role: 'assistant', content: 'seed text' },
            { role: 'assistant', content: '' },
            { role: 'assistant', content: 'Streamed answer.' }
        ]);
        expect(
            [...container.querySelectorAll<HTMLOptionElement>('select option')].map(
                (option) => option.textContent
            )
        ).toEqual(['Revisions', 'Revision 1', 'Revision 2']);

        // The wand is idle again after the stream settles.
        expect(container.querySelector('[aria-label="Stop generating text"]')).toBeNull();
        expect(container.querySelector('[aria-label^="Generate text"]')).not.toBeNull();
        expect(spy).toHaveBeenLastCalledWith('7', 0, 'Streamed answer.');
    });

    it('the stop control aborts and keeps (and persists) the streamed partial', async () => {
        vi.useFakeTimers();
        localStorage.clear();
        savedHistory = [];
        const live = openSseStream();
        stubFieldFetch(live.response);
        const spy = vi.fn();
        render(
            <Harness
                classType="TotallyUnknownNode"
                widgetIndex={0}
                initial="seed text"
                spy={spy}
                workflowId="wf-1"
            />
        );

        await startHandoff();
        live.send({ type: 'delta', delta: 'Partial answer' });
        await flushAsync();
        act(() => vi.advanceTimersByTime(FIELD_STREAM_WRITE_INTERVAL_MS));
        await flushAsync();
        expect(fieldText()).toBe('Partial answer');

        click(container.querySelector('[aria-label="Stop generating text"]'));
        // A real fetch aborts its body stream; mirror that so the pending read
        // rejects like the browser would.
        act(() => live.error(new DOMException('Aborted', 'AbortError')));
        await flushAsync();

        // The partial text stays visible and is recorded as a revision (the
        // visible field and the selector agree), with no error surface.
        expect(fieldText()).toBe('Partial answer');
        expect(spy).toHaveBeenLastCalledWith('7', 0, 'Partial answer');
        expect(savedHistory).toEqual([
            { role: 'assistant', content: 'seed text' },
            { role: 'assistant', content: '' },
            { role: 'assistant', content: 'Partial answer' }
        ]);
        expect(container.querySelector('[role="alert"]')).toBeNull();
        expect(container.querySelector('[aria-label="Stop generating text"]')).toBeNull();
    });

    it('a failure before the first token leaves the field unchanged and reports inline', async () => {
        vi.useFakeTimers();
        localStorage.clear();
        savedHistory = [];
        stubFieldFetch(jsonResponse({ error: { message: 'generation refused' } }, 500));
        render(
            <Harness
                classType="TotallyUnknownNode"
                widgetIndex={0}
                initial="keep me"
                spy={vi.fn()}
                workflowId="wf-1"
            />
        );

        await startHandoff();

        // No delta ever arrived: the existing field text must not be replaced by
        // an empty partial, and no revision is appended.
        expect(fieldText()).toBe('keep me');
        expect(savedHistory).toEqual([]);
        const status = container.querySelector('[role="alert"]');
        expect(status).not.toBeNull();
        expect(status!.textContent).toBe('generation refused');
        expect(container.querySelector('[aria-label="Stop generating text"]')).toBeNull();
    });

    it('a stream error keeps the partial text and reports it inline without reopening a dialog', async () => {
        vi.useFakeTimers();
        localStorage.clear();
        savedHistory = [];
        const live = openSseStream();
        stubFieldFetch(live.response);
        render(
            <Harness
                classType="TotallyUnknownNode"
                widgetIndex={0}
                initial="seed text"
                spy={vi.fn()}
                workflowId="wf-1"
            />
        );

        await startHandoff();
        live.send({ type: 'delta', delta: 'Half an answer' });
        await flushAsync();
        act(() => vi.advanceTimersByTime(FIELD_STREAM_WRITE_INTERVAL_MS));
        await flushAsync();
        expect(fieldText()).toBe('Half an answer');

        live.send({ type: 'error', error: { message: 'provider exploded' } });
        await flushAsync();

        // The partial is never erased; the failure lives in the small field-level
        // status (no dialog).
        expect(fieldText()).toBe('Half an answer');
        expect(container.querySelector('[role="dialog"]')).toBeNull();
        const status = container.querySelector('[role="alert"]');
        expect(status).not.toBeNull();
        expect(status!.textContent).toBe('provider exploded');
        expect(status!.getAttribute('title')).toBe('provider exploded');
        expect(savedHistory[savedHistory.length - 1]).toEqual({
            role: 'assistant',
            content: 'Half an answer'
        });
    });
});
