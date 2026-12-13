// usePods run-intent tests.
//
// The hook is the dashboard's ONLY run control surface: every user action is
// translated into exactly one POST /:id/run request. These tests pin the
// exact intent payload per control and prove the removed client orchestration
// (preference GET, generation snapshot create, cloud create, cloud prompt,
// local least-loaded placement) is never called.

import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
    CloudPodListEntry,
    CloudPodQueueEntry,
    GenerationEntry,
    GenerationSummary
} from '../../../../api';
import { GPU_LIST_POLL_INTERVAL_MS } from '../../../../config';
import type { UINode } from '@presource/comfy';
import { usePods, type UsePodsParams } from './usePods';
import type { PodEntry } from './types';

// Mock only the network-facing module. The dead orchestration calls stay in
// the mock object so every run test can assert they were NEVER invoked (a
// regression that reintroduces a client-side spawn/snapshot/submit fails).
const api = vi.hoisted(() => ({
    cloudListPods: vi.fn(),
    runWorkflow: vi.fn(),
    cloudCreate: vi.fn(),
    cloudPrompt: vi.fn(),
    generateWorkflow: vi.fn(),
    fetchPreferenceVariables: vi.fn(),
    fetchGeneration: vi.fn(),
    fetchGenerations: vi.fn(),
    deleteGeneration: vi.fn()
}));

vi.mock('../../../../api', () => api);

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    // Nothing in the hook may reach the network directly: cloudListPods is
    // mocked and every other server call belongs to the mocked api module.
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    // The pod-list poll reports no server-side pods unless a test says so.
    api.cloudListPods.mockResolvedValue({ available_gpus: ['4090', '6000'], pods: [] });
    api.runWorkflow.mockResolvedValue(acceptedGeneration);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

const nodes = [{ mode: 0 } as UINode];

const rawSnapshot: Record<string, unknown> = {
    '1': {
        class_type: 'TextBox',
        inputs: { prompt: 'Portrait of {{name}}' }
    }
};

// The 202 response body: a server-created generation in its first phase.
const acceptedGeneration: GenerationEntry = {
    id: 'generation-1',
    status: 'pending',
    createdDate: '2026-08-03T00:00:00.000Z',
    completedDate: null,
    generatedTime: null,
    error: null,
    prompt: rawSnapshot,
    result: [],
    phase: 'preparing',
    runRequested: true
};

const pod: PodEntry = {
    id: 'pod-1',
    podNumber: 1,
    name: 'A',
    pod_url: 'https://pod.example',
    status: 'ready',
    queue: [],
    run: { status: 'idle' }
};

const BASE_URL = 'http://host:5000/v1/comfy';

const baseParams: UsePodsParams = {
    baseUrl: BASE_URL,
    nodes,
    editingWorkflowId: 'workflow-1',
    generations: [],
    getCurrentRaw: () => rawSnapshot
};

// Flush the deterministic promise chain: mount pod-list tick → handler →
// runWorkflow → post-202 pod/generation refreshes.
async function flush(turns = 8): Promise<void> {
    await act(async () => {
        for (let i = 0; i < turns; i += 1) await Promise.resolve();
    });
}

// Mount the hook once and fire the given handler from its own effect.
function mountWithAction(action: (hook: ReturnType<typeof usePods>) => void, params: UsePodsParams = baseParams) {
    const Harness: React.FC = () => {
        const hook = usePods(params);
        const started = React.useRef(false);
        React.useEffect(() => {
            if (started.current) return;
            started.current = true;
            action(hook);
        }, [hook]);
        return null;
    };
    return Harness;
}

// Assertions shared by every run test: the one accepted run command is the
// only server mutation, and no removed orchestration call happened.
function expectNoClientOrchestration(): void {
    expect(api.fetchPreferenceVariables.mock.calls).toEqual([]);
    expect(api.generateWorkflow.mock.calls).toEqual([]);
    expect(api.cloudCreate.mock.calls).toEqual([]);
    expect(api.cloudPrompt.mock.calls).toEqual([]);
    expect(fetchMock.mock.calls).toEqual([]);
}

describe('usePods run intent', () => {
    it('GPU / New sends prompt + gpu + placement new, then refreshes pods and generations', async () => {
        const refreshGenerations = vi.fn(async () => undefined);
        const Harness = mountWithAction((hook) => void hook.handleGenerate('4090'), {
            ...baseParams,
            refreshGenerations
        });

        await act(async () => {
            root.render(<Harness />);
            await Promise.resolve();
        });
        await flush();

        expect(api.runWorkflow.mock.calls).toEqual([
            [BASE_URL, 'workflow-1', { prompt: rawSnapshot, gpu: '4090', placement: 'new' }]
        ]);
        // Mount tick + immediate post-202 refresh.
        expect(api.cloudListPods.mock.calls).toEqual([[BASE_URL], [BASE_URL]]);
        expect(refreshGenerations.mock.calls).toEqual([['workflow-1']]);
        expectNoClientOrchestration();
    });

    it('existing pod sends prompt + podUrl + placement reuse', async () => {
        const Harness = mountWithAction((hook) => void hook.handlePodGenerate(pod));

        await act(async () => {
            root.render(<Harness />);
            await Promise.resolve();
        });
        await flush();

        expect(api.runWorkflow.mock.calls).toEqual([
            [BASE_URL, 'workflow-1', { prompt: rawSnapshot, podUrl: 'https://pod.example', placement: 'reuse' }]
        ]);
        expectNoClientOrchestration();
    });

    it('Auto sends prompt + placement auto without a client-side pod pick', async () => {
        // No pods are listed: the request still goes out because the SERVER
        // owns placement (the old hook required a locally picked pod).
        const Harness = mountWithAction((hook) => void hook.handleAutoGenerate());

        await act(async () => {
            root.render(<Harness />);
            await Promise.resolve();
        });
        await flush();

        expect(api.runWorkflow.mock.calls).toEqual([
            [BASE_URL, 'workflow-1', { prompt: rawSnapshot, placement: 'auto' }]
        ]);
        expectNoClientOrchestration();
    });

    it('source-generation rerun sends sourceGenerationId instead of a fetched prompt', async () => {
        const getCurrentRaw = vi.fn(() => rawSnapshot);
        const Harness = mountWithAction(
            (hook) => void hook.handlePodGenerate(pod, { sourceGenerationId: 'generation-1' }),
            { ...baseParams, getCurrentRaw }
        );

        await act(async () => {
            root.render(<Harness />);
            await Promise.resolve();
        });
        await flush();

        expect(api.runWorkflow.mock.calls).toEqual([
            [
                BASE_URL,
                'workflow-1',
                { sourceGenerationId: 'generation-1', podUrl: 'https://pod.example', placement: 'reuse' }
            ]
        ]);
        // The editor document must NOT be read or uploaded for a source rerun.
        expect(getCurrentRaw.mock.calls).toEqual([]);
        expect(api.fetchGeneration.mock.calls).toEqual([]);
        expectNoClientOrchestration();
    });

    it('namePrefix rides along with a source-generation rerun (viewer Default)', async () => {
        const Harness = mountWithAction(
            (hook) =>
                void hook.handlePodGenerate(pod, {
                    sourceGenerationId: 'generation-1',
                    namePrefix: 'Default'
                })
        );

        await act(async () => {
            root.render(<Harness />);
            await Promise.resolve();
        });
        await flush();

        // The prefix travels verbatim; the server appends the timestamp.
        expect(api.runWorkflow.mock.calls).toEqual([
            [
                BASE_URL,
                'workflow-1',
                {
                    sourceGenerationId: 'generation-1',
                    namePrefix: 'Default',
                    podUrl: 'https://pod.example',
                    placement: 'reuse'
                }
            ]
        ]);
        expectNoClientOrchestration();
    });

    it('namePrefix rides along with an explicit document intent (viewer Input target)', async () => {
        const getCurrentRaw = vi.fn(() => rawSnapshot);
        const Harness = mountWithAction(
            (hook) =>
                void hook.handleAutoGenerate({
                    prompt: rawSnapshot,
                    namePrefix: 'Input feeder'
                }),
            { ...baseParams, getCurrentRaw }
        );

        await act(async () => {
            root.render(<Harness />);
            await Promise.resolve();
        });
        await flush();

        expect(api.runWorkflow.mock.calls).toEqual([
            [
                BASE_URL,
                'workflow-1',
                { prompt: rawSnapshot, namePrefix: 'Input feeder', placement: 'auto' }
            ]
        ]);
        // The explicit payload document wins — the live editor is not read.
        expect(getCurrentRaw.mock.calls).toEqual([]);
        expectNoClientOrchestration();
    });

    it('ordinary editor runs carry no namePrefix key at all', async () => {
        const Harness = mountWithAction((hook) => void hook.handleGenerate('4090'));

        await act(async () => {
            root.render(<Harness />);
            await Promise.resolve();
        });
        await flush();

        const request = api.runWorkflow.mock.calls[0][2];
        // Key-for-key unchanged: the optional prefix is not even present as
        // an undefined property, so editor/footer behavior cannot shift.
        expect(Object.keys(request)).toEqual(['prompt', 'gpu', 'placement']);
        expect(request).toEqual({ prompt: rawSnapshot, gpu: '4090', placement: 'new' });
        expectNoClientOrchestration();
    });
});

// ── Server pod-list polling (viewer-only) ─────────────────────────────
//
// GET /v1/comfy/cloud is the ONLY pod source: listed = button, unlisted =
// removed, queue read verbatim. The UI never spawns or probes a pod.

function serverPod(overrides: Partial<CloudPodListEntry> = {}): CloudPodListEntry {
    return {
        pod_url: 'https://pod-a.example/',
        gpu: '4090',
        client_id: 'aaaaaaaabbbbccccddddeeeeffff0001',
        active: true,
        prompts: 0,
        queue: [],
        connectedAt: '2026-08-05T10:15:30.000Z',
        ...overrides
    };
}

function mountObserver(seen: { current: PodEntry[] }, params: Partial<UsePodsParams> = {}) {
    const Harness: React.FC = () => {
        const { pods } = usePods({ ...baseParams, ...params });
        seen.current = pods;
        return null;
    };
    return Harness;
}

describe('usePods server pod-list polling', () => {
    it('returns the API-provided GPU keys for the picker', async () => {
        api.cloudListPods.mockResolvedValue({ available_gpus: ['4090', '6000'], pods: [] });

        let availableGpus: string[] = [];
        const Harness: React.FC = () => {
            availableGpus = usePods(baseParams).availableGpus;
            return null;
        };

        await act(async () => {
            root.render(<Harness />);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(availableGpus).toEqual(['4090', '6000']);
    });

    it('adds server-reported pods as ready pod buttons automatically', async () => {
        api.cloudListPods.mockResolvedValue({ pods: [serverPod()] });

        const seen = { current: [] as PodEntry[] };
        const Harness = mountObserver(seen);
        await act(async () => {
            root.render(<Harness />);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
        });

        // The server's normalized URL is stored verbatim; a fixture without
        // a queue reconciles to an EMPTY queue (queue truth is the server's).
        expect(
            seen.current.map((p) => ({
                pod_url: p.pod_url,
                status: p.status,
                gpu: p.gpu,
                name: p.name,
                podNumber: p.podNumber,
                queue: p.queue,
                run: p.run
            }))
        ).toEqual([
            {
                pod_url: 'https://pod-a.example/',
                status: 'ready',
                gpu: '4090',
                name: 'A',
                podNumber: 1,
                queue: [],
                run: { status: 'idle' }
            }
        ]);
        expect(api.cloudCreate.mock.calls).toEqual([]);
        expect(api.cloudPrompt.mock.calls).toEqual([]);
    });

    it('removes pod buttons the server no longer lists — disappearance is the definitive dead-socket verdict', async () => {
        vi.useFakeTimers();
        try {
            api.cloudListPods
                .mockResolvedValueOnce({
                    pods: [
                        serverPod({ pod_url: 'https://pod-a.example/' }),
                        serverPod({
                            pod_url: 'https://pod-b.example/',
                            gpu: 'B300',
                            client_id: 'aaaaaaaabbbbccccddddeeeeffff0002',
                            prompts: 1
                        })
                    ]
                })
                .mockResolvedValue({ pods: [] });

            const seen = { current: [] as PodEntry[] };
            const Harness = mountObserver(seen);
            await act(async () => {
                root.render(<Harness />);
                await Promise.resolve();
                await Promise.resolve();
                await Promise.resolve();
            });

            expect(seen.current.map((p) => [p.pod_url, p.status])).toEqual([
                ['https://pod-a.example/', 'ready'],
                ['https://pod-b.example/', 'ready']
            ]);
            // NO per-pod probing happened — the list is the only liveness call.
            expect(api.cloudCreate.mock.calls).toEqual([]);

            await act(async () => {
                await vi.advanceTimersByTimeAsync(GPU_LIST_POLL_INTERVAL_MS);
            });

            expect(seen.current).toEqual([]);
            expect(api.cloudCreate.mock.calls).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('never reconciles on a failed list fetch — an unreachable server is not an empty registry', async () => {
        vi.useFakeTimers();
        try {
            api.cloudListPods
                .mockResolvedValueOnce({ pods: [serverPod()] })
                .mockRejectedValue(new Error('server unreachable'));

            const seen = { current: [] as PodEntry[] };
            const Harness = mountObserver(seen);
            await act(async () => {
                root.render(<Harness />);
                await Promise.resolve();
                await Promise.resolve();
                await Promise.resolve();
            });
            expect(seen.current.map((p) => p.pod_url)).toEqual(['https://pod-a.example/']);

            await act(async () => {
                await vi.advanceTimersByTimeAsync(GPU_LIST_POLL_INTERVAL_MS * 2);
            });

            // Two failed polls later the pod STILL has its button: removals
            // require a definitive server answer, never a guess.
            expect(api.cloudListPods.mock.calls.length).toBe(3);
            expect(seen.current.map((p) => p.pod_url)).toEqual(['https://pod-a.example/']);
        } finally {
            vi.useRealTimers();
        }
    });
});

// ── Server-reported queue mirroring ────────────────────────────────────
//
// The pod's queue comes VERBATIM from GET /v1/comfy/cloud. The run-state ring
// settles from the server snapshot draining + polled generation statuses —
// never from an API-call outcome.

function queueEntry(genId: string): CloudPodQueueEntry {
    return {
        prompt_id: `prompt-${genId}`,
        number: null,
        status: 'queued',
        workflow_id: 'workflow-1',
        generation_id: genId,
        queuedAt: '2026-08-05T10:15:30.000Z',
        startedAt: null
    };
}

function generationSummary(
    id: string,
    status: GenerationSummary['status'],
    error: string | null = null
): GenerationSummary {
    return {
        id,
        status,
        createdDate: '2026-08-05T10:15:30.000Z',
        completedDate: status === 'completed' || status === 'failed' ? '2026-08-05T10:16:30.000Z' : null,
        generatedTime: null,
        error,
        resultCount: 0,
        resultItems: []
    };
}

function serverPodWithQueue(queue: CloudPodQueueEntry[]): CloudPodListEntry {
    return serverPod({ prompts: queue.length, queue });
}

describe('usePods server-reported queue', () => {
    it('mirrors the server queue verbatim — a listed busy pod adopts its queued jobs', async () => {
        vi.useFakeTimers();
        try {
            api.cloudListPods.mockResolvedValue({
                pods: [serverPodWithQueue([queueEntry('gen-1'), queueEntry('gen-2')])]
            });
            const seen = { current: [] as PodEntry[] };
            const Harness = mountObserver(seen);

            await act(async () => {
                root.render(<Harness />);
                await Promise.resolve();
                await Promise.resolve();
                await Promise.resolve();
            });

            expect(seen.current).toHaveLength(1);
            expect(seen.current[0].queue).toEqual([queueEntry('gen-1'), queueEntry('gen-2')]);
            expect(seen.current[0].run).toEqual({ status: 'running', events: [] });
        } finally {
            vi.useRealTimers();
        }
    });

    it('settles done when the server queue drains and every watched generation completed', async () => {
        vi.useFakeTimers();
        try {
            api.cloudListPods
                .mockResolvedValueOnce({ pods: [serverPodWithQueue([queueEntry('gen-1')])] })
                .mockResolvedValue({ pods: [serverPodWithQueue([])] });
            const seen = { current: [] as PodEntry[] };
            const Harness = mountObserver(seen, {
                generations: [generationSummary('gen-1', 'completed')]
            });

            await act(async () => {
                root.render(<Harness />);
                await Promise.resolve();
                await Promise.resolve();
                await Promise.resolve();
            });
            expect(seen.current[0].queue).toHaveLength(1);
            expect(seen.current[0].run.status).toBe('running');

            await act(async () => {
                await vi.advanceTimersByTimeAsync(GPU_LIST_POLL_INTERVAL_MS);
            });

            expect(seen.current[0].queue).toEqual([]);
            expect(seen.current[0].run).toEqual({ status: 'done', events: [] });
        } finally {
            vi.useRealTimers();
        }
    });

    it('settles error only from the polled generation failure, not from an API-call outcome', async () => {
        vi.useFakeTimers();
        try {
            api.cloudListPods
                .mockResolvedValueOnce({ pods: [serverPodWithQueue([queueEntry('gen-1')])] })
                .mockResolvedValue({ pods: [serverPodWithQueue([])] });
            const seen = { current: [] as PodEntry[] };
            const Harness = mountObserver(seen, {
                generations: [generationSummary('gen-1', 'failed', 'boom')]
            });

            await act(async () => {
                root.render(<Harness />);
                await Promise.resolve();
                await Promise.resolve();
                await Promise.resolve();
            });

            await act(async () => {
                await vi.advanceTimersByTimeAsync(GPU_LIST_POLL_INTERVAL_MS);
            });

            expect(seen.current[0].queue).toEqual([]);
            expect(seen.current[0].run).toEqual({ status: 'error', events: [], message: 'boom' });
        } finally {
            vi.useRealTimers();
        }
    });
});
