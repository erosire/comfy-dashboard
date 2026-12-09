// RenameGenerationDialog — modal for renaming a generation's DISPLAY title
// from the OUTPUT tab (both list and thumbnail views).
//
// Mirrors the workflow-title edit view (RenameWorkflowDialog): a centered
// opaque panel with the current title in a text input, Enter submits, and
// Cancel / backdrop dismisses. Differences required by the generation flow:
//   - The input selects the ENTIRE current display title on open (focus +
//     select), so typing immediately replaces it for clearing.
//   - ENTER ON BLANK/WHITESPACE IS A CANCEL. The decision lives in
//     useWorkflowActions.submitGenerationRename (no mutation, modal closes,
//     previous title survives); this dialog simply reports Enter/Save.
//   - Escape cancels too, matching the viewer's Escape dismissal convention.
//
// Only the label changes — the generation id, routes, result assets and log
// are untouched by the rename request.

import React from 'react';
import { styledComponent } from '@presource/react';
import { theme } from '../../../styles';
import { Btn, BtnPrimary } from './ui';

// Full-screen backdrop: opaque-enough dim layer at the same z-index as the
// other dashboard confirmation modals (1000). Clicking it cancels.
const RenameGenerationOverlay = styledComponent('div', {
    position: 'fixed',
    inset: 0,
    zIndex: 1000,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.5)'
});

// Panel uses the solid base surface (theme.bg) — the translucent surface*
// tokens would let the dashboard show through the modal, same as the
// workflow rename / delete dialogs.
const RenameGenerationPanel = styledComponent('div', {
    backgroundColor: theme.bg,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusLg,
    padding: 20,
    minWidth: 320,
    boxShadow: '0 8px 32px rgba(0,0,0,0.4)'
});

const RenameGenerationTitle = styledComponent('div', {
    fontSize: theme.fontSize.sm,
    fontWeight: 600,
    color: theme.text,
    marginBottom: 12
});

// The cast mirrors GenerationLogText: styledComponent's default prop type
// does not expose every intrinsic input attribute, but onChange/keyDown are
// forwarded to the DOM input at runtime.
const RenameGenerationInput = styledComponent('input', {
    width: '100%',
    padding: '6px 10px',
    fontSize: theme.fontSize.sm,
    borderRadius: theme.radiusMd,
    border: `1px solid ${theme.border}`,
    backgroundColor: theme.surface1,
    color: theme.text,
    outline: 'none',
    boxSizing: 'border-box'
}) as unknown as React.FC<React.InputHTMLAttributes<HTMLInputElement>>;

const RenameGenerationActions = styledComponent('div', {
    display: 'flex',
    justifyContent: 'flex-end',
    gap: 8,
    marginTop: 14
});

export type RenameGenerationDialogProps = {
    /** Current display title (generation `title ?? id`) — seeded selected. */
    value: string;
    onChange: (value: string) => void;
    /** Enter / Save. Blank values are treated as cancel by the caller. */
    onSubmit: () => void;
    /** Cancel / backdrop / Escape. */
    onCancel: () => void;
};

export const RenameGenerationDialog: React.FC<RenameGenerationDialogProps> = ({
    value,
    onChange,
    onSubmit,
    onCancel
}) => (
    <RenameGenerationOverlay
        data-testid="generation-rename-dialog"
        onClick={onCancel}
        onKeyDown={(e) => {
            // Escape cancels from anywhere in the modal (input, buttons).
            if (e.key === 'Escape') {
                e.stopPropagation();
                onCancel();
            }
        }}
    >
        <RenameGenerationPanel onClick={(e) => e.stopPropagation()}>
            <RenameGenerationTitle>Rename Generation</RenameGenerationTitle>
            <RenameGenerationInput
                type="text"
                value={value}
                onChange={(e) => onChange(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === 'Enter') onSubmit();
                }}
                // Select the FULL current display title when the edit view
                // opens, so the first keystroke clears it. `autoFocus` plus
                // `onFocus.select()` also re-highlights when focus returns.
                autoFocus
                onFocus={(e) => e.currentTarget.select()}
                data-testid="generation-rename-input"
            />
            <RenameGenerationActions>
                <Btn onClick={onCancel}>Cancel</Btn>
                <BtnPrimary onClick={onSubmit}>Save</BtnPrimary>
            </RenameGenerationActions>
        </RenameGenerationPanel>
    </RenameGenerationOverlay>
);
