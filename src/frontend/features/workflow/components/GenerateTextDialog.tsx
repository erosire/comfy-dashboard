// GenerateTextDialog — model-assisted text generation for one workflow widget
// value.
//
// WHAT IT DOES (R1/R2/R3/R5): the dialog is seeded with the widget's CURRENT
// value as one user message. It lets the user configure/preset the chat API
// root, search the available chat conversations (sessions), edit the outgoing
// message array (roles user/assistant, add/remove), generate the next reply,
// preview it, and Accept it into the original widget value. Cancel, backdrop
// and Escape never touch the field.
//
// WHY THE ARRAY IS CLIENT-OWNED: the server route appends the client-supplied
// `messages` to the selected conversation thread, so the dialog owns the whole
// array and sends nothing outside it. The initial copy of the field value is
// therefore the first entry, not a separate `prompt` field.
//
// THREAD SELECTION is a deterministic helper in api/chat.ts
// (`resolveChatThread`): a readable host conversation (live first, then
// paused/stopped) wins; a host roster containing an unreadable transcript is a
// hard error (the dialog shows it and keeps Generate disabled — the definition
// is never used to bypass unreadable host history); only a genuinely empty
// host roster falls back to the session definition's `entry` and samples the
// implicit `agent:<entry>` conversation. The dialog never invents an agent name.
//
// Cross-references:
//   - api/chat.ts                    — root resolution, paging, thread pick, sample
//   - WidgetValueEditor.tsx          — renders this dialog for eligible strings
//   - CopyableTextarea.tsx           — the copy affordance the field action sits beside
//   - PreferencesDialog.tsx          — dialog layout/button conventions mirrored here

import React from 'react';
import { styledComponent } from '@presource/react';
import {
    chatSessionLabel,
    chatThreadLabel,
    fetchChatSessions,
    normalizeChatApiRoot,
    persistChatApiRoot,
    resolveChatApiRoot,
    resolveChatThread,
    sampleChatResponse,
    type ChatMessageInput,
    type ChatSampleResponse,
    type ChatSessionSummary,
    type ChatThreadSummary
} from '../../../api';
import { theme } from '../../../styles';
import { AutoGrowTextarea, type AutoGrowTextareaProps } from './AutoGrowTextarea';
import { Btn, BtnPrimary } from './ui';

// ── Layout styles ────────────────────────────────────────────────────────────
// All panel/layout CSS lives in styled components so the JSX stays about state
// and behavior (the same convention as PreferencesDialog).

const GenerateOverlay = styledComponent('div', {
    position: 'fixed',
    inset: 0,
    zIndex: 1000,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 12,
    boxSizing: 'border-box' as const,
    backgroundColor: 'rgba(0, 0, 0, 0.58)'
});

// The panel is a solid surface (theme.bg) so the dashboard never shows through,
// and is height-capped against the viewport like the preferences dialog. Cast to
// a ref-bearing component because the dialog needs the panel element to contain
// Tab/Shift+Tab focus.
const GeneratePanel = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    width: 'min(780px, 100%)',
    height: 'calc(100vh - 24px)',
    maxHeight: 'calc(100dvh - 24px)',
    minHeight: 0,
    boxSizing: 'border-box' as const,
    overflow: 'hidden',
    backgroundColor: theme.bg,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusLg,
    boxShadow: '0 8px 32px rgba(0, 0, 0, 0.4)'
}) as unknown as React.ForwardRefExoticComponent<
    React.HTMLAttributes<HTMLDivElement> & React.RefAttributes<HTMLDivElement>
>;

// Shared visible keyboard-focus ring for the controls that otherwise set
// outline: none. `:focus-visible` keeps the ring off mouse clicks.
const focusVisible = {
    '&:focus-visible': {
        outline: `2px solid ${theme.accent}`,
        outlineOffset: 1
    }
};

const GenerateHeader = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    padding: '16px 20px 12px',
    flex: '0 0 auto',
    borderBottom: `1px solid ${theme.border}`
});

const GenerateTitle = styledComponent('div', {
    fontSize: theme.fontSize.lg,
    fontWeight: 650,
    color: theme.text
});

// The explicit close control repeats backdrop/Escape for keyboard and touch
// users; it NEVER writes to the widget.
const GenerateClose = styledComponent('button', {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 28,
    height: 28,
    flex: '0 0 auto',
    padding: 0,
    fontSize: theme.fontSize.xl,
    lineHeight: 1,
    color: theme.textMuted,
    backgroundColor: 'transparent',
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    cursor: 'pointer'
}) as unknown as React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>>;

// The body scrolls while the header and action footer stay fixed, so the
// message array can grow without pushing Accept off-screen.
const GenerateScroll = styledComponent('div', {
    flex: '1 1 auto',
    minHeight: 0,
    overflowY: 'auto' as const,
    padding: 16,
    display: 'flex',
    flexDirection: 'column',
    gap: 14
});

const GenerateSection = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: 6
});

const GenerateSectionTitle = styledComponent('div', {
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    fontWeight: 700,
    letterSpacing: 0.4,
    textTransform: 'uppercase' as const,
    color: theme.textDim
});

const GenerateRow = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minWidth: 0
});

const GenerateRootInput = styledComponent('input', {
    flex: '1 1 auto',
    minWidth: 0,
    padding: '6px 9px',
    boxSizing: 'border-box' as const,
    fontSize: theme.fontSize.sm,
    fontFamily: theme.fontMono,
    color: theme.text,
    backgroundColor: theme.surface3,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    outline: 'none',
    ...focusVisible
}) as unknown as React.ForwardRefExoticComponent<
    React.InputHTMLAttributes<HTMLInputElement> & React.RefAttributes<HTMLInputElement>
>;

const GenerateHint = styledComponent('div', {
    fontSize: theme.fontSize.xs,
    color: theme.textFaint,
    lineHeight: 1.4
});

// Status line tones: muted for progress, danger for a failure. role is set at
// the call site so assistive tech hears the same distinction.
const GenerateStatus = styledComponent<{ tone: 'muted' | 'error' }>('div', {
    fontSize: theme.fontSize.xs,
    lineHeight: 1.4,
    color: ({ tone }) => (tone === 'error' ? theme.danger : theme.textDim)
});

// The combobox wrapper anchors the absolute listbox under the search input.
const GenerateCombo = styledComponent('div', {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    minWidth: 0
});

const GenerateComboInput = styledComponent('input', {
    width: '100%',
    padding: '6px 9px',
    boxSizing: 'border-box' as const,
    fontSize: theme.fontSize.sm,
    fontFamily: theme.fontMono,
    color: theme.text,
    backgroundColor: theme.surface3,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    outline: 'none',
    ...focusVisible
}) as unknown as React.FC<React.InputHTMLAttributes<HTMLInputElement>>;

// Absolutely positioned over the content below so opening the list never
// reflows the dialog; a bounded height keeps it scrollable in small windows.
const GenerateComboList = styledComponent('ul', {
    position: 'absolute',
    top: '100%',
    left: 0,
    right: 0,
    zIndex: 2,
    margin: '4px 0 0',
    padding: 4,
    listStyle: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    maxHeight: 220,
    overflowY: 'auto' as const,
    backgroundColor: '#131a26',
    border: `1px solid ${theme.borderStrong}`,
    borderRadius: theme.radiusMd,
    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)'
});

// A visible active option is required for keyboard users; aria-selected marks
// the same row for assistive tech.
const GenerateComboOption = styledComponent<{ active: boolean }>('li', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 10,
    padding: '6px 8px',
    borderRadius: theme.radiusSm,
    cursor: 'pointer',
    color: ({ active }) => (active ? theme.text : theme.textMuted),
    backgroundColor: ({ active }) => (active ? theme.accentSoft : 'transparent')
});

const GenerateOptionTitle = styledComponent('span', {
    fontSize: theme.fontSize.sm,
    fontWeight: 600,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const
});

const GenerateOptionMeta = styledComponent('span', {
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    color: theme.textFaint,
    flex: '0 0 auto'
});

// The selected conversation/thread summary; the search input itself stays a
// pure search field so reopening it lists every conversation again.
const GenerateChip = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap' as const,
    alignItems: 'center',
    gap: 6,
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    color: theme.textMuted
});

const GenerateMessageRow = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6
});

const GenerateRoleSelect = styledComponent('select', {
    flex: '0 0 auto',
    padding: '4px 6px',
    boxSizing: 'border-box' as const,
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    color: theme.text,
    backgroundColor: theme.surface3,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    outline: 'none',
    cursor: 'pointer',
    ...focusVisible
}) as unknown as React.FC<React.SelectHTMLAttributes<HTMLSelectElement>>;

// The message field reuses AutoGrowTextarea so long prompts stay readable;
// maxRows keeps one message from owning the whole dialog.
const GenerateMessageTextarea = styledComponent(AutoGrowTextarea, {
    display: 'block',
    flex: '1 1 auto',
    width: 'auto',
    minWidth: 0,
    minHeight: 0,
    maxHeight: 'calc(6 * 1.4em + 6px)',
    padding: '3px 6px',
    boxSizing: 'border-box' as const,
    overflowY: 'auto' as const,
    fontFamily: theme.fontMono,
    fontSize: theme.fontSize.xs,
    lineHeight: 1.4,
    whiteSpace: 'pre-wrap' as const,
    color: theme.text,
    backgroundColor: theme.surface3,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    outline: 'none',
    ...focusVisible
}) as unknown as React.FC<AutoGrowTextareaProps>;

const GenerateRemove = styledComponent('button', {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
    flex: '0 0 auto',
    padding: 0,
    fontSize: theme.fontSize.md,
    lineHeight: 1,
    color: theme.textFaint,
    backgroundColor: 'transparent',
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    cursor: 'pointer'
}) as unknown as React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>>;

const GenerateResponse = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    padding: 10,
    backgroundColor: theme.surface1,
    border: `1px solid ${theme.accent}40`,
    borderRadius: theme.radiusMd
}) as unknown as React.ForwardRefExoticComponent<
    React.HTMLAttributes<HTMLDivElement> & React.RefAttributes<HTMLDivElement>
>;

const GenerateResponseMeta = styledComponent('div', {
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    color: theme.textDim
});

// pre-wrap preserves the model's line breaks without rendering markdown; the
// block is read-only output (Accept is the only write path).
const GenerateResponseText = styledComponent('div', {
    fontSize: theme.fontSize.sm,
    lineHeight: 1.5,
    color: theme.text,
    whiteSpace: 'pre-wrap' as const,
    overflowWrap: 'anywhere' as const,
    maxHeight: 240,
    overflowY: 'auto' as const
});

const GenerateActions = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap' as const,
    gap: 8,
    padding: '12px 20px 16px',
    flex: '0 0 auto',
    borderTop: `1px solid ${theme.border}`
});

const GenerateActionGroup = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
});

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Show the same-origin root as '/' rather than an empty input. */
const displayChatApiRoot = (root: string): string => (root === '' ? '/' : root);

/** Human message for any thrown value (fetch failures are plain Errors). */
const errorText = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

/** Default outgoing array: exactly the field value, as one user message. */
const initialChatMessages = (value: string): ChatMessageInput[] => [{ role: 'user', content: value }];

// ── Dialog ───────────────────────────────────────────────────────────────────

export type GenerateTextDialogProps = {
    /** The widget's current value, copied into the initial user message. */
    initialValue: string;
    /** Accept: the caller writes exactly this content into the widget. */
    onAccept: (content: string) => void;
    /** Cancel / backdrop / Escape / close: the caller changes nothing. */
    onClose: () => void;
};

export const GenerateTextDialog: React.FC<GenerateTextDialogProps> = ({
    initialValue,
    onAccept,
    onClose
}) => {
    // Unique DOM id prefix for the combobox/listbox relationship. Colons are
    // stripped because useId's raw form is awkward in CSS selectors.
    const baseId = React.useId().replace(/:/g, '');

    // Root: the input is seeded from the same resolution the applied root uses
    // (override → remembered → host-aware preset), so the first open already
    // targets the expected server.
    const [apiRootInput, setApiRootInput] = React.useState(() => displayChatApiRoot(resolveChatApiRoot()));
    const [appliedRoot, setAppliedRoot] = React.useState(() => resolveChatApiRoot());
    const [rootError, setRootError] = React.useState('');
    const [rootMessage, setRootMessage] = React.useState('');

    // Conversation roster + combobox state. `query` is SEARCH text only; the
    // selected session is shown as a chip so reopening the list is not
    // filtered to the current choice.
    const [sessions, setSessions] = React.useState<ChatSessionSummary[]>([]);
    const [sessionsLoading, setSessionsLoading] = React.useState(false);
    const [sessionsError, setSessionsError] = React.useState('');
    const [sessionsMessage, setSessionsMessage] = React.useState('');
    const [query, setQuery] = React.useState('');
    const [listOpen, setListOpen] = React.useState(false);
    const [activeIndex, setActiveIndex] = React.useState(0);
    const [selectedSession, setSelectedSession] = React.useState<ChatSessionSummary | null>(null);

    // Thread resolution runs as soon as a conversation is selected; Generate is
    // unavailable until a deterministic live thread is known.
    const [selectedThread, setSelectedThread] = React.useState<ChatThreadSummary | null>(null);
    const [threadsLoading, setThreadsLoading] = React.useState(false);
    const [threadError, setThreadError] = React.useState('');

    // The client-owned outgoing array. Started with the field value in one user
    // message; every later edit is local until Accept.
    const [messages, setMessages] = React.useState<ChatMessageInput[]>(() =>
        initialChatMessages(initialValue)
    );
    const [generating, setGenerating] = React.useState(false);
    const [response, setResponse] = React.useState<ChatSampleResponse | null>(null);
    // Errors are provider failures (red); notices are neutral outcomes such as
    // a user cancellation, which is not an error the server produced.
    const [generationError, setGenerationError] = React.useState('');
    const [generationNotice, setGenerationNotice] = React.useState('');

    // Guards: request ids keep a late response from an older root/selection
    // from painting, abort controllers let unmount/replacement cancel fetches,
    // and the ref blocks a double click before React re-renders the disabled
    // Generate button. For generation the controller identity is ALSO the
    // attempt token: Stop clears the ref before aborting, so an abort-ignoring
    // fetch that resolves later can never install its answer.
    const sessionsRequestId = React.useRef(0);
    const threadRequestId = React.useRef(0);
    const sessionsAbort = React.useRef<AbortController | null>(null);
    const threadsAbort = React.useRef<AbortController | null>(null);
    const generateAbort = React.useRef<AbortController | null>(null);
    const generatingRef = React.useRef(false);
    const mountedRef = React.useRef(true);

    // Dialog focus management (a bounded modal contract):
    //   - remember the trigger before the panel grabs initial focus, and
    //     restore it on unmount (Cancel/Accept/backdrop/Escape all unmount);
    //   - the panel contains Tab/Shift+Tab;
    //   - the root input is the deliberate initial target.
    const panelRef = React.useRef<HTMLDivElement | null>(null);
    const rootInputRef = React.useRef<HTMLInputElement | null>(null);
    const responseRef = React.useRef<HTMLDivElement | null>(null);
    const previousFocusRef = React.useRef<HTMLElement | null>(null);

    // mountedRef starts true, but the effect must set it true on EVERY setup:
    // React StrictMode runs setup → cleanup → setup, so a cleanup-only effect
    // would leave the replayed mount permanently "unmounted" and every fetched
    // result (sessions/threads/response) would be discarded.
    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            sessionsAbort.current?.abort();
            threadsAbort.current?.abort();
            generateAbort.current?.abort();
        };
    }, []);

    // Capture the trigger once (a StrictMode replay must not overwrite it with
    // the dialog's own focused input on the second setup).
    React.useEffect(() => {
        if (previousFocusRef.current === null && typeof document !== 'undefined') {
            previousFocusRef.current =
                document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }
        rootInputRef.current?.focus();
        return () => {
            const previous = previousFocusRef.current;
            if (previous !== null && previous.isConnected) previous.focus();
        };
    }, []);

    // Tab/Shift+Tab containment: the modal never lets keyboard focus escape to
    // the dashboard behind it. The visible focus ring comes from :focus-visible.
    const handlePanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.key !== 'Tab') return;
        const panel = panelRef.current;
        if (panel === null) return;
        const focusable = Array.from(
            panel.querySelectorAll<HTMLElement>(
                'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
            )
        );
        if (focusable.length === 0) {
            event.preventDefault();
            return;
        }
        const active = document.activeElement;
        const index = active === null ? -1 : focusable.indexOf(active as HTMLElement);
        if (event.shiftKey) {
            if (index <= 0) {
                event.preventDefault();
                focusable[focusable.length - 1].focus();
            }
            return;
        }
        if (index === -1 || index === focusable.length - 1) {
            event.preventDefault();
            focusable[0].focus();
        }
    };

    // Load the roster for one root. A new load supersedes the previous one:
    // both the abort and the request-id check make that explicit.
    const loadSessions = React.useCallback(async (root: string) => {
        const requestId = ++sessionsRequestId.current;
        sessionsAbort.current?.abort();
        const controller = new AbortController();
        sessionsAbort.current = controller;

        setSessionsLoading(true);
        setSessionsError('');
        setSessionsMessage('');
        try {
            const loaded = await fetchChatSessions(root, { signal: controller.signal });
            if (!mountedRef.current || requestId !== sessionsRequestId.current) return;
            setSessions(loaded);
            setSessionsMessage(
                loaded.length === 0
                    ? 'No chat conversations found on this API root.'
                    : `${loaded.length} conversation${loaded.length === 1 ? '' : 's'} loaded.`
            );
        } catch (error) {
            if (!mountedRef.current || requestId !== sessionsRequestId.current) return;
            if (controller.signal.aborted) return;
            setSessions([]);
            setSessionsError(errorText(error));
        } finally {
            if (mountedRef.current && requestId === sessionsRequestId.current) {
                setSessionsLoading(false);
            }
        }
    }, []);

    // First open (and every applied-root change) lists conversations
    // immediately — no reload and no second action.
    React.useEffect(() => {
        void loadSessions(appliedRoot);
    }, [appliedRoot, loadSessions]);

    // Reset the highlighted option whenever the visible set changes.
    React.useEffect(() => {
        setActiveIndex(0);
    }, [query, sessions]);

    // Keep the keyboard-active option inside the bounded listbox. jsdom has no
    // scrollIntoView, so guard the call (tests can also spy on it).
    React.useEffect(() => {
        if (!listOpen || activeIndex < 0) return;
        const element =
            typeof document === 'undefined'
                ? null
                : document.getElementById(`${baseId}-session-${activeIndex}`);
        if (element !== null && typeof element.scrollIntoView === 'function') {
            element.scrollIntoView({ block: 'nearest' });
        }
    }, [activeIndex, baseId, listOpen]);

    // The generated preview is a polite live region; also bring it into view so
    // a long message array cannot leave the reply below the fold.
    React.useEffect(() => {
        if (response === null) return;
        const element = responseRef.current;
        if (element !== null && typeof element.scrollIntoView === 'function') {
            element.scrollIntoView({ block: 'nearest' });
        }
    }, [response]);

    // Close the suggestion list when focus leaves the combobox. Mouse option
    // selection prevents the input blur (onMouseDown), so this cannot race a
    // click; a related target inside the wrapper keeps the list open.
    const handleComboBlur = (event: React.FocusEvent<HTMLDivElement>) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        setListOpen(false);
    };

    // Cancel any in-flight thread lookup when the dialog goes away.
    React.useEffect(
        () => () => {
            threadRequestId.current += 1;
            threadsAbort.current?.abort();
        },
        []
    );

    // Cancel an in-flight generation without surfacing an error. Used when the
    // root or the selected conversation changes: a reply produced for the old
    // target must never appear as acceptable for the new one.
    const cancelGeneration = React.useCallback(() => {
        const controller = generateAbort.current;
        if (controller === null) return;
        generateAbort.current = null;
        controller.abort();
        generatingRef.current = false;
        if (mountedRef.current) setGenerating(false);
    }, []);

    // Apply the edited root: validate, persist, clear selections, and either
    // trigger the applied-root effect or reload the same root explicitly.
    const applyApiRoot = () => {
        const normalized = normalizeChatApiRoot(apiRootInput);
        if (normalized === null) {
            setRootError('Enter an http(s) URL or a same-origin path starting with /.');
            setRootMessage('');
            return;
        }

        // Never claim a save the browser refused. `appliedRoot`/`loadSessions`
        // are React state inside THIS dialog instance — reopening resolves the
        // root afresh (override → remembered → preset), so a refused write does
        // not survive a new dialog, page reload or page load. The wording says
        // "this dialog" rather than overclaiming page-level persistence.
        const saved = persistChatApiRoot(normalized);
        setApiRootInput(displayChatApiRoot(normalized));
        setRootError('');
        setRootMessage(
            saved?.stored === true
                ? 'Chat API root saved.'
                : 'Chat API root applied for this dialog, but could not be saved.'
        );

        const rootChanged = normalized !== appliedRoot;

        // A root change invalidates everything fetched from the old one,
        // including an in-flight generation and any stale roster/selection.
        // The request id is bumped BEFORE the new effect starts so an
        // abort-ignoring old fetch cannot repopulate the old conversations.
        cancelGeneration();
        threadRequestId.current += 1;
        threadsAbort.current?.abort();
        sessionsRequestId.current += 1;
        sessionsAbort.current?.abort();
        sessionsAbort.current = null;
        setSelectedSession(null);
        setSelectedThread(null);
        setThreadError('');
        setThreadsLoading(false);
        setQuery('');
        setListOpen(false);
        setResponse(null);
        setGenerationError('');
        setGenerationNotice('');

        if (rootChanged) {
            // Promptly hide the old root's roster; a stale option must never be
            // selectable against the new root even for a single render.
            setSessions([]);
            setSessionsError('');
            setSessionsMessage('');
            setSessionsLoading(false);
            setAppliedRoot(normalized);
            return;
        }

        void loadSessions(normalized);
    };

    // Select one conversation and resolve its readable thread (host first,
    // then the definition-derived entry conversation). The pick is
    // deterministic in api/chat.ts `selectChatThread`.
    const chooseSession = React.useCallback(
        async (session: ChatSessionSummary) => {
            const requestId = ++threadRequestId.current;
            threadsAbort.current?.abort();
            const controller = new AbortController();
            threadsAbort.current = controller;

            // A reply generated for the previously selected conversation is no
            // longer acceptable for this one.
            cancelGeneration();
            setSelectedSession(session);
            setSelectedThread(null);
            setThreadError('');
            setThreadsLoading(true);
            setQuery('');
            setListOpen(false);
            setResponse(null);
            setGenerationError('');
            setGenerationNotice('');

            try {
                const thread = await resolveChatThread(appliedRoot, session.id, {
                    signal: controller.signal
                });
                if (!mountedRef.current || requestId !== threadRequestId.current) return;
                setSelectedThread(thread);
            } catch (error) {
                if (!mountedRef.current || requestId !== threadRequestId.current) return;
                if (controller.signal.aborted) return;
                setThreadError(errorText(error));
            } finally {
                if (mountedRef.current && requestId === threadRequestId.current) {
                    setThreadsLoading(false);
                }
            }
        },
        [appliedRoot, cancelGeneration]
    );

    // Search title OR id (case-insensitive); the full roster shows while the
    // search field is blank.
    const filteredSessions = React.useMemo(() => {
        const needle = query.trim().toLowerCase();
        if (needle.length === 0) return sessions;
        return sessions.filter(
            (session) =>
                chatSessionLabel(session).toLowerCase().includes(needle) ||
                session.id.toLowerCase().includes(needle)
        );
    }, [query, sessions]);

    const optionId = (index: number) => `${baseId}-session-${index}`;
    const listboxId = `${baseId}-session-list`;
    const activeOption =
        listOpen && filteredSessions.length > 0
            ? Math.min(activeIndex, filteredSessions.length - 1)
            : -1;

    // Keyboard contract: ArrowDown/ArrowUp move the visible active option,
    // Enter selects it, Escape closes the suggestions first and only a second
    // Escape (list already closed) dismisses the dialog.
    const handleComboboxKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            setListOpen(true);
            if (filteredSessions.length === 0) return;
            setActiveIndex((current) =>
                listOpen ? Math.min(filteredSessions.length - 1, current + 1) : 0
            );
            return;
        }
        if (event.key === 'ArrowUp') {
            event.preventDefault();
            setListOpen(true);
            if (filteredSessions.length === 0) return;
            setActiveIndex((current) =>
                listOpen ? Math.max(0, current - 1) : filteredSessions.length - 1
            );
            return;
        }
        if (event.key === 'Enter') {
            if (!listOpen || filteredSessions.length === 0) return;
            event.preventDefault();
            const session = filteredSessions[Math.max(0, activeOption)];
            if (session) void chooseSession(session);
            return;
        }
        if (event.key === 'Escape' && listOpen) {
            // Stop propagation so the dialog-level Escape handler does not also
            // run and close the whole dialog on the same keypress.
            event.preventDefault();
            event.stopPropagation();
            setListOpen(false);
        }
    };

    // Message-array editing. Removing every message is legal (the server
    // accepts an empty array); the UI never blocks it.
    //
    // Any edit invalidates the preview those inputs produced: Accept must never
    // write an answer generated from a different array. A request still in
    // flight for the old array is cancelled silently, so its late answer can
    // never become acceptable either. Unrelated UI-only state (search text, the
    // unapplied root draft, list open/close) deliberately keeps the preview.
    const invalidateResponseForMessageEdit = React.useCallback(() => {
        cancelGeneration();
        setResponse(null);
    }, [cancelGeneration]);

    const updateMessage = (index: number, patch: Partial<ChatMessageInput>) => {
        invalidateResponseForMessageEdit();
        setMessages((current) =>
            current.map((message, messageIndex) =>
                messageIndex === index ? { ...message, ...patch } : message
            )
        );
    };

    const addMessage = () => {
        invalidateResponseForMessageEdit();
        setMessages((current) => [...current, { role: 'user', content: '' }]);
    };

    const removeMessage = (index: number) => {
        invalidateResponseForMessageEdit();
        setMessages((current) => current.filter((_, messageIndex) => messageIndex !== index));
    };

    // Generation. Disabled while a submission is in flight; the ref closes the
    // double-click window before React has painted the disabled button.
    const generate = async () => {
        if (generatingRef.current) return;
        if (selectedSession === null) {
            setGenerationError('Choose a chat conversation first.');
            return;
        }
        if (selectedThread === null) {
            setGenerationError(threadError || 'Choose a conversation with a readable thread first.');
            return;
        }

        generateAbort.current?.abort();
        const controller = new AbortController();
        generateAbort.current = controller;
        generatingRef.current = true;
        setGenerating(true);
        setResponse(null);
        setGenerationError('');
        setGenerationNotice('');

        try {
            const generated = await sampleChatResponse(
                appliedRoot,
                selectedSession.id,
                selectedThread.id,
                messages,
                { signal: controller.signal }
            );
            // The controller identity IS the attempt token: Stop clears the ref
            // before aborting, so a late answer from an abort-ignoring fetch is
            // discarded instead of becoming acceptable.
            if (!mountedRef.current || generateAbort.current !== controller) return;
            setResponse(generated);
        } catch (error) {
            if (!mountedRef.current || generateAbort.current !== controller) return;
            if (controller.signal.aborted) {
                // Cancellation is a neutral outcome, not a provider failure.
                setGenerationNotice('Generation cancelled.');
                return;
            }
            setGenerationError(errorText(error));
        } finally {
            // Only the CURRENT attempt may clear the in-flight state. When an
            // older attempt (A) ignores its abort and settles after the user
            // pressed Stop and started attempt B, A's finally must not clear
            // B's generatingRef/Stop/Generate controls — B is still pending and
            // only B may finish it. (V4 reproduced this: A settling mid-B made
            // the UI look idle while B was actually in flight.)
            if (generateAbort.current === controller) {
                generateAbort.current = null;
                generatingRef.current = false;
                if (mountedRef.current) setGenerating(false);
            }
        }
    };

    // Stop invalidates the attempt BEFORE aborting. Clearing the ref is what
    // makes the guarantee regardless of whether the fetch honors the signal.
    const stopGeneration = () => {
        const controller = generateAbort.current;
        if (controller === null) return;
        generateAbort.current = null;
        controller.abort();
        generatingRef.current = false;
        setGenerating(false);
        setResponse(null);
        setGenerationError('');
        setGenerationNotice('Generation cancelled.');
    };

    // Accept is the ONLY write path: exactly the response content, nothing
    // else. The caller owns closing the dialog after writing the field.
    const accept = () => {
        if (response === null) return;
        onAccept(response.content);
    };

    const canGenerate =
        selectedSession !== null && selectedThread !== null && !threadsLoading;

    // Summary text for the chosen thread; keeps the deterministic pick visible.
    const threadSummary =
        selectedThread === null
            ? ''
            : `Thread ${chatThreadLabel(selectedThread)} · ${selectedThread.message_count ?? 0} message${
                  (selectedThread.message_count ?? 0) === 1 ? '' : 's'
              }`;

    return (
        <GenerateOverlay
            role="presentation"
            data-testid="generate-text-dialog"
            onClick={onClose}
            onKeyDown={(event) => {
                // Escape is scoped: while the suggestion list is open it only
                // closes the list (the search input also stops the event), and
                // a closed list lets the same key dismiss the dialog.
                if (event.key === 'Escape') {
                    event.stopPropagation();
                    if (listOpen) {
                        setListOpen(false);
                        return;
                    }
                    onClose();
                }
            }}
        >
            <GeneratePanel
                ref={panelRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={`${baseId}-title`}
                onClick={(event) => event.stopPropagation()}
                onKeyDown={handlePanelKeyDown}
            >
                <GenerateHeader>
                    <GenerateTitle id={`${baseId}-title`}>Generate text</GenerateTitle>
                    <GenerateClose
                        type="button"
                        aria-label="Close text generation dialog"
                        title="Close — the field is not changed"
                        onClick={onClose}
                    >
                        ×
                    </GenerateClose>
                </GenerateHeader>

                <GenerateScroll className="sg-scroll">
                    {/* ── Chat API root ─────────────────────────────── */}
                    <GenerateSection>
                        <GenerateSectionTitle>Chat API root</GenerateSectionTitle>
                        <GenerateRow>
                            <GenerateRootInput
                                ref={rootInputRef}
                                type="text"
                                value={apiRootInput}
                                aria-label="Chat API root"
                                placeholder="http://localhost:5181/v1/harness"
                                onChange={(event) => setApiRootInput(event.target.value)}
                                onKeyDown={(event) => {
                                    if (event.key === 'Enter') applyApiRoot();
                                }}
                                data-testid="generate-text-api-root"
                            />
                            <Btn
                                type="button"
                                onClick={applyApiRoot}
                                aria-label="Save chat API root"
                                data-testid="generate-text-apply-root"
                            >
                                Apply
                            </Btn>
                        </GenerateRow>
                        <GenerateHint>
                            Preset: localhost pages use the loopback chat server; other hosts use
                            the LAN address. Absolute http(s) roots and same-origin paths are
                            accepted.
                        </GenerateHint>
                        {rootError && (
                            <GenerateStatus
                                tone="error"
                                role="alert"
                                data-testid="generate-text-root-error"
                            >
                                {rootError}
                            </GenerateStatus>
                        )}
                        {rootMessage && !rootError && (
                            <GenerateStatus
                                tone="muted"
                                role="status"
                                data-testid="generate-text-root-status"
                            >
                                {rootMessage}
                            </GenerateStatus>
                        )}
                    </GenerateSection>

                    {/* ── Conversation search ──────────────────────── */}
                    <GenerateSection>
                        <GenerateSectionTitle>Conversation</GenerateSectionTitle>
                        <GenerateCombo onBlur={handleComboBlur}>
                            <GenerateComboInput
                                type="text"
                                role="combobox"
                                aria-label="Search chat conversations"
                                aria-autocomplete="list"
                                aria-expanded={listOpen}
                                aria-controls={listboxId}
                                aria-activedescendant={
                                    activeOption >= 0 ? optionId(activeOption) : undefined
                                }
                                placeholder="Search chat conversations by title or id"
                                value={query}
                                onChange={(event) => {
                                    setQuery(event.target.value);
                                    setListOpen(true);
                                }}
                                onFocus={() => setListOpen(true)}
                                onClick={() => setListOpen(true)}
                                onKeyDown={handleComboboxKeyDown}
                                data-testid="generate-text-session-search"
                            />
                            {listOpen && filteredSessions.length > 0 && (
                                <GenerateComboList
                                    id={listboxId}
                                    role="listbox"
                                    aria-label="Chat conversations"
                                    data-testid="generate-text-session-list"
                                >
                                    {filteredSessions.map((session, index) => (
                                        <GenerateComboOption
                                            key={session.id}
                                            id={optionId(index)}
                                            role="option"
                                            aria-selected={index === activeOption}
                                            active={index === activeOption}
                                            onMouseDown={(event) => {
                                                // Keep focus in the input so the
                                                // click never races a blur that
                                                // closes the list first.
                                                event.preventDefault();
                                            }}
                                            onMouseEnter={() => setActiveIndex(index)}
                                            onClick={() => void chooseSession(session)}
                                            data-testid={`generate-text-session-option-${index}`}
                                        >
                                            <GenerateOptionTitle>
                                                {chatSessionLabel(session)}
                                            </GenerateOptionTitle>
                                            <GenerateOptionMeta>{session.id}</GenerateOptionMeta>
                                        </GenerateComboOption>
                                    ))}
                                </GenerateComboList>
                            )}
                            {listOpen &&
                                !sessionsLoading &&
                                sessions.length > 0 &&
                                filteredSessions.length === 0 && (
                                    <GenerateHint>No matching conversations.</GenerateHint>
                                )}
                        </GenerateCombo>

                        {sessionsLoading && (
                            <GenerateStatus
                                tone="muted"
                                role="status"
                                data-testid="generate-text-sessions-loading"
                            >
                                Loading conversations…
                            </GenerateStatus>
                        )}
                        {sessionsError && (
                            <GenerateRow>
                                <GenerateStatus
                                    tone="error"
                                    role="alert"
                                    data-testid="generate-text-sessions-error"
                                >
                                    {sessionsError}
                                </GenerateStatus>
                                <Btn
                                    type="button"
                                    onClick={() => void loadSessions(appliedRoot)}
                                    aria-label="Retry loading conversations"
                                    data-testid="generate-text-sessions-retry"
                                >
                                    Retry
                                </Btn>
                            </GenerateRow>
                        )}
                        {sessionsMessage && !sessionsError && !sessionsLoading && (
                            <GenerateStatus
                                tone="muted"
                                role="status"
                                data-testid="generate-text-sessions-status"
                            >
                                {sessionsMessage}
                            </GenerateStatus>
                        )}

                        {selectedSession && (
                            <GenerateChip data-testid="generate-text-selected-session">
                                Selected: {chatSessionLabel(selectedSession)} ({selectedSession.id})
                            </GenerateChip>
                        )}
                        {threadsLoading && (
                            <GenerateStatus
                                tone="muted"
                                role="status"
                                data-testid="generate-text-thread-loading"
                            >
                                Finding a readable conversation thread…
                            </GenerateStatus>
                        )}
                        {threadError && (
                            <GenerateStatus
                                tone="error"
                                role="alert"
                                data-testid="generate-text-thread-error"
                            >
                                {threadError}
                            </GenerateStatus>
                        )}
                        {selectedThread && !threadsLoading && (
                            <GenerateStatus
                                tone="muted"
                                role="status"
                                data-testid="generate-text-thread-status"
                            >
                                {threadSummary}
                            </GenerateStatus>
                        )}
                    </GenerateSection>

                    {/* ── Client-owned message array ────────────────── */}
                    <GenerateSection>
                        <GenerateSectionTitle>Messages</GenerateSectionTitle>
                        {messages.map((message, index) => (
                            <GenerateMessageRow key={`message-${index}`}>
                                <GenerateRoleSelect
                                    value={message.role}
                                    aria-label={`Message ${index + 1} role`}
                                    onChange={(event) =>
                                        updateMessage(index, {
                                            role: event.target.value === 'assistant' ? 'assistant' : 'user'
                                        })
                                    }
                                    data-testid={`generate-text-role-${index}`}
                                >
                                    <option value="user">user</option>
                                    <option value="assistant">assistant</option>
                                </GenerateRoleSelect>
                                <GenerateMessageTextarea
                                    rows={2}
                                    maxRows={6}
                                    value={message.content}
                                    aria-label={`Message ${index + 1} content`}
                                    placeholder="Message content"
                                    onChange={(event) =>
                                        updateMessage(index, { content: event.target.value })
                                    }
                                    data-testid={`generate-text-content-${index}`}
                                />
                                <GenerateRemove
                                    type="button"
                                    aria-label={`Remove message ${index + 1}`}
                                    title="Remove this message"
                                    onClick={() => removeMessage(index)}
                                    data-testid={`generate-text-remove-${index}`}
                                >
                                    ×
                                </GenerateRemove>
                            </GenerateMessageRow>
                        ))}
                        <GenerateRow>
                            <Btn
                                type="button"
                                onClick={addMessage}
                                aria-label="Add message"
                                data-testid="generate-text-add-message"
                            >
                                Add message
                            </Btn>
                        </GenerateRow>
                        <GenerateHint>
                            These messages are sent to the selected conversation; the field value
                            is only the first message.
                        </GenerateHint>
                    </GenerateSection>

                    {/* ── Response preview ─────────────────────────── */}
                    {response && (
                        <GenerateResponse
                            ref={responseRef}
                            role="status"
                            aria-live="polite"
                            aria-atomic="true"
                            tabIndex={-1}
                            data-testid="generate-text-response-block"
                        >
                            <GenerateResponseMeta>
                                Response
                                {response.model ? ` · ${response.model}` : ''}
                            </GenerateResponseMeta>
                            <GenerateResponseText data-testid="generate-text-response">
                                {response.content}
                            </GenerateResponseText>
                        </GenerateResponse>
                    )}

                    {generationNotice && (
                        <GenerateStatus
                            tone="muted"
                            role="status"
                            data-testid="generate-text-notice"
                        >
                            {generationNotice}
                        </GenerateStatus>
                    )}

                    {generationError && (
                        <GenerateStatus
                            tone="error"
                            role="alert"
                            data-testid="generate-text-error"
                        >
                            {generationError}
                        </GenerateStatus>
                    )}
                </GenerateScroll>

                <GenerateActions>
                    <GenerateActionGroup>
                        <Btn type="button" onClick={onClose} data-testid="generate-text-cancel">
                            Cancel
                        </Btn>
                    </GenerateActionGroup>
                    <GenerateActionGroup>
                        {generating && (
                            <Btn
                                type="button"
                                onClick={stopGeneration}
                                aria-label="Stop generating"
                                data-testid="generate-text-stop"
                            >
                                Stop
                            </Btn>
                        )}
                        <Btn
                            type="button"
                            onClick={() => void generate()}
                            disabled={generating || !canGenerate}
                            title={
                                canGenerate
                                    ? 'Generate a response from the selected conversation'
                                    : 'Choose a conversation with a readable thread first'
                            }
                            data-testid="generate-text-generate"
                        >
                            {generating ? 'Generating…' : 'Generate'}
                        </Btn>
                        <BtnPrimary
                            type="button"
                            className="sg-primary"
                            onClick={accept}
                            disabled={response === null || generating}
                            title={
                                response === null
                                    ? 'Generate a response first'
                                    : 'Write the response into the widget value'
                            }
                            data-testid="generate-text-accept"
                        >
                            Accept
                        </BtnPrimary>
                    </GenerateActionGroup>
                </GenerateActions>
            </GeneratePanel>
        </GenerateOverlay>
    );
};
