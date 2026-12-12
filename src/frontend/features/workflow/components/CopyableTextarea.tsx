// CopyableTextarea — AutoGrowTextarea with the chat-style corner affordances.
//
// The PROMPT and JSON tabs hold long prompt strings in auto-growing text
// boxes; copying one used to require selecting the whole field by hand. This
// wrapper places an icon-only copy button at the field's top-right corner,
// outside the text flow (the textarea reserves right padding for it). A click
// writes the CURRENT controlled value to the clipboard and flips the glyph to
// a check for COPY_FEEDBACK_MS — the same feedback contract as the chat
// package's fenced-code copy control. The buttons are SIBLINGS of the
// textarea, so they never scroll with the field's content or get clipped.
//
// The same copy button becomes a PASTE control when there is nothing to copy:
// an empty field, or a field with a highlighted selection. Pasting reads the
// clipboard text and commits it at the selection (replacing it), or appends it
// when the field is empty.
//
// GENERATION ACTION: fields that qualify for model-assisted generation pass
// `onGenerate`; a wand icon button then sits at the field's BOTTOM-RIGHT
// corner — the copy control keeps the TOP-RIGHT corner, so the two actions
// never share a column. It is icon-only — the accessible name lives on the
// button via `generateLabel`. The textarea's reserved padding accounts for the
// controls; copy-only fields keep the original single-button layout and
// padding. `@rightless/icons` has no wand export, so a small local SVG follows
// the PasteGlyph precedent instead of adding a dependency for one icon.

import React from 'react';
import styled from '@emotion/styled';
import { CheckIcon, CopyIcon } from '@rightless/icons';
import { theme } from '../../../styles';
import { AutoGrowTextarea, type AutoGrowTextareaProps } from './AutoGrowTextarea';

// Clipboard glyph for the paste mode of the shared corner control. Kept local
// (the shared icon package has no paste glyph) and pinned on data-icon so
// tests and styling can identify it.
const PasteGlyph: React.FC = () => (
    <svg
        data-icon="paste"
        width={12}
        height={12}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
    >
        <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
        <rect x="8" y="2" width="8" height="4" rx="1" ry="1" />
    </svg>
);

// Wand glyph for the generation action of the shared corner cluster. Kept
// local (the shared icon package has no wand export) and pinned on data-icon so
// tests and styling can identify it. Geometry follows Lucide's wand-sparkles
// stroke icon (24px viewBox, rendered at 12px like the sibling corner glyphs):
//   - path 1 is ONE long rounded shaft/handle running from the bottom-left to
//     the top-right — the dominant shape, so the icon reads as a wand instead
//     of the old diamond/gem silhouette;
//   - path 2 holds the short shine slash plus three plus-shaped sparkles that
//     surround the shaft (merged into one path to keep the two-path structure).
// The SVG is decorative (the button owns the accessible name).
const WandGlyph: React.FC = () => (
    <svg
        data-icon="wand"
        width={12}
        height={12}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
    >
        <path d="m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72Z" />
        <path d="m14 7 3 3M5 6v4M7 8H3M19 14v4M21 16h-4M10 2v2M11 3H9" />
    </svg>
);

// Stop glyph for the SAME corner control while a field-directed generation is
// streaming: the wand becomes the stop control so a click aborts and keeps the
// text streamed so far. A filled square is the conventional "stop" silhouette
// and needs no text alongside the icon.
const StopGlyph: React.FC = () => (
    <svg
        data-icon="stop"
        width={12}
        height={12}
        viewBox="0 0 24 24"
        fill="currentColor"
        stroke="none"
        aria-hidden="true"
        focusable="false"
    >
        <rect x="6" y="6" width="12" height="12" rx="2" ry="2" />
    </svg>
);

/** How long a successful copy keeps its check glyph before the icon returns. */
export const COPY_FEEDBACK_MS = 1000;

/** Right padding the copy-only corner control reserves so it never covers the value. */
const COPY_RESERVED_RIGHT = 40;

/**
 * Right padding when the wand and copy buttons both exist. They now sit in
 * OPPOSITE corners (copy top-right, wand bottom-right), but the field keeps the
 * wider reserve so neither corner control can ever cover the value.
 */
const GENERATE_RESERVED_RIGHT = 64;

// The shell is the positioned ancestor for the floating action controls. It
// stays a flex child so the wrapper fills the same row slot the bare textarea
// did.
const TextareaShell = styled('div')({
    position: 'relative',
    display: 'flex',
    flex: '1 1 auto',
    minWidth: 0
});

// The copy/paste control owns the TOP-right corner: the classic chat-field
// affordance the field always had.
const CornerTopRight = styled('div')({
    position: 'absolute',
    top: 4,
    // Clears the field's vertical scrollbar track so a capped, scrolling
    // textarea never puts the control on the drag handle.
    right: 14,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center'
});

// The wand generation control owns the BOTTOM-right corner — the requested
// "magic wand at the bottom right" placement. It is a separate positioned
// element, not a shared column, so neither action can shift the other.
const CornerBottomRight = styled('div')({
    position: 'absolute',
    bottom: 6,
    right: 14,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center'
});

// A compact icon control matching the dashboard's ghost buttons. The fixed
// size (shared by the wand and copy buttons) keeps glyph swaps from shifting
// the field's layout.
const CornerButton = styled('button')({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 20,
    height: 18,
    padding: 0,
    borderRadius: theme.radiusSm,
    border: `1px solid ${theme.border}`,
    backgroundColor: theme.surface2,
    color: theme.textDim,
    cursor: 'pointer',
    lineHeight: 1,
    transition: `background-color ${theme.transition}, color ${theme.transition}, border-color ${theme.transition}`,
    '&:hover': {
        color: theme.accent,
        borderColor: theme.accent,
        backgroundColor: theme.accentSoft
    },
    '&:focus-visible': {
        outline: `2px solid ${theme.accentRing}`,
        outlineOffset: 1
    },
    '&:disabled': {
        cursor: 'default',
        opacity: 0.5
    }
});

/**
 * Copy `content` verbatim. Resolves true only when a clipboard route accepted
 * the write; a rejected async API falls through to the hidden-textarea
 * command, and a missing/refused legacy command is a clean false.
 */
async function copyText(content: string): Promise<boolean> {
    try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(content);
            return true;
        }
    } catch {
        // Fall through to the legacy route (non-secure contexts, embedded
        // webviews, or a blocked permission).
    }

    // Non-browser hosts have no fallback to run.
    if (typeof document === 'undefined') return false;

    const scratch = document.createElement('textarea');
    scratch.value = content;
    scratch.style.position = 'fixed';
    scratch.style.opacity = '0';
    document.body.appendChild(scratch);
    try {
        scratch.select();
        return typeof document.execCommand === 'function' && document.execCommand('copy') === true;
    } catch {
        return false;
    } finally {
        document.body.removeChild(scratch);
    }
}

/**
 * Read clipboard text for the paste mode of the corner control. Returns null
 * when the async clipboard API is unavailable or the read is refused; the
 * caller then focuses the field so a keyboard paste can still happen.
 */
async function readClipboardText(): Promise<string | null> {
    try {
        if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function') {
            return await navigator.clipboard.readText();
        }
    } catch {
        // Insecure context, missing permission, or the user dismissed the prompt.
    }
    return null;
}

export type CopyableTextareaProps = AutoGrowTextareaProps & {
    /** Test id for the copy control (the textarea keeps its own data-testid). */
    copyTestId?: string;
    /** Opens the generation dialog; the wand renders only when this is set. */
    onGenerate?: () => void;
    /** Accessible name for the icon-only wand button (the SVG is hidden). */
    generateLabel?: string;
    /** Tooltip for the wand button. */
    generateTitle?: string;
    /** Test id for the wand button. */
    generateTestId?: string;
    /**
     * A field-directed generation is streaming: the corner control keeps its
     * position but shows the stop glyph, and the caller makes `onGenerate` abort
     * instead of opening the dialog.
     */
    generateStreaming?: boolean;
};

export const CopyableTextarea: React.FC<CopyableTextareaProps> = ({
    copyTestId,
    onGenerate,
    generateLabel,
    generateTitle,
    generateTestId,
    generateStreaming = false,
    style,
    value,
    onChange,
    onSelect,
    onKeyUp,
    onMouseUp,
    onClick,
    ...textareaProps
}) => {
    const [copied, setCopied] = React.useState(false);
    const [hasSelection, setHasSelection] = React.useState(false);
    const shellRef = React.useRef<HTMLDivElement | null>(null);
    const pendingSelection = React.useRef<number | null>(null);
    const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    // A repeat click or unmount owns the latest attempt: a late settle from an
    // older one must never paint a check.
    const generation = React.useRef(0);

    const text = String(value ?? '');

    const textareaElement = React.useCallback(
        () => shellRef.current?.querySelector('textarea') ?? null,
        []
    );

    const syncSelection = React.useCallback(() => {
        const element = textareaElement();
        setHasSelection(element !== null && element.selectionStart !== element.selectionEnd);
    }, [textareaElement]);

    // A fresh value can clear a selection without a new select event; keep
    // the corner control's copy/paste identity aligned with the DOM.
    React.useLayoutEffect(() => {
        syncSelection();
    }, [text, syncSelection]);

    // Restore the caret after a paste commit once the controlled parent has
    // re-rendered with the new value.
    React.useLayoutEffect(() => {
        const position = pendingSelection.current;
        if (position === null) return;
        pendingSelection.current = null;
        const element = textareaElement();
        if (element === null) return;
        element.focus();
        element.setSelectionRange(position, position);
    });

    React.useEffect(
        () => () => {
            generation.current += 1;
            if (timer.current !== null) {
                clearTimeout(timer.current);
                timer.current = null;
            }
        },
        []
    );

    const handleCopy = () => {
        const id = ++generation.current;
        if (timer.current !== null) {
            clearTimeout(timer.current);
            timer.current = null;
        }
        setCopied(false);

        void copyText(text).then(
            (success) => {
                if (!success || id !== generation.current) return;
                setCopied(true);
                timer.current = setTimeout(() => {
                    if (id !== generation.current) return;
                    timer.current = null;
                    setCopied(false);
                }, COPY_FEEDBACK_MS);
            },
            () => {
                // The copy helper reports failure as a false result; feedback
                // stays silent rather than claiming a copy that did not happen.
            }
        );
    };

    const handlePaste = () => {
        // Capture the target range synchronously: a clipboard permission
        // prompt can move focus before the async read resolves, and the paste
        // must still land where the user clicked.
        const element = textareaElement();
        const current = element?.value ?? text;
        const start = element?.selectionStart ?? current.length;
        const end = element?.selectionEnd ?? current.length;

        void readClipboardText().then((pasted) => {
            if (pasted === null) {
                element?.focus();
                return;
            }

            pendingSelection.current = start + pasted.length;
            onChange?.({
                target: { value: current.slice(0, start) + pasted + current.slice(end) }
            } as React.ChangeEvent<HTMLTextAreaElement>);
            setHasSelection(false);
        });
    };

    // Decide from the LIVE DOM selection at click time, not only the last
    // rendered state: moving focus to the button must not turn a just-made
    // selection back into a copy action.
    const handleCornerClick = () => {
        const element = textareaElement();
        const selectionActive = element !== null && element.selectionStart !== element.selectionEnd;
        if (text.length === 0 || hasSelection || selectionActive) {
            handlePaste();
            return;
        }
        handleCopy();
    };

    const handleSelect = (event: React.SyntheticEvent<HTMLTextAreaElement>) => {
        const element = event.currentTarget;
        setHasSelection(element.selectionStart !== element.selectionEnd);
        onSelect?.(event);
    };

    const pasteMode = text.length === 0 || hasSelection;

    return (
        <TextareaShell ref={shellRef}>
            <AutoGrowTextarea
                {...textareaProps}
                value={value}
                onChange={onChange}
                onSelect={handleSelect}
                onKeyUp={(event) => {
                    syncSelection();
                    onKeyUp?.(event);
                }}
                onMouseUp={(event) => {
                    syncSelection();
                    onMouseUp?.(event);
                }}
                onClick={(event) => {
                    syncSelection();
                    onClick?.(event);
                }}
                style={{
                    ...style,
                    // Reserve room for BOTH corner buttons only on fields that
                    // actually render the wand; copy-only fields keep the
                    // original single-button padding.
                    paddingRight: onGenerate ? GENERATE_RESERVED_RIGHT : COPY_RESERVED_RIGHT
                }}
            />
            {/* Copy/paste stays at the TOP-right corner. */}
            <CornerTopRight>
                <CornerButton
                    type="button"
                    onClick={handleCornerClick}
                    aria-label={pasteMode ? 'Paste text' : copied ? 'Copied' : 'Copy text'}
                    title={pasteMode ? 'Paste from clipboard' : copied ? 'Copied' : 'Copy text'}
                    data-copied={copied ? 'true' : 'false'}
                    data-paste={pasteMode ? 'true' : 'false'}
                    data-testid={copyTestId}
                >
                    {pasteMode ? <PasteGlyph /> : copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                </CornerButton>
            </CornerTopRight>
            {/* The wand generation action owns the BOTTOM-right corner. While a
                field-directed generation streams it becomes the stop control
                (same position, stop glyph); the caller's onGenerate aborts. */}
            {onGenerate && (
                <CornerBottomRight data-testid={generateTestId ? `${generateTestId}-corner` : undefined}>
                    <CornerButton
                        type="button"
                        onClick={onGenerate}
                        aria-label={generateLabel ?? 'Generate text'}
                        title={generateTitle ?? 'Generate text with a chat model'}
                        data-generating={generateStreaming ? 'true' : 'false'}
                        data-testid={generateTestId}
                    >
                        {generateStreaming ? <StopGlyph /> : <WandGlyph />}
                    </CornerButton>
                </CornerBottomRight>
            )}
        </TextareaShell>
    );
};
