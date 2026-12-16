// GenerationsPane — the OUTPUT tab: the workflow's generations list.
// Clicking an item with results opens the full-screen result viewer.
//
// Two presentation modes (toggled from the footer while on this tab):
//
//   LIST  — one SINGLE row per generation: [ X | id (time) | phase | kind | ||| ]
//           the [X] delete control sits at the LEFT edge and the settings
//           grip sits at the FAR RIGHT, after the kind badge.
//   THUMBS — an ordered masonry grid (4 columns, 2 on mobile) with one
//           card per generation: the first result item's media streams
//           straight from the server (no base64 payloads through React),
//           with an overlay bar on top of the image (colored label on the
//           left, status badges at the right) and a labeled Delete button
//           at the bottom-right corner. Cards are dealt round-robin into
//           per-column stacks so the visual reading order is ROW-major —
//           left to right, then down — and the newest generation always
//           sits top-left on the top row (plain CSS column-count fills
//           column-major and buries the newest mid-page).
//
// Shared conventions:
//   - A generation's label is `title ?? id`: a NON-FAILED name click opens
//     the rename edit view (the id itself and every route/asset path stay
//     stable); failed/error names open the error dialog instead (failed
//     generations cannot be renamed). A custom title replaces the id while
//     keeping the time suffix. The name click stops propagation so it never
//     opens the row/card's viewer/error handler.
//   - The id text carries the status purely by color: green = completed
//     image output, accent = completed video output (matching the VIDEO
//     badge), warning = completed audio output (matching AUDIO), red =
//     failed OR completed but produced no items, grey = pending/processing.
//     The generation time stays in brackets next to the id when known.
//   - A pending/processing generation renders the SERVER-owned `phase`
//     (preparing… / spawning… / submitting… / running…) next to the id in
//     LIST rows and inside the THUMB placeholder, so the server's actual
//     orchestration work is visible. Settled rows show no phase chip.
//   - Every generation WITH results carries a media-kind badge (VIDEO /
//     AUDIO / IMAGE) next to the id — the dominant kind of its result
//     items by priority video > audio > image, so a mixed run (a graph
//     emitting an image AND its video interpolation, say) is marked by
//     the highest kind. Runs with no output yet show no badge.
//   - Click behavior: a generation WITH results opens the full-screen
//     result viewer; a FAILED/ERRORED generation (red — including a
//     "completed" run that produced no output) opens the generation ERROR
//     dialog (GenerationErrorDialog), whose "View log" action leads to the
//     existing .log event trail with Copy + retry. A failed run that still
//     captured partial results opens the error dialog too — the terminal
//     error is the thing worth seeing first.
//   - The ||| grip is a PER-GENERATION SETTINGS button at the FAR RIGHT of a
//     LIST row (after the phase/kind badges). Clicking it opens
//     GenerationSettingsDialog for that generation (name, per-image tags, run
//     details) and stops propagation so the row's viewer/error handler never
//     fires. THUMBS cards do not carry the grip.
//   - Delete removes a generation immediately — no confirmation dialog
//     (quick-deleting is the point). It is offered in THUMBS (the labeled
//     button at the card's bottom-right), in LIST ([X] at the row's left
//     edge), and in the result viewer.
// No relative timestamps, no status badges, no result counts (almost
// every generation is 1 item) — the tooltip keeps a glanceable hint (the
// error's first text plus the click affordance); the full trail lives in
// the log dialog.
//
// The editor area scrolls, so no height cap is needed here.
//
// Extracted verbatim from the original CloudTab.tsx OUTPUT tab body.

import React from 'react';
import styled from '@emotion/styled';
import { arrayCreate, arrayEach } from '@presource/core';
import { theme } from '../../../styles';
import type { GenerationPhase, GenerationSummary } from '../../../api';
import type { MediaKind, OutputViewMode } from './utils';
import { generationMediaKind } from './utils';
import { BtnDanger, EmptyHint } from './ui';

// ── Shared rename target ──────────────────────────────────────────────
//
// The generation name is the rename (edit-name) affordance, but ONLY the
// text itself is clickable. The surrounding name element is a flexible
// layout/ellipsis container that stretches across the row (LIST) or the
// card's overlay bar (THUMBS); clicks in its empty space must fall through
// to the row/card (open viewer / log) instead of opening the rename dialog.
const GenNameText = styled('span')({
    cursor: 'pointer'
});

// ── List view ─────────────────────────────────────────────────────────

// Taller row — the extra vertical padding gives the ||| grip room to
// breathe, and alignItems: center keeps every segment vertically centered.
const QueueItemEl = styled('div')({
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    padding: '10px 10px',
    minHeight: 38,
    boxSizing: 'border-box' as const,
    borderRadius: theme.radiusMd,
    border: `1px solid ${theme.border}`,
    marginBottom: 4,
    backgroundColor: theme.surface2
});

// GenMenuGrip — the ||| settings button at the FAR RIGHT of a generation row
// (after the phase/kind badges). Clicking it opens this generation's settings
// dialog (name/tags/run details); the separate divider keeps it visually
// distinct from the metadata while its stopPropagation keeps the row's
// open-viewer/error handler out. The three bars are CSS-drawn so they stay
// crisp at any UI scale — no font glyph to misalign.
const GenMenuGrip = styled('button')({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 20,
    height: 20,
    padding: 0,
    border: `1px solid transparent`,
    borderRadius: theme.radiusSm,
    backgroundColor: 'transparent',
    color: theme.textFaint,
    cursor: 'pointer',
    flex: '0 0 auto',
    transition: `background-color ${theme.transition}, border-color ${theme.transition}`
});

const GenMenuBars = styled('span')({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    // Fixed inner height so the bars sit centered mid-row regardless of
    // the surrounding line-height.
    height: 14
});

const GenMenuBar = styled('span')({
    width: 3,
    height: '100%',
    borderRadius: 1,
    backgroundColor: 'currentColor'
});

// GenDivider — thin vertical divider separating the row's segments
// (grip | id). alignSelf: stretch fills the row's full content height.
const GenDivider = styled('span')({
    width: 1,
    alignSelf: 'stretch',
    backgroundColor: theme.border,
    flex: '0 0 auto'
});

// GenDeleteBtn — compact [X] delete control at the LEFT edge of a LIST row.
// Clicking deletes the generation IMMEDIATELY (no confirmation dialog —
// quick-deleting is the point); BtnDanger supplies the destructive styling
// and the global .sg-danger hover treatment. stopPropagation keeps the click
// from reaching the row's open-viewer/error handler.
const GenDeleteBtn = styled(BtnDanger)({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 20,
    height: 20,
    padding: 0,
    borderRadius: theme.radiusSm,
    fontSize: theme.fontSize.xs,
    fontWeight: 700,
    lineHeight: 1,
    flex: '0 0 auto'
});

const QueueItemName = styled('div')({
    fontSize: theme.fontSize.sm,
    fontWeight: 600,
    color: theme.text,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const,
    flex: '1 1 auto',
    minWidth: 0
});

// ── Server phase badge ────────────────────────────────────────────────
//
// The server owns the run pipeline; a pending/processing generation carries
// the phase it is currently in (preparing → spawning → submitting → running).
// Rendering it turns the old opaque "running…" into the server's actual work.

const PHASE_LABEL: Record<GenerationPhase, string> = {
    preparing: 'preparing…',
    spawning: 'spawning…',
    submitting: 'submitting…',
    running: 'running…',
    completed: 'completed',
    failed: 'failed'
};

/**
 * The phase to render for a generation: only runs the server is still
 * working on (pending/processing) show one — completed/failed keep their
 * color/log behavior. Null when the server did not report a phase.
 */
function activePhase(gen: GenerationSummary): GenerationPhase | null {
    if (gen.status !== 'pending' && gen.status !== 'processing') return null;
    return gen.phase ?? null;
}

// GenPhaseBadge — small muted chip next to the id in LIST rows.
const GenPhaseBadge = styled('span')({
    flex: '0 0 auto',
    fontSize: theme.fontSize.xs,
    fontWeight: 600,
    lineHeight: 1,
    padding: '2px 5px',
    borderRadius: theme.radiusSm,
    color: theme.textDim,
    backgroundColor: theme.surface3,
    border: `1px solid ${theme.border}`,
    whiteSpace: 'nowrap' as const
});

// Rendered only while a phase exists; the data-testid is shared by the list
// badge and the thumbnail placeholder (one view renders at a time).
const GenPhase: React.FC<{ gen: GenerationSummary }> = ({ gen }) => {
    const phase = activePhase(gen);
    if (!phase) return null;
    return (
        <GenPhaseBadge data-testid={`gen-phase-${gen.id}`} title={`Server phase: ${phase}`}>
            {PHASE_LABEL[phase]}
        </GenPhaseBadge>
    );
};

// ── Thumbnail (masonry) view ──────────────────────────────────────────

// ThumbGrid — the ordered-masonry container: a flex ROW of vertical
// column stacks (see ThumbColumn below). Generations are dealt
// round-robin (index % columnCount) into the columns at render time, so
// the visual reading order is ROW-major: item N sits at
// (row floor(N / columnCount), column N % columnCount) — left to right,
// then down, newest at the top-left. Each column packs its own cards
// independently, so mixed aspect ratios keep the masonry look. (CSS
// multi-column counting can't deliver this: it auto-balances each column
// top-to-bottom first — column-major — which buries the newest item
// mid-page.)
const ThumbGrid = styled('div')({
    display: 'flex',
    flexDirection: 'row',
    // Columns track their own heights — never stretch to the tallest.
    alignItems: 'flex-start',
    gap: 8
});

// ThumbColumn — one masonry stack inside the grid. flex: 1 1 0 splits
// the row width evenly across columns; minWidth: 0 lets narrow columns
// shrink without overflowing the container.
const ThumbColumn = styled('div')({
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 0',
    minWidth: 0
});

const ThumbCard = styled('div')({
    // relative — the overlay label/delete bar is positioned over the media.
    position: 'relative',
    breakInside: 'avoid',
    marginBottom: 8,
    borderRadius: theme.radiusMd,
    border: `1px solid ${theme.border}`,
    backgroundColor: theme.surface2,
    overflow: 'hidden',
    transition: `border-color ${theme.transition}`
});

const ThumbMedia = styled('div')({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 72,
    backgroundColor: theme.surface3,
    color: theme.textFaint,
    fontSize: theme.fontSize.xs
});

// ThumbOverlay — the card's top bar, laid over the media itself: label on
// the left, status badges at the right. The dark top-down gradient keeps
// the text readable over any image while fading out before it covers much
// of the media. It's part of the card, so clicks on the bar bubble up to
// the card's open-viewer handler.
const ThumbOverlay = styled('div')({
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    padding: '4px 6px 4px 8px',
    boxSizing: 'border-box' as const,
    background: 'linear-gradient(to bottom, rgba(0, 0, 0, 0.65), rgba(0, 0, 0, 0))'
});

// ThumbDeleteBtn — labeled Delete control at the card's bottom-right
// corner, over the media. It deletes IMMEDIATELY (no confirmation dialog —
// quick-deleting is the point); BtnDanger supplies the compact destructive
// styling and the global .sg-danger hover treatment.
const ThumbDeleteBtn = styled(BtnDanger)({
    position: 'absolute',
    right: 6,
    bottom: 6,
    zIndex: 1,
    padding: '3px 8px',
    fontSize: theme.fontSize.xs,
    lineHeight: 1.2,
    // Over the media there is no overlay gradient to lean on, so a dark pill
    // keeps the label readable against any image.
    backgroundColor: 'rgba(0, 0, 0, 0.55)'
});

const ThumbName = styled('span')({
    fontSize: theme.fontSize.xs,
    fontWeight: 600,
    color: theme.text,
    // Overlays the media — a slight shadow keeps the label readable where
    // the overlay gradient has already faded out.
    textShadow: '0 1px 2px rgba(0, 0, 0, 0.8)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const,
    flex: '1 1 auto',
    minWidth: 0
});

// ── Media-kind badge ──────────────────────────────────────────────────

// KindBadge — the generation's dominant media kind (see
// generationMediaKind: video > audio > image) as a small uppercase chip,
// colored per kind so the OUTPUT list reads at a glance. The soft-tint +
// colored-border recipe mirrors the theme's semantic treatments
// (danger/dangerSoft/dangerBorder); translucent fills stay readable both
// on a list row and over thumb media.
const MEDIA_KIND_STYLE: Record<MediaKind, { color: string; bg: string; border: string }> = {
    video: { color: theme.accent, bg: theme.accentSoft, border: theme.accentRing },
    audio: { color: theme.warning, bg: theme.warningSoft, border: 'rgba(251, 191, 36, 0.35)' },
    image: { color: theme.success, bg: theme.successSoft, border: 'rgba(110, 231, 183, 0.35)' }
};

const KindBadge = styled('span', {
    shouldForwardProp: (prop) => prop !== 'kind'
})<{ kind: MediaKind }>(({ kind }) => ({
    flex: '0 0 auto',
    fontSize: theme.fontSize.xs,
    fontWeight: 700,
    lineHeight: 1,
    textTransform: 'uppercase' as const,
    letterSpacing: '0.05em',
    padding: '3px 5px',
    borderRadius: theme.radiusSm,
    color: MEDIA_KIND_STYLE[kind].color,
    backgroundColor: MEDIA_KIND_STYLE[kind].bg,
    border: `1px solid ${MEDIA_KIND_STYLE[kind].border}`
}));

// GenKindBadge — the badge as rendered against a generation: null kind
// (no results) renders nothing.
const GenKindBadge: React.FC<{ kind: MediaKind | null; genId: string }> = ({ kind, genId }) =>
    kind ? (
        <KindBadge kind={kind} title={`${kind} output`} data-testid={`gen-kind-${genId}`}>
            {kind}
        </KindBadge>
    ) : null;

const MEDIA_STYLE: React.CSSProperties = { display: 'block', width: '100%' };

export type GenerationsPaneProps = {
    generations: GenerationSummary[];
    /** Opens the result viewer positioned at the generation's first result. */
    onOpenViewer: (generationId: string) => void;
    /**
     * Opens the generation error dialog (failed status, or "completed" with
     * no output). Failed row/card/name clicks route here — NEVER to rename or
     * the viewer. The error dialog owns the path onward to the .log trail.
     */
    onShowError: (generationId: string) => void;
    /**
     * Opens the per-generation settings dialog (name, per-image tags, run
     * details) from the LIST row's far-right ||| grip.
     */
    onOpenGenerationSettings: (generationId: string) => void;
    /**
     * Opens the rename edit view for a generation's DISPLAY title. The
     * second argument is the title currently shown (`title ?? id`), used to
     * seed the input (fully selected) — the id itself never changes. Failed
     * entries never reach this callback (they open the error dialog).
     */
    onRenameGeneration: (generationId: string, currentTitle: string) => void;
    /** Deletes a generation immediately (no confirmation — destructive). */
    onDeleteGeneration: (generationId: string) => void;
    /** Presentation mode — compact list rows or the thumbnail grid. */
    view: OutputViewMode;
    /** Narrow screens drop the masonry grid to 2 columns. */
    isMobile: boolean;
    /** Builds the streaming URL for a result item's raw bytes. */
    getResultMediaUrl: (generationId: string, resultIndex: number) => string;
};

export const GenerationsPane: React.FC<GenerationsPaneProps> = ({
    generations,
    onOpenViewer,
    onShowError,
    onOpenGenerationSettings,
    onRenameGeneration,
    onDeleteGeneration,
    view,
    isMobile,
    getResultMediaUrl
}) => {
    if (generations.length === 0) {
        return (
            <div data-testid="results-tab-pane">
                <EmptyHint>No generations yet.</EmptyHint>
            </div>
        );
    }

    if (view === 'thumbs') {
        // Masonry column count — narrow screens drop to 2.
        const columnCount = isMobile ? 2 : 4;
        // Deal generations round-robin into per-column stacks: column =
        // index % columnCount, so consecutive generations sit side by
        // side and the grid reads ROW-major (left→right, top→down) —
        // the newest generation is always the first card of the first
        // column, i.e. the top-left of the top row. arrayCreate(N)
        // yields N slots (undefined), mapped here to one stack each.
        const columns: GenerationSummary[][] = arrayCreate(columnCount).map(() => []);
        arrayEach(generations, ({ index, value }) => {
            columns[index % columnCount].push(value);
        });

        // One thumb card per generation — shared across columns.
        const renderThumb = (gen: GenerationSummary) => {
            const first = gen.resultItems?.[0];
            const hasResults = !!first;
            const noOutput = gen.status === 'completed' && !hasResults;
            const failed = gen.status === 'failed' || noOutput;
            const mediaKind = generationMediaKind(gen);
            // Label color: failed (incl. no-output) keeps danger; a completed
            // VIDEO entry uses the accent color of its VIDEO badge; completed
            // images stay success; pending/processing stay dim. Audio follows
            // its badge warning color when it is the dominant kind.
            const statusColor = failed
                ? theme.danger
                : gen.status === 'completed'
                  ? mediaKind === 'video'
                      ? theme.accent
                      : mediaKind === 'audio'
                        ? theme.warning
                        : theme.success
                  : theme.textDim;
            // Failed/error generations open the GENERATION ERROR dialog
            // (which leads on to the .log trail); successful ones with
            // results open the viewer. A failed run with partial results
            // opens the error dialog too — the terminal error is what needs
            // debugging first.
            const tooltip = failed
                ? `${gen.error ?? 'Completed with no output — treated as failed'} — click to view the error`
                : gen.id;
            return (
                <ThumbCard
                    key={gen.id}
                    data-testid={`gen-thumb-${gen.id}`}
                    style={hasResults || failed ? { cursor: 'pointer' } : undefined}
                    onClick={failed ? () => onShowError(gen.id) : hasResults ? () => onOpenViewer(gen.id) : undefined}
                >
                    {first ? (
                        first.type === 'video' ? (
                            // First frame as the poster — preload
                            // metadata only, never autoplay.
                            <video src={getResultMediaUrl(gen.id, 0)} muted loop playsInline preload="metadata" style={MEDIA_STYLE} />
                        ) : first.type === 'audio' ? (
                            // Inline player; stop propagation so
                            // its controls don't open the viewer.
                            <audio
                                src={getResultMediaUrl(gen.id, 0)}
                                controls
                                preload="metadata"
                                style={MEDIA_STYLE}
                                onClick={(e) => e.stopPropagation()}
                            />
                        ) : (
                            <img src={getResultMediaUrl(gen.id, 0)} alt={gen.id} loading="lazy" style={MEDIA_STYLE} />
                        )
                    ) : (
                        <ThumbMedia>
                            {gen.status === 'processing' || gen.status === 'pending' ? 'running…' : 'no output'}
                        </ThumbMedia>
                    )}
                    <ThumbOverlay>
                        <ThumbName title={tooltip} style={{ color: statusColor }}>
                            <GenNameText
                                data-testid={`gen-rename-${gen.id}`}
                                // Non-failed: rename affordance (stop the card's
                                // open-viewer handler and seed the edit view with
                                // the current display title). Failed: the error
                                // dialog — failed generations can never be renamed.
                                onClick={(e) => {
                                    e.stopPropagation();
                                    if (failed) onShowError(gen.id);
                                    else onRenameGeneration(gen.id, gen.title ?? gen.id);
                                }}
                            >
                                {gen.title ?? gen.id}
                                {gen.generatedTime && (
                                    <span style={{ color: theme.textFaint, fontWeight: 400 }}> ({gen.generatedTime})</span>
                                )}
                            </GenNameText>
                        </ThumbName>
                        {/* Server-owned phase — one chip per card while the
                            server is still preparing/spawning/submitting/
                            running the generation. */}
                        <GenPhase gen={gen} />
                        <GenKindBadge kind={mediaKind} genId={gen.id} />
                    </ThumbOverlay>
                    {/* Delete — bottom-right, immediate (no confirmation).
                        stopPropagation keeps the click from opening the viewer
                        or the error dialog. */}
                    <ThumbDeleteBtn
                        className="sg-danger"
                        title="Delete this generation"
                        data-testid={`gen-delete-${gen.id}`}
                        onClick={(e) => {
                            e.stopPropagation();
                            onDeleteGeneration(gen.id);
                        }}
                    >
                        Delete
                    </ThumbDeleteBtn>
                </ThumbCard>
            );
        };

        return (
            <div data-testid="results-tab-pane">
                <ThumbGrid data-testid="results-thumb-grid">
                    {columns.map((column, columnIndex) => (
                        <ThumbColumn key={columnIndex} data-testid={`results-thumb-column-${columnIndex}`}>
                            {column.map(renderThumb)}
                        </ThumbColumn>
                    ))}
                </ThumbGrid>
            </div>
        );
    }

    return (
        <div data-testid="results-tab-pane">
            {generations.map((gen) => {
                const hasResults = (gen.resultItems?.length ?? 0) > 0;
                // A run the server marks completed but that produced NO output
                // items (image/video) is de facto failed — the pod finished
                // cleanly yet the graph emitted nothing (bypassed node, bad
                // output config, ...). Show it red, with the reason in the
                // tooltip since there's no status text anymore.
                const noOutput = gen.status === 'completed' && !hasResults;
                const failed = gen.status === 'failed' || noOutput;
                const mediaKind = generationMediaKind(gen);
                // Status by color: failed (incl. output-less "completion") is
                // danger; a completed VIDEO entry uses the accent color of its
                // VIDEO badge; completed images stay success; audio follows
                // its badge warning color; pending/processing stays grey.
                const statusColor = failed
                    ? theme.danger
                    : gen.status === 'completed'
                      ? mediaKind === 'video'
                          ? theme.accent
                          : mediaKind === 'audio'
                            ? theme.warning
                            : theme.success
                      : theme.textDim;
                // Click target: failed/error → the generation ERROR dialog
                // (whose View log action leads to the .log trail); completed
                // with results → the result viewer.
                const tooltip = failed
                    ? `${gen.error ?? 'Completed with no output — treated as failed'} — click to view the error`
                    : gen.id;
                return (
                    <QueueItemEl
                        key={gen.id}
                        data-testid={`gen-item-${gen.id}`}
                        style={
                            hasResults || failed
                                ? {
                                      cursor: 'pointer',
                                      transition: `border-color ${theme.transition}`
                                  }
                                : undefined
                        }
                        onClick={failed ? () => onShowError(gen.id) : hasResults ? () => onOpenViewer(gen.id) : undefined}
                    >
                        {/* Delete — LEFT edge, immediate (no confirmation).
                            stopPropagation keeps the click from opening the
                            viewer or the error dialog. */}
                        <GenDeleteBtn
                            type="button"
                            className="sg-danger"
                            title="Delete this generation"
                            aria-label={`Delete generation ${gen.id}`}
                            data-testid={`gen-delete-${gen.id}`}
                            onClick={(e) => {
                                e.stopPropagation();
                                onDeleteGeneration(gen.id);
                            }}
                        >
                            X
                        </GenDeleteBtn>
                        <QueueItemName title={tooltip} style={{ color: statusColor }}>
                            <GenNameText
                                data-testid={`gen-rename-${gen.id}`}
                                // Non-failed: rename affordance (stop the row's
                                // open-viewer handler and seed the edit view with
                                // the current display title). Failed: the error
                                // dialog — failed generations can never be renamed.
                                onClick={(e) => {
                                    e.stopPropagation();
                                    if (failed) onShowError(gen.id);
                                    else onRenameGeneration(gen.id, gen.title ?? gen.id);
                                }}
                            >
                                {gen.title ?? gen.id}
                                {gen.generatedTime && (
                                    <span style={{ color: theme.textFaint, fontWeight: 400 }}>
                                        {' '}
                                        ({gen.generatedTime})
                                    </span>
                                )}
                            </GenNameText>
                        </QueueItemName>
                        {/* The server's current phase while the run is pending —
                            spawning / submitting / running are visible here. */}
                        <GenPhase gen={gen} />
                        <GenKindBadge kind={mediaKind} genId={gen.id} />
                        {/* Settings grip — FAR RIGHT, after the phase/kind
                            badges (the requested position). It stops the click
                            from reaching the row's open-viewer/error handler
                            and opens THIS generation's settings dialog. */}
                        <GenDivider />
                        <GenMenuGrip
                            type="button"
                            className="sg-hover"
                            aria-label={`Generation ${gen.id} settings`}
                            title="Generation settings"
                            data-testid={`gen-settings-${gen.id}`}
                            onClick={(e) => {
                                e.stopPropagation();
                                onOpenGenerationSettings(gen.id);
                            }}
                        >
                            <GenMenuBars aria-hidden>
                                <GenMenuBar />
                                <GenMenuBar />
                                <GenMenuBar />
                            </GenMenuBars>
                        </GenMenuGrip>
                    </QueueItemEl>
                );
            })}
        </div>
    );
};
