// GenerateTextDialog — model-assisted text generation for one workflow widget
// value.
//
// WHAT IT DOES: the dialog is seeded with the widget's CURRENT value as one
// user message. It lets the user configure the chat-assistant API root, search
// the available conversations, choose an effective model, edit the outgoing
// message array (roles user/assistant, add/remove), generate the next reply,
// preview it, and Accept it into the original widget value. Cancel, backdrop
// and Escape never touch the field.
//
// CHAT-ASSISTANT ONLY: every request goes to `/v1/chat-assistant` on port 5182
// (loopback 127.0.0.1 preset for a loopback page, fixed LAN 192.168.50.109 for
// every other page — the page hostname is never used to build an API URL). The
// dialog verifies `GET {root}/health` identifies the NoobScript chat assistant
// before it lists conversations or models, so a custom root on the wrong server
// fails clearly first. It never calls the generic harness (`/v1/harness`),
// `/sessions`, `/threads`, `/definition` or any client-side thread resolver —
// the server resolves host/entry threads internally. Port 5181 is reserved for
// the generic harness and is rejected with a 5182 correction.
//
// WHY THE ARRAY IS CLIENT-OWNED: the server route appends the client-supplied
// `messages` to the selected conversation, so the dialog owns the whole array
// and sends nothing outside it. The initial copy of the field value is
// therefore the first entry, not a separate `prompt` field.
//
// MODEL SELECTION: the explicit dashboard override (persisted under
// `comfyDashboard:chatAssistantModel:v1`) is separate from the displayed
// effective model. Precedence:
//   1. nonblank dashboard override (persisted when committed or generated),
//   2. the selected conversation's `.model` (last-used),
//   3. the catalog's `default_model`,
//   4. the first catalog id,
//   5. blank → omit `model` and let the server default.
// Conversation/catalog values are DERIVED, never written as global overrides;
// "Use conversation model" removes the explicit override. The effective model
// is sent as a one-shot sample override (the conversation is never PATCHed).
// Because that string is a generation input, ANY actual change to it —
// including an asynchronous catalog default/first resolution after an error or
// pending load — cancels the current attempt and clears the preview so Accept
// can never write an answer generated with a different model.
//
// Cross-references:
//   - api/chat.ts                    — root/model storage, paging, catalog, sample
//   - WidgetValueEditor.tsx          — the wand action that opens this dialog
//   - CopyableTextarea.tsx           — the copy/wand corner cluster
//   - PreferencesDialog.tsx          — dialog layout/button conventions mirrored here

import React from 'react';
import { styledComponent } from '@presource/react';
import {
    CHAT_ASSISTANT_LAN_ROOT,
    CHAT_ASSISTANT_LOCALHOST_ROOT,
    CHAT_ASSISTANT_PORT,
    chatAssistantRootProblem,
    chatConversationLabel,
    clearStoredChatAssistantModel,
    displayChatAssistantRoot,
    fetchChatAssistantHealth,
    fetchChatConversations,
    fetchChatModelCatalog,
    isGenericHarnessChatRoot,
    isReservedGenericHarnessPortRoot,
    normalizeChatAssistantRoot,
    persistChatAssistantModel,
    persistChatAssistantRoot,
    readStoredChatAssistantModel,
    resolveChatAssistantRoot,
    sampleChatResponse,
    type ChatConversationSummary,
    type ChatMessageInput,
    type ChatModelCatalog,
    type ChatSampleResponse
} from '../../../api';
import { getPageProtocol } from '../../../config';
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

// The Model field reuses the same boxed input look as the root field; the
// native datalist supplies catalog suggestions while manual ids stay legal.
const GenerateModelInput = styledComponent('input', {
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
}) as unknown as React.FC<React.InputHTMLAttributes<HTMLInputElement>>;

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

// The selected conversation summary; the search input itself stays a pure
// search field so reopening it lists every conversation again.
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

/** Human message for any thrown value (fetch failures are plain Errors). */
const errorText = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

/** Default outgoing array: exactly the field value, as one user message. */
const initialChatMessages = (value: string): ChatMessageInput[] => [{ role: 'user', content: value }];

/** Which precedence tier supplied the effective model (shown to the user). */
type ModelSource = 'override' | 'conversation' | 'default' | 'catalog' | 'none';

/** One-line explanation of where the effective model came from. */
const modelStatusText = (source: ModelSource, model: string): string => {
    if (source === 'override') return `Using dashboard override: ${model}`;
    if (source === 'conversation') return `Using conversation model: ${model}`;
    if (source === 'default') return `Using server default model: ${model}`;
    if (source === 'catalog') return `Using catalog model: ${model}`;
    return 'No model selected — the server default will be used.';
};

/** Placeholder states the next-best model while the override input is blank. */
const modelPlaceholderText = (
    conversationModel: string,
    defaultModel: string,
    firstModel: string
): string => {
    if (conversationModel.length > 0) return `Conversation model: ${conversationModel}`;
    if (defaultModel.length > 0) return `Server default: ${defaultModel}`;
    if (firstModel.length > 0) return `Catalog model: ${firstModel}`;
    return 'Manual model id';
};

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
    // Unique DOM id prefix for the combobox/listbox/datalist relationships.
    // Colons are stripped because useId's raw form is awkward in CSS selectors.
    const baseId = React.useId().replace(/:/g, '');

    // Root: the input is seeded from the same resolution the applied root uses
    // (override → remembered → fixed preset), so the first open already
    // targets the expected chat-assistant server.
    const [apiRootInput, setApiRootInput] = React.useState(() =>
        displayChatAssistantRoot(resolveChatAssistantRoot())
    );
    const [appliedRoot, setAppliedRoot] = React.useState(() => resolveChatAssistantRoot());
    const [rootError, setRootError] = React.useState('');
    const [rootMessage, setRootMessage] = React.useState('');

    // Identity gate state. A root is only usable for conversations/models after
    // GET /health has proven it is the chat-assistant service; this error is the
    // visible outcome of a wrong server (generic harness, unrelated HTTP server,
    // 404 route) and must never coexist with roster/model state.
    const [healthLoading, setHealthLoading] = React.useState(false);
    const [healthError, setHealthError] = React.useState('');

    // Conversation roster + combobox state. `query` is SEARCH text only; the
    // selected conversation is shown as a chip so reopening the list is not
    // filtered to the current choice.
    const [conversations, setConversations] = React.useState<ChatConversationSummary[]>([]);
    const [conversationsLoading, setConversationsLoading] = React.useState(false);
    const [conversationsError, setConversationsError] = React.useState('');
    const [conversationsMessage, setConversationsMessage] = React.useState('');
    const [query, setQuery] = React.useState('');
    const [listOpen, setListOpen] = React.useState(false);
    const [activeIndex, setActiveIndex] = React.useState(0);
    const [selectedConversation, setSelectedConversation] =
        React.useState<ChatConversationSummary | null>(null);

    // Model catalog for the applied root. Loading/error never blocks
    // generation: an override or conversation model is already effective.
    const [modelCatalog, setModelCatalog] = React.useState<ChatModelCatalog | null>(null);
    const [modelsLoading, setModelsLoading] = React.useState(false);
    const [modelsError, setModelsError] = React.useState('');

    // The model input is the EXPLICIT dashboard override editor, seeded from
    // the comfy-only storage key. It stays separate from the derived effective
    // model: conversation/catalog defaults are display values only.
    const [modelInput, setModelInput] = React.useState(() => readStoredChatAssistantModel());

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

    // Guards: request ids keep a late response from an older root from
    // painting, abort controllers let unmount/replacement cancel fetches, and
    // the ref blocks a double click before React re-renders the disabled
    // Generate button. For generation the controller identity is ALSO the
    // attempt token: Stop clears the ref before aborting, so an abort-ignoring
    // fetch that resolves later can never install its answer.
    const conversationsRequestId = React.useRef(0);
    const modelsRequestId = React.useRef(0);
    const conversationsAbort = React.useRef<AbortController | null>(null);
    const modelsAbort = React.useRef<AbortController | null>(null);
    const generateAbort = React.useRef<AbortController | null>(null);
    const generatingRef = React.useRef(false);
    const mountedRef = React.useRef(true);

    // Health identity cache + the root-load epoch. `verifiedRoots` remembers
    // successful health checks for THIS dialog instance, keyed by normalized
    // applied root: retries/listing reloads for that root never re-probe. A
    // failure is never cached, so Retry re-verifies. `rootLoadEpoch` invalidates
    // any health/load continuation that started for an older root or an earlier
    // StrictMode setup; a stale health answer can therefore never establish
    // rosters/models (or overwrite the current root's state).
    const verifiedRoots = React.useRef(new Set<string>());
    const healthAbort = React.useRef<AbortController | null>(null);
    const rootLoadEpoch = React.useRef(0);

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
    // result (conversations/models/response) would be discarded.
    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            // Invalidate the whole root-load pipeline BEFORE aborting: a mocked
            // or abort-ignoring fetch that settles later must fail both the
            // mounted check and the epoch check, including on StrictMode's
            // setup → cleanup → setup replay.
            rootLoadEpoch.current += 1;
            healthAbort.current?.abort();
            conversationsAbort.current?.abort();
            modelsAbort.current?.abort();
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

    // Load the conversation roster for one root. A new load supersedes the
    // previous one: both the abort and the request-id check make that explicit.
    const loadConversations = React.useCallback(async (root: string) => {
        const requestId = ++conversationsRequestId.current;
        conversationsAbort.current?.abort();
        const controller = new AbortController();
        conversationsAbort.current = controller;

        setConversationsLoading(true);
        setConversationsError('');
        setConversationsMessage('');
        try {
            const loaded = await fetchChatConversations(root, { signal: controller.signal });
            if (!mountedRef.current || requestId !== conversationsRequestId.current) return;
            setConversations(loaded);
            setConversationsMessage(
                loaded.length === 0
                    ? 'No chat conversations found on this API root.'
                    : `${loaded.length} conversation${loaded.length === 1 ? '' : 's'} loaded.`
            );
        } catch (error) {
            if (!mountedRef.current || requestId !== conversationsRequestId.current) return;
            if (controller.signal.aborted) return;
            setConversations([]);
            setConversationsError(errorText(error));
        } finally {
            if (mountedRef.current && requestId === conversationsRequestId.current) {
                setConversationsLoading(false);
            }
        }
    }, []);

    // Load the model catalog for one root. Failure is non-blocking: generation
    // still works with an override/conversation model or the server default.
    const loadModels = React.useCallback(async (root: string) => {
        const requestId = ++modelsRequestId.current;
        modelsAbort.current?.abort();
        const controller = new AbortController();
        modelsAbort.current = controller;

        setModelsLoading(true);
        setModelsError('');
        try {
            const catalog = await fetchChatModelCatalog(root, { signal: controller.signal });
            if (!mountedRef.current || requestId !== modelsRequestId.current) return;
            setModelCatalog(catalog);
        } catch (error) {
            if (!mountedRef.current || requestId !== modelsRequestId.current) return;
            if (controller.signal.aborted) return;
            setModelCatalog(null);
            setModelsError(errorText(error));
        } finally {
            if (mountedRef.current && requestId === modelsRequestId.current) {
                setModelsLoading(false);
            }
        }
    }, []);

    // Identity-gated root load. Every applied-root open, root change and
    // health Retry enters here:
    //   1. if the root was already verified in this dialog, reuse the cache;
    //   2. otherwise call GET /health BEFORE any conversations/models request;
    //   3. on success cache the root and start both listers in parallel;
    //   4. on failure clear roster/model state and stop — no generic session
    //      endpoint is ever touched for an unverified root.
    // The epoch guards stale continuations from an old root or StrictMode's
    // replayed effect; the controller aborts a superseded probe.
    const runRootLoad = React.useCallback(
        async (root: string) => {
            const epoch = ++rootLoadEpoch.current;
            healthAbort.current?.abort();
            healthAbort.current = null;
            setHealthLoading(false);
            setHealthError('');

            // Configured roots that can never answer the chat routes (generic
            // harness path or reserved 5181 port) are rejected BEFORE any
            // network call. The root section's warning already carries the
            // actionable correction, so no /health, /sessions or generic
            // harness request is ever issued for them.
            if (isGenericHarnessChatRoot(root) || isReservedGenericHarnessPortRoot(root)) {
                conversationsRequestId.current += 1;
                conversationsAbort.current?.abort();
                conversationsAbort.current = null;
                modelsRequestId.current += 1;
                modelsAbort.current?.abort();
                modelsAbort.current = null;
                setConversations([]);
                setConversationsLoading(false);
                setConversationsError('');
                setConversationsMessage('');
                setModelCatalog(null);
                setModelsLoading(false);
                setModelsError('');
                return;
            }

            if (!verifiedRoots.current.has(root)) {
                const controller = new AbortController();
                healthAbort.current = controller;
                setHealthLoading(true);
                try {
                    await fetchChatAssistantHealth(root, { signal: controller.signal });
                    if (!mountedRef.current || epoch !== rootLoadEpoch.current) return;
                    verifiedRoots.current.add(root);
                } catch (error) {
                    if (!mountedRef.current || epoch !== rootLoadEpoch.current) return;
                    if (controller.signal.aborted) return;
                    // A health failure must not establish list/model state:
                    // invalidate any old in-flight listers and clear both
                    // surfaces before showing the identity error.
                    conversationsRequestId.current += 1;
                    conversationsAbort.current?.abort();
                    conversationsAbort.current = null;
                    modelsRequestId.current += 1;
                    modelsAbort.current?.abort();
                    modelsAbort.current = null;
                    setConversations([]);
                    setConversationsLoading(false);
                    setConversationsError('');
                    setConversationsMessage('');
                    setModelCatalog(null);
                    setModelsLoading(false);
                    setModelsError('');
                    setHealthError(errorText(error));
                    return;
                } finally {
                    if (healthAbort.current === controller) healthAbort.current = null;
                    if (mountedRef.current && epoch === rootLoadEpoch.current) {
                        setHealthLoading(false);
                    }
                }
            }

            if (!mountedRef.current || epoch !== rootLoadEpoch.current) return;
            void loadConversations(root);
            void loadModels(root);
        },
        [loadConversations, loadModels]
    );

    // First open (and every applied-root change) verifies identity, then lists
    // conversations and models immediately — no reload and no second action.
    React.useEffect(() => {
        void runRootLoad(appliedRoot);
    }, [appliedRoot, runRootLoad]);

    // Per-surface Retry keeps its original narrow behavior once the root is
    // verified. If identity failed, the same button re-runs the health gate
    // first and only then loads both lists; a failed gate is never cached.
    const retryConversations = () => {
        if (verifiedRoots.current.has(appliedRoot)) {
            void loadConversations(appliedRoot);
            return;
        }
        void runRootLoad(appliedRoot);
    };

    const retryModels = () => {
        if (verifiedRoots.current.has(appliedRoot)) {
            void loadModels(appliedRoot);
            return;
        }
        void runRootLoad(appliedRoot);
    };

    // Reset the highlighted option whenever the visible set changes.
    React.useEffect(() => {
        setActiveIndex(0);
    }, [query, conversations]);

    // Keep the keyboard-active option inside the bounded listbox. jsdom has no
    // scrollIntoView, so guard the call (tests can also spy on it).
    React.useEffect(() => {
        if (!listOpen || activeIndex < 0) return;
        const element =
            typeof document === 'undefined'
                ? null
                : document.getElementById(`${baseId}-conversation-${activeIndex}`);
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

    // Cancel an in-flight generation without surfacing an error. Used when the
    // root, the selected conversation or the effective model changes: a reply
    // produced for the old target must never appear acceptable for the new one.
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
        const normalized = normalizeChatAssistantRoot(apiRootInput);
        if (normalized === null) {
            setRootError('Enter an http(s) URL or a same-origin path starting with /.');
            setRootMessage('');
            return;
        }

        // A generic harness root can never answer the chat-assistant routes.
        // Refuse it with the exact replacement instead of saving a root that
        // only fails later as a bare fetch/CORS error.
        if (isGenericHarnessChatRoot(normalized)) {
            setRootError(
                chatAssistantRootProblem(normalized, getPageProtocol()) ??
                    'This root targets the generic harness. Enter the chat-assistant root instead.'
            );
            setRootMessage('');
            return;
        }

        // Port 5181 is reserved for the generic standalone harness by
        // architecture. Refuse a chat-assistant URL there even when the path
        // looks right, and point at 5182 immediately — health would fail, but
        // the configuration error deserves the direct correction.
        if (isReservedGenericHarnessPortRoot(normalized)) {
            setRootError(
                chatAssistantRootProblem(normalized, getPageProtocol()) ??
                    `This root targets port 5181, which is reserved for the generic harness. ` +
                        `Enter the chat-assistant root on port ${CHAT_ASSISTANT_PORT}.`
            );
            setRootMessage('');
            return;
        }

        // Never claim a save the browser refused. `appliedRoot`/`load*` are
        // React state inside THIS dialog instance — reopening resolves the
        // root afresh (override → remembered → preset), so a refused write does
        // not survive a new dialog, page reload or page load. The wording says
        // "this dialog" rather than overclaiming page-level persistence.
        const saved = persistChatAssistantRoot(normalized);
        setApiRootInput(displayChatAssistantRoot(normalized));
        setRootError('');
        setRootMessage(
            saved?.stored === true
                ? 'Chat-assistant API root saved.'
                : 'Chat-assistant API root applied for this dialog, but could not be saved.'
        );

        const rootChanged = normalized !== appliedRoot;

        // A root change invalidates everything fetched from the old one,
        // including an in-flight generation, health probe and any stale
        // roster/selection. The request ids/epoch are bumped BEFORE the new
        // effect starts so an abort-ignoring old fetch can never repopulate the
        // old conversations or attach an old-root health result.
        cancelGeneration();
        rootLoadEpoch.current += 1;
        healthAbort.current?.abort();
        healthAbort.current = null;
        setHealthLoading(false);
        setHealthError('');
        conversationsRequestId.current += 1;
        conversationsAbort.current?.abort();
        conversationsAbort.current = null;
        modelsRequestId.current += 1;
        modelsAbort.current?.abort();
        modelsAbort.current = null;
        setSelectedConversation(null);
        setQuery('');
        setListOpen(false);
        setResponse(null);
        setGenerationError('');
        setGenerationNotice('');

        if (rootChanged) {
            // Promptly hide the old root's roster/catalog; a stale option must
            // never be selectable against the new root even for one render.
            setConversations([]);
            setConversationsError('');
            setConversationsMessage('');
            setConversationsLoading(false);
            setModelCatalog(null);
            setModelsError('');
            setModelsLoading(false);
            setAppliedRoot(normalized);
            return;
        }

        void runRootLoad(normalized);
    };

    // Select one conversation. A reply generated for the previously selected
    // conversation is no longer acceptable for this one, so selection cancels
    // and clears it. The conversation's `.model` becomes effective immediately
    // when no explicit dashboard override is set.
    const chooseConversation = React.useCallback(
        (conversation: ChatConversationSummary) => {
            cancelGeneration();
            setSelectedConversation(conversation);
            setQuery('');
            setListOpen(false);
            setResponse(null);
            setGenerationError('');
            setGenerationNotice('');
        },
        [cancelGeneration]
    );

    // Search title OR id (case-insensitive); the full roster shows while the
    // search field is blank.
    const filteredConversations = React.useMemo(() => {
        const needle = query.trim().toLowerCase();
        if (needle.length === 0) return conversations;
        return conversations.filter(
            (conversation) =>
                chatConversationLabel(conversation).toLowerCase().includes(needle) ||
                conversation.id.toLowerCase().includes(needle)
        );
    }, [query, conversations]);

    const optionId = (index: number) => `${baseId}-conversation-${index}`;
    const listboxId = `${baseId}-conversation-list`;
    const activeOption =
        listOpen && filteredConversations.length > 0
            ? Math.min(activeIndex, filteredConversations.length - 1)
            : -1;

    // Keyboard contract: ArrowDown/ArrowUp move the visible active option,
    // Enter selects it, Escape closes the suggestions first and only a second
    // Escape (list already closed) dismisses the dialog.
    const handleComboboxKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            setListOpen(true);
            if (filteredConversations.length === 0) return;
            setActiveIndex((current) =>
                listOpen ? Math.min(filteredConversations.length - 1, current + 1) : 0
            );
            return;
        }
        if (event.key === 'ArrowUp') {
            event.preventDefault();
            setListOpen(true);
            if (filteredConversations.length === 0) return;
            setActiveIndex((current) =>
                listOpen ? Math.max(0, current - 1) : filteredConversations.length - 1
            );
            return;
        }
        if (event.key === 'Enter') {
            if (!listOpen || filteredConversations.length === 0) return;
            event.preventDefault();
            const conversation = filteredConversations[Math.max(0, activeOption)];
            if (conversation) chooseConversation(conversation);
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

    // Commit the explicit override to the comfy-only storage key. A blank value
    // removes the key; conversation-derived values are never persisted here.
    const commitModelOverride = () => {
        const persisted = persistChatAssistantModel(modelInput);
        if (persisted !== modelInput) setModelInput(persisted);
    };

    // Reset the explicit override so the selected conversation's last-used
    // model (or catalog/server default) becomes effective again. The
    // effective-model observer cancels/clears any preview generated with the
    // old model.
    const useConversationModel = () => {
        clearStoredChatAssistantModel();
        setModelInput('');
    };

    // Effective-model precedence. All derived tiers are display-only: they are
    // recomputed every render and never written back as a global override.
    const explicitModel = modelInput.trim();
    const conversationModel = selectedConversation?.model?.trim() ?? '';
    const catalogDefaultModel = modelCatalog?.defaultModel?.trim() ?? '';
    const catalogFirstModel = modelCatalog?.models[0]?.trim() ?? '';
    const effectiveModel =
        explicitModel || conversationModel || catalogDefaultModel || catalogFirstModel;
    const modelSource: ModelSource =
        explicitModel.length > 0
            ? 'override'
            : conversationModel.length > 0
              ? 'conversation'
              : catalogDefaultModel.length > 0
                ? 'default'
                : catalogFirstModel.length > 0
                  ? 'catalog'
                  : 'none';
    const modelPlaceholder = modelPlaceholderText(
        conversationModel,
        catalogDefaultModel,
        catalogFirstModel
    );

    // EFFECTIVE MODEL IS A GENERATION INPUT: it is what `generate` sends as the
    // one-shot `model` override, and it can change WITHOUT a model-input edit —
    // the catalog resolves its default/first id asynchronously after an error
    // or while loading. A preview produced while the effective model was X must
    // never stay acceptable once it becomes Y, and an attempt for X must not
    // land late as Y's answer.
    //
    // Observe the derived value instead of invalidating from each event handler
    // so every path (typed override, conversation switch, catalog resolution,
    // retry) is covered by construction. The ref records the value seen by the
    // previous committed render:
    //   - null on the first commit means "baseline only" (nothing has been
    //     generated yet), which also keeps StrictMode's setup replay inert;
    //   - an unchanged value on unrelated renders (search text, list open,
    //     unapplied root draft, message typing handled elsewhere) is a no-op,
    //     so those still keep the preview;
    //   - a real change cancels the in-flight attempt and clears the response.
    // useLayoutEffect (not useEffect) runs before paint, so the stale Accept
    // button is never presented for a frame after the model changed.
    const observedEffectiveModel = React.useRef<string | null>(null);
    React.useLayoutEffect(() => {
        const previous = observedEffectiveModel.current;
        observedEffectiveModel.current = effectiveModel;
        if (previous === null || previous === effectiveModel) return;
        cancelGeneration();
        setResponse(null);
    }, [effectiveModel, cancelGeneration]);

    // Generation. Disabled while a submission is in flight; the ref closes the
    // double-click window before React has painted the disabled button.
    const generate = async () => {
        if (generatingRef.current) return;
        if (selectedConversation === null) {
            setGenerationError('Choose a chat conversation first.');
            return;
        }

        // A nonblank override is committed here as well; a blank one must not
        // resurrect a previous global override.
        if (explicitModel.length > 0) persistChatAssistantModel(explicitModel);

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
                selectedConversation.id,
                messages,
                effectiveModel,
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
            // only B may finish it.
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

    // A selected conversation is the whole generation prerequisite: the server
    // resolves its host/entry thread internally, so no thread lookup gate.
    const canGenerate = selectedConversation !== null;

    // A configured root that cannot work is named immediately (legacy harness
    // or HTTPS→plain-http mixed content), not only after a failed fetch.
    const rootWarning = chatAssistantRootProblem(appliedRoot, getPageProtocol());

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
                    {/* ── Chat-assistant API root ───────────────────── */}
                    <GenerateSection>
                        <GenerateSectionTitle>Chat-assistant API root</GenerateSectionTitle>
                        <GenerateRow>
                            <GenerateRootInput
                                ref={rootInputRef}
                                type="text"
                                value={apiRootInput}
                                aria-label="Chat-assistant API root"
                                placeholder="http://127.0.0.1:5182/v1/chat-assistant"
                                onChange={(event) => setApiRootInput(event.target.value)}
                                onKeyDown={(event) => {
                                    if (event.key === 'Enter') applyApiRoot();
                                }}
                                data-testid="generate-text-api-root"
                            />
                            <Btn
                                type="button"
                                onClick={applyApiRoot}
                                aria-label="Save chat-assistant API root"
                                data-testid="generate-text-apply-root"
                            >
                                Apply
                            </Btn>
                        </GenerateRow>
                        <GenerateHint>
                            Preset: loopback dashboards use {CHAT_ASSISTANT_LOCALHOST_ROOT}; every
                            other page (LAN, public DNS, custom domain or GitHub Pages) uses the
                            fixed LAN server {CHAT_ASSISTANT_LAN_ROOT}. The page hostname is never
                            used as the API host. Absolute http(s) roots and same-origin paths are
                            accepted; custom non-5181 ports are allowed, while 5181 is reserved for
                            the generic harness.
                        </GenerateHint>
                        <GenerateHint>
                            The dashboard verifies GET /health identifies the NoobScript
                            chat assistant (service noobscript-chat-assistant, api_root
                            /v1/chat-assistant) before listing conversations or models; a custom
                            root on the wrong server fails here first.
                        </GenerateHint>
                        <GenerateHint>
                            All browser origins are allowed, so a cross-origin page needs no
                            server configuration. If the dialog still cannot reach the server,
                            check the root and port above; a LAN dashboard also needs the server
                            to bind a reachable interface with CHAT_ASSISTANT_HOST=0.0.0.0; an
                            HTTPS page cannot call a plain-http listener (mixed content, not
                            CORS); and a private-network request may still need the browser's
                            Private Network Access permission.
                        </GenerateHint>
                        {healthLoading && (
                            <GenerateStatus
                                tone="muted"
                                role="status"
                                data-testid="generate-text-health-loading"
                            >
                                Verifying chat-assistant server…
                            </GenerateStatus>
                        )}
                        {healthError && (
                            <GenerateRow>
                                <GenerateStatus
                                    tone="error"
                                    role="alert"
                                    data-testid="generate-text-health-error"
                                >
                                    {healthError}
                                </GenerateStatus>
                                <Btn
                                    type="button"
                                    onClick={() => void runRootLoad(appliedRoot)}
                                    aria-label="Retry chat-assistant health check"
                                    data-testid="generate-text-health-retry"
                                >
                                    Retry
                                </Btn>
                            </GenerateRow>
                        )}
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
                        {rootWarning && (
                            <GenerateStatus
                                tone="error"
                                role="alert"
                                data-testid="generate-text-root-warning"
                            >
                                {rootWarning}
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
                            {listOpen && filteredConversations.length > 0 && (
                                <GenerateComboList
                                    id={listboxId}
                                    role="listbox"
                                    aria-label="Chat conversations"
                                    data-testid="generate-text-session-list"
                                >
                                    {filteredConversations.map((conversation, index) => (
                                        <GenerateComboOption
                                            key={conversation.id}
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
                                            onClick={() => chooseConversation(conversation)}
                                            data-testid={`generate-text-session-option-${index}`}
                                        >
                                            <GenerateOptionTitle>
                                                {chatConversationLabel(conversation)}
                                            </GenerateOptionTitle>
                                            <GenerateOptionMeta>{conversation.id}</GenerateOptionMeta>
                                        </GenerateComboOption>
                                    ))}
                                </GenerateComboList>
                            )}
                            {listOpen &&
                                !conversationsLoading &&
                                conversations.length > 0 &&
                                filteredConversations.length === 0 && (
                                    <GenerateHint>No matching conversations.</GenerateHint>
                                )}
                        </GenerateCombo>

                        {conversationsLoading && (
                            <GenerateStatus
                                tone="muted"
                                role="status"
                                data-testid="generate-text-sessions-loading"
                            >
                                Loading conversations…
                            </GenerateStatus>
                        )}
                        {conversationsError && (
                            <GenerateRow>
                                <GenerateStatus
                                    tone="error"
                                    role="alert"
                                    data-testid="generate-text-sessions-error"
                                >
                                    {conversationsError}
                                </GenerateStatus>
                                <Btn
                                    type="button"
                                    onClick={retryConversations}
                                    aria-label="Retry loading conversations"
                                    data-testid="generate-text-sessions-retry"
                                >
                                    Retry
                                </Btn>
                            </GenerateRow>
                        )}
                        {conversationsMessage && !conversationsError && !conversationsLoading && (
                            <GenerateStatus
                                tone="muted"
                                role="status"
                                data-testid="generate-text-sessions-status"
                            >
                                {conversationsMessage}
                            </GenerateStatus>
                        )}

                        {selectedConversation && (
                            <GenerateChip data-testid="generate-text-selected-session">
                                {`Selected: ${chatConversationLabel(selectedConversation)} (${selectedConversation.id})`}
                            </GenerateChip>
                        )}
                    </GenerateSection>

                    {/* ── Effective model / explicit override ──────── */}
                    <GenerateSection>
                        <GenerateSectionTitle>Model</GenerateSectionTitle>
                        <GenerateRow>
                            <GenerateModelInput
                                type="text"
                                list={`${baseId}-model-list`}
                                value={modelInput}
                                aria-label="Model"
                                placeholder={modelPlaceholder}
                                onChange={(event) => {
                                    // The effective-model observer below owns
                                    // preview invalidation; a raw keystroke only
                                    // updates the override editor.
                                    setModelInput(event.target.value);
                                }}
                                onBlur={commitModelOverride}
                                onKeyDown={(event) => {
                                    if (event.key === 'Enter') commitModelOverride();
                                }}
                                data-testid="generate-text-model-input"
                            />
                            <Btn
                                type="button"
                                onClick={useConversationModel}
                                disabled={explicitModel.length === 0}
                                title={
                                    explicitModel.length > 0
                                        ? 'Remove the dashboard override and follow the selected conversation model'
                                        : 'No dashboard model override is set'
                                }
                                data-testid="generate-text-model-reset"
                            >
                                Use conversation model
                            </Btn>
                        </GenerateRow>
                        <datalist id={`${baseId}-model-list`}>
                            {(modelCatalog?.models ?? []).map((model) => (
                                <option key={model} value={model} />
                            ))}
                        </datalist>
                        {modelsLoading && (
                            <GenerateStatus
                                tone="muted"
                                role="status"
                                data-testid="generate-text-models-loading"
                            >
                                Loading models…
                            </GenerateStatus>
                        )}
                        {modelsError && (
                            <GenerateRow>
                                <GenerateStatus
                                    tone="error"
                                    role="alert"
                                    data-testid="generate-text-models-error"
                                >
                                    {modelsError}
                                </GenerateStatus>
                                <Btn
                                    type="button"
                                    onClick={retryModels}
                                    aria-label="Retry loading models"
                                    data-testid="generate-text-models-retry"
                                >
                                    Retry
                                </Btn>
                            </GenerateRow>
                        )}
                        <GenerateStatus
                            tone="muted"
                            role="status"
                            data-testid="generate-text-model-status"
                        >
                            {modelStatusText(modelSource, effectiveModel)}
                        </GenerateStatus>
                        <GenerateHint>
                            Model ids come from GET /models on this root; manual ids are allowed.
                            The dashboard override is stored for this dashboard only, and the
                            effective model is sent per sample without changing the conversation.
                        </GenerateHint>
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
                                    : 'Choose a chat conversation first'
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
