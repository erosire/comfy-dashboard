// AssetViewer — larger gallery media viewer for one global result asset.
//
// Deliberately independent of the workflow-scoped useResultViewer: that hook
// assumes the selected workflow's generation summaries and wires rerun/delete
// actions, while a Gallery asset carries its own workflowId/generationId/
// resultIndex and only needs read-only viewing + close/Escape behavior. The
// absolute media URL is always rebuilt through generationResultUrl (via
// resultAssetMediaUrl), never taken from the root-relative `result.url`.

import React from 'react';
import styled from '@emotion/styled';
import { styledComponent } from '@presource/react';
import { CloseIcon } from '@rightless/icons';
import { theme } from '../../../styles';
import type { ResultAsset } from '../../../api';
import { formatByteSize } from '../../workflow/components/utils/pod-utils';
import { resultAssetMediaUrl } from './useResultAssets';

const ViewerOverlay = styledComponent('div', {
    position: 'fixed',
    inset: 0,
    zIndex: 2200,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 16,
    boxSizing: 'border-box',
    backgroundColor: 'rgba(0, 0, 0, 0.82)'
});

// Cast exposes the ref Emotion forwards at runtime so the panel can take
// initial focus (tabIndex -1) without weakening the styledComponent helper.
const ViewerPanel = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    width: 'min(960px, 100%)',
    maxHeight: 'calc(100dvh - 32px)',
    padding: 14,
    boxSizing: 'border-box',
    overflow: 'hidden',
    backgroundColor: theme.bg,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusLg
}) as unknown as React.ForwardRefExoticComponent<
    React.RefAttributes<HTMLDivElement> & React.HTMLAttributes<HTMLDivElement>
>;

const ViewerHeader = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    flex: '0 0 auto'
});

const ViewerHeading = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    minWidth: 0,
    flex: '1 1 auto'
});

const ViewerTitle = styledComponent('div', {
    fontSize: theme.fontSize.md,
    fontWeight: 600,
    color: theme.text,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap'
});

const ViewerSubtitle = styledComponent('div', {
    fontSize: theme.fontSize.xs,
    color: theme.textDim,
    fontFamily: theme.fontMono,
    overflowWrap: 'anywhere'
});

const CloseButton = styled('button')({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 28,
    height: 28,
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

const ViewerBody = styledComponent('div', {
    flex: '1 1 auto',
    minHeight: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'auto'
});

const ViewerImage = styled('img')({
    display: 'block',
    maxWidth: '100%',
    maxHeight: 'calc(100dvh - 180px)',
    objectFit: 'contain',
    borderRadius: theme.radiusSm,
    backgroundColor: '#000'
});

const ViewerVideo = styled('video')({
    display: 'block',
    maxWidth: '100%',
    maxHeight: 'calc(100dvh - 180px)',
    borderRadius: theme.radiusSm,
    backgroundColor: '#000'
});

const ViewerAudio = styled('audio')({
    width: 'min(560px, 100%)'
});

const ViewerMeta = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    flex: '0 0 auto',
    fontSize: theme.fontSize.xs,
    color: theme.textDim,
    fontFamily: theme.fontMono
});

const ViewerTag = styledComponent('span', {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '1px 6px',
    fontSize: theme.fontSize.xs,
    color: theme.accent2,
    backgroundColor: theme.surface2,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm
});

export type AssetViewerProps = {
    asset: ResultAsset;
    baseUrl: string;
    workflowNames?: Record<string, string>;
    onClose: () => void;
};

export const AssetViewer: React.FC<AssetViewerProps> = ({
    asset,
    baseUrl,
    workflowNames,
    onClose
}) => {
    const panelRef = React.useRef<HTMLDivElement>(null);
    const mediaUrl = resultAssetMediaUrl(baseUrl, asset);
    const title = asset.title?.trim() || `${asset.generationId} #${asset.resultIndex + 1}`;
    const workflowLabel = workflowNames?.[asset.workflowId] ?? asset.workflowId;
    const tags = asset.result.tags ?? [];

    // Escape closes the modal from anywhere (document-level so it works even
    // before the panel has focus), matching the dashboard's other dialogs.
    React.useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            onClose();
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [onClose]);

    // Move focus into the modal when it opens; focus the panel rather than a
    // media control so Escape/close behavior starts inside the dialog.
    React.useEffect(() => {
        panelRef.current?.focus();
    }, []);

    return (
        <ViewerOverlay
            role="presentation"
            onClick={onClose}
            data-testid="asset-viewer"
        >
            <ViewerPanel
                ref={panelRef}
                role="dialog"
                aria-modal="true"
                aria-label="Asset viewer"
                tabIndex={-1}
                onClick={(event) => event.stopPropagation()}
                data-testid="asset-viewer-panel"
            >
                <ViewerHeader>
                    <ViewerHeading>
                        <ViewerTitle data-testid="asset-viewer-title">{title}</ViewerTitle>
                        <ViewerSubtitle data-testid="asset-viewer-workflow">
                            {workflowLabel}
                        </ViewerSubtitle>
                    </ViewerHeading>
                    <CloseButton
                        type="button"
                        onClick={onClose}
                        aria-label="Close asset viewer"
                        title="Close asset viewer (Esc)"
                        data-testid="asset-viewer-close"
                    >
                        <CloseIcon size={14} />
                    </CloseButton>
                </ViewerHeader>
                <ViewerBody>
                    {asset.result.type === 'image' ? (
                        <ViewerImage
                            src={mediaUrl}
                            alt={title}
                            draggable={false}
                            data-testid="asset-viewer-image"
                        />
                    ) : asset.result.type === 'video' ? (
                        <ViewerVideo
                            src={mediaUrl}
                            controls
                            autoPlay
                            loop
                            playsInline
                            data-testid="asset-viewer-video"
                        />
                    ) : (
                        <ViewerAudio
                            src={mediaUrl}
                            controls
                            autoPlay
                            data-testid="asset-viewer-audio"
                        />
                    )}
                </ViewerBody>
                <ViewerMeta>
                    <span data-testid="asset-viewer-date">{asset.createdDate}</span>
                    <span data-testid="asset-viewer-kind">
                        {asset.result.type} · {asset.result.mimeType} ·{' '}
                        {formatByteSize(asset.result.size)}
                    </span>
                    {tags.length > 0 ? (
                        tags.map((tag, index) => (
                            <ViewerTag key={`${tag}-${index}`} data-testid={`asset-viewer-tag-${index}`}>
                                {tag}
                            </ViewerTag>
                        ))
                    ) : (
                        <span data-testid="asset-viewer-untagged">untagged</span>
                    )}
                </ViewerMeta>
            </ViewerPanel>
        </ViewerOverlay>
    );
};
