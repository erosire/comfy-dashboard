// useNodeTree commit-path tests.
//
// The hook is the REAL editor updater: WidgetValueEditor's Generate/Accept
// calls updateNodeWidget, which parses the raw text through parseInputValue
// using the registry definition. These tests assert the stored tree VALUE, not
// just the string handed to an update spy.
//
// V4 regression (#1): a declared STRING widget may hold a legacy non-string
// value (`30`, `false`, an object, `null`). Accepting generated prose used to
// infer the parse branch from the CURRENT value, coercing the prose back to
// `30`/`false`/the old object and silently dropping the generated text. The
// declared STRING type now always stores the raw input as a string.

import React from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { UINode } from '@presource/comfy';
import { useNodeTree } from './useNodeTree';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let tree: ReturnType<typeof useNodeTree> | null = null;

// Renders the real hook and exposes its latest return value to each test.
const Harness: React.FC = () => {
    tree = useNodeTree();
    return null;
};

/** Node with one widget at array position `widgetIndex`; earlier slots are placeholders. */
const nodeWith = (
    id: string,
    classType: string,
    value: unknown,
    widgetIndex = 0
): UINode =>
    ({
        id,
        classType,
        widgets: Array.from({ length: widgetIndex + 1 }, (_, index) =>
            index === widgetIndex ? { value, index } : { value: '', index }
        )
    }) as unknown as UINode;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(<Harness />));
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    tree = null;
});

describe('useNodeTree — declared STRING Accept commits', () => {
    // RemoteImageLoader widget 0 is a registered STRING (`url` / "URL"); the
    // legacy values below are exactly the malformed shapes a stale workflow can
    // carry. Accept must store the generated text byte-for-byte as a string.
    it.each([
        ['legacy number', 30],
        ['legacy boolean', false],
        ['legacy object', { stale: true }],
        ['legacy null', null],
        ['legacy undefined', undefined]
    ])('stores generated prose exactly for a %s value', (_label, legacy) => {
        const generated = 'A generated caption about a cat';
        act(() => tree!.setNodes([nodeWith('1', 'RemoteImageLoader', legacy)]));

        act(() => tree!.updateNodeWidget('1', 0, generated));

        expect(tree!.nodes).toEqual([
            {
                id: '1',
                classType: 'RemoteImageLoader',
                widgets: [{ value: generated, index: 0 }]
            }
        ]);
        // The exact JS type is part of the contract: a number would make the
        // next editor render coerce it and the API prompt send a number.
        expect(tree!.nodes[0].widgets[0].value).toBe(generated);
        expect(typeof tree!.nodes[0].widgets[0].value).toBe('string');
    });

    it('keeps JSON-looking generated text as text in a declared STRING', () => {
        const generated = '{"caption":"stays a string"}';
        act(() => tree!.setNodes([nodeWith('1', 'RemoteImageLoader', { stale: true })]));

        act(() => tree!.updateNodeWidget('1', 0, generated));

        expect(tree!.nodes[0].widgets[0].value).toBe(generated);
    });
});

describe('useNodeTree — non-STRING parsing is unchanged', () => {
    it('still coerces registered INT/FLOAT widgets through their declared type', () => {
        // RemoteImageLoader widget 1 is INT (timeout), ResolutionSelector
        // widget 1 is FLOAT (megapixels). Neither may store the raw string.
        act(() =>
            tree!.setNodes([
                nodeWith('1', 'RemoteImageLoader', 30, 1),
                nodeWith('2', 'ResolutionSelector', 1, 1)
            ])
        );

        act(() => tree!.updateNodeWidget('1', 1, '42.6'));
        act(() => tree!.updateNodeWidget('2', 1, '2.5'));

        expect(tree!.nodes[0].widgets[1].value).toBe(43);
        expect(tree!.nodes[1].widgets[1].value).toBe(2.5);
    });

    it('still infers number, boolean, object and string types for UNREGISTERED widgets', () => {
        act(() =>
            tree!.setNodes([
                nodeWith('num', 'TotallyUnknownNode', 30),
                nodeWith('bool', 'TotallyUnknownNode', false),
                nodeWith('obj', 'TotallyUnknownNode', { stale: true }),
                nodeWith('text', 'TotallyUnknownNode', 'old text')
            ])
        );

        act(() => tree!.updateNodeWidget('num', 0, '12.5'));
        act(() => tree!.updateNodeWidget('bool', 0, 'true'));
        act(() => tree!.updateNodeWidget('obj', 0, '{"a":1}'));
        act(() => tree!.updateNodeWidget('text', 0, 'fresh text'));

        expect(tree!.nodes[0].widgets[0].value).toBe(12.5);
        expect(tree!.nodes[1].widgets[0].value).toBe(true);
        expect(tree!.nodes[2].widgets[0].value).toEqual({ a: 1 });
        expect(tree!.nodes[3].widgets[0].value).toBe('fresh text');
    });

    it('updates a widget inside a nested subgraph tree', () => {
        const deep = nodeWith('2', 'RemoteImageLoader', 30);
        const outer = {
            ...nodeWith('1', 'SubgraphNode', 0),
            subgraphNodes: [deep]
        } as unknown as UINode;
        act(() => tree!.setNodes([outer]));

        act(() => tree!.updateNodeWidget('2', 0, 'nested generated text'));

        expect(tree!.nodes[0].subgraphNodes![0].widgets[0].value).toBe(
            'nested generated text'
        );
    });
});
