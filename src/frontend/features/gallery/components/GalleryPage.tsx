// GalleryPage — top-level Gallery asset browser page.
//
// Reached from the sidebar's Gallery icon (WorkflowDashboard local page state;
// no router). Lists ALL generated result assets through the shared
// useResultAssets model with no media-type restriction, so untagged assets and
// image/video/audio kinds all appear initially. Search resets pagination in the
// shared model; clicking a card opens the read-only AssetViewer for that asset
// identity (no workflow rerun/delete actions).

import React from 'react';
import styled from '@emotion/styled';
import { styledComponent } from '@presource/react';
import { theme } from '../../../styles';
import type { ResultAsset, WorkflowMeta } from '../../../api';
import { AssetBrowser } from './AssetBrowser';
import { AssetViewer } from './AssetViewer';
import { useResultAssets } from './useResultAssets';

const GalleryRoot = styled('div')({
    display: 'flex',
    flexDirection: 'column',
    gap: 14,
    flex: '1 1 auto',
    minHeight: 0,
    overflowY: 'auto',
    padding: '16px 24px 24px',
    boxSizing: 'border-box' as const,
    '@media (max-width: 767px)': {
        padding: '12px 12px 20px'
    }
});

const GalleryHeader = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: 4
});

const GalleryTitle = styledComponent('h1', {
    margin: 0,
    fontSize: theme.fontSize.xl,
    fontWeight: 600,
    color: theme.text,
    letterSpacing: 0.2
});

const GallerySubtitle = styledComponent('div', {
    fontSize: theme.fontSize.xs,
    color: theme.textDim,
    fontFamily: theme.fontMono
});

export type GalleryPageProps = {
    /** Comfy API root (ends in /v1/comfy). */
    baseUrl: string;
    /** Saved workflow metadata used to show workflow display names. */
    workflows?: WorkflowMeta[];
};

export const GalleryPage: React.FC<GalleryPageProps> = ({ baseUrl, workflows = [] }) => {
    // Shared listing/search/pagination state — fixedType omitted so the
    // initial load is the unfiltered collection.
    const browser = useResultAssets({ baseUrl });
    const [selectedAsset, setSelectedAsset] = React.useState<ResultAsset | null>(null);

    const workflowNames = React.useMemo<Record<string, string>>(() => {
        const names: Record<string, string> = {};
        for (const workflow of workflows) names[workflow.id] = workflow.name;
        return names;
    }, [workflows]);

    return (
        <GalleryRoot data-testid="gallery-page">
            <GalleryHeader>
                <GalleryTitle data-testid="gallery-title">Gallery</GalleryTitle>
                <GallerySubtitle>
                    Browse generated result assets across all workflows. Search by text or
                    comma-separated tags.
                </GallerySubtitle>
            </GalleryHeader>
            <AssetBrowser
                browser={browser}
                baseUrl={baseUrl}
                onOpenAsset={setSelectedAsset}
                testIdPrefix="gallery"
                workflowNames={workflowNames}
            />
            {selectedAsset && (
                <AssetViewer
                    asset={selectedAsset}
                    baseUrl={baseUrl}
                    workflowNames={workflowNames}
                    onClose={() => setSelectedAsset(null)}
                />
            )}
        </GalleryRoot>
    );
};
