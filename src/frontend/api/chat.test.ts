// Chat API client tests.
//
// These tests pin the dashboard's side of the fixed chat contract:
//   - exact list/threads/sample URLs (including the 100-item page size and the
//     opaque cursor append),
//   - safe multi-page walking (repeating cursor, duplicate ids),
//   - the exact POST body (the client-owned message array only),
//   - root normalization/persistence/override precedence and graceful failure
//     when browser storage is unavailable,
//   - deterministic thread selection and useful error states.
// Every network call is an injected/mocked fetch: nothing here dials a server.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    CHAT_API_ROOT_STORAGE_KEY,
    CHAT_LAN_API_ROOT,
    CHAT_LOCALHOST_API_ROOT,
    CHAT_THREAD_AGENT_PREFIX,
    chatSampleUrl,
    chatSessionDefinitionUrl,
    chatSessionsUrl,
    chatThreadsUrl,
    defaultChatApiRoot,
    fetchChatSessions,
    fetchChatSessionDefinition,
    fetchChatThreads,
    normalizeChatApiRoot,
    persistChatApiRoot,
    readStoredChatApiRoot,
    resolveChatApiRoot,
    resolveChatApiRootOverride,
    resolveChatThread,
    sampleChatResponse,
    selectChatThread,
    sortChatSessions,
    type ChatThreadSummary
} from './chat';

// One JSON response helper so every mocked reply uses the same headers.
const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
    });

const page = (items: unknown[], nextCursor: string | null = null): Response =>
    jsonResponse({ items, limit: 100, next_cursor: nextCursor, observed_at: 1, revision: 1 });

afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
});

// ── Root normalization / resolution / persistence ───────────────────────────

describe('chat API root normalization', () => {
    it('accepts absolute http(s) roots and trims every trailing slash', () => {
        expect(normalizeChatApiRoot('http://localhost:5181/v1/harness///')).toBe(
            'http://localhost:5181/v1/harness'
        );
        expect(normalizeChatApiRoot(' https://api.example.com/v1/harness/ ')).toBe(
            'https://api.example.com/v1/harness'
        );
        expect(normalizeChatApiRoot('http://host:5181')).toBe('http://host:5181');
    });

    it('accepts same-origin paths and represents the origin root as empty', () => {
        expect(normalizeChatApiRoot('/v1/harness/')).toBe('/v1/harness');
        expect(normalizeChatApiRoot('/')).toBe('');
        expect(normalizeChatApiRoot('  /v1/harness  ')).toBe('/v1/harness');
    });

    it('rejects blank, non-http schemes, protocol-relative paths, query and hash', () => {
        expect(normalizeChatApiRoot('')).toBeNull();
        expect(normalizeChatApiRoot('   ')).toBeNull();
        expect(normalizeChatApiRoot('ftp://host/v1/harness')).toBeNull();
        expect(normalizeChatApiRoot('javascript:alert(1)')).toBeNull();
        expect(normalizeChatApiRoot('//evil.example/v1/harness')).toBeNull();
        expect(normalizeChatApiRoot('relative/path')).toBeNull();
        expect(normalizeChatApiRoot('/v1/harness?x=1')).toBeNull();
        expect(normalizeChatApiRoot('/v1/harness#frag')).toBeNull();
        expect(normalizeChatApiRoot('http://host/v1/harness?x=1')).toBeNull();
    });

    it('uses the loopback preset on localhost and the LAN preset otherwise', () => {
        expect(defaultChatApiRoot('localhost')).toBe('http://localhost:5181/v1/harness');
        expect(defaultChatApiRoot('192.168.50.109')).toBe('http://192.168.50.109:5181/v1/harness');
        expect(CHAT_LOCALHOST_API_ROOT).toBe('http://localhost:5181/v1/harness');
        expect(CHAT_LAN_API_ROOT).toBe('http://192.168.50.109:5181/v1/harness');
    });

    it('reads and validates the ?chatApiRoot= override', () => {
        expect(
            resolveChatApiRootOverride(
                '?chatApiRoot=https%3A%2F%2Fapi.example.com%2Fv1%2Fharness%2F'
            )
        ).toBe('https://api.example.com/v1/harness');
        expect(resolveChatApiRootOverride('?chatApiRoot=%2Fv1%2Fharness')).toBe('/v1/harness');
        expect(resolveChatApiRootOverride('?chatApiRoot=javascript%3Aalert(1)')).toBeNull();
        expect(resolveChatApiRootOverride('?baseUrl=x')).toBeNull();
        expect(resolveChatApiRootOverride('')).toBeNull();
    });

    it('resolves override > remembered > preset', () => {
        // Bare state → host-aware preset.
        expect(resolveChatApiRoot('localhost', '')).toBe(CHAT_LOCALHOST_API_ROOT);
        expect(resolveChatApiRoot('example.com', '')).toBe(CHAT_LAN_API_ROOT);

        // Remembered root beats the preset.
        expect(persistChatApiRoot('http://saved.example/v1/harness/')).toEqual({
            root: 'http://saved.example/v1/harness',
            stored: true
        });
        expect(resolveChatApiRoot('localhost', '')).toBe('http://saved.example/v1/harness');

        // Override beats the remembered root.
        expect(
            resolveChatApiRoot(
                'localhost',
                '?chatApiRoot=http%3A%2F%2Foverride.example%2Fv1%2Fharness'
            )
        ).toBe('http://override.example/v1/harness');
    });

    it('persists the normalized root under the dashboard key and ignores invalid input', () => {
        expect(persistChatApiRoot('/v1/harness/')).toEqual({
            root: '/v1/harness',
            stored: true
        });
        expect(localStorage.getItem(CHAT_API_ROOT_STORAGE_KEY)).toBe('/v1/harness');
        expect(readStoredChatApiRoot()).toBe('/v1/harness');

        expect(persistChatApiRoot('ftp://nope')).toBeNull();
        expect(localStorage.getItem(CHAT_API_ROOT_STORAGE_KEY)).toBe('/v1/harness');
    });

    it('treats the same-origin root / as the persistent empty-string sentinel', () => {
        // Apply('/') → persist → reload must survive every step and every
        // request builder.
        expect(persistChatApiRoot('/')).toEqual({ root: '', stored: true });
        expect(localStorage.getItem(CHAT_API_ROOT_STORAGE_KEY)).toBe('');
        expect(readStoredChatApiRoot()).toBe('');
        expect(resolveChatApiRoot('localhost', '')).toBe('');
        expect(resolveChatApiRootOverride('?chatApiRoot=%2F')).toBe('');

        // A stored empty string is a real "same origin" choice, not absence.
        localStorage.setItem(CHAT_API_ROOT_STORAGE_KEY, '');
        expect(readStoredChatApiRoot()).toBe('');
    });

    it('handles unavailable or refusing storage without throwing', () => {
        vi.stubGlobal('localStorage', {
            getItem: () => {
                throw new Error('storage denied');
            },
            setItem: () => {
                throw new Error('storage denied');
            }
        });

        expect(readStoredChatApiRoot()).toBeNull();
        // The caller gets the usable root but an honest "not saved" flag.
        expect(persistChatApiRoot('http://chat.example/v1/harness')).toEqual({
            root: 'http://chat.example/v1/harness',
            stored: false
        });
        expect(resolveChatApiRoot('localhost', '')).toBe(CHAT_LOCALHOST_API_ROOT);
    });

    it('builds the exact list/threads/definition/sample URLs and encodes ids and cursors', () => {
        expect(chatSessionsUrl('http://h:1/v1/harness/')).toBe(
            'http://h:1/v1/harness/sessions?harness=chat&limit=100'
        );
        expect(chatSessionsUrl('http://h:1/v1/harness', 'a b')).toBe(
            'http://h:1/v1/harness/sessions?harness=chat&limit=100&cursor=a%20b'
        );
        expect(chatThreadsUrl('/v1/harness', 's 1')).toBe(
            '/v1/harness/sessions/s%201/threads?limit=100'
        );
        expect(chatThreadsUrl('/v1/harness', 's1', 'c1')).toBe(
            '/v1/harness/sessions/s1/threads?limit=100&cursor=c1'
        );
        expect(chatSessionDefinitionUrl('http://h/v1/harness', 's/1')).toBe(
            'http://h/v1/harness/sessions/s%2F1/definition'
        );
        expect(chatSampleUrl('http://h/v1/harness', 's/1')).toBe(
            'http://h/v1/harness/sessions/s%2F1/sample'
        );
        expect(() => chatSessionsUrl('ftp://nope')).toThrow(
            'The chat API root is not a valid http(s) URL or same-origin path.'
        );
    });

    it('builds same-origin URLs from the empty-string root sentinel', () => {
        expect(chatSessionsUrl('')).toBe('/sessions?harness=chat&limit=100');
        expect(chatSessionsUrl('', 'a b')).toBe(
            '/sessions?harness=chat&limit=100&cursor=a%20b'
        );
        expect(chatThreadsUrl('', 's 1')).toBe('/sessions/s%201/threads?limit=100');
        expect(chatSessionDefinitionUrl('', 's 1')).toBe('/sessions/s%201/definition');
        expect(chatSampleUrl('', 's 1')).toBe('/sessions/s%201/sample');
    });
});

// ── Listing & paging ────────────────────────────────────────────────────────

describe('chat session listing', () => {
    it('follows next_cursor pages, drops duplicate ids and sorts newest first', async () => {
        const fetchMock = vi
            .fn()
            // First page: one malformed row, two valid rows (s1 is older).
            .mockResolvedValueOnce(
                page(
                    [
                        { id: 's1', title: 'Older', updated_at: 10 },
                        { id: 7 },
                        { id: 's2', title: 'Newer', updated_at: 30, thread_count: 2 }
                    ],
                    'c1'
                )
            )
            // Second page: repeats s1 with a newer stamp — the duplicate is
            // skipped, so the first-seen row survives.
            .mockResolvedValueOnce(
                page(
                    [
                        { id: 's1', title: 'Duplicate', updated_at: 99 },
                        { id: 's3', title: 'Middle', updated_at: 20 }
                    ],
                    null
                )
            );
        vi.stubGlobal('fetch', fetchMock);

        const sessions = await fetchChatSessions('http://h/v1/harness');

        expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
            'http://h/v1/harness/sessions?harness=chat&limit=100',
            'http://h/v1/harness/sessions?harness=chat&limit=100&cursor=c1'
        ]);
        expect(sessions).toEqual([
            { id: 's2', title: 'Newer', updated_at: 30, thread_count: 2 },
            { id: 's3', title: 'Middle', updated_at: 20 },
            { id: 's1', title: 'Older', updated_at: 10 }
        ]);
    });

    it('stops on a repeating cursor instead of looping forever', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(page([{ id: 'a', updated_at: 1 }], 'repeat'))
            .mockResolvedValueOnce(page([{ id: 'b', updated_at: 2 }], 'repeat'))
            .mockResolvedValueOnce(page([{ id: 'c', updated_at: 3 }], null));
        vi.stubGlobal('fetch', fetchMock);

        const sessions = await fetchChatSessions('/v1/harness');

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(sessions).toEqual([
            { id: 'b', updated_at: 2 },
            { id: 'a', updated_at: 1 }
        ]);
    });

    it('rejects a page whose items field is not an array', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({ next_cursor: null })));

        await expect(fetchChatSessions('/v1/harness')).rejects.toThrow(
            'The chat API returned an invalid conversations page.'
        );
    });

    it('maps a harness error envelope to its message', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(
                jsonResponse({ error: { message: 'harness unavailable' } }, 503)
            )
        );

        await expect(fetchChatSessions('/v1/harness')).rejects.toThrow('harness unavailable');
    });

    it('maps a non-JSON success body and keeps the status fallback for non-JSON errors', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('not json', { status: 200 })));
        await expect(fetchChatSessions('/v1/harness')).rejects.toThrow(
            'Failed to load chat conversations: the chat API returned a non-JSON response.'
        );

        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('upstream down', { status: 502 })));
        await expect(fetchChatSessions('/v1/harness')).rejects.toThrow(
            'Failed to load chat conversations (HTTP 502)'
        );
    });

    it('sorts sessions deterministically when updated_at ties', () => {
        expect(
            sortChatSessions([
                { id: 'b', updated_at: 5 },
                { id: 'a', updated_at: 5 },
                { id: 'c', created_at: 9 }
            ])
        ).toEqual([
            { id: 'c', created_at: 9 },
            { id: 'a', updated_at: 5 },
            { id: 'b', updated_at: 5 }
        ]);
        // The input array is not mutated.
        const input = [{ id: 'z', updated_at: 1 }, { id: 'y', updated_at: 2 }];
        sortChatSessions(input);
        expect(input).toEqual([
            { id: 'z', updated_at: 1 },
            { id: 'y', updated_at: 2 }
        ]);
    });
});

// ── Thread listing & deterministic selection ────────────────────────────────

describe('chat thread listing', () => {
    const threadsPageOne: unknown[] = [
        { id: 'agent-1', origin: 'agent', status: 'idle', message_count: 10 },
        { id: 'host-stopped', origin: 'host', status: 'stopped', message_count: 9 },
        { id: 'host-paused', origin: 'host', status: 'paused', message_count: 5, sequence: 3 },
        { id: 'host-active-old', origin: 'host', status: 'idle', message_count: 2, sequence: 2 }
    ];
    const threadsPageTwo: unknown[] = [
        { id: 'host-active-new', origin: 'host', status: 'running', message_count: 3, sequence: 1 }
    ];

    it('follows pages with the exact threads URL and keeps server order', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(page(threadsPageOne, 't1'))
            .mockResolvedValueOnce(page(threadsPageTwo, null));
        vi.stubGlobal('fetch', fetchMock);

        const threads = await fetchChatThreads('http://h/v1/harness', 's 1');

        expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
            'http://h/v1/harness/sessions/s%201/threads?limit=100',
            'http://h/v1/harness/sessions/s%201/threads?limit=100&cursor=t1'
        ]);
        expect(threads).toEqual([
            {
                id: 'agent-1',
                origin: 'agent',
                status: 'idle',
                message_count: 10
            },
            {
                id: 'host-stopped',
                origin: 'host',
                status: 'stopped',
                message_count: 9
            },
            {
                id: 'host-paused',
                origin: 'host',
                status: 'paused',
                message_count: 5,
                sequence: 3
            },
            {
                id: 'host-active-old',
                origin: 'host',
                status: 'idle',
                message_count: 2,
                sequence: 2
            },
            {
                id: 'host-active-new',
                origin: 'host',
                status: 'running',
                message_count: 3,
                sequence: 1
            }
        ]);
    });

    it('ranks live host threads first, then readable paused/stopped history', () => {
        const threads: ChatThreadSummary[] = [
            { id: 'agent-1', origin: 'agent', status: 'idle', message_count: 10 },
            { id: 'host-stopped', origin: 'host', status: 'stopped', message_count: 9 },
            {
                id: 'host-paused',
                origin: 'host',
                status: 'paused',
                message_count: 5,
                sequence: 3
            },
            {
                id: 'host-active-old',
                origin: 'host',
                status: 'idle',
                message_count: 2,
                sequence: 2
            },
            {
                id: 'host-active-new',
                origin: 'host',
                status: 'running',
                message_count: 3,
                sequence: 1
            }
        ];

        // Live rows beat stopped/paused rows; within live rows, history then
        // newest sequence wins.
        expect(selectChatThread(threads)).toEqual({
            id: 'host-active-old',
            origin: 'host',
            status: 'idle',
            message_count: 2,
            sequence: 2
        });

        // A live empty row still outranks a paused row with history.
        expect(
            selectChatThread([
                { id: 'paused', origin: 'host', status: 'paused', message_count: 4, sequence: 4 },
                { id: 'empty', origin: 'host', status: 'idle', message_count: 0, sequence: 1 }
            ])?.id
        ).toBe('empty');

        // No live row: a readable paused/stopped row is samplable (the
        // no-write route reads committed history); within that tier the row
        // with the most history wins, then sequence.
        expect(
            selectChatThread([
                { id: 'paused', origin: 'host', status: 'paused', message_count: 4, sequence: 4 },
                { id: 'stopped', origin: 'host', status: 'stopped', message_count: 9, sequence: 9 }
            ])?.id
        ).toBe('stopped');
        expect(
            selectChatThread([
                { id: 'paused', origin: 'host', status: 'paused', message_count: 0, sequence: 4 },
                { id: 'stopped', origin: 'host', status: 'stopped', message_count: 0, sequence: 9 }
            ])?.id
        ).toBe('stopped');
        expect(
            selectChatThread([
                { id: 'stopped', origin: 'host', status: 'stopped', message_count: 2 }
            ])?.id
        ).toBe('stopped');

        // Only the implicit agent row → null; the definition fallback belongs
        // to resolveChatThread, not this host-only picker.
        expect(
            selectChatThread([
                { id: 'agent', origin: 'agent', status: 'idle', message_count: 2 }
            ])
        ).toBeNull();

        // An unreadable transcript is never sampled even when otherwise live.
        expect(
            selectChatThread([
                {
                    id: 'broken',
                    origin: 'host',
                    status: 'idle',
                    message_count: 2,
                    transcript_state: 'unreadable'
                }
            ])
        ).toBeNull();
    });

    it('resolves a readable stopped host thread without falling back to the definition', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            page([{ id: 'retired', origin: 'host', status: 'stopped', message_count: 4 }])
        );
        vi.stubGlobal('fetch', fetchMock);

        await expect(resolveChatThread('/v1/harness', 's1')).resolves.toEqual({
            id: 'retired',
            origin: 'host',
            status: 'stopped',
            message_count: 4
        });
        // Exactly one call: the threads roster already produced a target.
        expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
            '/v1/harness/sessions/s1/threads?limit=100'
        ]);
    });

    it('falls back to the frozen entry and samples agent:<entry> when the host roster is empty', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(page([]))
            .mockResolvedValueOnce(
                jsonResponse({
                    definition: { name: 'researcher-flow', entry: 'researcher', agents: ['researcher'] }
                })
            );
        vi.stubGlobal('fetch', fetchMock);

        await expect(resolveChatThread('/v1/harness', 's1')).resolves.toEqual({
            id: `${CHAT_THREAD_AGENT_PREFIX}researcher`,
            origin: 'agent',
            agent: 'researcher',
            status: 'idle',
            transcript_state: 'ok'
        });

        expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
            '/v1/harness/sessions/s1/threads?limit=100',
            '/v1/harness/sessions/s1/definition'
        ]);
        // The fallback read is a GET with no body.
        expect(fetchMock.mock.calls[1][1]).toEqual({ method: 'GET', signal: undefined });
    });

    it('falls back to the definition for a roster containing only the implicit agent row', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                page([{ id: 'agent:writer', origin: 'agent', status: 'idle', message_count: 2 }])
            )
            .mockResolvedValueOnce(jsonResponse({ definition: { entry: 'writer' } }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(resolveChatThread('/v1/harness', 's1')).resolves.toEqual({
            id: `${CHAT_THREAD_AGENT_PREFIX}writer`,
            origin: 'agent',
            agent: 'writer',
            status: 'idle',
            transcript_state: 'ok'
        });
    });

    it('surfaces the real definition error when the entry fallback is unavailable', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(page([]))
            .mockResolvedValueOnce(
                jsonResponse({ error: { message: 'definition failed' } }, 500)
            );
        vi.stubGlobal('fetch', fetchMock);

        await expect(resolveChatThread('/v1/harness', 's1')).rejects.toThrow(
            'definition failed'
        );
    });

    it('reports unreadable host transcripts without attempting the entry fallback', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            page([
                {
                    id: 'broken',
                    origin: 'host',
                    status: 'idle',
                    message_count: 2,
                    transcript_state: 'unreadable',
                    transcript_error: 'sessions[0].transcript is invalid'
                }
            ])
        );
        vi.stubGlobal('fetch', fetchMock);

        await expect(resolveChatThread('/v1/harness', 's1')).rejects.toThrow(
            'This conversation has host threads with unreadable transcripts ' +
                '(sessions[0].transcript is invalid); no readable host conversation ' +
                'is available to sample.'
        );
        // The definition is NEVER requested: an existing host row cannot be
        // silently replaced by the entry fallback.
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            '/v1/harness/sessions/s1/threads?limit=100'
        ]);
    });

    it('does not use a successful definition to bypass an unreadable host transcript', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                page([
                    {
                        id: 'broken',
                        origin: 'host',
                        status: 'idle',
                        message_count: 2,
                        transcript_state: 'unreadable'
                    }
                ])
            )
            // If the implementation wrongly falls back, this makes the bypass
            // look SUCCESSFUL (V4 proved the old code did exactly that).
            .mockResolvedValueOnce(jsonResponse({ definition: { entry: 'writer' } }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(resolveChatThread('/v1/harness', 's1')).rejects.toThrow(
            'This conversation has host threads with unreadable transcripts ' +
                '(transcript state: unreadable); no readable host conversation ' +
                'is available to sample.'
        );
        // The definition endpoint was never called despite being answerable.
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            '/v1/harness/sessions/s1/threads?limit=100'
        ]);
    });

    it('still selects a readable paused/stopped row when a sibling host row is unreadable', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            page([
                {
                    id: 'broken',
                    origin: 'host',
                    status: 'idle',
                    message_count: 2,
                    transcript_state: 'unreadable',
                    transcript_error: 'transcript is invalid'
                },
                { id: 'retired', origin: 'host', status: 'paused', message_count: 1 }
            ])
        );
        vi.stubGlobal('fetch', fetchMock);

        await expect(resolveChatThread('/v1/harness', 's1')).resolves.toEqual({
            id: 'retired',
            origin: 'host',
            status: 'paused',
            message_count: 1
        });
        expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
            '/v1/harness/sessions/s1/threads?limit=100'
        ]);
    });

    it('rejects an invalid definition response instead of inventing an entry', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(jsonResponse({ definition: { entry: '   ' } }))
        );

        await expect(fetchChatSessionDefinition('/v1/harness', 's1')).rejects.toThrow(
            'The chat API returned an invalid session definition response.'
        );
    });
});

// ── Sampling ────────────────────────────────────────────────────────────────

describe('chat sampling', () => {
    it('posts exactly { thread_id, messages } and decodes the reply metadata', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            jsonResponse({
                session_id: 'srv-session',
                thread_id: 'srv-thread',
                message: {
                    content: 'generated reply',
                    reasoning: 'because',
                    model: 'test-model',
                    usage: { prompt_tokens: 4 }
                }
            })
        );
        vi.stubGlobal('fetch', fetchMock);

        const result = await sampleChatResponse(
            'http://h/v1/harness',
            's1',
            'thread-9',
            [
                { role: 'user', content: 'field text' },
                { role: 'assistant', content: 'previous reply' }
            ]
        );

        expect(fetchMock.mock.calls[0]).toEqual([
            'http://h/v1/harness/sessions/s1/sample',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body:
                    '{"thread_id":"thread-9","messages":[' +
                    '{"role":"user","content":"field text"},' +
                    '{"role":"assistant","content":"previous reply"}]}',
                signal: undefined
            }
        ]);
        expect(result).toEqual({
            sessionId: 'srv-session',
            threadId: 'srv-thread',
            content: 'generated reply',
            reasoning: 'because',
            model: 'test-model',
            usage: { prompt_tokens: 4 }
        });
    });

    it('allows an empty message array and falls back to the requested ids', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            jsonResponse({ message: { content: 'continued reply' } })
        );
        vi.stubGlobal('fetch', fetchMock);

        await expect(sampleChatResponse('/v1/harness', 's1', 't1', [])).resolves.toEqual({
            sessionId: 's1',
            threadId: 't1',
            content: 'continued reply'
        });

        expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({
            thread_id: 't1',
            messages: []
        });
    });

    it('rejects an empty or whitespace-only 200 answer as malformed', async () => {
        for (const content of ['', '   \n\t ']) {
            vi.stubGlobal(
                'fetch',
                vi.fn().mockResolvedValueOnce(jsonResponse({ message: { content } }))
            );
            await expect(sampleChatResponse('/v1/harness', 's1', 't1', [])).rejects.toThrow(
                'The chat API returned an invalid generation response.'
            );
        }
    });

    it('preserves nonempty answer bytes exactly (no trimming)', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(
                jsonResponse({ message: { content: '  padded reply\n' } })
            )
        );
        await expect(sampleChatResponse('/v1/harness', 's1', 't1', [])).resolves.toEqual({
            sessionId: 's1',
            threadId: 't1',
            content: '  padded reply\n'
        });
    });

    it('rejects malformed responses and harness error envelopes', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(jsonResponse({ session_id: 's', message: {} }))
        );
        await expect(sampleChatResponse('/v1/harness', 's1', 't1', [])).rejects.toThrow(
            'The chat API returned an invalid generation response.'
        );

        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(jsonResponse({ error: { message: 'sample refused' } }, 409))
        );
        await expect(sampleChatResponse('/v1/harness', 's1', 't1', [])).rejects.toThrow(
            'sample refused'
        );
    });
});
