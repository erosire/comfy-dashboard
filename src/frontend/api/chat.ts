// Chat API client for the Comfy Dashboard text-generation dialog.
//
// WHY THIS FILE EXISTS (R1/R2): the dashboard needs to drive ONE chat
// conversation (list sessions, pick a readable thread, sample the next reply)
// against the harness REST surface. The harness package's browser client
// resolves its API root ONCE at module load; this dialog must honor a root the
// user edits inside it and re-list immediately, so every request here takes an
// explicit root. That is also why this module does not import the harness
// package: it is a thin, typed local client over exactly the routes the
// dashboard uses.
//
// CONTRACT (fixed by the concurrently implemented server routes — do not
// change one side alone):
//   GET  {root}/sessions?harness=chat&limit=100[&cursor=…]  → SessionSummaryPage
//   GET  {root}/sessions/{id}/threads?limit=100[&cursor=…]  → ThreadSummaryPage
//   GET  {root}/sessions/{id}/definition                    → {definition:{entry}}
//   POST {root}/sessions/{id}/sample                        → {…, message:{content}}
//
// THREAD RESOLUTION: `GET /threads` lists HOST conversations only, so a fresh
// or seeded session may exist with no host row at all while its implicit
// `agent:<entry>` conversation is perfectly samplable. When no readable host
// thread exists the definition read supplies the frozen `entry`; the client
// derives `agent:<entry>` from it (never a hardcoded agent name) and samples
// that implicit thread. A host row is readable unless its `transcript_state`
// is `unreadable`; idle/running rows rank above paused/stopped ones, but a
// readable stopped/paused row is still a better target than opening the entry
// conversation's empty history.
//
// PAGING: a page with `next_cursor` is followed until that field is null. The
// loop is guarded against a repeating cursor (a broken server) and against
// duplicate item ids across pages; neither guard truncates the first 100-item
// page, which is the only page a small chat roster ever returns.
//
// ROOT RESOLUTION: `?chatApiRoot=` override beats the remembered root, which
// beats the host-aware preset (localhost ↔ the local chat server, anything else
// ↔ the LAN chat server). Only absolute http/https URLs and same-origin
// absolute paths are accepted; trailing slashes are trimmed because every
// request builder appends its own route.
//
// SAME-ORIGIN ROOT SENTINEL: `''` is the ONE internal representation of the
// same-origin root `/`. `normalizeChatApiRoot('/')` returns it, storage keeps
// it as an empty string, and every URL builder accepts it explicitly (a blank
// string is otherwise an INVALID raw input). That keeps apply/persist/reload
// and all four request builders on one policy instead of treating the root as
// blank in the request layer.
//
// Cross-references:
//   - src/frontend/config.ts          — the `?baseUrl=`/preset resolution this mirrors
//   - src/frontend/config.ts (src/)   — LOCAL_AREA_NETWORK_HOST_NAME for the LAN preset
//   - packages/underload/harness/src/engine/shared/harness-api.ts:1537,3022
//     — SessionSummary / ThreadSummary wire fields used for deterministic selection
//   - GenerateTextDialog.tsx          — the only consumer

import { arrayEach, isNumber, isObject } from '@presource/core';
import { LOCAL_AREA_NETWORK_HOST_NAME } from '../../config';

/** localStorage key for the remembered chat API root. */
export const CHAT_API_ROOT_STORAGE_KEY = 'comfyDashboard:chatApiRoot';

/** Query-string override for one page load (mirrors `?baseUrl=`). */
export const CHAT_API_ROOT_PARAM = 'chatApiRoot';

/** Page size sent to both list routes (100 is the harness page maximum). */
export const CHAT_PAGE_LIMIT = 100;

/**
 * Prefix of an implicit agent conversation id. Kept local instead of importing
 * the harness package so this thin client stays dependency-free; the server's
 * `THREAD_AGENT_PREFIX` is the other half of the same wire fact.
 */
export const CHAT_THREAD_AGENT_PREFIX = 'agent:';

/**
 * Hard stop for a server that keeps answering novel cursors forever. The cycle
 * guard catches repeats; this cap catches an endless chain. It is deliberately
 * far above the first page so "do not cap to only the first 100" holds.
 */
export const CHAT_MAX_PAGES = 500;

// Host-aware presets, matching the chat deployment's own root: the loopback
// chat server for a localhost page, the LAN chat server for every other host.
// Plain http mirrors the backend (no TLS listener of its own).
export const CHAT_LOCALHOST_API_ROOT = 'http://localhost:5181/v1/harness';
export const CHAT_LAN_API_ROOT = `http://${LOCAL_AREA_NETWORK_HOST_NAME}:5181/v1/harness`;

// ── Wire types ───────────────────────────────────────────────────────────────

/**
 * One conversation as the dashboard uses it. Only the fields the UI reads are
 * typed; the server's summary is wider (harness, status, counters) and unknown
 * fields are intentionally dropped so a server addition cannot leak into state.
 */
export type ChatSessionSummary = {
    id: string;
    title?: string;
    harness?: string;
    status?: string;
    model?: string;
    created_at?: number;
    updated_at?: number;
    turn_count?: number;
    thread_count?: number;
};

/** One host conversation row — the fields that pick the best thread. */
export type ChatThreadSummary = {
    id: string;
    agent?: string;
    origin?: 'agent' | 'host';
    status?: 'idle' | 'running' | 'paused' | 'stopped';
    sequence?: number;
    label?: string;
    message_count?: number;
    chars?: number;
    has_transcript?: boolean;
    transcript_state?: 'ok' | 'unreadable';
    transcript_error?: string;
};

/** The frozen definition fields this dialog needs: only the routing entry. */
export type ChatSessionDefinition = {
    entry: string;
};

/** One entry appended by the client; the dialog owns the whole array. */
export type ChatMessageInput = {
    role: 'user' | 'assistant';
    content: string;
};

/** The generated reply returned by `POST /sessions/{id}/sample`. */
export type ChatSampleResponse = {
    sessionId: string;
    threadId: string;
    content: string;
    reasoning?: string;
    model?: string;
    usage?: Record<string, unknown>;
};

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
 *   - absolute http/https URLs with a non-empty host (`http://h:5181/v1/harness`)
 *   - same-origin absolute paths (`/v1/harness`, or `/` normalized to '')
 * Rejected: other schemes, missing hosts, protocol-relative `//host`, query or
 * hash fragments, and blank input. The result never ends in '/': request
 * builders append `/sessions…` themselves.
 */
export const normalizeChatApiRoot = (raw: string): string | null => {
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

/** The `?chatApiRoot=` override when it is valid, else null. */
export const resolveChatApiRootOverride = (search?: string): string | null => {
    const source = search ?? (typeof window === 'undefined' ? '' : window.location.search);
    const raw = new URLSearchParams(source).get(CHAT_API_ROOT_PARAM);
    return raw === null ? null : normalizeChatApiRoot(raw);
};

/**
 * The remembered root, or null when absent/invalid/unreadable. A stored empty
 * string is a real value: it means "same origin" (the user saved `/`).
 */
export const readStoredChatApiRoot = (): string | null => {
    const storage = chatStorage();
    if (storage === null) return null;
    let raw: string | null;
    try {
        raw = storage.getItem(CHAT_API_ROOT_STORAGE_KEY);
    } catch {
        // Storage can exist but refuse reads (Safari private mode / disabled).
        return null;
    }
    if (raw === null) return null;
    if (raw === '') return '';
    return normalizeChatApiRoot(raw);
};

/** Persistence outcome: the usable root plus whether the browser remembered it. */
export type ChatApiRootSaveResult = {
    root: string;
    stored: boolean;
};

/**
 * Persist one root. Returns null when the input is invalid (nothing is
 * written). `stored` distinguishes a real write from the same-origin sentinel
 * `''` (which is legal and stored as an empty string) and from a denied/quota
 * failure: the dialog still uses the root in memory, but must not claim it was
 * saved when the storage write did not happen.
 */
export const persistChatApiRoot = (root: string): ChatApiRootSaveResult | null => {
    // '' is the internal same-origin sentinel; normalize() rejects blank RAW
    // input, so the sentinel is handled before that guard.
    const normalized = root === '' ? '' : normalizeChatApiRoot(root);
    if (normalized === null) return null;
    const storage = chatStorage();
    if (storage === null) return { root: normalized, stored: false };
    try {
        storage.setItem(CHAT_API_ROOT_STORAGE_KEY, normalized);
        return { root: normalized, stored: true };
    } catch {
        // Quota/denied storage — the in-memory selection in the dialog is the
        // fallback, and the next open uses the preset/override again.
        return { root: normalized, stored: false };
    }
};

/** The host-aware preset (localhost pages stay on loopback). */
export const defaultChatApiRoot = (hostname?: string): string => {
    const host = hostname ?? (typeof window === 'undefined' ? '' : window.location.hostname);
    return host === 'localhost' ? CHAT_LOCALHOST_API_ROOT : CHAT_LAN_API_ROOT;
};

/** The root the dialog starts with: override → remembered → preset. */
export const resolveChatApiRoot = (hostname?: string, search?: string): string =>
    resolveChatApiRootOverride(search) ?? readStoredChatApiRoot() ?? defaultChatApiRoot(hostname);

// ── URL builders ─────────────────────────────────────────────────────────────

/**
 * Normalize the root for URL building; throws on an unusable root.
 *
 * The same-origin sentinel `''` is accepted here even though blank RAW input is
 * rejected by `normalizeChatApiRoot`: appending `/sessions…` to `''` produces
 * the correct same-origin URL, which is exactly what a stored/applied `/` means.
 */
const chatApiBase = (apiRoot: string): string => {
    if (apiRoot === '') return '';
    const normalized = normalizeChatApiRoot(apiRoot);
    if (normalized === null) throw new Error('The chat API root is not a valid http(s) URL or same-origin path.');
    return normalized;
};

/** Append an opaque paging cursor to an already-built list URL. */
const withChatCursor = (url: string, cursor: string | null): string =>
    cursor === null ? url : `${url}&cursor=${encodeURIComponent(cursor)}`;

/** `GET {root}/sessions?harness=chat&limit=100[&cursor=…]`. */
export const chatSessionsUrl = (apiRoot: string, cursor: string | null = null): string =>
    withChatCursor(`${chatApiBase(apiRoot)}/sessions?harness=chat&limit=${CHAT_PAGE_LIMIT}`, cursor);

/** `GET {root}/sessions/{id}/threads?limit=100[&cursor=…]`. */
export const chatThreadsUrl = (
    apiRoot: string,
    sessionId: string,
    cursor: string | null = null
): string =>
    withChatCursor(
        `${chatApiBase(apiRoot)}/sessions/${encodeURIComponent(sessionId)}/threads?limit=${CHAT_PAGE_LIMIT}`,
        cursor
    );

/** `GET {root}/sessions/{id}/definition`. */
export const chatSessionDefinitionUrl = (apiRoot: string, sessionId: string): string =>
    `${chatApiBase(apiRoot)}/sessions/${encodeURIComponent(sessionId)}/definition`;

/** `POST {root}/sessions/{id}/sample`. */
export const chatSampleUrl = (apiRoot: string, sessionId: string): string =>
    `${chatApiBase(apiRoot)}/sessions/${encodeURIComponent(sessionId)}/sample`;

// ── Wire parsing ─────────────────────────────────────────────────────────────

/** Skip malformed rows rather than failing the whole list on one bad record. */
const parseChatSessionSummary = (value: unknown): ChatSessionSummary | null => {
    if (!isObject(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id.length === 0) return null;

    const session: ChatSessionSummary = { id: record.id };
    if (typeof record.title === 'string') session.title = record.title;
    if (typeof record.harness === 'string') session.harness = record.harness;
    if (typeof record.status === 'string') session.status = record.status;
    if (typeof record.model === 'string') session.model = record.model;
    if (isNumber(record.created_at)) session.created_at = record.created_at;
    if (isNumber(record.updated_at)) session.updated_at = record.updated_at;
    if (isNumber(record.turn_count)) session.turn_count = record.turn_count;
    if (isNumber(record.thread_count)) session.thread_count = record.thread_count;
    return session;
};

/** Same rule as sessions: one malformed thread row never fails the roster. */
const parseChatThreadSummary = (value: unknown): ChatThreadSummary | null => {
    if (!isObject(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id.length === 0) return null;

    const thread: ChatThreadSummary = { id: record.id };
    if (typeof record.agent === 'string') thread.agent = record.agent;
    if (record.origin === 'agent' || record.origin === 'host') thread.origin = record.origin;
    if (
        record.status === 'idle' ||
        record.status === 'running' ||
        record.status === 'paused' ||
        record.status === 'stopped'
    ) {
        thread.status = record.status;
    }
    if (isNumber(record.sequence)) thread.sequence = record.sequence;
    if (typeof record.label === 'string') thread.label = record.label;
    if (isNumber(record.message_count)) thread.message_count = record.message_count;
    if (isNumber(record.chars)) thread.chars = record.chars;
    if (typeof record.has_transcript === 'boolean') thread.has_transcript = record.has_transcript;
    if (record.transcript_state === 'ok' || record.transcript_state === 'unreadable') {
        thread.transcript_state = record.transcript_state;
    }
    if (typeof record.transcript_error === 'string') thread.transcript_error = record.transcript_error;
    return thread;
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

// ── HTTP helpers ─────────────────────────────────────────────────────────────

/**
 * Read the harness error envelope (`{ error: { message } }`, also tolerating a
 * bare `{ error: string }` / `{ message: string }`). The status-based fallback
 * keeps malformed bodies from hiding the HTTP outcome.
 */
const chatResponseError = async (response: Response, action: string): Promise<Error> => {
    let message = `${action} (HTTP ${response.status})`;
    try {
        const data = await response.json();
        if (isObject(data)) {
            const record = data as Record<string, unknown>;
            const error = record.error;
            if (typeof error === 'string' && error.length > 0) {
                message = error;
            } else if (isObject(error) && typeof error.message === 'string' && error.message.length > 0) {
                message = error.message;
            } else if (typeof record.message === 'string' && record.message.length > 0) {
                message = record.message;
            }
        }
    } catch {
        // Non-JSON error body — the status fallback stands.
    }
    return new Error(message);
};

/** Fetch and decode one JSON response, mapping transport/contract errors. */
const chatRequestJson = async (
    url: string,
    init: RequestInit,
    options: ChatRequestOptions | undefined,
    action: string
): Promise<unknown> => {
    const fetchImpl = options?.fetchImpl ?? fetch;
    const response = await fetchImpl(url, { ...init, signal: options?.signal });
    if (!response.ok) throw await chatResponseError(response, action);
    try {
        return await response.json();
    } catch {
        throw new Error(`${action}: the chat API returned a non-JSON response.`);
    }
};

/**
 * Follow every `next_cursor` page for one collection. Repeating cursors stop
 * the walk (the rows already read are usable) and duplicate ids are dropped, so
 * a buggy pager cannot loop forever or duplicate the dropdown.
 */
const fetchChatPages = async <T extends { id: string }>(
    buildUrl: (cursor: string | null) => string,
    options: ChatRequestOptions | undefined,
    action: string,
    label: string,
    parse: (row: unknown) => T | null
): Promise<T[]> => {
    const collected: T[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;

    for (let page = 0; page < CHAT_MAX_PAGES; page += 1) {
        const decoded = await chatRequestJson(buildUrl(cursor), { method: 'GET' }, options, action);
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

/** Sort sessions most-recently-updated first; id breaks ties deterministically. */
export const sortChatSessions = (sessions: ChatSessionSummary[]): ChatSessionSummary[] =>
    [...sessions].sort((a, b) => {
        const aUpdated = a.updated_at ?? a.created_at ?? 0;
        const bUpdated = b.updated_at ?? b.created_at ?? 0;
        if (aUpdated !== bUpdated) return bUpdated - aUpdated;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

/** Display label for one session row: its title, else the stable id. */
export const chatSessionLabel = (session: ChatSessionSummary): string => {
    const title = session.title?.trim();
    return title && title.length > 0 ? title : session.id;
};

/** Display label for one thread row: its stable agent-prefixed label, else id. */
export const chatThreadLabel = (thread: ChatThreadSummary): string => {
    const label = thread.label?.trim();
    return label && label.length > 0 ? label : thread.id;
};

/** Load the chat sessions, paging safely, ordered for the dropdown. */
export const fetchChatSessions = async (
    apiRoot: string,
    options?: ChatRequestOptions
): Promise<ChatSessionSummary[]> => {
    const sessions = await fetchChatPages(
        (cursor) => chatSessionsUrl(apiRoot, cursor),
        options,
        'Failed to load chat conversations',
        'conversations',
        parseChatSessionSummary
    );
    return sortChatSessions(sessions);
};

/**
 * Choose the best readable HOST conversation to sample into.
 *
 * Eligibility: any HOST row whose stored transcript is readable (a row without
 * `transcript_state` is readable). The implicit `agent` row is never chosen
 * here — it is the definition fallback's job in `resolveChatThread`.
 *
 * Ranking is deterministic:
 *   0. idle/running rows before paused/stopped (a live conversation is the
 *      most representative target, but the no-write sample route can still
 *      read a stopped/paused transcript, so those rows are NOT discarded),
 *   1. a thread that already has recorded messages before an empty one,
 *   2. newest `sequence`, then id.
 * Rows with an unreadable transcript answer null; `resolveChatThread` reports
 * that state honestly instead of calling it a missing live thread.
 */
export const selectChatThread = (
    threads: ChatThreadSummary[]
): ChatThreadSummary | null => {
    const readableHosts = threads.filter(
        (thread) => thread.origin !== 'agent' && thread.transcript_state !== 'unreadable'
    );
    if (readableHosts.length === 0) return null;

    // Live rows outrank paused/stopped ones regardless of message counts.
    const statusRank = (thread: ChatThreadSummary): number =>
        thread.status === 'idle' || thread.status === 'running' ? 0 : 1;
    const messageRank = (thread: ChatThreadSummary): number =>
        (thread.message_count ?? 0) > 0 ? 0 : 1;

    return readableHosts.sort((a, b) => {
        const statusDelta = statusRank(a) - statusRank(b);
        if (statusDelta !== 0) return statusDelta;
        const messageDelta = messageRank(a) - messageRank(b);
        if (messageDelta !== 0) return messageDelta;
        const sequenceDelta = (b.sequence ?? 0) - (a.sequence ?? 0);
        if (sequenceDelta !== 0) return sequenceDelta;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })[0];
};

/** Load every thread row for one session, paging safely. */
export const fetchChatThreads = async (
    apiRoot: string,
    sessionId: string,
    options?: ChatRequestOptions
): Promise<ChatThreadSummary[]> =>
    fetchChatPages(
        (cursor) => chatThreadsUrl(apiRoot, sessionId, cursor),
        options,
        'Failed to load chat threads',
        'threads',
        parseChatThreadSummary
    );

/**
 * Decode `GET /sessions/{id}/definition`. Only the frozen routing `entry` is
 * needed; the rest of the definition resource is intentionally ignored.
 */
export const parseChatSessionDefinition = (value: unknown): ChatSessionDefinition => {
    if (!isObject(value)) {
        throw new Error('The chat API returned an invalid session definition response.');
    }
    const definition = (value as Record<string, unknown>).definition;
    if (!isObject(definition)) {
        throw new Error('The chat API returned an invalid session definition response.');
    }
    const entry = (definition as Record<string, unknown>).entry;
    if (typeof entry !== 'string' || entry.trim().length === 0) {
        throw new Error('The chat API returned an invalid session definition response.');
    }
    return { entry };
};

/** `GET {root}/sessions/{id}/definition` — the entry fallback's data source. */
export const fetchChatSessionDefinition = async (
    apiRoot: string,
    sessionId: string,
    options?: ChatRequestOptions
): Promise<ChatSessionDefinition> =>
    parseChatSessionDefinition(
        await chatRequestJson(
            chatSessionDefinitionUrl(apiRoot, sessionId),
            { method: 'GET' },
            options,
            'Failed to load the chat session definition'
        )
    );

/** One implicit conversation derived from the session's frozen `entry` agent. */
const entryThreadOf = (entry: string): ChatThreadSummary => ({
    id: `${CHAT_THREAD_AGENT_PREFIX}${entry}`,
    origin: 'agent',
    agent: entry,
    status: 'idle',
    transcript_state: 'ok'
});

/**
 * Resolve the conversation thread to sample into.
 *
 * 1. Prefer the best readable HOST row (`selectChatThread`: live first, then
 *    readable paused/stopped).
 * 2. A host roster with ANY unreadable row is a hard stop. The selected chat
 *    has real host history that cannot be read; falling back to the implicit
 *    `agent:<entry>` conversation would silently sample the wrong history. The
 *    thrown message names the row's provided `transcript_error`/state, and the
 *    definition is never fetched (V4 proved the old code bypassed it).
 * 3. Only a genuinely empty HOST roster (fresh/entry-only/seeded chat) may read
 *    the session definition and sample `agent:<entry>`. `GET /threads` is
 *    host-only, so this is the only way such a session can generate.
 * 4. Never fall back to a fabricated agent name: the entry comes from the
 *    frozen definition or the call fails with the real error.
 *
 * Aborts propagate untouched so callers can ignore cancelled lookups.
 */
export const resolveChatThread = async (
    apiRoot: string,
    sessionId: string,
    options?: ChatRequestOptions
): Promise<ChatThreadSummary> => {
    const threads = await fetchChatThreads(apiRoot, sessionId, options);
    const thread = selectChatThread(threads);
    if (thread !== null) return thread;

    // Unreadable host rows are checked BEFORE the definition lookup so even a
    // successful definition response cannot become a bypass. Readable
    // stopped/paused rows still win above; agent-only and empty rosters reach
    // the sanctioned fallback below.
    const unreadable = threads.filter(
        (row) => row.origin !== 'agent' && row.transcript_state === 'unreadable'
    );
    if (unreadable.length > 0) {
        // Name the real blocker: the per-row transcript error when the server
        // provided one, else the state itself. No definition request is made.
        const reason = unreadable[0].transcript_error?.trim();
        throw new Error(
            `This conversation has host threads with unreadable transcripts` +
                `${reason && reason.length > 0 ? ` (${reason})` : ' (transcript state: unreadable)'}; ` +
                `no readable host conversation is available to sample.`
        );
    }

    // Definition lookup is the sanctioned fallback for entry-only sessions.
    const definition = await fetchChatSessionDefinition(apiRoot, sessionId, options);
    return entryThreadOf(definition.entry);
};

// ── Generation ───────────────────────────────────────────────────────────────

/**
 * Decode the sample response. Only `message.content` is required; reasoning,
 * model and usage are optional metadata the server may omit.
 */
export const parseChatSampleResponse = (
    value: unknown,
    sessionId: string,
    threadId: string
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
        // Fall back to what the caller asked for when the server omits its echo.
        sessionId:
            typeof record.session_id === 'string' && record.session_id.length > 0
                ? record.session_id
                : sessionId,
        threadId:
            typeof record.thread_id === 'string' && record.thread_id.length > 0
                ? record.thread_id
                : threadId,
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
 * Ask the harness for the next reply. The client-supplied message array is the
 * WHOLE input: no field value rides alongside it, which is why the dialog seeds
 * `messages` with the field text and lets the user edit the array.
 */
export const sampleChatResponse = async (
    apiRoot: string,
    sessionId: string,
    threadId: string,
    messages: ChatMessageInput[],
    options?: ChatRequestOptions
): Promise<ChatSampleResponse> => {
    // Copy only the contract fields so local editor state (ids, keys) can never
    // leak into the request body.
    const body = {
        thread_id: threadId,
        messages: messages.map((message) => ({ role: message.role, content: message.content }))
    };

    const decoded = await chatRequestJson(
        chatSampleUrl(apiRoot, sessionId),
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        },
        options,
        'Failed to generate a chat response'
    );

    return parseChatSampleResponse(decoded, sessionId, threadId);
};
