// Shared asset browser UI — search controls, responsive result grid and
// loading/error/empty/pagination states.
//
// Used verbatim by the top-level Gallery page and the Data URI asset picker:
// both pass a useResultAssets() state object plus a baseUrl for media URLs, so
// the two surfaces share one query/pagination model and one result card
// implementation. Cards carry display metadata only — opening/selecting an
// asset is delegated to the caller (Gallery opens the modal viewer, picker
// copies bytes into a widget data URI).
//
// Responsive layout: CSS grid is 4 columns on desktop and 2 on mobile; the
// JS-side useMediaQuery mirror exposes data-columns for deterministic tests
// and matches the dashboard's existing 4/2-column pattern.

import React from 'react';
import styled from '@emotion/styled';
import { styledComponent } from '@presource/react';
import { theme } from '../../../styles';
import type { ResultAsset } from '../../../api';
import { formatByteSize } from '../../workflow/components/utils/pod-utils';
import { useMediaQuery } from '../../workflow/components/utils/useMediaQuery';
import type { OutputViewMode } from '../../workflow/components/utils/types';
import {
    resultAssetKey,
    resultAssetMediaUrl,
    type ResultAssetsBrowserState
} from './useResultAssets';

// ── Layout / controls ─────────────────────────────────────────────────

const BrowserRoot = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
    minWidth: 0
});

const SearchRow = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8
});

const SearchInput = styled('input')({
    flex: '1 1 180px',
    minWidth: 140,
    boxSizing: 'border-box' as const,
    padding: '6px 9px',
    fontSize: theme.fontSize.sm,
    fontFamily: theme.fontMono,
    color: theme.text,
    backgroundColor: theme.surface2,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusMd,
    outline: 'none',
    transition: `border-color ${theme.transition}`,
    '&:focus-visible': {
        borderColor: theme.accent,
        boxShadow: `0 0 0 1px ${theme.accentRing}`
    }
});

const ClearButton = styled('button')({
    flex: '0 0 auto',
    padding: '5px 10px',
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    color: theme.textDim,
    backgroundColor: theme.surface2,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    cursor: 'pointer',
    '&:hover': {
        color: theme.text,
        borderColor: theme.textFaint
    }
});

const StateMessage = styledComponent('div', {
    padding: '24px 8px',
    fontSize: theme.fontSize.sm,
    color: theme.textDim,
    textAlign: 'center',
    lineHeight: 1.5
});

const ErrorBanner = styled('div')({
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    padding: '8px 10px',
    fontSize: theme.fontSize.xs,
    lineHeight: 1.5,
    color: theme.danger,
    backgroundColor: theme.dangerSoft,
    border: `1px solid ${theme.dangerBorder}`,
    borderRadius: theme.radiusMd,
    overflowWrap: 'anywhere' as const
});

const RetryButton = styled('button')({
    flex: '0 0 auto',
    padding: '4px 10px',
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    fontWeight: 600,
    color: theme.text,
    backgroundColor: theme.surface2,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    cursor: 'pointer',
    '&:hover': {
        borderColor: theme.accent
    }
});

const GridHeader = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    flexWrap: 'wrap'
});

const ResultCount = styledComponent('span', {
    fontSize: theme.fontSize.xs,
    color: theme.textFaint,
    fontFamily: theme.fontMono
});

const Grid = styled('div')({
    display: 'grid',
    // Responsive 4/2-column media grid (mobile breakpoint matches ComfyDashboard).
    gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
    gap: 10,
    alignItems: 'stretch',
    '@media (max-width: 767px)': {
        gridTemplateColumns: 'repeat(2, minmax(0, 1fr))'
    }
});

// Compact vertical stack of per-result rows used by Gallery's default list
// view. Thumbs keeps the established 4/2 grid above.
const List = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    minWidth: 0
});

const LoadMoreRow = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    justifyContent: 'center',
    padding: '4px 0 8px'
});

const LoadMoreButton = styled('button')({
    padding: '6px 16px',
    fontSize: theme.fontSize.sm,
    fontWeight: 600,
    fontFamily: theme.fontMono,
    color: theme.text,
    backgroundColor: theme.surface2,
    border: `1px solid ${theme.borderStrong}`,
    borderRadius: theme.radiusMd,
    cursor: 'pointer',
    transition: `border-color ${theme.transition}, background-color ${theme.transition}`,
    '&:hover:not(:disabled)': {
        borderColor: theme.accent,
        backgroundColor: theme.accentSoft
    },
    '&:disabled': {
        cursor: 'default',
        opacity: 0.6
    }
});

// ── Result card ───────────────────────────────────────────────────────

const Card = styled('div', {
    shouldForwardProp: (prop) => prop !== 'busy'
})<{ busy: boolean }>(({ busy }) => ({
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    minWidth: 0,
    padding: 8,
    boxSizing: 'border-box' as const,
    backgroundColor: theme.surface1,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusMd,
    cursor: busy ? 'default' : 'pointer',
    opacity: busy ? 0.62 : 1,
    outline: 'none',
    transition: `border-color ${theme.transition}, background-color ${theme.transition}`,
    '&:hover': {
        borderColor: busy ? theme.border : theme.accentRing,
        backgroundColor: busy ? theme.surface1 : theme.surface2
    },
    '&:focus-visible': {
        outline: `2px solid ${theme.accentRing}`,
        outlineOffset: 1
    }
}));

// Shared card/row clickable surface for the list variant.
const ListRow = styled('div', {
    shouldForwardProp: (prop) => prop !== 'busy'
})<{ busy: boolean }>(({ busy }) => ({
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minWidth: 0,
    padding: 8,
    boxSizing: 'border-box' as const,
    backgroundColor: theme.surface1,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusMd,
    cursor: busy ? 'default' : 'pointer',
    opacity: busy ? 0.62 : 1,
    outline: 'none',
    transition: `border-color ${theme.transition}, background-color ${theme.transition}`,
    '&:hover': {
        borderColor: busy ? theme.border : theme.accentRing,
        backgroundColor: busy ? theme.surface1 : theme.surface2
    },
    '&:focus-visible': {
        outline: `2px solid ${theme.accentRing}`,
        outlineOffset: 1
    }
}));

const MediaFrame = styledComponent('div', {
    position: 'relative',
    width: '100%',
    aspectRatio: '1 / 1',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    borderRadius: theme.radiusSm,
    backgroundColor: '#070b11',
    border: `1px solid ${theme.border}`
});

// Fixed square thumbnail frame for the compact list row.
const ListMediaFrame = styled('div')({
    position: 'relative',
    width: 76,
    height: 76,
    flex: '0 0 auto',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    borderRadius: theme.radiusSm,
    backgroundColor: '#070b11',
    border: `1px solid ${theme.border}`
});

const ListInfo = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    minWidth: 0,
    flex: '1 1 auto'
});

const ListMetaLine = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    minWidth: 0
});

const CardImage = styled('img')({
    display: 'block',
    width: '100%',
    height: '100%',
    objectFit: 'cover'
});

const CardVideo = styled('video')({
    display: 'block',
    width: '100%',
    height: '100%',
    objectFit: 'cover'
});

const CardAudio = styled('audio')({
    width: '90%',
    maxWidth: '100%'
});

const CardTitle = styledComponent('div', {
    fontSize: theme.fontSize.sm,
    fontWeight: 600,
    color: theme.text,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0
});

const CardMeta = styledComponent('div', {
    fontSize: theme.fontSize.xs,
    color: theme.textDim,
    fontFamily: theme.fontMono,
    lineHeight: 1.4,
    overflowWrap: 'anywhere',
    minWidth: 0
});

const CardTags = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
    minHeight: 16
});

const TagChip = styledComponent('span', {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '1px 6px',
    fontSize: theme.fontSize.xs,
    lineHeight: 1.4,
    color: theme.accent2,
    backgroundColor: theme.surface2,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    overflowWrap: 'anywhere'
});

const UntaggedChip = styledComponent('span', {
    fontSize: theme.fontSize.xs,
    color: theme.textFaint,
    fontFamily: theme.fontMono
});

export type AssetBrowserProps = {
    browser: ResultAssetsBrowserState;
    /** Comfy API root used to build absolute result media URLs. */
    baseUrl: string;
    /** Called when a card is activated (Gallery opens viewer; picker copies). */
    onOpenAsset: (asset: ResultAsset) => void;
    /** Prefix for all data-testid values ('gallery' or 'asset-picker'). */
    testIdPrefix?: string;
    /** Optional workflow id → display name map for card metadata. */
    workflowNames?: Record<string, string>;
    /** Disable card activation while the caller is busy (picker copying). */
    busy?: boolean;
    /** Identity of the asset currently being copied (picker busy affordance). */
    busyAssetKey?: string | null;
    /**
     * Presentation mode. Defaults to 'thumbs' so AssetPickerDialog keeps its
     * existing image-only grid unchanged; Gallery explicitly passes its own
     * independent list/thumbs state (defaulting to list there).
     */
    view?: OutputViewMode;
};

const AssetCard: React.FC<{
    asset: ResultAsset;
    baseUrl: string;
    prefix: string;
    workflowNames?: Record<string, string>;
    onOpen: (asset: ResultAsset) => void;
    busy: boolean;
    busyAssetKey: string | null;
    variant: OutputViewMode;
}> = ({ asset, baseUrl, prefix, workflowNames, onOpen, busy, busyAssetKey, variant }) => {
    const key = resultAssetKey(asset);
    const mediaUrl = resultAssetMediaUrl(baseUrl, asset);
    const title = asset.title?.trim() || `${asset.generationId} #${asset.resultIndex + 1}`;
    const workflowLabel = workflowNames?.[asset.workflowId] ?? asset.workflowId;
    const tags = asset.result.tags ?? [];
    const isBusyAsset = busyAssetKey === key;
    const mediaTestId = `${prefix}-media-${key}`;

    const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
        // Nested audio controls handle their own keys; only the card itself
        // activates on Enter/Space.
        if (event.target !== event.currentTarget) return;
        if (busy) return;
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onOpen(asset);
        }
    };

    // Shared media/metadata nodes keep both views' activation semantics,
    // media kinds, metadata and data-testid contract identical.
    const mediaNode =
        asset.result.type === 'image' ? (
            <CardImage
                src={mediaUrl}
                alt={title}
                loading="lazy"
                draggable={false}
                data-testid={mediaTestId}
            />
        ) : asset.result.type === 'video' ? (
            <CardVideo
                src={mediaUrl}
                muted
                preload="metadata"
                playsInline
                data-testid={mediaTestId}
            />
        ) : (
            <CardAudio
                src={mediaUrl}
                controls
                preload="metadata"
                onClick={(event) => event.stopPropagation()}
                data-testid={mediaTestId}
            />
        );
    const titleNode = (
        <CardTitle title={title} data-testid={`${prefix}-title-${key}`}>
            {title}
        </CardTitle>
    );
    const workflowNode = <CardMeta data-testid={`${prefix}-workflow-${key}`}>{workflowLabel}</CardMeta>;
    const dateNode = (
        <CardMeta>
            <time dateTime={asset.createdDate} data-testid={`${prefix}-date-${key}`}>
                {asset.createdDate}
            </time>
        </CardMeta>
    );
    const kindNode = (
        <CardMeta data-testid={`${prefix}-kind-${key}`}>
            {asset.result.type} · {asset.result.mimeType} · {formatByteSize(asset.result.size)}
        </CardMeta>
    );
    const tagsNode = (
        <CardTags data-testid={`${prefix}-tags-${key}`}>
            {tags.length > 0 ? (
                tags.map((tag, index) => (
                    <TagChip key={`${tag}-${index}`} data-testid={`${prefix}-tag-${key}-${index}`}>
                        {tag}
                    </TagChip>
                ))
            ) : (
                <UntaggedChip data-testid={`${prefix}-untagged-${key}`}>untagged</UntaggedChip>
            )}
        </CardTags>
    );

    const activationProps = {
        role: 'button' as const,
        tabIndex: busy ? -1 : 0,
        'aria-disabled': busy ? true : undefined,
        'aria-label': `Open asset ${title}`,
        onClick: () => {
            if (!busy) onOpen(asset);
        },
        onKeyDown: handleKeyDown,
        'data-testid': `${prefix}-card-${key}`,
        'data-asset-key': key,
        'data-busy': isBusyAsset ? 'true' : undefined,
        'data-view': variant
    };

    if (variant === 'list') {
        return (
            <ListRow {...activationProps} busy={busy}>
                <ListMediaFrame>{mediaNode}</ListMediaFrame>
                <ListInfo>
                    {titleNode}
                    <ListMetaLine>
                        {workflowNode}
                        {dateNode}
                        {kindNode}
                    </ListMetaLine>
                    {tagsNode}
                </ListInfo>
            </ListRow>
        );
    }

    return (
        <Card {...activationProps} busy={busy}>
            <MediaFrame>{mediaNode}</MediaFrame>
            {titleNode}
            {workflowNode}
            {dateNode}
            {kindNode}
            {tagsNode}
        </Card>
    );
};

export const AssetBrowser: React.FC<AssetBrowserProps> = ({
    browser,
    baseUrl,
    onOpenAsset,
    testIdPrefix = 'assets',
    workflowNames,
    busy = false,
    busyAssetKey = null,
    view = 'thumbs'
}) => {
    const prefix = testIdPrefix;
    const isMobile = useMediaQuery('(max-width: 767px)');
    const showErrorOnly = browser.error !== null && browser.results.length === 0;

    return (
        <BrowserRoot data-testid={`${prefix}-browser`} data-view={view}>
            {/* Search keeps the same two-field criteria model in Gallery and picker:
                free text (q) and comma-separated tags (AND-combined server-side). */}
            <SearchRow data-testid={`${prefix}-search-row`}>
                <SearchInput
                    type="text"
                    value={browser.searchText}
                    onChange={(event) => browser.setSearchText(event.target.value)}
                    placeholder="Search assets..."
                    aria-label="Search assets"
                    data-testid={`${prefix}-search`}
                />
                <SearchInput
                    type="text"
                    value={browser.tagsText}
                    onChange={(event) => browser.setTagsText(event.target.value)}
                    placeholder="Filter by tags (comma-separated)"
                    aria-label="Filter assets by tags"
                    data-testid={`${prefix}-tags`}
                />
                {(browser.searchText.length > 0 || browser.tagsText.length > 0) && (
                    <ClearButton
                        type="button"
                        onClick={browser.clearFilters}
                        title="Clear search and tag filters"
                        data-testid={`${prefix}-clear-filters`}
                    >
                        Clear
                    </ClearButton>
                )}
            </SearchRow>

            {browser.loading ? (
                <StateMessage role="status" data-testid={`${prefix}-loading`}>
                    Loading assets…
                </StateMessage>
            ) : showErrorOnly ? (
                <ErrorBanner role="alert" data-testid={`${prefix}-error`}>
                    <span>Failed to load assets: {browser.error}</span>
                    <RetryButton
                        type="button"
                        onClick={browser.retry}
                        title="Retry loading assets"
                        data-testid={`${prefix}-retry`}
                    >
                        Retry
                    </RetryButton>
                </ErrorBanner>
            ) : browser.results.length === 0 ? (
                <StateMessage data-testid={`${prefix}-empty`}>
                    {browser.hasActiveFilters ? 'No assets match your search.' : 'No assets found.'}
                </StateMessage>
            ) : (
                <>
                    <GridHeader>
                        <ResultCount data-testid={`${prefix}-count`}>
                            Showing {browser.results.length} of {browser.total} assets
                        </ResultCount>
                    </GridHeader>

                    {/* A Load-more failure keeps the loaded grid visible and
                        reports the failure above it. */}
                    {browser.error !== null && (
                        <ErrorBanner role="alert" data-testid={`${prefix}-error`}>
                            <span>Failed to load assets: {browser.error}</span>
                        </ErrorBanner>
                    )}

                    {view === 'list' ? (
                        <List data-testid={`${prefix}-list`} data-view="list">
                            {browser.results.map((asset) => (
                                <AssetCard
                                    key={resultAssetKey(asset)}
                                    asset={asset}
                                    baseUrl={baseUrl}
                                    prefix={prefix}
                                    workflowNames={workflowNames}
                                    onOpen={onOpenAsset}
                                    busy={busy}
                                    busyAssetKey={busyAssetKey}
                                    variant="list"
                                />
                            ))}
                        </List>
                    ) : (
                        <Grid
                            data-testid={`${prefix}-grid`}
                            data-columns={isMobile ? 2 : 4}
                            data-view="thumbs"
                        >
                            {browser.results.map((asset) => (
                                <AssetCard
                                    key={resultAssetKey(asset)}
                                    asset={asset}
                                    baseUrl={baseUrl}
                                    prefix={prefix}
                                    workflowNames={workflowNames}
                                    onOpen={onOpenAsset}
                                    busy={busy}
                                    busyAssetKey={busyAssetKey}
                                    variant="thumbs"
                                />
                            ))}
                        </Grid>
                    )}

                    {/* Load more is offered exactly while the loaded unique
                        identities are fewer than the server's filtered total. */}
                    {browser.hasMore && (
                        <LoadMoreRow>
                            <LoadMoreButton
                                type="button"
                                onClick={() => void browser.loadMore()}
                                disabled={browser.loadingMore || busy}
                                aria-busy={browser.loadingMore ? true : undefined}
                                data-testid={`${prefix}-load-more`}
                            >
                                {browser.loadingMore ? 'Loading more…' : 'Load more'}
                            </LoadMoreButton>
                        </LoadMoreRow>
                    )}
                </>
            )}
        </BrowserRoot>
    );
};
