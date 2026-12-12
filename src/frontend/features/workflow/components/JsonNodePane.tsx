// JsonNodePane — the JSON tab: the workflow node layout, one card per node.
//
// Extracted verbatim from the original CloudTab.tsx JSON tab body.

import React from 'react';
import type { UINode } from '@presource/comfy';
import { WorkflowNodeCard } from './WorkflowNodeCard';

export type JsonNodePaneProps = {
    nodes: UINode[];
    promptFields: Set<string>;
    updateNodeWidget: (nodeId: string, widgetIdx: number, rawValue: string) => void;
    toggleNodeBypass: (nodeId: string) => void;
    togglePromptField: (node: UINode, widgetIdx: number) => void;
    /** Saved workflow id — enables per-chatbox chat history (absent for drafts). */
    workflowId?: string;
    /** Comfy API root used for chat-history requests. */
    historyBaseUrl?: string;
};

export const JsonNodePane: React.FC<JsonNodePaneProps> = ({
    nodes,
    promptFields,
    updateNodeWidget,
    toggleNodeBypass,
    togglePromptField,
    workflowId,
    historyBaseUrl
}) => (
    <>
        {nodes.map((node) => (
            <WorkflowNodeCard
                key={node.id}
                node={node}
                promptFields={promptFields}
                updateNodeWidget={updateNodeWidget}
                toggleNodeBypass={toggleNodeBypass}
                togglePromptField={togglePromptField}
                workflowId={workflowId}
                historyBaseUrl={historyBaseUrl}
            />
        ))}
    </>
);
