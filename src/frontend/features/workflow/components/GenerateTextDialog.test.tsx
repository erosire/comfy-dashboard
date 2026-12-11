// GenerateTextDialog tests.
//
// The harness renders the REAL dialog with a routed fetch mock (no network) and
// pins the accepted UX contract:
//   - the field value is copied into one initial user message,
//   - the API root is preset, can be applied (normalized + persisted) and
//     reloads conversations in the same dialog,
//   - conversation search filters title/id with an accessible combobox and
//     ArrowUp/ArrowDown/Enter/Escape handling,
//   - the client-owned message array supports both roles, add and remove (all),
//   - Generate is single-flight/abortable, previews `message.content`, and
//     Accept reports EXACTLY that content; Cancel/backdrop/Escape never accept.

import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    CHAT_API_ROOT_STORAGE_KEY,
    CHAT_LOCALHOST_API_ROOT,
    persistChatApiRoot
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
});

// ── Helpers ──────────────────────────────────────────────────────────────────

const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
    });

const page = (items: unknown[], nextCursor: string | null = null): Response =>
    jsonResponse({ items, limit: 100, next_cursor: nextCursor, observed_at: 1, revision: 1 });

/** One live host thread fixture used by the conversation-selection flows. */
const HOST_THREAD = {
    id: 'thread-live',
    origin: 'host',
    status: 'idle',
    label: 'IT2',
    message_count: 4,
    sequence: 2
};

type FetchHandler = (url: string, init: RequestInit) => Response | Promise<Response>;

/**
 * Route the dialog's three calls by URL. Sessions/threads default to useful
 * fixtures; a test that never generates can omit the sample handler entirely
 * and any unexpected request throws immediately.
 */
const stubChatFetch = (handlers: {
    sessions?: FetchHandler;
    threads?: FetchHandler;
    definition?: FetchHandler;
    sample?: FetchHandler;
}) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const request = init ?? {};
        if (url.endsWith('/sample')) {
            if (!handlers.sample) throw new Error(`unexpected sample fetch: ${url}`);
            return handlers.sample(url, request);
        }
        // Definition is requested only after an empty/unreadable host roster.
        if (url.endsWith('/definition')) {
            if (!handlers.definition) throw new Error(`unexpected definition fetch: ${url}`);
            return handlers.definition(url, request);
        }
        if (url.includes('/threads?')) {
            return handlers.threads ? handlers.threads(url, request) : page([HOST_THREAD]);
        }
        if (url.includes('/sessions?')) {
            return handlers.sessions ? handlers.sessions(url, request) : page([]);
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

/** Select the first visible conversation and wait for its thread lookup. */
const selectFirstConversation = async () => {
    focusSearch();
    const option = container.querySelector<HTMLElement>('[role="option"]')!;
    expect(option).not.toBeNull();
    act(() => option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    click(option);
    await flush();
};

// ── Initial state / API root ────────────────────────────────────────────────

describe('GenerateTextDialog initial state', () => {
    it('seeds one user message with the field value and presets the localhost root', async () => {
        const fetchMock = stubChatFetch({ sessions: () => page([]) });
        const { onAccept, onClose } = await renderDialog({ initialValue: 'copied field value' });

        const dialog = container.querySelector('[role="dialog"]');
        expect(dialog).not.toBeNull();
        expect(dialog!.getAttribute('aria-modal')).toBe('true');

        // API root preset for a localhost page, already listed once on open.
        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(
            CHAT_LOCALHOST_API_ROOT
        );
        expect(fetchMock.mock.calls[0][0]).toBe(
            `${CHAT_LOCALHOST_API_ROOT}/sessions?harness=chat&limit=100`
        );
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            'No chat conversations found on this API root.'
        );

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
        persistChatApiRoot('http://remembered.example/v1/harness/');
        const fetchMock = stubChatFetch({ sessions: () => page([]) });

        await renderDialog();

        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(
            'http://remembered.example/v1/harness'
        );
        expect(fetchMock.mock.calls[0][0]).toBe(
            'http://remembered.example/v1/harness/sessions?harness=chat&limit=100'
        );
    });
});

describe('GenerateTextDialog lifecycle', () => {
    it('loads conversations on the first open under StrictMode (replayed effects)', async () => {
        stubChatFetch({
            sessions: () => page([{ id: 's1', title: 'Strict chat', updated_at: 1 }])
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
        // and options are rendered, not a stuck "Loading conversations…".
        expect(byTestId('generate-text-sessions-loading')).toBeNull();
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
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
    it('normalizes/persists a valid root and loads its conversations immediately', async () => {
        const fetchMock = stubChatFetch({
            sessions: (url) =>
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
        setInput(rootInput, 'http://other.example/v1/harness/');
        click(byTestId('generate-text-apply-root'));
        await flush();

        // Saved normalized (persisted), and the same dialog listed the new root.
        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe(
            'http://other.example/v1/harness'
        );
        expect(localStorage.getItem(CHAT_API_ROOT_STORAGE_KEY)).toBe(
            'http://other.example/v1/harness'
        );
        expect(byTestId('generate-text-root-status')!.textContent).toBe('Chat API root saved.');
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );

        const urls = fetchMock.mock.calls.map((call) => String(call[0]));
        expect(urls).toEqual([
            `${CHAT_LOCALHOST_API_ROOT}/sessions?harness=chat&limit=100`,
            'http://other.example/v1/harness/sessions?harness=chat&limit=100'
        ]);

        // The loaded conversation is in the same dropdown.
        focusSearch();
        expect(
            [...container.querySelectorAll('[role="option"]')].map((option) => option.textContent)
        ).toEqual(['Other chats-other']);
    });

    it('applies, persists, reloads and samples through the same-origin root /', async () => {
        const fetchMock = stubChatFetch({
            sessions: () => page([{ id: 's1', title: 'Same-origin chat', updated_at: 1 }]),
            threads: () => page([HOST_THREAD]),
            sample: () =>
                jsonResponse({ message: { content: 'same-origin reply', model: 'test-model' } })
        });
        await renderDialog();

        // Apply the origin root; it must become the empty-string sentinel.
        setInput(byTestId<HTMLInputElement>('generate-text-api-root')!, '/');
        click(byTestId('generate-text-apply-root'));
        await flush();

        expect(byTestId<HTMLInputElement>('generate-text-api-root')!.value).toBe('/');
        expect(byTestId('generate-text-root-status')!.textContent).toBe(
            'Chat API root saved.'
        );
        expect(localStorage.getItem(CHAT_API_ROOT_STORAGE_KEY)).toBe('');
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            `${CHAT_LOCALHOST_API_ROOT}/sessions?harness=chat&limit=100`,
            '/sessions?harness=chat&limit=100'
        ]);
        expect(byTestId('generate-text-sessions-status')!.textContent).toBe(
            '1 conversation loaded.'
        );

        // Threads and sample use the same same-origin root.
        await selectFirstConversation();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            `${CHAT_LOCALHOST_API_ROOT}/sessions?harness=chat&limit=100`,
            '/sessions?harness=chat&limit=100',
            '/sessions/s1/threads?limit=100',
            '/sessions/s1/sample'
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
        expect(localStorage.getItem(CHAT_API_ROOT_STORAGE_KEY)).toBe('');
        expect(
            reloadContainer.querySelector<HTMLInputElement>(
                '[data-testid="generate-text-api-root"]'
            )!.value
        ).toBe('/');
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            `${CHAT_LOCALHOST_API_ROOT}/sessions?harness=chat&limit=100`,
            '/sessions?harness=chat&limit=100',
            '/sessions/s1/threads?limit=100',
            '/sessions/s1/sample',
            '/sessions?harness=chat&limit=100'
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
        const fetchMock = stubChatFetch({ sessions: () => page([]) });
        await renderDialog();

        setInput(byTestId<HTMLInputElement>('generate-text-api-root')!, '/v1/harness');
        click(byTestId('generate-text-apply-root'));
        await flush();

        expect(byTestId('generate-text-root-status')!.textContent).toBe(
            'Chat API root applied for this dialog, but could not be saved.'
        );
        // The in-memory root still loaded its conversations.
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toContain(
            '/v1/harness/sessions?harness=chat&limit=100'
        );
    });

    it('rejects an invalid root without persisting or fetching', async () => {
        const fetchMock = stubChatFetch({ sessions: () => page([]) });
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
        expect(localStorage.getItem(CHAT_API_ROOT_STORAGE_KEY)).toBeNull();
    });

    it('clears the old root roster and selection before the new root responds', async () => {
        persistChatApiRoot('http://old.example/v1/harness');
        let releaseNewRoster: ((response: Response) => void) | null = null;
        const fetchMock = stubChatFetch({
            sessions: (url) =>
                url.startsWith('http://old.example')
                    ? page([{ id: 's-old', title: 'Old chat', updated_at: 1 }])
                    : new Promise<Response>((resolve) => {
                          releaseNewRoster = resolve;
                      }),
            threads: () => page([HOST_THREAD])
        });
        await renderDialog();

        // Select an old-root conversation first.
        await selectFirstConversation();
        expect(byTestId('generate-text-selected-session')!.textContent).toBe(
            'Selected: Old chat (s-old)'
        );

        setInput(
            byTestId<HTMLInputElement>('generate-text-api-root')!,
            'http://new.example/v1/harness'
        );
        click(byTestId('generate-text-apply-root'));

        // The old roster/selection are gone IMMEDIATELY, even while the new
        // roster request is still pending — a stale old-root row can never be
        // selected/sampled against the new root.
        expect(byTestId('generate-text-selected-session')).toBeNull();
        expect(byTestId('generate-text-thread-status')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);
        // Open the list while the new roster is still pending: the old root's
        // rows must already be gone (not merely hidden behind a closed list).
        const search = focusSearch();
        click(search);
        expect(byTestId('generate-text-session-list')).toBeNull();
        expect(container.querySelector('[role="option"]')).toBeNull();

        expect(releaseNewRoster).not.toBeNull();
        act(() =>
            releaseNewRoster!(
                page([{ id: 's-new', title: 'New chat', updated_at: 1 }])
            )
        );
        await flush();

        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            'http://old.example/v1/harness/sessions?harness=chat&limit=100',
            'http://old.example/v1/harness/sessions/s-old/threads?limit=100',
            'http://new.example/v1/harness/sessions?harness=chat&limit=100'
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
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            'http://old.example/v1/harness/sessions?harness=chat&limit=100',
            'http://old.example/v1/harness/sessions/s-old/threads?limit=100',
            'http://new.example/v1/harness/sessions?harness=chat&limit=100',
            'http://new.example/v1/harness/sessions/s-new/threads?limit=100'
        ]);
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
            sessions: () => {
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

// ── Conversation combobox ───────────────────────────────────────────────────

describe('GenerateTextDialog conversation search', () => {
    const ROSTER = [
        { id: 's-alpha', title: 'Alpha chat', updated_at: 1 },
        { id: 's-beta', title: 'Beta chat', updated_at: 2 },
        { id: 's-gamma', title: 'Gamma notes', updated_at: 3 }
    ];

    it('filters title/id with an accessible combobox and keyboard selection', async () => {
        const fetchMock = stubChatFetch({
            sessions: () => page(ROSTER),
            threads: () => page([HOST_THREAD])
        });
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

        // Enter selects the active conversation and resolves its host thread.
        pressKey(search, 'Enter');
        await flush();

        expect(search.getAttribute('aria-expanded')).toBe('false');
        expect(byTestId('generate-text-selected-session')!.textContent).toBe(
            'Selected: Beta chat (s-beta)'
        );
        expect(byTestId('generate-text-thread-status')!.textContent).toBe(
            'Thread IT2 · 4 messages'
        );
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            `${CHAT_LOCALHOST_API_ROOT}/sessions?harness=chat&limit=100`,
            `${CHAT_LOCALHOST_API_ROOT}/sessions/s-beta/threads?limit=100`
        ]);

        // Escape closes only the suggestion list first; a second Escape leaves
        // the dialog. Focus the search field again (click re-opens the list).
        click(search);
        expect(search.getAttribute('aria-expanded')).toBe('true');
        pressKey(search, 'Escape');
        expect(search.getAttribute('aria-expanded')).toBe('false');
        expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    });

    it('Escape with the list already closed dismisses through the dialog close path', async () => {
        stubChatFetch({ sessions: () => page(ROSTER) });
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

    it('mouse selection chooses the clicked conversation', async () => {
        stubChatFetch({
            sessions: () => page(ROSTER),
            threads: () => page([HOST_THREAD])
        });
        await renderDialog();

        focusSearch();
        const option = byTestId('generate-text-session-option-1')!;
        click(option);
        await flush();

        expect(byTestId('generate-text-selected-session')!.textContent).toBe(
            'Selected: Beta chat (s-beta)'
        );
    });

    it('samples a readable paused/stopped host thread instead of the entry fallback', async () => {
        const fetchMock = stubChatFetch({
            sessions: () => page([{ id: 's1', title: 'Retired chat', updated_at: 1 }]),
            threads: () =>
                page([
                    {
                        id: 'retired',
                        origin: 'host',
                        status: 'stopped',
                        label: 'IT7',
                        message_count: 2,
                        sequence: 4
                    }
                ])
        });
        await renderDialog();

        await selectFirstConversation();

        expect(byTestId('generate-text-thread-status')!.textContent).toBe(
            'Thread IT7 · 2 messages'
        );
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);
        // No definition lookup: the readable host row was already suitable.
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            `${CHAT_LOCALHOST_API_ROOT}/sessions?harness=chat&limit=100`,
            `${CHAT_LOCALHOST_API_ROOT}/sessions/s1/threads?limit=100`
        ]);
    });

    it('falls back to the definition entry and generates on agent:<entry>', async () => {
        let sampleBody: unknown = null;
        const fetchMock = stubChatFetch({
            sessions: () => page([{ id: 's1', title: 'Fresh chat', updated_at: 1 }]),
            threads: () => page([]),
            definition: () =>
                jsonResponse({
                    definition: { name: 'writer-flow', entry: 'writer', agents: ['writer'] }
                }),
            sample: (_url, init) => {
                sampleBody = JSON.parse(String(init.body));
                return jsonResponse({
                    session_id: 's1',
                    thread_id: 'agent:writer',
                    message: { content: 'entry reply' }
                });
            }
        });
        const { onAccept } = await renderDialog({ initialValue: 'field text' });

        await selectFirstConversation();

        // Only the host roster is empty; the definition read is the fallback.
        expect(byTestId('generate-text-thread-status')!.textContent).toBe(
            'Thread agent:writer · 0 messages'
        );
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(false);

        click(byTestId('generate-text-generate'));
        await flush();

        // The implicit conversation id is DERIVED from the frozen entry.
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            `${CHAT_LOCALHOST_API_ROOT}/sessions?harness=chat&limit=100`,
            `${CHAT_LOCALHOST_API_ROOT}/sessions/s1/threads?limit=100`,
            `${CHAT_LOCALHOST_API_ROOT}/sessions/s1/definition`,
            `${CHAT_LOCALHOST_API_ROOT}/sessions/s1/sample`
        ]);
        expect(sampleBody).toEqual({
            thread_id: 'agent:writer',
            messages: [{ role: 'user', content: 'field text' }]
        });
        expect(byTestId('generate-text-response')!.textContent).toBe('entry reply');
        click(byTestId('generate-text-accept'));
        expect(onAccept).toHaveBeenCalledWith('entry reply');
    });

    it('surfaces the definition server error instead of a misleading no-live-thread message', async () => {
        stubChatFetch({
            sessions: () => page([{ id: 's1', title: 'Broken chat', updated_at: 1 }]),
            threads: () => page([]),
            definition: () =>
                jsonResponse({ error: { message: 'definition endpoint unavailable' } }, 503)
        });
        await renderDialog();

        await selectFirstConversation();

        expect(byTestId('generate-text-thread-error')!.textContent).toBe(
            'definition endpoint unavailable'
        );
        expect(container.textContent).not.toContain('no live host thread');
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);
    });

    it('names unreadable host transcripts and never attempts the entry fallback', async () => {
        const fetchMock = stubChatFetch({
            sessions: () => page([{ id: 's1', title: 'Damaged chat', updated_at: 1 }]),
            threads: () =>
                page([
                    {
                        id: 'broken',
                        origin: 'host',
                        status: 'idle',
                        message_count: 2,
                        transcript_state: 'unreadable',
                        transcript_error: 'transcript is invalid'
                    }
                ]),
            // Would succeed; the unreadable host row must win regardless.
            definition: () =>
                jsonResponse({ definition: { name: 'writer-flow', entry: 'writer' } })
        });
        await renderDialog();

        await selectFirstConversation();

        expect(byTestId('generate-text-thread-error')!.textContent).toBe(
            'This conversation has host threads with unreadable transcripts ' +
                '(transcript is invalid); no readable host conversation is ' +
                'available to sample.'
        );
        expect(container.textContent).not.toContain('no live host thread');
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);
        // Neither definition nor sample was requested: there is no bypass.
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            `${CHAT_LOCALHOST_API_ROOT}/sessions?harness=chat&limit=100`,
            `${CHAT_LOCALHOST_API_ROOT}/sessions/s1/threads?limit=100`
        ]);
    });

    it('does not generate a sample after an unreadable host roster', async () => {
        // A definition handler that would resolve AND a sample handler that
        // would succeed: both are traps for the old bypass. Generate must stay
        // disabled and no sample request may occur.
        const fetchMock = stubChatFetch({
            sessions: () => page([{ id: 's1', title: 'Damaged chat', updated_at: 1 }]),
            threads: () =>
                page([
                    {
                        id: 'broken',
                        origin: 'host',
                        status: 'idle',
                        message_count: 2,
                        transcript_state: 'unreadable'
                    }
                ]),
            definition: () => jsonResponse({ definition: { entry: 'writer' } }),
            sample: () => jsonResponse({ message: { content: 'must never be sampled' } })
        });
        await renderDialog();

        await selectFirstConversation();

        expect(byTestId('generate-text-thread-error')!.textContent).toBe(
            'This conversation has host threads with unreadable transcripts ' +
                '(transcript state: unreadable); no readable host conversation ' +
                'is available to sample.'
        );
        // Clicking the disabled Generate button cannot start a request.
        click(byTestId('generate-text-generate'));
        await flush();

        expect(byTestId('generate-text-thread-status')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-generate')!.disabled).toBe(true);
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);
        expect(
            fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/sample'))
        ).toBe(false);
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            `${CHAT_LOCALHOST_API_ROOT}/sessions?harness=chat&limit=100`,
            `${CHAT_LOCALHOST_API_ROOT}/sessions/s1/threads?limit=100`
        ]);
    });

    it('closes the list when focus leaves the combobox', async () => {
        stubChatFetch({ sessions: () => page(ROSTER) });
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
            stubChatFetch({ sessions: () => page(ROSTER) });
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
        const fetchMock = stubChatFetch({ sessions: () => page([]) });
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
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            `${CHAT_LOCALHOST_API_ROOT}/sessions?harness=chat&limit=100`
        ]);
        expect(onAccept).not.toHaveBeenCalled();
    });
});

// ── Generation / Accept ─────────────────────────────────────────────────────

describe('GenerateTextDialog generation', () => {
    it('posts the message array, previews the reply, and Accept returns exactly it', async () => {
        const samples: string[] = ['first reply', 'second reply'];
        const fetchMock = stubChatFetch({
            sessions: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            threads: () => page([HOST_THREAD]),
            sample: () => {
                const content = samples.shift();
                return jsonResponse({
                    session_id: 's1',
                    thread_id: HOST_THREAD.id,
                    message: { content, model: 'test-model' }
                });
            }
        });
        const { onAccept, onClose } = await renderDialog({ initialValue: 'field text' });

        await selectFirstConversation();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);

        // First generation: the request body holds the client-owned array only.
        click(byTestId('generate-text-generate'));
        await flush();

        const sampleCall = fetchMock.mock.calls.find((call) =>
            String(call[0]).endsWith('/sample')
        )!;
        expect(sampleCall[0]).toBe(`${CHAT_LOCALHOST_API_ROOT}/sessions/s1/sample`);
        expect((sampleCall[1] as RequestInit).method).toBe('POST');
        expect(JSON.parse(String((sampleCall[1] as RequestInit).body))).toEqual({
            thread_id: 'thread-live',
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
            sessions: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            threads: () => page([HOST_THREAD]),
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
        await selectFirstConversation();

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
            sessions: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            threads: () => page([HOST_THREAD]),
            sample: () =>
                new Promise<Response>((resolve) => {
                    // Deliberately ignore init.signal: this reproduces a fetch
                    // implementation that resolves after abort.
                    resolveSample = resolve;
                })
        });
        const { onAccept } = await renderDialog();
        await selectFirstConversation();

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
            sessions: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            threads: () => page([HOST_THREAD]),
            sample: () =>
                new Promise<Response>((resolve) => {
                    // Deliberately ignore init.signal: attempt A keeps its
                    // promise after Stop, and attempt B resolves only when this
                    // test says so.
                    pending.push(resolve);
                })
        });
        const { onAccept } = await renderDialog();
        await selectFirstConversation();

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
        // clear B's in-flight controls (V4 reproduced exactly this defect).
        act(() =>
            pending[0](
                jsonResponse({
                    session_id: 's1',
                    thread_id: HOST_THREAD.id,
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
                    session_id: 's1',
                    thread_id: HOST_THREAD.id,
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
            sessions: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            threads: () => page([HOST_THREAD]),
            sample: () => jsonResponse({ message: { content: '' } })
        });
        const { onAccept } = await renderDialog({ initialValue: 'keep this' });
        await selectFirstConversation();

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
            sessions: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            threads: () => page([HOST_THREAD]),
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
        expect(generate.title).toBe('Choose a conversation with a readable thread first');

        await selectFirstConversation();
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

// ── Stale preview invalidation ──────────────────────────────────────────────

describe('GenerateTextDialog stale preview invalidation', () => {
    it('clears the preview on every outgoing-message edit (content, role, add, remove)', async () => {
        let call = 0;
        const replies = ['reply one', 'reply two', 'reply three', 'reply four'];
        stubChatFetch({
            sessions: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            threads: () => page([HOST_THREAD]),
            sample: () => {
                const content = replies[call];
                call += 1;
                return jsonResponse({ message: { content } });
            }
        });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });
        await selectFirstConversation();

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
            sessions: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            threads: () => page([HOST_THREAD]),
            sample: () => jsonResponse({ message: { content: 'kept reply' } })
        });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });
        await selectFirstConversation();
        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-response')!.textContent).toBe('kept reply');

        // An UNAPPLIED root draft, search text and list open/close are not
        // generation inputs; the preview and Accept stay valid.
        setInput(
            byTestId<HTMLInputElement>('generate-text-api-root')!,
            'http://draft.example/v1/harness'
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

    it('clears the preview when the conversation or applied root changes', async () => {
        let call = 0;
        const replies = ['first reply', 'second reply'];
        const fetchMock = stubChatFetch({
            sessions: () =>
                page([
                    { id: 's1', title: 'First chat', updated_at: 2 },
                    { id: 's2', title: 'Second chat', updated_at: 1 }
                ]),
            threads: () => page([HOST_THREAD]),
            sample: () => {
                const content = replies[call];
                call += 1;
                return jsonResponse({ message: { content } });
            }
        });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });
        await selectFirstConversation(); // newest first → s1
        click(byTestId('generate-text-generate'));
        await flush();
        expect(byTestId('generate-text-response')!.textContent).toBe('first reply');

        // Selecting another conversation resolves its thread and invalidates
        // the answer produced for s1. (The search keeps focus after the first
        // option pick, so click it to reopen the list.)
        focusSearch();
        click(byTestId('generate-text-session-search'));
        click(byTestId('generate-text-session-option-1'));
        await flush();
        expect(byTestId('generate-text-selected-session')!.textContent).toBe(
            'Selected: Second chat (s2)'
        );
        expect(byTestId('generate-text-response')).toBeNull();
        expect(byTestId<HTMLButtonElement>('generate-text-accept')!.disabled).toBe(true);
        expect(byTestId('generate-text-thread-status')!.textContent).toBe(
            'Thread IT2 · 4 messages'
        );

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
            sessions: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
            threads: () => page([HOST_THREAD]),
            sample: () =>
                new Promise<Response>((resolve) => {
                    // Ignores abort on purpose: a late answer must still be
                    // rejected after the inputs changed.
                    resolveSample = resolve;
                })
        });
        const { onAccept } = await renderDialog({ initialValue: 'seed' });
        await selectFirstConversation();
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
        stubChatFetch({ sessions: () => page([]) });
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
                sessions: () => page([{ id: 's1', title: 'Live chat', updated_at: 1 }]),
                threads: () => page([HOST_THREAD]),
                sample: () => jsonResponse({ message: { content: 'visible reply' } })
            });
            await renderDialog();
            await selectFirstConversation();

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
        stubChatFetch({ sessions: () => page([]) });
        const { onAccept, onClose } = await renderDialog({ initialValue: 'untouched' });

        setInput(byTestId<HTMLTextAreaElement>('generate-text-content-0')!, 'changed locally');
        click(byTestId('generate-text-cancel'));

        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('backdrop click closes without accepting', async () => {
        stubChatFetch({ sessions: () => page([]) });
        const { onAccept, onClose } = await renderDialog();

        click(byTestId('generate-text-dialog'));
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onAccept).not.toHaveBeenCalled();
    });

    it('Escape dismisses without accepting', async () => {
        stubChatFetch({ sessions: () => page([]) });
        const { onAccept, onClose } = await renderDialog();

        pressKey(byTestId('generate-text-api-root')!, 'Escape');
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onAccept).not.toHaveBeenCalled();
    });
});
