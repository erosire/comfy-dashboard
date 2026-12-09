// CopyableTextarea — AutoGrowTextarea with the chat-style copy affordance.
//
// The PROMPT and JSON tabs hold long prompt strings in auto-growing text
// boxes; copying one used to require selecting the whole field by hand. This
// wrapper places an icon-only copy button at the field's top-right corner,
// outside the text flow (the textarea reserves right padding for it). A click
// writes the CURRENT controlled value to the clipboard and flips the glyph to
// a check for COPY_FEEDBACK_MS — the same feedback contract as the chat
// package's fenced-code copy control. The button is a SIBLING of the
// textarea, so it never scrolls with the field's content or gets clipped.

import React from 'react';
import styled from '@emotion/styled';
import { CheckIcon, CopyIcon } from '@rightless/icons';
import { theme } from '../../../styles';
import { AutoGrowTextarea, type AutoGrowTextareaProps } from './AutoGrowTextarea';

/** How long a successful copy keeps its check glyph before the icon returns. */
export const COPY_FEEDBACK_MS = 1000;

/** Right padding the copy control reserves so it never covers the value. */
const COPY_RESERVED_RIGHT = 40;

// The shell is the positioned ancestor for the floating button. It stays a
// flex child so the wrapper fills the same row slot the bare textarea did.
const TextareaShell = styled('div')({
    position: 'relative',
    display: 'flex',
    flex: '1 1 auto',
    minWidth: 0
});

// A compact icon control matching the dashboard's ghost buttons. The fixed
// size keeps the copy/check swap from shifting the field's layout.
const CopyButton = styled('button')({
    position: 'absolute',
    top: 4,
    // Clears the field's vertical scrollbar track so a capped, scrolling
    // textarea never puts the control on the drag handle.
    right: 14,
    zIndex: 1,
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

export type CopyableTextareaProps = AutoGrowTextareaProps & {
    /** Test id for the copy button (the textarea keeps its own data-testid). */
    copyTestId?: string;
};

export const CopyableTextarea: React.FC<CopyableTextareaProps> = ({
    copyTestId,
    style,
    value,
    ...textareaProps
}) => {
    const [copied, setCopied] = React.useState(false);
    const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    // A repeat click or unmount owns the latest attempt: a late settle from an
    // older one must never paint a check.
    const generation = React.useRef(0);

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

        void copyText(String(value ?? '')).then(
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

    return (
        <TextareaShell>
            <AutoGrowTextarea
                {...textareaProps}
                value={value}
                style={{ ...style, paddingRight: COPY_RESERVED_RIGHT }}
            />
            <CopyButton
                type="button"
                onClick={handleCopy}
                aria-label={copied ? 'Copied' : 'Copy text'}
                title={copied ? 'Copied' : 'Copy text'}
                data-copied={copied ? 'true' : 'false'}
                data-testid={copyTestId}
            >
                {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
            </CopyButton>
        </TextareaShell>
    );
};
