// Per-chatbox chat history client for the Comfy Dashboard text-generation
// dialog and the front field's revision selector.
//
// WHY THIS FILE EXISTS: the generate dialog's message array used to live only
// in component state, so closing and reopening the dialog reset the chat to the
// current widget value. The dashboard now persists the FULL message array per
// chatbox on the Comfy service, keyed by workflow id + chatbox key. This module
// is the single browser-facing surface for those two routes; the server side
// lives in packages/typecrate/comfy (owned separately).
//
// CONTRACT (fixed — do not change one side alone):
//   GET  {baseUrl}/workflows/{workflowId}/chat/{chatboxKey}
//        200 → { chatboxKey, messages: [{role:'assistant'|'user',content}], updatedDate: string|null }
//        unknown workflow → 404; no saved history → 200 with messages: [], updatedDate: null
//   PUT  {baseUrl}/workflows/{workflowId}/chat/{chatboxKey}
//        body { messages }  // 0..200 entries, content ≤ 100_000 chars
//        200 → same shape as GET (updatedDate set)
//        400 invalid body/key; 404 unknown workflow
//
// `baseUrl` is the resolved Comfy dashboard root (…/v1/comfy) from config.ts;
// workflowId and chatboxKey are encoded as single path segments because a
// chatbox key is "<nodeId>:<widgetIndex>" — the colon must not split the path.
//
// Cross-references:
//   - config.ts               — resolveBaseUrl (?baseUrl= override + host preset)
//   - comfy.ts                — the fetch/error-envelope conventions mirrored here
//   - GenerateTextDialog.tsx  — loads on open, debounced PUT after edits
//   - WidgetValueEditor.tsx   — revision selector (assistant messages only)

/** One persisted chat message; the same shape the chat-assistant dialog uses. */
export type ChatHistoryMessage = {
    role: 'assistant' | 'user';
    content: string;
};

/** Decoded GET/PUT envelope for one chatbox. */
export type ChatHistory = {
    chatboxKey: string;
    messages: ChatHistoryMessage[];
    updatedDate: string | null;
};

/** Injectable signal so dialog unmount/replacement can cancel a pending read. */
export type ChatHistoryRequestOptions = {
    signal?: AbortSignal;
};

/**
 * Route builder for one chatbox. `encodeURIComponent` keeps the "nodeId:index"
 * key inside a single path segment (a raw colon would otherwise still be legal,
 * but encoding pins the contract for tests and server routers alike).
 */
export const chatHistoryUrl = (baseUrl: string, workflowId: string, chatboxKey: string): string =>
    `${baseUrl}/workflows/${encodeURIComponent(workflowId)}/chat/${encodeURIComponent(chatboxKey)}`;

/**
 * Pull a human error out of the response envelope. The contract only fixes the
 * status codes; the server may answer `{error: 'text'}` or
 * `{error: {message}}`, so both shapes are accepted and the fallback names the
 * operation that failed.
 */
const errorMessage = (data: unknown, fallback: string): string => {
    if (typeof data !== 'object' || data === null) return fallback;
    const error = (data as { error?: unknown }).error;
    if (typeof error === 'string' && error.length > 0) return error;
    if (typeof error === 'object' && error !== null) {
        const message = (error as { message?: unknown }).message;
        if (typeof message === 'string' && message.length > 0) return message;
    }
    return fallback;
};

/**
 * Sanitize one wire message. Only the two declared roles and string content are
 * kept; an unknown role would otherwise flow into the dialog's toggle and the
 * sample request. Malformed entries are dropped rather than failing the whole
 * read — a history glitch must never block generation.
 */
const parseMessages = (value: unknown): ChatHistoryMessage[] => {
    if (!Array.isArray(value)) return [];
    const messages: ChatHistoryMessage[] = [];
    for (const entry of value) {
        if (typeof entry !== 'object' || entry === null) continue;
        const role = (entry as { role?: unknown }).role;
        const content = (entry as { content?: unknown }).content;
        if ((role === 'assistant' || role === 'user') && typeof content === 'string') {
            messages.push({ role, content });
        }
    }
    return messages;
};

/** Decode one GET/PUT envelope, tolerating omitted/blank fields. */
export const parseChatHistory = (value: unknown): ChatHistory => {
    if (typeof value !== 'object' || value === null) {
        return { chatboxKey: '', messages: [], updatedDate: null };
    }
    const record = value as { chatboxKey?: unknown; messages?: unknown; updatedDate?: unknown };
    return {
        chatboxKey: typeof record.chatboxKey === 'string' ? record.chatboxKey : '',
        messages: parseMessages(record.messages),
        updatedDate: typeof record.updatedDate === 'string' ? record.updatedDate : null
    };
};

/**
 * Read one chatbox's persisted history. Unknown workflow (404) and malformed
 * bodies surface as Errors; "no saved history" is a successful 200 with an
 * empty array, so callers seed their own default in that case.
 */
export async function fetchChatHistory(
    baseUrl: string,
    workflowId: string,
    chatboxKey: string,
    options: ChatHistoryRequestOptions = {}
): Promise<ChatHistory> {
    const response = await fetch(chatHistoryUrl(baseUrl, workflowId, chatboxKey), {
        signal: options.signal
    });
    if (!response.ok) {
        let message = `Failed to fetch chat history (HTTP ${response.status})`;
        try {
            message = errorMessage(await response.json(), message);
        } catch {
            // A non-JSON error body keeps the status-code message.
        }
        throw new Error(message);
    }
    return parseChatHistory(await response.json());
}

/**
 * Persist the full message array for one chatbox. The server replaces the
 * stored array (0..200 entries), so callers always send the complete queue.
 */
export async function saveChatHistory(
    baseUrl: string,
    workflowId: string,
    chatboxKey: string,
    messages: readonly ChatHistoryMessage[],
    options: ChatHistoryRequestOptions = {}
): Promise<ChatHistory> {
    const response = await fetch(chatHistoryUrl(baseUrl, workflowId, chatboxKey), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages }),
        signal: options.signal
    });
    if (!response.ok) {
        let message = `Failed to save chat history (HTTP ${response.status})`;
        try {
            message = errorMessage(await response.json(), message);
        } catch {
            // A non-JSON error body keeps the status-code message.
        }
        throw new Error(message);
    }
    return parseChatHistory(await response.json());
}
