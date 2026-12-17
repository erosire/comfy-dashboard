// FooterActions — the dashboard's footer fragment, one row regardless of
// the active content tab:
//
//   Left  — a single OUTPUT view toggle ("List" ⇄ "Thumbs") for the
//           generations pane.
//   Right — the generation controls, now shown on EVERY tab (PROMPT /
//           JSON / OUTPUT): the primary New button (opens the GPU picker
//           dialog — the picked GPU asks the server to spawn a fresh pod),
//           one GPU-labeled button per server-listed pod (run on that pod),
//           then the "Auto" placement at the very end (the SERVER picks the
//           least-loaded pod; visible only while a pod exists). Example row:
//           [+][4090][4090 + badge 3][6000 + badge 1][Auto].
//
// Pod buttons appear when GET /v1/comfy/cloud lists the pod (the server owns
// spawning), labeled with the GPU name plus the queued job count badge while
// busy ("3" = three jobs in flight). Circular ring = jobs in flight; colored
// border = last settled result. Button LIVENESS is owned by the server
// pod-list poll in usePods (a pod whose socket the server stopped holding
// simply disappears — no client-side probing).

import React from 'react';
import { styledComponent } from '@presource/react';
import { theme } from '../../../styles';
import { Btn, BtnPrimary, PodButton, PodQueueBadge } from './ui';
import {
    POD_RING_TRACK,
    podButtonLabel,
    podButtonQueueBadge,
    podLetter,
    type EditorContentTab,
    type OutputViewMode,
    type PodEntry
} from './utils';

// Shared footer row layout for the editor footer and the Gallery footer.
const FooterRow = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap'
});

export type OutputViewToggleProps = {
    /** Current presentation mode. */
    view: OutputViewMode;
    onViewChange: (view: OutputViewMode) => void;
};

// Reusable List/Thumbs single-toggle control — shared by the Workflows OUTPUT
// footer (workflow-scoped generations pane) and the Gallery footer (global
// result assets). The displayed label names the CURRENT mode; clicking flips
// to the other one, preserving the original FooterActions contract.
export const OutputViewToggle: React.FC<OutputViewToggleProps> = ({ view, onViewChange }) => (
    <Btn
        className="sg-hover"
        onClick={() => onViewChange(view === 'list' ? 'thumbs' : 'list')}
        title={view === 'list' ? 'Switch to thumbnail grid view' : 'Switch to list view'}
        data-testid="output-view-toggle"
        style={{
            padding: '3px 10px',
            fontSize: theme.fontSize.xs,
            fontWeight: 600
        }}
    >
        {view === 'list' ? 'List' : 'Thumbs'}
    </Btn>
);

export type GalleryFooterActionsProps = {
    view: OutputViewMode;
    onViewChange: (view: OutputViewMode) => void;
};

// Gallery footer intentionally shows ONLY the shared view toggle — the
// editor-scoped +/pod/Auto generation controls live inside the asset viewer,
// never in this footer.
export const GalleryFooterActions: React.FC<GalleryFooterActionsProps> = ({ view, onViewChange }) => (
    <FooterRow data-testid="gallery-footer">
        <OutputViewToggle view={view} onViewChange={onViewChange} />
    </FooterRow>
);

export type FooterActionsProps = {
    pods: PodEntry[];
    /** The loaded node count — New, Auto and pod buttons need a workflow. */
    nodeCount: number;
    onPodGenerate: (pod: PodEntry) => void;
    /** Open the GPU picker (GpuSelectDialog) — the picked GPU starts a run. */
    onGenerate: () => void;
    /** Ask the server to place the run on the least-loaded pod. */
    onAutoGenerate: () => void;
    /** Active content tab controls whether the OUTPUT-only view toggle renders. */
    contentTab: EditorContentTab;
    /** OUTPUT-tab presentation mode (list vs thumbnail grid). */
    outputView: OutputViewMode;
    onOutputViewChange: (view: OutputViewMode) => void;
};

export const FooterActions: React.FC<FooterActionsProps> = ({
    pods,
    nodeCount,
    onPodGenerate,
    onGenerate,
    onAutoGenerate,
    contentTab,
    outputView,
    onOutputViewChange
}) => {
    // Auto is a server-side placement: the button only needs to know that a
    // server-listed pod exists. The least-loaded choice is NOT computed here.
    const hasReadyPod = pods.length > 0;
    return (
        <FooterRow>
            {/* The list/thumbnail control belongs only to the OUTPUT page;
                PROMPT and JSON use the footer space exclusively for generation actions. */}
            {contentTab === 'results' && (
                <OutputViewToggle view={outputView} onViewChange={onOutputViewChange} />
            )}

            <div style={{ flex: '1 1 auto' }} />

            {/* Right: New, the pod buttons, then Auto — generation controls
                are available on every tab. New opens the GPU picker dialog
                (GpuSelectDialog); the picked GPU sends placement 'new' to the
                run endpoint, and the server spawns the pod. Wrapped in an
                arrow — the handler takes NO argument (the click event is not
                a rerun intent). */}
            <BtnPrimary
                className="sg-primary"
                onClick={() => onGenerate()}
                disabled={nodeCount === 0}
                title={nodeCount === 0 ? 'Load a workflow first' : 'Spawn a new cloud pod and generate'}
            >
                +
            </BtnPrimary>

            {/* API-provided GPU labels with a numeric queue badge: reuse that
                server-listed pod for the next run. */}
            {pods.map((p) => {
                // The server-reported queue (GET /v1/comfy/cloud) is the
                // ONLY in-flight source — nothing is counted client-side.
                const inFlight = p.queue.length;
                const isLoading = inFlight > 0;
                const letter = podLetter(p.podNumber);
                const isDisabled = nodeCount === 0;
                // Keep the settled run state and active queue state visible in
                // the styled button while leaving the badge to show only N.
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
                        onClick={() => onPodGenerate(p)}
                        disabled={isDisabled}
                        title={
                            inFlight > 0
                                ? `Pod ${letter} (ComfyUI websocket) — ${inFlight} job${inFlight !== 1 ? 's' : ''} ` +
                                  `in flight on ${p.pod_url} — click to queue another`
                                : `Queue a new generation on ${p.pod_url} over the ComfyUI websocket`
                        }
                        borderStyle="solid"
                        borderColor={borderColor}
                        data-testid={`pod-generate-${p.podNumber}`}
                        data-transport="websocket"
                    >
                        {podButtonLabel(p, inFlight)}
                        {podButtonQueueBadge(p, inFlight) && (
                            <PodQueueBadge data-testid={`pod-queue-badge-${p.podNumber}`}>
                                {podButtonQueueBadge(p, inFlight)}
                            </PodQueueBadge>
                        )}
                    </PodButton>
                );
            })}

            {/* AUTO: server-side placement — the request says only "auto" and
                the server picks the least-loaded pod. Renders only while a
                server-listed pod exists; with no pods there's nothing to
                balance. Wrapped in an arrow — the handler's optional first
                param is a rerun intent, NOT the click event. */}
            {hasReadyPod && (
                <Btn
                    className="sg-hover"
                    onClick={() => onAutoGenerate()}
                    disabled={nodeCount === 0}
                    title={
                        nodeCount === 0
                            ? 'Load a workflow first'
                            : 'Run on the least-loaded pod — chosen by the server'
                    }
                    data-testid="auto-generate"
                >
                    Auto
                </Btn>
            )}
        </FooterRow>
    );
};
