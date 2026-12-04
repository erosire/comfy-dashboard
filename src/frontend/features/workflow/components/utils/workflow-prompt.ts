// Prompt preference variables — re-exported from the shared, browser-safe
// `@presource/comfy` package so the dashboard and the comfy server resolve
// `{{name}}` tokens with one implementation.
//
// The implementation lives in
// `packages/presource/comfy/src/node/preference-variables.ts`; this module
// remains the dashboard-facing entry point for existing imports
// (`./workflow-prompt`, the `./utils` barrel, `usePods.ts`).
//
// The ComfyUI-generic workflow → API prompt assembly (workflowToApiPrompt /
// editorTreeToApiPrompt / uiNodesToApiPrompt / flattenSubgraphNodes) lives in
// `@presource/comfy` (src/node/workflow-prompt.ts) — import those directly
// from '@presource/comfy'.
export { replacePreferenceVariables } from '@presource/comfy';
export type { PromptPreferences } from '@presource/comfy';
