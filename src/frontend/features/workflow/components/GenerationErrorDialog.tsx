// GenerationErrorDialog — the failure view opened by a failed generation on
// the OUTPUT tab (row/card click AND name click, in both list and thumbs
// views).
//
// Failed entries include an explicitly failed run and a "completed" run that
// produced no output (the pane treats the latter as failed). The dialog shows
// the generation's terminal `GenerationSummary.error` — or the established
// no-output fallback when the server recorded no message — and preserves the
// existing debugging path: "View log" hands the id back to the parent, which
// opens GenerationLogDialog with its Copy + retry controls.
//
// Failed generations cannot be renamed; that rule is enforced where the click
// is routed (GenerationsPane sends failed name clicks here, never to rename)
// and repeated in GenerationSettingsDialog (read-only name for failed runs).
//
// Layout requirement: error text is arbitrary server output (stack traces,
// unbroken token dumps), so it renders as a block with `pre-wrap` and
// `overflow-wrap: anywhere` — no horizontal scrollbar, no clipped message.

import React from 'react';
import { styledComponent } from '@presource/react';
import { theme } from '../../../styles';
import type { GenerationSummary } from '../../../api';
import { Btn, BtnPrimary } from './ui';

const ErrorOverlay = styledComponent('div', {
    position: 'fixed',
    inset: 0,
    zIndex: 1000,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.5)'
});

// Solid base surface (theme.bg) keeps the dashboard from showing through —
// same convention as the rename/log/settings dialogs. The cast exposes the ref
// Emotion forwards at runtime: the panel takes initial focus (tabIndex -1) so
// real Escape keydowns start INSIDE the modal and bubble through the overlay's
// handler even when the failed row/card/name opener kept focus.
const ErrorPanel = styledComponent('div', {
    backgroundColor: theme.bg,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusLg,
    padding: 20,
    width: 'min(560px, 92vw)',
    maxHeight: '90vh',
    overflowY: 'auto',
    boxSizing: 'border-box',
    boxShadow: '0 8px 32px rgba(0,0,0,0.4)'
}) as unknown as React.ForwardRefExoticComponent<
    React.RefAttributes<HTMLDivElement> & React.HTMLAttributes<HTMLDivElement>
>;

const ErrorTitle = styledComponent('div', {
    fontSize: theme.fontSize.sm,
    fontWeight: 600,
    color: theme.danger,
    marginBottom: 4
});

const ErrorIdentifier = styledComponent('div', {
    fontSize: theme.fontSize.xs,
    color: theme.textFaint,
    fontFamily: theme.fontMono,
    marginBottom: 10,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap'
});

const ErrorStatusRow = styledComponent('div', {
    display: 'flex',
    gap: 8,
    fontSize: theme.fontSize.xs,
    color: theme.textDim,
    marginBottom: 8
});

// The message itself is NOT inside a horizontally-scrollable pre block: it
// wraps anywhere (long hashes/paths/stack-trace tokens included) and only
// scrolls VERTICALLY when the panel hits its max height.
const ErrorMessage = styledComponent('div', {
    padding: '10px 12px',
    borderRadius: theme.radiusMd,
    border: `1px solid ${theme.dangerBorder}`,
    backgroundColor: theme.dangerSoft,
    color: theme.text,
    fontFamily: theme.fontMono,
    fontSize: theme.fontSize.sm,
    lineHeight: 1.5,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    wordBreak: 'break-word',
    overflowX: 'hidden'
});

const ErrorActions = styledComponent('div', {
    display: 'flex',
    justifyContent: 'flex-end',
    gap: 8,
    marginTop: 16
});

export type GenerationErrorDialogProps = {
    /** The failed/no-output generation — supplies error text and id. */
    generation: GenerationSummary;
    /**
     * Opens the generation's .log dialog (existing Copy + retry controls).
     * The parent closes this dialog and routes to GenerationLogDialog.
     */
    onViewLog: () => void;
    /** Close / backdrop / Escape. */
    onClose: () => void;
};

export const GenerationErrorDialog: React.FC<GenerationErrorDialogProps> = ({
    generation,
    onViewLog,
    onClose
}) => {
    // The existing no-output fallback doubles for a failed run whose summary
    // carries no recorded error — the dialog always has something actionable.
    const message =
        generation.error && generation.error.trim()
            ? generation.error
            : 'Completed with no output — treated as failed';

    // Move focus INTO the modal on mount. The failed row/card/name opener keeps
    // focus outside otherwise, so a real Escape keydown would never reach the
    // overlay. Focus the panel (role=dialog, tabIndex=-1): Tab then reaches
    // Close/View log, and the dialog content is announced immediately.
    const panelRef = React.useRef<HTMLDivElement>(null);
    React.useEffect(() => {
        panelRef.current?.focus();
    }, []);

    return (
        <ErrorOverlay
            data-testid="generation-error-dialog"
            onClick={onClose}
            onKeyDown={(e) => {
                // Escape cancels from anywhere in the modal.
                if (e.key === 'Escape') {
                    e.stopPropagation();
                    onClose();
                }
            }}
        >
            <ErrorPanel
                ref={panelRef}
                tabIndex={-1}
                role="dialog"
                aria-modal="true"
                aria-label="Generation error"
                data-testid="generation-error-panel"
                onClick={(e) => e.stopPropagation()}
            >
                <ErrorTitle>Generation Failed</ErrorTitle>
                <ErrorIdentifier title={generation.id}>{generation.id}</ErrorIdentifier>
                <ErrorStatusRow>
                    <span>Status:</span>
                    <span data-testid="generation-error-status">{generation.status}</span>
                </ErrorStatusRow>
                <ErrorMessage data-testid="generation-error-message">{message}</ErrorMessage>
                <ErrorActions>
                    <Btn onClick={onClose} data-testid="generation-error-close">
                        Close
                    </Btn>
                    <BtnPrimary
                        onClick={onViewLog}
                        data-testid="generation-error-view-log"
                        title="Open this generation's full event log and retry controls"
                    >
                        View log
                    </BtnPrimary>
                </ErrorActions>
            </ErrorPanel>
        </ErrorOverlay>
    );
};
