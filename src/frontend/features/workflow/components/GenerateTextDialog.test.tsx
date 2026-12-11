// GenerateTextDialog tests.
//
// The harness renders the REAL dialog with a routed fetch mock (no network) and
// pins the accepted UX contract:
//   - the field value is copied into one initial user message,
//   - the fixed 5182 chat-assistant root is preset, GET /health verifies the
//     server identity before conversations/models, and the root can be applied
//     (normalized + persisted under v3) and reloaded in the same dialog;
//     generic-harness and reserved-5181 roots are refused with actionable copy,
//   - conversation search filters title/id with an accessible combobox and
//     ArrowUp/ArrowDown/Enter/Escape handling, and selection enables generation
//     immediately (the server resolves threads internally),
//   - the client-owned message array supports both roles, add and remove (all),
//   - Model is a labelled input+datalist between Conversation and Messages with
//     loading/error/retry, explicit-override precedence, conversation-model
//     following and the "Use conversation model" reset,
//   - Generate is single-flight/abortable, sends the effective model when
//     nonblank, previews `message.content`, and Accept reports EXACTLY that
//     content; Cancel/backdrop/Escape never accept.

import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR,
    CHAT_ASSISTANT_LAN_ROOT,
    CHAT_ASSISTANT_LOCALHOST_ROOT,
    CHAT_ASSISTANT_MODEL_STORAGE_KEY,
    CHAT_ASSISTANT_ROOT_STORAGE_KEY,
    SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2,
    chatAssistantServerHint,
    persistChatAssistantModel,
    persistChatAssistantRoot
} from '../../../api';
import { GenerateTextDialog } from './GenerateTextDialog';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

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

const modelCatalog = (
    models: string[],
    defaultModel?: string
): Response =>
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
 * Route the dialog's four calls by URL: health identity, conversations, models,
 * then sample. Health defaults to a valid chat-assistant identity and
 * conversations/models default to a small deterministic fixture; a test that
 * never generates can omit the sample handler entirely and any unexpected
 * request throws immediately. There is no /threads, /definition, /sessions or
 * /v1/harness route: those requests are contract violations and fail the test
 * loudly.
 */
const stubChatFetch = (handlers: {
    health?: FetchHandler;
    conversations?: FetchHandler;
    models?: FetchHandler;
    sample?: FetchHandler;
}) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const request = init ?? {};
        if (url.endsWith('/health')) {
            return handlers.health ? handlers.health(url, request) : healthResponse();
        }
        if (url.endsWith('/models')) {
            return handlers.models
                ? handlers.models(url, request)
                : modelCatalog([]);
        }
        if (url.endsWith('/sample')) {
            if (!handlers.sample) throw new Error(`unexpected sample fetch: ${url}`);
            return handlers.sample(url, request);
        }
        if (url.includes('/conversations?')) {
            return handlers.conversations ? handlers.conversations(url, request) : page([]);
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

const renderDialog = async (overrides: {
    initialValue?: string;
    onAccept?: (content: string) => void;
    onClose?: () => void;
} = {}) => {
    const onAccept = overrides.onAccept ?? vi.fn();
    const onClose = overrides.onClose ?? vi.fn();
    act(() =>
        root.render(
            <GenerateTextDialog
                initialValue={overrides.initialValue ?? 'field text'}
                onAccept={onAccept}
                onClose={onClose}
            />
        )
    );
    await flush();
    return { onAccept, onClose };
};

const byTestId = <T extends Element = HTMLElement>(testId: string): T | null =>
    container.querySelector<T>(`[data-testid="${testId}"]`);

const click = (element: Element | null) => {
    expect(element).not.toBeNull();
    act(() => element!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
};

const setInput = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const prototype =
        element instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(prototype.prototype, 'value')!.set!;
    setter.call(element, value);
    act(() => element.dispatchEvent(new Event('input', { bubbles: true })));
};

const setSelect = (element: HTMLSelectElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    setter.call(element, value);
    act(() => element.dispatchEvent(new Event('change', { bubbles: true })));
};

const pressKey = (element: Element, key: string) => {
    act(() =>
        element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    );
};

const focusSearch = () => {
    const search = byTestId<HTMLInputElement>('generate-text-session-search')!;
    act(() => search.focus());
    return search;
};

/** Select a visible conversation and let the (now synchronous) state settle. */
const selectConversation = async (index = 0) => {
    focusSearch();
    const option = byTestId(`generate-text-session-option-${index}`);
    expect(option).not.toBeNull();
    act(() => option!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    click(option);
    await flush();
};

const sampleBody = (fetchMock: ReturnType<typeof stubChatFetch>) => {
    const sampleCalls = fetchMock.mock.calls.filter((call) =>
        String(call[0]).endsWith('/sample')
    );
    const sampleCall = sampleCalls[sampleCalls.length - 1]!;
    return JSON.parse(String((sampleCall[1] as RequestInit).body)) as {
        messages: Array<{ role: string; content: string }>;
        model?: string;
    };
};

const urls = (fetchMock: ReturnType<typeof stubChatFetch>) =>
    fetchMock.mock.calls.map((call) => String(call[0]));

// ── Initial state / API root ────────────────────────────────────────────────

describe('GenerateTextDialog initial state', () => {
    it('seeds one user message with the field value and presets the loopback chat-assistant root', async () => {
        const fetchMock = stubChatFetch({ conversations: () => page([]) });
        const { onAccept, onClose } = await renderDialog({ initialValue: 'copied field value' });

        const dialog = container.querySelector('[role="dialog"]');
        expect(dialog).not.toBeNull();
        expect(dialog!.getAttribute('aria-modal')).toBe('true');

        // Root preset for a localhost page, already listed once on open, with
        // the model catalog fetched from the same chat-assistant root.
        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(
            CHAT_ASSISTANT_LOCALHOST_ROOT
        );
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
        expect(
            urls(fetchMock).some((url) =>
                /\/v1\/harness|\/sessions|\/threads|\/definition/.test(url)
            )
        ).toBe(false);
        expect(urls(fetchMock).some((url) => url.includes('comfy.erosire.com'))).toBe(false);
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            'No chat conversations found on this API root.'
        );

        // The Model section sits between Conversation and Messages, starts
        // blank (no override) and names the server-default fallback.
        expect(byTestId<HTMLInputElement>('generate-text-model-input')!.value).toBe('');
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'No model selected — the server default will be used.'
        );
        expect(byTestId<HTMLButtonElement>('generate-text-model-reset')!.disabled).toBe(true);

        // Exactly one user message, containing a COPY of the field value.
        expect(byTestId<HTMLSelectElement>('generate-text-role-0')!.value).toBe('user');
        expect(byTestId<HTMLTextAreaElement>('generate-text-content-0')!.value).toBe(
            'copied field value'
        );
        expect(byTestId('generate-text-role-1')).toBeNull();

        // Nothing to accept or generate yet.
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);
        expect(onAccept).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('uses the remembered root over the preset', async () => {
        persistChatAssistantRoot('http://remembered.example/v1/chat-assistant/');
        const fetchMock = stubChatFetch({ conversations: () => page([]) });

        await renderDialog();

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

        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(
            CHAT_ASSISTANT_LOCALHOST_ROOT
        );
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
        expect(
            localStorage.getItem(SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2)
        ).toBe('http://comfy.erosire.com:5182/v1/chat-assistant');
    });

    it('ignores a v2 5181 root and leaves it untouched', async () => {
        localStorage.setItem(
            SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2,
            'http://192.168.50.109:5181/v1/chat-assistant'
        );
        const fetchMock = stubChatFetch({ conversations: () => page([]) });

        await renderDialog();

        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(
            CHAT_ASSISTANT_LOCALHOST_ROOT
        );
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
        expect(
            localStorage.getItem(SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2)
        ).toBe('http://192.168.50.109:5181/v1/chat-assistant');
    });

    it('ignores the legacy generic-harness root key and uses the chat-assistant preset', async () => {
        localStorage.setItem('comfyDashboard:chatApiRoot', 'http://192.168.50.109:5181/v1/harness');
        const fetchMock = stubChatFetch({ conversations: () => page([]) });

        await renderDialog();

        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(
            CHAT_ASSISTANT_LOCALHOST_ROOT
        );
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
        // The old key is left untouched.
        expect(localStorage.getItem('comfyDashboard:chatApiRoot')).toBe(
            'http://192.168.50.109:5181/v1/harness'
        );
    });

    it('renders the actionable warning when a query root is the old generic harness', async () => {
        // Pin the versioned query parameter to an old harness value: the
        // dialog must name the configuration error instead of waiting for a
        // bare fetch/CORS failure, and it must not issue any request at all.
        window.history.replaceState(
            {},
            '',
            `/?chatAssistantRoot=${encodeURIComponent('/v1/harness')}`
        );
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
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'No model selected — the server default will be used.'
        );
    });

    it('documents that every origin is allowed and names the real transport causes', async () => {
        stubChatFetch({ conversations: () => page([]) });
        await renderDialog();

        // There is no origin allowlist to configure. The guidance names the
        // layers that can still fail: wrong root/port, LAN bind and the
        // browser's PNA permission.
        const hint = [...container.querySelectorAll('div')].find((element) =>
            element.textContent?.startsWith('All browser origins are allowed')
        )!;
        expect(hint.textContent).toBe(
            'All browser origins are allowed, so a cross-origin page needs no server ' +
                'configuration. If the dialog still cannot reach the server, check the root ' +
                'and port above; a LAN dashboard also needs the server to bind a reachable ' +
                'interface with CHAT_ASSISTANT_HOST=0.0.0.0; and a private-network ' +
                "request may still need the browser's Private Network Access permission."
        );
    });

    it('documents the fixed 5182 presets and the health identity probe', async () => {
        stubChatFetch({ conversations: () => page([]) });
        await renderDialog();

        // The preset hint names BOTH fixed roots and never the old page-host
        // inference. The LAN root is the only non-loopback target.
        const presetHint = [...container.querySelectorAll('div')].find((element) =>
            element.textContent?.startsWith('Preset: loopback dashboards use')
        )!;
        expect(presetHint.textContent).toBe(
            `Preset: loopback dashboards use ${CHAT_ASSISTANT_LOCALHOST_ROOT}; every other ` +
                `page (LAN, public DNS, custom domain or GitHub Pages) uses the fixed LAN ` +
                `server ${CHAT_ASSISTANT_LAN_ROOT}. The page hostname is never used as the ` +
                'API host. Absolute http(s) roots and same-origin paths are accepted; ' +
                'custom non-5181 ports are allowed, while 5181 is reserved for the generic ' +
                'harness.'
        );
        expect(presetHint.textContent).not.toContain("this page's hostname on port");

        // The health hint explains the identity gate before either list.
        const healthHint = [...container.querySelectorAll('div')].find((element) =>
            element.textContent?.startsWith('The dashboard verifies GET /health')
        )!;
        expect(healthHint.textContent).toBe(
            'The dashboard verifies GET /health identifies the NoobScript chat assistant ' +
                '(service noobscript-chat-assistant, api_root /v1/chat-assistant) before ' +
                'listing conversations or models; a custom root on the wrong server fails ' +
                'here first.'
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
        expect(byTestId('generate-text-health-loading')).toBeNull();
        expect(byTestId('generate-text-health-error')).toBeNull();
        expect(byTestId('generate-text-sessions-loading')).toBeNull();
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using server default model: strict-model'
        );
        focusSearch();
        expect(
            [...container.querySelectorAll('[role="option"]')].map((option) => option.textContent)
        ).toEqual(['Strict chats1']);
        expect(byTestId<HTMLTextAreaElement>('generate-text-content-0')!.value).toBe(
            'strict seed'
        );
    });
});

describe('GenerateTextDialog API root apply', () => {
    it('normalizes/persists a valid root and loads its conversations + models immediately', async () => {
        const fetchMock = stubChatFetch({
            conversations: (url) =>
                url.startsWith('http://other.example')
                    ? page([{ id: 's-other', title: 'Other chat', updated_at: 1 }])
                    : page([{ id: 's-first', title: 'First chat', updated_at: 1 }])
        });
        await renderDialog();

        // The initial root listed its own conversation.
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );

        const rootInput = byTestId<HTMLInputElement>('generate-text-api-root')!;
        setInput(rootInput, 'http://other.example/v1/chat-assistant/');
        click(byTestId('generate-text-apply-root'));
        await flush();

        // Saved normalized (persisted under the NEW key), and the same dialog
        // listed the new root.
        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(
            'http://other.example/v1/chat-assistant'
        );
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe(
            'http://other.example/v1/chat-assistant'
        );
        expect(byTestId('generate-text-root-status')!.textContent).toBe(
            'Chat-assistant API root saved.'
        );
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );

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
        expect(
            [...container.querySelectorAll('[role="option"]')].map((option) => option.textContent)
        ).toEqual(['Other chats-other']);
    });

    it('refuses a generic harness root with the actionable chat-assistant replacement', async () => {
        const fetchMock = stubChatFetch({ conversations: () => page([]) });
        await renderDialog();
        const callsBefore = fetchMock.mock.calls.length;

        setInput(
            byTestId<HTMLInputElement>('generate-text-api-root')!,
            'http://h:5181/v1/harness'
        );
        click(byTestId('generate-text-apply-root'));
        await flush();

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

        setInput(
            byTestId<HTMLInputElement>('generate-text-api-root')!,
            'http://h:5181/v1/chat-assistant'
        );
        click(byTestId('generate-text-apply-root'));
        await flush();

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
            health: (_url, _init) => healthResponse(6001),
            conversations: () =>
                page([{ id: 's-custom', title: 'Custom chat', updated_at: 1 }])
        });
        await renderDialog();

        setInput(
            byTestId<HTMLInputElement>('generate-text-api-root')!,
            'http://custom.example:6001/v1/chat-assistant'
        );
        click(byTestId('generate-text-apply-root'));
        await flush();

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
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );
    });

    it('applies, persists, reloads and samples through the same-origin root /', async () => {
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Same-origin chat', updated_at: 1 }]),
            sample: () =>
                jsonResponse({
                    conversation_id: 's1',
                    message: { content: 'same-origin reply', model: 'test-model' }
                })
        });
        await renderDialog();

        // Apply the origin root; it must become the empty-string sentinel.
        setInput(byTestId<HTMLInputElement>('generate-text-api-root')!, '/');
        click(byTestId('generate-text-apply-root'));
        await flush();

        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe('/');
        expect(byTestId('generate-text-root-status')!.textContent).toBe(
            'Chat-assistant API root saved.'
        );
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe('');
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`,
            '/health',
            '/conversations?limit=100',
            '/models'
        ]);
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );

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
        expect(byTestId('generate-text-response')!.textContent).toBe('same-origin reply');
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(false);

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
                />
            )
        );
        await flush();
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe('');
        expect(
            reloadContainer.querySelector<HTMLInputElement>(
                '[data-testid="generate-text-api-root"]'
            )!.value
        ).toBe('/');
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

        setInput(
            byTestId<HTMLInputElement>('generate-text-api-root')!,
            '/v1/chat-assistant'
        );
        click(byTestId('generate-text-apply-root'));
        await flush();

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

        const rootInput = byTestId<HTMLInputElement>('generate-text-api-root')!;
        setInput(rootInput, 'javascript:alert(1)');
        click(byTestId('generate-text-apply-root'));
        await flush();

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
        expect(byTestId('generate-text-selected-session')!.textContent).toBe(
            'Selected: Old chat (s-old)'
        );
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);

        setInput(
            byTestId<HTMLInputElement>('generate-text-api-root')!,
            'http://new.example/v1/chat-assistant'
        );
        click(byTestId('generate-text-apply-root'));

        // The old roster/selection are gone IMMEDIATELY, even while the new
        // roster request is still pending — a stale old-root row can never be
        // selected/sampled against the new root.
        expect(byTestId('generate-text-selected-session')).toBeNull();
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
        act(() =>
            releaseNewRoster!(
                page([{ id: 's-new', title: 'New chat', updated_at: 1 }])
            )
        );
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
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );
        expect(
            [...container.querySelectorAll('[role="option"]')].map((option) => option.textContent)
        ).toEqual(['New chats-new']);

        click(byTestId('generate-text-session-option-0'));
        await flush();
        expect(byTestId('generate-text-selected-session')!.textContent).toBe(
            'Selected: New chat (s-new)'
        );
        expect(
            fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/sample'))
        ).toBe(false);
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
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );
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

        // Only the identity probe is in flight; neither list has started.
        expect(urls(fetchMock)).toEqual([`${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`]);
        expect(byTestId('generate-text-health-loading')!.textContent).toBe(
            'Verifying chat-assistant server…'
        );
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
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );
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

        expect(byTestId('generate-text-health-error')!.textContent).toBe(
            CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR
        );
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

        expect(byTestId('generate-text-health-error')!.textContent).toBe(
            CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR
        );
        click(byTestId('generate-text-health-retry'));
        await flush();

        expect(attempts).toBe(2);
        expect(byTestId('generate-text-health-error')).toBeNull();
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );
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

        expect(healthCalls).toBe(1);
        expect(byTestId('generate-text-sessions-error')!.textContent).toBe('discovery failed');
        expect(byTestId('generate-text-models-error')!.textContent).toBe('catalog failed');

        click(byTestId('generate-text-sessions-retry'));
        await flush();
        expect(healthCalls).toBe(1);
        expect(conversationAttempts).toBe(2);
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );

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

        setInput(
            byTestId<HTMLInputElement>('generate-text-api-root')!,
            'http://next.example/v1/chat-assistant'
        );
        click(byTestId('generate-text-apply-root'));
        await flush();

        const settledUrls = urls(fetchMock);
        expect(settledUrls).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            'http://next.example/v1/chat-assistant/health',
            'http://next.example/v1/chat-assistant/conversations?limit=100',
            'http://next.example/v1/chat-assistant/models'
        ]);
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );

        // The first root's health answers late, after its abort and after the
        // new root became current. It must not add stale lists or state.
        act(() => releaseInitialHealth!(healthResponse()));
        await flush();
        expect(urls(fetchMock)).toEqual(settledUrls);
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );
        focusSearch();
        expect(
            [...container.querySelectorAll('[role="option"]')].map((option) => option.textContent)
        ).toEqual(['Next chats-next']);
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
        expect(
            [...container.querySelectorAll('[role="option"]')].map((option) => option.textContent)
        ).toEqual(['Gamma notess-gamma', 'Beta chats-beta', 'Alpha chats-alpha']);

        // The first option is visibly/ARIA active by default.
        const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')];
        expect(options.map((option) => option.getAttribute('aria-selected'))).toEqual([
            'true',
            'false',
            'false'
        ]);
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
        expect([...filtered].map((option) => option.textContent)).toEqual(['Beta chats-beta']);
        expect(filtered[0].getAttribute('aria-selected')).toBe('true');

        // Enter selects the active conversation; generation is enabled
        // immediately because the server resolves threads internally.
        pressKey(search, 'Enter');
        await flush();

        expect(search.getAttribute('aria-expanded')).toBe('false');
        expect(byTestId('generate-text-selected-session')!.textContent).toBe(
            'Selected: Beta chat (s-beta)'
        );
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

    it('shows the untitled label beside the id for a conversation without a title', async () => {
        const id = '08f07ee8-5a9e-4ec0-af1d-0a4361ecb103';
        stubChatFetch({ conversations: () => page([{ id, updated_at: 1 }]) });
        await renderDialog();

        focusSearch();
        expect(byTestId('generate-text-session-option-0')!.textContent).toBe(
            `New conversation${id}`
        );

        await selectConversation(0);
        expect(byTestId('generate-text-selected-session')!.textContent).toBe(
            `Selected: New conversation (${id})`
        );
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

        expect(byTestId('generate-text-selected-session')!.textContent).toBe(
            'Selected: Beta chat (s-beta)'
        );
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
        act(() => byTestId('generate-text-cancel')!.focus());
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
});

// ── Message array ───────────────────────────────────────────────────────────

describe('GenerateTextDialog message array', () => {
    it('edits roles/content, adds and removes every message without writing the field', async () => {
        const fetchMock = stubChatFetch({ conversations: () => page([]) });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });

        // Role switch and content edit.
        setSelect(byTestId<HTMLSelectElement>('generate-text-role-0')!, 'assistant');
        expect(byTestId<HTMLSelectElement>('generate-text-role-0')!.value).toBe('assistant');
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'edited first message');

        // Add → a second user message.
        click(byTestId('generate-text-add-message'));
        expect(byTestId<HTMLSelectElement>('generate-text-role-1')!.value).toBe('user');
        expect(byTestId<HTMLTextAreaElement>('generate-text-content-1')!.value).toBe('');
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-1')!, 'second message');

        // Remove the first → the second becomes row 0.
        click(byTestId('generate-text-remove-0'));
        expect(byTestId('generate-text-role-1')).toBeNull();
        expect(byTestId<HTMLTextAreaElement>('generate-text-content-0')!.value).toBe(
            'second message'
        );

        // Removing every message is legal; the add action stays available.
        click(byTestId('generate-text-remove-0'));
        expect(byTestId('generate-text-role-0')).toBeNull();
        expect(byTestId('generate-text-add-message')).not.toBeNull();

        // No network work happened while editing.
        expect(urls(fetchMock)).toEqual([
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/health`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/conversations?limit=100`,
            `${CHAT_ASSISTANT_LOCALHOST_ROOT}/models`
        ]);
        expect(onAccept).not.toHaveBeenCalled();
    });
});

// ── Generation / Accept ─────────────────────────────────────────────────────

describe('GenerateTextDialog generation', () => {
    it('posts the message array, previews the reply, and Accept returns exactly it', async () => {
        const samples: string[] = ['first reply', 'second reply'];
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
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);

        // First generation: the request body holds the client-owned array only
        // (no thread id, no model when none is effective).
        click(byTestId('generate-text-generate'));
        await flush();

        expect(sampleBody(fetchMock)).toEqual({
            messages: [{ role: 'user', content: 'field text' }]
        });
        expect(byTestId('generate-text-response')!.textContent).toBe('first reply');
        expect(container.textContent).toContain('Response · test-model');
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(false);
        expect(onAccept).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();

        // Accept reports exactly the previewed content.
        click(byTestId('generate-text-accept'));
        expect(onAccept).toHaveBeenCalledTimes(1);
        expect(onAccept).toHaveBeenCalledWith('first reply');

        // A retry replaces the preview; Accept reports the latest response.
        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-response')!.textContent).toBe('second reply');
        click(byTestId('generate-text-accept'));
        expect(onAccept).toHaveBeenLastCalledWith('second reply');
        expect(onAccept).toHaveBeenCalledTimes(2);
    });

    it('keeps a single submission in flight and aborts it with Stop', async () => {
        let sampleCalls = 0;
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: (_url, init) => {
                sampleCalls += 1;
                return new Promise<Response>((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () =>
                        reject(new DOMException('Aborted', 'AbortError'))
                    );
                });
            }
        });
        await renderDialog();
        await selectConversation();

        click(byTestId('generate-text-generate'));
        await flush();

        const generate = byTestId<HTMLButtonElement>('generate-text-generate')!;
        expect(generate.disabled).toBe(true);
        expect(generate.textContent).toBe('Generating…');
        expect(byTestId('generate-text-stop')).not.toBeNull();

        // A second activation while in flight must not fetch again.
        click(generate);
        await flush();
        expect(sampleCalls).toBe(1);
        expect(
            fetchMock.mock.calls.filter((call) => String(call[0]).endsWith('/sample'))
        ).toHaveLength(1);

        click(byTestId('generate-text-stop'));
        await flush();

        // Cancellation is a neutral live-region notice, not a provider error.
        expect(byTestId('generate-text-notice')!.textContent).toBe('Generation cancelled.');
        expect(byTestId('generate-text-notice')!.getAttribute('role')).toBe('status');
        expect(byTestId('generate-text-error')).toBeNull();
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);
        expect(byTestId('generate-text-stop')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
    });

    it('discards a late answer from an abort-ignoring fetch so Stop can never Accept', async () => {
        let resolveSample: ((response: Response) => void) | null = null;
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () =>
                new Promise<Response>((resolve) => {
                    // Deliberately ignore init.signal: this reproduces a fetch
                    // implementation that resolves after abort.
                    resolveSample = resolve;
                })
        });
        const { onAccept } = await renderDialog();
        await selectConversation();

        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);

        // Stop invalidates the attempt immediately.
        click(byTestId('generate-text-stop'));
        await flush();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);

        // The ignored-abort response lands later; it must not paint a preview
        // or re-enable Accept.
        expect(resolveSample).not.toBeNull();
        act(() => resolveSample!(jsonResponse({ message: { content: 'late reply' } })));
        await flush();

        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
        expect(byTestId('generate-text-notice')!.textContent).toBe('Generation cancelled.');
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('keeps the newer attempt pending when an older abort-ignoring attempt settles', async () => {
        const pending: Array<(response: Response) => void> = [];
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () =>
                new Promise<Response>((resolve) => {
                    // Deliberately ignore init.signal: attempt A keeps its
                    // promise after Stop, and attempt B resolves only when this
                    // test says so.
                    pending.push(resolve);
                })
        });
        const { onAccept } = await renderDialog();
        await selectConversation();

        // Attempt A starts and hangs.
        click(byTestId('generate-text-generate'));
        await flush();
        expect(pending).toHaveLength(1);

        // Stop A, then start B before A settles. B is the current attempt.
        click(byTestId('generate-text-stop'));
        await flush();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(pending).toHaveLength(2);
        expect(byTestId('generate-text-stop')).not.toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);

        // A settles late with valid-looking content. Its finally block must not
        // clear B's in-flight controls.
        act(() =>
            pending[0](
                jsonResponse({
                    conversation_id: 's1',
                    message: { content: 'late A reply' }
                })
            )
        );
        await flush();

        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId('generate-text-stop')).not.toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.textContent).toBe(
            'Generating…'
        );
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);

        // B alone can finish the attempt and enable Accept.
        act(() =>
            pending[1](
                jsonResponse({
                    conversation_id: 's1',
                    message: { content: 'B reply' }
                })
            )
        );
        await flush();

        expect(byTestId('generate-text-response')!.textContent).toBe('B reply');
        expect(byTestId('generate-text-stop')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(false);
        click(byTestId('generate-text-accept'));
        expect(onAccept).toHaveBeenCalledTimes(1);
        expect(onAccept).toHaveBeenCalledWith('B reply');
    });

    it('rejects an empty 200 answer without enabling Accept or blanking the field', async () => {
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
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);
        // The seeded field text is still intact in the dialog.
        expect(byTestId<HTMLTextAreaElement>('generate-text-content-0')!.value).toBe(
            'keep this'
        );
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
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);

        // Retrying after a failure works and replaces the (absent) preview.
        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-error')).toBeNull();
        expect(byTestId('generate-text-response')!.textContent).toBe('recovered reply');
    });
});

// ── Model selection ─────────────────────────────────────────────────────────

describe('GenerateTextDialog model selection', () => {
    it('renders the labelled Model control between Conversation and Messages', async () => {
        stubChatFetch({ conversations: () => page([]) });
        await renderDialog();

        const conversation = byTestId('generate-text-session-search')!;
        const modelTitle = [...container.querySelectorAll('div')].find(
            (element) => element.textContent === 'Model'
        )!;
        const modelInput = byTestId('generate-text-model-input')!;
        const messages = byTestId('generate-text-add-message')!;

        expect(modelInput.getAttribute('aria-label')).toBe('Model');
        const listId = modelInput.getAttribute('list')!;
        expect(listId.length).toBeGreaterThan(0);
        expect(container.querySelector(`#${listId}`)!.tagName).toBe('DATALIST');
        // Conversation → Model → Messages in document order.
        expect(
            conversation.compareDocumentPosition(modelTitle) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        expect(
            modelTitle.compareDocumentPosition(messages) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        expect(container.querySelectorAll('datalist')).toHaveLength(1);
    });

    it('populates the datalist, shows the catalog default, and sends it per sample', async () => {
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            models: () => modelCatalog(['alpha', 'beta'], 'beta'),
            sample: () => jsonResponse({ message: { content: 'model reply' } })
        });
        await renderDialog();

        expect(byTestId<HTMLInputElement>('generate-text-model-input')!.value).toBe('');
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using server default model: beta'
        );
        const options = [
            ...container.querySelectorAll<HTMLOptionElement>('datalist option')
        ];
        expect(options.map((option) => option.value)).toEqual(['alpha', 'beta']);
        // A catalog default is derived display state, never a persisted global
        // override.
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();

        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();

        expect(sampleBody(fetchMock)).toEqual({
            messages: [{ role: 'user', content: 'field text' }],
            model: 'beta'
        });
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();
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
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using conversation model: model-one'
        );
        expect(byTestId<HTMLInputElement>('generate-text-model-input')!.placeholder).toBe(
            'Conversation model: model-one'
        );

        // Switching conversations follows the newly selected last-used model;
        // the derived value never becomes a persistent override. (The search
        // keeps focus after the first option pick, so click it to reopen.)
        const search = focusSearch();
        click(search);
        click(byTestId('generate-text-session-option-1'));
        await flush();
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using conversation model: model-two'
        );
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();

        click(byTestId('generate-text-generate'));
        await flush();
        expect(sampleBody(fetchMock).model).toBe('model-two');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();
    });

    it('uses a nonblank dashboard override, persists on commit/generate, and resets to the conversation model', async () => {
        const fetchMock = stubChatFetch({
            conversations: () =>
                page([{ id: 's1', title: 'Live chat', updated_at: 1, model: 'conversation-model' }]),
            models: () => modelCatalog(['alpha'], 'server-default'),
            sample: () => jsonResponse({ message: { content: 'override reply' } })
        });
        await renderDialog();

        const modelInput = byTestId<HTMLInputElement>('generate-text-model-input')!;
        setInput(modelInput, 'manual-model');

        // Typing is an explicit override, but nothing is persisted until a
        // commit/generate.
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using dashboard override: manual-model'
        );
        expect(byTestId<HTMLButtonElement>('generate-text-model-reset')!.disabled).toBe(false);
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();

        await selectConversation();
        // The override still wins over the conversation's last-used model.
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using dashboard override: manual-model'
        );

        // Generate persists the explicit override under the comfy-only key.
        click(byTestId('generate-text-generate'));
        await flush();
        expect(sampleBody(fetchMock).model).toBe('manual-model');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBe('manual-model');

        // Reset removes the explicit override; the conversation model becomes
        // effective and is NOT persisted by a subsequent generate.
        click(byTestId('generate-text-model-reset'));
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

        const modelInput = byTestId<HTMLInputElement>('generate-text-model-input')!;
        expect(modelInput.value).toBe('stored-model');
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using dashboard override: stored-model'
        );

        setInput(modelInput, '  next-model  ');
        pressKey(modelInput, 'Enter');
        expect(modelInput.value).toBe('next-model');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBe('next-model');
    });

    it('shows model loading/error/retry without blocking generation with an effective model', async () => {
        let releaseModels: ((response: Response) => void) | null = null;
        let attempts = 0;
        const fetchMock = stubChatFetch({
            conversations: () =>
                page([{ id: 's1', title: 'Live chat', updated_at: 1, model: 'conversation-model' }]),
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

        expect(byTestId('generate-text-models-loading')!.textContent).toBe('Loading models…');

        // Generation is NOT blocked while the catalog is still loading: the
        // conversation's last-used model is already effective.
        await selectConversation();
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using conversation model: conversation-model'
        );
        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-response')!.textContent).toBe('early reply');
        expect(sampleBody(fetchMock).model).toBe('conversation-model');

        // A failing reload replaces the loading state with an error + retry.
        expect(releaseModels).not.toBeNull();
        act(() => releaseModels!(jsonResponse({ error: { message: 'models failed' } }, 503)));
        await flush();
        expect(byTestId('generate-text-models-loading')).toBeNull();
        expect(byTestId('generate-text-models-error')!.textContent).toBe('models failed');
        // The already-valid preview/Accept survives a catalog failure.
        expect(byTestId('generate-text-response')!.textContent).toBe('early reply');

        click(byTestId('generate-text-models-retry'));
        await flush();
        expect(byTestId('generate-text-models-error')).toBeNull();
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using conversation model: conversation-model'
        );
        expect(
            [...container.querySelectorAll<HTMLOptionElement>('datalist option')].map(
                (option) => option.value
            )
        ).toEqual(['recovered-model']);
        expect(attempts).toBe(2);
    });

    it('lets generation proceed with a manual override while the catalog is in error', async () => {
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            models: () => jsonResponse({ error: { message: 'models failed' } }, 503),
            sample: () => jsonResponse({ message: { content: 'manual reply' } })
        });
        await renderDialog();

        expect(byTestId('generate-text-models-error')!.textContent).toBe('models failed');

        setInput(byTestId<HTMLInputElement>('generate-text-model-input')!, 'manual-model');
        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();

        expect(sampleBody(fetchMock).model).toBe('manual-model');
        expect(byTestId('generate-text-response')!.textContent).toBe('manual reply');
    });

    it('surfaces a malformed catalog response and keeps the manual field usable', async () => {
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            models: () => jsonResponse({ models: 'not-a-list' })
        });
        await renderDialog();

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
        expect(byTestId('generate-text-stop')).not.toBeNull();

        setInput(byTestId<HTMLInputElement>('generate-text-model-input')!, 'new-model');
        expect(byTestId('generate-text-stop')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
        // Silent invalidation is neither a provider error nor a user Stop.
        expect(byTestId('generate-text-error')).toBeNull();
        expect(byTestId('generate-text-notice')).toBeNull();

        expect(resolveSample).not.toBeNull();
        act(() => resolveSample!(jsonResponse({ message: { content: 'stale reply' } })));
        await flush();

        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);
    });

    it('clears a stale preview when the model changes', async () => {
        let call = 0;
        const replies = ['first reply', 'second reply'];
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () => {
                const content = replies[call];
                call += 1;
                return jsonResponse({ message: { content } });
            }
        });
        await renderDialog();
        await selectConversation();

        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-response')!.textContent).toBe('first reply');
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(false);

        setInput(byTestId<HTMLInputElement>('generate-text-model-input')!, 'other-model');
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);

        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-response')!.textContent).toBe('second reply');
    });

    it('keeps a preview when an override edit does not change the sent model', async () => {
        let call = 0;
        const replies = ['catalog reply', 'override reply'];
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            models: () => modelCatalog(['alpha'], 'alpha'),
            sample: () => {
                const content = replies[call];
                call += 1;
                return jsonResponse({ message: { content } });
            }
        });
        await renderDialog();
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using server default model: alpha'
        );
        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-response')!.textContent).toBe('catalog reply');

        // Surrounding whitespace trims back to the same effective model, so
        // the next request would still send `alpha`: the preview stays
        // acceptable.
        setInput(byTestId<HTMLInputElement>('generate-text-model-input')!, '  alpha  ');
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using dashboard override: alpha'
        );
        expect(byTestId('generate-text-response')!.textContent).toBe('catalog reply');
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(false);

        // A real effective-model change still invalidates.
        setInput(byTestId<HTMLInputElement>('generate-text-model-input')!, 'beta');
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);
    });
});

// ── Stale preview invalidation ──────────────────────────────────────────────

describe('GenerateTextDialog stale preview invalidation', () => {
    it('clears the preview on every outgoing-message edit (content, role, add, remove)', async () => {
        let call = 0;
        const replies = ['reply one', 'reply two', 'reply three', 'reply four'];
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () => {
                const content = replies[call];
                call += 1;
                return jsonResponse({ message: { content } });
            }
        });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });
        await selectConversation();

        const generateAndExpect = async (expected: string) => {
            click(byTestId('generate-text-generate'));
            await flush();
            expect(byTestId('generate-text-response')!.textContent).toBe(expected);
            expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(false);
        };

        await generateAndExpect('reply one');
        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'edited content');
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);

        await generateAndExpect('reply two');
        setSelect(byTestId<HTMLSelectElement>('generate-text-role-0')!, 'assistant');
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);

        await generateAndExpect('reply three');
        click(byTestId('generate-text-add-message'));
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);

        await generateAndExpect('reply four');
        click(byTestId('generate-text-remove-0'));
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);

        // None of the invalidated previews could be accepted.
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('keeps a valid preview when only unrelated UI state changes', async () => {
        stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            sample: () => jsonResponse({ message: { content: 'kept reply' } })
        });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });
        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-response')!.textContent).toBe('kept reply');

        // An UNAPPLIED root draft, search text and list open/close are not
        // generation inputs; the preview and Accept stay valid.
        setInput(
            byTestId<HTMLInputElement>('generate-text-api-root')!,
            'http://draft.example/v1/chat-assistant'
        );
        const search = focusSearch();
        setInput(search, 'live');
        setInput(search, '');
        act(() => byTestId('generate-text-cancel')!.focus()); // blur closes the list
        expect(byTestId('generate-text-session-list')).toBeNull();

        expect(byTestId('generate-text-response')!.textContent).toBe('kept reply');
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(false);
        click(byTestId('generate-text-accept'));
        expect(onAccept).toHaveBeenCalledWith('kept reply');
    });

    it('keeps a preview when a resolved catalog does not change the effective model', async () => {
        let releaseModels: ((response: Response) => void) | null = null;
        stubChatFetch({
            conversations: () =>
                page([{ id: 's1', title: 'Live chat', updated_at: 1, model: 'conversation-model' }]),
            models: () =>
                new Promise<Response>((resolve) => {
                    releaseModels = resolve;
                }),
            sample: () => jsonResponse({ message: { content: 'conversation reply' } })
        });
        await renderDialog({ initialValue: 'seed' });
        expect(byTestId('generate-text-models-loading')).not.toBeNull();

        await selectConversation();
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using conversation model: conversation-model'
        );
        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-response')!.textContent).toBe('conversation reply');
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(false);

        // The catalog resolves a different server default, but the
        // conversation model still wins precedence, so the effective model is
        // unchanged and the preview stays valid.
        expect(releaseModels).not.toBeNull();
        act(() => releaseModels!(modelCatalog(['alpha'], 'catalog-default')));
        await flush();

        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using conversation model: conversation-model'
        );
        expect(byTestId('generate-text-response')!.textContent).toBe('conversation reply');
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(false);
    });

    it('invalidates a preview when a catalog retry resolves a different effective model', async () => {
        let modelAttempts = 0;
        let replyIndex = 0;
        const replies = ['reply before catalog', 'reply after catalog'];
        const fetchMock = stubChatFetch({
            conversations: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            models: () => {
                modelAttempts += 1;
                return modelAttempts === 1
                    ? jsonResponse({ error: { message: 'models failed' } }, 503)
                    : modelCatalog(['alpha'], 'resolved-model');
            },
            sample: () => {
                const content = replies[replyIndex];
                replyIndex += 1;
                return jsonResponse({ message: { content } });
            }
        });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });
        expect(byTestId('generate-text-models-error')!.textContent).toBe('models failed');
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'No model selected — the server default will be used.'
        );

        await selectConversation();
        click(byTestId('generate-text-generate'));
        await flush();

        // Generated while the catalog was unavailable: no model was sent and
        // the answer was acceptable for that effective model (blank).
        expect(sampleBody(fetchMock)).toEqual({
            messages: [{ role: 'user', content: 'seed' }]
        });
        expect(byTestId('generate-text-response')!.textContent).toBe('reply before catalog');
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(false);

        // Retrying resolves a server default model. The effective model changes
        // without any model-input edit, so the old preview is invalid: it must
        // disappear and Accept must be disabled before any new generation.
        click(byTestId('generate-text-models-retry'));
        await flush();

        expect(modelAttempts).toBe(2);
        expect(byTestId('generate-text-models-error')).toBeNull();
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using server default model: resolved-model'
        );
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);
        expect(onAccept).not.toHaveBeenCalled();

        // A new generation sends the resolved model and only THAT answer can
        // be accepted.
        click(byTestId('generate-text-generate'));
        await flush();
        expect(sampleBody(fetchMock)).toEqual({
            messages: [{ role: 'user', content: 'seed' }],
            model: 'resolved-model'
        });
        expect(byTestId('generate-text-response')!.textContent).toBe('reply after catalog');
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(false);
        click(byTestId('generate-text-accept'));
        expect(onAccept).toHaveBeenCalledTimes(1);
        expect(onAccept).toHaveBeenCalledWith('reply after catalog');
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
        expect(byTestId('generate-text-models-loading')!.textContent).toBe('Loading models…');
        await selectConversation();

        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-stop')).not.toBeNull();

        // The catalog resolves while the blank-model attempt is in flight.
        expect(releaseModels).not.toBeNull();
        act(() => releaseModels!(modelCatalog(['alpha'], 'resolved-model')));
        await flush();

        expect(byTestId('generate-text-models-loading')).toBeNull();
        expect(byTestId('generate-text-model-status')!.textContent).toBe(
            'Using server default model: resolved-model'
        );
        // The attempt was invalidated silently (neither Stop nor provider
        // error) and the controls are idle again.
        expect(byTestId('generate-text-stop')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);
        expect(byTestId('generate-text-notice')).toBeNull();
        expect(byTestId('generate-text-error')).toBeNull();

        // The abort-ignoring request settles late: its answer belongs to the
        // old effective model and must not land for the new one.
        expect(resolveSample).not.toBeNull();
        act(() => resolveSample!(jsonResponse({ message: { content: 'late stale reply' } })));
        await flush();

        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('clears the preview when the conversation or applied root changes', async () => {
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
        const { onAccept } = await renderDialog({ initialValue: 'seed' });
        await selectConversation(); // newest first → s1
        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-response')!.textContent).toBe('first reply');

        // Selecting another conversation invalidates the answer produced for
        // s1. (The search keeps focus after the first option pick, so click it
        // to reopen the list.)
        focusSearch();
        click(byTestId('generate-text-session-search'));
        click(byTestId('generate-text-session-option-1'));
        await flush();
        expect(byTestId('generate-text-selected-session')!.textContent).toBe(
            'Selected: Second chat (s2)'
        );
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);

        // Generate for s2, then apply a new root: the answer for the old root
        // is invalid immediately, before the new roster resolves.
        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-response')!.textContent).toBe('second reply');
        setInput(byTestId<HTMLInputElement>('generate-text-api-root')!, '/');
        click(byTestId('generate-text-apply-root'));
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);

        await flush();
        expect(
            fetchMock.mock.calls.filter((call) => String(call[0]).endsWith('/sample'))
        ).toHaveLength(2);
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('cancels an in-flight generation when its inputs change, so no stale answer can land', async () => {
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
        expect(byTestId('generate-text-stop')).not.toBeNull();

        setInput(
            byTestId<HTMLTextAreaElement>('generate-text-content-0')!,
            'edited while generating'
        );
        expect(byTestId('generate-text-stop')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
        // Silent invalidation is neither a provider error nor a user Stop.
        expect(byTestId('generate-text-error')).toBeNull();
        expect(byTestId('generate-text-notice')).toBeNull();

        expect(resolveSample).not.toBeNull();
        act(() => resolveSample!(jsonResponse({ message: { content: 'stale reply' } })));
        await flush();

        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);
        expect(onAccept).not.toHaveBeenCalled();
    });
});

// ── Dialog focus & live region ──────────────────────────────────────────────

describe('GenerateTextDialog focus and live region', () => {
    it('focuses the root field on open, contains Tab, and restores the trigger on close', async () => {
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
                />
            )
        );
        await flush();

        const rootInput = byTestId<HTMLInputElement>('generate-text-api-root')!;
        expect(document.activeElement).toBe(rootInput);

        // First/last enabled focusables: the header close control and Cancel
        // (Generate/Accept are disabled until a target exists).
        const close = container.querySelector<HTMLButtonElement>(
            '[aria-label="Close text generation dialog"]'
        )!;
        const cancel = byTestId<HTMLButtonElement>('generate-text-cancel')!;

        act(() => cancel.focus());
        pressKey(cancel, 'Tab');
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
        expect(document.activeElement).toBe(cancel);

        // Unmounting the (parent-owned) dialog returns focus to its trigger.
        act(() => root.render(null));
        expect(document.activeElement).toBe(trigger);
        document.body.removeChild(trigger);
    });

    it('announces and scrolls the generated preview into view', async () => {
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

            const block = byTestId('generate-text-response-block')!;
            expect(block.getAttribute('role')).toBe('status');
            expect(block.getAttribute('aria-live')).toBe('polite');
            expect(block.getAttribute('aria-atomic')).toBe('true');
            expect(block.getAttribute('tabindex')).toBe('-1');
            expect(byTestId('generate-text-response')!.textContent).toBe('visible reply');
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

// ── Cancel semantics ────────────────────────────────────────────────────────

describe('GenerateTextDialog cancel semantics', () => {
    it('Cancel closes without accepting anything', async () => {
        stubChatFetch({ conversations: () => page([]) });
        const { onAccept, onClose } = await renderDialog({ initialValue: 'untouched' });

        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'changed locally');
        click(byTestId('generate-text-cancel'));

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

        pressKey(byTestId('generate-text-api-root')!, 'Escape');
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onAccept).not.toHaveBeenCalled();
    });
});
