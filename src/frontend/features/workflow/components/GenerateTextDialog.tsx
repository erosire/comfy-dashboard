// GenerateTextDialog — chat-style model-assisted text generation for one
// workflow widget value.
//
// WHAT IT DOES: the dialog is seeded with TWO assistant blocks — the widget's
// CURRENT value first, an empty block second for whatever the user wants to
// type. It lets the user search the available conversations, edit the outgoing
// message array (Assistant/User toggle, add/remove), regenerate any single
// assistant block IN PLACE with live SSE streaming, and CHOOSE any block with its
// per-block "→" button — which writes exactly that block's content into the
// widget and closes. The footer's Generate is a HANDOFF: the dialog flushes its
// history, closes, and the PARENT streams the reply directly into the front
// field (the dialog unmounts, so it cannot own that stream). There is no global
// Accept button, and close/backdrop/Escape never touch the field.
//
// REMEMBERED CONVERSATION: the chosen conversation id is persisted GLOBALLY
// (`comfyDashboard:chatAssistantConversation:v1`, like the model override) so a
// reopened dialog continues the same chat. It is restored once per successful
// roster load, never overwrites a selection made while the roster was loading,
// is forgotten when the remembered id is not in the loaded roster, and is
// forgotten on an API-root change (a selection belongs to the old roster).
//
// PERSISTED HISTORY: the full message array is stored per chatbox on the Comfy
// service (`/v1/comfy/workflows/:id/chat/:chatboxKey`) and restored verbatim
// on reopen, so a reopened dialog continues the conversation instead of
// resetting to the current widget value. The dialog loads once on open; a
// history failure is non-blocking (generation still works, a small status line
// explains) and disables saving so a failed read can never clobber the stored
// array. After the load settles, edits are PUT with a ~500ms debounce; choosing
// a block, closing or handing off to the field flushes AND AWAITS the pending
// save before invoking the parent (which then refetches revisions). The very
// first seed is never PUT — only a real edit saves.
//
// IMMEDIATE EFFECTS: there is no Apply or "Use conversation model" button. The
// API root commits on blur/Enter, the model picker commits the moment a model is
// typed or selected, and the conversation picker takes effect on selection. The
// rarely changed controls (API root + model) live in a collapsed "Server & model"
// panel; the effective model is surfaced in the conversation heading as
// `Conversations (#model)`.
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
// therefore the first entry, not a separate `prompt` field. Generate hands the
// current queue to the field owner; regenerating a block sends only the blocks
// BEFORE it and replaces that block in place (the same prefix-only rule as
// `packages/loadscript/chat/src/dashboard/plugins/source.ts` `regenerate`, whose
// offline branch uses `transcript.slice(0, index)`).
//
// MODEL SELECTION: the explicit dashboard override (persisted under
// `comfyDashboard:chatAssistantModel:v1`) is separate from the displayed
// effective model. Precedence:
//   1. nonblank dashboard override (persisted when picked/typed and on blur),
//   2. the selected conversation's `.model` (last-used),
//   3. the catalog's `default_model`,
//   4. the first catalog id,
//   5. blank → omit `model` and let the server default.
// Conversation/catalog values are DERIVED, never written as global overrides;
// the model list's first "Conversation model"/"Server default" entry clears the
// override immediately. The effective model is sent as a one-shot sample
// override (the conversation is never PATCHed).
//
// Cross-references:
//   - api/chat.ts                    — root/model/conversation storage, paging,
//                                      catalog, JSON sample + SSE stream
//   - api/chatHistory.ts             — per-chatbox GET/PUT (workflow id + key)
//   - WidgetValueEditor.tsx          — the wand action, chatbox key, revisions and
//                                      the field-owned stream Generate hands off to
//   - CopyableTextarea.tsx           — the copy/wand (and streaming stop) controls
//   - PreferencesDialog.tsx          — dialog layout/button conventions mirrored here
//   - packages/loadscript/chat/      — chat UI + the prefix-only regenerate rule
//   - packages/typecrate/comfy/      — the server side of the chat-history routes

import React from 'react';
import { styledComponent } from '@presource/react';
// Refresh (regenerate, inside the message box bottom-right) and arrow-right
// (choose this block, inside the message box top-right) glyphs.
import { ArrowRightIcon, RefreshIcon } from '@rightless/icons';
import {
    CHAT_ASSISTANT_PORT,
    chatAssistantRootProblem,
    chatConversationLabel,
    clearStoredChatAssistantConversation,
    displayChatAssistantRoot,
    fetchChatAssistantHealth,
    fetchChatConversations,
    fetchChatHistory,
    fetchChatModelCatalog,
    isGenericHarnessChatRoot,
    isReservedGenericHarnessPortRoot,
    normalizeChatAssistantRoot,
    persistChatAssistantConversation,
    persistChatAssistantModel,
    persistChatAssistantRoot,
    readStoredChatAssistantConversation,
    readStoredChatAssistantModel,
    resolveChatAssistantRoot,
    saveChatHistory,
    streamChatSample,
    type ChatConversationSummary,
    type ChatHistoryMessage,
    type ChatMessageInput,
    type ChatModelCatalog
} from '../../../api';
import { resolveBaseUrl } from '../../../config';
import { theme } from '../../../styles';
import { AutoGrowTextarea, type AutoGrowTextareaProps } from './AutoGrowTextarea';
import { Btn } from './ui';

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
    outline: 'none',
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

// The body scrolls while the header and footer stay fixed, so the message array
// can grow without pushing the Generate action off-screen.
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
    overflowWrap: 'anywhere' as const,
    color: theme.textDim
});

const GenerateRow = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minWidth: 0
});

// Collapsed "Server & model" container. The summary is a real button (not a
// <details> element) so the body is only in the DOM while open and the toggle
// carries aria-expanded/aria-controls explicitly. Deliberately NOT
// overflow:hidden: the model combobox's listbox is absolutely positioned below
// its input and must be able to paint over the Conversation section.
const GenerateAdvanced = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusMd,
    backgroundColor: theme.surface1
});

const GenerateAdvancedToggle = styledComponent('button', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    width: '100%',
    padding: '8px 10px',
    boxSizing: 'border-box' as const,
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    fontWeight: 700,
    letterSpacing: 0.4,
    textTransform: 'uppercase' as const,
    color: theme.textDim,
    backgroundColor: theme.surface2,
    border: 'none',
    borderTopLeftRadius: theme.radiusMd,
    borderTopRightRadius: theme.radiusMd,
    cursor: 'pointer',
    outline: 'none',
    ...focusVisible
}) as unknown as React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>>;

const GenerateAdvancedChevron = styledComponent<{ open: boolean }>('span', {
    fontSize: theme.fontSize.md,
    lineHeight: 1,
    color: theme.textFaint,
    transform: ({ open }) => (open ? 'rotate(90deg)' : 'rotate(0deg)'),
    transition: `transform ${theme.transition}`
});

const GenerateAdvancedBody = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: 14,
    padding: 12,
    borderTop: `1px solid ${theme.border}`
});

// Root and model fields share the same boxed input look; the model input is
// additionally a searchable combobox with a fully controlled listbox (the
// native datalist this replaced is invisible/unusable on mobile).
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
// Both the conversation picker and the model picker use it.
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

const GenerateMessageRow = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6
});

// The left rail stacks the role label over the remove (×) control. The
// regenerate (↻) and choose (→) actions live INSIDE the message box corners
// (bottom-right and top-right), mirroring the field's copy/wand placement
// instead of taking a second rail column.
const GenerateMessageSide = styledComponent('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    width: 84,
    flex: '0 0 auto',
    minWidth: 0
});

const GenerateMessageActions = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    gap: 4
});

// The positioned shell for the in-box corner controls: "→" chooses the block
// (top-right) and "↻" regenerates it (bottom-right). The textarea stays a flex
// child so it fills the row exactly like before.
const GenerateMessageShell = styledComponent('div', {
    position: 'relative',
    display: 'flex',
    flex: '1 1 auto',
    minWidth: 0
});

// Per-block "choose this block" control — top-right, like the field's copy.
const GenerateMessageChoose = styledComponent('div', {
    position: 'absolute',
    top: 3,
    right: 4,
    zIndex: 1,
    display: 'flex'
});

// Regenerate control — bottom-right inside the box, like the field's wand.
const GenerateMessageRefresh = styledComponent('div', {
    position: 'absolute',
    bottom: 3,
    right: 4,
    zIndex: 1,
    display: 'flex'
});

const GenerateRoleToggle = styledComponent('button', {
    width: '100%',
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
}) as unknown as React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>>;

// The message field reuses AutoGrowTextarea so long prompts stay readable;
// minRows/maxRows reserve three lines and cap one message at six. The right
// padding reserves the corner column for the in-box "→" (top) and "↻" (bottom)
// controls, exactly like the field's copy/wand reserve.
const GenerateMessageTextarea = styledComponent(AutoGrowTextarea, {
    display: 'block',
    flex: '1 1 auto',
    width: 'auto',
    minWidth: 0,
    padding: '3px 30px 3px 6px',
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

const GenerateMessageAction = styledComponent('button', {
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
    cursor: 'pointer',
    outline: 'none',
    ...focusVisible
}) as unknown as React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>>;

// The add control sits below the message rows, aligned to their right edge.
const GenerateAddRow = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    justifyContent: 'flex-end'
});

const GenerateActions = styledComponent('div', {
    display: 'flex',
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    flexWrap: 'wrap' as const,
    gap: 8,
    padding: '12px 20px 16px',
    flex: '0 0 auto',
    borderTop: `1px solid ${theme.border}`
});

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Human message for any thrown value (fetch failures are plain Errors). */
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Two assistant blocks: the field value first, then an empty typing block. */
const initialChatMessages = (value: string): ChatMessageInput[] => [
    // Block 1: the widget's current prompt (the "revisions" baseline).
    { role: 'assistant', content: value },
    // Block 2: empty, for whatever the user wants to type next.
    { role: 'assistant', content: '' }
];

/**
 * Debounce for the per-chatbox PUT. Long enough that typing does not fetch on
 * every keystroke; short enough that closing the dialog normally flushes
 * instantly (the close/choose handlers also force a save).
 */
export const CHAT_HISTORY_SAVE_DELAY_MS = 500;

/** Stable comparison key for "has the message array changed since the last save". */
const serializeMessages = (messages: ChatMessageInput[]): string => JSON.stringify(messages);

/** Capitalized display label for the two-state role toggle. */
const roleLabel = (role: ChatMessageInput['role']): string => (role === 'assistant' ? 'Assistant' : 'User');

/** The role a toggle click switches to. */
const nextRole = (role: ChatMessageInput['role']): ChatMessageInput['role'] =>
    role === 'assistant' ? 'user' : 'assistant';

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
const modelPlaceholderText = (conversationModel: string, defaultModel: string, firstModel: string): string => {
    if (conversationModel.length > 0) return `Conversation model: ${conversationModel}`;
    if (defaultModel.length > 0) return `Server default: ${defaultModel}`;
    if (firstModel.length > 0) return `Catalog model: ${firstModel}`;
    return 'Manual model id';
};

/** The dropdown's first entry: clear the override and follow the fallback. */
const fallbackModelLabel = (conversationModel: string, defaultModel: string, firstModel: string): string => {
    if (conversationModel.length > 0) return `Conversation model: ${conversationModel}`;
    if (defaultModel.length > 0) return `Server default: ${defaultModel}`;
    if (firstModel.length > 0) return `Catalog model: ${firstModel}`;
    return '';
};

/** One selectable model row: `value: ''` means "no explicit override". */
type ModelOption = { value: string; label: string };

// ── Dialog ───────────────────────────────────────────────────────────────────

export type GenerateTextDialogProps = {
    /** The widget's current value, copied into the initial assistant block. */
    initialValue: string;
    /** Choose: the caller writes exactly this block's content into the widget. */
    onAccept: (content: string) => void;
    /** Close, backdrop or Escape: the caller changes nothing. */
    onClose: () => void;
    /**
     * Footer Generate handoff: the caller closes the dialog and streams the
     * reply into the FRONT FIELD itself (the dialog unmounts, so it cannot own
     * the stream). `history` names the per-chatbox routes for persisting the
     * reply, or is null when this chatbox has no saved history identity.
     */
    onGenerateToField: (request: GenerateToFieldRequest) => void;
    /**
     * Saved workflow id owning this chatbox's persisted history. Absent for an
     * unsaved draft (or a standalone dialog render): no GET/PUT is attempted and
     * the dialog behaves like the old in-memory one.
     */
    workflowId?: string;
    /** Chatbox key `${node.id}:${widget.index}` — one history per widget box. */
    chatboxKey?: string;
    /** Comfy API root for the history routes; defaults to `resolveBaseUrl()`. */
    historyBaseUrl?: string;
};

/**
 * One Generate handoff. `root` is the applied chat-assistant root (not the
 * history root), `messages` is the current full client-owned queue and `model`
 * is the effective one-shot model override (absent when none resolves).
 */
export type GenerateToFieldRequest = {
    root: string;
    conversationId: string;
    messages: ChatMessageInput[];
    model?: string;
    history: { baseUrl: string; workflowId: string; chatboxKey: string } | null;
};

export const GenerateTextDialog: React.FC<GenerateTextDialogProps> = ({
    initialValue,
    onAccept,
    onClose,
    onGenerateToField,
    workflowId,
    chatboxKey,
    historyBaseUrl
}) => {
    // Persistence needs the full identity; a missing piece degrades cleanly to
    // the in-memory dialog (no fetch, no save, no error line).
    const persistenceEnabled = workflowId !== undefined && chatboxKey !== undefined;
    const historyRoot = historyBaseUrl ?? resolveBaseUrl();

    // Unique DOM id prefix for the combobox/listbox relationships. Colons are
    // stripped because useId's raw form is awkward in CSS selectors.
    const baseId = React.useId().replace(/:/g, '');

    // The rare configuration (API root + model) starts collapsed. Errors that
    // need attention auto-expand it (root/health), while a configured-root
    // warning below the toggle is always visible.
    const [advancedOpen, setAdvancedOpen] = React.useState(false);

    // Root: the input is seeded from the same resolution the applied root uses
    // (override → remembered → fixed preset), so the first open already
    // targets the expected chat-assistant server.
    const [apiRootInput, setApiRootInput] = React.useState(() => displayChatAssistantRoot(resolveChatAssistantRoot()));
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
    const [selectedConversation, setSelectedConversation] = React.useState<ChatConversationSummary | null>(null);
    // Synchronous mirror of the selection so the roster-load continuation (a
    // callback with no state deps) can tell "nothing selected yet" from "the
    // user already picked" without re-running on every selection change.
    const selectedConversationRef = React.useRef<ChatConversationSummary | null>(null);
    selectedConversationRef.current = selectedConversation;

    // Model catalog for the applied root. Loading/error never blocks
    // generation: an override or conversation model is already effective.
    const [modelCatalog, setModelCatalog] = React.useState<ChatModelCatalog | null>(null);
    const [modelsLoading, setModelsLoading] = React.useState(false);
    const [modelsError, setModelsError] = React.useState('');

    // The model picker is the EXPLICIT dashboard override editor, seeded from
    // the comfy-only storage key. It stays separate from the derived effective
    // model: conversation/catalog defaults are display values only. While the
    // list is open the input shows fresh search text (`modelQuery`), exactly
    // like the conversation combobox; a typed value is also an immediate
    // override, and choosing the first entry clears it.
    const [modelInput, setModelInput] = React.useState(() => readStoredChatAssistantModel());
    const [modelQuery, setModelQuery] = React.useState('');
    const [modelListOpen, setModelListOpen] = React.useState(false);
    const [modelActiveIndex, setModelActiveIndex] = React.useState(0);

    // The client-owned outgoing array. Started with the field value in the
    // first of two assistant blocks; every later edit is local until a block is
    // chosen. A saved history (when one exists) replaces this seed verbatim on
    // load. `seedRef` keeps the EXACT mount-time seed so a slow no-history GET
    // baselines against what the server last saw, not against edits the user
    // typed while that read was in flight (those must remain pending saves).
    const seedRef = React.useRef<ChatMessageInput[] | null>(null);
    if (seedRef.current === null) seedRef.current = initialChatMessages(initialValue);
    const [messages, setMessages] = React.useState<ChatMessageInput[]>(() => seedRef.current!);
    const [generating, setGenerating] = React.useState(false);
    const [regeneratingIndex, setRegeneratingIndex] = React.useState<number | null>(null);
    // Errors are provider failures (red); notices are neutral outcomes such as
    // a user cancellation, which is not an error the server produced.
    const [generationError, setGenerationError] = React.useState('');
    const [generationNotice, setGenerationNotice] = React.useState('');

    // Per-chatbox persistence state. `historyLoaded` flips true only after a
    // successful GET settles; `historyError` is the non-blocking status line.
    // `lastPersistedRef` is the serialized array the server already has (or the
    // untouched seed), so the hydrating setMessages and the initial seed never
    // emit a PUT — only a real edit does. `historySavePromise` is the in-flight
    // PUT (if any) so choose/close can await the flushed write before the
    // parent refetches revisions.
    const [historyLoaded, setHistoryLoaded] = React.useState(false);
    const [historyError, setHistoryError] = React.useState('');
    const historyLoadedRef = React.useRef(false);
    const lastPersistedRef = React.useRef<string | null>(null);
    const historySavePromise = React.useRef<Promise<void> | null>(null);
    const historySaveTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const historySaveGeneration = React.useRef(0);
    const historyAbort = React.useRef<AbortController | null>(null);
    const historyLoadEpoch = React.useRef(0);
    // The flush handlers (close/choose) read the newest array synchronously;
    // React state alone can lag one render behind a just-typed edit.
    const messagesRef = React.useRef(messages);
    messagesRef.current = messages;
    // A choose/close flush may await the PUT; a second activation (double
    // click, close button plus Escape) must not invoke the parent twice.
    const finishingRef = React.useRef(false);

    // Guards: request ids keep a late response from an older root from
    // painting, abort controllers let unmount/replacement cancel fetches, and
    // the ref blocks a double click before React re-renders the disabled
    // Generate button. For generation the controller identity is ALSO the
    // attempt token: cancellation clears the ref before aborting, so an
    // abort-ignoring fetch that resolves later can never append its answer.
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
    //     restore it on unmount (Close/choose/backdrop/Escape all unmount);
    //   - the panel contains Tab/Shift+Tab;
    //   - the panel itself is the deliberate initial target: the previous root
    //     input is now collapsed, so focusing it would be invisible.
    const panelRef = React.useRef<HTMLDivElement | null>(null);
    const previousFocusRef = React.useRef<HTMLElement | null>(null);

    // mountedRef starts true, but the effect must set it true on EVERY setup:
    // React StrictMode runs setup → cleanup → setup, so a cleanup-only effect
    // would leave the replayed mount permanently "unmounted" and every fetched
    // result (conversations/models/generation) would be discarded.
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
            // A history read is meaningless after close; a pending debounced
            // save is dropped too (close/choose flush it explicitly BEFORE
            // unmounting, so this only discards an already-served timer).
            historyLoadEpoch.current += 1;
            historyAbort.current?.abort();
            if (historySaveTimer.current !== null) {
                clearTimeout(historySaveTimer.current);
                historySaveTimer.current = null;
            }
        };
    }, []);

    // ── Persisted chat history ──────────────────────────────────────────────
    // Load once per dialog open. The epoch guards an answer from a superseded
    // load (StrictMode replay / identity change) and the mounted ref guards a
    // late answer after close. A failure is NON-blocking: generation still
    // works, the status line explains, and saving stays disabled so the seed
    // can never overwrite a history the server might still hold.
    React.useEffect(() => {
        if (!persistenceEnabled) return;
        const epoch = ++historyLoadEpoch.current;
        const controller = new AbortController();
        historyAbort.current?.abort();
        historyAbort.current = controller;

        const load = async () => {
            try {
                const history = await fetchChatHistory(historyRoot, workflowId!, chatboxKey!, {
                    signal: controller.signal
                });
                if (!mountedRef.current || epoch !== historyLoadEpoch.current) return;
                const restored: ChatHistoryMessage[] = history.messages;
                if (restored.length > 0) {
                    // Restore the server array VERBATIM; recording its serialized
                    // form makes the hydrating render compare equal (no PUT).
                    lastPersistedRef.current = serializeMessages(restored);
                    messagesRef.current = restored;
                    setMessages(restored);
                } else {
                    // No saved history → keep the current blocks and baseline to
                    // the MOUNT-TIME seed. An edit typed while this GET was in
                    // flight therefore differs from the baseline and is saved
                    // by the debounce instead of being silently adopted.
                    lastPersistedRef.current = serializeMessages(seedRef.current!);
                }
                historyLoadedRef.current = true;
                setHistoryLoaded(true);
                setHistoryError('');
            } catch (error) {
                if (!mountedRef.current || epoch !== historyLoadEpoch.current) return;
                if (controller.signal.aborted) return;
                historyLoadedRef.current = false;
                setHistoryError(`Chat history could not be loaded: ${errorText(error)}`);
            } finally {
                if (historyAbort.current === controller) historyAbort.current = null;
            }
        };
        void load();

        return () => {
            // A setup replay or unmount invalidates the continuation; a fresh
            // setup (if any) bumps the epoch and starts a clean read.
            controller.abort();
        };
    }, [chatboxKey, historyRoot, persistenceEnabled, workflowId]);

    /** Drop a pending debounce timer (flush/close/unmount). */
    const clearHistoryTimer = React.useCallback(() => {
        if (historySaveTimer.current !== null) {
            clearTimeout(historySaveTimer.current);
            historySaveTimer.current = null;
        }
    }, []);

    /**
     * Flush the latest array to the server. Returns null when persistence is
     * disabled, the history never loaded, or the current baseline is already
     * stored AND no write is in flight. When the baseline is current but its
     * PUT is still pending, that SAME promise is returned so choose/close can
     * await it. Every returned promise ALWAYS resolves — choose/close must
     * proceed even when the save failed.
     *
     * Only a SUCCESSFUL load enables this, so a failed read can never clobber
     * the stored history with the local seed.
     */
    const saveHistoryNow = React.useCallback((): Promise<void> | null => {
        clearHistoryTimer();
        if (!persistenceEnabled || !historyLoadedRef.current) return null;
        const payload = messagesRef.current;
        const serialized = serializeMessages(payload);
        if (serialized === lastPersistedRef.current) {
            // The baseline is current; if a PUT for it is still in flight, the
            // caller must await that write before triggering a refetch.
            return historySavePromise.current;
        }
        const generation = ++historySaveGeneration.current;
        // Record the optimistic baseline so two flush calls in one tick (choose
        // then close) do not PUT the same array twice.
        lastPersistedRef.current = serialized;
        // SERIALIZE writes: a flush must start only after the previous PUT
        // settles, otherwise an older request could reach the store last and
        // overwrite the newer array the parent is about to read back.
        const previous = historySavePromise.current ?? Promise.resolve();
        const promise = previous
            .then(() => saveChatHistory(historyRoot, workflowId!, chatboxKey!, payload))
            .then(
                () => {
                    if (!mountedRef.current || generation !== historySaveGeneration.current) return;
                    // Keep the baseline honest for the newest write and clear a
                    // previous save-failure line (a load failure cannot reach
                    // here — saving stays disabled).
                    lastPersistedRef.current = serialized;
                    setHistoryError('');
                },
                (error) => {
                    if (!mountedRef.current || generation !== historySaveGeneration.current) return;
                    // Forgetting the baseline makes the next edit/flush retry the write.
                    lastPersistedRef.current = null;
                    setHistoryError(`Chat history could not be saved: ${errorText(error)}`);
                }
            );
        historySavePromise.current = promise;
        // Clear the in-flight marker when THIS save settles and is still the
        // newest attempt (an older settle must not hide a newer PUT).
        void promise.then(() => {
            if (generation === historySaveGeneration.current && historySavePromise.current === promise) {
                historySavePromise.current = null;
            }
        });
        return promise;
    }, [chatboxKey, clearHistoryTimer, historyRoot, persistenceEnabled, workflowId]);

    // Debounced write after any real message change (content edit, role
    // toggle, add/remove, generation/regeneration result). The seed and the
    // restored snapshot compare equal to the baseline and never emit a PUT.
    React.useEffect(() => {
        if (!persistenceEnabled || !historyLoaded) return;
        if (serializeMessages(messages) === lastPersistedRef.current) return;
        clearHistoryTimer();
        historySaveTimer.current = setTimeout(() => {
            historySaveTimer.current = null;
            void saveHistoryNow();
        }, CHAT_HISTORY_SAVE_DELAY_MS);
        return clearHistoryTimer;
    }, [clearHistoryTimer, historyLoaded, messages, persistenceEnabled, saveHistoryNow]);


    // Capture the trigger once (a StrictMode replay must not overwrite it with
    // the dialog's own focused panel on the second setup).
    React.useEffect(() => {
        if (previousFocusRef.current === null && typeof document !== 'undefined') {
            previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }
        panelRef.current?.focus();
        return () => {
            const previous = previousFocusRef.current;
            if (previous !== null && previous.isConnected) previous.focus();
        };
    }, []);

    // A root/health problem is actionable configuration: never hide it behind a
    // collapsed panel.
    React.useEffect(() => {
        if (rootError !== '' || healthError !== '') setAdvancedOpen(true);
    }, [rootError, healthError]);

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

            // R8 — restore the GLOBAL remembered conversation once the roster
            // for this root is known. Never overwrite a selection the user made
            // before the roster answered (`selectedConversationRef`), and never
            // restore against a failed load (this branch only runs on success).
            // A remembered id missing from THIS roster is a stale preference:
            // forget it and leave nothing selected (the default).
            if (selectedConversationRef.current === null) {
                const remembered = readStoredChatAssistantConversation();
                if (remembered.length > 0) {
                    const restored = loaded.find((conversation) => conversation.id === remembered);
                    if (restored !== undefined) {
                        selectedConversationRef.current = restored;
                        setSelectedConversation(restored);
                    } else {
                        clearStoredChatAssistantConversation();
                    }
                }
            }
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

    React.useEffect(() => {
        setModelActiveIndex(0);
    }, [modelQuery, modelCatalog]);

    // Keep the keyboard-active option inside the bounded listbox. jsdom has no
    // scrollIntoView, so guard the call (tests can also spy on it).
    React.useEffect(() => {
        if (!listOpen || activeIndex < 0) return;
        const element =
            typeof document === 'undefined' ? null : document.getElementById(`${baseId}-conversation-${activeIndex}`);
        if (element !== null && typeof element.scrollIntoView === 'function') {
            element.scrollIntoView({ block: 'nearest' });
        }
    }, [activeIndex, baseId, listOpen]);

    React.useEffect(() => {
        if (!modelListOpen || modelActiveIndex < 0) return;
        const element =
            typeof document === 'undefined' ? null : document.getElementById(`${baseId}-model-${modelActiveIndex}`);
        if (element !== null && typeof element.scrollIntoView === 'function') {
            element.scrollIntoView({ block: 'nearest' });
        }
    }, [baseId, modelActiveIndex, modelListOpen]);

    // Keep the newest appended reply visible: a long queue must not hide the
    // assistant block that generation just added. Only a LENGTH increase
    // scrolls (typing/editing and regeneration must not move the viewport).
    const observedMessageCount = React.useRef(messages.length);
    React.useEffect(() => {
        const grew = messages.length > observedMessageCount.current;
        observedMessageCount.current = messages.length;
        if (!grew) return;
        const element = panelRef.current?.querySelector<HTMLElement>(
            `[data-testid="generate-text-message-${messages.length - 1}"]`
        );
        if (element !== null && element !== undefined && typeof element.scrollIntoView === 'function') {
            element.scrollIntoView({ block: 'nearest' });
        }
    }, [messages.length]);

    // Close the suggestion list when focus leaves the combobox. Mouse option
    // selection prevents the input blur (onMouseDown), so this cannot race a
    // click; a related target inside the wrapper keeps the list open.
    const handleComboBlur = (event: React.FocusEvent<HTMLDivElement>) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        setListOpen(false);
        setQuery('');
    };

    // Cancel an in-flight generation without surfacing an error. Used when the
    // root, the selected conversation, the effective model or the outgoing
    // queue changes: a reply produced for the old target/input must never be
    // appended for the new one.
    const cancelGeneration = React.useCallback(() => {
        const controller = generateAbort.current;
        if (controller === null) return;
        generateAbort.current = null;
        controller.abort();
        generatingRef.current = false;
        if (mountedRef.current) {
            setGenerating(false);
            setRegeneratingIndex(null);
        }
    }, []);

    // Apply the edited root. There is no Apply button: blur and Enter both
    // commit, and only a real root change reloads anything (a blur without an
    // edit must not re-list the roster).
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
                chatAssistantRootProblem(normalized) ??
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
                chatAssistantRootProblem(normalized) ??
                    `This root targets port 5181, which is reserved for the generic harness. ` +
                        `Enter the chat-assistant root on port ${CHAT_ASSISTANT_PORT}.`
            );
            setRootMessage('');
            return;
        }

        // Unchanged root: normalize the display (trailing slash, etc.) and keep
        // the verified roster/catalog/preview state untouched.
        if (normalized === appliedRoot) {
            setApiRootInput(displayChatAssistantRoot(normalized));
            setRootError('');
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
        // A selection belongs to the old root's roster; forgetting the global
        // remembered id keeps a reopen on the new root from targeting it too.
        clearStoredChatAssistantConversation();
        setQuery('');
        setListOpen(false);
        setGenerationError('');
        setGenerationNotice('');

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
    };

    // Select one conversation. A reply generated for the previously selected
    // conversation is no longer acceptable for this one, so selection cancels
    // and clears it. The conversation's `.model` becomes effective immediately
    // when no explicit dashboard override is set. The choice is remembered
    // GLOBALLY so closing/reopening the dialog restores it once the roster loads.
    const chooseConversation = React.useCallback(
        (conversation: ChatConversationSummary) => {
            cancelGeneration();
            persistChatAssistantConversation(conversation.id);
            selectedConversationRef.current = conversation;
            setSelectedConversation(conversation);
            setQuery('');
            setListOpen(false);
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
        listOpen && filteredConversations.length > 0 ? Math.min(activeIndex, filteredConversations.length - 1) : -1;

    // The closed select shows the chosen conversation by title in its own box.
    // Opening it swaps in the editable search text (blank until the reader
    // types), so the pick updates this box instead of a separate summary
    // outside it.
    const selectedConversationLabel = selectedConversation === null ? '' : chatConversationLabel(selectedConversation);
    const sessionSearchValue = listOpen ? query : selectedConversationLabel;

    const openConversationList = () => {
        if (listOpen) return;
        setQuery('');
        setListOpen(true);
    };

    // Keyboard contract: ArrowDown/ArrowUp move the visible active option,
    // Enter selects it, Escape closes the suggestions first and only a second
    // Escape (list already closed) dismisses the dialog.
    const handleComboboxKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
        // Typing while the closed box shows the selection starts a new search
        // from an empty field instead of appending to the selected label.
        if (!listOpen && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            setQuery('');
            setListOpen(true);
        }
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            setListOpen(true);
            if (filteredConversations.length === 0) return;
            setActiveIndex((current) => (listOpen ? Math.min(filteredConversations.length - 1, current + 1) : 0));
            return;
        }
        if (event.key === 'ArrowUp') {
            event.preventDefault();
            setListOpen(true);
            if (filteredConversations.length === 0) return;
            setActiveIndex((current) => (listOpen ? Math.max(0, current - 1) : filteredConversations.length - 1));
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

    // ── Effective model / model picker ──────────────────────────────────────

    // Effective-model precedence. All derived tiers are display-only: they are
    // recomputed every render and never written back as a global override.
    const explicitModel = modelInput.trim();
    const conversationModel = selectedConversation?.model?.trim() ?? '';
    const catalogDefaultModel = modelCatalog?.defaultModel?.trim() ?? '';
    const catalogFirstModel = modelCatalog?.models[0]?.trim() ?? '';
    const effectiveModel = explicitModel || conversationModel || catalogDefaultModel || catalogFirstModel;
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
    const modelPlaceholder = modelPlaceholderText(conversationModel, catalogDefaultModel, catalogFirstModel);
    const fallbackLabel = fallbackModelLabel(conversationModel, catalogDefaultModel, catalogFirstModel);

    // The first row clears the override and follows the conversation/server
    // default immediately; the rest are the catalog's ids. The effective model
    // is surfaced in the conversation section title, so the collapsed picker
    // still tells the user what will be sent.
    const modelOptions = React.useMemo<ModelOption[]>(() => {
        const options: ModelOption[] = [];
        const fallback = conversationModel || catalogDefaultModel || catalogFirstModel;
        if (fallback.length > 0) options.push({ value: '', label: fallbackLabel });
        for (const model of modelCatalog?.models ?? []) {
            options.push({ value: model, label: model });
        }
        return options;
    }, [catalogDefaultModel, catalogFirstModel, conversationModel, fallbackLabel, modelCatalog]);

    const filteredModelOptions = React.useMemo(() => {
        const needle = modelQuery.trim().toLowerCase();
        if (needle.length === 0) return modelOptions;
        return modelOptions.filter(
            (option) => option.label.toLowerCase().includes(needle) || option.value.toLowerCase().includes(needle)
        );
    }, [modelOptions, modelQuery]);

    const modelOptionId = (index: number) => `${baseId}-model-${index}`;
    const modelListboxId = `${baseId}-model-list`;
    const activeModelOption =
        modelListOpen && filteredModelOptions.length > 0
            ? Math.min(modelActiveIndex, filteredModelOptions.length - 1)
            : -1;
    const modelInputValue = modelListOpen ? modelQuery : modelInput;

    // The no-override entry's label is stateful (conversation → default →
    // first catalog id); the closed input only shows the explicit override, so
    // a blank box plus its placeholder names the derived fallback.
    const openModelList = () => {
        if (modelListOpen) return;
        setModelQuery('');
        setModelListOpen(true);
    };

    // Persist the explicit override (blank removes the key). Called on blur,
    // Enter and every option pick; typing alone already takes effect through
    // `modelInput`.
    const commitModelOverride = () => {
        const persisted = persistChatAssistantModel(modelInput);
        setModelQuery('');
        setModelListOpen(false);
        if (persisted !== modelInput) setModelInput(persisted);
    };

    const chooseModel = (value: string) => {
        const persisted = persistChatAssistantModel(value);
        setModelInput(persisted);
        setModelQuery('');
        setModelListOpen(false);
    };

    const handleModelBlur = (event: React.FocusEvent<HTMLDivElement>) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        setModelListOpen(false);
        setModelQuery('');
        commitModelOverride();
    };

    const handleModelKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
        // Typing while the closed box shows the override starts a fresh search
        // (the first keypress is applied through onChange right after this).
        if (!modelListOpen && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            setModelQuery('');
            setModelListOpen(true);
        }
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            setModelListOpen(true);
            if (filteredModelOptions.length === 0) return;
            setModelActiveIndex((current) =>
                modelListOpen ? Math.min(filteredModelOptions.length - 1, current + 1) : 0
            );
            return;
        }
        if (event.key === 'ArrowUp') {
            event.preventDefault();
            setModelListOpen(true);
            if (filteredModelOptions.length === 0) return;
            setModelActiveIndex((current) =>
                modelListOpen ? Math.max(0, current - 1) : filteredModelOptions.length - 1
            );
            return;
        }
        if (event.key === 'Enter') {
            if (modelListOpen && filteredModelOptions.length > 0) {
                event.preventDefault();
                const option = filteredModelOptions[Math.max(0, activeModelOption)];
                if (option) chooseModel(option.value);
                return;
            }
            commitModelOverride();
            return;
        }
        if (event.key === 'Escape' && modelListOpen) {
            event.preventDefault();
            event.stopPropagation();
            setModelListOpen(false);
            setModelQuery('');
        }
    };

    // EFFECTIVE MODEL IS A GENERATION INPUT: it is what Generate/Regenerate
    // sends as the one-shot `model` override, and it can change WITHOUT a
    // model-input edit — the catalog resolves its default/first id
    // asynchronously after an error or while loading. An attempt for model X
    // must not land late as model Y's answer. Observe the derived value instead
    // of invalidating from each event handler so every path (typed override,
    // conversation switch, catalog resolution, retry) is covered by
    // construction. The ref records the value seen by the previous committed
    // render; null on the first commit means "baseline only".
    const observedEffectiveModel = React.useRef<string | null>(null);
    React.useLayoutEffect(() => {
        const previous = observedEffectiveModel.current;
        observedEffectiveModel.current = effectiveModel;
        if (previous === null || previous === effectiveModel) return;
        cancelGeneration();
    }, [effectiveModel, cancelGeneration]);

    // Message-array editing. Removing every message is legal (the server
    // accepts an empty array); the UI never blocks it. Any edit invalidates an
    // in-flight attempt: the reply must belong to the queue that produced it.
    const updateMessage = (index: number, patch: Partial<ChatMessageInput>) => {
        cancelGeneration();
        setMessages((current) =>
            current.map((message, messageIndex) => (messageIndex === index ? { ...message, ...patch } : message))
        );
    };

    const addMessage = () => {
        cancelGeneration();
        setMessages((current) => [...current, { role: 'assistant', content: '' }]);
    };

    const removeMessage = (index: number) => {
        cancelGeneration();
        setMessages((current) => current.filter((_, messageIndex) => messageIndex !== index));
    };

    // Regenerating one assistant block is the ONLY in-dialog generation path:
    // the footer Generate hands off to the front field (below). The reply STREAMS
    // into the block (live typing) and the request sends only the blocks BEFORE
    // the target — the chat package's `transcript.slice(0, index)` rule — leaving
    // later blocks untouched. A cancelled attempt keeps whatever streamed in.
    const regenerateMessage = async (index: number) => {
        if (generatingRef.current) return;
        if (selectedConversation === null) {
            setGenerationError('Choose a chat conversation first.');
            return;
        }
        const target = messages[index];
        if (target === undefined || target.role !== 'assistant') return;

        // A nonblank override is committed here as well; a blank one must not
        // resurrect a previous global override.
        if (explicitModel.length > 0) persistChatAssistantModel(explicitModel);

        generateAbort.current?.abort();
        const controller = new AbortController();
        generateAbort.current = controller;
        generatingRef.current = true;
        setGenerating(true);
        setRegeneratingIndex(index);
        setGenerationError('');
        setGenerationNotice('');

        const payload = messages.slice(0, index);

        // Live paint: every delta REPLACES the block with the ACCUMULATED text
        // (the pane repaints the whole answer), and a reset clears it. The
        // controller identity IS the attempt token: a cancelled superseded
        // attempt must not paint even one more chunk.
        const paint = (content: string) => {
            if (!mountedRef.current || generateAbort.current !== controller) return;
            setMessages((current) =>
                current.map((message, messageIndex) =>
                    messageIndex === index ? { ...message, content } : message
                )
            );
        };

        try {
            const result = await streamChatSample(
                appliedRoot,
                selectedConversation.id,
                payload,
                effectiveModel,
                {
                    signal: controller.signal,
                    onDelta: paint,
                    onReset: () => paint('')
                }
            );
            if (!mountedRef.current || generateAbort.current !== controller) return;
            if (result.aborted) {
                // Cancellation is a neutral outcome: the partial text painted so
                // far stays in the block (it is what the user saw and may choose).
                setGenerationNotice('Generation cancelled.');
                return;
            }
            // `done` content is authoritative and replaces the accumulated text
            // (the server may normalize the final answer).
            setMessages((current) =>
                current.map((message, messageIndex) =>
                    messageIndex === index ? { ...message, content: result.content } : message
                )
            );
        } catch (error) {
            if (!mountedRef.current || generateAbort.current !== controller) return;
            if (controller.signal.aborted) {
                setGenerationNotice('Generation cancelled.');
                return;
            }
            // A stream-time failure keeps the partial text already in the block
            // and reports the provider/server message through the existing error
            // surface (never blanking what the user can still choose).
            setGenerationError(errorText(error));
        } finally {
            // Only the CURRENT attempt may clear the in-flight state. When an
            // older attempt (A) ignores its abort and settles after an input
            // change invalidated it and attempt B started, A's finally must not
            // clear B's generatingRef/controls — B is still pending and only B
            // may finish it.
            if (generateAbort.current === controller) {
                generateAbort.current = null;
                generatingRef.current = false;
                if (mountedRef.current) {
                    setGenerating(false);
                    setRegeneratingIndex(null);
                }
            }
        }
    };

    const regenerate = (index: number) => regenerateMessage(index);

    // Footer Generate is a HANDOFF, not an append into this dialog: the parent
    // closes the dialog and streams the reply directly into the front field, so
    // this dialog (which unmounts) must not own the stream. Any pending history
    // save is FLUSHED AND AWAITED first, exactly like close/choose, so the parent
    // writes the reply onto the array the server already has.
    const handoffToField = () => {
        if (finishingRef.current || generatingRef.current) return;
        if (selectedConversation === null) {
            setGenerationError('Choose a chat conversation first.');
            return;
        }
        if (explicitModel.length > 0) persistChatAssistantModel(explicitModel);

        // Snapshot the FULL current queue (the same whole-array rule the sample
        // route always had) and the effective one-shot model. `history` is null
        // for an unsaved draft: the parent then streams without persisting.
        const request: GenerateToFieldRequest = {
            root: appliedRoot,
            conversationId: selectedConversation.id,
            messages: messagesRef.current.map((message) => ({
                role: message.role,
                content: message.content
            })),
            ...(effectiveModel.length > 0 ? { model: effectiveModel } : {}),
            history:
                // Only a SUCCESSFUL history read enables persistence (the same
                // rule as saveHistoryNow): after a failed read the server may
                // still hold an unknown array, so the reply must not PUT over it.
                persistenceEnabled &&
                historyLoadedRef.current &&
                workflowId !== undefined &&
                chatboxKey !== undefined
                    ? { baseUrl: historyRoot, workflowId, chatboxKey }
                    : null
        };
        finishWithHistoryFlush(() => onGenerateToField(request));
    };

    // Choosing a block is the ONLY write path: exactly that block's content,
    // then close (the caller writes the widget). Any pending history save is
    // FLUSHED AND AWAITED first so the parent's revision refetch can never read
    // the old array; a failed save still lets the choose proceed. Blank blocks
    // are unselectable — their arrow is disabled.
    const finishWithHistoryFlush = (action: () => void) => {
        if (finishingRef.current) return;
        finishingRef.current = true;
        const pending = saveHistoryNow();
        // The guard covers the awaited window only: after the action runs the
        // dialog is normally unmounted, but a non-unmounting harness (or a
        // future caller) may legitimately finish again.
        const run = () => {
            finishingRef.current = false;
            action();
        };
        if (pending === null) {
            run();
            return;
        }
        void pending.then(run);
    };

    const chooseBlock = (index: number) => {
        const message = messagesRef.current[index];
        if (message === undefined || message.content.trim().length === 0) return;
        finishWithHistoryFlush(() => onAccept(message.content));
    };

    // Close/backdrop/Escape: flush (and await) a pending history save but never
    // write the widget. Errors do not block closing.
    const requestClose = () => {
        finishWithHistoryFlush(onClose);
    };

    // A selected conversation is the whole generation prerequisite: the server
    // resolves its host/entry thread internally, so no thread lookup gate.
    const canGenerate = selectedConversation !== null;

    // A configured root that cannot work is named immediately (legacy harness),
    // not only after a failed fetch. It stays visible while the rest of the
    // server configuration is collapsed.
    const rootWarning = chatAssistantRootProblem(appliedRoot);

    // The section heading surfaces the effective model even when the picker is
    // collapsed: `Conversations (#model)`.
    const conversationHeading = `Conversations (#${effectiveModel.length > 0 ? effectiveModel : 'server default'})`;

    return (
        <GenerateOverlay
            role="presentation"
            data-testid="generate-text-dialog"
            onClick={requestClose}
            onKeyDown={(event) => {
                // Escape is scoped: while either suggestion list is open it only
                // closes that list (the inputs also stop the event), and closed
                // lists let the same key dismiss the dialog.
                if (event.key === 'Escape') {
                    event.stopPropagation();
                    if (listOpen || modelListOpen) {
                        setListOpen(false);
                        setQuery('');
                        setModelListOpen(false);
                        setModelQuery('');
                        return;
                    }
                    requestClose();
                }
            }}
        >
            <GeneratePanel
                ref={panelRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={`${baseId}-title`}
                tabIndex={-1}
                onClick={(event) => event.stopPropagation()}
                onKeyDown={handlePanelKeyDown}
                data-testid="generate-text-panel"
            >
                <GenerateHeader>
                    <GenerateTitle id={`${baseId}-title`}>Generate text</GenerateTitle>
                    <GenerateClose
                        type="button"
                        aria-label="Close text generation dialog"
                        title="Close — the field is not changed"
                        onClick={requestClose}
                    >
                        ×
                    </GenerateClose>
                </GenerateHeader>

                <GenerateScroll className="sg-scroll">
                    {/* ── Collapsed server configuration ─────────────── */}
                    <GenerateSection>
                        <GenerateAdvanced data-testid="generate-text-advanced">
                            <GenerateAdvancedToggle
                                type="button"
                                aria-expanded={advancedOpen}
                                aria-controls={`${baseId}-advanced`}
                                onClick={() => setAdvancedOpen((open) => !open)}
                                data-testid="generate-text-advanced-toggle"
                            >
                                <span>Server &amp; model</span>
                                <GenerateAdvancedChevron open={advancedOpen} aria-hidden="true">
                                    ›
                                </GenerateAdvancedChevron>
                            </GenerateAdvancedToggle>
                            {advancedOpen && (
                                <GenerateAdvancedBody
                                    id={`${baseId}-advanced`}
                                    data-testid="generate-text-advanced-body"
                                >
                                    {/* Chat-assistant API root */}
                                    <GenerateSection>
                                        <GenerateSectionTitle>Chat-assistant API root</GenerateSectionTitle>
                                        <GenerateRow>
                                            <GenerateRootInput
                                                type="text"
                                                value={apiRootInput}
                                                aria-label="Chat-assistant API root"
                                                placeholder="http://127.0.0.1:5182/v1/chat-assistant"
                                                onChange={(event) => setApiRootInput(event.target.value)}
                                                onBlur={applyApiRoot}
                                                onKeyDown={(event) => {
                                                    if (event.key === 'Enter') applyApiRoot();
                                                }}
                                                data-testid="generate-text-api-root"
                                            />
                                        </GenerateRow>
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
                                    </GenerateSection>

                                    {/* Effective model / explicit override. It
                                        precedes Conversation and takes effect
                                        the moment a value is typed or picked. */}
                                    <GenerateSection>
                                        <GenerateSectionTitle>Model</GenerateSectionTitle>
                                        <GenerateCombo onBlur={handleModelBlur}>
                                            <GenerateComboInput
                                                type="text"
                                                role="combobox"
                                                aria-label="Model"
                                                aria-autocomplete="list"
                                                aria-expanded={modelListOpen}
                                                aria-controls={modelListboxId}
                                                aria-activedescendant={
                                                    activeModelOption >= 0
                                                        ? modelOptionId(activeModelOption)
                                                        : undefined
                                                }
                                                placeholder={modelPlaceholder}
                                                value={modelInputValue}
                                                onChange={(event) => {
                                                    // Typing is an immediate override; the
                                                    // effective-model observer cancels an
                                                    // in-flight attempt for the old model.
                                                    setModelQuery(event.target.value);
                                                    setModelInput(event.target.value);
                                                    setModelListOpen(true);
                                                }}
                                                onFocus={openModelList}
                                                onClick={openModelList}
                                                onKeyDown={handleModelKeyDown}
                                                data-testid="generate-text-model-input"
                                            />
                                            {modelListOpen && filteredModelOptions.length > 0 && (
                                                <GenerateComboList
                                                    id={modelListboxId}
                                                    role="listbox"
                                                    aria-label="Chat models"
                                                    data-testid="generate-text-model-list"
                                                >
                                                    {filteredModelOptions.map((option, index) => (
                                                        <GenerateComboOption
                                                            key={option.value === '' ? '__fallback' : option.value}
                                                            id={modelOptionId(index)}
                                                            role="option"
                                                            aria-selected={index === activeModelOption}
                                                            active={index === activeModelOption}
                                                            onMouseDown={(event) => {
                                                                // Keep focus in the input so the
                                                                // click never races a blur that
                                                                // closes the list first.
                                                                event.preventDefault();
                                                            }}
                                                            onMouseEnter={() => setModelActiveIndex(index)}
                                                            onClick={() => chooseModel(option.value)}
                                                            data-testid={`generate-text-model-option-${index}`}
                                                        >
                                                            <GenerateOptionTitle>{option.label}</GenerateOptionTitle>
                                                        </GenerateComboOption>
                                                    ))}
                                                </GenerateComboList>
                                            )}
                                            {modelListOpen &&
                                                !modelsLoading &&
                                                modelOptions.length > 0 &&
                                                filteredModelOptions.length === 0 && (
                                                    <GenerateHint>No matching models.</GenerateHint>
                                                )}
                                        </GenerateCombo>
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
                                    </GenerateSection>
                                </GenerateAdvancedBody>
                            )}
                        </GenerateAdvanced>
                        {rootWarning && (
                            <GenerateStatus tone="error" role="alert" data-testid="generate-text-root-warning">
                                {rootWarning}
                            </GenerateStatus>
                        )}
                    </GenerateSection>

                    {/* ── Conversation search ──────────────────────── */}
                    <GenerateSection>
                        <GenerateSectionTitle data-testid="generate-text-conversations-title">
                            {conversationHeading}
                        </GenerateSectionTitle>
                        <GenerateCombo onBlur={handleComboBlur}>
                            <GenerateComboInput
                                type="text"
                                role="combobox"
                                aria-label="Search chat conversations"
                                aria-autocomplete="list"
                                aria-expanded={listOpen}
                                aria-controls={listboxId}
                                aria-activedescendant={activeOption >= 0 ? optionId(activeOption) : undefined}
                                placeholder="Search chat conversations by title or id"
                                value={sessionSearchValue}
                                onChange={(event) => {
                                    setQuery(event.target.value);
                                    setListOpen(true);
                                }}
                                onFocus={openConversationList}
                                onClick={openConversationList}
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
                            <GenerateStatus tone="muted" role="status" data-testid="generate-text-sessions-loading">
                                Loading conversations…
                            </GenerateStatus>
                        )}
                        {conversationsError && (
                            <GenerateRow>
                                <GenerateStatus tone="error" role="alert" data-testid="generate-text-sessions-error">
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
                            <GenerateStatus tone="muted" role="status" data-testid="generate-text-sessions-status">
                                {conversationsMessage}
                            </GenerateStatus>
                        )}
                    </GenerateSection>

                    {/* ── Client-owned message queue ────────────────── */}
                    {/* No section heading: each row is labeled Assistant/User by
                        its own left-rail toggle (label, × remove). */}
                    <GenerateSection>
                        {historyError && (
                            <GenerateStatus tone="error" role="alert" data-testid="generate-text-history-error">
                                {historyError}
                            </GenerateStatus>
                        )}
                        {messages.map((message, index) => (
                            <GenerateMessageRow key={`message-${index}`} data-testid={`generate-text-message-${index}`}>
                                <GenerateMessageSide data-testid={`generate-text-side-${index}`}>
                                    <GenerateRoleToggle
                                        type="button"
                                        onClick={() => updateMessage(index, { role: nextRole(message.role) })}
                                        aria-label={`Message ${index + 1} role: ${roleLabel(message.role)}`}
                                        title={`Switch to ${roleLabel(nextRole(message.role))}`}
                                        data-role={message.role}
                                        data-testid={`generate-text-role-${index}`}
                                    >
                                        {roleLabel(message.role)}
                                    </GenerateRoleToggle>
                                    <GenerateMessageActions>
                                        {/* The × remove control stays on the LEFT rail. */}
                                        <GenerateMessageAction
                                            type="button"
                                            aria-label={`Remove message ${index + 1}`}
                                            title="Remove this message"
                                            onClick={() => removeMessage(index)}
                                            data-testid={`generate-text-remove-${index}`}
                                        >
                                            ×
                                        </GenerateMessageAction>
                                    </GenerateMessageActions>
                                </GenerateMessageSide>
                                <GenerateMessageShell>
                                    <GenerateMessageTextarea
                                        rows={3}
                                        minRows={3}
                                        maxRows={6}
                                        value={message.content}
                                        aria-label={`${roleLabel(message.role)} block ${index + 1} content`}
                                        placeholder={`${roleLabel(message.role)} block ${index + 1} content`}
                                        onChange={(event) => updateMessage(index, { content: event.target.value })}
                                        data-testid={`generate-text-content-${index}`}
                                    />
                                    {/* "→" chooses exactly THIS block (top-right
                                        corner): its content is written into the
                                        widget and the dialog closes. Blank blocks
                                        cannot be chosen. */}
                                    <GenerateMessageChoose>
                                        <GenerateMessageAction
                                            type="button"
                                            aria-label={`Choose ${roleLabel(message.role).toLowerCase()} block ${index + 1}`}
                                            title="Choose this block — writes it into the field and closes"
                                            disabled={message.content.trim().length === 0}
                                            onClick={() => chooseBlock(index)}
                                            data-testid={`generate-text-choose-${index}`}
                                        >
                                            <ArrowRightIcon size={12} />
                                        </GenerateMessageAction>
                                    </GenerateMessageChoose>
                                    {/* "↻" regenerates this assistant block (bottom-
                                        right corner, inside the box). */}
                                    {message.role === 'assistant' && (
                                        <GenerateMessageRefresh>
                                            <GenerateMessageAction
                                                type="button"
                                                aria-label={`Regenerate message ${index + 1}`}
                                                title="Regenerate this message"
                                                disabled={generating}
                                                onClick={() => void regenerate(index)}
                                                data-testid={`generate-text-reload-${index}`}
                                            >
                                                <RefreshIcon size={12} />
                                            </GenerateMessageAction>
                                        </GenerateMessageRefresh>
                                    )}
                                </GenerateMessageShell>
                            </GenerateMessageRow>
                        ))}
                        <GenerateAddRow>
                            <Btn
                                type="button"
                                onClick={addMessage}
                                aria-label="Add message"
                                title="Add a message"
                                data-testid="generate-text-add-message"
                            >
                                +
                            </Btn>
                        </GenerateAddRow>
                        {regeneratingIndex !== null && (
                            <GenerateStatus tone="muted" role="status" data-testid="generate-text-regenerating">
                                Regenerating message {regeneratingIndex + 1}…
                            </GenerateStatus>
                        )}
                    </GenerateSection>

                    {generationNotice && (
                        <GenerateStatus tone="muted" role="status" data-testid="generate-text-notice">
                            {generationNotice}
                        </GenerateStatus>
                    )}

                    {generationError && (
                        <GenerateStatus tone="error" role="alert" data-testid="generate-text-error">
                            {generationError}
                        </GenerateStatus>
                    )}
                </GenerateScroll>

                <GenerateActions>
                    {/* Generate leaves the dialog: the parent closes it and
                        streams the reply into the front field (the controlled
                        text box), so the answer types directly into the field
                        instead of appearing as an in-dialog assistant block. */}
                    <Btn
                        type="button"
                        onClick={handoffToField}
                        disabled={generating || !canGenerate}
                        title={
                            canGenerate
                                ? 'Generate into the field — closes this dialog and streams the reply into the text box'
                                : 'Choose a chat conversation first'
                        }
                        data-testid="generate-text-generate"
                    >
                        Generate
                    </Btn>
                </GenerateActions>
            </GeneratePanel>
        </GenerateOverlay>
    );
};
