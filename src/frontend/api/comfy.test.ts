// Run-command API client tests.
//
// The dashboard's ONLY orchestration call is POST /workflows/:id/run. This
// module test pins the exact HTTP shape (URL, method, headers, JSON body) and
// the 202 response handling, so the browser can never drift back to a
// multi-step spawn/snapshot/submit sequence.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    runWorkflow,
    listResultAssets,
    updateGeneration,
    updateGenerationResultTags
} from './comfy';
import type { GenerationEntry, ResultAsset } from './comfy';

beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
    vi.unstubAllGlobals();
});

const generation: GenerationEntry = {
    id: 'generation-1',
    status: 'pending',
    createdDate: '2026-08-03T00:00:00.000Z',
    completedDate: null,
    generatedTime: null,
    error: null,
    prompt: {},
    result: [],
    phase: 'spawning',
    runRequested: true
};

describe('runWorkflow', () => {
    it('POSTs the camelCase intent body once and returns the accepted generation', async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify({ generation }), {
                status: 202,
                headers: { 'content-type': 'application/json' }
            })
        );

        const request = {
            prompt: { '1': { class_type: 'TextBox', inputs: { prompt: 'hello' } } },
            gpu: '4090',
            placement: 'new' as const
        };
        const result = await runWorkflow('http://dashboard.example/v1/comfy', 'workflow 1', request);

        expect(vi.mocked(fetch).mock.calls).toEqual([
            [
                'http://dashboard.example/v1/comfy/workflows/workflow%201/run',
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        prompt: { '1': { class_type: 'TextBox', inputs: { prompt: 'hello' } } },
                        gpu: '4090',
                        placement: 'new'
                    })
                }
            ]
        ]);
        expect(result).toEqual(generation);
        expect(result.phase).toBe('spawning');
    });

    it('sends sourceGenerationId without a prompt for a rerun', async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify({ generation }), {
                status: 202,
                headers: { 'content-type': 'application/json' }
            })
        );

        await runWorkflow('http://dashboard.example/v1/comfy', 'workflow-1', {
            sourceGenerationId: 'generation-0',
            podUrl: 'https://pod.example',
            placement: 'reuse'
        });

        expect(vi.mocked(fetch).mock.calls).toEqual([
            [
                'http://dashboard.example/v1/comfy/workflows/workflow-1/run',
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sourceGenerationId: 'generation-0',
                        podUrl: 'https://pod.example',
                        placement: 'reuse'
                    })
                }
            ]
        ]);
    });

    it('serializes an optional namePrefix verbatim — the server owns the timestamp', async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify({ generation }), {
                status: 202,
                headers: { 'content-type': 'application/json' }
            })
        );

        await runWorkflow('http://dashboard.example/v1/comfy', 'workflow-1', {
            sourceGenerationId: 'generation-0',
            namePrefix: 'Default',
            podUrl: 'https://pod.example',
            placement: 'reuse'
        });

        // The body is forwarded unchanged: the dashboard sends the prefix as
        // given and never appends a timestamp of its own.
        expect(vi.mocked(fetch).mock.calls).toEqual([
            [
                'http://dashboard.example/v1/comfy/workflows/workflow-1/run',
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sourceGenerationId: 'generation-0',
                        namePrefix: 'Default',
                        podUrl: 'https://pod.example',
                        placement: 'reuse'
                    })
                }
            ]
        ]);
    });

    it('throws the server error message when the run is rejected', async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify({ error: 'no spawner for gpu 4090' }), {
                status: 503,
                headers: { 'content-type': 'application/json' }
            })
        );

        await expect(
            runWorkflow('http://dashboard.example/v1/comfy', 'workflow-1', {
                prompt: {},
                gpu: '4090',
                placement: 'new'
            })
        ).rejects.toThrow('no spawner for gpu 4090');
    });
});

// ── Generation rename (display title only) ─────────────────────────────
//
// PUT .../generate/{generateId} with exactly `{ title }` — the same
// update-generation route convention as the server (merged field, updated
// full entry back). The id/routes/result paths/log stay untouched.
describe('updateGeneration', () => {
    it('PUTs the trimmed display title and returns the merged generation entry', async () => {
        const renamed: GenerationEntry = {
            ...generation,
            title: 'Portrait sweep'
        };
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify({ generation: renamed }), {
                status: 200,
                headers: { 'content-type': 'application/json' }
            })
        );

        const result = await updateGeneration('http://dashboard.example/v1/comfy', 'workflow 1', 'generate 1', {
            title: 'Portrait sweep'
        });

        expect(vi.mocked(fetch).mock.calls).toEqual([
            [
                'http://dashboard.example/v1/comfy/workflows/workflow%201/generate/generate%201',
                {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ title: 'Portrait sweep' })
                }
            ]
        ]);
        expect(result).toEqual({ generation: renamed });
        expect(result.generation.title).toBe('Portrait sweep');
    });

    it('throws the server error message when the rename is rejected', async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify({ error: 'generation not found' }), {
                status: 404,
                headers: { 'content-type': 'application/json' }
            })
        );

        await expect(
            updateGeneration('http://dashboard.example/v1/comfy', 'workflow-1', 'missing', { title: 'x' })
        ).rejects.toThrow('generation not found');
    });
});

// ── Per-result tags ────────────────────────────────────────────────────
//
// PUT .../generate/{generateId}/result/{resultIndex}/tags with exactly
// `{ tags }` — a WHOLE-SET replacement ([] clears). IDs are URL-encoded, the
// response echoes the server-normalized set, and server validation errors are
// surfaced verbatim so the settings dialog can show them.
describe('updateGenerationResultTags', () => {
    it('PUTs the exact tag array to the encoded result route and returns the normalized echo', async () => {
        const update = {
            generationId: 'generate 1',
            resultIndex: 2,
            tags: ['Portrait', 'night']
        };
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify(update), {
                status: 200,
                headers: { 'content-type': 'application/json' }
            })
        );

        const result = await updateGenerationResultTags(
            'http://dashboard.example/v1/comfy',
            'workflow 1',
            'generate 1',
            2,
            ['  Portrait ', 'night', 'portrait']
        );

        expect(vi.mocked(fetch).mock.calls).toEqual([
            [
                'http://dashboard.example/v1/comfy/workflows/workflow%201/generate/generate%201/result/2/tags',
                {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ tags: ['  Portrait ', 'night', 'portrait'] })
                }
            ]
        ]);
        expect(result).toEqual(update);
    });

    it('sends [] to clear the whole set', async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify({ generationId: 'gen-1', resultIndex: 0, tags: [] }), {
                status: 200,
                headers: { 'content-type': 'application/json' }
            })
        );

        const result = await updateGenerationResultTags(
            'http://dashboard.example/v1/comfy',
            'wf-1',
            'gen-1',
            0,
            []
        );

        expect(vi.mocked(fetch).mock.calls).toEqual([
            [
                'http://dashboard.example/v1/comfy/workflows/wf-1/generate/gen-1/result/0/tags',
                {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ tags: [] })
                }
            ]
        ]);
        expect(result).toEqual({ generationId: 'gen-1', resultIndex: 0, tags: [] });
    });

    it('throws the server validation message and falls back to the HTTP status text', async () => {
        vi.mocked(fetch).mockResolvedValueOnce(
            new Response(JSON.stringify({ error: 'tag "x" exceeds 64 characters' }), {
                status: 400,
                headers: { 'content-type': 'application/json' }
            })
        );
        await expect(
            updateGenerationResultTags('http://dashboard.example/v1/comfy', 'wf-1', 'gen-1', 0, [
                'x'.repeat(65)
            ])
        ).rejects.toThrow('tag "x" exceeds 64 characters');

        // Non-JSON error bodies fall back to the route-specific message.
        vi.mocked(fetch).mockResolvedValueOnce(new Response('not json', { status: 500 }));
        await expect(
            updateGenerationResultTags('http://dashboard.example/v1/comfy', 'wf-1', 'gen-1', 0, ['a'])
        ).rejects.toThrow('Failed to update result tags (HTTP 500)');
    });
});

// ── Global result asset list ───────────────────────────────────────────
//
// GET <baseUrl>/results is the one source for both the Gallery page and the
// Data URI asset picker. Missing criteria produce the bare endpoint URL (the
// server then returns all results, including untagged assets); supplied
// criteria are URL-encoded through URLSearchParams. Structured `{ error }`
// bodies and non-JSON failures both become readable Errors.
describe('listResultAssets', () => {
    const asset: ResultAsset = {
        workflowId: 'workflow 1',
        generationId: 'generation 1',
        resultIndex: 2,
        title: 'Sunset',
        createdDate: '2026-08-01T00:00:00.000Z',
        result: {
            type: 'image',
            url: '/media/result.png',
            mimeType: 'image/png',
            size: 3,
            nodeId: '7',
            tags: ['portrait', 'night']
        }
    };

    const response = { results: [asset], total: 1, limit: 100, offset: 0 };

    it('lists all result assets from the bare /results URL when unfiltered', async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify(response), {
                status: 200,
                headers: { 'content-type': 'application/json' }
            })
        );

        const result = await listResultAssets('http://dashboard.example/v1/comfy');

        expect(vi.mocked(fetch).mock.calls).toEqual([
            ['http://dashboard.example/v1/comfy/results']
        ]);
        expect(result).toEqual(response);
    });

    it('omits whitespace-only criteria so the unfiltered endpoint stays bare', async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify(response), {
                status: 200,
                headers: { 'content-type': 'application/json' }
            })
        );

        await listResultAssets('http://dashboard.example/v1/comfy', {
            tags: ['', '   '],
            q: '   '
        });

        expect(vi.mocked(fetch).mock.calls).toEqual([
            ['http://dashboard.example/v1/comfy/results']
        ]);
    });

    it('fully encodes tags, text, type, limit and offset in the query string', async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify(response), {
                status: 200,
                headers: { 'content-type': 'application/json' }
            })
        );

        const result = await listResultAssets('http://dashboard.example/v1/comfy', {
            tags: ['night sky', 'a&b'],
            q: 'cat & dog?',
            type: 'image',
            limit: 50,
            offset: 25
        });

        expect(vi.mocked(fetch).mock.calls).toEqual([
            [
                'http://dashboard.example/v1/comfy/results?tags=night+sky%2Ca%26b&q=cat+%26+dog%3F&type=image&limit=50&offset=25'
            ]
        ]);
        expect(result).toEqual(response);
    });

    it('forwards an optional abort signal to fetch', async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify(response), {
                status: 200,
                headers: { 'content-type': 'application/json' }
            })
        );
        const controller = new AbortController();

        await listResultAssets('http://dashboard.example/v1/comfy', {
            type: 'image',
            signal: controller.signal
        });

        expect(vi.mocked(fetch).mock.calls).toEqual([
            [
                'http://dashboard.example/v1/comfy/results?type=image',
                { signal: controller.signal }
            ]
        ]);
    });

    it('throws the structured server error message', async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify({ error: 'invalid tags filter' }), {
                status: 400,
                headers: { 'content-type': 'application/json' }
            })
        );

        await expect(
            listResultAssets('http://dashboard.example/v1/comfy', { tags: ['bad'] })
        ).rejects.toThrow('invalid tags filter');
    });

    it('falls back to a readable status error for non-JSON error bodies', async () => {
        vi.mocked(fetch).mockResolvedValue(new Response('upstream exploded', { status: 503 }));

        await expect(listResultAssets('http://dashboard.example/v1/comfy')).rejects.toThrow(
            'Failed to list result assets (HTTP 503)'
        );
    });

    it('turns a non-JSON success body into a readable error instead of a SyntaxError', async () => {
        vi.mocked(fetch).mockResolvedValue(new Response('<html>not json</html>', { status: 200 }));

        await expect(listResultAssets('http://dashboard.example/v1/comfy')).rejects.toThrow(
            'Failed to list result assets: server returned invalid JSON (HTTP 200)'
        );
    });
});
