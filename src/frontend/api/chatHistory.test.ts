// Chat-history API client tests.
//
// Pins the fixed per-chatbox contract the dashboard relies on:
//   GET/PUT {baseUrl}/workflows/{workflowId}/chat/{chatboxKey}
// with workflow id and chatbox key encoded as single path segments, the full
// message array as the PUT body, and the GET/PUT envelope decoding. All
// network is mocked; no server is required.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    chatHistoryUrl,
    fetchChatHistory,
    parseChatHistory,
    saveChatHistory,
    type ChatHistoryMessage
} from './chatHistory';

const BASE = 'http://localhost:9000/v1/comfy';
const WORKFLOW = 'workflow 1';
const CHATBOX = '7:0';
const EXPECTED_URL = 'http://localhost:9000/v1/comfy/workflows/workflow%201/chat/7%3A0';

const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
    });

beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('chatHistoryUrl', () => {
    it('encodes the workflow id and the node:widget chatbox key as single path segments', () => {
        expect(chatHistoryUrl(BASE, WORKFLOW, CHATBOX)).toBe(EXPECTED_URL);
        expect(chatHistoryUrl(BASE, 'a/b', 'c/d')).toBe(
            'http://localhost:9000/v1/comfy/workflows/a%2Fb/chat/c%2Fd'
        );
    });
});

describe('parseChatHistory', () => {
    it('keeps only valid roles/content and normalizes the envelope fields', () => {
        expect(
            parseChatHistory({
                chatboxKey: '7:0',
                messages: [
                    { role: 'assistant', content: 'kept' },
                    { role: 'system', content: 'dropped role' },
                    { role: 'user', content: 42 },
                    { role: 'user', content: 'typed' },
                    null
                ],
                updatedDate: '2026-01-01T00:00:00.000Z'
            })
        ).toEqual({
            chatboxKey: '7:0',
            messages: [
                { role: 'assistant', content: 'kept' },
                { role: 'user', content: 'typed' }
            ],
            updatedDate: '2026-01-01T00:00:00.000Z'
        });
    });

    it('returns the empty envelope for a malformed body', () => {
        expect(parseChatHistory(null)).toEqual({ chatboxKey: '', messages: [], updatedDate: null });
        expect(parseChatHistory({ messages: 'not-a-list' })).toEqual({
            chatboxKey: '',
            messages: [],
            updatedDate: null
        });
    });
});

describe('fetchChatHistory', () => {
    it('GETs the encoded route and decodes a saved transcript', async () => {
        const messages: ChatHistoryMessage[] = [
            { role: 'assistant', content: 'first' },
            { role: 'user', content: 'second' }
        ];
        vi.mocked(fetch).mockResolvedValue(
            jsonResponse({ chatboxKey: CHATBOX, messages, updatedDate: '2026-01-01T00:00:00.000Z' })
        );

        const history = await fetchChatHistory(BASE, WORKFLOW, CHATBOX);

        expect(vi.mocked(fetch).mock.calls).toEqual([[EXPECTED_URL, { signal: undefined }]]);
        expect(history).toEqual({
            chatboxKey: CHATBOX,
            messages,
            updatedDate: '2026-01-01T00:00:00.000Z'
        });
    });

    it('treats "no saved history" as a successful empty transcript', async () => {
        vi.mocked(fetch).mockResolvedValue(
            jsonResponse({ chatboxKey: CHATBOX, messages: [], updatedDate: null })
        );

        expect(await fetchChatHistory(BASE, WORKFLOW, CHATBOX)).toEqual({
            chatboxKey: CHATBOX,
            messages: [],
            updatedDate: null
        });
    });

    it('forwards the abort signal', async () => {
        const controller = new AbortController();
        vi.mocked(fetch).mockResolvedValue(
            jsonResponse({ chatboxKey: CHATBOX, messages: [], updatedDate: null })
        );

        await fetchChatHistory(BASE, WORKFLOW, CHATBOX, { signal: controller.signal });

        expect(vi.mocked(fetch).mock.calls[0][1]).toEqual({ signal: controller.signal });
    });

    it('surfaces the server error envelope and the status fallback', async () => {
        vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ error: 'history down' }, 503));
        await expect(fetchChatHistory(BASE, WORKFLOW, CHATBOX)).rejects.toThrow('history down');

        vi.mocked(fetch).mockResolvedValueOnce(new Response('not json', { status: 404 }));
        await expect(fetchChatHistory(BASE, WORKFLOW, CHATBOX)).rejects.toThrow(
            'Failed to fetch chat history (HTTP 404)'
        );
    });
});

describe('saveChatHistory', () => {
    it('PUTs the FULL message array and returns the saved envelope', async () => {
        const messages: ChatHistoryMessage[] = [
            { role: 'assistant', content: 'prompt' },
            { role: 'assistant', content: '' }
        ];
        vi.mocked(fetch).mockResolvedValue(
            jsonResponse({ chatboxKey: CHATBOX, messages, updatedDate: '2026-01-01T00:00:00.000Z' })
        );

        const saved = await saveChatHistory(BASE, WORKFLOW, CHATBOX, messages);

        expect(vi.mocked(fetch).mock.calls).toEqual([
            [
                EXPECTED_URL,
                {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ messages }),
                    signal: undefined
                }
            ]
        ]);
        expect(saved).toEqual({
            chatboxKey: CHATBOX,
            messages,
            updatedDate: '2026-01-01T00:00:00.000Z'
        });
    });

    it('surfaces a structured 400 error without claiming a save', async () => {
        vi.mocked(fetch).mockResolvedValue(
            jsonResponse({ error: { message: 'invalid chatbox key' } }, 400)
        );

        await expect(saveChatHistory(BASE, WORKFLOW, CHATBOX, [])).rejects.toThrow(
            'invalid chatbox key'
        );
    });
});
