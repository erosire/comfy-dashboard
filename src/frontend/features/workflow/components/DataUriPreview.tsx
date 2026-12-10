// DataUriPreview — the Data URI widget's image preview.
//
// The PROMPT tab places a compact image icon in front of the textarea. Clicking
// it opens a modal with the value rendered as an <img>:
//
//   - HTTP/HTTPS URLs (and any non-base64 data: URI) go straight into src;
//   - base64 data: URIs and raw base64 strings are decoded into bytes, wrapped
//     in a Blob with their mime type, and exposed through a temporary blob: URL.
//
// The blob URL is revoked when the dialog closes or the value changes, so a
// large payload is never retained by the object-URL store after previewing.

import React from 'react';
import styled from '@emotion/styled';
import { CloseIcon } from '@rightless/icons';
import { theme } from '../../../styles';
import { parseBase64DataUri } from './utils';

/** Raw base64 (no data: header) — the payload shape the node also accepts. */
const RAW_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** A value the preview dialog can show, or the reason it cannot. */
export type DataUriPreviewSource =
    | { kind: 'empty' }
    | { kind: 'image'; src: string }
    | { kind: 'blob'; mime: string; payload: string };

/** True when `text` is a complete, decodable raw base64 payload. */
function isRawBase64(text: string): boolean {
    if (text.length < 4 || text.length % 4 !== 0 || !RAW_BASE64_RE.test(text)) return false;
    if (typeof atob !== 'function') return false;
    try {
        atob(text);
        return true;
    } catch {
        return false;
    }
}

/**
 * Blob mime type for a raw base64 payload. The string carries no header, so
 * common image signatures are recognized from their encoded prefix; anything
 * else falls back to a generic binary type (the <img> onError path reports a
 * value that still is not an image).
 */
export function inferBase64ImageMime(payload: string): string {
    if (payload.startsWith('iVBORw0KGgo')) return 'image/png';
    if (payload.startsWith('/9j/')) return 'image/jpeg';
    if (payload.startsWith('R0lGOD')) return 'image/gif';
    if (payload.startsWith('UklGR')) return 'image/webp';
    if (payload.startsWith('Qk')) return 'image/bmp';
    if (payload.startsWith('PHN2Zy') || payload.startsWith('PD94bWw')) return 'image/svg+xml';
    return 'application/octet-stream';
}

/**
 * Classify a Data URI widget value for the preview dialog.
 *
 * `data:` values with a base64 payload become blob-backed images; other data:
 * URIs (e.g. an inline SVG document) are valid image sources as-is. Anything
 * that decodes as raw base64 is treated as an image byte stream; every other
 * value is passed through as a URL.
 */
export function resolveDataUriPreviewSource(value: string): DataUriPreviewSource {
    const text = value.trim();
    if (text.length === 0) return { kind: 'empty' };

    if (text.startsWith('data:')) {
        const parsed = parseBase64DataUri(text);
        if (parsed !== null) {
            return { kind: 'blob', mime: parsed.mime || 'application/octet-stream', payload: parsed.payload };
        }
        return { kind: 'image', src: text };
    }

    const compact = text.replace(/\s+/g, '');
    if (isRawBase64(compact)) {
        return { kind: 'blob', mime: inferBase64ImageMime(compact), payload: compact };
    }
    return { kind: 'image', src: text };
}

// Inline SVG picture glyph for the preview trigger (the shared icon package
// has no image glyph) — decorative, the button owns the accessible name.
const ImageGlyph: React.FC = () => (
    <svg
        data-icon="image"
        width={14}
        height={14}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
    >
        <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
        <circle cx="8.5" cy="8.5" r="1.5" />
        <path d="m21 15-5-5L5 21" />
    </svg>
);

// Compact trigger matching the row's other ghost controls. alignSelf keeps the
// icon at the field's top-left corner when the textarea is four lines tall.
const PreviewButton = styled('button')({
    flex: '0 0 auto',
    alignSelf: 'flex-start',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
    padding: 0,
    borderRadius: theme.radiusSm,
    border: `1px solid ${theme.border}`,
    backgroundColor: theme.surface3,
    color: theme.textDim,
    cursor: 'pointer',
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

const PreviewOverlay = styled('div')({
    position: 'fixed',
    inset: 0,
    zIndex: 1000,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 12,
    boxSizing: 'border-box' as const,
    backgroundColor: 'rgba(0, 0, 0, 0.62)'
});

const PreviewPanel = styled('div')({
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    minWidth: 280,
    maxWidth: 'min(960px, 100%)',
    maxHeight: 'calc(100dvh - 24px)',
    padding: 12,
    boxSizing: 'border-box' as const,
    overflow: 'hidden',
    backgroundColor: theme.bg,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusLg,
    boxShadow: '0 8px 32px rgba(0, 0, 0, 0.4)'
});

const PreviewHeader = styled('div')({
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    flex: '0 0 auto'
});

const PreviewTitle = styled('div')({
    fontSize: theme.fontSize.sm,
    fontWeight: 600,
    color: theme.text
});

const PreviewClose = styled('button')({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
    flex: '0 0 auto',
    padding: 0,
    borderRadius: theme.radiusSm,
    border: `1px solid ${theme.border}`,
    backgroundColor: 'transparent',
    color: theme.textMuted,
    cursor: 'pointer'
});

const PreviewBody = styled('div')({
    flex: '1 1 auto',
    minHeight: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'auto'
});

const PreviewImage = styled('img')({
    display: 'block',
    maxWidth: '100%',
    maxHeight: 'calc(100dvh - 120px)',
    objectFit: 'contain' as const,
    backgroundColor: '#000'
});

const PreviewMessage = styled('div')({
    padding: '24px 12px',
    fontSize: theme.fontSize.sm,
    color: theme.textDim,
    textAlign: 'center' as const,
    lineHeight: 1.5
});

export type DataUriImagePreviewDialogProps = {
    value: string;
    onClose: () => void;
    testId?: string;
};

/** The modal that renders the classified value as an image. */
export const DataUriImagePreviewDialog: React.FC<DataUriImagePreviewDialogProps> = ({
    value,
    onClose,
    testId
}) => {
    const source = React.useMemo(() => resolveDataUriPreviewSource(value), [value]);
    const [blobUrl, setBlobUrl] = React.useState<string | null>(null);
    const [decodeError, setDecodeError] = React.useState(false);
    const [loadError, setLoadError] = React.useState(false);

    // Generate (and revoke) the temporary blob URL for base64 payloads.
    React.useEffect(() => {
        setBlobUrl(null);
        setDecodeError(false);
        setLoadError(false);
        if (source.kind !== 'blob') return;

        let url: string | null = null;
        try {
            const binary = atob(source.payload);
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index += 1) {
                bytes[index] = binary.charCodeAt(index);
            }
            const blob = new Blob([bytes], { type: source.mime });
            if (typeof URL.createObjectURL !== 'function') {
                throw new Error('Blob URLs are unavailable in this environment');
            }
            url = URL.createObjectURL(blob);
            setBlobUrl(url);
        } catch {
            setDecodeError(true);
            url = null;
        }

        return () => {
            if (url !== null && typeof URL.revokeObjectURL === 'function') {
                URL.revokeObjectURL(url);
            }
        };
    }, [source]);

    // Escape closes the modal from anywhere, matching the dashboard's other
    // dialogs even before the close button has focus.
    React.useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            onClose();
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [onClose]);

    const src = source.kind === 'image' ? source.src : source.kind === 'blob' ? blobUrl : null;

    return (
        <PreviewOverlay
            role="presentation"
            onClick={onClose}
            data-testid={testId ? `${testId}-preview-dialog` : undefined}
        >
            <PreviewPanel role="dialog" aria-modal="true" aria-label="Image preview" onClick={(e) => e.stopPropagation()}>
                <PreviewHeader>
                    <PreviewTitle>Image Preview</PreviewTitle>
                    <PreviewClose
                        type="button"
                        onClick={onClose}
                        aria-label="Close image preview"
                        title="Close image preview"
                        data-testid={testId ? `${testId}-preview-close` : undefined}
                    >
                        <CloseIcon size={12} />
                    </PreviewClose>
                </PreviewHeader>
                <PreviewBody>
                    {source.kind === 'empty' ? (
                        <PreviewMessage>Nothing to preview — the Data URI field is empty.</PreviewMessage>
                    ) : decodeError ? (
                        <PreviewMessage>Unable to decode this base64 data string.</PreviewMessage>
                    ) : loadError ? (
                        <PreviewMessage>The value could not be loaded as an image.</PreviewMessage>
                    ) : src === null ? (
                        <PreviewMessage>Preparing preview…</PreviewMessage>
                    ) : (
                        <PreviewImage
                            src={src}
                            alt="Data URI preview"
                            onError={() => setLoadError(true)}
                            data-testid={testId ? `${testId}-preview-image` : undefined}
                        />
                    )}
                </PreviewBody>
            </PreviewPanel>
        </PreviewOverlay>
    );
};

export type DataUriImagePreviewProps = {
    value: string;
    testId?: string;
};

/** Preview trigger + modal for the Data URI widget. */
export const DataUriImagePreview: React.FC<DataUriImagePreviewProps> = ({ value, testId }) => {
    const [open, setOpen] = React.useState(false);

    return (
        <>
            <PreviewButton
                type="button"
                onClick={() => setOpen(true)}
                title="Preview this Data URI as an image"
                aria-label="Preview image"
                data-testid={testId ? `${testId}-preview` : undefined}
            >
                <ImageGlyph />
            </PreviewButton>
            {open && (
                <DataUriImagePreviewDialog
                    value={value}
                    onClose={() => setOpen(false)}
                    testId={testId}
                />
            )}
        </>
    );
};
