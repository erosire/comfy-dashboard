// Run-command API client tests.
//
// The dashboard's ONLY orchestration call is POST /workflows/:id/run. This
// module test pins the exact HTTP shape (URL, method, headers, JSON body) and
// the 202 response handling, so the browser can never drift back to a
// multi-step spawn/snapshot/submit sequence.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWorkflow, updateGeneration } from './comfy';
import type { GenerationEntry } from './comfy';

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
