// AssetPickerDialog — image-only asset selector for the Data URI widget field.
//
// Reuses the Gallery's shared useResultAssets/AssetBrowser model with
// fixedType 'image', so every picker query asks the global list endpoint for
// image results and shares the same search, pagination, empty/error states and
// result cards. Selecting a card fetches the asset's bytes through
// fetchMediaAsDataUri() and hands ONLY the resulting complete
// `data:<mime>;base64,<payload>` string to onSelect; the asset object itself
// is never persisted. The dialog stays open on a copy failure (showing an
// actionable error) and closes only after onSelect succeeds or the user
// cancels (button/Escape/backdrop).

import React from 'react';
import styled from '@emotion/styled';
import { styledComponent } from '@presource/react';
import { CloseIcon } from '@rightless/icons';
import { theme } from '../../../styles';
import type { ResultAsset } from '../../../api';
import { fetchMediaAsDataUri } from '../../workflow/components/utils/input-fields';
import { AssetBrowser } from './AssetBrowser';
import {
    resultAssetKey,
    resultAssetMediaUrl,
    useResultAssets
} from './useResultAssets';

const PickerOverlay = styledComponent('div', {
    position: 'fixed',
    inset: 0,
    zIndex: 3000,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 16,
    boxSizing: 'border-box',
    backgroundColor: 'rgba(0, 0, 0, 0.72)'
});

// Cast exposes the ref Emotion forwards at runtime so the panel can take
// initial focus (tabIndex -1) and key events start inside the dialog.
const PickerPanel = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
    width: 'min(920px, 100%)',
    maxHeight: 'min(86vh, 760px)',
    padding: 16,
    boxSizing: 'border-box',
    overflow: 'hidden',
    backgroundColor: theme.bg,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusLg
}) as unknown as React.ForwardRefExoticComponent<
    React.RefAttributes<HTMLDivElement> & React.HTMLAttributes<HTMLDivElement>
>;

const PickerHeader = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
    flex: '0 0 auto'
});

const PickerHeading = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    minWidth: 0,
    flex: '1 1 auto'
});

const PickerTitle = styledComponent('div', {
    fontSize: theme.fontSize.md,
    fontWeight: 600,
    color: theme.text
});

const PickerHint = styledComponent('div', {
    fontSize: theme.fontSize.xs,
    color: theme.textDim,
    lineHeight: 1.5
});

const CloseButton = styled('button')({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 26,
    height: 26,
    flex: '0 0 auto',
    padding: 0,
    borderRadius: theme.radiusSm,
    border: `1px solid ${theme.border}`,
    backgroundColor: theme.surface2,
    color: theme.textMuted,
    cursor: 'pointer',
    '&:hover': {
        color: theme.text,
        borderColor: theme.accent
    }
});

const PickerBody = styledComponent('div', {
    flex: '1 1 auto',
    minHeight: 0,
    overflowY: 'auto',
    paddingRight: 2
});

const PickError = styledComponent('div', {
    padding: '8px 10px',
    fontSize: theme.fontSize.xs,
    lineHeight: 1.5,
    color: theme.danger,
    backgroundColor: theme.dangerSoft,
    border: `1px solid ${theme.dangerBorder}`,
    borderRadius: theme.radiusMd,
    overflowWrap: 'anywhere',
    flex: '0 0 auto'
});

const PickerFooter = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    flex: '0 0 auto'
});

const BusyStatus = styledComponent('div', {
    fontSize: theme.fontSize.xs,
    color: theme.accent2,
    fontFamily: theme.fontMono
});

const CancelButton = styled('button')({
    marginLeft: 'auto',
    padding: '5px 14px',
    fontSize: theme.fontSize.sm,
    fontWeight: 600,
    color: theme.textMuted,
    backgroundColor: theme.surface1,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusMd,
    cursor: 'pointer',
    '&:hover': {
        color: theme.text,
        borderColor: theme.textFaint
    }
});

export type AssetPickerDialogProps = {
    /** Comfy API root (listing + absolute media URL construction). */
    baseUrl: string;
    /** Receives the complete inline data URI; only called on successful copy. */
    onSelect: (dataUri: string) => void;
    /** Cancellation/close after a successful selection. */
    onClose: () => void;
    /** Test-id prefix for the dialog and its shared browser children. */
    testIdPrefix?: string;
};

export const AssetPickerDialog: React.FC<AssetPickerDialogProps> = ({
    baseUrl,
    onSelect,
    onClose,
    testIdPrefix = 'asset-picker'
}) => {
    const prefix = testIdPrefix;
    // Image-only global asset browser for the Data URI field.
    const browser = useResultAssets({ baseUrl, fixedType: 'image' });
    const [busy, setBusy] = React.useState(false);
    const [copyingKey, setCopyingKey] = React.useState<string | null>(null);
    const [copyError, setCopyError] = React.useState<string | null>(null);
    const busyRef = React.useRef(false);
    const copyTokenRef = React.useRef(0);
    const mountedRef = React.useRef(true);
    const panelRef = React.useRef<HTMLDivElement>(null);

    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            copyTokenRef.current += 1;
        };
    }, []);

    // Focus the dialog panel on open so Escape works from inside the modal.
    React.useEffect(() => {
        panelRef.current?.focus();
    }, []);

    const cancel = React.useCallback(() => {
        // Invalidate any in-flight copy before closing: a late failure/success
        // from a cancelled pick must never mutate the widget field.
        copyTokenRef.current += 1;
        busyRef.current = false;
        setBusy(false);
        setCopyingKey(null);
        onClose();
    }, [onClose]);

    // Escape cancels from anywhere, matching the dashboard's other dialogs.
    React.useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            cancel();
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [cancel]);

    const handlePick = React.useCallback(
        async (asset: ResultAsset) => {
            // Synchronous guard in addition to the disabled cards: a queued
            // click in the same frame cannot start a second copy.
            if (busyRef.current) return;
            busyRef.current = true;
            const token = ++copyTokenRef.current;
            setBusy(true);
            setCopyingKey(resultAssetKey(asset));
            setCopyError(null);
            try {
                const mediaUrl = resultAssetMediaUrl(baseUrl, asset);
                const mimeType = asset.result.mimeType?.trim() || 'image/png';
                const dataUri = await fetchMediaAsDataUri(mediaUrl, mimeType);
                // Defensive contract check: the field stores an inline data
                // URI only — never an asset route, file: value or URL.
                if (!dataUri.startsWith('data:') || !dataUri.includes(';base64,')) {
                    throw new Error('Selected asset did not produce a base64 data URI.');
                }
                if (!mountedRef.current || token !== copyTokenRef.current) return;
                busyRef.current = false;
                copyTokenRef.current += 1;
                setBusy(false);
                setCopyingKey(null);
                onSelect(dataUri);
                onClose();
            } catch (err: unknown) {
                if (!mountedRef.current || token !== copyTokenRef.current) return;
                const message = err instanceof Error ? err.message : String(err);
                setCopyError(
                    `Failed to copy asset: ${message}. The field was not changed; try again or choose another asset.`
                );
            } finally {
                if (mountedRef.current && token === copyTokenRef.current) {
                    busyRef.current = false;
                    setBusy(false);
                    setCopyingKey(null);
                }
            }
        },
        [baseUrl, onClose, onSelect]
    );

    const title = 'Choose Image Asset';

    return (
        <PickerOverlay
            role="presentation"
            onClick={cancel}
            data-testid={`${prefix}-dialog`}
        >
            <PickerPanel
                ref={panelRef}
                role="dialog"
                aria-modal="true"
                aria-label="Choose image asset"
                tabIndex={-1}
                onClick={(event) => event.stopPropagation()}
                data-testid={`${prefix}-panel`}
            >
                <PickerHeader>
                    <PickerHeading>
                        <PickerTitle data-testid={`${prefix}-title`}>{title}</PickerTitle>
                        <PickerHint>
                            Search generated image assets. Choosing one copies its bytes into the
                            Data URI field as a self-contained base64 data URI.
                        </PickerHint>
                    </PickerHeading>
                    <CloseButton
                        type="button"
                        onClick={cancel}
                        aria-label="Close asset picker"
                        title="Close asset picker (Esc)"
                        data-testid={`${prefix}-close`}
                    >
                        <CloseIcon size={14} />
                    </CloseButton>
                </PickerHeader>
                <PickerBody>
                    <AssetBrowser
                        browser={browser}
                        baseUrl={baseUrl}
                        onOpenAsset={(asset) => void handlePick(asset)}
                        testIdPrefix={prefix}
                        busy={busy}
                        busyAssetKey={copyingKey}
                    />
                </PickerBody>
                {copyError !== null && (
                    <PickError role="alert" data-testid={`${prefix}-copy-error`}>
                        {copyError}
                    </PickError>
                )}
                <PickerFooter>
                    {busy && (
                        <BusyStatus role="status" data-testid={`${prefix}-busy`}>
                            Copying asset…
                        </BusyStatus>
                    )}
                    <CancelButton
                        type="button"
                        onClick={cancel}
                        data-testid={`${prefix}-cancel`}
                    >
                        Cancel
                    </CancelButton>
                </PickerFooter>
            </PickerPanel>
        </PickerOverlay>
    );
};
