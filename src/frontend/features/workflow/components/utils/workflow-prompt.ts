// Prompt preference variables — re-exported from the shared, browser-safe
// `@underload/comfy` package so the dashboard and the comfy server resolve
// `{{name}}` tokens with one implementation.
//
// The implementation lives in
// `packages/underload/comfy/src/comfy/preference-variables.ts`; this module
// remains the dashboard-facing entry point for existing imports
// (`./workflow-prompt`, the `./utils` barrel, `usePods.ts`).
//
// The ComfyUI-generic workflow → API prompt assembly (workflowToApiPrompt /
// editorTreeToApiPrompt / uiNodesToApiPrompt / flattenSubgraphNodes) lives in
// `@underload/comfy` (src/comfy/workflow-prompt.ts) — import those directly
// from '@underload/comfy'.
export { replacePreferenceVariables } from '@underload/comfy';
export type { PromptPreferences } from '@underload/comfy';
