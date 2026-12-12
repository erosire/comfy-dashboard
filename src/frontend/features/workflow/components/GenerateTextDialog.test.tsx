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
    CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR,
    CHAT_ASSISTANT_LOCALHOST_ROOT,
    CHAT_ASSISTANT_MODEL_STORAGE_KEY,
    CHAT_ASSISTANT_ROOT_STORAGE_KEY,
    SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2,
    chatAssistantServerHint,
    persistChatAssistantModel,
    persistChatAssistantRoot
} from '../../../api';
import { CHAT_HISTORY_SAVE_DELAY_MS, GenerateTextDialog } from './GenerateTextDialog';
import { resolveBaseUrl } from '../../../config';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// The Comfy dashboard root the dialog resolves for history calls in jsdom
// (loopback host → localhost preset, `?baseUrl=` override absent).
const HISTORY_BASE = resolveBaseUrl();

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    localStorage.clear();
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
        if (url.endsWith('/sample')) {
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
        workflowId?: string;
        chatboxKey?: string;
        historyBaseUrl?: string;
    } = {}
) => {
    const onAccept = overrides.onAccept ?? vi.fn();
    const onClose = overrides.onClose ?? vi.fn();
    act(() =>
        root.render(
            <GenerateTextDialog
                initialValue={overrides.initialValue ?? 'field text'}
                onAccept={onAccept}
                onClose={onClose}
                workflowId={overrides.workflowId}
                chatboxKey={overrides.chatboxKey}
                historyBaseUrl={overrides.historyBaseUrl}
            />
        )
    );
    await flush();
    return { onAccept, onClose };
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
        .filter((call) => String(call[0]).endsWith('/sample'))
        .map((call) => JSON.parse(String((call[1] as RequestInit).body)));

const sampleBody = (fetchMock: ReturnType<typeof stubChatFetch>) => {
    const bodies = sampleBodies(fetchMock);
    return bodies[bodies.length - 1]!;
};

const urls = (fetchMock: ReturnType<typeof stubChatFetch>) => fetchMock.mock.calls.map((call) => String(call[0]));

const sampleCalls = (fetchMock: ReturnType<typeof stubChatFetch>) =>
    fetchMock.mock.calls.filter((call) => String(call[0]).endsWith('/sample'));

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

    it('applies, persists, reloads and samples through the same-origin root /', async () => {
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Same-origin chat', updated_at: 1 }]),
            sample: () => jsonResponse({ message: { content: 'same-origin reply' } })
        });
        await renderDialog();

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

        // Selection and sample use the same same-origin root; no thread lookup
        // exists at all.
        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`,
            '/health',
            '/conversations?limit=100',
            '/models',
            '/conversations/s1/sample'
        ]);
        // Chat-style: the reply is appended as a new assistant block.
        expect(contentValues()).toEqual(['field text', '', 'same-origin reply']);
        expect(roleValues()).toEqual(['assistant', 'assistant', 'assistant']);

        // A fresh dialog (the real next-open/reload path) reads the sentinel
        // back from storage and lists the same-origin roster first.
        const reloadContainer = document.createElement('div');
        document.body.appendChild(reloadContainer);
        const reloadRoot = createRoot(reloadContainer);
        act(() =>
            reloadRoot.render(
                <GenerateTextDialog initialValue="reloaded" onAccept={() => undefined} onClose={() => undefined} />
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
            '/conversations/s1/sample',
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
        // 3 visible rows (3 × 1.4em + 6px padding) up to 6 (6 × 1.4em + 6px).
        const styles = window.getComputedStyle(textarea);
        expect(styles.minHeight).toBe('calc(4.2em + 6px)');
        expect(styles.maxHeight).toBe('calc(8.4em + 6px)');
    });
});

// ── Generation / choose ─────────────────────────────────────────────────────

describe('GenerateTextDialog generation', () => {
    it('appends each reply as a new assistant block and each block arrow chooses exactly its content', async () => {
        const samples = ['first reply', 'second reply'];
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () => {
                const content = samples.shift();
                return jsonResponse({
                    conversation_id: 's1',
                    message: { content, model: 'test-model' }
                });
            }
        });
        const { onAccept, onClose } = await renderDialog({ initialValue: 'field text' });

        await selectConversation();

        // First generation: the request body holds the client-owned queue only —
        // both seeded blocks, no thread id, no model when none is effective — and
        // the reply is appended rather than shown in a separate preview.
        click(byTestId('generate-text-generate'));
        await flush();

        expect(sampleBody(fetchMock)).toEqual({
            messages: [
                { role: 'assistant', content: 'field text' },
                { role: 'assistant', content: '' }
            ]
        });
        expect(contentValues()).toEqual(['field text', '', 'first reply']);
        expect(roleValues()).toEqual(['assistant', 'assistant', 'assistant']);
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe('1 conversation loaded.');
        expect(onAccept).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();

        // "→" on the reply chooses exactly that block.
        click(byTestId('generate-text-choose-2'));
        expect(onAccept).toHaveBeenCalledTimes(1);
        expect(onAccept).toHaveBeenCalledWith('first reply');

        // A second generation sends the whole queue and appends another block;
        // its arrow reports the newest one.
        click(byTestId('generate-text-generate'));
        await flush();
        expect(sampleBodies(fetchMock)[1]).toEqual({
            messages: [
                { role: 'assistant', content: 'field text' },
                { role: 'assistant', content: '' },
                { role: 'assistant', content: 'first reply' }
            ]
        });
        expect(contentValues()).toEqual(['field text', '', 'first reply', 'second reply']);
        click(byTestId('generate-text-choose-3'));
        expect(onAccept).toHaveBeenLastCalledWith('second reply');
        expect(onAccept).toHaveBeenCalledTimes(2);
    });

    it('chooses an edited block by its own arrow even before any generation', async () => {
        stubChatFetch({ conversations: () => page([]) });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });

        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'edited seed');
        click(byTestId('generate-text-choose-0'));

        expect(onAccept).toHaveBeenCalledTimes(1);
        expect(onAccept).toHaveBeenCalledWith('edited seed');
    });

    it('scrolls the newly appended assistant block into view', async () => {
        const scrollIntoView = vi.fn();
        const original = (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
        (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView = scrollIntoView;
        try {
            stubChatFetch({
                conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
                sample: () => jsonResponse({ message: { content: 'visible reply' } })
            });
            await renderDialog();
            await selectConversation();
            scrollIntoView.mockClear();

            click(byTestId('generate-text-generate'));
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

    it('keeps a single submission in flight and ignores repeat activations', async () => {
        let sampleCallsCount = 0;
        let resolveSample: ((response: Response) => void) | null = null;
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () =>
                new Promise<Response>((resolve) => {
                    sampleCallsCount += 1;
                    resolveSample = resolve;
                })
        });
        await renderDialog();
        await selectConversation();

        click(byTestId('generate-text-generate'));
        await flush();

        const generate = byTestId<HTMLButtonElement>('generate-text-generate')!;
        expect(generate.disabled).toBe(true);
        expect(generate.textContent).toBe('Generating…');
        expect(contentValues()).toEqual(['field text', '']);

        // A second activation while in flight must not fetch again.
        click(generate);
        await flush();
        expect(sampleCallsCount).toBe(1);
        expect(sampleCalls(fetchMock)).toHaveLength(1);

        expect(resolveSample).not.toBeNull();
        act(() => resolveSample!(jsonResponse({ message: { content: 'single reply' } })));
        await flush();

        expect(contentValues()).toEqual(['field text', '', 'single reply']);
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.textContent).toBe('Generate');
    });

    it('keeps the newer attempt pending when an older abort-ignoring attempt settles', async () => {
        const pending: Array<(response: Response) => void> = [];
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () =>
                new Promise<Response>((resolve) => {
                    // Deliberately ignore init.signal: attempt A keeps its
                    // promise after invalidation, and attempt B resolves only
                    // when this test says so.
                    pending.push(resolve);
                })
        });
        await renderDialog();
        await selectConversation();

        // Attempt A starts and hangs.
        click(byTestId('generate-text-generate'));
        await flush();
        expect(pending).toHaveLength(1);

        // A message edit cancels A; start B before A settles.
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'edited seed');
        await flush();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(pending).toHaveLength(2);
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);

        // A settles late with valid-looking content. Its finally block must not
        // clear B's in-flight controls and its reply must never be appended.
        act(() =>
            pending[0](
                jsonResponse({
                    conversation_id: 's1',
                    message: { content: 'late A reply' }
                })
            )
        );
        await flush();

        expect(contentValues()).toEqual(['edited seed', '']);
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.textContent).toBe('Generating…');

        // B alone can finish the attempt and append its reply.
        act(() =>
            pending[1](
                jsonResponse({
                    conversation_id: 's1',
                    message: { content: 'B reply' }
                })
            )
        );
        await flush();

        expect(contentValues()).toEqual(['edited seed', '', 'B reply']);
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
    });

    it('rejects an empty 200 answer without appending a blank block or blanking the field', async () => {
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () => jsonResponse({ message: { content: '' } })
        });
        const { onAccept } = await renderDialog({ initialValue: 'keep this' });
        await selectConversation();

        click(byTestId('generate-text-generate'));
        await flush();

        expect(byTestId('generate-text-error')!.textContent).toBe(
            'The chat API returned an invalid generation response.'
        );
        expect(contentValues()).toEqual(['keep this', '']);
        // The seeded field text is still intact in the dialog.
        expect(byTestId<HTMLTextAreaElement>('generate-text-content-0')!.value).toBe('keep this');
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('requires a selected conversation and surfaces a sample error', async () => {
        let attempts = 0;
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () => {
                attempts += 1;
                return attempts === 1
                    ? jsonResponse({ error: { message: 'sample failed' } }, 500)
                    : jsonResponse({ message: { content: 'recovered reply' } });
            }
        });
        await renderDialog();

        // No conversation → Generate is disabled and explains why.
        const generate = byTestId<HTMLButtonElement>('generate-text-generate')!;
        expect(generate.disabled).toBe(true);
        expect(generate.title).toBe('Choose a chat conversation first');

        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();

        expect(byTestId('generate-text-error')!.textContent).toBe('sample failed');
        expect(contentValues()).toEqual(['field text', '']);

        // Retrying after a failure works and appends the reply.
        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-error')).toBeNull();
        expect(contentValues()).toEqual(['field text', '', 'recovered reply']);
    });
});

// ── Regeneration ────────────────────────────────────────────────────────────

describe('GenerateTextDialog regeneration', () => {
    it('regenerates one assistant block from the blocks BEFORE it and leaves later blocks untouched', async () => {
        const replies = ['generated one', 'regenerated one', 'later reply'];
        let call = 0;
        let releaseRegeneration: ((response: Response) => void) | null = null;
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () => {
                call += 1;
                if (call === 2) {
                    return new Promise<Response>((resolve) => {
                        releaseRegeneration = resolve;
                    });
                }
                return jsonResponse({ message: { content: replies[call - 1] } });
            }
        });
        await renderDialog({ initialValue: 'seed' });
        await selectConversation();

        // Seed → generated one appended as block 3.
        click(byTestId('generate-text-generate'));
        await flush();
        expect(contentValues()).toEqual(['seed', '', 'generated one']);

        // Add a later assistant block that must survive the regeneration.
        click(byTestId('generate-text-add-message'));
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-3')!, 'later block');

        // Regenerate the generated block: the payload is EXACTLY the prefix
        // before it (both seeds).
        click(byTestId('generate-text-reload-2'));
        await flush();
        expect(byTestId('generate-text-regenerating')!.textContent).toBe('Regenerating message 3…');
        expect(sampleBodies(fetchMock)[1]).toEqual({
            messages: [
                { role: 'assistant', content: 'seed' },
                { role: 'assistant', content: '' }
            ]
        });

        expect(releaseRegeneration).not.toBeNull();
        act(() => releaseRegeneration!(jsonResponse({ message: { content: 'regenerated one' } })));
        await flush();

        expect(byTestId('generate-text-regenerating')).toBeNull();
        expect(contentValues()).toEqual(['seed', '', 'regenerated one', 'later block']);
        // Only one assistant block was rewritten, not appended.
        expect(roleValues()).toEqual(['assistant', 'assistant', 'assistant', 'assistant']);

        // Regenerating the first block sends an empty context.
        click(byTestId('generate-text-reload-0'));
        await flush();
        expect(sampleBodies(fetchMock)[2]).toEqual({ messages: [] });
        expect(contentValues()).toEqual(['later reply', '', 'regenerated one', 'later block']);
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

    it('blocks a regeneration while a generation is already in flight', async () => {
        let resolveSample: ((response: Response) => void) | null = null;
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () =>
                new Promise<Response>((resolve) => {
                    resolveSample = resolve;
                })
        });
        await renderDialog({ initialValue: 'seed' });
        await selectConversation();

        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId<HTMLButtonElement>('generate-text-reload-0')!.disabled).toBe(true);

        // Dispatch still clicks nothing on a disabled button.
        click(byTestId('generate-text-reload-0'));
        await flush();
        expect(sampleCalls(fetchMock)).toHaveLength(1);

        act(() => resolveSample!(jsonResponse({ message: { content: 'single reply' } })));
        await flush();
        expect(contentValues()).toEqual(['seed', '', 'single reply']);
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
        expect(sampleBody(fetchMock).model).toBe('alpha');

        // Selecting the conversation/default entry clears the override and is
        // effective immediately too.
        await chooseModelByLabel('Server default: beta');
        expect(byTestId<HTMLInputElement>('generate-text-model-input')!.value).toBe('');
        expect(byTestId('generate-text-model-status')!.textContent).toBe('Using server default model: beta');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();

        click(byTestId('generate-text-generate'));
        await flush();
        expect(sampleBody(fetchMock).model).toBe('beta');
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
        expect(sampleBody(fetchMock).model).toBe('model-two');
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
        expect(sampleBody(fetchMock).model).toBe('manual-model');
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
        expect(sampleBody(fetchMock).model).toBe('conversation-model');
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
        expect(contentValues()).toEqual(['field text', '', 'early reply']);
        expect(sampleBody(fetchMock).model).toBe('conversation-model');

        // A failing reload replaces the loading state with an error + retry.
        expect(releaseModels).not.toBeNull();
        act(() => releaseModels!(jsonResponse({ error: { message: 'models failed' } }, 503)));
        await flush();
        expect(byTestId('generate-text-models-loading')).toBeNull();
        expect(byTestId('generate-text-models-error')!.textContent).toBe('models failed');
        // The already-appended reply survives a catalog failure.
        expect(contentValues()).toEqual(['field text', '', 'early reply']);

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

        expect(sampleBody(fetchMock).model).toBe('manual-model');
        expect(contentValues()).toEqual(['field text', '', 'manual reply']);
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

    it('cancels an in-flight generation when the model changes and rejects the late answer', async () => {
        let resolveSample: ((response: Response) => void) | null = null;
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () =>
                new Promise<Response>((resolve) => {
                    // Ignores abort on purpose: a late answer must still be
                    // rejected after the model changed.
                    resolveSample = resolve;
                })
        });
        await renderDialog();
        await selectConversation();

        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);

        await openAdvanced();
        setInput(byTestId<HTMLInputElement>('generate-text-model-input')!, 'new-model');
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
        // Silent invalidation is neither a provider error nor a user notice.
        expect(byTestId('generate-text-error')).toBeNull();
        expect(byTestId('generate-text-notice')).toBeNull();

        expect(resolveSample).not.toBeNull();
        act(() => resolveSample!(jsonResponse({ message: { content: 'stale reply' } })));
        await flush();

        expect(contentValues()).toEqual(['field text', '']);
    });
});

// ── Stale cancellation / chat transcript persistence ───────────────────────

describe('GenerateTextDialog stale generation invalidation', () => {
    it('cancels an in-flight generation when the outgoing queue changes, so no stale answer can land', async () => {
        let resolveSample: ((response: Response) => void) | null = null;
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () =>
                new Promise<Response>((resolve) => {
                    // Ignores abort on purpose: a late answer must still be
                    // rejected after the inputs changed.
                    resolveSample = resolve;
                })
        });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });
        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);

        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'edited while generating');
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
        // Silent invalidation is neither a provider error nor a user notice.
        expect(byTestId('generate-text-error')).toBeNull();
        expect(byTestId('generate-text-notice')).toBeNull();

        expect(resolveSample).not.toBeNull();
        act(() => resolveSample!(jsonResponse({ message: { content: 'stale reply' } })));
        await flush();

        expect(contentValues()).toEqual(['edited while generating', '']);
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('cancels an in-flight attempt when a pending catalog resolves and rejects its late answer', async () => {
        let releaseModels: ((response: Response) => void) | null = null;
        let resolveSample: ((response: Response) => void) | null = null;
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            models: () =>
                new Promise<Response>((resolve) => {
                    releaseModels = resolve;
                }),
            sample: () =>
                new Promise<Response>((resolve) => {
                    // Ignores abort on purpose: the attempt started with the
                    // blank model must still be rejected after the catalog
                    // resolved a different effective model.
                    resolveSample = resolve;
                })
        });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });
        await selectConversation();

        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);

        // The catalog resolves while the blank-model attempt is in flight.
        expect(releaseModels).not.toBeNull();
        act(() => releaseModels!(modelCatalog(['alpha'], 'resolved-model')));
        await flush();

        expect(byTestId('generate-text-conversations-title')!.textContent).toBe('Conversations (#resolved-model)');
        // The attempt was invalidated silently (no notice and no provider
        // error) and the controls are idle again.
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
        expect(byTestId('generate-text-notice')).toBeNull();
        expect(byTestId('generate-text-error')).toBeNull();

        // The abort-ignoring request settles late: its answer belongs to the
        // old effective model and must not land for the new one.
        expect(resolveSample).not.toBeNull();
        act(() => resolveSample!(jsonResponse({ message: { content: 'late stale reply' } })));
        await flush();

        expect(contentValues()).toEqual(['seed', '']);
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('keeps already-generated assistant blocks when the model, conversation or root changes', async () => {
        let call = 0;
        const replies = ['first reply', 'second reply'];
        const fetchMock = stubChatFetch({
            conversations: () =>
                page([
                    { id: 's1', title: 'First chat', updated_at: 2 },
                    { id: 's2', title: 'Second chat', updated_at: 1 }
                ]),
            sample: () => {
                const content = replies[call];
                call += 1;
                return jsonResponse({ message: { content } });
            }
        });
        await renderDialog({ initialValue: 'seed' });
        await selectConversation(); // newest first → s1
        click(byTestId('generate-text-generate'));
        await flush();
        expect(contentValues()).toEqual(['seed', '', 'first reply']);

        // This is a chat transcript, not a one-shot preview: switching the
        // conversation keeps the blocks already in the queue.
        const search = focusSearch();
        click(search);
        click(byTestId('generate-text-session-option-1'));
        await flush();
        expect(byTestId<HTMLInputElement>('generate-text-session-search')!.value).toBe('Second chat');
        expect(contentValues()).toEqual(['seed', '', 'first reply']);

        // A model change likewise keeps the transcript.
        await openAdvanced();
        setInput(byTestId<HTMLInputElement>('generate-text-model-input')!, 'other-model');
        expect(contentValues()).toEqual(['seed', '', 'first reply']);

        // Applying another root keeps the transcript too.
        setInput(byTestId<HTMLInputElement>('generate-text-api-root')!, '/');
        pressKey(byTestId('generate-text-api-root')!, 'Enter');
        await flush();
        expect(contentValues()).toEqual(['seed', '', 'first reply']);

        // The next generation still sends the whole queue.
        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(sampleBody(fetchMock)).toEqual({
            messages: [
                { role: 'assistant', content: 'seed' },
                { role: 'assistant', content: '' },
                { role: 'assistant', content: 'first reply' }
            ],
            model: 'other-model'
        });
        expect(contentValues()).toEqual(['seed', '', 'first reply', 'second reply']);
    });

    it('keeps an appended reply when a catalog retry resolves a different effective model', async () => {
        let modelAttempts = 0;
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            models: () => {
                modelAttempts += 1;
                return modelAttempts === 1
                    ? jsonResponse({ error: { message: 'models failed' } }, 503)
                    : modelCatalog(['alpha'], 'resolved-model');
            },
            sample: () => jsonResponse({ message: { content: 'reply before catalog' } })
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

        // Generated while the catalog was unavailable: no model was sent.
        expect(sampleBodies(fetchMock)[0]).toEqual({
            messages: [
                { role: 'assistant', content: 'seed' },
                { role: 'assistant', content: '' }
            ]
        });
        expect(contentValues()).toEqual(['seed', '', 'reply before catalog']);

        // Retrying resolves a server default model; the already-appended reply
        // remains in the chat transcript.
        click(byTestId('generate-text-models-retry'));
        await flush();

        expect(modelAttempts).toBe(2);
        expect(byTestId('generate-text-models-error')).toBeNull();
        expect(byTestId('generate-text-model-status')!.textContent).toBe('Using server default model: resolved-model');
        expect(contentValues()).toEqual(['seed', '', 'reply before catalog']);

        // The next generation sends the resolved model and the whole queue.
        click(byTestId('generate-text-generate'));
        await flush();
        expect(sampleBodies(fetchMock)[1]).toEqual({
            messages: [
                { role: 'assistant', content: 'seed' },
                { role: 'assistant', content: '' },
                { role: 'assistant', content: 'reply before catalog' }
            ],
            model: 'resolved-model'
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
            history: () => jsonResponse({ error: 'history down' }, 503),
            sample: () => jsonResponse({ message: { content: 'still generated' } })
        });
        await renderDialog({ initialValue: 'seed', workflowId: 'wf-1', chatboxKey: '7:0' });

        expect(byTestId('generate-text-history-error')!.textContent).toBe(
            'Chat history could not be loaded: history down'
        );
        expect(byTestId('generate-text-history-error')!.getAttribute('role')).toBe('alert');

        // Generation is unaffected by the history failure.
        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(contentValues()).toEqual(['seed', '', 'still generated']);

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
                <GenerateTextDialog initialValue="focus seed" onAccept={() => undefined} onClose={() => undefined} />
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
