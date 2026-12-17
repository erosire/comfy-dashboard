// ResultViewer — full-screen image/video modal for generation results.
//
// Keyboard: ESC closes, ←/↑ previous, →/↓ next. Touch: vertical swipes
// (up = next, down = prev) are the primary mobile gesture; horizontal ones
// mirror the on-screen ‹ › arrows. Fully opaque on mobile — the media goes
// edge to edge.
//
// Intrinsic media size: while an image/video result is displayed, a small
// bottom-left overlay reports its REAL pixel dimensions — image
// naturalWidth×naturalHeight on load, video videoWidth×videoHeight on
// loadedmetadata. The value is display-only (read from the loaded element; no
// server-side decoding), lives inside the click-stopped viewer content so it
// never closes/reveals the viewer, and resets on every entry navigation until
// the next media loads. On mobile it is lifted above the revealed bottom
// rerun/delete controls.
//
// Focus is grabbed once on mount (the parent renders this component only
// while the viewer is open) so keyboard navigation works immediately — an
// effect, not a ref callback, so later re-renders don't re-steal focus
// from the ‹ › buttons after clicking them.
//
// Viewer actions (optional, dashboard-wired):
//   - Workflow dropdown (top-left): picks WHERE the viewed image is fed
//     by Fork / the rerun buttons — "Default" uses the viewed image's own
//     prompt; every other entry is a saved workflow that declares Inputs —
//     the viewed image's base64 data stream is written into an in-memory
//     copy of that workflow's marked Input fields (Data URI / Universal Data
//     Input widgets). Selection only; the target workflow is never modified.
//   - "Fork" (right of the dropdown): saves a new workflow — with
//     "Default", a verbatim copy of the viewed image's snapshotted prompt;
//     with an Input workflow selected, a copy of THAT workflow with the
//     viewed image fed into its Input fields. (Internally still the
//     fork-workflow callback / viewer-fork-workflow test id.)
//   - New + GPU-labeled pod buttons + Auto (bottom bar): rerun — New opens
//     the GPU picker dialog and asks the server to spawn a pod on the picked
//     GPU, each pod button reuses that server-listed pod, Auto (right end,
//     visible only while a pod exists) lets the SERVER pick the least-loaded
//     pod. Every rerun sends the viewed generation id (sourceGenerationId);
//     with a dropdown target armed they send the fed document instead. They
//     mirror the footer's generation controls, and the generation saves on
//     the workflow being viewed.
//   - Mobile: the X (top-right) is the ONLY always-visible control. The
//     first tap anywhere else reveals the dropdown, Fork, rerun/pod bar,
//     arrows and Delete; it must not close the viewer. Delete is a
//     QUICK-DELETE: it reports the current generationId and the parent
//     removes it immediately (no confirmation dialog) and advances the
//     viewer to the next available entry.
//
// Extracted from the original CloudTab.tsx viewer modal.

import React from 'react';
import { styledComponent } from '@presource/react';
import { CloseIcon } from '@rightless/icons';
import { theme } from '../../../styles';
import { Btn, BtnDanger, BtnPrimary, PodButton, PodQueueBadge } from './ui';
import {
    POD_RING_TRACK,
    VIEWER_SWIPE_THRESHOLD_PX,
    getViewerAudioMuted,
    podButtonLabel,
    podButtonQueueBadge,
    podLetter,
    setViewerAudioMuted,
    type PodEntry,
    type ViewerEntry
} from './utils';

export type ResultViewerProps = {
    isMobile: boolean;
    /** Total number of viewable entries (arrows render only when > 1). */
    entriesCount: number;
    /** The currently displayed entry. */
    current?: ViewerEntry;
    /** Zero-based flattened index — used for the image alt text. */
    currentIndex: number;
    /** Streaming URL for the current entry's bytes. */
    mediaUrl: string | null;
    onClose: () => void;
    onNavigate: (delta: 1 | -1) => void;
    /** Spawned cloud pods — each renders as a GPU-labeled rerun button. */
    pods?: PodEntry[];
    /** Open the GPU picker — the picked GPU starts a server-side run that
     *  spawns a pod and reruns the viewed generation. */
    onGenerate?: () => void;
    /** Rerun the viewed generation on an existing server-listed pod. */
    onPodGenerate?: (pod: PodEntry) => void;
    /** Let the SERVER pick the least-loaded pod for the rerun. */
    onAutoGenerate?: () => void;
    /**
     * Fork the viewed image's prompt into a new workflow — with "Default"
     * a verbatim copy of its prompt; with an Input workflow selected, a
     * copy of that workflow with the viewed image fed into its Inputs.
     */
    onForkWorkflow?: () => void;
    /**
     * Saved workflows that declare Input markings (meta.inputFields
     * non-empty) — the preview dropdown lists them next to "Default".
     */
    inputTargets?: { id: string; name: string }[];
    /**
     * Currently selected dropdown target — null means "Default" (rerun
     * the viewed image's own prompt). Selection only; nothing fires
     * until a rerun button is pressed.
     */
    inputTargetId?: string | null;
    /** Change the dropdown selection. */
    onInputTargetChange?: (workflowId: string | null) => void;
    /**
     * Mobile-only Delete (bottom-right, revealed with the rest of the
     * chrome): reports the CURRENT entry's generationId. This is a
     * quick-delete — the parent removes the generation immediately (no
     * confirmation dialog) and drops it from the viewer snapshot so the
     * next available entry is shown.
     */
    onDeleteGeneration?: (generationId: string) => void;
    /** True while an action resolves (disables the action buttons). */
    actionBusy?: boolean;
    /**
     * Opt-in desktop Delete (Gallery has no separate desktop OUTPUT row/card
     * delete). Defaults false so Workflows Preview keeps its existing
     * desktop chrome unchanged; still uses the same quick-delete callback.
     */
    desktopDelete?: boolean;
    /**
     * Optional per-entry metadata block (Gallery retains its title/workflow/
     * date/tag presentation inside the reused universal viewer). Omitted by
     * Workflows Preview, so its layout is unchanged.
     */
    entryInfo?: React.ReactNode;
};

// Mobile Delete dock — anchored bottom-right. The rerun bar (below) yields
// the right 100px on mobile so the destructive control never sits on top of
// the pod buttons, even when that bar wraps on a narrow screen.
const ViewerMobileDeleteDock = styledComponent('div', {
    position: 'absolute',
    right: 12,
    bottom: 20,
    zIndex: 1
});

// Desktop Delete dock (Gallery opt-in) — mirror of the mobile dock.
const ViewerDesktopDeleteDock = styledComponent('div', {
    position: 'absolute',
    right: 20,
    bottom: 20,
    zIndex: 1
});

// Gallery entry metadata panels — desktop centered along the top, mobile
// beneath the close button and away from the action cluster.
const ViewerInfoPanelDesktop = styledComponent('div', {
    position: 'absolute',
    top: 12,
    left: '50%',
    transform: 'translateX(-50%)',
    zIndex: 1,
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    maxWidth: '48vw',
    minWidth: 0,
    padding: '6px 10px',
    boxSizing: 'border-box',
    borderRadius: theme.radiusMd,
    border: '1px solid rgba(255,255,255,0.25)',
    backgroundColor: 'rgba(0,0,0,0.55)',
    color: '#fff'
});

const ViewerInfoPanelMobile = styledComponent('div', {
    position: 'absolute',
    top: 60,
    left: 12,
    right: 60,
    zIndex: 1,
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    minWidth: 0,
    padding: '6px 10px',
    boxSizing: 'border-box',
    borderRadius: theme.radiusMd,
    border: '1px solid rgba(255,255,255,0.25)',
    backgroundColor: 'rgba(0,0,0,0.55)',
    color: '#fff'
});

// Intrinsic-dimension label — bottom-left INSIDE the click-stopped
// viewer-content (a click on it must not close/reveal the viewer). The base
// recipe is shared; mobile is lifted above the revealed bottom rerun bar and
// Delete dock (bottom: 84) instead of sitting on their controls.
const VIEWER_SIZE_LABEL_STYLE = {
    position: 'absolute' as const,
    left: 4,
    zIndex: 2,
    padding: '3px 8px',
    borderRadius: theme.radiusSm,
    backgroundColor: 'rgba(0,0,0,0.6)',
    color: '#ffffff',
    fontFamily: theme.fontMono,
    fontSize: theme.fontSize.xs,
    lineHeight: 1.4,
    // Display-only: never intercept viewer gestures/clicks.
    pointerEvents: 'none' as const
};

const ViewerSizeLabel = styledComponent('div', {
    ...VIEWER_SIZE_LABEL_STYLE,
    bottom: 4
});

const ViewerMobileSizeLabel = styledComponent('div', {
    ...VIEWER_SIZE_LABEL_STYLE,
    bottom: 84
});

export const ResultViewer: React.FC<ResultViewerProps> = ({
    isMobile,
    entriesCount,
    current,
    currentIndex,
    mediaUrl,
    onClose,
    onNavigate,
    pods = [],
    onGenerate,
    onPodGenerate,
    onAutoGenerate,
    onForkWorkflow,
    inputTargets = [],
    inputTargetId = null,
    onInputTargetChange,
    onDeleteGeneration,
    actionBusy = false,
    desktopDelete = false,
    entryInfo
}) => {
    const rootRef = React.useRef<HTMLDivElement>(null);
    // Touch-start point for swipe navigation (null while no gesture is live).
    const touchRef = React.useRef<{ x: number; y: number } | null>(null);
    // Mobile chrome starts HIDDEN (except the top-right X): dropdown, Fork,
    // rerun/pod bar, arrows and Delete appear on the first tap anywhere else.
    // One-way reveal per viewer mount — the viewer unmounts on close, so no
    // reset or persistence is needed. Desktop ignores this flag entirely.
    const [mobileOptionsVisible, setMobileOptionsVisible] = React.useState(false);
    const optionsVisible = !isMobile || mobileOptionsVisible;
    // Real pixel dimensions of the currently displayed media. Cleared on every
    // entry change (generation/result or URL), then filled by the element's
    // own load/metadata event — never computed or fetched server-side.
    const [intrinsicSize, setIntrinsicSize] = React.useState<{ width: number; height: number } | null>(null);
    // Include the owning workflow in the entry key: Gallery results can hold
    // the same generationId/resultIndex pair under two different workflows.
    const currentEntryKey = current
        ? `${current.workflowId ?? ''}:${current.generationId}:${current.resultIndex}`
        : null;
    React.useEffect(() => {
        // Reset before the next media has loaded: showing the PREVIOUS item's
        // dimensions over freshly navigated media would be wrong.
        setIntrinsicSize(null);
    }, [currentEntryKey, mediaUrl]);

    // Guard both intrinsic events: jsdom/older engines can report 0 for an
    // unloaded element, which must not render "0 × 0".
    const reportIntrinsicSize = React.useCallback((width: number, height: number) => {
        if (width > 0 && height > 0) setIntrinsicSize({ width, height });
    }, []);
    // Reveal helper used by both the backdrop and the edge-to-edge content:
    // on mobile the first tap only reveals; it never closes the viewer.
    const revealMobileOptions = React.useCallback(() => {
        if (isMobile) setMobileOptionsVisible(true);
    }, [isMobile]);
    // Auto is a server-side placement: render it while any server-listed pod
    // exists. The least-loaded choice is NOT computed in the browser.
    const hasReadyPod = pods.length > 0;
    // Only images can feed workflow Inputs (the base64 data stream).
    const canFeedInputs = current?.type === 'image';
    // Name of the selected Input workflow — arming context for the rerun
    // buttons' tooltips (null while "Default" is selected).
    const inputTargetName = inputTargetId
        ? (inputTargets.find((t) => t.id === inputTargetId)?.name ?? null)
        : null;

    // Focus the modal when it opens so keyboard navigation works.
    React.useEffect(() => {
        rootRef.current?.focus();
    }, []);

    return (
        <div
            ref={rootRef}
            style={{
                position: 'fixed',
                inset: 0,
                zIndex: 2000,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                // Fully opaque on mobile — the image goes edge to edge.
                backgroundColor: isMobile ? '#000' : 'rgba(0,0,0,0.85)',
                // Swipes are handled manually; block pull-to-refresh
                // and page scroll leaking from behind the modal.
                touchAction: 'none'
            }}
            onClick={() => {
                // Mobile: the first tap on the backdrop reveals the hidden
                // chrome and NEVER closes the viewer (only X closes). Desktop
                // keeps the existing backdrop-close behavior.
                if (isMobile) {
                    revealMobileOptions();
                    return;
                }
                onClose();
            }}
            onKeyDown={(e) => {
                if (e.key === 'Escape') onClose();
                if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    onNavigate(-1);
                }
                if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                    e.preventDefault();
                    onNavigate(1);
                }
            }}
            onTouchStart={(e) => {
                // Don't hijack gestures on the media player controls.
                if (e.target instanceof HTMLVideoElement || e.target instanceof HTMLAudioElement) {
                    touchRef.current = null;
                    return;
                }
                const t = e.touches[0];
                touchRef.current = { x: t.clientX, y: t.clientY };
            }}
            onTouchEnd={(e) => {
                const start = touchRef.current;
                touchRef.current = null;
                if (!start) return;
                const t = e.changedTouches[0];
                const dx = t.clientX - start.x;
                const dy = t.clientY - start.y;
                const absX = Math.abs(dx);
                const absY = Math.abs(dy);
                if (Math.max(absX, absY) < VIEWER_SWIPE_THRESHOLD_PX) return;
                // Vertical swipes (up = next, down = prev) are the
                // primary mobile gesture; horizontal ones mirror the
                // on-screen ‹ › arrows.
                if (absY >= absX) onNavigate(dy < 0 ? 1 : -1);
                else onNavigate(dx < 0 ? 1 : -1);
            }}
            data-testid="viewer-root"
            tabIndex={0}
        >
            {/* Left arrow — hidden with the rest of the mobile chrome until
                the reveal tap. */}
            {optionsVisible && entriesCount > 1 && (
                <button
                    onClick={(e) => {
                        e.stopPropagation();
                        onNavigate(-1);
                    }}
                    style={{
                        position: 'absolute',
                        left: 20,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        width: 44,
                        height: 44,
                        borderRadius: '50%',
                        border: '1px solid rgba(255,255,255,0.3)',
                        backgroundColor: 'rgba(255,255,255,0.1)',
                        color: '#fff',
                        fontSize: 20,
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        transition: 'background-color 0.15s',
                        zIndex: 1
                    }}
                    title="Previous"
                >
                    ‹
                </button>
            )}

            {/* Content — edge to edge on mobile, framed on desktop.
                On mobile a tap on the media itself REVEALS the hidden chrome
                (and never closes the viewer); stopPropagation keeps the
                backdrop handler out either way. */}
            <div
                onClick={(e) => {
                    e.stopPropagation();
                    revealMobileOptions();
                }}
                data-testid="viewer-content"
                style={
                    isMobile
                        ? {
                              position: 'relative' as const,
                              width: '100vw',
                              height: '100dvh',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center'
                          }
                        : {
                              position: 'relative' as const,
                              maxWidth: '85vw',
                              maxHeight: '85vh',
                              display: 'flex',
                              flexDirection: 'column',
                              alignItems: 'center',
                              gap: 12
                          }
                }
            >
                {mediaUrl && current?.type === 'image' ? (
                    <img
                        // Remount per item so the new media loads cleanly.
                        key={`${current.workflowId ?? ''}:${current.generationId}:${current.resultIndex}`}
                        src={mediaUrl}
                        alt={`Result ${currentIndex + 1}`}
                        draggable={false}
                        // Intrinsic pixel size once the browser decoded the
                        // image — the label is display-only (no server decode).
                        onLoad={(e) =>
                            reportIntrinsicSize(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)
                        }
                        style={{
                            // objectFit contain preserves the aspect
                            // ratio; on mobile the box is the full
                            // viewport so the image is as large as it
                            // can possibly be (letterboxed as needed).
                            maxWidth: isMobile ? '100vw' : '85vw',
                            maxHeight: isMobile ? '100dvh' : '80vh',
                            objectFit: 'contain',
                            borderRadius: isMobile ? 0 : theme.radiusMd,
                            boxShadow: isMobile ? 'none' : '0 4px 24px rgba(0,0,0,0.5)'
                        }}
                    />
                ) : mediaUrl && current?.type === 'video' ? (
                    <video
                        // Remount per item so the new media loads cleanly.
                        key={`${current.workflowId ?? ''}:${current.generationId}:${current.resultIndex}`}
                        src={mediaUrl}
                        controls
                        autoPlay
                        loop
                        // Generated previews start muted so opening a result
                        // never unexpectedly plays audio. Once the user
                        // unmutes (or re-mutes) via the native controls, the
                        // session memory in utils/viewer-audio.ts keeps the
                        // choice for every video remounted after this one —
                        // until the browser refresh resets it to muted.
                        muted={getViewerAudioMuted()}
                        // The native mute toggle fires volumechange — capture
                        // the resulting mute state so the next remounted
                        // video (per-item key above) starts with it.
                        onVolumeChange={(e) => setViewerAudioMuted(e.currentTarget.muted)}
                        // Intrinsic pixel size from the video metadata.
                        onLoadedMetadata={(e) =>
                            reportIntrinsicSize(e.currentTarget.videoWidth, e.currentTarget.videoHeight)
                        }
                        style={{
                            maxWidth: isMobile ? '100vw' : '85vw',
                            maxHeight: isMobile ? '100dvh' : '80vh',
                            borderRadius: isMobile ? 0 : theme.radiusMd,
                            boxShadow: isMobile ? 'none' : '0 4px 24px rgba(0,0,0,0.5)'
                        }}
                    />
                ) : mediaUrl && current?.type === 'audio' ? (
                    <audio
                        // Remount per item so the new media loads cleanly.
                        key={`${current.workflowId ?? ''}:${current.generationId}:${current.resultIndex}`}
                        src={mediaUrl}
                        controls
                        autoPlay
                        style={{
                            width: isMobile ? '90vw' : 480
                        }}
                    />
                ) : null}
                {/* Intrinsic dimension overlay — bottom-left inside the
                    click-stopped content; rendered only once the media has
                    reported a real (non-zero) size. `×` matches the app's
                    label style. */}
                {intrinsicSize &&
                    (isMobile ? (
                        <ViewerMobileSizeLabel data-testid="viewer-size">
                            {intrinsicSize.width} × {intrinsicSize.height}
                        </ViewerMobileSizeLabel>
                    ) : (
                        <ViewerSizeLabel data-testid="viewer-size">
                            {intrinsicSize.width} × {intrinsicSize.height}
                        </ViewerSizeLabel>
                    ))}
            </div>

            {/* Right arrow — hidden with the rest of the mobile chrome until
                the reveal tap. */}
            {optionsVisible && entriesCount > 1 && (
                <button
                    onClick={(e) => {
                        e.stopPropagation();
                        onNavigate(1);
                    }}
                    style={{
                        position: 'absolute',
                        right: 20,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        width: 44,
                        height: 44,
                        borderRadius: '50%',
                        border: '1px solid rgba(255,255,255,0.3)',
                        backgroundColor: 'rgba(255,255,255,0.1)',
                        color: '#fff',
                        fontSize: 20,
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        transition: 'background-color 0.15s',
                        zIndex: 1
                    }}
                    title="Next"
                >
                    ›
                </button>
            )}

            {/* Close affordance: explicit close button on mobile (there's
                little tappable backdrop around an edge-to-edge image),
                keyboard hint on desktop. The inline SVG close glyph replaces
                the ✕ font glyph. */}
            {isMobile ? (
                <button
                    onClick={(e) => {
                        // X is the one always-visible control: stop the tap
                        // from reaching the root reveal handler — it ONLY
                        // closes the viewer.
                        e.stopPropagation();
                        onClose();
                    }}
                    aria-label="Close"
                    data-testid="viewer-close"
                    style={{
                        position: 'absolute',
                        top: 12,
                        right: 12,
                        width: 40,
                        height: 40,
                        borderRadius: '50%',
                        border: '1px solid rgba(255,255,255,0.3)',
                        backgroundColor: 'rgba(0,0,0,0.55)',
                        color: '#fff',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        zIndex: 1
                    }}
                >
                    {/* 18px box — matches the former font-size: 18 glyph */}
                    <CloseIcon size={18} />
                </button>
            ) : (
                <div
                    style={{
                        position: 'absolute',
                        top: 20,
                        right: 20,
                        color: 'rgba(255,255,255,0.5)',
                        fontSize: theme.fontSize.xs
                    }}
                >
                    ESC to close · arrows to navigate
                </div>
            )}

            {/* Optional per-entry metadata (Gallery title/workflow/date/tags).
                Kept click-stopped (and mobile-reveal aware) so inspecting it
                never closes the viewer or interferes with the backdrop. */}
            {entryInfo && (isMobile ? (
                <ViewerInfoPanelMobile
                    data-testid="viewer-entry-info"
                    onClick={(e) => {
                        e.stopPropagation();
                        revealMobileOptions();
                    }}
                >
                    {entryInfo}
                </ViewerInfoPanelMobile>
            ) : (
                <ViewerInfoPanelDesktop
                    data-testid="viewer-entry-info"
                    onClick={(e) => e.stopPropagation()}
                >
                    {entryInfo}
                </ViewerInfoPanelDesktop>
            ))}

            {/* Top-left action cluster — the preview workflow dropdown
                ("Default" uses the viewed image's own prompt; a workflow
                with Inputs arms feeding the viewed image's base64 stream
                into an in-memory copy of that workflow — the target is
                never modified), then "Fork" at its right: with
                "Default" it saves a verbatim copy of the image's prompt;
                with a target selected it saves a copy of THAT workflow
                with the image fed into its Input fields. Hidden on mobile
                until the reveal tap. */}
            {optionsVisible && ((inputTargets.length > 0 && onInputTargetChange) || onForkWorkflow) && (
                <div
                    onClick={(e) => e.stopPropagation()}
                    style={{
                        position: 'absolute',
                        top: 12,
                        left: 12,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        maxWidth: 'calc(100vw - 24px)',
                        flexWrap: 'wrap',
                        zIndex: 1
                    }}
                >
                    {inputTargets.length > 0 && onInputTargetChange && (
                        <select
                            value={inputTargetId ?? 'default'}
                            onChange={(e) => {
                                const workflowId = e.target.value;
                                onInputTargetChange(workflowId === 'default' ? null : workflowId);
                            }}
                            onClick={(e) => e.stopPropagation()}
                            disabled={actionBusy}
                            title={
                                canFeedInputs
                                    ? 'Where this image is fed — Default uses the image\'s own ' +
                                      "prompt; a workflow with Inputs uses an in-memory copy of it with this image's " +
                                      'base64 stream fed into its marked Data URI (Universal Data Input) fields'
                                    : 'Only image results can feed workflow Inputs (the selection is kept until you run on an image)'
                            }
                            data-testid="viewer-input-workflow"
                            style={{
                                padding: '6px 10px',
                                borderRadius: theme.radiusMd,
                                border: '1px solid rgba(255,255,255,0.3)',
                                backgroundColor: 'rgba(0,0,0,0.55)',
                                color: '#fff',
                                fontSize: theme.fontSize.sm,
                                fontWeight: 600,
                                cursor: actionBusy ? 'not-allowed' : 'pointer',
                                opacity: actionBusy ? 0.55 : 1,
                                maxWidth: '45vw'
                            }}
                        >
                            <option value="default" style={{ backgroundColor: '#111' }}>
                                Default
                            </option>
                            {inputTargets.map((target) => (
                                <option key={target.id} value={target.id} style={{ backgroundColor: '#111' }}>
                                    {target.name}
                                </option>
                            ))}
                        </select>
                    )}
                    {onForkWorkflow && (
                        <button
                            onClick={(e) => {
                                e.stopPropagation();
                                onForkWorkflow();
                            }}
                            disabled={actionBusy}
                            title={
                                inputTargetName
                                    ? `Save a copy of "${inputTargetName}" with this image fed into its ` +
                                      'Input fields as a new workflow'
                                    : "Save a copy of this image's prompt as a new workflow"
                            }
                            data-testid="viewer-fork-workflow"
                            style={{
                                padding: '6px 14px',
                                borderRadius: theme.radiusMd,
                                border: '1px solid rgba(255,255,255,0.3)',
                                backgroundColor: 'rgba(0,0,0,0.55)',
                                color: '#fff',
                                fontSize: theme.fontSize.sm,
                                fontWeight: 600,
                                cursor: actionBusy ? 'not-allowed' : 'pointer',
                                opacity: actionBusy ? 0.55 : 1,
                                display: 'flex',
                                alignItems: 'center',
                                gap: 6
                            }}
                        >
                            Fork
                        </button>
                    )}
                </div>
            )}

            {/* Rerun controls — bottom bar: New (opens the GPU picker; the
                server starts a run with placement 'new'), one GPU-labeled
                button per server-listed pod to New's right (reuses that pod),
                then Auto at the right end (the SERVER picks the least-loaded
                pod; visible only while a pod exists). Mirrors the footer's
                New/pod/Auto styling: loading ring while jobs are in flight,
                settled-state border colors; every pod uses the native ComfyUI
                websocket transport. Hidden on mobile until the reveal tap. */}
            {optionsVisible && onGenerate && (
                <div
                    onClick={(e) => e.stopPropagation()}
                    style={{
                        position: 'absolute',
                        // Mobile: leave the right 100px to the revealed Delete
                        // dock so the bottom-right destructive control never
                        // overlaps the pod buttons. Desktop keeps the centered
                        // bar unchanged.
                        bottom: 20,
                        left: isMobile ? 12 : '50%',
                        right: isMobile ? 100 : undefined,
                        transform: isMobile ? 'none' : 'translateX(-50%)',
                        display: 'flex',
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 8,
                        flexWrap: 'wrap',
                        maxWidth: isMobile ? 'none' : '90vw',
                        padding: '8px 14px',
                        borderRadius: theme.radiusMd,
                        border: '1px solid rgba(255,255,255,0.25)',
                        backgroundColor: 'rgba(0,0,0,0.55)',
                        zIndex: 1
                    }}
                >
                    <BtnPrimary
                        className="sg-primary"
                        onClick={onGenerate}
                        disabled={actionBusy}
                        title={
                            inputTargetName
                                ? `Spawn a new cloud pod — feeds this image into "${inputTargetName}"'s ` +
                                  'Inputs and runs that copy (the generation saves on this workflow)'
                                : "Spawn a new cloud pod and regenerate with this image's prompt"
                        }
                        data-testid="viewer-generate"
                    >
                        +
                    </BtnPrimary>
                    {pods.map((p) => {
                        // The server-reported queue is the ONLY in-flight
                        // source — mirrors FooterActions.
                        const inFlight = p.queue.length;
                        const isLoading = inFlight > 0;
                        const letter = podLetter(p.podNumber);
                        const isDisabled = actionBusy;
                        // Match the footer's run-state border colors while
                        // the overlaid badge carries the separate queue count.
                        const borderColor = isLoading
                            ? POD_RING_TRACK
                            : p.run.status === 'error'
                              ? theme.dangerBorder
                              : p.run.status === 'done'
                                ? theme.success
                                : theme.border;
                        return (
                            <PodButton
                                key={p.id}
                                className={isLoading ? 'sg-hover sg-ring-loading' : 'sg-hover'}
                                onClick={() => onPodGenerate?.(p)}
                                disabled={isDisabled}
                                title={
                                    inFlight > 0
                                        ? `Pod ${letter} — ${inFlight} job${inFlight !== 1 ? 's' : ''} ` +
                                          `in flight on ${p.pod_url} — click to queue ` +
                                          (inputTargetName
                                              ? `the fed run ("${inputTargetName}")`
                                              : "this image's prompt")
                                        : inputTargetName
                                          ? `Feed this image into "${inputTargetName}"'s Inputs — ` +
                                            `queue the run on ${p.pod_url} (the generation saves on this workflow)`
                                          : `Queue this image's prompt on ${p.pod_url}`
                                }
                                borderStyle="solid"
                                borderColor={borderColor}
                                data-testid={`viewer-pod-generate-${p.podNumber}`}
                                data-transport="websocket"
                            >
                                {podButtonLabel(p, inFlight)}
                                {podButtonQueueBadge(p, inFlight) && (
                                    <PodQueueBadge data-testid={`viewer-pod-queue-badge-${p.podNumber}`}>
                                        {podButtonQueueBadge(p, inFlight)}
                                    </PodQueueBadge>
                                )}
                            </PodButton>
                        );
                    })}
                    {/* Auto — server-side placement (the request says only
                        "auto"); rendered only while a server-listed pod exists. */}
                    {onAutoGenerate && hasReadyPod && (
                        <Btn
                            className="sg-hover"
                            onClick={onAutoGenerate}
                            disabled={actionBusy}
                            title={
                                inputTargetName
                                    ? `Feed this image into "${inputTargetName}"'s Inputs — ` +
                                      'run on the least-loaded pod (chosen by the server; ' +
                                      'the generation saves on this workflow)'
                                    : "Queue this image's prompt on the least-loaded pod — chosen by the server"
                            }
                            data-testid="viewer-auto-generate"
                        >
                            Auto
                        </Btn>
                    )}
                </div>
            )}

            {/* Delete — quick-delete (no confirmation dialog) reporting the
                current generationId; the parent deletes that exact source
                generation and advances/closes the viewer. Mobile renders it
                inside the revealed chrome; desktop renders it only when the
                caller opts in (Gallery has no separate desktop row delete). */}
            {optionsVisible && onDeleteGeneration && current && (isMobile || desktopDelete) && (
                isMobile ? (
                    <ViewerMobileDeleteDock data-testid="viewer-delete-dock">
                        <BtnDanger
                            className="sg-danger"
                            title="Delete this generation and all of its results"
                            data-testid="viewer-delete"
                            onClick={(e) => {
                                // Do not independently close/reveal — Delete
                                // is a normal option tap (the reveal is on).
                                e.stopPropagation();
                                onDeleteGeneration(current.generationId);
                            }}
                        >
                            Delete
                        </BtnDanger>
                    </ViewerMobileDeleteDock>
                ) : (
                    <ViewerDesktopDeleteDock data-testid="viewer-delete-desktop-dock">
                        <BtnDanger
                            className="sg-danger"
                            title="Delete this generation and all of its results"
                            data-testid="viewer-delete"
                            onClick={(e) => {
                                e.stopPropagation();
                                onDeleteGeneration(current.generationId);
                            }}
                        >
                            Delete
                        </BtnDanger>
                    </ViewerDesktopDeleteDock>
                )
            )}
        </div>
    );
};
