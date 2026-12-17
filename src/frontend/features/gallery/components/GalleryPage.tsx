// GalleryPage — top-level Gallery asset browser page.
//
// Reached from the sidebar's Gallery icon (WorkflowDashboard local page state;
// no router). Lists ALL generated result assets through the shared
// useResultAssets model with no media-type restriction, so untagged assets and
// image/video/audio kinds all appear initially. Search resets pagination in the
// shared model; clicking a card opens the shared ResultViewer (Preview parity)
// for that exact asset identity.
//
// View state: Gallery's own view (list by default, thumbs optional) is
// controlled by WorkflowDashboard's independent galleryView state; the footer
// only renders the shared List/Thumbs toggle. A standalone GalleryPage also
// defaults to list and accepts an explicit `view` prop for deterministic
// view rendering without touching the shared AssetBrowser thumbs default used
// by the image-only AssetPickerDialog.

import React from 'react';
import styled from '@emotion/styled';
import { styledComponent } from '@presource/react';
import { theme } from '../../../styles';
import {
    deleteGeneration as deleteGenerationApi,
    type ResultAsset,
    type WorkflowMeta
} from '../../../api';
import { formatByteSize } from '../../workflow/components/utils/pod-utils';
import { useMediaQuery } from '../../workflow/components/utils/useMediaQuery';
import type {
    OutputViewMode,
    PodEntry,
    ViewerAssetTarget
} from '../../workflow/components/utils';
import { ResultViewer } from '../../workflow/components/ResultViewer';
import { AssetBrowser } from './AssetBrowser';
import {
    resultAssetKey,
    resultAssetMediaUrl,
    resultAssetToActionTarget,
    resultAssetToViewerEntry,
    useResultAssets
} from './useResultAssets';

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

// ── Viewer metadata presentation (retained Gallery title/workflow/date/tags) ──

const ViewerInfoTitle = styledComponent('div', {
    fontSize: theme.fontSize.sm,
    fontWeight: 600,
    color: '#ffffff',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap'
});

const ViewerInfoSubtitle = styledComponent('div', {
    fontSize: theme.fontSize.xs,
    color: 'rgba(255, 255, 255, 0.72)',
    fontFamily: theme.fontMono,
    overflowWrap: 'anywhere'
});

const ViewerInfoMeta = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    fontSize: theme.fontSize.xs,
    color: 'rgba(255, 255, 255, 0.72)',
    fontFamily: theme.fontMono
});

const ViewerInfoTag = styledComponent('span', {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '1px 6px',
    fontSize: theme.fontSize.xs,
    color: '#ffffff',
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
    border: '1px solid rgba(255, 255, 255, 0.25)',
    borderRadius: theme.radiusSm
});

/**
 * Action wiring owned by WorkflowDashboard. Every callback receives the exact
 * `(workflowId, generationId, resultIndex)` target captured synchronously when
 * the user clicked, so navigation or editor-selection changes during an async
 * action can never redirect it to another asset/workflow.
 */
export type GalleryViewerActions = {
    actionBusy: boolean;
    /**
     * Synchronous busy read for same-frame click races (parent ref flips
     * before React commits the actionBusy prop). Optional for standalone
     * harnesses that only drive the actionBusy boolean.
     */
    isActionBusy?: () => boolean;
    pods: PodEntry[];
    inputTargets: { id: string; name: string }[];
    inputTargetId: string | null;
    onInputTargetChange: (workflowId: string | null) => void;
    onGenerate: (target: ViewerAssetTarget) => void;
    onPodGenerate: (target: ViewerAssetTarget, pod: PodEntry) => void;
    onAutoGenerate: (target: ViewerAssetTarget) => void;
    /**
     * Fork the target asset; `onCreated` runs after the new workflow was
     * accepted and before selection/page transition so the viewer can close.
     * Resolves true on success; failures alert and resolve false.
     */
    onForkWorkflow: (target: ViewerAssetTarget, onCreated: () => void) => Promise<boolean>;
    /** Delete the target generation; resolves true only after server accept. */
    onDeleteGeneration: (target: ViewerAssetTarget) => Promise<boolean>;
};

type GalleryViewerState = {
    open: boolean;
    /** Snapshot of the currently loaded Gallery results at open time. */
    assets: ResultAsset[];
    index: number;
};

const CLOSED_VIEWER: GalleryViewerState = { open: false, assets: [], index: 0 };

export type GalleryPageProps = {
    /** Comfy API root (ends in /v1/comfy). */
    baseUrl: string;
    /** Saved workflow metadata used to show workflow display names. */
    workflows?: WorkflowMeta[];
    /** Presentation mode — standalone default is list. */
    view?: OutputViewMode;
    /** WorkflowDashboard-owned Preview action wiring. */
    viewerActions?: GalleryViewerActions;
};

export const GalleryPage: React.FC<GalleryPageProps> = ({
    baseUrl,
    workflows = [],
    view = 'list',
    viewerActions
}) => {
    // Shared listing/search/pagination state — fixedType omitted so the
    // initial load is the unfiltered collection.
    const browser = useResultAssets({ baseUrl });
    const isMobile = useMediaQuery('(max-width: 767px)');
    const [viewer, setViewer] = React.useState<GalleryViewerState>(CLOSED_VIEWER);
    const [deleteBusy, setDeleteBusy] = React.useState(false);
    const deleteBusyRef = React.useRef(false);
    const mountedRef = React.useRef(true);
    // Current rendered parent busy flag for event-handler closures safe across
    // async state transitions (our ref is updated on every render).
    const viewerBusyRef = React.useRef(false);
    viewerBusyRef.current = viewerActions?.actionBusy ?? false;

    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const workflowNames = React.useMemo<Record<string, string>>(() => {
        const names: Record<string, string> = {};
        for (const workflow of workflows) names[workflow.id] = workflow.name;
        return names;
    }, [workflows]);

    // ── Viewer navigation over the loaded Gallery results ─────────────
    // Snapshot the loaded results at open time; navigation wraps exactly like
    // Preview. Each entry keeps its own workflowId so its media URL and every
    // action address that asset's true source workflow.
    const openAsset = React.useCallback(
        (asset: ResultAsset) => {
            const loaded = browser.results;
            const key = resultAssetKey(asset);
            const index = loaded.findIndex((item) => resultAssetKey(item) === key);
            if (index === -1) return;
            setViewer({ open: true, assets: loaded, index });
        },
        [browser.results]
    );

    const closeViewer = React.useCallback(() => setViewer(CLOSED_VIEWER), []);

    const navigateViewer = React.useCallback((delta: 1 | -1) => {
        setViewer((prev) => {
            const total = prev.assets.length;
            if (!prev.open || total === 0) return prev;
            return { ...prev, index: (prev.index + delta + total) % total };
        });
    }, []);

    // Drop every viewer entry (all sibling result indices) belonging to the
    // deleted source generation. If the current entry was deleted, advance to
    // the next retained entry (clamped to the last one) or close when none
    // remain; if another entry was current, keep it selected.
    const removeViewerGeneration = React.useCallback((workflowId: string, generationId: string) => {
        setViewer((prev) => {
            if (!prev.open) return prev;
            const current = prev.assets[prev.index];
            const matches = (asset: ResultAsset) =>
                asset.workflowId === workflowId && asset.generationId === generationId;
            const remaining = prev.assets.filter((asset) => !matches(asset));
            if (remaining.length === prev.assets.length) return prev;
            if (remaining.length === 0) return CLOSED_VIEWER;
            const currentKey = current ? resultAssetKey(current) : null;
            const retainedCurrentIndex = remaining.findIndex(
                (asset) => resultAssetKey(asset) === currentKey
            );
            if (retainedCurrentIndex !== -1) {
                return { ...prev, assets: remaining, index: retainedCurrentIndex };
            }
            const remainingBefore = prev.assets.slice(0, prev.index).filter((asset) => !matches(asset)).length;
            return {
                ...prev,
                assets: remaining,
                index: Math.min(remainingBefore, remaining.length - 1)
            };
        });
    }, []);

    const currentAsset = viewer.open ? viewer.assets[viewer.index] : undefined;
    const currentEntry = currentAsset ? resultAssetToViewerEntry(currentAsset) : undefined;
    const currentMediaUrl = currentAsset ? resultAssetMediaUrl(baseUrl, currentAsset) : null;

    // ── Target-capturing viewer actions ──────────────────────────────

    const handleViewerGenerate = React.useCallback(() => {
        if (!currentAsset || !viewerActions) return;
        viewerActions.onGenerate(resultAssetToActionTarget(currentAsset));
    }, [currentAsset, viewerActions]);

    const handleViewerPodGenerate = React.useCallback(
        (pod: PodEntry) => {
            if (!currentAsset || !viewerActions) return;
            viewerActions.onPodGenerate(resultAssetToActionTarget(currentAsset), pod);
        },
        [currentAsset, viewerActions]
    );

    const handleViewerAutoGenerate = React.useCallback(() => {
        if (!currentAsset || !viewerActions) return;
        viewerActions.onAutoGenerate(resultAssetToActionTarget(currentAsset));
    }, [currentAsset, viewerActions]);

    const handleViewerFork = React.useCallback(async () => {
        if (!currentAsset || !viewerActions) return;
        // Capture the full source identity before awaiting bytes/fetches.
        const target = resultAssetToActionTarget(currentAsset);
        await viewerActions.onForkWorkflow(target, () => setViewer(CLOSED_VIEWER));
    }, [currentAsset, viewerActions]);

    const removeGenerationAssets = browser.removeGenerationAssets;
    const handleViewerDelete = React.useCallback(
        (generationId: string) => {
            const asset = currentAsset;
            if (!asset || asset.generationId !== generationId) return;
            if (deleteBusyRef.current) return;
            // Preview parity: Delete is ignored while another viewer action
            // (run/Fork) is in flight. Check both the latest rendered busy ref
            // and the parent's synchronous getter so a same-frame click before
            // React commits the new prop is still guarded.
            if (viewerBusyRef.current || viewerActions?.isActionBusy?.()) return;
            // Capture the complete target synchronously — a later navigation or
            // editor selection change cannot alter this delete.
            const target = resultAssetToActionTarget(asset);
            deleteBusyRef.current = true;
            setDeleteBusy(true);
            void (async () => {
                let deleted = false;
                try {
                    if (viewerActions?.onDeleteGeneration) {
                        deleted = await viewerActions.onDeleteGeneration(target);
                    } else {
                        // Standalone fallback (outside the dashboard store):
                        // same endpoint + alert contract as the wired path.
                        try {
                            await deleteGenerationApi(baseUrl, target.workflowId, target.generationId);
                            deleted = true;
                        } catch (err: unknown) {
                            const message = err instanceof Error ? err.message : String(err);
                            alert(`Failed to delete generation: ${message}`);
                            deleted = false;
                        }
                    }
                } catch (err: unknown) {
                    const message = err instanceof Error ? err.message : String(err);
                    alert(`Failed to delete generation: ${message}`);
                    deleted = false;
                }
                try {
                    if (!mountedRef.current || !deleted) return;
                    // Server delete removes the whole source generation (all
                    // result indices). removeGenerationAssets drops the loaded
                    // siblings synchronously, shifts the cursor, then
                    // reconciles the truthful filtered total; await it so the
                    // delete busy state covers the whole operation. A
                    // reconciliation failure is handled inside the hook via
                    // the recoverable reload/error state — never as a failed
                    // DELETE.
                    const reconciliation = removeGenerationAssets(
                        target.workflowId,
                        target.generationId
                    );
                    removeViewerGeneration(target.workflowId, target.generationId);
                    await reconciliation;
                } finally {
                    deleteBusyRef.current = false;
                    if (mountedRef.current) setDeleteBusy(false);
                }
            })();
        },
        [currentAsset, viewerActions, baseUrl, removeGenerationAssets, removeViewerGeneration]
    );

    // Gallery metadata inside the universal viewer (Keep old asset-viewer-*
    // presentation ids while the controls use ResultViewer's viewer-* ids).
    const viewerInfo = currentAsset
        ? (() => {
              const title =
                  currentAsset.title?.trim() ||
                  `${currentAsset.generationId} #${currentAsset.resultIndex + 1}`;
              const workflowLabel = workflowNames[currentAsset.workflowId] ?? currentAsset.workflowId;
              const tags = currentAsset.result.tags ?? [];
              return (
                  <>
                      <ViewerInfoTitle data-testid="asset-viewer-title">{title}</ViewerInfoTitle>
                      <ViewerInfoSubtitle data-testid="asset-viewer-workflow">
                          {workflowLabel}
                      </ViewerInfoSubtitle>
                      <ViewerInfoMeta>
                          <span data-testid="asset-viewer-date">{currentAsset.createdDate}</span>
                          <span data-testid="asset-viewer-kind">
                              {currentAsset.result.type} · {currentAsset.result.mimeType} ·{' '}
                              {formatByteSize(currentAsset.result.size)}
                          </span>
                          {tags.length > 0 ? (
                              tags.map((tag, index) => (
                                  <ViewerInfoTag
                                      key={`${tag}-${index}`}
                                      data-testid={`asset-viewer-tag-${index}`}
                                  >
                                      {tag}
                                  </ViewerInfoTag>
                              ))
                          ) : (
                              <span data-testid="asset-viewer-untagged">untagged</span>
                          )}
                      </ViewerInfoMeta>
                  </>
              );
          })()
        : null;

    const actionBusy = (viewerActions?.actionBusy ?? false) || deleteBusy;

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
                onOpenAsset={openAsset}
                testIdPrefix="gallery"
                workflowNames={workflowNames}
                view={view}
            />
            {viewer.open && currentAsset && currentEntry && (
                <ResultViewer
                    isMobile={isMobile}
                    entriesCount={viewer.assets.length}
                    current={currentEntry}
                    currentIndex={viewer.index}
                    mediaUrl={currentMediaUrl}
                    onClose={closeViewer}
                    onNavigate={navigateViewer}
                    pods={viewerActions?.pods ?? []}
                    onGenerate={viewerActions ? handleViewerGenerate : undefined}
                    onPodGenerate={viewerActions ? handleViewerPodGenerate : undefined}
                    onAutoGenerate={viewerActions ? handleViewerAutoGenerate : undefined}
                    onForkWorkflow={viewerActions?.onForkWorkflow ? handleViewerFork : undefined}
                    inputTargets={viewerActions?.inputTargets ?? []}
                    inputTargetId={viewerActions?.inputTargetId ?? null}
                    onInputTargetChange={viewerActions?.onInputTargetChange}
                    onDeleteGeneration={handleViewerDelete}
                    desktopDelete
                    actionBusy={actionBusy}
                    entryInfo={viewerInfo}
                />
            )}
        </GalleryRoot>
    );
};
