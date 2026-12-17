// GenerateTextDialog tests.
//
// The harness renders the REAL dialog with a routed fetch mock (no network) and
// pins the accepted UX contract:
//   - the field value is copied into the FIRST of TWO seeded assistant blocks
//     (the second is empty for the user to type),
//   - the fixed 5182 chat-assistant root is preset and collapsed behind the
//     "Server & model" toggle, GET /health verifies the server identity before
//     conversations/models, and the root commits on blur/Enter (no Apply
//     button) after normalization/persistence, reloading in the same dialog;
//     generic-harness and reserved-5181 roots are refused with actionable copy,
//   - Conversation search filters title/id with an accessible combobox and
//     ArrowUp/ArrowDown/Enter/Escape handling; its heading surfaces the
//     effective model as `Conversations (#model)`,
//   - Model lives before Conversation inside the same collapsed panel, is the
//     same combobox pattern as Conversation (no datalist), and takes effect the
//     moment a value is typed/picked (no "Use conversation model" button),
//   - Generate sends the whole queue and APPENDS the reply as a new assistant
//     block; each assistant block has a regenerate control inside the textarea's
//     bottom-right corner that sends only the blocks BEFORE it and replaces that
//     block in place; × sits under the role label on the left,
//   - every block has a top-right "→" choose control that writes exactly that
//     block's content and closes; there is no footer Accept button,
//   - message boxes reserve 3 visible lines and cap at 6,
//   - the per-chatbox history (workflowId + chatboxKey) is loaded on open,
//     restored verbatim, PUT debounced after edits and flushed+AWAITED before
//     choose/close (the parent then refetches revisions, incl. on plain close);
//     failed reads disable saving and never block generation,
//   - Close/backdrop/Escape never choose, and edits/in-flight answers from stale
//     inputs never land.

import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    CHAT_ASSISTANT_CONVERSATION_STORAGE_KEY,
    CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR,
    CHAT_ASSISTANT_LOCALHOST_ROOT,
    CHAT_ASSISTANT_MODEL_STORAGE_KEY,
    CHAT_ASSISTANT_ROOT_STORAGE_KEY,
    SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2,
    chatAssistantServerHint,
    persistChatAssistantConversation,
    persistChatAssistantModel,
    persistChatAssistantRoot
} from '../../../api';
import { CHAT_HISTORY_SAVE_DELAY_MS, GenerateTextDialog, type GenerateToFieldRequest } from './GenerateTextDialog';
import { resolveBaseUrl } from '../../../config';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// The Comfy dashboard root the dialog resolves for history calls in jsdom
// (loopback host → localhost preset, `?baseUrl=` override absent).
const HISTORY_BASE = resolveBaseUrl();

let container: HTMLDivElement;
let root: Root;
// Default footer-Generate spy: R10 makes Generate a HANDOFF to the field owner,
// so most tests assert the request here instead of an in-dialog append.
let handoffSpy: (request: GenerateToFieldRequest) => void;

beforeEach(() => {
    localStorage.clear();
    handoffSpy = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    localStorage.clear();
    // A test may pin a query root through history; restore the bare page URL.
    window.history.replaceState({}, '', '/');
});

// ── Helpers ──────────────────────────────────────────────────────────────────

const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
    });

const page = (items: unknown[], nextCursor: string | null = null): Response =>
    jsonResponse({ items, limit: 100, next_cursor: nextCursor, observed_at: 1, revision: 1 });

const modelCatalog = (models: string[], defaultModel?: string): Response =>
    jsonResponse({
        models,
        ...(defaultModel === undefined ? {} : { default_model: defaultModel }),
        observed_at: 1
    });

// The identity probe every applied root now answers before conversations and
// models. `port` may be any listener port (5182 is the fixed default, not a
// requirement for custom/ephemeral deployments).
const healthResponse = (port = 5182): Response =>
    jsonResponse({
        ok: true,
        service: 'noobscript-chat-assistant',
        api_version: 'v1',
        api_root: '/v1/chat-assistant',
        port,
        epoch: 'test-epoch'
    });

// ── SSE helpers (R9/R10) ─────────────────────────────────────────────────────
// The streaming sample route replies with `data: <json>\n\n` frames. A complete
// test response is a ReadableStream that closes after the chunks; a CONTROLLED
// stream lets a test feed one delta at a time and assert the live block content.

/** One `data:` frame line; a raw string is passed through verbatim (comments). */
const sseFrame = (value: unknown): string =>
    typeof value === 'string' ? value : `data: ${JSON.stringify(value)}\n\n`;

/** A complete SSE response ending after the given chunks. */
const sseResponse = (...chunks: string[]): Response => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
        }
    });
    return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
    });
};

/** A live SSE response fed frame by frame by the test. */
const openSseStream = () => {
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const response = new Response(
        new ReadableStream<Uint8Array>({
            start(controller) {
                streamController = controller;
            }
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    );
    return {
        response,
        send(value: unknown) {
            streamController!.enqueue(encoder.encode(sseFrame(value)));
        },
        close() {
            streamController!.close();
        },
        error(reason: unknown) {
            streamController!.error(reason);
        }
    };
};

// ── Fetch routing ────────────────────────────────────────────────────────────

type FetchHandler = (url: string, init: RequestInit) => Response | Promise<Response>;

/**
 * Route the dialog's calls by URL: health identity, conversations, models,
 * sample, and the per-chatbox history GET/PUT. Health defaults to a valid
 * chat-assistant identity and conversations/models default to a small
 * deterministic fixture; a test that never generates can omit the sample
 * handler entirely and any unexpected request throws immediately. There is no
 * /threads, /definition, /sessions or /v1/harness route: those requests are
 * contract violations and fail the test loudly.
 */
const stubChatFetch = (handlers: {
    health?: FetchHandler;
    conversations?: FetchHandler;
    models?: FetchHandler;
    sample?: FetchHandler;
    /** Chat-history GET/PUT; a dialog rendered without workflowId must not call it. */
    history?: FetchHandler;
}) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const request = init ?? {};
        if (url.endsWith('/health')) {
            return handlers.health ? handlers.health(url, request) : healthResponse();
        }
        if (url.endsWith('/models')) {
            return handlers.models ? handlers.models(url, request) : modelCatalog([]);
        }
        if (url.endsWith('/sample/stream')) {
            if (!handlers.sample) throw new Error(`unexpected sample fetch: ${url}`);
            return handlers.sample(url, request);
        }
        if (url.includes('/conversations?')) {
            return handlers.conversations ? handlers.conversations(url, request) : page([]);
        }
        if (url.includes('/chat/')) {
            if (!handlers.history) throw new Error(`unexpected chat history fetch: ${url}`);
            return handlers.history(url, request);
        }
        throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
};

/** Flush the effect-driven fetch chain and the state updates it causes. */
const flush = async () => {
    await act(async () => {
        for (let index = 0; index < 10; index += 1) await Promise.resolve();
    });
};

const renderDialog = async (
    overrides: {
        initialValue?: string;
        onAccept?: (content: string) => void;
        onClose?: () => void;
        onGenerateToField?: (request: GenerateToFieldRequest) => void;
        workflowId?: string;
        chatboxKey?: string;
        historyBaseUrl?: string;
    } = {}
) => {
    const onAccept = overrides.onAccept ?? vi.fn();
    const onClose = overrides.onClose ?? vi.fn();
    const onGenerateToField = overrides.onGenerateToField ?? handoffSpy;
    act(() =>
        root.render(
            <GenerateTextDialog
                initialValue={overrides.initialValue ?? 'field text'}
                onAccept={onAccept}
                onClose={onClose}
                onGenerateToField={onGenerateToField}
                workflowId={overrides.workflowId}
                chatboxKey={overrides.chatboxKey}
                historyBaseUrl={overrides.historyBaseUrl}
            />
        )
    );
    await flush();
    return { onAccept, onClose, onGenerateToField };
};

/** Unmount the dialog so the next renderDialog is a real fresh open. */
const unmountDialog = () => {
    act(() => root.render(null));
};

/** One saved-history envelope (updatedDate is present only after a PUT). */
const historyResponse = (
    chatboxKey: string,
    messages: Array<{ role: 'assistant' | 'user'; content: string }>,
    updatedDate: string | null = null
): Response => jsonResponse({ chatboxKey, messages, updatedDate });

/** PUT /chat/… bodies, decoded in call order. */
const historyPuts = (fetchMock: ReturnType<typeof stubChatFetch>) =>
    fetchMock.mock.calls
        .filter((call) => String(call[0]).includes('/chat/') && (call[1] as RequestInit | undefined)?.method === 'PUT')
        .map(
            (call) =>
                JSON.parse(String((call[1] as RequestInit).body)) as {
                    messages: Array<{ role: string; content: string }>;
                }
        );

const byTestId = <T extends Element = HTMLElement>(testId: string): T | null =>
    container.querySelector<T>(`[data-testid="${testId}"]`);

const click = (element: Element | null) => {
    expect(element).not.toBeNull();
    act(() => element!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
};

const setInput = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(prototype.prototype, 'value')!.set!;
    setter.call(element, value);
    act(() => element.dispatchEvent(new Event('input', { bubbles: true })));
};

const pressKey = (element: Element, key: string) => {
    act(() => element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
};

/** Expand the collapsed "Server & model" panel (idempotent). */
const openAdvanced = async () => {
    if (byTestId('generate-text-advanced-body') !== null) return;
    click(byTestId('generate-text-advanced-toggle'));
    await flush();
};

/** Change the API root and commit it with Enter (the no-Apply contract). */
const applyRoot = async (value: string) => {
    await openAdvanced();
    const input = byTestId<HTMLInputElement>('generate-text-api-root')!;
    setInput(input, value);
    pressKey(input, 'Enter');
    await flush();
};

/** Change the API root and commit it by leaving the field. */
const blurRoot = async (value: string) => {
    await openAdvanced();
    const input = byTestId<HTMLInputElement>('generate-text-api-root')!;
    act(() => input.focus());
    setInput(input, value);
    act(() => input.blur());
    await flush();
};

/** Pick a model-list option by its visible label. */
const chooseModelByLabel = async (label: string) => {
    await openAdvanced();
    const input = byTestId<HTMLInputElement>('generate-text-model-input')!;
    act(() => input.focus());
    const option = [...container.querySelectorAll<HTMLElement>('[data-testid^="generate-text-model-option-"]')].find(
        (element) => element.textContent === label
    );
    expect(option).not.toBeUndefined();
    act(() => option!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    click(option!);
    await flush();
};

const modelLabels = () =>
    [...container.querySelectorAll<HTMLElement>('[data-testid^="generate-text-model-option-"]')].map(
        (element) => element.textContent
    );

const focusSearch = () => {
    const search = byTestId<HTMLInputElement>('generate-text-session-search')!;
    act(() => search.focus());
    return search;
};

/** Select a visible conversation and let the (now synchronous) state settle. */
const selectConversation = async (index = 0) => {
    const search = focusSearch();
    // A click re-opens the list even when the field already had focus.
    click(search);
    const option = byTestId(`generate-text-session-option-${index}`);
    expect(option).not.toBeNull();
    act(() => option!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    click(option);
    await flush();
};

const sampleBodies = (
    fetchMock: ReturnType<typeof stubChatFetch>
): Array<{ messages: Array<{ role: string; content: string }>; model?: string }> =>
    fetchMock.mock.calls
        .filter((call) => String(call[0]).includes('/sample/stream'))
        .map((call) => JSON.parse(String((call[1] as RequestInit).body)));

const sampleBody = (fetchMock: ReturnType<typeof stubChatFetch>) => {
    const bodies = sampleBodies(fetchMock);
    return bodies[bodies.length - 1]!;
};

/** Every Generate handoff this dialog issued, in order (default spy). */
const handoffs = (): GenerateToFieldRequest[] =>
    (
        handoffSpy as unknown as { mock: { calls: Array<[GenerateToFieldRequest]> } }
    ).mock.calls.map((call) => call[0]);

const lastHandoff = (): GenerateToFieldRequest => {
    const requests = handoffs();
    return requests[requests.length - 1]!;
};

const urls = (fetchMock: ReturnType<typeof stubChatFetch>) => fetchMock.mock.calls.map((call) => String(call[0]));

const sampleCalls = (fetchMock: ReturnType<typeof stubChatFetch>) =>
    fetchMock.mock.calls.filter((call) => String(call[0]).includes('/sample/stream'));

const contentValues = () =>
    [...container.querySelectorAll<HTMLTextAreaElement>('[data-testid^="generate-text-content-"]')].map(
        (element) => element.value
    );

const roleValues = () =>
    [...container.querySelectorAll<HTMLElement>('[data-testid^="generate-text-role-"]')].map((element) =>
        element.getAttribute('data-role')
    );

// ── Initial state / API root ────────────────────────────────────────────────

describe('GenerateTextDialog initial state', () => {
    it('seeds two assistant blocks and collapses the rare server configuration', async () => {
        const fetchMock = stubChatFetch({ conversations: () => page([]) });
        const { onAccept, onClose } = await renderDialog({ initialValue: 'copied field value' });

        const dialog = container.querySelector('[role="dialog"]');
        expect(dialog).not.toBeNull();
        expect(dialog!.getAttribute('aria-modal')).toBe('true');

        // Root preset for a localhost page, already listed once on open, with
        // the model catalog fetched from the same chat-assistant root.
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
        expect(urls(fetchMock).some((url) => /\/v1\/harness|\/sessions|\/threads|\/definition/.test(url))).toBe(false);
        expect(urls(fetchMock).some((url) => url.includes('comfy.erosire.com'))).toBe(false);
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            'No chat conversations found on this API root.'
        );

        // The API root and model picker are collapsed; their controls are not
        // rendered until the "Server & model" toggle opens.
        expect(byTestId('generate-text-advanced-toggle')!.getAttribute('aria-expanded')).toBe('false');
        expect(byTestId('generate-text-advanced-body')).toBeNull();
        expect(byTestId('generate-text-api-root')).toBeNull();
        expect(byTestId('generate-text-model-input')).toBeNull();
        // No Apply and no "Use conversation model": both are immediate now.
        expect(byTestId('generate-text-apply-root')).toBeNull();
        expect(byTestId('generate-text-model-reset')).toBeNull();

        // The conversation heading surfaces the effective model even while the
        // picker is collapsed.
        expect(byTestId('generate-text-conversations-title')!.textContent).toBe('Conversations (#server default)');

        await openAdvanced();
        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(CHAT_ASSISTANT_LOCALHOST_ROOT);
        expect(byTestId<HTMLInputElement>('generate-text-model-input')!.value).toBe('');
        expect(byTestId<HTMLInputElement>('generate-text-model-input')!.placeholder).toBe('Manual model id');
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'No model selected — the server default will be used.'
        );

        // Two assistant blocks: the first copies the field value, the second is
        // empty for whatever the user wants to type next. No chat history was
        // requested because this render carries no workflow identity.
        expect(roleValues()).toEqual(['assistant', 'assistant']);
        expect(contentValues()).toEqual(['copied field value', '']);
        expect(byTestId<HTMLButtonElement>('generate-text-role-0')!.textContent).toBe('Assistant');
        expect(byTestId<HTMLButtonElement>('generate-text-role-1')!.textContent).toBe('Assistant');
        expect(byTestId('generate-text-role-2')).toBeNull();
        expect(byTestId<HTMLTextAreaElement>('generate-text-content-0')!.getAttribute('aria-label')).toBe(
            'Assistant block 1 content'
        );
        expect(byTestId<HTMLTextAreaElement>('generate-text-content-1')!.placeholder).toBe(
            'Assistant block 2 content'
        );
        // The old "Messages" heading is gone.
        expect(container.textContent).not.toContain('Messages');
        // The add control is a right-aligned icon-only "+".
        expect(byTestId<HTMLButtonElement>('generate-text-add-message')!.textContent).toBe('+');

        // Every block has a top-right "→" choose control; the seeded nonblank
        // block is choosable, the empty one is disabled. There is no footer
        // Accept button.
        expect(byTestId<HTMLButtonElement>('generate-text-choose-0')!.disabled).toBe(false);
        expect(byTestId<HTMLButtonElement>('generate-text-choose-1')!.disabled).toBe(true);
        expect(byTestId('generate-text-accept')).toBeNull();
        // The footer still offers Generate (disabled until a conversation is
        // chosen).
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId('generate-text-cancel')).toBeNull();
        expect(byTestId('generate-text-stop')).toBeNull();
        expect(onAccept).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('uses the remembered root over the preset', async () => {
        persistChatAssistantRoot('http://remembered.example/v1/chat-assistant/');
        const fetchMock = stubChatFetch({ conversations: () => page([]) });

        await renderDialog();
        await openAdvanced();

        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(
            'http://remembered.example/v1/chat-assistant'
        );
        expect(urls(fetchMock)).toEqual([
            'http://remembered.example/v1/chat-assistant/health',
            'http://remembered.example/v1/chat-assistant/conversations?limit=100',
            'http://remembered.example/v1/chat-assistant/models'
        ]);
    });

    it('ignores a v2 inferred-DNS root and leaves it untouched', async () => {
        localStorage.setItem(
            SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2,
            'http://comfy.erosire.com:5182/v1/chat-assistant'
        );
        const fetchMock = stubChatFetch({ conversations: () => page([]) });

        await renderDialog();
        await openAdvanced();

        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(CHAT_ASSISTANT_LOCALHOST_ROOT);
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
        expect(localStorage.getItem(SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2)).toBe(
            'http://comfy.erosire.com:5182/v1/chat-assistant'
        );
    });

    it('ignores a v2 5181 root and leaves it untouched', async () => {
        localStorage.setItem(
            SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2,
            'http://192.168.50.109:5181/v1/chat-assistant'
        );
        const fetchMock = stubChatFetch({ conversations: () => page([]) });

        await renderDialog();
        await openAdvanced();

        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(CHAT_ASSISTANT_LOCALHOST_ROOT);
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
        expect(localStorage.getItem(SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2)).toBe(
            'http://192.168.50.109:5181/v1/chat-assistant'
        );
    });

    it('ignores the legacy generic-harness root key and uses the chat-assistant preset', async () => {
        localStorage.setItem('comfyDashboard:chatApiRoot', 'http://192.168.50.109:5181/v1/harness');
        const fetchMock = stubChatFetch({ conversations: () => page([]) });

        await renderDialog();
        await openAdvanced();

        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(CHAT_ASSISTANT_LOCALHOST_ROOT);
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
        // The old key is left untouched.
        expect(localStorage.getItem('comfyDashboard:chatApiRoot')).toBe('http://192.168.50.109:5181/v1/harness');
    });

    it('renders the actionable warning when a query root is the old generic harness', async () => {
        // Pin the versioned query parameter to an old harness value: the
        // dialog must name the configuration error instead of waiting for a
        // bare fetch/CORS failure, and it must not issue any request at all.
        window.history.replaceState({}, '', `/?chatAssistantRoot=${encodeURIComponent('/v1/harness')}`);
        const fetchMock = stubChatFetch({ conversations: () => page([]) });

        await renderDialog();

        expect(byTestId('generate-text-root-warning')!.textContent).toBe(
            'This root targets the generic harness (/v1/harness). The dashboard only uses ' +
                'the chat-assistant server: enter /v1/chat-assistant ' +
                '(port 5182, path /v1/chat-assistant).'
        );
        expect(urls(fetchMock)).toEqual([]);
    });

    it('renders the reserved-5181 correction for a query root and never fetches', async () => {
        window.history.replaceState(
            {},
            '',
            `/?chatAssistantRoot=${encodeURIComponent('http://h:5181/v1/chat-assistant')}`
        );
        const fetchMock = stubChatFetch({ conversations: () => page([]) });

        await renderDialog();

        expect(byTestId('generate-text-root-warning')!.textContent).toBe(
            'This root targets port 5181, which is reserved for the generic harness. The ' +
                'dashboard only uses the chat-assistant server on port 5182: enter ' +
                'http://h:5182/v1/chat-assistant (port 5182, path /v1/chat-assistant).'
        );
        expect(urls(fetchMock)).toEqual([]);
        expect(byTestId('generate-text-sessions-status')).toBeNull();
        await openAdvanced();
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'No model selected — the server default will be used.'
        );
    });
});

describe('GenerateTextDialog lifecycle', () => {
    it('loads conversations and models on the first open under StrictMode (replayed effects)', async () => {
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Strict chat', updated_at: 1 }]),
            models: () => modelCatalog(['strict-model'], 'strict-model')
        });

        act(() =>
            root.render(
                <React.StrictMode>
                    <GenerateTextDialog
                        initialValue="strict seed"
                        onAccept={() => undefined}
                        onClose={() => undefined}
                        onGenerateToField={() => undefined}
                    />
                </React.StrictMode>
            )
        );
        await flush();

        // The replayed setup must restore the mounted flag: the roster status
        // and options are rendered, not a stuck "Loading conversations…", and
        // the health replay must not leave an identity/loading error behind.
        expect(byTestId('generate-text-health-error')).toBeNull();
        expect(byTestId('generate-text-sessions-loading')).toBeNull();
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe('1 conversation loaded.');
        // The catalog's server default is surfaced in the conversation heading
        // even though the model picker is collapsed.
        expect(byTestId('generate-text-conversations-title')!.textContent).toBe('Conversations (#strict-model)');
        await openAdvanced();
        expect(byTestId('generate-text-model-status')!.textContent).toBe('Using server default model: strict-model');
        expect(byTestId('generate-text-health-loading')).toBeNull();
        focusSearch();
        expect([...container.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual([
            'Strict chat'
        ]);
        expect(byTestId<HTMLTextAreaElement>('generate-text-content-0')!.value).toBe('strict seed');
    });
});

describe('GenerateTextDialog API root apply', () => {
    it('commits on Enter without an Apply button, normalizes/persists and reloads immediately', async () => {
        const fetchMock = stubChatFetch({
            conversations: (url) =>
                url.startsWith('http://other.example')
                    ? page([{ id: 's-other', title: 'Other chat', updated_at: 1 }])
                    : page([{ id: 's-first', title: 'First chat', updated_at: 1 }])
        });
        await renderDialog();

        // The initial root listed its own conversation.
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe('1 conversation loaded.');

        await openAdvanced();
        const rootInput = byTestId<HTMLInputElement>('generate-text-api-root')!;
        expect(byTestId('generate-text-apply-root')).toBeNull();
        setInput(rootInput, 'http://other.example/v1/chat-assistant/');
        pressKey(rootInput, 'Enter');
        await flush();

        // Saved normalized (persisted under the NEW key), and the same dialog
        // listed the new root.
        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(
            'http://other.example/v1/chat-assistant'
        );
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe('http://other.example/v1/chat-assistant');
        expect(byTestId('generate-text-root-status')!.textContent).toBe('Chat-assistant API root saved.');
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe('1 conversation loaded.');

        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`,
            'http://other.example/v1/chat-assistant/health',
            'http://other.example/v1/chat-assistant/conversations?limit=100',
            'http://other.example/v1/chat-assistant/models'
        ]);

        // The loaded conversation is in the same dropdown.
        focusSearch();
        expect([...container.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual([
            'Other chat'
        ]);
    });

    it('commits a root change on blur too, and a no-edit blur does not re-list anything', async () => {
        const fetchMock = stubChatFetch({ conversations: () => page([]) });
        await renderDialog();
        const callsBefore = fetchMock.mock.calls.length;

        // Focusing and leaving without an edit is not a change: no request and
        // no "saved" claim.
        await openAdvanced();
        const rootInput = byTestId<HTMLInputElement>('generate-text-api-root')!;
        act(() => rootInput.focus());
        act(() => rootInput.blur());
        await flush();
        expect(fetchMock.mock.calls.length).toBe(callsBefore);
        expect(byTestId('generate-text-root-status')).toBeNull();

        await blurRoot('http://blur.example/v1/chat-assistant');
        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(
            'http://blur.example/v1/chat-assistant'
        );
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe('http://blur.example/v1/chat-assistant');
        expect(urls(fetchMock)).toContain('http://blur.example/v1/chat-assistant/conversations?limit=100');
    });

    it('refuses a generic harness root with the actionable chat-assistant replacement', async () => {
        const fetchMock = stubChatFetch({ conversations: () => page([]) });
        await renderDialog();
        const callsBefore = fetchMock.mock.calls.length;

        await applyRoot('http://h:5181/v1/harness');

        expect(byTestId('generate-text-root-error')!.textContent).toBe(
            'This root targets the generic harness (/v1/harness). The dashboard only uses ' +
                'the chat-assistant server: enter http://h:5182/v1/chat-assistant ' +
                '(port 5182, path /v1/chat-assistant).'
        );
        expect(fetchMock.mock.calls.length).toBe(callsBefore);
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBeNull();
    });

    it('refuses a chat-assistant root on the reserved generic 5181 port', async () => {
        const fetchMock = stubChatFetch({ conversations: () => page([]) });
        await renderDialog();
        const callsBefore = fetchMock.mock.calls.length;

        await applyRoot('http://h:5181/v1/chat-assistant');

        expect(byTestId('generate-text-root-error')!.textContent).toBe(
            'This root targets port 5181, which is reserved for the generic harness. The ' +
                'dashboard only uses the chat-assistant server on port 5182: enter ' +
                'http://h:5182/v1/chat-assistant (port 5182, path /v1/chat-assistant).'
        );
        expect(fetchMock.mock.calls.length).toBe(callsBefore);
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBeNull();
    });

    it('accepts a custom non-5181 port after the health identity check', async () => {
        const fetchMock = stubChatFetch({
            health: () => healthResponse(6001),
            conversations: () => page([{ id: 's-custom', title: 'Custom chat', updated_at: 1 }])
        });
        await renderDialog();

        await applyRoot('http://custom.example:6001/v1/chat-assistant');

        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(
            'http://custom.example:6001/v1/chat-assistant'
        );
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe(
            'http://custom.example:6001/v1/chat-assistant'
        );
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`,
            'http://custom.example:6001/v1/chat-assistant/health',
            'http://custom.example:6001/v1/chat-assistant/conversations?limit=100',
            'http://custom.example:6001/v1/chat-assistant/models'
        ]);
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe('1 conversation loaded.');
    });

    it('applies, persists, reloads and hands off through the same-origin root /', async () => {
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Same-origin chat', updated_at: 1 }])
        });
        const { onGenerateToField } = await renderDialog();

        // Apply the origin root; it must become the empty-string sentinel.
        await applyRoot('/');

        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe('/');
        expect(byTestId('generate-text-root-status')!.textContent).toBe('Chat-assistant API root saved.');
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe('');
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`,
            '/health',
            '/conversations?limit=100',
            '/models'
        ]);
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe('1 conversation loaded.');

        // The handoff uses the SAME same-origin root; no request is issued by
        // the dialog itself and no thread lookup exists at all.
        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`,
            '/health',
            '/conversations?limit=100',
            '/models'
        ]);
        expect(onGenerateToField).toHaveBeenCalledWith({
            root: '',
            conversationId: 's1',
            messages: [
                { role: 'assistant', content: 'field text' },
                { role: 'assistant', content: '' }
            ],
            history: null
        });

        // A fresh dialog (the real next-open/reload path) reads the sentinel
        // back from storage and lists the same-origin roster first.
        const reloadContainer = document.createElement('div');
        document.body.appendChild(reloadContainer);
        const reloadRoot = createRoot(reloadContainer);
        act(() =>
            reloadRoot.render(
                <GenerateTextDialog
                    initialValue="reloaded"
                    onAccept={() => undefined}
                    onClose={() => undefined}
                    onGenerateToField={() => undefined}
                />
            )
        );
        await flush();
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe('');
        act(() =>
            reloadContainer
                .querySelector<HTMLButtonElement>('[data-testid="generate-text-advanced-toggle"]')!
                .dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );
        expect(reloadContainer.querySelector<HTMLInputElement>('[data-testid="generate-text-api-root"]')!.value).toBe(
            '/'
        );
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`,
            '/health',
            '/conversations?limit=100',
            '/models',
            '/health',
            '/conversations?limit=100',
            '/models'
        ]);
        act(() => reloadRoot.unmount());
        reloadContainer.remove();
    });

    it('does not claim the root was saved when browser storage refuses the write', async () => {
        const realStorage = localStorage;
        vi.stubGlobal('localStorage', {
            getItem: (key: string) => realStorage.getItem(key),
            setItem: () => {
                throw new Error('storage denied');
            },
            removeItem: (key: string) => realStorage.removeItem(key),
            clear: () => realStorage.clear(),
            key: () => null,
            length: 0
        });
        const fetchMock = stubChatFetch({ conversations: () => page([]) });
        await renderDialog();

        await applyRoot('/v1/chat-assistant');

        expect(byTestId('generate-text-root-status')!.textContent).toBe(
            'Chat-assistant API root applied for this dialog, but could not be saved.'
        );
        // The in-memory root still loaded its conversations.
        expect(urls(fetchMock)).toContain('/v1/chat-assistant/conversations?limit=100');
    });

    it('rejects an invalid root without persisting or fetching', async () => {
        const fetchMock = stubChatFetch({ conversations: () => page([]) });
        await renderDialog();
        const callsBefore = fetchMock.mock.calls.length;

        await applyRoot('javascript:alert(1)');

        expect(byTestId('generate-text-root-error')!.textContent).toBe(
            'Enter an http(s) URL or a same-origin path starting with /.'
        );
        expect(fetchMock.mock.calls.length).toBe(callsBefore);
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBeNull();
    });

    it('clears the old root roster and selection before the new root responds', async () => {
        persistChatAssistantRoot('http://old.example/v1/chat-assistant');
        let releaseNewRoster: ((response: Response) => void) | null = null;
        const fetchMock = stubChatFetch({
            conversations: (url) =>
                url.startsWith('http://old.example')
                    ? page([{ id: 's-old', title: 'Old chat', updated_at: 1 }])
                    : new Promise<Response>((resolve) => {
                          releaseNewRoster = resolve;
                      })
        });
        await renderDialog();

        // Select an old-root conversation first.
        await selectConversation();
        expect(byTestId<HTMLInputElement>('generate-text-session-search')!.value).toBe('Old chat');
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);

        await openAdvanced();
        const rootInput = byTestId<HTMLInputElement>('generate-text-api-root')!;
        setInput(rootInput, 'http://new.example/v1/chat-assistant');
        pressKey(rootInput, 'Enter');

        // The old roster/selection are gone IMMEDIATELY, even while the new
        // roster request is still pending — a stale old-root row can never be
        // selected/sampled against the new root.
        expect(byTestId<HTMLInputElement>('generate-text-session-search')!.value).toBe('');
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);
        // Open the list while the new roster is still pending: the old root's
        // rows must already be gone (not merely hidden behind a closed list).
        const search = focusSearch();
        click(search);
        expect(byTestId('generate-text-session-list')).toBeNull();
        expect(container.querySelector('[role="option"]')).toBeNull();

        // The new root now passes its identity probe and starts the roster
        // request; that request is held so the stale-row assertions above
        // cover the real pending window.
        await flush();
        expect(releaseNewRoster).not.toBeNull();
        act(() => releaseNewRoster!(page([{ id: 's-new', title: 'New chat', updated_at: 1 }])));
        await flush();

        expect(urls(fetchMock)).toEqual([
            'http://old.example/v1/chat-assistant/health',
            'http://old.example/v1/chat-assistant/conversations?limit=100',
            'http://old.example/v1/chat-assistant/models',
            'http://new.example/v1/chat-assistant/health',
            'http://new.example/v1/chat-assistant/conversations?limit=100',
            'http://new.example/v1/chat-assistant/models'
        ]);
        expect(byTestId('generate-text-sessions-loading')).toBeNull();
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe('1 conversation loaded.');
        expect([...container.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual([
            'New chat'
        ]);

        click(byTestId('generate-text-session-option-0'));
        await flush();
        expect(byTestId<HTMLInputElement>('generate-text-session-search')!.value).toBe('New chat');
        expect(sampleCalls(fetchMock)).toHaveLength(0);
    });

    it('shows a load error and retries in place', async () => {
        let attempts = 0;
        stubChatFetch({
            conversations: () => {
                attempts += 1;
                return attempts === 1
                    ? jsonResponse({ error: { message: 'discovery failed' } }, 503)
                    : page([{ id: 's1', title: 'Recovered chat', updated_at: 1 }]);
            }
        });
        await renderDialog();

        expect(byTestId('generate-text-sessions-error')!.textContent).toBe('discovery failed');
        click(byTestId('generate-text-sessions-retry'));
        await flush();

        expect(byTestId('generate-text-sessions-error')).toBeNull();
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe('1 conversation loaded.');
        expect(attempts).toBe(2);
    });
});

// ── Health identity gate ────────────────────────────────────────────────────

describe('GenerateTextDialog health identity gate', () => {
    it('verifies /health before requesting conversations or models', async () => {
        let releaseHealth: ((response: Response) => void) | null = null;
        const fetchMock = stubChatFetch({
            health: () =>
                new Promise<Response>((resolve) => {
                    releaseHealth = resolve;
                }),
            conversations: () => page([{ id: 's1', title: 'Ready chat', updated_at: 1 }])
        });
        await renderDialog();
        await openAdvanced();

        // Only the identity probe is in flight; neither list has started.
        expect(urls(fetchMock)).toEqual([`${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`]);
        expect(byTestId('generate-text-health-loading')!.textContent).toBe('Verifying chat-assistant server…');
        expect(byTestId('generate-text-sessions-loading')).toBeNull();
        expect(byTestId('generate-text-models-loading')).toBeNull();

        expect(releaseHealth).not.toBeNull();
        act(() => releaseHealth!(healthResponse()));
        await flush();

        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
        expect(byTestId('generate-text-health-loading')).toBeNull();
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe('1 conversation loaded.');
    });

    it('a non-identity health response fails clearly and establishes no list/model state', async () => {
        const fetchMock = stubChatFetch({
            health: () =>
                jsonResponse({
                    ok: true,
                    service: 'generic-harness',
                    api_version: 'v1',
                    api_root: '/v1/chat-assistant',
                    port: 5182,
                    epoch: 'wrong-server'
                }),
            conversations: () => {
                throw new Error('conversations must not be requested after a health failure');
            },
            models: () => {
                throw new Error('models must not be requested after a health failure');
            }
        });
        await renderDialog();

        // A health failure auto-expands the otherwise collapsed panel.
        expect(byTestId('generate-text-advanced-body')).not.toBeNull();
        expect(byTestId('generate-text-health-error')!.textContent).toBe(CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR);
        expect(byTestId('generate-text-health-error')!.getAttribute('role')).toBe('alert');
        expect(urls(fetchMock)).toEqual([`${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`]);
        expect(byTestId('generate-text-sessions-loading')).toBeNull();
        expect(byTestId('generate-text-sessions-status')).toBeNull();
        expect(byTestId('generate-text-sessions-error')).toBeNull();
        expect(byTestId('generate-text-models-loading')).toBeNull();
        expect(byTestId('generate-text-models-error')).toBeNull();
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'No model selected — the server default will be used.'
        );
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);
    });

    it('surfaces a health 404 as an actionable identity failure before lists', async () => {
        const fetchMock = stubChatFetch({
            health: () => jsonResponse({ error: { message: 'health missing' } }, 404),
            conversations: () => {
                throw new Error('conversations must not be requested after a health 404');
            }
        });
        await renderDialog();

        expect(byTestId('generate-text-health-error')!.textContent).toBe('health missing');
        expect(urls(fetchMock)).toEqual([`${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`]);
        expect(byTestId('generate-text-sessions-status')).toBeNull();
    });

    it('keeps transport guidance honest for an unreachable health probe', async () => {
        const fetchMock = stubChatFetch({
            health: () => Promise.reject(new TypeError('Failed to fetch'))
        });
        await renderDialog();

        expect(byTestId('generate-text-health-error')!.textContent).toBe(
            'Failed to verify the chat-assistant server: could not reach the chat-assistant ' +
                `server at ${CHAT_ASSISTANT_LOCALHOST_ROOT}. ${chatAssistantServerHint()}`
        );
        expect(urls(fetchMock)).toEqual([`${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`]);
        expect(byTestId('generate-text-sessions-loading')).toBeNull();
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'No model selected — the server default will be used.'
        );
    });

    it('re-verifies identity on health Retry because failures are not cached', async () => {
        let attempts = 0;
        const fetchMock = stubChatFetch({
            health: () => {
                attempts += 1;
                return attempts === 1
                    ? jsonResponse({
                          ok: true,
                          service: 'wrong-service',
                          api_version: 'v1',
                          api_root: '/v1/chat-assistant',
                          port: 5182,
                          epoch: 'first'
                      })
                    : healthResponse();
            },
            conversations: () => page([{ id: 's1', title: 'Recovered chat', updated_at: 1 }])
        });
        await renderDialog();

        expect(byTestId('generate-text-health-error')!.textContent).toBe(CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR);
        click(byTestId('generate-text-health-retry'));
        await flush();

        expect(attempts).toBe(2);
        expect(byTestId('generate-text-health-error')).toBeNull();
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe('1 conversation loaded.');
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
    });

    it('caches a successful identity check across conversation/model retries', async () => {
        let healthCalls = 0;
        let conversationAttempts = 0;
        let modelAttempts = 0;
        stubChatFetch({
            health: () => {
                healthCalls += 1;
                return healthResponse();
            },
            conversations: () => {
                conversationAttempts += 1;
                return conversationAttempts === 1
                    ? jsonResponse({ error: { message: 'discovery failed' } }, 503)
                    : page([{ id: 's1', title: 'Recovered chat', updated_at: 1 }]);
            },
            models: () => {
                modelAttempts += 1;
                return modelAttempts === 1
                    ? jsonResponse({ error: { message: 'catalog failed' } }, 503)
                    : modelCatalog([]);
            }
        });
        await renderDialog();
        await openAdvanced();

        expect(healthCalls).toBe(1);
        expect(byTestId('generate-text-sessions-error')!.textContent).toBe('discovery failed');
        expect(byTestId('generate-text-models-error')!.textContent).toBe('catalog failed');

        click(byTestId('generate-text-sessions-retry'));
        await flush();
        expect(healthCalls).toBe(1);
        expect(conversationAttempts).toBe(2);
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe('1 conversation loaded.');

        click(byTestId('generate-text-models-retry'));
        await flush();
        expect(healthCalls).toBe(1);
        expect(modelAttempts).toBe(2);
        expect(byTestId('generate-text-models-error')).toBeNull();
    });

    it('ignores a late health answer from the previous root after a root change', async () => {
        let releaseInitialHealth: ((response: Response) => void) | null = null;
        const fetchMock = stubChatFetch({
            health: (url) => {
                if (url === `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`) {
                    return new Promise<Response>((resolve) => {
                        releaseInitialHealth = resolve;
                    });
                }
                return healthResponse();
            },
            conversations: (url) =>
                url.startsWith('http://next.example')
                    ? page([{ id: 's-next', title: 'Next chat', updated_at: 1 }])
                    : page([{ id: 's-stale', title: 'Stale chat', updated_at: 1 }])
        });
        await renderDialog();
        expect(releaseInitialHealth).not.toBeNull();
        await openAdvanced();

        const rootInput = byTestId<HTMLInputElement>('generate-text-api-root')!;
        setInput(rootInput, 'http://next.example/v1/chat-assistant');
        pressKey(rootInput, 'Enter');
        await flush();

        const settledUrls = urls(fetchMock);
        expect(settledUrls).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            'http://next.example/v1/chat-assistant/health',
            'http://next.example/v1/chat-assistant/conversations?limit=100',
            'http://next.example/v1/chat-assistant/models'
        ]);
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe('1 conversation loaded.');

        // The first root's health answers late, after its abort and after the
        // new root became current. It must not add stale lists or state.
        act(() => releaseInitialHealth!(healthResponse()));
        await flush();
        expect(urls(fetchMock)).toEqual(settledUrls);
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe('1 conversation loaded.');
        focusSearch();
        expect([...container.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual([
            'Next chat'
        ]);
    });
});

// ── Conversation combobox ───────────────────────────────────────────────────

describe('GenerateTextDialog conversation search', () => {
    const ROSTER = [
        { id: 's-alpha', title: 'Alpha chat', updated_at: 1 },
        { id: 's-beta', title: 'Beta chat', updated_at: 2 },
        { id: 's-gamma', title: 'Gamma notes', updated_at: 3 }
    ];

    it('filters title/id with an accessible combobox and keyboard selection', async () => {
        const fetchMock = stubChatFetch({ conversations: () => page(ROSTER) });
        await renderDialog();

        const search = focusSearch();
        const listbox = container.querySelector('[role="listbox"]')!;
        expect(search.getAttribute('role')).toBe('combobox');
        expect(search.getAttribute('aria-expanded')).toBe('true');
        expect(search.getAttribute('aria-controls')).toBe(listbox.getAttribute('id'));
        expect(listbox.getAttribute('aria-label')).toBe('Chat conversations');

        // Most recently updated first.
        expect([...container.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual([
            'Gamma notes',
            'Beta chat',
            'Alpha chat'
        ]);

        // The first option is visibly/ARIA active by default.
        const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')];
        expect(options.map((option) => option.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
        expect(search.getAttribute('aria-activedescendant')).toBe(options[0].id);

        // ArrowDown/ArrowUp move the active option; the DOM id stays in sync.
        pressKey(search, 'ArrowDown');
        expect(search.getAttribute('aria-activedescendant')).toBe(options[1].id);
        expect(options[1].getAttribute('aria-selected')).toBe('true');
        pressKey(search, 'ArrowUp');
        expect(search.getAttribute('aria-activedescendant')).toBe(options[0].id);

        // Search matches the title OR the id (case-insensitive).
        setInput(search, 'BE');
        const filtered = container.querySelectorAll<HTMLElement>('[role="option"]');
        expect([...filtered].map((option) => option.textContent)).toEqual(['Beta chat']);
        expect(filtered[0].getAttribute('aria-selected')).toBe('true');

        // Enter selects the active conversation; generation is enabled
        // immediately because the server resolves threads internally.
        pressKey(search, 'Enter');
        await flush();

        expect(search.getAttribute('aria-expanded')).toBe('false');
        expect(search.value).toBe('Beta chat');
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
        // No thread/definition UI or requests exist anymore.
        expect(byTestId('generate-text-thread-status')).toBeNull();
        expect(byTestId('generate-text-thread-loading')).toBeNull();
        expect(byTestId('generate-text-thread-error')).toBeNull();
        expect(urls(fetchMock).some((url) => url.includes('/threads'))).toBe(false);
        expect(urls(fetchMock).some((url) => url.includes('/definition'))).toBe(false);
        expect(urls(fetchMock).some((url) => url.includes('/sessions'))).toBe(false);

        // Escape closes only the suggestion list first; a second Escape leaves
        // the dialog. Focus the search field again (click re-opens the list).
        click(search);
        expect(search.getAttribute('aria-expanded')).toBe('true');
        pressKey(search, 'Escape');
        expect(search.getAttribute('aria-expanded')).toBe('false');
        expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    });

    it('shows the untitled label for a conversation without a title', async () => {
        const id = '08f07ee8-5a9e-4ec0-af1d-0a4361ecb103';
        stubChatFetch({ conversations: () => page([{ id, updated_at: 1 }]) });
        await renderDialog();

        focusSearch();
        expect(byTestId('generate-text-session-option-0')!.textContent).toBe('New conversation');

        await selectConversation(0);
        expect(byTestId<HTMLInputElement>('generate-text-session-search')!.value).toBe('New conversation');
    });

    it('Escape with the list already closed dismisses through the dialog close path', async () => {
        stubChatFetch({ conversations: () => page(ROSTER) });
        const onClose = vi.fn();
        await renderDialog({ onClose });

        const search = focusSearch();
        // First Escape closes the list and must NOT close the dialog.
        pressKey(search, 'Escape');
        expect(container.querySelector('[role="listbox"]')).toBeNull();
        expect(onClose).not.toHaveBeenCalled();

        // Second Escape leaves the dialog.
        pressKey(search, 'Escape');
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('mouse selection chooses the clicked conversation without extra requests', async () => {
        const fetchMock = stubChatFetch({ conversations: () => page(ROSTER) });
        await renderDialog();

        await selectConversation(1);

        expect(byTestId<HTMLInputElement>('generate-text-session-search')!.value).toBe('Beta chat');
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
    });

    it('closes the list when focus leaves the combobox', async () => {
        stubChatFetch({ conversations: () => page(ROSTER) });
        await renderDialog();

        const search = focusSearch();
        expect(byTestId('generate-text-session-list')).not.toBeNull();
        expect(search.getAttribute('aria-expanded')).toBe('true');

        // Moving focus to another control fires the wrapper blur.
        act(() => byTestId('generate-text-add-message')!.focus());
        expect(byTestId('generate-text-session-list')).toBeNull();
        expect(search.getAttribute('aria-expanded')).toBe('false');
    });

    it('scrolls the keyboard-active option into view', async () => {
        const scrollIntoView = vi.fn();
        const original = (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
        (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView = scrollIntoView;
        try {
            stubChatFetch({ conversations: () => page(ROSTER) });
            await renderDialog();

            const search = focusSearch();
            const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')];
            scrollIntoView.mockClear();

            pressKey(search, 'ArrowDown');

            expect(scrollIntoView).toHaveBeenCalledTimes(1);
            expect(scrollIntoView.mock.instances[0]).toBe(options[1]);
            expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
        } finally {
            if (original === undefined) {
                delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
            } else {
                (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView = original;
            }
        }
    });

    it('surfaces the selected conversation model in the Conversations heading', async () => {
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Model chat', updated_at: 1, model: 'chat-model' }]),
            models: () => modelCatalog(['server-model'], 'server-model')
        });
        await renderDialog();
        expect(byTestId('generate-text-conversations-title')!.textContent).toBe('Conversations (#server-model)');

        await selectConversation();
        expect(byTestId('generate-text-conversations-title')!.textContent).toBe('Conversations (#chat-model)');
    });
});

// ── Message array ───────────────────────────────────────────────────────────

/**
 * Resolve one CSS declaration from the emotion stylesheet for an element
 * (jsdom's getComputedStyle does not apply class-based rules).
 */
function resolvedStyle(element: Element, property: string): string | undefined {
    const classes = [...element.classList];
    const values: string[] = [];
    for (const sheet of Array.from(document.styleSheets)) {
        let rules: CSSRuleList;
        try {
            rules = sheet.cssRules;
        } catch {
            continue;
        }
        for (const rule of Array.from(rules)) {
            if (!(rule instanceof CSSStyleRule)) continue;
            if (!classes.some((name) => rule.selectorText.includes(`.${name}`))) continue;
            const value = rule.style.getPropertyValue(property);
            if (value.length > 0) values.push(value);
        }
    }
    return values[values.length - 1];
}

// ── Remembered conversation (R8) ────────────────────────────────────────────

describe('GenerateTextDialog remembered conversation', () => {
    const roster = () =>
        page([
            { id: 's1', title: 'First chat', updated_at: 2 },
            { id: 's2', title: 'Second chat', updated_at: 1 }
        ]);

    it('persists the chosen conversation and restores it after a reopen roster load', async () => {
        stubChatFetch({ conversations: roster });
        await renderDialog();
        await selectConversation(1); // second row → s2

        expect(localStorage.getItem(CHAT_ASSISTANT_CONVERSATION_STORAGE_KEY)).toBe('s2');
        expect(byTestId<HTMLInputElement>('generate-text-session-search')!.value).toBe('Second chat');

        // Close/reopen is a real unmount + mount in the app; the remembered
        // global id must be restored once the roster answers.
        unmountDialog();
        await renderDialog();
        await flush();

        expect(byTestId<HTMLInputElement>('generate-text-session-search')!.value).toBe('Second chat');
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);

        // The restored selection is the one generation targets.
        click(byTestId('generate-text-generate'));
        await flush();
        expect(lastHandoff().conversationId).toBe('s2');
    });

    it('forgets a remembered id that is missing from the loaded roster and selects nothing', async () => {
        persistChatAssistantConversation('deleted-conversation');
        stubChatFetch({ conversations: () => page([{ id: 's1', title: 'Only chat', updated_at: 1 }]) });
        await renderDialog();

        // The stale global preference is cleared and nothing is selected (the
        // default), so Generate stays disabled.
        expect(localStorage.getItem(CHAT_ASSISTANT_CONVERSATION_STORAGE_KEY)).toBeNull();
        expect(byTestId<HTMLInputElement>('generate-text-session-search')!.value).toBe('');
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);

        // Opening the roster shows only the real row, with no phantom selection.
        const search = focusSearch();
        click(search);
        expect(byTestId('generate-text-session-option-0')!.textContent).toBe('Only chat');
    });

    it('clears the remembered selection when the API root changes', async () => {
        stubChatFetch({ conversations: roster });
        await renderDialog();
        await selectConversation(0);
        expect(localStorage.getItem(CHAT_ASSISTANT_CONVERSATION_STORAGE_KEY)).toBe('s1');

        // A selection belongs to the old root's roster.
        await applyRoot('/');
        expect(localStorage.getItem(CHAT_ASSISTANT_CONVERSATION_STORAGE_KEY)).toBeNull();
        expect(byTestId<HTMLInputElement>('generate-text-session-search')!.value).toBe('');
    });

    it('restores exactly once under a StrictMode roster replay', async () => {
        // The guard is defensive (the UI cannot pick before a roster exists),
        // but a replayed/slow roster answer must never restore twice or clear
        // the remembered key. StrictMode's setup → cleanup → setup exercises the
        // same second-load path.
        persistChatAssistantConversation('s1');
        stubChatFetch({ conversations: roster });
        act(() =>
            root.render(
                <React.StrictMode>
                    <GenerateTextDialog
                        initialValue="strict seed"
                        onAccept={() => undefined}
                        onClose={() => undefined}
                        onGenerateToField={handoffSpy}
                    />
                </React.StrictMode>
            )
        );
        await flush();

        // Restored exactly once; the replayed roster answer did not persist a
        // second value or clear the key.
        expect(localStorage.getItem(CHAT_ASSISTANT_CONVERSATION_STORAGE_KEY)).toBe('s1');
        expect(byTestId<HTMLInputElement>('generate-text-session-search')!.value).toBe('First chat');
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
    });
});

describe('GenerateTextDialog message array', () => {
    it('toggles roles, edits content, adds and removes messages without writing the field', async () => {
        const fetchMock = stubChatFetch({ conversations: () => page([]) });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });

        // Role toggles flip Assistant → User → Assistant. Both seeded blocks are
        // assistant blocks; the regenerate control only exists on assistant
        // rows.
        expect(contentValues()).toEqual(['seed', '']);
        const role0 = byTestId<HTMLButtonElement>('generate-text-role-0')!;
        const role1 = byTestId<HTMLButtonElement>('generate-text-role-1')!;
        expect(role0.textContent).toBe('Assistant');
        expect(role1.textContent).toBe('Assistant');
        expect(byTestId('generate-text-reload-0')).not.toBeNull();
        click(role0);
        expect(role0.textContent).toBe('User');
        expect(role0.getAttribute('data-role')).toBe('user');
        expect(byTestId('generate-text-reload-0')).toBeNull();
        // The row label follows the role.
        expect(byTestId<HTMLTextAreaElement>('generate-text-content-0')!.getAttribute('aria-label')).toBe(
            'User block 1 content'
        );
        click(role0);
        expect(role0.textContent).toBe('Assistant');
        expect(role0.getAttribute('data-role')).toBe('assistant');
        expect(byTestId('generate-text-reload-0')).not.toBeNull();
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'edited first message');

        // Add → a THIRD empty assistant message; the control is just "+".
        const add = byTestId<HTMLButtonElement>('generate-text-add-message')!;
        expect(add.textContent).toBe('+');
        click(add);
        expect(byTestId<HTMLButtonElement>('generate-text-role-2')!.textContent).toBe('Assistant');
        expect(byTestId<HTMLTextAreaElement>('generate-text-content-2')!.value).toBe('');
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-2')!, 'second message');
        expect(contentValues()).toEqual(['edited first message', '', 'second message']);

        // Remove the first → the remaining rows shift up.
        click(byTestId('generate-text-remove-0'));
        expect(byTestId('generate-text-role-2')).toBeNull();
        expect(contentValues()).toEqual(['', 'second message']);

        // Removing every message is legal; the add control stays available and
        // no block can be chosen because none exists.
        click(byTestId('generate-text-remove-0'));
        click(byTestId('generate-text-remove-0'));
        expect(byTestId('generate-text-role-0')).toBeNull();
        expect(byTestId('generate-text-add-message')).not.toBeNull();
        expect(byTestId('generate-text-choose-0')).toBeNull();

        // No history/network work happened while editing: this dialog has no
        // workflow identity, so only the chat-assistant list calls were made.
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('keeps × on the left rail and puts ↻/→ inside the textarea corners, reserving 3–6 lines', async () => {
        stubChatFetch({ conversations: () => page([]) });
        await renderDialog({ initialValue: 'seed' });

        const side = byTestId('generate-text-side-0')!;
        expect(side.contains(byTestId('generate-text-role-0'))).toBe(true);
        expect(side.contains(byTestId('generate-text-remove-0'))).toBe(true);
        // × is the ONLY action left on the rail.
        expect(side.contains(byTestId('generate-text-reload-0'))).toBe(false);

        // The regenerate control now lives INSIDE the message box's shell, in
        // its bottom-right corner, with the refresh icon (not a text glyph).
        const textarea = byTestId<HTMLTextAreaElement>('generate-text-content-0')!;
        const shell = textarea.parentElement!;
        const reload = byTestId('generate-text-reload-0')!;
        const choose = byTestId('generate-text-choose-0')!;
        expect(shell.contains(reload)).toBe(true);
        expect(shell.contains(choose)).toBe(true);
        expect(reload.querySelector('svg[data-icon="refresh"]')).not.toBeNull();
        expect(choose.querySelector('svg[data-icon="arrowRight"]')).not.toBeNull();
        expect(resolvedStyle(reload.parentElement!, 'bottom')).toBe('3px');
        expect(resolvedStyle(reload.parentElement!, 'right')).toBe('4px');
        expect(resolvedStyle(choose.parentElement!, 'top')).toBe('3px');
        expect(resolvedStyle(choose.parentElement!, 'right')).toBe('4px');
        expect(resolvedStyle(reload.parentElement!, 'position')).toBe('absolute');
        expect(resolvedStyle(choose.parentElement!, 'position')).toBe('absolute');

        // The field reserves the corner column on the right.
        expect(resolvedStyle(textarea, 'padding-right')).toBe('30px');

        expect(textarea.getAttribute('rows')).toBe('3');
        // 3 visible rows (3 × 1.4em + 6px padding) up to 6 (6 × 1.4em + 6px);
        // happy-dom resolves 1.4em against the field's 10px font-size.
        const styles = window.getComputedStyle(textarea);
        expect(styles.minHeight).toBe('calc(3 * 14px + 6px)');
        expect(styles.maxHeight).toBe('calc(6 * 14px + 6px)');
    });
});

// ── Generation / choose ─────────────────────────────────────────────────────

describe('GenerateTextDialog generation handoff', () => {
    it('hands the full queue and history coordinates to the field owner instead of appending a block', async () => {
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            history: () => historyResponse('7:0', [], null)
        });
        const { onAccept, onClose, onGenerateToField } = await renderDialog({
            initialValue: 'field text',
            workflowId: 'wf-1',
            chatboxKey: '7:0'
        });

        await selectConversation();

        // A real edit is part of the handed queue (roles and content included).
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'edited field text');
        click(byTestId('generate-text-role-1'));
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-1')!, 'typed user line');
        await flush();

        click(byTestId('generate-text-generate'));
        await flush();

        expect(onGenerateToField).toHaveBeenCalledTimes(1);
        expect(onGenerateToField).toHaveBeenCalledWith({
            root: CHAT_ASSISTANT_LOCALHOST_ROOT,
            conversationId: 's1',
            messages: [
                { role: 'assistant', content: 'edited field text' },
                { role: 'user', content: 'typed user line' }
            ],
            history: { baseUrl: HISTORY_BASE, workflowId: 'wf-1', chatboxKey: '7:0' }
        });

        // No in-dialog append and no sample request: the reply belongs to the
        // field now. Generate is not Accept or Close.
        expect(sampleCalls(fetchMock)).toHaveLength(0);
        expect(contentValues()).toEqual(['edited field text', 'typed user line']);
        expect(roleValues()).toEqual(['assistant', 'user']);
        expect(onAccept).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('hands off without history coordinates for an unsaved draft', async () => {
        stubChatFetch({ conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]) });
        const { onGenerateToField } = await renderDialog({ initialValue: 'draft text' });
        await selectConversation();

        click(byTestId('generate-text-generate'));
        await flush();

        expect(onGenerateToField).toHaveBeenCalledWith({
            root: CHAT_ASSISTANT_LOCALHOST_ROOT,
            conversationId: 's1',
            messages: [
                { role: 'assistant', content: 'draft text' },
                { role: 'assistant', content: '' }
            ],
            history: null
        });
    });

    it('disables Generate until a conversation is chosen', async () => {
        stubChatFetch({ conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]) });
        const { onGenerateToField } = await renderDialog();

        const generate = byTestId<HTMLButtonElement>('generate-text-generate')!;
        expect(generate.disabled).toBe(true);
        expect(generate.title).toBe('Choose a chat conversation first');
        click(generate);
        await flush();
        expect(onGenerateToField).not.toHaveBeenCalled();
    });

    it('flushes and AWAITS the pending history save before invoking the field owner', async () => {
        let releasePut: ((response: Response) => void) | null = null;
        let pendingPutMessages: Array<{ role: 'assistant' | 'user'; content: string }> = [];
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            history: (_url, init) => {
                if (init.method === 'PUT') {
                    pendingPutMessages = (
                        JSON.parse(String(init.body)) as {
                            messages: Array<{ role: 'assistant' | 'user'; content: string }>;
                        }
                    ).messages;
                    return new Promise<Response>((resolve) => {
                        releasePut = resolve;
                    });
                }
                return historyResponse('7:0', [], null);
            }
        });
        const { onGenerateToField } = await renderDialog({
            initialValue: 'seed',
            workflowId: 'wf-1',
            chatboxKey: '7:0'
        });
        await selectConversation();

        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'edited seed');
        click(byTestId('generate-text-generate'));
        await flush();

        // The flush PUT is pending: the handoff must not run yet.
        expect(historyPuts(fetchMock)).toHaveLength(1);
        expect(onGenerateToField).not.toHaveBeenCalled();

        act(() =>
            releasePut!(
                jsonResponse({
                    chatboxKey: '7:0',
                    messages: pendingPutMessages,
                    updatedDate: 'saved'
                })
            )
        );
        await flush();

        // The owner receives the SAME array the server just accepted.
        expect(onGenerateToField).toHaveBeenCalledWith({
            root: CHAT_ASSISTANT_LOCALHOST_ROOT,
            conversationId: 's1',
            messages: [
                { role: 'assistant', content: 'edited seed' },
                { role: 'assistant', content: '' }
            ],
            history: { baseUrl: HISTORY_BASE, workflowId: 'wf-1', chatboxKey: '7:0' }
        });
        expect(pendingPutMessages).toEqual([
            { role: 'assistant', content: 'edited seed' },
            { role: 'assistant', content: '' }
        ]);
    });

    it('omits history coordinates after a failed history read so the reply cannot clobber stored history', async () => {
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            history: () => jsonResponse({ error: 'history down' }, 503)
        });
        const { onGenerateToField } = await renderDialog({
            initialValue: 'seed',
            workflowId: 'wf-1',
            chatboxKey: '7:0'
        });
        expect(byTestId('generate-text-history-error')!.textContent).toBe(
            'Chat history could not be loaded: history down'
        );
        await selectConversation();

        click(byTestId('generate-text-generate'));
        await flush();

        expect(onGenerateToField).toHaveBeenCalledWith({
            root: CHAT_ASSISTANT_LOCALHOST_ROOT,
            conversationId: 's1',
            messages: [
                { role: 'assistant', content: 'seed' },
                { role: 'assistant', content: '' }
            ],
            history: null
        });
    });


    it('chooses an edited block by its own arrow even before any generation', async () => {
        stubChatFetch({ conversations: () => page([]) });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });

        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'edited seed');
        click(byTestId('generate-text-choose-0'));

        expect(onAccept).toHaveBeenCalledTimes(1);
        expect(onAccept).toHaveBeenCalledWith('edited seed');
    });

    it('scrolls a newly added message block into view', async () => {
        const scrollIntoView = vi.fn();
        const original = (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
        (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView = scrollIntoView;
        try {
            stubChatFetch({ conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]) });
            await renderDialog();
            await selectConversation();
            scrollIntoView.mockClear();

            click(byTestId('generate-text-add-message'));
            await flush();

            const block = byTestId('generate-text-message-2')!;
            expect(block).not.toBeNull();
            expect(scrollIntoView).toHaveBeenCalledTimes(1);
            expect(scrollIntoView.mock.instances[0]).toBe(block);
            expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
        } finally {
            if (original === undefined) {
                delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
            } else {
                (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView = original;
            }
        }
    });

});

// ── Regeneration ────────────────────────────────────────────────────────────

describe('GenerateTextDialog regeneration', () => {
    it('regenerates one assistant block from the blocks BEFORE it and streams the live text', async () => {
        const live = openSseStream();
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () => live.response
        });
        await renderDialog({ initialValue: 'seed' });
        await selectConversation();

        // A nonblank second block plus a later block that must survive.
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-1')!, 'second block');
        click(byTestId('generate-text-add-message'));
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-2')!, 'later block');

        // Regenerate block 0: the payload is EXACTLY the prefix before it ([]).
        click(byTestId('generate-text-reload-0'));
        await flush();
        expect(byTestId('generate-text-regenerating')!.textContent).toBe('Regenerating message 1…');
        expect(sampleBody(fetchMock)).toEqual({ messages: [] });

        // Deltas replace the block with the ACCUMULATED text (live typing).
        live.send({ type: 'delta', delta: 'stream' });
        await flush();
        expect(contentValues()).toEqual(['stream', 'second block', 'later block']);
        live.send({ type: 'delta', delta: 'ed answer' });
        await flush();
        expect(contentValues()).toEqual(['streamed answer', 'second block', 'later block']);

        // A reset clears the block (provider re-answer).
        live.send({ type: 'reset' });
        await flush();
        expect(contentValues()).toEqual(['', 'second block', 'later block']);
        live.send({ type: 'delta', delta: 'regen' });
        await flush();

        // `done` content is authoritative and replaces the accumulated text.
        live.send({ type: 'done', conversation_id: 's1', message: { content: 'regenerated answer' } });
        await flush();

        expect(byTestId('generate-text-regenerating')).toBeNull();
        expect(contentValues()).toEqual(['regenerated answer', 'second block', 'later block']);
        // Only one assistant block was rewritten, not appended.
        expect(roleValues()).toEqual(['assistant', 'assistant', 'assistant']);
        expect(byTestId('generate-text-error')).toBeNull();
    });

    it('does not render a regenerate control for user blocks', async () => {
        stubChatFetch({ conversations: () => page([]) });
        await renderDialog();

        click(byTestId('generate-text-role-0'));
        expect(byTestId('generate-text-role-0')!.getAttribute('data-role')).toBe('user');
        expect(byTestId('generate-text-reload-0')).toBeNull();
    });

    it('surfaces a regeneration failure without rewriting the block', async () => {
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () => jsonResponse({ error: { message: 'regenerate failed' } }, 500)
        });
        await renderDialog({ initialValue: 'keep me' });
        await selectConversation();

        click(byTestId('generate-text-reload-0'));
        await flush();

        expect(byTestId('generate-text-error')!.textContent).toBe('regenerate failed');
        expect(contentValues()).toEqual(['keep me', '']);
    });

    it('keeps the streamed partial and surfaces a mid-stream error frame', async () => {
        const live = openSseStream();
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () => live.response
        });
        await renderDialog({ initialValue: 'keep me' });
        await selectConversation();

        click(byTestId('generate-text-reload-0'));
        await flush();
        live.send({ type: 'delta', delta: 'partial answer' });
        await flush();
        expect(contentValues()).toEqual(['partial answer', '']);

        live.send({ type: 'error', error: { message: 'provider died mid-stream' } });
        await flush();

        // The failure is reported, but the streamed partial stays selectable.
        expect(byTestId('generate-text-error')!.textContent).toBe('provider died mid-stream');
        expect(contentValues()).toEqual(['partial answer', '']);
        expect(byTestId('generate-text-regenerating')).toBeNull();
    });

    it('blocks a second regeneration while one is already streaming', async () => {
        const live = openSseStream();
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () => live.response
        });
        await renderDialog({ initialValue: 'seed' });
        await selectConversation();

        click(byTestId('generate-text-reload-0'));
        await flush();
        expect(byTestId<HTMLButtonElement>('generate-text-reload-0')!.disabled).toBe(true);
        expect(byTestId<HTMLButtonElement>('generate-text-reload-1')!.disabled).toBe(true);

        // Dispatch still clicks nothing on a disabled button.
        click(byTestId('generate-text-reload-1'));
        await flush();
        expect(sampleCalls(fetchMock)).toHaveLength(1);

        live.send({ type: 'done', message: { content: 'single reply' } });
        await flush();
        expect(contentValues()).toEqual(['single reply', '']);
        expect(byTestId<HTMLButtonElement>('generate-text-reload-0')!.disabled).toBe(false);
    });
});

// ── Model selection ─────────────────────────────────────────────────────────

describe('GenerateTextDialog model selection', () => {
    it('renders the Model combobox before Conversation inside the collapsed panel', async () => {
        stubChatFetch({ conversations: () => page([]) });
        await renderDialog();

        expect(byTestId('generate-text-model-input')).toBeNull();
        await openAdvanced();

        const modelInput = byTestId('generate-text-model-input')!;
        const conversation = byTestId('generate-text-session-search')!;
        expect(modelInput.getAttribute('role')).toBe('combobox');
        expect(modelInput.getAttribute('aria-label')).toBe('Model');
        // No native datalist anywhere: the listbox is the same controlled
        // combobox pattern as Conversation.
        expect(container.querySelectorAll('datalist')).toHaveLength(0);
        // Model → Conversation in document order.
        expect(modelInput.compareDocumentPosition(conversation) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
            Node.DOCUMENT_POSITION_FOLLOWING
        );
    });

    it('lists the conversation/default entry plus the catalog and selects immediately', async () => {
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            models: () => modelCatalog(['alpha', 'beta'], 'beta'),
            sample: () => jsonResponse({ message: { content: 'model reply' } })
        });
        await renderDialog();
        await openAdvanced();

        expect(byTestId<HTMLInputElement>('generate-text-model-input')!.value).toBe('');
        expect(byTestId('generate-text-model-status')!.textContent).toBe('Using server default model: beta');
        expect(byTestId('generate-text-conversations-title')!.textContent).toBe('Conversations (#beta)');

        const input = byTestId<HTMLInputElement>('generate-text-model-input')!;
        act(() => input.focus());
        expect(modelLabels()).toEqual(['Server default: beta', 'alpha', 'beta']);
        expect(byTestId('generate-text-model-list')!.getAttribute('aria-label')).toBe('Chat models');

        // Selecting a model takes effect immediately (no Apply/commit button):
        // the heading and persisted override update at once.
        await chooseModelByLabel('alpha');
        expect(byTestId<HTMLInputElement>('generate-text-model-input')!.value).toBe('alpha');
        expect(byTestId('generate-text-model-status')!.textContent).toBe('Using dashboard override: alpha');
        expect(byTestId('generate-text-conversations-title')!.textContent).toBe('Conversations (#alpha)');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBe('alpha');

        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(lastHandoff().model).toBe('alpha');

        // Selecting the conversation/default entry clears the override and is
        // effective immediately too.
        await chooseModelByLabel('Server default: beta');
        expect(byTestId<HTMLInputElement>('generate-text-model-input')!.value).toBe('');
        expect(byTestId('generate-text-model-status')!.textContent).toBe('Using server default model: beta');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();

        click(byTestId('generate-text-generate'));
        await flush();
        expect(lastHandoff().model).toBe('beta');
    });

    it('follows each conversation last-used model when no override exists', async () => {
        const fetchMock = stubChatFetch({
            conversations: () =>
                page([
                    { id: 's-one', title: 'One', updated_at: 2, model: 'model-one' },
                    { id: 's-two', title: 'Two', updated_at: 1, model: 'model-two' }
                ]),
            models: () => modelCatalog(['alpha'], 'server-default'),
            sample: () => jsonResponse({ message: { content: 'conversation reply' } })
        });
        await renderDialog();

        await selectConversation(0);
        expect(byTestId('generate-text-conversations-title')!.textContent).toBe('Conversations (#model-one)');
        await openAdvanced();
        expect(byTestId('generate-text-model-status')!.textContent).toBe('Using conversation model: model-one');

        // Switching conversations follows the newly selected last-used model;
        // the derived value never becomes a persistent override. (The search
        // keeps focus after the first option pick, so click it to reopen.)
        const search = focusSearch();
        click(search);
        click(byTestId('generate-text-session-option-1'));
        await flush();
        expect(byTestId('generate-text-conversations-title')!.textContent).toBe('Conversations (#model-two)');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();

        click(byTestId('generate-text-generate'));
        await flush();
        expect(lastHandoff().model).toBe('model-two');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();
    });

    it('types a manual override immediately, commits it on blur, and clears on the fallback entry', async () => {
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1, model: 'conversation-model' }]),
            models: () => modelCatalog(['alpha'], 'server-default'),
            sample: () => jsonResponse({ message: { content: 'override reply' } })
        });
        await renderDialog();
        await openAdvanced();

        const modelInput = byTestId<HTMLInputElement>('generate-text-model-input')!;
        act(() => modelInput.focus());
        setInput(modelInput, 'manual-model');

        // Typing is an explicit override, effective immediately but not
        // persisted until a commit (blur/Enter/generate).
        expect(byTestId('generate-text-model-status')!.textContent).toBe('Using dashboard override: manual-model');
        expect(byTestId('generate-text-conversations-title')!.textContent).toBe('Conversations (#manual-model)');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();

        act(() => modelInput.blur());
        await flush();
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBe('manual-model');

        await selectConversation();
        // The override still wins over the conversation's last-used model.
        expect(byTestId('generate-text-model-status')!.textContent).toBe('Using dashboard override: manual-model');

        click(byTestId('generate-text-generate'));
        await flush();
        expect(lastHandoff().model).toBe('manual-model');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBe('manual-model');

        // The first list entry removes the override; the conversation model
        // becomes effective and is NOT persisted by a subsequent generate.
        await chooseModelByLabel('Conversation model: conversation-model');
        expect(byTestId<HTMLInputElement>('generate-text-model-input')!.value).toBe('');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using conversation model: conversation-model'
        );

        click(byTestId('generate-text-generate'));
        await flush();
        expect(lastHandoff().model).toBe('conversation-model');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();
    });

    it('loads a stored override for the next dialog and Enter commits it', async () => {
        persistChatAssistantModel('stored-model');
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }])
        });
        await renderDialog();
        await openAdvanced();

        const modelInput = byTestId<HTMLInputElement>('generate-text-model-input')!;
        expect(modelInput.value).toBe('stored-model');
        expect(byTestId('generate-text-model-status')!.textContent).toBe('Using dashboard override: stored-model');

        setInput(modelInput, '  next-model  ');
        pressKey(modelInput, 'Enter');
        expect(modelInput.value).toBe('next-model');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBe('next-model');
    });

    it('shows model loading/error/retry without blocking generation with an effective model', async () => {
        let releaseModels: ((response: Response) => void) | null = null;
        let attempts = 0;
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1, model: 'conversation-model' }]),
            models: () => {
                attempts += 1;
                if (attempts === 1) {
                    return new Promise<Response>((resolve) => {
                        releaseModels = resolve;
                    });
                }
                return modelCatalog(['recovered-model'], 'recovered-model');
            },
            sample: () => jsonResponse({ message: { content: 'early reply' } })
        });
        await renderDialog();
        await openAdvanced();

        expect(byTestId('generate-text-models-loading')!.textContent).toBe('Loading models…');

        // Generation is NOT blocked while the catalog is still loading: the
        // conversation's last-used model is already effective.
        await selectConversation();
        expect(byTestId('generate-text-conversations-title')!.textContent).toBe('Conversations (#conversation-model)');
        click(byTestId('generate-text-generate'));
        await flush();
        // The handoff leaves the dialog queue untouched: the field owner writes
        // the streamed answer.
        expect(contentValues()).toEqual(['field text', '']);
        expect(lastHandoff().model).toBe('conversation-model');

        // A failing reload replaces the loading state with an error + retry.
        expect(releaseModels).not.toBeNull();
        act(() => releaseModels!(jsonResponse({ error: { message: 'models failed' } }, 503)));
        await flush();
        expect(byTestId('generate-text-models-loading')).toBeNull();
        expect(byTestId('generate-text-models-error')!.textContent).toBe('models failed');
        // The dialog queue is untouched by the catalog failure.
        expect(contentValues()).toEqual(['field text', '']);

        click(byTestId('generate-text-models-retry'));
        await flush();
        expect(byTestId('generate-text-models-error')).toBeNull();
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using conversation model: conversation-model'
        );
        // The recovered catalog is selectable in the same combobox.
        act(() => byTestId('generate-text-model-input')!.focus());
        expect(modelLabels()).toEqual(['Conversation model: conversation-model', 'recovered-model']);
        expect(attempts).toBe(2);
    });

    it('lets generation proceed with a manual override while the catalog is in error', async () => {
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            models: () => jsonResponse({ error: { message: 'models failed' } }, 503),
            sample: () => jsonResponse({ message: { content: 'manual reply' } })
        });
        await renderDialog();
        await openAdvanced();

        expect(byTestId('generate-text-models-error')!.textContent).toBe('models failed');

        setInput(byTestId<HTMLInputElement>('generate-text-model-input')!, 'manual-model');
        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();

        expect(lastHandoff().model).toBe('manual-model');
        expect(contentValues()).toEqual(['field text', '']);
    });

    it('surfaces a malformed catalog response and keeps the manual field usable', async () => {
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            models: () => jsonResponse({ models: 'not-a-list' })
        });
        await renderDialog();
        await openAdvanced();

        expect(byTestId('generate-text-models-error')!.textContent).toBe(
            'The chat API returned an invalid model catalog response.'
        );
        expect(byTestId<HTMLInputElement>('generate-text-model-input')).not.toBeNull();
    });

    it('cancels a streaming regeneration when the model changes and rejects the late answer', async () => {
        const live = openSseStream();
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () => live.response
        });
        await renderDialog();
        await selectConversation();

        click(byTestId('generate-text-reload-0'));
        await flush();
        expect(byTestId<HTMLButtonElement>('generate-text-reload-0')!.disabled).toBe(true);

        // Text already streamed into the block is the user's to keep.
        live.send({ type: 'delta', delta: 'half an answer' });
        await flush();
        expect(contentValues()).toEqual(['half an answer', '']);

        await openAdvanced();
        setInput(byTestId<HTMLInputElement>('generate-text-model-input')!, 'new-model');
        expect(byTestId<HTMLButtonElement>('generate-text-reload-0')!.disabled).toBe(false);
        // Silent invalidation is neither a provider error nor a user notice.
        expect(byTestId('generate-text-error')).toBeNull();
        expect(byTestId('generate-text-notice')).toBeNull();

        // The aborted stream settles late: its done frame belongs to the old
        // model and the attempt token rejects it.
        live.send({ type: 'done', message: { content: 'stale reply' } });
        await flush();

        // The partial stays; the late authoritative answer does not land.
        expect(contentValues()).toEqual(['half an answer', '']);
    });
});

// ── Stale cancellation / chat transcript persistence ───────────────────────

describe('GenerateTextDialog stale generation invalidation', () => {
    it('cancels a streaming regeneration when the outgoing queue changes, so no stale answer can land', async () => {
        const live = openSseStream();
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () => live.response
        });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });
        await selectConversation();
        click(byTestId('generate-text-reload-0'));
        await flush();
        expect(byTestId<HTMLButtonElement>('generate-text-reload-0')!.disabled).toBe(true);

        // A message edit invalidates the attempt (and overwrites the block).
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'edited while generating');
        expect(byTestId<HTMLButtonElement>('generate-text-reload-0')!.disabled).toBe(false);
        // Silent invalidation is neither a provider error nor a user notice.
        expect(byTestId('generate-text-error')).toBeNull();
        expect(byTestId('generate-text-notice')).toBeNull();

        // Late deltas/done from the aborted stream must not repaint the block.
        live.send({ type: 'delta', delta: 'stale' });
        live.send({ type: 'done', message: { content: 'stale reply' } });
        await flush();

        expect(contentValues()).toEqual(['edited while generating', '']);
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('cancels a streaming attempt when a pending catalog resolves and rejects its late answer', async () => {
        const live = openSseStream();
        let releaseModels: ((response: Response) => void) | null = null;
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            models: () =>
                new Promise<Response>((resolve) => {
                    releaseModels = resolve;
                }),
            sample: () => live.response
        });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });
        await selectConversation();

        click(byTestId('generate-text-reload-0'));
        await flush();
        expect(byTestId<HTMLButtonElement>('generate-text-reload-0')!.disabled).toBe(true);

        // The catalog resolves while the blank-model attempt is in flight.
        expect(releaseModels).not.toBeNull();
        act(() => releaseModels!(modelCatalog(['alpha'], 'resolved-model')));
        await flush();

        expect(byTestId('generate-text-conversations-title')!.textContent).toBe('Conversations (#resolved-model)');
        // The attempt was invalidated silently (no notice and no provider
        // error) and the controls are idle again.
        expect(byTestId<HTMLButtonElement>('generate-text-reload-0')!.disabled).toBe(false);
        expect(byTestId('generate-text-notice')).toBeNull();
        expect(byTestId('generate-text-error')).toBeNull();

        // The abort-ignoring request settles late: its answer belongs to the
        // old effective model and must not land for the new one.
        live.send({ type: 'done', message: { content: 'late stale reply' } });
        await flush();

        expect(contentValues()).toEqual(['seed', '']);
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('keeps the edited queue when the model, conversation or root changes', async () => {
        const fetchMock = stubChatFetch({
            conversations: () =>
                page([
                    { id: 's1', title: 'First chat', updated_at: 2 },
                    { id: 's2', title: 'Second chat', updated_at: 1 }
                ])
        });
        await renderDialog({ initialValue: 'seed' });
        await selectConversation(); // newest first → s1

        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'edited seed');
        click(byTestId('generate-text-add-message'));
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-2')!, 'later block');
        await flush();

        // This is a chat transcript, not a one-shot preview: switching the
        // conversation keeps the blocks already in the queue.
        const search = focusSearch();
        click(search);
        click(byTestId('generate-text-session-option-1'));
        await flush();
        expect(byTestId<HTMLInputElement>('generate-text-session-search')!.value).toBe('Second chat');
        expect(contentValues()).toEqual(['edited seed', '', 'later block']);

        // A model change likewise keeps the transcript.
        await openAdvanced();
        setInput(byTestId<HTMLInputElement>('generate-text-model-input')!, 'other-model');
        expect(contentValues()).toEqual(['edited seed', '', 'later block']);

        // Applying another root keeps the transcript too (selection clears).
        setInput(byTestId<HTMLInputElement>('generate-text-api-root')!, '/');
        pressKey(byTestId('generate-text-api-root')!, 'Enter');
        await flush();
        expect(contentValues()).toEqual(['edited seed', '', 'later block']);

        // The next Generate still hands over the whole queue and root/model.
        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(lastHandoff()).toEqual({
            root: '',
            conversationId: 's1',
            messages: [
                { role: 'assistant', content: 'edited seed' },
                { role: 'assistant', content: '' },
                { role: 'assistant', content: 'later block' }
            ],
            model: 'other-model',
            history: null
        });
        expect(contentValues()).toEqual(['edited seed', '', 'later block']);
    });

    it('hands the resolved model after a catalog retry without touching the queue', async () => {
        let modelAttempts = 0;
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            models: () => {
                modelAttempts += 1;
                return modelAttempts === 1
                    ? jsonResponse({ error: { message: 'models failed' } }, 503)
                    : modelCatalog(['alpha'], 'resolved-model');
            }
        });
        await renderDialog({ initialValue: 'seed' });
        await openAdvanced();
        expect(byTestId('generate-text-models-error')!.textContent).toBe('models failed');
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'No model selected — the server default will be used.'
        );

        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();

        // Generated while the catalog was unavailable: no model is handed over.
        expect(lastHandoff()).toEqual({
            root: CHAT_ASSISTANT_LOCALHOST_ROOT,
            conversationId: 's1',
            messages: [
                { role: 'assistant', content: 'seed' },
                { role: 'assistant', content: '' }
            ],
            history: null
        });

        // Retrying resolves a server default model; the queue is unchanged.
        click(byTestId('generate-text-models-retry'));
        await flush();

        expect(modelAttempts).toBe(2);
        expect(byTestId('generate-text-models-error')).toBeNull();
        expect(byTestId('generate-text-model-status')!.textContent).toBe('Using server default model: resolved-model');
        expect(contentValues()).toEqual(['seed', '']);

        // The next handoff carries the resolved model and the same queue.
        click(byTestId('generate-text-generate'));
        await flush();
        expect(lastHandoff()).toEqual({
            root: CHAT_ASSISTANT_LOCALHOST_ROOT,
            conversationId: 's1',
            messages: [
                { role: 'assistant', content: 'seed' },
                { role: 'assistant', content: '' }
            ],
            model: 'resolved-model',
            history: null
        });
    });
});

// ── Per-chatbox history ─────────────────────────────────────────────────────

describe('GenerateTextDialog chat history', () => {
    it('restores the saved history verbatim on open and never PUTs an untouched transcript', async () => {
        const fetchMock = stubChatFetch({
            conversations: () => page([]),
            history: () =>
                historyResponse(
                    '7:0',
                    [
                        { role: 'assistant', content: 'first stored' },
                        { role: 'assistant', content: 'second stored' },
                        { role: 'assistant', content: 'third stored' }
                    ],
                    '2026-01-01T00:00:00.000Z'
                )
        });
        const { onAccept } = await renderDialog({
            initialValue: 'current field value',
            workflowId: 'wf-1',
            chatboxKey: '7:0'
        });

        // The history GET is the FIRST request and targets the Comfy root with
        // the chatbox key encoded as one path segment.
        expect(urls(fetchMock)[0]).toBe(`${HISTORY_BASE}/workflows/wf-1/chat/7%3A0`);
        // The saved array replaces the seed verbatim (the current field value is
        // NOT injected into a stored transcript).
        expect(contentValues()).toEqual(['first stored', 'second stored', 'third stored']);
        // The hydration must not clobber the server copy with a PUT.
        expect(historyPuts(fetchMock)).toEqual([]);
        // Restored blocks are choosable like any other.
        expect(byTestId<HTMLButtonElement>('generate-text-choose-2')!.disabled).toBe(false);
        click(byTestId('generate-text-choose-2'));
        expect(onAccept).toHaveBeenCalledTimes(1);
        expect(onAccept).toHaveBeenCalledWith('third stored');
    });

    it('debounces one PUT with the full array and flushes a pending save before choosing', async () => {
        vi.useFakeTimers();
        const fetchMock = stubChatFetch({
            conversations: () => page([]),
            history: (_url, init) =>
                init.method === 'PUT'
                    ? historyResponse(
                          '7:0',
                          (
                              JSON.parse(String(init.body)) as {
                                  messages: Array<{ role: 'assistant' | 'user'; content: string }>;
                              }
                          ).messages,
                          'saved'
                      )
                    : historyResponse('7:0', [], null)
        });
        const { onAccept } = await renderDialog({
            initialValue: 'seed',
            workflowId: 'wf-1',
            chatboxKey: '7:0'
        });

        // The initial two-block seed is the baseline, not an edit.
        expect(historyPuts(fetchMock)).toEqual([]);

        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'edited seed');
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });
        // Still inside the debounce window: nothing has been saved.
        expect(historyPuts(fetchMock)).toEqual([]);

        act(() => {
            vi.advanceTimersByTime(CHAT_HISTORY_SAVE_DELAY_MS);
        });
        await flush();
        expect(historyPuts(fetchMock)).toEqual([
            {
                messages: [
                    { role: 'assistant', content: 'edited seed' },
                    { role: 'assistant', content: '' }
                ]
            }
        ]);

        // A choose within the debounce window awaits the flushed save before
        // invoking the parent (whose revision refetch must see the new array).
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-1')!, 'typed block');
        click(byTestId('generate-text-choose-1'));
        expect(onAccept).not.toHaveBeenCalled();
        await flush();
        expect(onAccept).toHaveBeenCalledWith('typed block');

        expect(historyPuts(fetchMock)).toHaveLength(2);
        expect(historyPuts(fetchMock)[1]).toEqual({
            messages: [
                { role: 'assistant', content: 'edited seed' },
                { role: 'assistant', content: 'typed block' }
            ]
        });
    });

    it('surfaces a failed history read without blocking generation and disables saving', async () => {
        vi.useFakeTimers();
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            history: () => jsonResponse({ error: 'history down' }, 503)
        });
        await renderDialog({ initialValue: 'seed', workflowId: 'wf-1', chatboxKey: '7:0' });

        expect(byTestId('generate-text-history-error')!.textContent).toBe(
            'Chat history could not be loaded: history down'
        );
        expect(byTestId('generate-text-history-error')!.getAttribute('role')).toBe('alert');

        // Handoff is unaffected by the history failure, but it must NOT carry
        // history coordinates: the field owner would otherwise overwrite a
        // stored array this dialog never read.
        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(lastHandoff()).toEqual({
            root: CHAT_ASSISTANT_LOCALHOST_ROOT,
            conversationId: 's1',
            messages: [
                { role: 'assistant', content: 'seed' },
                { role: 'assistant', content: '' }
            ],
            history: null
        });

        // No PUT is attempted after a failed read (the seed must not overwrite
        // a history the server may still hold).
        act(() => {
            vi.advanceTimersByTime(CHAT_HISTORY_SAVE_DELAY_MS);
        });
        await flush();
        expect(historyPuts(fetchMock)).toEqual([]);
    });

    it('surfaces a failed save without dropping the edited transcript', async () => {
        vi.useFakeTimers();
        const fetchMock = stubChatFetch({
            conversations: () => page([]),
            history: (_url, init) =>
                init.method === 'PUT'
                    ? jsonResponse({ error: 'save denied' }, 503)
                    : historyResponse('7:0', [], null)
        });
        await renderDialog({ initialValue: 'seed', workflowId: 'wf-1', chatboxKey: '7:0' });

        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'local edit');
        act(() => {
            vi.advanceTimersByTime(CHAT_HISTORY_SAVE_DELAY_MS);
        });
        await flush();

        expect(historyPuts(fetchMock)).toHaveLength(1);
        expect(byTestId('generate-text-history-error')!.textContent).toBe(
            'Chat history could not be saved: save denied'
        );
        // The local transcript keeps the edit; only persistence failed.
        expect(contentValues()).toEqual(['local edit', '']);
    });

    it('saves an edit typed while the initial history read is still in flight', async () => {
        vi.useFakeTimers();
        let releaseHistory: ((response: Response) => void) | null = null;
        const fetchMock = stubChatFetch({
            conversations: () => page([]),
            history: (_url, init) =>
                init.method === 'PUT'
                    ? historyResponse(
                          '7:0',
                          (
                              JSON.parse(String(init.body)) as {
                                  messages: Array<{ role: 'assistant' | 'user'; content: string }>;
                              }
                          ).messages,
                          'saved'
                      )
                    : new Promise<Response>((resolve) => {
                          releaseHistory = resolve;
                      })
        });
        await renderDialog({ initialValue: 'seed', workflowId: 'wf-1', chatboxKey: '7:0' });

        // The GET is unresolved; this is still the two-block seed.
        expect(contentValues()).toEqual(['seed', '']);

        // The user types while the read is in flight. The baseline must remain
        // the MOUNT-TIME seed (not this edited snapshot).
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'typed during load');
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });
        expect(historyPuts(fetchMock)).toEqual([]);

        // The read resolves empty; the edit survives and is a real change
        // against the seed, so the debounce PUTs it.
        expect(releaseHistory).not.toBeNull();
        act(() => releaseHistory!(historyResponse('7:0', [], null)));
        await flush();
        expect(contentValues()).toEqual(['typed during load', '']);
        expect(historyPuts(fetchMock)).toEqual([]);

        act(() => {
            vi.advanceTimersByTime(CHAT_HISTORY_SAVE_DELAY_MS);
        });
        await flush();
        expect(historyPuts(fetchMock)).toEqual([
            {
                messages: [
                    { role: 'assistant', content: 'typed during load' },
                    { role: 'assistant', content: '' }
                ]
            }
        ]);
    });
});

describe('GenerateTextDialog focus', () => {
    it('focuses the panel on open, contains Tab, and restores the trigger on close', async () => {
        stubChatFetch({ conversations: () => page([]) });
        const trigger = document.createElement('button');
        trigger.textContent = 'Open generation';
        document.body.appendChild(trigger);
        trigger.focus();
        expect(document.activeElement).toBe(trigger);

        act(() =>
            root.render(
                <GenerateTextDialog
                    initialValue="focus seed"
                    onAccept={() => undefined}
                    onClose={() => undefined}
                    onGenerateToField={() => undefined}
                />
            )
        );
        await flush();

        // The collapsed root input is no longer a visible initial target, so
        // the panel itself receives focus (Tab then enters at Close).
        const panel = byTestId('generate-text-panel')!;
        expect(panel.getAttribute('role')).toBe('dialog');
        expect(document.activeElement).toBe(panel);

        // First/last enabled focusables: the header close control and the "+"
        // add-message button (Generate is disabled until a target exists; blank
        // blocks cannot be chosen).
        const close = container.querySelector<HTMLButtonElement>('[aria-label="Close text generation dialog"]')!;
        const add = byTestId<HTMLButtonElement>('generate-text-add-message')!;

        act(() => add.focus());
        pressKey(add, 'Tab');
        expect(document.activeElement).toBe(close);

        act(() => close.focus());
        act(() =>
            close.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'Tab',
                    shiftKey: true,
                    bubbles: true,
                    cancelable: true
                })
            )
        );
        expect(document.activeElement).toBe(add);

        // Unmounting the (parent-owned) dialog returns focus to its trigger.
        act(() => root.render(null));
        expect(document.activeElement).toBe(trigger);
        document.body.removeChild(trigger);
    });
});

// ── Close semantics ─────────────────────────────────────────────────────────

describe('GenerateTextDialog close semantics', () => {
    it('header close dismisses without accepting anything', async () => {
        stubChatFetch({ conversations: () => page([]) });
        const { onAccept, onClose } = await renderDialog({ initialValue: 'untouched' });

        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'changed locally');
        click(container.querySelector('[aria-label="Close text generation dialog"]'));

        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('backdrop click closes without accepting', async () => {
        stubChatFetch({ conversations: () => page([]) });
        const { onAccept, onClose } = await renderDialog();

        click(byTestId('generate-text-dialog'));
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('Escape dismisses without accepting', async () => {
        stubChatFetch({ conversations: () => page([]) });
        const { onAccept, onClose } = await renderDialog();

        pressKey(byTestId('generate-text-session-search')!, 'Escape');
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onAccept).not.toHaveBeenCalled();
    });
});
