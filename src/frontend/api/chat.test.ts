// Chat-assistant API client tests.
//
// These tests pin the dashboard's side of the fixed chat-assistant contract:
//   - exact health/conversation/models/sample URLs (100-item page size, cursor
//     append), and the GET /health identity envelope (service/api_version/
//     api_root validated; any real listener port accepted),
//   - safe multi-page walking (repeating cursor, duplicate ids),
//   - the exact POST body (client-owned message array + optional one-shot model),
//   - fixed 5182 presets: loopback pages stay on 127.0.0.1, EVERY other page
//     uses 192.168.50.109 and never derives the page hostname,
//   - root storage under the v3 key, while legacy/v2 keys are ignored and left
//     untouched,
//   - actionable diagnostics for generic-harness roots, the reserved 5181 port
//     (corrected to 5182), and HTTPS→HTTP roots,
//   - model catalog parsing (default/observed/malformed entries),
//   - explicit model-override storage (blank clears; conversation defaults are
//     never persisted by this module).
// Every network call is an injected/mocked fetch: nothing here dials a server.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    CHAT_ASSISTANT_CONVERSATION_STORAGE_KEY,
    CHAT_ASSISTANT_HEALTH_API_VERSION,
    CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR,
    CHAT_ASSISTANT_HEALTH_SERVICE,
    CHAT_ASSISTANT_LAN_ROOT,
    CHAT_ASSISTANT_LOCALHOST_ROOT,
    CHAT_ASSISTANT_MODEL_STORAGE_KEY,
    CHAT_ASSISTANT_PATH,
    CHAT_ASSISTANT_ROOT_STORAGE_KEY,
    CHAT_CONVERSATION_UNTITLED_LABEL,
    LEGACY_CHAT_API_ROOT_STORAGE_KEY,
    SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2,
    chatAssistantRootProblem,
    chatAssistantServerHint,
    chatConversationsUrl,
    chatConversationLabel,
    chatHealthUrl,
    chatModelsUrl,
    chatSampleStreamUrl,
    chatSampleUrl,
    clearStoredChatAssistantConversation,
    clearStoredChatAssistantModel,
    defaultChatAssistantRoot,
    describeChatAssistantTransportError,
    fetchChatAssistantHealth,
    fetchChatConversations,
    fetchChatModelCatalog,
    isGenericHarnessChatRoot,
    isReservedGenericHarnessPortRoot,
    normalizeChatAssistantRoot,
    parseChatAssistantHealth,
    parseChatModelCatalog,
    persistChatAssistantConversation,
    persistChatAssistantModel,
    persistChatAssistantRoot,
    readStoredChatAssistantConversation,
    readStoredChatAssistantModel,
    readStoredChatAssistantRoot,
    resolveChatAssistantRoot,
    resolveChatAssistantRootOverride,
    sampleChatResponse,
    sortChatConversations,
    streamChatSample
} from './chat';

// One JSON response helper so every mocked reply uses the same headers.
const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
    });

const page = (items: unknown[], nextCursor: string | null = null): Response =>
    jsonResponse({ items, limit: 100, next_cursor: nextCursor, observed_at: 1, revision: 1 });

const catalog = (value: unknown): Response => jsonResponse(value);

afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
});

// ── Root normalization / resolution / persistence ───────────────────────────

describe('chat-assistant root normalization', () => {
    it('accepts absolute http(s) roots and trims every trailing slash', () => {
        expect(normalizeChatAssistantRoot('http://127.0.0.1:5182/v1/chat-assistant///')).toBe(
            'http://127.0.0.1:5182/v1/chat-assistant'
        );
        expect(normalizeChatAssistantRoot(' https://api.example.com/v1/chat-assistant/ ')).toBe(
            'https://api.example.com/v1/chat-assistant'
        );
        expect(normalizeChatAssistantRoot('http://host:5182')).toBe('http://host:5182');
    });

    it('accepts same-origin paths and represents the origin root as empty', () => {
        expect(normalizeChatAssistantRoot('/v1/chat-assistant/')).toBe('/v1/chat-assistant');
        expect(normalizeChatAssistantRoot('/')).toBe('');
        expect(normalizeChatAssistantRoot('  /v1/chat-assistant  ')).toBe('/v1/chat-assistant');
    });

    it('rejects blank, non-http schemes, protocol-relative paths, query and hash', () => {
        expect(normalizeChatAssistantRoot('')).toBeNull();
        expect(normalizeChatAssistantRoot('   ')).toBeNull();
        expect(normalizeChatAssistantRoot('ftp://host/v1/chat-assistant')).toBeNull();
        expect(normalizeChatAssistantRoot('javascript:alert(1)')).toBeNull();
        expect(normalizeChatAssistantRoot('//evil.example/v1/chat-assistant')).toBeNull();
        expect(normalizeChatAssistantRoot('relative/path')).toBeNull();
        expect(normalizeChatAssistantRoot('/v1/chat-assistant?x=1')).toBeNull();
        expect(normalizeChatAssistantRoot('/v1/chat-assistant#frag')).toBeNull();
        expect(normalizeChatAssistantRoot('http://host/v1/chat-assistant?x=1')).toBeNull();
    });

    it('presets loopback to 127.0.0.1 and every non-loopback page to the fixed LAN server', () => {
        expect(CHAT_ASSISTANT_LOCALHOST_ROOT).toBe(
            'http://127.0.0.1:5182/v1/chat-assistant'
        );
        expect(CHAT_ASSISTANT_LAN_ROOT).toBe('http://192.168.50.109:5182/v1/chat-assistant');

        expect(defaultChatAssistantRoot('localhost')).toBe(CHAT_ASSISTANT_LOCALHOST_ROOT);
        expect(defaultChatAssistantRoot('127.0.0.1')).toBe(CHAT_ASSISTANT_LOCALHOST_ROOT);
        expect(defaultChatAssistantRoot('0.0.0.0')).toBe(CHAT_ASSISTANT_LOCALHOST_ROOT);
        expect(defaultChatAssistantRoot('[::1]')).toBe(CHAT_ASSISTANT_LOCALHOST_ROOT);

        // Every non-loopback page uses the SAME fixed LAN server. The page
        // hostname is never inserted into the URL, so a custom DNS page such
        // as comfy.erosire.com cannot generate an API host of its own.
        const nonLoopbackHosts = [
            'comfy.erosire.com',
            'dashboard.example.org',
            '192.168.50.20',
            'erosire.github.io',
            ''
        ];
        for (const host of nonLoopbackHosts) {
            expect(defaultChatAssistantRoot(host)).toBe(CHAT_ASSISTANT_LAN_ROOT);
            expect(defaultChatAssistantRoot(host)).not.toContain('comfy.erosire.com');
        }
    });

    it('reads and validates the ?chatAssistantRoot= override and ignores the legacy parameter', () => {
        expect(
            resolveChatAssistantRootOverride(
                '?chatAssistantRoot=https%3A%2F%2Fapi.example.com%2Fv1%2Fchat-assistant%2F'
            )
        ).toBe('https://api.example.com/v1/chat-assistant');
        expect(resolveChatAssistantRootOverride('?chatAssistantRoot=%2Fv1%2Fchat-assistant')).toBe(
            '/v1/chat-assistant'
        );
        expect(resolveChatAssistantRootOverride('?chatAssistantRoot=javascript%3Aalert(1)')).toBeNull();
        // The old ambiguous parameter may point at the generic harness: ignore it.
        expect(
            resolveChatAssistantRootOverride(
                '?chatApiRoot=http%3A%2F%2Fh%3A5181%2Fv1%2Fharness'
            )
        ).toBeNull();
        expect(
            resolveChatAssistantRootOverride(
                '?chatApiRoot=http%3A%2F%2Fold.example%2Fv1%2Fharness&chatAssistantRoot=%2Fv1%2Fchat-assistant'
            )
        ).toBe('/v1/chat-assistant');
        expect(resolveChatAssistantRootOverride('?baseUrl=x')).toBeNull();
        expect(resolveChatAssistantRootOverride('')).toBeNull();

        // The custom DNS string may appear only when the user explicitly sets
        // it as the override; it is never derived from the page hostname.
        expect(
            resolveChatAssistantRootOverride(
                '?chatAssistantRoot=http%3A%2F%2Fcomfy.erosire.com%3A5182%2Fv1%2Fchat-assistant'
            )
        ).toBe('http://comfy.erosire.com:5182/v1/chat-assistant');
    });

    it('resolves override > remembered > preset', () => {
        // Bare state → fixed preset; a public page hostname never leaks in.
        expect(resolveChatAssistantRoot('localhost', '')).toBe(CHAT_ASSISTANT_LOCALHOST_ROOT);
        expect(resolveChatAssistantRoot('example.com', '')).toBe(CHAT_ASSISTANT_LAN_ROOT);
        expect(resolveChatAssistantRoot('comfy.erosire.com', '')).toBe(
            CHAT_ASSISTANT_LAN_ROOT
        );

        // Remembered root beats the preset.
        expect(persistChatAssistantRoot('http://saved.example/v1/chat-assistant/')).toEqual({
            root: 'http://saved.example/v1/chat-assistant',
            stored: true
        });
        expect(resolveChatAssistantRoot('localhost', '')).toBe(
            'http://saved.example/v1/chat-assistant'
        );

        // Override beats the remembered root.
        expect(
            resolveChatAssistantRoot(
                'localhost',
                '?chatAssistantRoot=http%3A%2F%2Foverride.example%2Fv1%2Fchat-assistant'
            )
        ).toBe('http://override.example/v1/chat-assistant');
    });

    it('persists the normalized root under the v3 key only', () => {
        expect(persistChatAssistantRoot('/v1/chat-assistant/')).toEqual({
            root: '/v1/chat-assistant',
            stored: true
        });
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe('/v1/chat-assistant');
        expect(readStoredChatAssistantRoot()).toBe('/v1/chat-assistant');
        expect(localStorage.getItem(LEGACY_CHAT_API_ROOT_STORAGE_KEY)).toBeNull();
        expect(
            localStorage.getItem(SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2)
        ).toBeNull();

        expect(persistChatAssistantRoot('ftp://nope')).toBeNull();
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe('/v1/chat-assistant');
    });

    it('ignores and leaves every v2 remembered root untouched', () => {
        const supersededRoots = [
            'http://comfy.erosire.com:5182/v1/chat-assistant',
            'http://192.168.50.109:5181/v1/chat-assistant',
            'http://custom.example:6001/v1/chat-assistant'
        ];

        supersededRoots.forEach((supersededRoot) => {
            localStorage.clear();
            localStorage.setItem(
                SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2,
                supersededRoot
            );

            // The v2 value is NOT a fallback: the fixed preset wins.
            expect(readStoredChatAssistantRoot()).toBeNull();
            expect(resolveChatAssistantRoot('localhost', '')).toBe(
                CHAT_ASSISTANT_LOCALHOST_ROOT
            );
            expect(resolveChatAssistantRoot('comfy.erosire.com', '')).toBe(
                CHAT_ASSISTANT_LAN_ROOT
            );

            // Persisting a new root writes v3 and leaves the v2 bytes alone.
            persistChatAssistantRoot('/v1/chat-assistant');
            expect(
                localStorage.getItem(SUPERSEDED_CHAT_ASSISTANT_ROOT_STORAGE_KEY_V2)
            ).toBe(supersededRoot);
            expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe(
                '/v1/chat-assistant'
            );
        });
    });

    it('ignores and never rewrites the legacy generic-harness root key', () => {
        localStorage.setItem(
            LEGACY_CHAT_API_ROOT_STORAGE_KEY,
            'http://192.168.50.109:5181/v1/harness'
        );
        localStorage.setItem('chatApiRoot', '/v1/harness');

        // The ambiguous legacy value is NOT a fallback: the host preset wins.
        expect(readStoredChatAssistantRoot()).toBeNull();
        expect(resolveChatAssistantRoot('localhost', '')).toBe(CHAT_ASSISTANT_LOCALHOST_ROOT);

        persistChatAssistantRoot('/v1/chat-assistant');
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe('/v1/chat-assistant');
        // The old value is left untouched for a possible manual migration.
        expect(localStorage.getItem(LEGACY_CHAT_API_ROOT_STORAGE_KEY)).toBe(
            'http://192.168.50.109:5181/v1/harness'
        );
        expect(localStorage.getItem('chatApiRoot')).toBe('/v1/harness');
    });

    it('treats the same-origin root / as the persistent empty-string sentinel', () => {
        // Apply('/') → persist → reload must survive every step and every
        // request builder.
        expect(persistChatAssistantRoot('/')).toEqual({ root: '', stored: true });
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe('');
        expect(readStoredChatAssistantRoot()).toBe('');
        expect(resolveChatAssistantRoot('localhost', '')).toBe('');
        expect(resolveChatAssistantRootOverride('?chatAssistantRoot=%2F')).toBe('');

        // A stored empty string is a real "same origin" choice, not absence.
        localStorage.setItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY, '');
        expect(readStoredChatAssistantRoot()).toBe('');
    });

    it('handles unavailable or refusing storage without throwing', () => {
        vi.stubGlobal('localStorage', {
            getItem: () => {
                throw new Error('storage denied');
            },
            setItem: () => {
                throw new Error('storage denied');
            },
            removeItem: () => {
                throw new Error('storage denied');
            }
        });

        expect(readStoredChatAssistantRoot()).toBeNull();
        // The caller gets the usable root but an honest "not saved" flag.
        expect(persistChatAssistantRoot('http://chat.example/v1/chat-assistant')).toEqual({
            root: 'http://chat.example/v1/chat-assistant',
            stored: false
        });
        expect(resolveChatAssistantRoot('localhost', '')).toBe(CHAT_ASSISTANT_LOCALHOST_ROOT);
        // Model overrides are best-effort too; the trimmed value still applies.
        expect(readStoredChatAssistantModel()).toBe('');
        expect(persistChatAssistantModel('  model-x  ')).toBe('model-x');
        expect(clearStoredChatAssistantModel()).toBeUndefined();
    });
});

// ── Explicit model override storage ─────────────────────────────────────────

describe('chat-assistant model override storage', () => {
    it('persists a trimmed nonblank override under the comfy-only model key', () => {
        expect(persistChatAssistantModel('  claude-sonnet  ')).toBe('claude-sonnet');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBe('claude-sonnet');
        expect(readStoredChatAssistantModel()).toBe('claude-sonnet');
    });

    it('clears the key when the override is blank (Use conversation model)', () => {
        persistChatAssistantModel('claude-sonnet');
        expect(persistChatAssistantModel('   ')).toBe('');
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();
        expect(readStoredChatAssistantModel()).toBe('');

        persistChatAssistantModel('claude-sonnet');
        clearStoredChatAssistantModel();
        expect(localStorage.getItem(CHAT_ASSISTANT_MODEL_STORAGE_KEY)).toBeNull();
    });

    it('does not touch the root keys and ignores the legacy model-less setup', () => {
        localStorage.setItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY, '/v1/chat-assistant');
        persistChatAssistantModel('model-a');
        expect(localStorage.getItem(CHAT_ASSISTANT_ROOT_STORAGE_KEY)).toBe('/v1/chat-assistant');
        expect(localStorage.getItem(LEGACY_CHAT_API_ROOT_STORAGE_KEY)).toBeNull();
        expect(readStoredChatAssistantModel()).toBe('model-a');
    });
});

// ── URL builders ────────────────────────────────────────────────────────────

describe('chat-assistant URL builders', () => {
    it('builds exact health/conversation/models/sample URLs and encodes ids and cursors', () => {
        expect(chatHealthUrl('http://h:5182/v1/chat-assistant/')).toBe(
            'http://h:5182/v1/chat-assistant/health'
        );
        expect(chatConversationsUrl('http://h:1/v1/chat-assistant/')).toBe(
            'http://h:1/v1/chat-assistant/conversations?limit=100'
        );
        expect(chatConversationsUrl('http://h:1/v1/chat-assistant', 'a b')).toBe(
            'http://h:1/v1/chat-assistant/conversations?limit=100&cursor=a%20b'
        );
        expect(chatModelsUrl('/v1/chat-assistant')).toBe('/v1/chat-assistant/models');
        expect(chatSampleUrl('http://h/v1/chat-assistant', 's/1')).toBe(
            'http://h/v1/chat-assistant/conversations/s%2F1/sample'
        );
        expect(chatSampleStreamUrl('http://h/v1/chat-assistant', 's/1')).toBe(
            'http://h/v1/chat-assistant/conversations/s%2F1/sample/stream'
        );
        expect(() => chatConversationsUrl('ftp://nope')).toThrow(
            'The chat-assistant root is not a valid http(s) URL or same-origin path.'
        );
    });

    it('builds same-origin URLs from the empty-string root sentinel', () => {
        expect(chatHealthUrl('')).toBe('/health');
        expect(chatConversationsUrl('')).toBe('/conversations?limit=100');
        expect(chatConversationsUrl('', 'a b')).toBe('/conversations?limit=100&cursor=a%20b');
        expect(chatModelsUrl('')).toBe('/models');
        expect(chatSampleUrl('', 's 1')).toBe('/conversations/s%201/sample');
    });
});

// ── Root diagnostics ────────────────────────────────────────────────────────

describe('chat-assistant root diagnostics', () => {
    it('detects generic harness roots and the reserved 5181 port', () => {
        expect(isGenericHarnessChatRoot('/v1/harness')).toBe(true);
        expect(isGenericHarnessChatRoot('/v1/harness/')).toBe(true);
        expect(isGenericHarnessChatRoot('http://h:5181/v1/harness')).toBe(true);
        expect(isGenericHarnessChatRoot('http://h:5181/v1/harness/')).toBe(true);
        expect(isGenericHarnessChatRoot('/v1/chat-assistant')).toBe(false);
        expect(isGenericHarnessChatRoot('http://h:5182/v1/chat-assistant')).toBe(false);
        expect(isGenericHarnessChatRoot('')).toBe(false);

        expect(isReservedGenericHarnessPortRoot('http://h:5181/v1/chat-assistant')).toBe(true);
        expect(isReservedGenericHarnessPortRoot('http://h:5181')).toBe(true);
        expect(isReservedGenericHarnessPortRoot('http://192.168.50.109:5181/v1/chat-assistant')).toBe(
            true
        );
        // Custom non-5181 ports stay legal for intentional deployments.
        expect(isReservedGenericHarnessPortRoot('http://h:6001/v1/chat-assistant')).toBe(false);
        expect(isReservedGenericHarnessPortRoot('http://h:5182/v1/chat-assistant')).toBe(false);
        expect(isReservedGenericHarnessPortRoot('/v1/chat-assistant')).toBe(false);
        expect(isReservedGenericHarnessPortRoot('')).toBe(false);
    });

    it('explains a generic harness root and names the 5182 chat-assistant replacement', () => {
        expect(chatAssistantRootProblem('http://h:5181/v1/harness')).toBe(
            'This root targets the generic harness (/v1/harness). The dashboard only uses ' +
                'the chat-assistant server: enter http://h:5182/v1/chat-assistant ' +
                '(port 5182, path /v1/chat-assistant).'
        );
        expect(chatAssistantRootProblem('/v1/harness')).toBe(
            'This root targets the generic harness (/v1/harness). The dashboard only uses ' +
                'the chat-assistant server: enter /v1/chat-assistant ' +
                '(port 5182, path /v1/chat-assistant).'
        );
    });

    it('corrects a chat-assistant URL on the reserved generic 5181 port to 5182', () => {
        expect(chatAssistantRootProblem('http://h:5181/v1/chat-assistant')).toBe(
            'This root targets port 5181, which is reserved for the generic harness. The ' +
                'dashboard only uses the chat-assistant server on port 5182: enter ' +
                'http://h:5182/v1/chat-assistant (port 5182, path /v1/chat-assistant).'
        );
        // A custom non-5181 port is intentionally NOT prevented.
        expect(chatAssistantRootProblem('http://h:6001/v1/chat-assistant')).toBeNull();
        expect(chatAssistantRootProblem('http://h:5182/v1/chat-assistant')).toBeNull();
    });

    it('accepts the fixed LAN root regardless of the page protocol (no mixed-content warning)', () => {
        expect(chatAssistantRootProblem(CHAT_ASSISTANT_LAN_ROOT)).toBeNull();
    });

    it('turns an unreachable chat-assistant root into an actionable transport message', () => {
        expect(
            describeChatAssistantTransportError(
                CHAT_ASSISTANT_LOCALHOST_ROOT,
                'Failed to load chat conversations'
            )
        ).toBe(
            `Failed to load chat conversations: could not reach the chat-assistant server at ` +
                `${CHAT_ASSISTANT_LOCALHOST_ROOT}. ${chatAssistantServerHint()}`
        );
        // A LAN root keeps the same generic transport tail.
        expect(
            describeChatAssistantTransportError(
                'http://192.168.50.109:5182/v1/chat-assistant',
                'Failed to load chat models'
            )
        ).toBe(
            'Failed to load chat models: could not reach the chat-assistant server at ' +
                'http://192.168.50.109:5182/v1/chat-assistant. ' +
                chatAssistantServerHint()
        );
    });

    it('says every origin is allowed and names the remaining transport causes', () => {
        // No origin allowlist exists any more: the hint must say so explicitly,
        // then name the layers that can still fail — wrong root/port, LAN bind,
        // and the browser's PNA permission.
        const hint = chatAssistantServerHint();
        expect(hint).toBe(
            'All browser origins are allowed by the chat-assistant server, so check that ' +
                'it is running on port 5182 and that the root ends with /v1/chat-assistant. ' +
                'A dashboard reaching it over the LAN needs the server to bind a reachable ' +
                'interface with CHAT_ASSISTANT_HOST=0.0.0.0; and a private-network ' +
                "request may still need the browser's Private Network Access permission."
        );
    });

    it('maps fetch-level failures and abort signals distinctly', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')));
        await expect(fetchChatConversations(CHAT_ASSISTANT_LOCALHOST_ROOT)).rejects.toThrow(
            `Failed to load chat conversations: could not reach the chat-assistant server at ` +
                `${CHAT_ASSISTANT_LOCALHOST_ROOT}. ${chatAssistantServerHint()}`
        );

        const abort = new DOMException('Aborted', 'AbortError');
        vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(abort));
        await expect(fetchChatConversations('/v1/chat-assistant')).rejects.toBe(abort);
    });

    it('replaces a 404 from a legacy harness root with the root explanation', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(
                jsonResponse({ error: { message: 'not found' } }, 404)
            )
        );
        await expect(fetchChatConversations('http://h:5181/v1/harness')).rejects.toThrow(
            'This root targets the generic harness (/v1/harness). The dashboard only uses ' +
                'the chat-assistant server: enter http://h:5182/v1/chat-assistant ' +
                '(port 5182, path /v1/chat-assistant).'
        );
    });
});

// ── Conversation listing & paging ───────────────────────────────────────────

describe('chat conversation listing', () => {
    it('follows next_cursor pages, drops duplicate ids and sorts newest first', async () => {
        const fetchMock = vi
            .fn()
            // First page: one malformed row, two valid rows (s1 is older).
            .mockResolvedValueOnce(
                page(
                    [
                        {
                            id: 's1',
                            title: 'Older',
                            updated_at: 10,
                            model: 'alpha',
                            status: 'idle',
                            created_at: 1,
                            turn_count: 3,
                            thread_count: 2
                        },
                        { id: 7 },
                        { id: 's2', title: 'Newer', updated_at: 30, turn_count: 4 }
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
                        { id: 's3', title: 'Middle', updated_at: 20, model: '  ' }
                    ],
                    null
                )
            );
        vi.stubGlobal('fetch', fetchMock);

        const conversations = await fetchChatConversations(
            'http://h/v1/chat-assistant'
        );

        expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
            'http://h/v1/chat-assistant/conversations?limit=100',
            'http://h/v1/chat-assistant/conversations?limit=100&cursor=c1'
        ]);
        expect(conversations).toEqual([
            { id: 's2', title: 'Newer', updated_at: 30, turn_count: 4 },
            { id: 's3', title: 'Middle', updated_at: 20 },
            {
                id: 's1',
                title: 'Older',
                updated_at: 10,
                model: 'alpha',
                status: 'idle',
                created_at: 1,
                turn_count: 3,
                thread_count: 2
            }
        ]);
    });

    it('stops on a repeating cursor instead of looping forever', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(page([{ id: 'a', updated_at: 1 }], 'repeat'))
            .mockResolvedValueOnce(page([{ id: 'b', updated_at: 2 }], 'repeat'))
            .mockResolvedValueOnce(page([{ id: 'c', updated_at: 3 }], null));
        vi.stubGlobal('fetch', fetchMock);

        const conversations = await fetchChatConversations('/v1/chat-assistant');

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(conversations).toEqual([
            { id: 'b', updated_at: 2 },
            { id: 'a', updated_at: 1 }
        ]);
    });

    it('rejects a page whose items field is not an array', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({ next_cursor: null })));

        await expect(fetchChatConversations('/v1/chat-assistant')).rejects.toThrow(
            'The chat API returned an invalid conversations page.'
        );
    });

    it('maps a server error envelope to its message', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(
                jsonResponse({ error: { message: 'chat-assistant unavailable' } }, 503)
            )
        );

        await expect(fetchChatConversations('/v1/chat-assistant')).rejects.toThrow(
            'chat-assistant unavailable'
        );
    });

    it('maps a non-JSON success body and keeps the status fallback for non-JSON errors', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('not json', { status: 200 })));
        await expect(fetchChatConversations('/v1/chat-assistant')).rejects.toThrow(
            'Failed to load chat conversations: the chat API returned a non-JSON response.'
        );

        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('upstream down', { status: 502 })));
        await expect(fetchChatConversations('/v1/chat-assistant')).rejects.toThrow(
            'Failed to load chat conversations (HTTP 502)'
        );
    });

    it('sorts conversations deterministically when updated_at ties', () => {
        expect(
            sortChatConversations([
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
        sortChatConversations(input);
        expect(input).toEqual([
            { id: 'z', updated_at: 1 },
            { id: 'y', updated_at: 2 }
        ]);
    });

    it('labels a conversation by title, falling back to the untitled label', () => {
        expect(chatConversationLabel({ id: 's1', title: '  Readable title  ' })).toBe(
            'Readable title'
        );
        expect(chatConversationLabel({ id: 's2', title: '   ' })).toBe(
            CHAT_CONVERSATION_UNTITLED_LABEL
        );
        expect(chatConversationLabel({ id: 's3' })).toBe(CHAT_CONVERSATION_UNTITLED_LABEL);
    });
});

// ── Model catalog ───────────────────────────────────────────────────────────

describe('chat model catalog', () => {
    it('fetches GET /models and decodes models/default_model/observed_at', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            catalog({
                models: ['alpha', 'beta'],
                default_model: 'beta',
                observed_at: 1234
            })
        );
        vi.stubGlobal('fetch', fetchMock);

        await expect(fetchChatModelCatalog('http://h/v1/chat-assistant')).resolves.toEqual({
            models: ['alpha', 'beta'],
            defaultModel: 'beta',
            observedAt: 1234
        });
        expect(fetchMock.mock.calls[0]).toEqual([
            'http://h/v1/chat-assistant/models',
            { method: 'GET', signal: undefined }
        ]);
    });

    it('skips malformed/blank/duplicate entries and treats a blank default as absent', () => {
        expect(
            parseChatModelCatalog({
                models: ['alpha', 7, '', '   ', 'alpha', 'beta'],
                default_model: '   ',
                observed_at: 'soon'
            })
        ).toEqual({ models: ['alpha', 'beta'] });
        expect(parseChatModelCatalog({ models: [] })).toEqual({ models: [] });
    });

    it('rejects a malformed catalog envelope', () => {
        for (const value of [null, [], {}, { models: 'alpha' }]) {
            expect(() => parseChatModelCatalog(value)).toThrow(
                'The chat API returned an invalid model catalog response.'
            );
        }
    });

    it('maps catalog transport/error/non-JSON failures', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(
                jsonResponse({ error: { message: 'models unavailable' } }, 503)
            )
        );
        await expect(fetchChatModelCatalog('/v1/chat-assistant')).rejects.toThrow(
            'models unavailable'
        );

        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('not json', { status: 200 })));
        await expect(fetchChatModelCatalog('/v1/chat-assistant')).rejects.toThrow(
            'Failed to load chat models: the chat API returned a non-JSON response.'
        );

        vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')));
        await expect(fetchChatModelCatalog('/v1/chat-assistant')).rejects.toThrow(
            `Failed to load chat models: could not reach the chat-assistant server at ` +
                `/v1/chat-assistant. ${chatAssistantServerHint()}`
        );
    });
});

// ── Health identity ─────────────────────────────────────────────────────────

describe('chat-assistant health identity', () => {
    const healthEnvelope = {
        ok: true,
        service: CHAT_ASSISTANT_HEALTH_SERVICE,
        api_version: CHAT_ASSISTANT_HEALTH_API_VERSION,
        api_root: CHAT_ASSISTANT_PATH,
        port: 6001,
        epoch: 'epoch-7'
    };

    const decodedHealth = {
        service: CHAT_ASSISTANT_HEALTH_SERVICE,
        apiVersion: CHAT_ASSISTANT_HEALTH_API_VERSION,
        apiRoot: CHAT_ASSISTANT_PATH,
        port: 6001,
        epoch: 'epoch-7'
    };

    it('decodes the exact health envelope and does not require port 5182', () => {
        expect(parseChatAssistantHealth(healthEnvelope)).toEqual(decodedHealth);
        expect(parseChatAssistantHealth({ ...healthEnvelope, port: 5182 })).toEqual({
            ...decodedHealth,
            port: 5182
        });
    });

    it('rejects malformed health envelopes with the identity error', () => {
        expect(() => parseChatAssistantHealth(null)).toThrow(
            CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR
        );
        expect(() => parseChatAssistantHealth([])).toThrow(
            CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR
        );
        expect(() => parseChatAssistantHealth({})).toThrow(
            CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR
        );
        expect(() => parseChatAssistantHealth({ ...healthEnvelope, ok: false })).toThrow(
            CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR
        );
        expect(() =>
            parseChatAssistantHealth({ ...healthEnvelope, service: 'generic-harness' })
        ).toThrow(CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR);
        expect(() =>
            parseChatAssistantHealth({ ...healthEnvelope, api_version: 'v2' })
        ).toThrow(CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR);
        expect(() =>
            parseChatAssistantHealth({ ...healthEnvelope, api_root: '/v1/harness' })
        ).toThrow(CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR);
        expect(() =>
            parseChatAssistantHealth({ ...healthEnvelope, port: '6001' })
        ).toThrow(CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR);
        expect(() => parseChatAssistantHealth({ ...healthEnvelope, epoch: 7 })).toThrow(
            CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR
        );

        const withoutPort: Record<string, unknown> = { ...healthEnvelope };
        delete withoutPort.port;
        expect(() => parseChatAssistantHealth(withoutPort)).toThrow(
            CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR
        );

        const withoutEpoch: Record<string, unknown> = { ...healthEnvelope };
        delete withoutEpoch.epoch;
        expect(() => parseChatAssistantHealth(withoutEpoch)).toThrow(
            CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR
        );
    });

    it('fetches {root}/health with GET and returns the typed identity', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(healthEnvelope));
        vi.stubGlobal('fetch', fetchMock);

        await expect(
            fetchChatAssistantHealth('http://h:6001/v1/chat-assistant')
        ).resolves.toEqual(decodedHealth);
        expect(fetchMock.mock.calls[0]).toEqual([
            'http://h:6001/v1/chat-assistant/health',
            { method: 'GET', signal: undefined }
        ]);
    });

    it('maps health HTTP/non-JSON/transport failures distinctly', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(
                jsonResponse({ error: { message: 'health missing' } }, 404)
            )
        );
        await expect(
            fetchChatAssistantHealth('http://h:6001/v1/chat-assistant')
        ).rejects.toThrow('health missing');

        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(new Response('upstream down', { status: 502 }))
        );
        await expect(
            fetchChatAssistantHealth('http://h:6001/v1/chat-assistant')
        ).rejects.toThrow('Failed to verify the chat-assistant server (HTTP 502)');

        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(new Response('not json', { status: 200 }))
        );
        await expect(
            fetchChatAssistantHealth('http://h:6001/v1/chat-assistant')
        ).rejects.toThrow(
            'Failed to verify the chat-assistant server: the chat API returned a non-JSON response.'
        );

        vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')));
        await expect(
            fetchChatAssistantHealth('http://h:6001/v1/chat-assistant')
        ).rejects.toThrow(
            'Failed to verify the chat-assistant server: could not reach the chat-assistant ' +
                'server at http://h:6001/v1/chat-assistant. ' +
                chatAssistantServerHint()
        );
    });

    it('rejects a 200 response that is not the chat-assistant service', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(jsonResponse({ ...healthEnvelope, service: 'other' }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(
            fetchChatAssistantHealth('http://h:6001/v1/chat-assistant')
        ).rejects.toThrow(CHAT_ASSISTANT_HEALTH_IDENTITY_ERROR);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('propagates abort errors untouched', async () => {
        const abort = new DOMException('Aborted', 'AbortError');
        vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(abort));

        await expect(
            fetchChatAssistantHealth('/v1/chat-assistant')
        ).rejects.toBe(abort);
    });
});

// ── Sampling ────────────────────────────────────────────────────────────────

describe('chat sampling', () => {
    it('posts { messages, model } and decodes the reply metadata', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            jsonResponse({
                conversation_id: 'srv-conversation',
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
            'http://h/v1/chat-assistant',
            's1',
            [
                { role: 'user', content: 'field text' },
                { role: 'assistant', content: 'previous reply' }
            ],
            '  test-model  '
        );

        expect(fetchMock.mock.calls[0]).toEqual([
            'http://h/v1/chat-assistant/conversations/s1/sample',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body:
                    '{"messages":[' +
                    '{"role":"user","content":"field text"},' +
                    '{"role":"assistant","content":"previous reply"}],' +
                    '"model":"test-model"}',
                signal: undefined
            }
        ]);
        expect(result).toEqual({
            conversationId: 'srv-conversation',
            content: 'generated reply',
            reasoning: 'because',
            model: 'test-model',
            usage: { prompt_tokens: 4 }
        });
    });

    it('omits model for a blank override, allows an empty message array, and falls back to the requested conversation id', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            jsonResponse({ message: { content: 'continued reply' } })
        );
        vi.stubGlobal('fetch', fetchMock);

        await expect(
            sampleChatResponse('/v1/chat-assistant', 's1', [], '   ')
        ).resolves.toEqual({
            conversationId: 's1',
            content: 'continued reply'
        });

        expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({
            messages: []
        });
    });

    it('omits model when it is undefined', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            jsonResponse({ message: { content: 'reply' } })
        );
        vi.stubGlobal('fetch', fetchMock);

        await sampleChatResponse('/v1/chat-assistant', 's1', [
            { role: 'user', content: 'text' }
        ]);

        expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({
            messages: [{ role: 'user', content: 'text' }]
        });
    });

    it('rejects an empty or whitespace-only 200 answer as malformed', async () => {
        for (const content of ['', '   \n\t ']) {
            vi.stubGlobal(
                'fetch',
                vi.fn().mockResolvedValueOnce(jsonResponse({ message: { content } }))
            );
            await expect(
                sampleChatResponse('/v1/chat-assistant', 's1', [])
            ).rejects.toThrow('The chat API returned an invalid generation response.');
        }
    });

    it('preserves nonempty answer bytes exactly (no trimming)', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(
                jsonResponse({ message: { content: '  padded reply\n' } })
            )
        );
        await expect(
            sampleChatResponse('/v1/chat-assistant', 's1', [])
        ).resolves.toEqual({
            conversationId: 's1',
            content: '  padded reply\n'
        });
    });

    it('rejects malformed responses and server error envelopes', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(
                jsonResponse({ conversation_id: 's', message: {} })
            )
        );
        await expect(
            sampleChatResponse('/v1/chat-assistant', 's1', [])
        ).rejects.toThrow('The chat API returned an invalid generation response.');

        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValueOnce(
                jsonResponse({ error: { message: 'sample refused' } }, 409)
            )
        );
        await expect(
            sampleChatResponse('/v1/chat-assistant', 's1', [])
        ).rejects.toThrow('sample refused');
    });
});

// ── Conversation selection storage (R8) ─────────────────────────────────────

describe('chat-assistant conversation selection storage', () => {
    it('round-trips one global conversation id and clears on blank', () => {
        // Nothing remembered initially.
        expect(readStoredChatAssistantConversation()).toBe('');

        expect(persistChatAssistantConversation('  srv-conversation  ')).toBe('srv-conversation');
        expect(localStorage.getItem(CHAT_ASSISTANT_CONVERSATION_STORAGE_KEY)).toBe(
            'srv-conversation'
        );
        expect(readStoredChatAssistantConversation()).toBe('srv-conversation');

        // A blank selection removes the key (never lingers as a remembered id).
        expect(persistChatAssistantConversation('   ')).toBe('');
        expect(localStorage.getItem(CHAT_ASSISTANT_CONVERSATION_STORAGE_KEY)).toBeNull();
        expect(readStoredChatAssistantConversation()).toBe('');

        persistChatAssistantConversation('another');
        clearStoredChatAssistantConversation();
        expect(readStoredChatAssistantConversation()).toBe('');
    });
});

// ── Streaming generation (R9/R10 transport) ────────────────────────────────

/** One SSE `data:` frame line (comments are passed through verbatim). */
const sseFrame = (value: unknown): string =>
    typeof value === 'string' ? value : `data: ${JSON.stringify(value)}\n\n`;

/** A complete SSE response whose body ends after the given chunks. */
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

/** A live SSE response the test feeds frame by frame. */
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
        sendRaw(chunk: string) {
            streamController!.enqueue(encoder.encode(chunk));
        },
        close() {
            streamController!.close();
        },
        error(reason: unknown) {
            streamController!.error(reason);
        }
    };
};

/** Flush the fetch/stream microtask chain without timers. */
const flushStream = async () => {
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
};

describe('chat streaming sampling', () => {
    it('POSTs the sample body with Accept: text/event-stream and decodes delta/done frames', async () => {
        const deltas: string[] = [];
        const fetchMock = vi.fn(async () =>
            sseResponse(
                // A comment line is a keepalive and must be ignored.
                ': connected\n\n',
                sseFrame({ type: 'delta', delta: 'Hel' }),
                sseFrame({ type: 'delta', delta: 'lo' }),
                sseFrame({
                    type: 'done',
                    conversation_id: 'srv-conversation',
                    message: {
                        // Authoritative final content differs from the accumulated
                        // deltas so the test pins the `done` precedence.
                        content: 'Hello (normalized)',
                        reasoning: 'because',
                        model: 'test-model',
                        usage: { prompt_tokens: 4 }
                    }
                })
            )
        );
        vi.stubGlobal('fetch', fetchMock);

        const result = await streamChatSample(
            'http://h/v1/chat-assistant',
            's 1',
            [
                { role: 'user', content: 'field text' },
                { role: 'assistant', content: 'previous reply' }
            ],
            '  test-model  ',
            { onDelta: (accumulated) => deltas.push(accumulated) }
        );

        expect(fetchMock.mock.calls[0]).toEqual([
            'http://h/v1/chat-assistant/conversations/s%201/sample/stream',
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'text/event-stream'
                },
                body:
                    '{"messages":[' +
                    '{"role":"user","content":"field text"},' +
                    '{"role":"assistant","content":"previous reply"}],' +
                    '"model":"test-model"}',
                signal: undefined
            }
        ]);
        // Deltas carry the ACCUMULATED text, not the chunk.
        expect(deltas).toEqual(['Hel', 'Hello']);
        expect(result).toEqual({
            content: 'Hello (normalized)',
            aborted: false,
            conversationId: 'srv-conversation',
            reasoning: 'because',
            model: 'test-model',
            usage: { prompt_tokens: 4 }
        });
    });

    it('reset clears the accumulation and reports the reset callback', async () => {
        const deltas: string[] = [];
        let resets = 0;
        vi.stubGlobal(
            'fetch',
            vi.fn(async () =>
                sseResponse(
                    sseFrame({ type: 'delta', delta: 'discarded' }),
                    sseFrame({ type: 'reset' }),
                    sseFrame({ type: 'delta', delta: 'kept' }),
                    sseFrame({ type: 'done', message: { content: 'kept' } })
                )
            )
        );

        const result = await streamChatSample('/v1/chat-assistant', 's1', [], undefined, {
            onDelta: (accumulated) => deltas.push(accumulated),
            onReset: () => {
                resets += 1;
            }
        });

        expect(resets).toBe(1);
        // The pre-reset delta was painted, then cleared, then rebuilt.
        expect(deltas).toEqual(['discarded', 'kept']);
        expect(result).toEqual({
            content: 'kept',
            aborted: false,
            conversationId: 's1'
        });
    });

    it('a done frame without content falls back to the accumulated text', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () =>
                sseResponse(
                    sseFrame({ type: 'delta', delta: 'accumulated reply' }),
                    sseFrame({ type: 'done' })
                )
            )
        );

        await expect(streamChatSample('/v1/chat-assistant', 's1', [])).resolves.toEqual({
            content: 'accumulated reply',
            aborted: false,
            conversationId: 's1'
        });
    });

    it('a stream-time error frame rejects with the server message', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () =>
                sseResponse(
                    sseFrame({ type: 'delta', delta: 'partial' }),
                    sseFrame({ type: 'error', error: { message: 'provider refused' } })
                )
            )
        );

        await expect(streamChatSample('/v1/chat-assistant', 's1', [])).rejects.toThrow(
            'provider refused'
        );
    });

    it('rejects a non-2xx JSON failure envelope with its message', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => jsonResponse({ error: { message: 'sample refused' } }, 409))
        );

        await expect(streamChatSample('/v1/chat-assistant', 's1', [])).rejects.toThrow(
            'sample refused'
        );
    });

    it('settles a client abort as a neutral result holding the partial text', async () => {
        const live = openSseStream();
        vi.stubGlobal('fetch', vi.fn(async () => live.response));
        const controller = new AbortController();
        let firstDeltaResolved: (() => void) | null = null;
        const firstDelta = new Promise<void>((resolve) => {
            firstDeltaResolved = resolve;
        });

        const resultPromise = streamChatSample('/v1/chat-assistant', 's1', [], undefined, {
            signal: controller.signal,
            onDelta: () => firstDeltaResolved?.()
        });
        await flushStream();

        live.send({ type: 'delta', delta: 'partial ' });
        live.send({ type: 'delta', delta: 'reply' });
        await firstDelta;
        await flushStream();

        controller.abort();
        // A real fetch aborts its body stream; mirror that here so the pending
        // read rejects like the browser would.
        live.error(new DOMException('Aborted', 'AbortError'));

        await expect(resultPromise).resolves.toEqual({
            content: 'partial reply',
            aborted: true,
            conversationId: 's1'
        });
    });

    it('a clean 200 close without done is a truncated stream, not a success', async () => {
        const live = openSseStream();
        vi.stubGlobal('fetch', vi.fn(async () => live.response));

        const resultPromise = streamChatSample('/v1/chat-assistant', 's1', []);
        await flushStream();
        live.send({ type: 'delta', delta: 'only partial' });
        live.close();

        await expect(resultPromise).rejects.toThrow(
            'The chat stream ended before it reported done.'
        );
    });
});
