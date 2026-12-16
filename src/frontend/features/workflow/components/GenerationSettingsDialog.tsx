// GenerationSettingsDialog — per-generation settings opened from the OUTPUT
// list row's ||| grip (the grip sits at the FAR RIGHT, after the kind badge).
//
// One modal owns the entry's editable surface:
//   - DISPLAY NAME (the same `title ?? id` label the OUTPUT pane renders).
//     Failed generations — including a "completed" run that produced no
//     output — are read-only here: their row/name click opens the error
//     dialog instead (see GenerationErrorDialog), and this dialog repeats
//     that rule by never rendering the name input for them.
//   - TAGS, per IMAGE result item. A generation can emit several images (and
//     mixed kinds), so each image result gets its own comma-separated tag
//     input keyed by its `resultIndex` in `generation.resultItems`. Video and
//     audio results are not tag-editable: the tag API/request scope is
//     images.
//   - RUN DETAILS from the GenerationSummary already on hand (status/phase,
//     created/completed timestamps, duration, pod, prompt id, result count) —
//     no extra fetch and no raw workflow JSON.
//
// Save semantics (implemented in the dialog, awaited by the parent):
//   - Only CHANGED fields are submitted. The title follows the existing
//     rename rule (trimmed; blank means "keep the current title" — the
//     stand-alone rename dialog treats blank as cancel too).
//   - Tags are submitted per changed result index via one PUT per result,
//     with the server's normalization mirrored locally for early feedback:
//     trim, drop empties, dedupe case-insensitively (first spelling wins),
//     max 16 tags, max 64 Unicode scalar values per tag (code points, so an
//     astral character counts once). Server validation errors still surface
//     because the API call is awaited and its message is shown here.
//   - The dialog closes only after every update resolves. On failure it stays
//     open with an explicit error; updates that already succeeded were
//     mirrored into store state by the caller, so nothing silently disappears.
//
// Restore semantics (snapshot fetch orchestrated in the parent, awaited here):
//   - The footer's far-LEFT Restore button APPLIES the settings target
//     generation's stored snapshot to the workflow editor state — the same
//     lossless prompt source Fork copies. It is UI-only: nothing is written to
//     the backend, and no new workflow is created. The user reviews the
//     restored graph and persists it with the workflow editor's own Save.
//   - Save in THIS footer stays scoped to the generation name/tags; it is
//     never turned into a workflow persistence operation.
//   - Save stays at the far right; Cancel is gone because the backdrop/Escape
//     dismissal already covers it.
//   - Restore is async and mutually exclusive with Save: both buttons are
//     disabled while either runs, and each handler re-checks the busy flags so
//     a queued click cannot start a second concurrent action.
//   - The dialog closes only after a successful restore (so the user can use
//     the workflow editor); a rejected restore keeps it open with an explicit
//     restore error.

import React from 'react';
import { styledComponent } from '@presource/react';
import { theme } from '../../../styles';
import type { GenerationSummary } from '../../../api';
import { Btn, BtnPrimary } from './ui';

// ── Tag input normalization ────────────────────────────────────────────
//
// Mirrors the server's contract for early feedback (the server remains the
// authority and may still reject a value — that error is surfaced verbatim by
// the save handler). Exported for focused unit tests.
export const GENERATION_TAG_MAX_COUNT = 16;
// Max tag length in Unicode scalar values (code points), matching the server.
// A JS string's `.length` counts UTF-16 code units and would over-count astral
// characters, so validation must use Array.from(...).length.
export const GENERATION_TAG_MAX_LENGTH = 64;

export type NormalizedGenerationTags = {
    tags: string[];
    /** Human-readable validation message, or null when the input is valid. */
    error: string | null;
};

export function normalizeGenerationTags(input: string): NormalizedGenerationTags {
    // Commas are UI separators, never part of a tag (the backend rejects a
    // literal comma inside a tag). Each segment is trimmed and empty segments
    // are dropped, so " a, , b " becomes ['a', 'b'].
    const entries = input
        .split(',')
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0);

    const tags: string[] = [];
    const seen = new Set<string>();
    for (const tag of entries) {
        // Length is counted in Unicode scalar values (code points), not JS
        // UTF-16 code units: the server's 64-character cap counts a single
        // astral character (e.g. an emoji/surrogate pair) as ONE, so
        // `Array.from` must decide acceptance here. Using `.length` would
        // wrongly reject 33+ emoji that the server accepts.
        if (Array.from(tag).length > GENERATION_TAG_MAX_LENGTH) {
            return {
                tags: [],
                error: `Tags must be ${GENERATION_TAG_MAX_LENGTH} characters or fewer.`
            };
        }
        // Case-insensitive dedupe preserving the first spelling and order —
        // exactly what the server persists.
        const key = tag.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        tags.push(tag);
    }

    if (tags.length > GENERATION_TAG_MAX_COUNT) {
        return {
            tags: [],
            error: `A result can have at most ${GENERATION_TAG_MAX_COUNT} tags.`
        };
    }
    return { tags, error: null };
}

// Order-sensitive comparison against the tags currently on the result item.
// The server returns tags in persisted order, so an unchanged input compares
// equal and the result's PUT is skipped.
function tagsEqual(a: string[], b: string[]): boolean {
    return a.length === b.length && a.every((tag, index) => tag === b[index]);
}

// A generation the OUTPUT pane treats as failed: an explicit failed status OR
// a "completed" run with no result items (de facto failure — the graph emitted
// nothing). Used for the name read-only rule; tags remain editable because a
// failed run may still have captured partial image results.
function isFailedGeneration(generation: GenerationSummary): boolean {
    return (
        generation.status === 'failed' ||
        (generation.status === 'completed' && (generation.resultItems?.length ?? 0) === 0)
    );
}

// ── Layout primitives ─────────────────────────────────────────────────

const SettingsOverlay = styledComponent('div', {
    position: 'fixed',
    inset: 0,
    zIndex: 1000,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.5)'
});

// Solid base surface (theme.bg) so the dashboard cannot show through the
// modal — same convention as the rename/log dialogs. The cast exposes the ref
// Emotion forwards at runtime: the panel takes initial focus (tabIndex -1) so
// real Escape keydowns start INSIDE the modal and bubble through the overlay's
// handler even when the opener (the ||| grip) still had focus.
const SettingsPanel = styledComponent('div', {
    backgroundColor: theme.bg,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusLg,
    padding: 20,
    width: 'min(560px, 92vw)',
    maxHeight: '90vh',
    overflowY: 'auto',
    boxSizing: 'border-box',
    boxShadow: '0 8px 32px rgba(0,0,0,0.4)'
}) as unknown as React.ForwardRefExoticComponent<
    React.RefAttributes<HTMLDivElement> & React.HTMLAttributes<HTMLDivElement>
>;

const SettingsTitle = styledComponent('div', {
    fontSize: theme.fontSize.sm,
    fontWeight: 600,
    color: theme.text,
    marginBottom: 4
});

const SettingsSection = styledComponent('div', {
    borderTop: `1px solid ${theme.border}`,
    paddingTop: 12,
    marginTop: 12
});

const SettingsSectionTitle = styledComponent('div', {
    fontSize: theme.fontSize.xs,
    fontWeight: 700,
    textTransform: 'uppercase',
    letterSpacing: '0.05em',
    color: theme.textDim,
    marginBottom: 8
});

// Cast mirrors SettingsInput: styledComponent's default prop type is
// HTMLAttributes, which does not expose label-specific `htmlFor`, though it is
// forwarded to the DOM label at runtime.
const SettingsFieldLabel = styledComponent('label', {
    display: 'block',
    fontSize: theme.fontSize.xs,
    color: theme.textDim,
    marginBottom: 4
}) as unknown as React.FC<React.LabelHTMLAttributes<HTMLLabelElement>>;

const SettingsInput = styledComponent('input', {
    display: 'block',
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

const SettingsReadonlyName = styledComponent('div', {
    padding: '6px 10px',
    fontSize: theme.fontSize.sm,
    fontWeight: 600,
    borderRadius: theme.radiusMd,
    border: `1px solid ${theme.border}`,
    backgroundColor: theme.surface2,
    color: theme.textMuted,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap'
});

const SettingsHint = styledComponent('div', {
    fontSize: theme.fontSize.xs,
    color: theme.textFaint,
    marginTop: 4
});

// One tagged result: identity line + comma-separated tag input. Stacked so a
// long result label never squeezes the input.
const TagResultBlock = styledComponent('div', {
    marginTop: 8
});

const TagResultHeading = styledComponent('div', {
    fontSize: theme.fontSize.xs,
    fontWeight: 600,
    color: theme.textMuted,
    marginBottom: 4
});

// Run details use a compact label/value grid; values can carry long pod URLs
// or prompt ids, so they wrap anywhere rather than pushing the panel wide.
const DetailRow = styledComponent('div', {
    display: 'flex',
    gap: 8,
    alignItems: 'flex-start',
    fontSize: theme.fontSize.xs,
    lineHeight: 1.5,
    marginBottom: 2
});

const DetailLabel = styledComponent('span', {
    flex: '0 0 88px',
    color: theme.textDim
});

const DetailValue = styledComponent('span', {
    flex: '1 1 auto',
    minWidth: 0,
    color: theme.textMuted,
    fontFamily: theme.fontMono,
    overflowWrap: 'anywhere',
    wordBreak: 'break-word',
    whiteSpace: 'pre-wrap'
});

// Save/validation feedback. `pre-wrap` + `overflow-wrap: anywhere` keep a long
// server message inside the panel (no horizontal overflow).
const SettingsError = styledComponent('div', {
    marginTop: 12,
    padding: '8px 10px',
    borderRadius: theme.radiusMd,
    border: `1px solid ${theme.dangerBorder}`,
    backgroundColor: theme.dangerSoft,
    color: theme.danger,
    fontSize: theme.fontSize.xs,
    lineHeight: 1.5,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    wordBreak: 'break-word'
});

// Footer: Restore owns the FAR LEFT, Save the far right. `space-between`
// spreads the two; the gap keeps a sane minimum separation on narrow panels.
const SettingsActions = styledComponent('div', {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
    marginTop: 16
});

// ── Props / save payload ──────────────────────────────────────────────

export type GenerationSettingsTagChange = {
    /** Index into generation.resultItems (the route's resultIndex). */
    resultIndex: number;
    /** Full replacement set (already normalized for early feedback). */
    tags: string[];
};

export type GenerationSettingsSave = {
    /** Trimmed new title — absent when unchanged, blank or name is read-only. */
    title?: string;
    /** ONE entry per changed image result; unchanged results are omitted. */
    tags: GenerationSettingsTagChange[];
};

export type GenerationSettingsDialogProps = {
    /** Current summary (store state); local drafts are seeded on mount. */
    generation: GenerationSummary;
    /**
     * Applies the changes in order, awaiting every request. Successful
     * earlier updates are already mirrored into store state by the caller; a
     * throw keeps the dialog open and shows the message.
     */
    onSave: (changes: GenerationSettingsSave) => Promise<void>;
    /**
     * Applies this generation's stored snapshot to the workflow editor's
     * in-memory state (prompt-tab selections reconciled by the editor hook).
     * UI-only — it performs no backend write; awaited for the fetch and to
     * surface a failure, which keeps the dialog open with the message.
     */
    onRestore: () => Promise<void>;
    /** Backdrop / Escape dismissal. */
    onClose: () => void;
};

export const GenerationSettingsDialog: React.FC<GenerationSettingsDialogProps> = ({
    generation,
    onSave,
    onRestore,
    onClose
}) => {
    const failed = isFailedGeneration(generation);
    // Image results in resultItems order — the only tag-editable kind.
    const imageResults = (generation.resultItems ?? [])
        .map((item, resultIndex) => ({ item, resultIndex }))
        .filter(({ item }) => item.type === 'image');

    const [titleDraft, setTitleDraft] = React.useState(() => generation.title ?? generation.id);
    // Draft text per resultIndex. Seeded from the persisted tags (`[]`/absent
    // both render an empty input); only rendered results are submitted.
    const [tagDrafts, setTagDrafts] = React.useState<Record<number, string>>(() => {
        const drafts: Record<number, string> = {};
        for (const { item, resultIndex } of imageResults) {
            drafts[resultIndex] = (item.tags ?? []).join(', ');
        }
        return drafts;
    });
    const [saving, setSaving] = React.useState(false);
    // Restore is a second async footer action. Both flags gate BOTH buttons so
    // this dialog's Save PUTs and the parent's restore (a snapshot fetch + a
    // purely local editor-state update) can never interleave (the workflow
    // editor keeps its own unrelated `saving` flag).
    const [restoring, setRestoring] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);

    // Shared busy gate: any in-flight footer action blocks the other one.
    const busy = saving || restoring;

    // Move focus INTO the modal as soon as it mounts. Without this the opener
    // (the row's ||| grip) keeps focus outside the overlay, so a real Escape
    // keypress never bubbles through this dialog's handler. Focus the PANEL
    // (role=dialog, tabIndex=-1), not the name input: opening settings must
    // not start text editing/selection; Tab reaches the first field next.
    const panelRef = React.useRef<HTMLDivElement>(null);
    React.useEffect(() => {
        panelRef.current?.focus();
    }, []);

    const submit = React.useCallback(async () => {
        // Re-check the busy gate inside the handler too: a disabled attribute
        // stops pointer clicks, but a click that was already queued in the
        // same frame still reaches this handler.
        if (busy) return;
        // Title change — skipped entirely for failed entries (read-only) and
        // for blank/unchanged input (blank mirrors the rename dialog's
        // "cancel, keep the previous title" behavior).
        let titleChange: string | undefined;
        if (!failed) {
            const trimmed = titleDraft.trim();
            const currentTitle = generation.title ?? generation.id;
            if (trimmed && trimmed !== currentTitle) titleChange = trimmed;
        }

        // Per-result tag changes with early validation. Every invalid input is
        // reported together so the user can fix the whole form in one pass.
        const tagChanges: GenerationSettingsTagChange[] = [];
        const tagErrors: string[] = [];
        for (const { item, resultIndex } of imageResults) {
            const parsed = normalizeGenerationTags(tagDrafts[resultIndex] ?? '');
            if (parsed.error) {
                tagErrors.push(`Result ${resultIndex + 1}: ${parsed.error}`);
                continue;
            }
            const currentTags = item.tags ?? [];
            if (!tagsEqual(parsed.tags, currentTags)) {
                tagChanges.push({ resultIndex, tags: parsed.tags });
            }
        }
        if (tagErrors.length > 0) {
            setError(tagErrors.join(' '));
            return;
        }

        // Nothing changed: close without issuing a single request.
        if (titleChange === undefined && tagChanges.length === 0) {
            onClose();
            return;
        }

        setSaving(true);
        setError(null);
        try {
            await onSave({ title: titleChange, tags: tagChanges });
            onClose();
        } catch (err) {
            // Keep the dialog open with the entered values so the user can
            // retry/cancel; successful earlier updates already show in the
            // OUTPUT pane via the store mirror.
            setError(
                `Failed to save generation settings: ${err instanceof Error ? err.message : String(err)}`
            );
        } finally {
            setSaving(false);
        }
    }, [busy, failed, titleDraft, generation.id, generation.title, imageResults, tagDrafts, onSave, onClose]);

    // Restore — the parent fetches the generation snapshot and applies it to
    // the workflow editor's in-memory state (no backend write), so this
    // handler only owns the busy flag, dismissal and error text. Title/tag
    // drafts are NOT involved: they stay untouched (the dialog closes on
    // success, discarding them).
    const restore = React.useCallback(async () => {
        // Same in-handler busy gate as submit (see above).
        if (busy) return;
        setRestoring(true);
        setError(null);
        try {
            await onRestore();
            onClose();
        } catch (err) {
            // Keep the dialog open so the user sees why nothing was restored.
            // The parent throws only from the snapshot fetch (the editor hook
            // validates/parses before it touches any state), so a rejection
            // here means the editor was left exactly as it was.
            setError(
                `Failed to restore workflow: ${err instanceof Error ? err.message : String(err)}`
            );
        } finally {
            setRestoring(false);
        }
    }, [busy, onRestore, onClose]);

    return (
        <SettingsOverlay
            data-testid="generation-settings-dialog"
            onClick={onClose}
            onKeyDown={(e) => {
                // Escape cancels from anywhere in the modal.
                if (e.key === 'Escape') {
                    e.stopPropagation();
                    onClose();
                }
            }}
        >
            <SettingsPanel
                ref={panelRef}
                tabIndex={-1}
                role="dialog"
                aria-modal="true"
                aria-label="Generation settings"
                data-testid="generation-settings-panel"
                onClick={(e) => e.stopPropagation()}
            >
                <SettingsTitle>Generation Settings</SettingsTitle>

                {/* Name — editable only for non-failed entries. */}
                <SettingsFieldLabel htmlFor="generation-settings-name">Name</SettingsFieldLabel>
                {failed ? (
                    <>
                        <SettingsReadonlyName data-testid="generation-settings-name-readonly">
                            {generation.title ?? generation.id}
                        </SettingsReadonlyName>
                        <SettingsHint>Failed generations cannot be renamed.</SettingsHint>
                    </>
                ) : (
                    <SettingsInput
                        id="generation-settings-name"
                        type="text"
                        value={titleDraft}
                        onChange={(e) => setTitleDraft(e.target.value)}
                        data-testid="generation-settings-name"
                    />
                )}

                {/* Tags — one input per image result item. */}
                <SettingsSection>
                    <SettingsSectionTitle>Image tags</SettingsSectionTitle>
                    {imageResults.length === 0 ? (
                        <SettingsHint data-testid="generation-settings-no-images">
                            No image results to tag.
                        </SettingsHint>
                    ) : (
                        imageResults.map(({ item, resultIndex }) => (
                            <TagResultBlock key={resultIndex}>
                                <SettingsFieldLabel htmlFor={`generation-tag-input-${resultIndex}`}>
                                    Result {resultIndex + 1} tags ({item.mimeType})
                                </SettingsFieldLabel>
                                <SettingsInput
                                    id={`generation-tag-input-${resultIndex}`}
                                    type="text"
                                    value={tagDrafts[resultIndex] ?? ''}
                                    onChange={(e) =>
                                        setTagDrafts((prev) => ({
                                            ...prev,
                                            [resultIndex]: e.target.value
                                        }))
                                    }
                                    placeholder="comma-separated, e.g. Portrait, night"
                                    data-testid={`generation-tag-input-${resultIndex}`}
                                />
                            </TagResultBlock>
                        ))
                    )}
                </SettingsSection>

                {/* Run details — read-only summary fields, no extra fetch. */}
                <SettingsSection>
                    <SettingsSectionTitle>Run details</SettingsSectionTitle>
                    <DetailRow>
                        <DetailLabel>Status</DetailLabel>
                        <DetailValue data-testid="generation-detail-status">
                            {generation.status}
                            {generation.phase ? ` (${generation.phase})` : ''}
                        </DetailValue>
                    </DetailRow>
                    <DetailRow>
                        <DetailLabel>Created</DetailLabel>
                        <DetailValue data-testid="generation-detail-created">
                            {generation.createdDate}
                        </DetailValue>
                    </DetailRow>
                    <DetailRow>
                        <DetailLabel>Completed</DetailLabel>
                        <DetailValue data-testid="generation-detail-completed">
                            {generation.completedDate ?? '—'}
                        </DetailValue>
                    </DetailRow>
                    <DetailRow>
                        <DetailLabel>Duration</DetailLabel>
                        <DetailValue data-testid="generation-detail-duration">
                            {generation.generatedTime ?? '—'}
                        </DetailValue>
                    </DetailRow>
                    <DetailRow>
                        <DetailLabel>Results</DetailLabel>
                        <DetailValue data-testid="generation-detail-results">
                            {generation.resultCount}
                        </DetailValue>
                    </DetailRow>
                    <DetailRow>
                        <DetailLabel>Pod</DetailLabel>
                        <DetailValue data-testid="generation-detail-pod">
                            {generation.podUrl ?? '—'}
                        </DetailValue>
                    </DetailRow>
                    <DetailRow>
                        <DetailLabel>Prompt ID</DetailLabel>
                        <DetailValue data-testid="generation-detail-prompt">
                            {generation.promptId ?? '—'}
                        </DetailValue>
                    </DetailRow>
                </SettingsSection>

                {error && (
                    <SettingsError data-testid="generation-settings-error">{error}</SettingsError>
                )}

                <SettingsActions>
                    {/* Restore sits at the FAR LEFT: it applies this
                        generation's stored document to the workflow editor's
                        in-memory state so the user can review it and persist
                        it with the workflow's own Save. It is NOT a fork and
                        it performs no write. */}
                    <Btn
                        onClick={() => void restore()}
                        disabled={busy}
                        data-testid="generation-settings-restore"
                    >
                        {restoring ? 'Restoring…' : 'Restore'}
                    </Btn>
                    {/* Save stays at the far right (the primary action). The
                        old Cancel button was removed: the backdrop and Escape
                        still dismiss the modal (see the overlay handlers). */}
                    <BtnPrimary
                        onClick={() => void submit()}
                        disabled={busy}
                        data-testid="generation-settings-save"
                    >
                        {saving ? 'Saving…' : 'Save'}
                    </BtnPrimary>
                </SettingsActions>
            </SettingsPanel>
        </SettingsOverlay>
    );
};
