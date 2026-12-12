// Chat-assistant API client for the Comfy Dashboard text-generation dialog.
//
// WHY THIS FILE EXISTS: the dashboard needs exactly one browser-facing surface
// for model-assisted generation — the chat-assistant server rooted at
// `/v1/chat-assistant` on its exclusive standalone port 5182. Port 5181 is
// reserved by architecture for the generic harness (`/v1/harness`), so a
// chat-assistant URL on 5181 is a configuration error, never a fallback. The
// client must NOT touch the generic harness or the old sessions/threads/
// definition concepts: the chat-assistant server resolves host/entry threads
// internally, so the client only knows conversations and models. The client is
// local and typed instead of importing @loadscript/harness or
// @underload/harness: those browser clients resolve their API root once at
// module load, while this dialog honors a root the user edits and re-lists
// immediately.
//
// CONTRACT (fixed by the concurrently implemented server routes — do not
// change one side alone):
//   GET   {root}/health → {ok:true,service:'noobscript-chat-assistant',
//         api_version:'v1',api_root:'/v1/chat-assistant',port,epoch}
//         Identity probe. The dialog verifies it once per applied root BEFORE
//         conversations/models, so a custom root pointing at the wrong server
//         (or at 5181) fails clearly instead of adopting generic session APIs.
//   GET   {root}/conversations?limit=100[&cursor=…] → {items,next_cursor,…}
//         each item {id,title?,model,status,created_at,updated_at,turn_count,thread_count}
//         `model` is the conversation's last-used/current model.
//   GET   {root}/models → {models:string[],default_model?:string,observed_at:number}
//   POST  {root}/conversations/{id}/sample
//         body {messages:[{role:'user'|'assistant',content:string}],model?:string}
//         → {conversation_id,message:{content,reasoning?,model?,usage?}}
//   POST  {root}/conversations/{id}/sample/stream
//         SAME body + `Accept: text/event-stream`; replies with SSE frames
//         `data: {"type":"delta","delta":"…"}` / `{"type":"reset"}` /
//         `{"type":"done",conversation_id,message}` / `{"type":"error",error}`
//         (comment lines like `: connected` are keepalives). Pre-stream
//         failures keep the JSON error envelope; a client abort is a neutral
//         partial result, not an error.
//   GET/PATCH {root}/conversations/{id} are supported by the server, but this
//         client does not call them: the list supplies the summary, and a
//         sample-time model override is ONE-SHOT (never silently PATCHed).
//
// PAGING: a page with `next_cursor` is followed until that field is null. The
// loop is guarded against a repeating cursor (a broken server) and against
// duplicate item ids across pages; neither guard truncates the first 100-item
// page, which is the only page a small chat roster ever returns.
//
// ROOT RESOLUTION: `?chatAssistantRoot=` override beats the newly versioned
// remembered root, which beats the fixed host preset. Only absolute http/https
// URLs and same-origin absolute paths are accepted; trailing slashes are
// trimmed because every request builder appends its own route.
//
// FIXED PRESETS (never page-derived): a loopback page talks to the loopback
// listener at 127.0.0.1:5182; EVERY other page — LAN, public DNS/custom domain
// (including comfy.erosire.com), GitHub Pages and SSR — talks to the fixed LAN
// server at 192.168.50.109:5182. The old "page hostname on the chat port"
// inference is gone: it generated wrong URLs such as
// `http://comfy.erosire.com:5181/v1/chat-assistant`.
//
// ROOT MIGRATION: the old `comfyDashboard:chatApiRoot` / `?chatApiRoot=` values
// are deliberately IGNORED (never read, never rewritten). The v2 remembered
// root (`comfyDashboard:chatAssistantRoot:v2`) is also IGNORED and left
// untouched: it may hold an inferred custom-DNS host or a 5181 endpoint from
// the page-derived era. Values are now remembered under the v3 key; the
// `?chatAssistantRoot=` override remains the one-shot escape hatch.
//
// SAME-ORIGIN ROOT SENTINEL: `''` is the ONE internal representation of the
// same-origin root `/`. `normalizeChatAssistantRoot('/')` returns it, storage
// keeps it as an empty string, and every URL builder accepts it explicitly (a
// blank string is otherwise an INVALID raw input). That keeps
// apply/persist/reload and every request builder on one policy.
//
// Cross-references:
//   - src/config.ts                  — LOCAL_AREA_NETWORK_HOST_NAME for the LAN preset
//   - GenerateTextDialog.tsx        — the only consumer
//   - CopyableTextarea.tsx          — the wand action that opens the dialog

import { arrayEach, isNumber, isObject } from '@presource/core';
import { LOCAL_AREA_NETWORK_HOST_NAME } from '../../config';

/** localStorage key for the remembered chat-assistant root (clean v3 key). */
export const CHAT_ASSISTANT_ROOT_STORAGE_KEY = 'comfyDashboard:chatAssistantRoot:v3';

/**
 * The superseded v2 key: IGNORED on purpose and never rewritten. It may hold an
 * old page-host-inferred custom DNS root or a 5181 endpoint; either would put
 * the dashboard back on the wrong server.
 */
export const SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2 =
    'comfyDashboard:chatAssistantRoot:v2';

/** The old ambiguous key: IGNORED on purpose (may target the generic harness). */
export const LEGACY_CHAT_API_ROOT_STORAGE_KEY = 'comfyDashboard:chatApiRoot';

/** Query-string override for one page load (mirrors `?baseUrl=`). */
export const CHAT_ASSISTANT_ROOT_PARAM = 'chatAssistantRoot';

/** The old ambiguous query parameter: IGNORED on purpose. */
export const LEGACY_CHAT_API_ROOT_PARAM = 'chatApiRoot';

/** localStorage key for the explicit dashboard model override. */
export const CHAT_ASSISTANT_MODEL_STORAGE_KEY = 'comfyDashboard:chatAssistantModel:v1';

/** Exclusive chat-assistant listener port (generic harness keeps 5181). */
export const CHAT_ASSISTANT_PORT = 5182;

/** The generic standalone harness port; 5181 is reserved and never a chat root. */
export const CHAT_ASSISTANT_GENERIC_HARNESS_PORT = 5181;

/** Fixed route root the browser-facing client appends its calls to. */
export const CHAT_ASSISTANT_PATH = '/v1/chat-assistant';

/** Service name `GET /health` must report to identify the chat assistant. */
export const CHAT_ASSISTANT_HEALTH_SERVICE = 'noobscript-chat-assistant';

/** API version `GET /health` must report for this client contract. */
export const CHAT_ASSISTANT_HEALTH_API_VERSION = 'v1';

/** Page size sent to the list route (100 is the server page maximum). */
export const CHAT_PAGE_LIMIT = 100;

/**
 * Hard stop for a server that keeps answering novel cursors forever. The cycle
 * guard catches repeats; this cap catches an endless chain. It is deliberately
 * far above the first page so "do not cap to only the first 100" holds.
 */
export const CHAT_MAX_PAGES = 500;

// Fixed presets. A loopback dashboard talks to the loopback chat-assistant
// listener through 127.0.0.1 (the chat server's default bind address). Every
// other page — LAN IP, public DNS/custom domain, GitHub Pages, or no-window
// SSR — uses the operator LAN address. The page hostname is deliberately NOT
// part of either root: deriving the API host produced wrong URLs on custom
// domains. Plain http mirrors the backend (the chat-assistant listener has no
// TLS listener of its own).
export const CHAT_ASSISTANT_LOCALHOST_ROOT = `http://127.0.0.1:${CHAT_ASSISTANT_PORT}${CHAT_ASSISTANT_PATH}`;
export const CHAT_ASSISTANT_LAN_ROOT = `http://${LOCAL_AREA_NETWORK_HOST_NAME}:${CHAT_ASSISTANT_PORT}${CHAT_ASSISTANT_PATH}`;

// ── Wire types ───────────────────────────────────────────────────────────────

/**
 * One conversation as the dashboard uses it. Only the fields the UI reads are
 * typed; unknown fields are intentionally dropped so a server addition cannot
 * leak into state. `model` is the conversation's last-used/current model.
 */
export type ChatConversationSummary = {
    id: string;
    title?: string;
    model?: string;
    status?: string;
    created_at?: number;
    updated_at?: number;
    turn_count?: number;
    thread_count?: number;
};

/** One entry appended by the client; the dialog owns the whole array. */
export type ChatMessageInput = {
    role: 'user' | 'assistant';
    content: string;
};

/** The generated reply returned by `POST /conversations/{id}/sample`. */
export type ChatSampleResponse = {
    conversationId: string;
    content: string;
    reasoning?: string;
    model?: string;
    usage?: Record<string, unknown>;
};

/** Decoded `GET /models`: the ids the operator allows plus an optional default. */
export type ChatModelCatalog = {
    models: string[];
    defaultModel?: string;
    observedAt?: number;
};

/**
 * Decoded `GET /health` identity envelope. `service` and `apiRoot` prove the
 * root points at THIS chat-assistant API rather than the generic harness or an
 * unrelated server. `port` is the listener's real port (ephemeral/custom ports
 * are valid and must not be forced to 5182); `epoch` identifies the server boot.
 */
export type ChatAssistantHealth = {
    service: typeof CHAT_ASSISTANT_HEALTH_SERVICE;
    apiVersion: typeof CHAT_ASSISTANT_HEALTH_API_VERSION;
    apiRoot: typeof CHAT_ASSISTANT_PATH;
    port: number;
    epoch: string;
};

/**
 * Identity failure copy for an envelope that is not the chat-assistant health
 * contract. Kept as one constant so the dialog and tests agree exactly.
 */
export const CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR =
    `The server did not identify as the NoobScript chat assistant: GET /health must report ` +
    `ok:true, service "${CHAT_ASSISTANT_HEALTH_SERVICE}", api_version ` +
    `"${CHAT_ASSISTANT_HEALTH_API_VERSION}" and api_root "${CHAT_ASSISTANT_PATH}".`;

/** Injectable fetch/signal so tests never touch the network. */
export type ChatRequestOptions = {
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
};

// ── Root normalization & persistence ─────────────────────────────────────────

/**
 * Normalize a configured root, or return null when it is not an acceptable
 * target.
 *
 * Accepted:
 *   - absolute http/https URLs with a non-empty host
 *     (`http://127.0.0.1:5182/v1/chat-assistant`)
 *   - same-origin absolute paths (`/v1/chat-assistant`, or `/` normalized to '')
 * Rejected: other schemes, missing hosts, protocol-relative `//host`, query or
 * hash fragments, and blank input. The result never ends in '/': request
 * builders append `/conversations…` themselves.
 */
export const normalizeChatAssistantRoot = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;

    // Absolute URL branch. `new URL` also accepts non-http schemes, so the
    // protocol check below is what rejects `javascript:`/`file:` targets.
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        if (parsed.hostname.length === 0) return null;
        // A root is an origin + path. A query/hash would silently change every
        // appended route, so refuse it instead of guessing how to join it.
        if (parsed.search.length > 0 || parsed.hash.length > 0) return null;
        return parsed.toString().replace(/\/+$/, '');
    } catch {
        // Not absolute — fall through to the same-origin path branch.
    }

    // Same-origin absolute path. `//host` is protocol-relative, i.e. a
    // different origin than the page, so it is NOT a same-origin path.
    if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
    if (trimmed.includes('?') || trimmed.includes('#')) return null;
    return trimmed.replace(/\/+$/, '');
};

/** Browser storage, or null when access itself is denied (private modes). */
const chatStorage = (): Storage | null => {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    } catch {
        return null;
    }
};

/** The `?chatAssistantRoot=` override when it is valid, else null. */
export const resolveChatAssistantRootOverride = (search?: string): string | null => {
    const source = search ?? (typeof window === 'undefined' ? '' : window.location.search);
    const raw = new URLSearchParams(source).get(CHAT_ASSISTANT_ROOT_PARAM);
    return raw === null ? null : normalizeChatAssistantRoot(raw);
};

/**
 * The remembered root, or null when absent/invalid/unreadable. A stored empty
 * string is a real value: it means "same origin" (the user saved `/`).
 * Only the v3 key is read. The legacy `comfyDashboard:chatApiRoot` key and the
 * superseded v2 root key are never read and never rewritten.
 */
export const readStoredChatAssistantRoot = (): string | null => {
    const storage = chatStorage();
    if (storage === null) return null;
    let raw: string | null;
    try {
        raw = storage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY);
    } catch {
        // Storage can exist but refuse reads (Safari private mode / disabled).
        return null;
    }
    if (raw === null) return null;
    if (raw === '') return '';
    return normalizeChatAssistantRoot(raw);
};

/** Persistence outcome: the usable root plus whether the browser remembered it. */
export type ChatRootSaveResult = {
    root: string;
    stored: boolean;
};

/**
 * Persist one root under the versioned chat-assistant key. Returns null when
 * the input is invalid (nothing is written). `stored` distinguishes a real
 * write from the same-origin sentinel `''` (which is legal and stored as an
 * empty string) and from a denied/quota failure.
 */
export const persistChatAssistantRoot = (root: string): ChatRootSaveResult | null => {
    // '' is the internal same-origin sentinel; normalize() rejects blank RAW
    // input, so the sentinel is handled before that guard.
    const normalized = root === '' ? '' : normalizeChatAssistantRoot(root);
    if (normalized === null) return null;
    const storage = chatStorage();
    if (storage === null) return { root: normalized, stored: false };
    try {
        storage.setItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY, normalized);
        return { root: normalized, stored: true };
    } catch {
        // Quota/denied storage — the in-memory selection in the dialog is the
        // fallback, and the next open uses the preset/override again.
        return { root: normalized, stored: false };
    }
};

/** Loopback page hosts whose chat traffic must stay on the loopback listener. */
const LOOPBACK_PAGE_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

/**
 * The fixed preset: loopback pages use the loopback listener; EVERY other page
 * uses the operator LAN server. `hostname` is injectable for deterministic
 * tests, but it only selects those two branches — it is never inserted into the
 * URL, so a page on comfy.erosire.com (or any public/custom DNS) cannot
 * generate an API host of its own. An empty/SSR host is non-loopback → LAN.
 */
export const defaultChatAssistantRoot = (hostname?: string): string => {
    const host = (
        hostname ?? (typeof window === 'undefined' ? '' : window.location.hostname)
    ).toLowerCase();
    return LOOPBACK_PAGE_HOSTS.has(host)
        ? CHAT_ASSISTANT_LOCALHOST_ROOT
        : CHAT_ASSISTANT_LAN_ROOT;
};

/** The root the dialog starts with: override → remembered → preset. */
export const resolveChatAssistantRoot = (hostname?: string, search?: string): string =>
    resolveChatAssistantRootOverride(search) ??
    readStoredChatAssistantRoot() ??
    defaultChatAssistantRoot(hostname);

// ── Model override persistence ───────────────────────────────────────────────

/**
 * The explicit dashboard model override, or '' when none is set. This value is
 * separate from any conversation/model-catalog default: those are derived on
 * every render and are NEVER written to storage by reading them.
 */
export const readStoredChatAssistantModel = (): string => {
    const storage = chatStorage();
    if (storage === null) return '';
    let raw: string | null;
    try {
        raw = storage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY);
    } catch {
        return '';
    }
    if (raw === null) return '';
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : '';
};

/**
 * Persist the explicit override. A blank model REMOVES the key: the model
 * picker's "Conversation model"/"Server default" entry and an emptied input are
 * exactly this operation, so an empty override can never linger as a global
 * default.
 */
export const persistChatAssistantModel = (model: string): string => {
    const trimmed = model.trim();
    const storage = chatStorage();
    if (storage === null) return trimmed;
    try {
        if (trimmed.length === 0) {
            storage.removeItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY);
        } else {
            storage.setItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY, trimmed);
        }
    } catch {
        // Denied/quota storage: the in-dialog value still applies; persistence
        // is best-effort and the next dialog simply starts without it.
    }
    return trimmed;
};

/** Remove the explicit override (the reset action's storage half). */
export const clearStoredChatAssistantModel = (): void => {
    persistChatAssistantModel('');
};

// ── Conversation selection persistence ──────────────────────────────────────
//
// The selected conversation is remembered GLOBALLY (one id, like the model
// override) so closing and reopening the dialog continues the same chat even
// though the dialog itself unmounts. The dialog restores it once per roster
// load and clears the key whenever the remembered id is not in that roster or
// the API root changes. A separate key (not the root/model keys) keeps the
// three preferences independently clearable.

/** localStorage key for the remembered conversation selection (global). */
export const CHAT_ASSISTANT_CONVERSATION_STORAGE_KEY =
    'comfyDashboard:chatAssistantConversation:v1';

/**
 * The remembered conversation id, or '' when none is set. An empty stored value
 * is treated as absent — a conversation id is never blank.
 */
export const readStoredChatAssistantConversation = (): string => {
    const storage = chatStorage();
    if (storage === null) return '';
    let raw: string | null;
    try {
        raw = storage.getItem(CHAT_ASSISTANT_CONVERSATION_STORAGE_KEY);
    } catch {
        return '';
    }
    if (raw === null) return '';
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : '';
};

/**
 * Persist the selected conversation id. A blank id REMOVES the key, so
 * "nothing selected" can never linger as a remembered choice.
 */
export const persistChatAssistantConversation = (conversationId: string): string => {
    const trimmed = conversationId.trim();
    const storage = chatStorage();
    if (storage === null) return trimmed;
    try {
        if (trimmed.length === 0) {
            storage.removeItem(CHAT_ASSISTANT_CONVERSATION_STORAGE_KEY);
        } else {
            storage.setItem(CHAT_ASSISTANT_CONVERSATION_STORAGE_KEY, trimmed);
        }
    } catch {
        // Denied/quota storage: the in-dialog selection still applies; the next
        // dialog simply starts with no conversation, like the model override.
    }
    return trimmed;
};

/** Forget the remembered conversation (root change / roster miss). */
export const clearStoredChatAssistantConversation = (): void => {
    persistChatAssistantConversation('');
};

// ── Root problem diagnostics ─────────────────────────────────────────────────

/** Show the same-origin root as '/' rather than an empty string. */
export const displayChatAssistantRoot = (root: string): string => (root === '' ? '/' : root);

/** Pathname of a normalized root, without origin. */
const chatRootPathname = (root: string): string => {
    if (root === '' || root.startsWith('/')) return root;
    try {
        return new URL(root).pathname;
    } catch {
        return root;
    }
};

/**
 * True for a root that targets the OLD generic harness surface. Those roots
 * answer `/sessions…`, not `/conversations…`, so they are a configuration
 * error — never silently probed or migrated.
 */
export const isGenericHarnessChatRoot = (root: string): boolean => {
    const normalized = root === '' ? '' : normalizeChatAssistantRoot(root);
    if (normalized === null) return false;
    return /(^|\/)v1\/harness(\/|$)/.test(chatRootPathname(normalized));
};

/**
 * True for an absolute root that uses port 5181. That port is reserved for the
 * generic standalone harness, so it can never be the chat-assistant target — even
 * when the pathname looks right. Same-origin paths cannot express a port and are
 * never rejected here. Custom non-5181 ports remain legal: they are accepted and
 * verified through `GET /health`, which keeps ephemeral/custom deployments working.
 */
export const isReservedGenericHarnessPortRoot = (root: string): boolean => {
    if (root === '' || root.startsWith('/')) return false;
    const normalized = normalizeChatAssistantRoot(root);
    if (normalized === null) return false;
    try {
        return new URL(normalized).port === String(CHAT_ASSISTANT_GENERIC_HARNESS_PORT);
    } catch {
        return false;
    }
};

/** The chat-assistant equivalent of a configured root (for error copy). */
const chatAssistantRootSuggestion = (root: string): string => {
    if (root === '' || root.startsWith('/')) return CHAT_ASSISTANT_PATH;
    try {
        const parsed = new URL(root);
        // 5181 is the reserved generic-harness port: correct it to the chat
        // server's exclusive 5182. A custom non-5181 port is preserved because
        // the operator may deliberately run the chat server there.
        if (parsed.port === String(CHAT_ASSISTANT_GENERIC_HARNESS_PORT)) {
            parsed.port = String(CHAT_ASSISTANT_PORT);
        }
        return `${parsed.origin}${CHAT_ASSISTANT_PATH}`;
    } catch {
        return CHAT_ASSISTANT_LOCALHOST_ROOT;
    }
};

/** The exact server-side bind variable operators must configure on a LAN. */
export const CHAT_ASSISTANT_HOST_VARIABLE = 'CHAT_ASSISTANT_HOST';

/**
 * Explain why a configured root cannot work, or null when it is plausible.
 *
 *   1. Generic `/v1/harness` roots: the dashboard's only chat surface is the
 *      chat-assistant routes, so name the replacement directly.
 *   2. Any absolute root on port 5181: that port is reserved for the generic
 *      standalone harness, so a chat-assistant URL there can never be the
 *      intended server; correct it to 5182.
 */
export const chatAssistantRootProblem = (root: string): string | null => {
    const normalized = root === '' ? '' : normalizeChatAssistantRoot(root);
    if (normalized === null) return null;

    if (isGenericHarnessChatRoot(normalized)) {
        return (
            `This root targets the generic harness (/v1/harness). The dashboard only ` +
            `uses the chat-assistant server: enter ${chatAssistantRootSuggestion(normalized)} ` +
            `(port ${CHAT_ASSISTANT_PORT}, path ${CHAT_ASSISTANT_PATH}).`
        );
    }

    if (isReservedGenericHarnessPortRoot(normalized)) {
        return (
            `This root targets port ${CHAT_ASSISTANT_GENERIC_HARNESS_PORT}, which is reserved ` +
            `for the generic harness. The dashboard only uses the chat-assistant server on ` +
            `port ${CHAT_ASSISTANT_PORT}: enter ${chatAssistantRootSuggestion(normalized)} ` +
            `(port ${CHAT_ASSISTANT_PORT}, path ${CHAT_ASSISTANT_PATH}).`
        );
    }

    return null;
};

/**
 * The generic "what to check" tail for a transport failure.
 *
 * The chat-assistant server allows EVERY browser origin, so an origin
 * allowlist is deliberately NOT part of this hint: there is no variable to
 * configure and telling the operator to add an origin would send them after a
 * cause that cannot exist. A fetch that still fails is one of the remaining
 * layers instead:
 *   - wrong root or port (the request never reaches the assistant routes);
 *   - listener reachability (a LAN dashboard needs the server bound to a
 *     reachable interface, `CHAT_ASSISTANT_HOST=0.0.0.0`);
 *   - a private-network request the browser has not granted PNA permission for.
 *
 * An HTTP response the server DID produce keeps its real error envelope; this
 * hint is only used when the request never produced a response at all
 * (`describeChatAssistantTransportError`, called from the fetch catch).
 */
export const chatAssistantServerHint = (): string =>
    `All browser origins are allowed by the chat-assistant server, so check that it is ` +
    `running on port ${CHAT_ASSISTANT_PORT} and that the root ends with ` +
    `${CHAT_ASSISTANT_PATH}. A dashboard reaching it over the LAN needs the server to bind ` +
    `a reachable interface with ${CHAT_ASSISTANT_HOST_VARIABLE}=0.0.0.0; and a private-network ` +
    `request may still need the browser's Private Network Access permission.`;

/**
 * Turn a fetch-level failure into an actionable message. Called only when the
 * request never produced a response (network/CORS); abort errors are propagated
 * untouched by the caller.
 */
export const describeChatAssistantTransportError = (
    root: string,
    action: string
): string => {
    const base = `${action}: could not reach the chat-assistant server at ${displayChatAssistantRoot(root)}.`;
    const problem = chatAssistantRootProblem(root);
    return problem === null ? `${base} ${chatAssistantServerHint()}` : `${base} ${problem}`;
};

// ── URL builders ─────────────────────────────────────────────────────────────

/**
 * Normalize the root for URL building; throws on an unusable root.
 *
 * The same-origin sentinel `''` is accepted here even though blank RAW input is
 * rejected by `normalizeChatAssistantRoot`: appending `/conversations…` to `''`
 * produces the correct same-origin URL, which is exactly what a saved `/` means.
 */
const chatApiBase = (apiRoot: string): string => {
    if (apiRoot === '') return '';
    const normalized = normalizeChatAssistantRoot(apiRoot);
    if (normalized === null) {
        throw new Error('The chat-assistant root is not a valid http(s) URL or same-origin path.');
    }
    return normalized;
};

/** Append an opaque paging cursor to an already-built list URL. */
const withChatCursor = (url: string, cursor: string | null): string =>
    cursor === null ? url : `${url}&cursor=${encodeURIComponent(cursor)}`;

/** `GET {root}/health`. */
export const chatHealthUrl = (apiRoot: string): string => `${chatApiBase(apiRoot)}/health`;

/** `GET {root}/conversations?limit=100[&cursor=…]`. */
export const chatConversationsUrl = (apiRoot: string, cursor: string | null = null): string =>
    withChatCursor(
        `${chatApiBase(apiRoot)}/conversations?limit=${CHAT_PAGE_LIMIT}`,
        cursor
    );

/** `GET {root}/models`. */
export const chatModelsUrl = (apiRoot: string): string => `${chatApiBase(apiRoot)}/models`;

/** `POST {root}/conversations/{id}/sample`. */
export const chatSampleUrl = (apiRoot: string, conversationId: string): string =>
    `${chatApiBase(apiRoot)}/conversations/${encodeURIComponent(conversationId)}/sample`;

/**
 * `POST {root}/conversations/{id}/sample/stream`: the SSE variant of the sample
 * route. Same id encoding and root rules as `chatSampleUrl`; the caller reads
 * the body incrementally (see `streamChatSample`).
 */
export const chatSampleStreamUrl = (apiRoot: string, conversationId: string): string =>
    `${chatApiBase(apiRoot)}/conversations/${encodeURIComponent(conversationId)}/sample/stream`;

// ── Wire parsing ─────────────────────────────────────────────────────────────

/** Skip malformed rows rather than failing the whole list on one bad record. */
const parseChatConversationSummary = (value: unknown): ChatConversationSummary | null => {
    if (!isObject(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id.length === 0) return null;

    const conversation: ChatConversationSummary = { id: record.id };
    if (typeof record.title === 'string') conversation.title = record.title;
    // `model` is the conversation's last-used model. Blank means "not set";
    // the dialog then falls back to the catalog/default chain.
    if (typeof record.model === 'string' && record.model.trim().length > 0) {
        conversation.model = record.model;
    }
    if (typeof record.status === 'string') conversation.status = record.status;
    if (isNumber(record.created_at)) conversation.created_at = record.created_at;
    if (isNumber(record.updated_at)) conversation.updated_at = record.updated_at;
    if (isNumber(record.turn_count)) conversation.turn_count = record.turn_count;
    if (isNumber(record.thread_count)) conversation.thread_count = record.thread_count;
    return conversation;
};

/** One decoded page: valid rows plus the raw next-cursor (null at the end). */
type ChatPage<T> = { items: T[]; nextCursor: string | null };

/**
 * Decode one page envelope. `items` MUST be an array (a missing list is a
 * contract violation, not an empty roster), and `next_cursor` must be a string
 * or null/undefined. An empty-string cursor is treated as "no more pages".
 */
const readChatPage = <T>(
    value: unknown,
    label: string,
    parse: (row: unknown) => T | null
): ChatPage<T> => {
    if (!isObject(value)) throw new Error(`The chat API returned an invalid ${label} page.`);
    const record = value as Record<string, unknown>;
    if (!Array.isArray(record.items)) {
        throw new Error(`The chat API returned an invalid ${label} page.`);
    }
    const rawCursor = record.next_cursor;
    if (rawCursor !== null && rawCursor !== undefined && typeof rawCursor !== 'string') {
        throw new Error(`The chat API returned an invalid ${label} page.`);
    }

    const items: T[] = [];
    arrayEach(record.items, ({ value: row }) => {
        const parsed = parse(row);
        if (parsed !== null) items.push(parsed);
    });

    return {
        items,
        nextCursor: typeof rawCursor === 'string' && rawCursor.length > 0 ? rawCursor : null
    };
};

/**
 * Decode `GET /models`. `models` MUST be an array (missing is a contract
 * violation); malformed entries and duplicates are skipped so one bad id never
 * breaks the whole catalog. A blank `default_model` is treated as absent.
 */
export const parseChatModelCatalog = (value: unknown): ChatModelCatalog => {
    if (!isObject(value)) {
        throw new Error('The chat API returned an invalid model catalog response.');
    }
    const record = value as Record<string, unknown>;
    if (!Array.isArray(record.models)) {
        throw new Error('The chat API returned an invalid model catalog response.');
    }

    const models: string[] = [];
    const seen = new Set<string>();
    arrayEach(record.models, ({ value: entry }) => {
        if (typeof entry !== 'string') return;
        if (entry.trim().length === 0) return;
        if (seen.has(entry)) return;
        seen.add(entry);
        models.push(entry);
    });

    const catalog: ChatModelCatalog = { models };
    if (typeof record.default_model === 'string' && record.default_model.trim().length > 0) {
        catalog.defaultModel = record.default_model;
    }
    if (isNumber(record.observed_at)) catalog.observedAt = record.observed_at;
    return catalog;
};

// ── HTTP helpers ─────────────────────────────────────────────────────────────

/** True for an aborted request (DOMException in browsers, Error in tests). */
const isAbortError = (error: unknown): boolean =>
    (typeof DOMException !== 'undefined' &&
        error instanceof DOMException &&
        error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError');

/**
 * Read the server error envelope (`{ error: { message } }`, also tolerating a
 * bare `{ error: string }` / `{ message: string }`). The status-based fallback
 * keeps malformed bodies from hiding the HTTP outcome. A 404/405 from a legacy
 * harness root is replaced by the actionable root explanation instead of a bare
 * status print.
 */
const chatResponseError = async (
    response: Response,
    root: string,
    action: string
): Promise<Error> => {
    if (
        isGenericHarnessChatRoot(root) &&
        (response.status === 404 || response.status === 405)
    ) {
        return new Error(
            chatAssistantRootProblem(root) ?? `${action} (HTTP ${response.status})`
        );
    }

    let message = `${action} (HTTP ${response.status})`;
    try {
        const data = await response.json();
        if (isObject(data)) {
            const record = data as Record<string, unknown>;
            const error = record.error;
            if (typeof error === 'string' && error.length > 0) {
                message = error;
            } else if (
                isObject(error) &&
                typeof error.message === 'string' &&
                error.message.length > 0
            ) {
                message = error.message;
            } else if (
                typeof record.message === 'string' &&
                record.message.length > 0
            ) {
                message = record.message;
            }
        }
    } catch {
        // Non-JSON error body — the status fallback stands.
    }
    return new Error(message);
};

/**
 * Fetch and decode one JSON response, mapping transport failures (network,
 * CORS) to actionable text and contract errors to the action.
 */
const chatRequestJson = async (
    url: string,
    root: string,
    init: RequestInit,
    options: ChatRequestOptions | undefined,
    action: string
): Promise<unknown> => {
    const fetchImpl = options?.fetchImpl ?? fetch;
    let response: Response;
    try {
        response = await fetchImpl(url, { ...init, signal: options?.signal });
    } catch (error) {
        // Aborts propagate untouched so callers can ignore cancelled lookups.
        if (options?.signal?.aborted || isAbortError(error)) throw error;
        throw new Error(describeChatAssistantTransportError(root, action));
    }
    if (!response.ok) throw await chatResponseError(response, root, action);
    try {
        return await response.json();
    } catch {
        throw new Error(`${action}: the chat API returned a non-JSON response.`);
    }
};

/**
 * Decode `GET /health` and prove the envelope is the chat-assistant identity
 * contract. `ok` must be exactly true and `service`/`api_version`/`api_root`
 * must match; `port` must be a number but is deliberately allowed to be any
 * listener port (5182 is the default, not a requirement: ephemeral and custom
 * deployments report their real port). `epoch` is carried through as the server
 * boot identity.
 */
export const parseChatAssistantHealth = (value: unknown): ChatAssistantHealth => {
    if (!isObject(value)) throw new Error(CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR);
    const record = value as Record<string, unknown>;
    if (
        record.ok !== true ||
        record.service !== CHAT_ASSISTANT_HEALTH_SERVICE ||
        record.api_version !== CHAT_ASSISTANT_HEALTH_API_VERSION ||
        record.api_root !== CHAT_ASSISTANT_PATH ||
        !isNumber(record.port) ||
        typeof record.epoch !== 'string'
    ) {
        throw new Error(CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR);
    }

    return {
        service: CHAT_ASSISTANT_HEALTH_SERVICE,
        apiVersion: CHAT_ASSISTANT_HEALTH_API_VERSION,
        apiRoot: CHAT_ASSISTANT_PATH,
        port: record.port,
        epoch: record.epoch
    };
};

/**
 * `GET {root}/health` identity probe. The dialog calls this once per applied
 * root before conversations/models; transport, HTTP and malformed-envelope
 * failures all propagate (aborts untouched) so the caller can refuse to load.
 */
export const fetchChatAssistantHealth = async (
    apiRoot: string,
    options?: ChatRequestOptions
): Promise<ChatAssistantHealth> =>
    parseChatAssistantHealth(
        await chatRequestJson(
            chatHealthUrl(apiRoot),
            apiRoot,
            { method: 'GET' },
            options,
            'Failed to verify the chat-assistant server'
        )
    );

/**
 * Follow every `next_cursor` page for one collection. Repeating cursors stop
 * the walk (the rows already read are usable) and duplicate ids are dropped, so
 * a buggy pager cannot loop forever or duplicate the dropdown.
 */
const fetchChatPages = async <T extends { id: string }>(
    buildUrl: (cursor: string | null) => string,
    options: ChatRequestOptions | undefined,
    root: string,
    action: string,
    label: string,
    parse: (row: unknown) => T | null
): Promise<T[]> => {
    const collected: T[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;

    for (let page = 0; page < CHAT_MAX_PAGES; page += 1) {
        const decoded = await chatRequestJson(
            buildUrl(cursor),
            root,
            { method: 'GET' },
            options,
            action
        );
        const pageData = readChatPage(decoded, label, parse);

        arrayEach(pageData.items, ({ value: item }) => {
            if (seenIds.has(item.id)) return;
            seenIds.add(item.id);
            collected.push(item);
        });

        if (pageData.nextCursor === null) return collected;
        if (seenCursors.has(pageData.nextCursor)) return collected;
        seenCursors.add(pageData.nextCursor);
        cursor = pageData.nextCursor;
    }

    throw new Error(`${action}: the chat API returned too many pages.`);
};

// ── Public reads ─────────────────────────────────────────────────────────────

/** Sort conversations most-recently-updated first; id breaks ties deterministically. */
export const sortChatConversations = (
    conversations: ChatConversationSummary[]
): ChatConversationSummary[] =>
    [...conversations].sort((a, b) => {
        const aUpdated = a.updated_at ?? a.created_at ?? 0;
        const bUpdated = b.updated_at ?? b.created_at ?? 0;
        if (aUpdated !== bUpdated) return bUpdated - aUpdated;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

/** Title shown for a conversation the server reports without one. */
export const CHAT_CONVERSATION_UNTITLED_LABEL = 'New conversation';

/**
 * Display label for one conversation row: its title, else the standard untitled
 * label. The label is the only text the conversation picker shows; the id stays
 * a data value for filtering and requests.
 */
export const chatConversationLabel = (conversation: ChatConversationSummary): string => {
    const title = conversation.title?.trim();
    return title && title.length > 0 ? title : CHAT_CONVERSATION_UNTITLED_LABEL;
};

/** Load the chat conversations, paging safely, ordered for the dropdown. */
export const fetchChatConversations = async (
    apiRoot: string,
    options?: ChatRequestOptions
): Promise<ChatConversationSummary[]> => {
    const conversations = await fetchChatPages(
        (cursor) => chatConversationsUrl(apiRoot, cursor),
        options,
        apiRoot,
        'Failed to load chat conversations',
        'conversations',
        parseChatConversationSummary
    );
    return sortChatConversations(conversations);
};

/** Load the model catalog exposed by `GET /models`. */
export const fetchChatModelCatalog = async (
    apiRoot: string,
    options?: ChatRequestOptions
): Promise<ChatModelCatalog> =>
    parseChatModelCatalog(
        await chatRequestJson(
            chatModelsUrl(apiRoot),
            apiRoot,
            { method: 'GET' },
            options,
            'Failed to load chat models'
        )
    );

// ── Generation ───────────────────────────────────────────────────────────────

/**
 * Decode the sample response. Only `message.content` is required; reasoning,
 * model and usage are optional metadata the server may omit. The conversation
 * id falls back to what the caller requested when the server omits its echo.
 */
export const parseChatSampleResponse = (
    value: unknown,
    conversationId: string
): ChatSampleResponse => {
    if (!isObject(value)) throw new Error('The chat API returned an invalid generation response.');
    const record = value as Record<string, unknown>;
    const message = record.message;
    if (!isObject(message) || typeof (message as Record<string, unknown>).content !== 'string') {
        throw new Error('The chat API returned an invalid generation response.');
    }
    const messageRecord = message as Record<string, unknown>;
    const content = messageRecord.content as string;
    // The server answers 422 for an empty/whitespace answer; a 200 body with
    // blank content is a contract violation, not an acceptable preview.
    // Validation only trims for the check — a nonempty answer keeps its bytes.
    if (content.trim().length === 0) {
        throw new Error('The chat API returned an invalid generation response.');
    }

    const response: ChatSampleResponse = {
        conversationId:
            typeof record.conversation_id === 'string' &&
            record.conversation_id.length > 0
                ? record.conversation_id
                : conversationId,
        content
    };
    if (typeof messageRecord.reasoning === 'string') response.reasoning = messageRecord.reasoning;
    if (typeof messageRecord.model === 'string') response.model = messageRecord.model;
    if (isObject(messageRecord.usage)) {
        response.usage = messageRecord.usage as Record<string, unknown>;
    }
    return response;
};

/**
 * Ask the chat-assistant server for the next reply. The client-supplied
 * message array is the WHOLE input: no field value rides alongside it. The
 * effective model is sent as a ONE-SHOT sample override when nonblank; the
 * server's conversation record is never PATCHed here.
 */
export const sampleChatResponse = async (
    apiRoot: string,
    conversationId: string,
    messages: ChatMessageInput[],
    model?: string,
    options?: ChatRequestOptions
): Promise<ChatSampleResponse> => {
    // Copy only the contract fields so local editor state (ids, keys) can never
    // leak into the request body. `model` is omitted entirely when blank so the
    // server applies its own default.
    const body: { messages: ChatMessageInput[]; model?: string } = {
        messages: messages.map((message) => ({ role: message.role, content: message.content }))
    };
    const trimmedModel = model?.trim() ?? '';
    if (trimmedModel.length > 0) body.model = trimmedModel;

    const decoded = await chatRequestJson(
        chatSampleUrl(apiRoot, conversationId),
        apiRoot,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        },
        options,
        CHAT_SAMPLE_ACTION
    );

    return parseChatSampleResponse(decoded, conversationId);
};

// ── Streaming generation ────────────────────────────────────────────────────
//
// The streaming sample route is a POST + SSE body, so it cannot use the JSON
// request helper (which parses the whole body once). The client reads
// `response.body` incrementally and is modelled 1:1 on the chat package's
// regenerate client (`packages/loadscript/chat/src/api/regenerate.ts`):
//   - deltas report the ACCUMULATED text (the UI repaints the whole answer),
//   - `reset` clears the accumulation (a provider re-answer),
//   - `done` carries the authoritative final content,
//   - `error` is a stream-time failure that still arrives under HTTP 200,
//   - a user abort is a neutral RESULT with the partial text, never an error,
//   - a clean 200 close without `done` is a truncated stream and throws.
// EventSource is deliberately NOT used: the route needs a POST body and client
// headers, which EventSource cannot express, so fetch + getReader is the only
// browser API that can honor the contract.

/** One frame of the `POST …/sample/stream` SSE body. */
export type ChatSampleStreamFrame =
    | { type: 'delta'; delta: string }
    | { type: 'reset' }
    | {
          type: 'done';
          conversation_id?: string;
          message?: {
              content?: string;
              reasoning?: string;
              model?: string;
              usage?: Record<string, unknown>;
          };
      }
    | { type: 'error'; error?: { message?: string; code?: string } };

/**
 * What one streaming generation produced. `content` is the authoritative `done`
 * text, or the accumulated text so far when `aborted` is true.
 */
export type ChatSampleStreamResult = {
    content: string;
    aborted: boolean;
    conversationId: string;
    reasoning?: string;
    model?: string;
    usage?: Record<string, unknown>;
};

/** Streaming callbacks + the same injectable fetch/signal as every request. */
export type ChatSampleStreamOptions = ChatRequestOptions & {
    /** Called with the FULL accumulated text after every delta. */
    onDelta?: (accumulated: string) => void;
    /** Called when the server discards the accumulated text. */
    onReset?: () => void;
};

/** The action label used by both the JSON and streaming sample failure copy. */
const CHAT_SAMPLE_ACTION = 'Failed to generate a chat response';

/**
 * One `data:` payload -> one frame. A blank payload is a keepalive no-op; any
 * other non-JSON payload (or a frame without a string `type`) is a protocol
 * violation reported with a bounded excerpt instead of a parser error.
 */
const chatStreamFrameOfData = (data: string): ChatSampleStreamFrame | null => {
    const text = data.trim();
    if (text.length === 0) return null;

    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error(`The chat stream sent a malformed frame: ${text.slice(0, 160)}`);
    }
    if (!isObject(parsed) || typeof (parsed as Record<string, unknown>).type !== 'string') {
        throw new Error(`The chat stream sent a frame without a type: ${text.slice(0, 160)}`);
    }
    return parsed as ChatSampleStreamFrame;
};

/**
 * Ask the chat-assistant server for the next reply and stream it as it is
 * generated. The request body is exactly the JSON sample body (the whole
 * client-owned message array + one-shot model), so the append/regenerate payload
 * rules stay in the caller: this transport only carries bytes.
 *
 * ABORT: a user abort (signal, between reads, or a fetch rejection named
 * `AbortError`) settles with `{content: accumulatedSoFar, aborted: true}` — the
 * caller keeps whatever the field already shows. A real failure throws.
 */
export const streamChatSample = async (
    apiRoot: string,
    conversationId: string,
    messages: ChatMessageInput[],
    model?: string,
    options?: ChatSampleStreamOptions
): Promise<ChatSampleStreamResult> => {
    // Same body construction as the JSON sample route: only contract fields are
    // copied and a blank model is omitted so the server applies its default.
    const body: { messages: ChatMessageInput[]; model?: string } = {
        messages: messages.map((message) => ({ role: message.role, content: message.content }))
    };
    const trimmedModel = model?.trim() ?? '';
    if (trimmedModel.length > 0) body.model = trimmedModel;

    const fetchImpl = options?.fetchImpl ?? fetch;
    const signal = options?.signal;
    let response: Response;
    try {
        response = await fetchImpl(chatSampleStreamUrl(apiRoot, conversationId), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                // The SSE contract: `Accept` selects the streaming variant and
                // proves the request is a stream consumer, not a JSON caller.
                Accept: 'text/event-stream'
            },
            body: JSON.stringify(body),
            signal
        });
    } catch (error) {
        // Abort before headers is a cancelled generation, not an unreachable
        // server: report the (empty) partial as a neutral result.
        if (signal?.aborted === true || isAbortError(error)) {
            return { content: '', aborted: true, conversationId };
        }
        throw new Error(describeChatAssistantTransportError(apiRoot, CHAT_SAMPLE_ACTION));
    }

    // Pre-stream failures use the normal JSON error envelope.
    if (!response.ok) throw await chatResponseError(response, apiRoot, CHAT_SAMPLE_ACTION);

    const reader = response.body?.getReader();
    if (reader === undefined || reader === null) {
        throw new Error(`${CHAT_SAMPLE_ACTION}: the stream response carried no readable body.`);
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let accumulated = '';

    // The result an abort settles with: accumulated text only, no done applied.
    const abortedResult = (): ChatSampleStreamResult => ({
        content: accumulated,
        aborted: true,
        conversationId
    });

    // One frame -> maybe a settled result. Unknown frame types are ignored so a
    // server may add heartbeats without breaking an older bundle.
    const applyFrame = (frame: ChatSampleStreamFrame): ChatSampleStreamResult | null => {
        if (frame.type === 'delta') {
            if (typeof frame.delta === 'string') {
                accumulated += frame.delta;
                options?.onDelta?.(accumulated);
            }
            return null;
        }

        if (frame.type === 'reset') {
            accumulated = '';
            options?.onReset?.();
            return null;
        }

        if (frame.type === 'error') {
            const message =
                typeof frame.error?.message === 'string' && frame.error.message.length > 0
                    ? frame.error.message
                    : 'The chat stream reported an error.';
            throw new Error(message);
        }

        if (frame.type === 'done') {
            // `done` content is authoritative; the accumulated text is only the
            // fallback for a frame that omitted it. A valid conversation id may
            // echo a different id than requested (the server resolved a new
            // conversation), so its echo wins over the requested id.
            const message = frame.message ?? {};
            const result: ChatSampleStreamResult = {
                content: typeof message.content === 'string' ? message.content : accumulated,
                aborted: false,
                conversationId:
                    typeof frame.conversation_id === 'string' &&
                    frame.conversation_id.length > 0
                        ? frame.conversation_id
                        : conversationId
            };
            if (typeof message.reasoning === 'string') result.reasoning = message.reasoning;
            if (typeof message.model === 'string') result.model = message.model;
            if (isObject(message.usage)) result.usage = message.usage;
            return result;
        }

        return null;
    };

    // One SSE line -> maybe a settled result. Blank lines separate events and
    // `:` lines are comments/keepalives; the contract puts one JSON object on
    // each `data:` line, so `event:`/`id:`/`retry:` are ignored.
    const applyLine = (rawLine: string): ChatSampleStreamResult | null => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line.length === 0 || line.startsWith(':')) return null;
        if (!line.startsWith('data:')) return null;

        const data = line.slice('data:'.length).trim();
        const frame = chatStreamFrameOfData(data);
        return frame === null ? null : applyFrame(frame);
    };

    try {
        for (;;) {
            // A signal aborted between reads (or a stream that never rejects)
            // still settles as a cancellation.
            if (signal?.aborted === true) return abortedResult();

            const read = await reader.read();
            if (read.done) break;

            buffer += decoder.decode(read.value, { stream: true });

            for (;;) {
                const newline = buffer.indexOf('\n');
                if (newline < 0) break;
                const line = buffer.slice(0, newline);
                buffer = buffer.slice(newline + 1);
                const settled = applyLine(line);
                if (settled !== null) return settled;
            }
        }

        // Flush the decoder and a final line that arrived without a trailing
        // newline (a stream that closes immediately after its last frame).
        buffer += decoder.decode();
        if (buffer.length > 0) {
            const settled = applyLine(buffer);
            if (settled !== null) return settled;
        }
    } catch (error) {
        if (signal?.aborted === true || isAbortError(error)) return abortedResult();
        throw error;
    } finally {
        // A done/error/abort leaves the rest of the body unread; cancel it so
        // the connection is not kept open. Cancelling a drained stream is a
        // no-op and a rejection here has no caller to inform.
        void reader.cancel().catch(() => undefined);
    }

    // HTTP 200 + a clean close without `done`/`error` is a truncated stream:
    // the partial text is not a completed answer and must not be presented as
    // one.
    throw new Error('The chat stream ended before it reported done.');
};
