// ── Registry-driven widget controls ─────────────────────────────────────
//
// Every widget on a registered node has a WidgetDef in the node registry
// describing its type and constraints (COMBO options, numeric min/max/step,
// slider display, multiline text, etc.). WidgetValueEditor picks the right
// control for the definition so the UI restricts input to what the node
// actually accepts — dropdowns for COMBO, clamped number fields (or a
// slider + number pair) for INT/FLOAT, a toggle for BOOLEAN, and text for
// everything else.
//
// Extracted verbatim from the original CloudTab.tsx.

import React from 'react';
import styled from '@emotion/styled';
// Inline SVG glyphs from the workspace icon package — the base64 clear (✕)
// and JSON-editor done/invalid (▾ / ✕) controls
import { ChevronDownIcon, CloseIcon } from '@rightless/icons';
import { theme } from '../../../styles';
import { resolveBaseUrl } from '../../../config';
import type { WidgetDef } from '@presource/comfy';
import {
    comfyNodeRegistry,
    POWER_LORA_LOADER_NODE_TYPE,
    POWER_LORA_LOADER_SEPARATE_STRENGTHS,
    isPowerLoraEntry,
    isPowerLoraHeader,
    type PowerLoraEntry
} from '@presource/comfy';
import type { UINode, UIWidget } from '@presource/comfy';
import { fetchChatHistory, saveChatHistory, streamChatSample, type ChatHistoryMessage } from '../../../api';
import { CopyableTextarea } from './CopyableTextarea';
import { DataUriImagePreview } from './DataUriPreview';
import { GenerateTextDialog, type GenerateToFieldRequest } from './GenerateTextDialog';
import { Badge } from './ui';
import {
    blobToDataUri,
    clampWidgetNumber,
    displayValue,
    formatByteSize,
    parseBase64DataUri,
    readClipboardImageDataUri,
    widgetControlTitle
} from './utils';

// WidgetSelect — dropdown for COMBO widgets whose registry definition
// carries a fixed options list (e.g. ResolutionSelector's aspect ratios, or
// KSampler's sampler/scheduler names). Mirrors the WidgetTextarea styling
// so all widget controls on a card line up.
export const WidgetSelect = styled('select')({
    flex: '1 1 auto',
    padding: '3px 6px',
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    color: theme.text,
    backgroundColor: theme.surface3,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    outline: 'none',
    minWidth: 0,
    boxSizing: 'border-box' as const,
    cursor: 'pointer',
    // Keep the native dropdown list readable on the dark theme.
    '& option': {
        backgroundColor: '#131a26',
        color: theme.text
    }
});

// WidgetNumberField — constrained input for INT/FLOAT widgets. min/max/step
// attributes come from the registry definition so the native spinners and
// validation restrict what can be typed.
export const WidgetNumberField = styled('input')({
    flex: '1 1 auto',
    padding: '3px 6px',
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    color: theme.text,
    backgroundColor: theme.surface3,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    outline: 'none',
    minWidth: 0,
    boxSizing: 'border-box' as const
});

// WidgetTextField — single-line text input for structured editors that need
// a compact inline field (e.g. the Power Lora Loader's lora filename), where
// the multi-line AutoGrowTextarea would be the wrong control.
export const WidgetTextField = styled('input')({
    flex: '1 1 auto',
    padding: '3px 6px',
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    color: theme.text,
    backgroundColor: theme.surface3,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    outline: 'none',
    minWidth: 0,
    boxSizing: 'border-box' as const
});

// WidgetRangeInput — slider for numeric widgets whose registry display mode
// is "slider" (e.g. KSampler cfg / denoise). Always paired with a number
// field so the exact value stays visible and editable.
export const WidgetRangeInput = styled('input')({
    flex: '1 1 auto',
    minWidth: 0,
    accentColor: theme.accent,
    cursor: 'pointer'
});

// WidgetBoolToggle — click-to-toggle control for BOOLEAN widgets (e.g.
// ComfySwitchNode's switch). Shows the current state explicitly — greenish
// when true, muted when false — like ComfyUI's own toggle widget.
export const WidgetBoolToggle = styled('button', {
    shouldForwardProp: (prop) => prop !== 'active'
})<{ active: boolean }>(({ active }) => ({
    flex: '0 0 auto',
    padding: '3px 10px',
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    fontWeight: 600,
    borderRadius: theme.radiusSm,
    cursor: 'pointer',
    color: active ? theme.success : theme.textDim,
    backgroundColor: active ? theme.successSoft : theme.surface3,
    border: `1px solid ${active ? theme.success : theme.border}`,
    transition: `background-color ${theme.transition}, color ${theme.transition}, border-color ${theme.transition}`
}));

// DataUriPreview — the single-line, ellipsized stand-in for a base64 data:
// URI value. Styled like the free-text field so the row lines up with the
// other controls, but read-only and never holding the payload text.
const DataUriPreview = styled('span')({
    flex: '1 1 auto',
    padding: '3px 6px',
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    color: theme.textDim,
    backgroundColor: theme.surface3,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    minWidth: 0,
    boxSizing: 'border-box' as const,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const,
    userSelect: 'none' as const
});

// DataUriAction — compact ghost button for the base64 row (raw toggle / ✕
// clear). Mirrors the ModeToggle ghost look used on node headers.
const DataUriAction = styled('button')({
    flex: '0 0 auto',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    height: 20,
    padding: '0 6px',
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    lineHeight: 1,
    color: theme.textDim,
    backgroundColor: theme.surface3,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    cursor: 'pointer',
    '&:hover': {
        color: theme.text,
        borderColor: theme.textFaint
    }
});

// The free-text branch passes the generation action into CopyableTextarea so
// the wand lives in the BOTTOM-right corner (copy keeps top-right). The shell
// below adds the positioned ancestor for the optional revision selector at the
// bottom-left; without history it is a bare flex child, identical to before.
const PromptTextareaShell = styled('div')({
    position: 'relative',
    display: 'flex',
    flex: '1 1 auto',
    minWidth: 0
});

// The front field's revision selector: a compact dark <select> overlaid at the
// bottom-LEFT corner (copy owns top-right, the wand owns bottom-right). It only
// exists after a successful history read that contains assistant messages.
const RevisionSelect = styled('select')({
    position: 'absolute',
    left: 8,
    bottom: 6,
    zIndex: 1,
    maxWidth: '55%',
    padding: '1px 4px',
    boxSizing: 'border-box' as const,
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    color: theme.textDim,
    backgroundColor: theme.surface2,
    border: `1px solid ${theme.border}`,
    borderRadius: theme.radiusSm,
    outline: 'none',
    cursor: 'pointer',
    // Keep the native dropdown list readable on the dark theme.
    '& option': {
        backgroundColor: '#131a26',
        color: theme.text
    }
});

// Small transient FIELD-LEVEL stream status. A field-directed Generate cannot
// report failures through the dialog (it is closed), so the smallest affordance
// is one ellipsized line anchored above the revision selector — no dialog, and
// it never covers the textarea's text for long (auto-clears after
// FIELD_STREAM_STATUS_TTL_MS). The full message stays readable via `title`.
const FieldStreamStatus = styled('div')({
    position: 'absolute',
    left: 8,
    bottom: 24,
    zIndex: 1,
    maxWidth: 'calc(100% - 80px)',
    padding: '1px 5px',
    boxSizing: 'border-box' as const,
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fontMono,
    lineHeight: 1.4,
    color: theme.danger,
    backgroundColor: theme.surface2,
    border: `1px solid ${theme.danger}`,
    borderRadius: theme.radiusSm,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const,
    pointerEvents: 'none' as const
});

/**
 * Explicit image entry points for the Data URI field.
 *
 * Ctrl/Cmd+V on a copied image still runs through AutoGrowTextarea's paste
 * handler. Touch keyboards never deliver clipboard images to a plain
 * <textarea> (Chrome Android inserts nothing unless AndroidMediaInsertion is
 * enabled; iOS Safari does not paste images into text inputs), so the field
 * also needs a touch route:
 *
 *   paste — reads the async clipboard. Images are exposed there on desktop
 *           and Android Chrome (permission prompt); a copied data: URI text is
 *           accepted verbatim instead.
 *   img   — opens the platform image picker (gallery / camera), which is the
 *           reliable route on iOS and also works without any permission.
 *
 * A paste that finds no readable image falls through to the picker so the tap
 * never becomes a silent no-op.
 */
const DataUriImageActions: React.FC<{
    onDataUri: (dataUri: string) => void;
    testId?: string;
}> = ({ onDataUri, testId }) => {
    const fileInputRef = React.useRef<HTMLInputElement | null>(null);

    const handlePaste = async () => {
        try {
            const dataUri = await readClipboardImageDataUri();
            if (dataUri !== null) {
                onDataUri(dataUri);
                return;
            }
        } catch {
            // No async read API, an insecure context, or a refused clipboard
            // permission — the file picker is the fallback that still works.
        }
        fileInputRef.current?.click();
    };

    const handleFile = (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        // Reset so choosing the same file again still fires a change event.
        event.target.value = '';
        if (file === undefined) return;
        void blobToDataUri(file).then(onDataUri, () => undefined);
    };

    return (
        <>
            <DataUriAction
                type="button"
                onClick={() => void handlePaste()}
                title={
                    'Paste an image or data URI from the clipboard — ' +
                    'opens the image picker when the clipboard cannot be read'
                }
                aria-label="Paste image from clipboard"
                data-testid={testId ? `${testId}-paste` : undefined}
            >
                paste
            </DataUriAction>
            <DataUriAction
                type="button"
                onClick={() => fileInputRef.current?.click()}
                title="Choose an image file — its bytes become a data URI"
                aria-label="Choose an image file"
                data-testid={testId ? `${testId}-image` : undefined}
            >
                img
            </DataUriAction>
            <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                onChange={handleFile}
                data-testid={testId ? `${testId}-file` : undefined}
            />
        </>
    );
};

/**
 * Compact editor for a widget value that IS a base64 `data:` URI (e.g. an
 * image pasted into UniversalDataToImage's data_uri field).
 *
 * Rendering the raw payload into the editable textarea stalls the browser
 * (multi-megabyte single-line text → layout/paint crawl) and carries no
 * usable information, so the default view is a one-line ellipsized header
 * stating it is base64 (`data:<mime>;base64,` + payload preview), plus a
 * badge with the mime type and decoded size. "raw" swaps in the full
 * editable textarea on explicit demand; ✕ clears the value (turning the
 * field back into the plain free-text editor, ready for a fresh paste).
 */
const Base64DataUriValue: React.FC<{
    text: string;
    node: UINode;
    widget: UIWidget;
    updateNodeWidget: (nodeId: string, widgetIdx: number, rawValue: string) => void;
    placeholder?: string;
    /** Minimum visible rows for the raw-payload textarea (PROMPT tab: 4). */
    minRows?: number;
    testId?: string;
}> = ({ text, node, widget, updateNodeWidget, placeholder, minRows, testId }) => {
    const [showRaw, setShowRaw] = React.useState(false);
    const parsed = parseBase64DataUri(text);

    // Value changed away from a base64 URI (cleared / replaced) — fall back
    // out of raw mode so the compact view comes back for the next payload.
    React.useEffect(() => {
        if (!parsed) setShowRaw(false);
    }, [parsed]);

    if (!parsed) return null;

    if (showRaw) {
        return (
            <>
                <CopyableTextarea
                    value={text}
                    onChange={(e) => updateNodeWidget(node.id, widget.index, e.target.value)}
                    readOnly={false}
                    placeholder={placeholder}
                    minRows={minRows}
                    title="Full base64 payload — large values make this field slow to render"
                    data-testid={testId}
                    copyTestId={testId ? `${testId}-copy` : undefined}
                />
                <DataUriImageActions
                    onDataUri={(dataUri) => updateNodeWidget(node.id, widget.index, dataUri)}
                    testId={testId}
                />
                <DataUriAction
                    type="button"
                    onClick={() => setShowRaw(false)}
                    title="Back to the compact base64 summary"
                    data-testid={testId ? `${testId}-collapse` : undefined}
                >
                    {/* Inline SVG collapse caret (replaces the ▾ font glyph) */}
                    <ChevronDownIcon size={12} />
                </DataUriAction>
            </>
        );
    }

    const summary = `base64 ${parsed.mime || 'data'} · ≈${formatByteSize(parsed.byteSize)}`;
    return (
        <>
            <DataUriPreview
                title={`${summary} — compact display; "raw" shows the full payload, ✕ clears it`}
                data-testid={testId ? `${testId}-datauri` : undefined}
            >
                {text.length > 64 ? `${text.substring(0, 64)}…` : text}
            </DataUriPreview>
            <Badge title="base64-encoded payload (mime · decoded size)">{summary}</Badge>
            <DataUriAction
                type="button"
                onClick={() => setShowRaw(true)}
                title="Show the full base64 payload (may be slow for large payloads)"
                data-testid={testId ? `${testId}-raw` : undefined}
            >
                raw
            </DataUriAction>
            <DataUriAction
                type="button"
                onClick={() => updateNodeWidget(node.id, widget.index, '')}
                title="Clear the base64 payload"
                data-testid={testId ? `${testId}-clear` : undefined}
            >
                {/* Inline SVG close glyph — 12px box matching the ✕ footprint */}
                <CloseIcon size={12} />
            </DataUriAction>
        </>
    );
};

// ── Power Lora Loader (rgthree) dedicated editors ────────────────────────
//
// The node's object widget values are not opaque JSON blobs — they have a
// fixed shape (src_web/comfyui/power_lora_loader.ts), so they get real
// controls instead of a JSON document:
//
//   lora entry  {on, lora, strength, strengthTwo}  → toggle + filename +
//                                                     strength field(s)
//   header      {type: "PowerLoraLoaderHeaderWidget"} → toggle-all control
//   dividers    {}                                  → (handled above as ⋯)
//
// `strengthTwo` is the CLIP strength and only exists when the node's
// "Show Strengths" property is "Separate Model & Clip" — in single-strength
// mode it stays null and is never sent to the prompt, so the editor hides
// it (mirroring rgthree's own canvas row).
//
// All edits commit the whole entry object as JSON text; parseInputValue
// re-parses it into a real object so tree/prompt/save round-trip intact.

/**
 * One lora row: on/off toggle, lora filename, strength — plus a clip
 * strength field when the node is in "Separate Model & Clip" mode (or a
 * saved strengthTwo value exists). Post-toggle controls dim when the entry
 * is off, mirroring rgthree's canvas rendering.
 */
const PowerLoraEntryEditor: React.FC<{
    node: UINode;
    widget: UIWidget;
    updateNodeWidget: (nodeId: string, widgetIdx: number, rawValue: string) => void;
    title?: string;
    testId?: string;
}> = ({ node, widget, updateNodeWidget, title, testId }) => {
    const entry = widget.value as PowerLoraEntry;
    const on = entry.on !== false;
    const lora = typeof entry.lora === 'string' ? entry.lora : '';
    const strength = typeof entry.strength === 'number' ? entry.strength : 1;

    // Show the second (clip) strength only in separate mode, or when the
    // saved value already carries a real number; rgthree initializes a null
    // strengthTwo to the model strength when the mode is switched on.
    const separate = node.properties?.['Show Strengths'] === POWER_LORA_LOADER_SEPARATE_STRENGTHS;
    const showStrengthTwo = separate || typeof entry.strengthTwo === 'number';
    const strengthTwo = typeof entry.strengthTwo === 'number' ? entry.strengthTwo : strength;

    const commit = (patch: Partial<PowerLoraEntry>) =>
        updateNodeWidget(node.id, widget.index, JSON.stringify({ ...entry, ...patch }));

    // Strength fields: valid numbers commit immediately; an emptied field
    // is left uncommitted so the user can retype from scratch (same rule
    // as NumberWidgetEditor's blur handling).
    const commitNumber = (key: 'strength' | 'strengthTwo') => (e: React.ChangeEvent<HTMLInputElement>) => {
        const raw = e.target.value;
        if (raw.trim() === '') return;
        const n = Number(raw);
        if (isNaN(n)) return;
        commit({ [key]: n } as Partial<PowerLoraEntry>);
    };

    const dimmed = on ? undefined : 0.45;
    return (
        <div style={{ flex: '1 1 auto', display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <WidgetBoolToggle
                type="button"
                active={on}
                onClick={() => commit({ on: !on })}
                title={on ? 'LoRA enabled — click to disable' : 'LoRA disabled — click to enable'}
                data-testid={testId ? `${testId}-toggle` : undefined}
            >
                {on ? 'on' : 'off'}
            </WidgetBoolToggle>
            <WidgetTextField
                type="text"
                value={lora}
                placeholder="None"
                onChange={(e) => commit({ lora: e.target.value })}
                title={title ?? 'LoRA filename'}
                style={{ opacity: dimmed }}
                data-testid={testId}
            />
            <WidgetNumberField
                type="number"
                step={0.05}
                style={{ flex: '0 0 auto', width: 76, opacity: dimmed }}
                value={displayValue(strength)}
                onChange={commitNumber('strength')}
                title={showStrengthTwo ? 'Model strength' : 'Strength (model & clip)'}
                data-testid={testId ? `${testId}-strength` : undefined}
            />
            {showStrengthTwo && (
                <WidgetNumberField
                    type="number"
                    step={0.05}
                    style={{ flex: '0 0 auto', width: 76, opacity: dimmed }}
                    value={displayValue(strengthTwo)}
                    onChange={commitNumber('strengthTwo')}
                    title="Clip strength"
                    data-testid={testId ? `${testId}-strengthTwo` : undefined}
                />
            )}
        </div>
    );
};

/**
 * The PowerLoraLoaderHeaderWidget: rgthree renders a "Toggle All" switch
 * plus the strength column captions. The toggle flips every lora entry on
 * the node (mirroring rgthree's toggleAllLoras: anything off → all on,
 * all on → all off), committing one update per affected entry.
 */
const PowerLoraHeaderEditor: React.FC<{
    node: UINode;
    widget: UIWidget;
    updateNodeWidget: (nodeId: string, widgetIdx: number, rawValue: string) => void;
    title?: string;
    testId?: string;
}> = ({ node, updateNodeWidget, title, testId }) => {
    const loraWidgets = node.widgets.filter((w) => isPowerLoraEntry(w.value));
    const allOn = loraWidgets.length > 0 && loraWidgets.every((w) => (w.value as PowerLoraEntry).on !== false);
    const allOff = loraWidgets.length > 0 && loraWidgets.every((w) => (w.value as PowerLoraEntry).on === false);

    const toggleAll = () => {
        const target = !allOn;
        for (const w of loraWidgets) {
            const entry = w.value as PowerLoraEntry;
            if ((entry.on !== false) !== target) {
                updateNodeWidget(node.id, w.index, JSON.stringify({ ...entry, on: target }));
            }
        }
    };

    const separate = node.properties?.['Show Strengths'] === POWER_LORA_LOADER_SEPARATE_STRENGTHS;
    return (
        <>
            <WidgetBoolToggle
                type="button"
                active={allOn}
                onClick={toggleAll}
                title={title ?? 'Toggle every LoRA on this node'}
                data-testid={testId}
            >
                {allOn ? '● all on' : allOff ? '○ all off' : '◐ mixed'}
            </WidgetBoolToggle>
            <DataUriPreview title="Column header (read-only)">
                {separate ? 'model · clip' : 'strength'}
            </DataUriPreview>
        </>
    );
};

/**
 * Editor for STRUCTURED widget values — plain objects (rgthree Power Lora
 * Loader's lora entries `{on, lora, strength, strengthTwo}` and its header
 * widget, divider spacers `{}`, etc.). Raw `String(value)` renders as the
 * useless "[object Object]", so object values instead get a compact summary
 * plus a JSON text editor.
 *
 * rgthree Power Lora Loader values route to dedicated per-shape editors
 * (see above); anything else falls back to a draft-based JSON editor: the
 * textarea holds a local JSON draft and only drafts that JSON.parse cleanly
 * are committed to the tree (parseInputValue re-parses into a real object),
 * so a half-typed document never clobbers the stored value. An invalid
 * draft gets a red border. Empty objects (rgthree's divider spacers) render
 * as a read-only placeholder line.
 */
const ObjectWidgetEditor: React.FC<{
    node: UINode;
    widget: UIWidget;
    updateNodeWidget: (nodeId: string, widgetIdx: number, rawValue: string) => void;
    title?: string;
    /** Minimum visible rows for the JSON draft textarea (PROMPT tab: 4). */
    minRows?: number;
    testId?: string;
}> = ({ node, widget, updateNodeWidget, title, minRows, testId }) => {
    const value = widget.value;
    const keys =
        value && typeof value === 'object' && !Array.isArray(value)
            ? Object.keys(value as Record<string, unknown>)
            : [];

    // Divider spacer ({}) — pure layout machinery, nothing to edit.
    if (keys.length === 0) {
        return (
            <DataUriPreview title="Layout spacer (no editable value)" data-testid={testId}>
                ⋯
            </DataUriPreview>
        );
    }

    // Power Lora Loader's known object shapes get dedicated controls.
    if (isPowerLoraEntry(value)) {
        return (
            <PowerLoraEntryEditor
                node={node}
                widget={widget}
                updateNodeWidget={updateNodeWidget}
                title={title}
                testId={testId}
            />
        );
    }
    if (isPowerLoraHeader(value)) {
        return (
            <PowerLoraHeaderEditor
                node={node}
                widget={widget}
                updateNodeWidget={updateNodeWidget}
                title={title}
                testId={testId}
            />
        );
    }

    return (
        <JsonObjectDraftEditor
            node={node}
            widget={widget}
            updateNodeWidget={updateNodeWidget}
            title={title}
            minRows={minRows}
            testId={testId}
        />
    );
};

/** Draft-JSON editor for non-empty object widget values. */
const JsonObjectDraftEditor: React.FC<{
    node: UINode;
    widget: UIWidget;
    updateNodeWidget: (nodeId: string, widgetIdx: number, rawValue: string) => void;
    title?: string;
    minRows?: number;
    testId?: string;
}> = ({ node, widget, updateNodeWidget, title, minRows, testId }) => {
    const serialized = React.useMemo(() => JSON.stringify(widget.value, null, 2) ?? '', [widget.value]);
    const [draft, setDraft] = React.useState(serialized);
    const [editing, setEditing] = React.useState(false);

    // External value changes (workflow load, other-tab edit) reset the draft.
    React.useEffect(() => {
        if (!editing) setDraft(serialized);
    }, [serialized, editing]);

    // Compact one-line summary for the collapsed view.
    const summary = React.useMemo(() => {
        const flat = JSON.stringify(widget.value);
        return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
    }, [widget.value]);

    const isValid = React.useMemo(() => {
        try {
            JSON.parse(draft);
            return true;
        } catch {
            return false;
        }
    }, [draft]);

    const commit = (text: string) => {
        setDraft(text);
        try {
            JSON.parse(text);
            updateNodeWidget(node.id, widget.index, text);
        } catch {
            // Invalid intermediate draft — keep it local only.
        }
    };

    if (!editing) {
        return (
            <>
                <DataUriPreview title={title ?? 'Structured widget value'} data-testid={testId}>
                    {summary}
                </DataUriPreview>
                <DataUriAction
                    type="button"
                    onClick={() => setEditing(true)}
                    title="Edit as JSON"
                    data-testid={testId ? `${testId}-json` : undefined}
                >
                    json
                </DataUriAction>
            </>
        );
    }

    return (
        <>
            <CopyableTextarea
                value={draft}
                onChange={(e) => commit(e.target.value)}
                readOnly={false}
                minRows={minRows}
                title={
                    (title ? `${title} — ` : '') +
                    (isValid ? 'JSON — edits apply immediately' : 'Invalid JSON — not applied yet')
                }
                style={isValid ? undefined : { borderColor: theme.danger }}
                data-testid={testId ? `${testId}-draft` : undefined}
                copyTestId={testId ? `${testId}-copy` : undefined}
            />
            <DataUriAction
                type="button"
                onClick={() => {
                    if (isValid) {
                        setEditing(false);
                        setDraft(serialized);
                    } else {
                        // Discard the invalid draft and leave edit mode.
                        setEditing(false);
                        setDraft(serialized);
                    }
                }}
                title={isValid ? 'Done editing' : 'Discard invalid JSON'}
                data-testid={testId ? `${testId}-done` : undefined}
            >
                {/* Done = collapse caret; invalid draft = close glyph —
                    both inline SVG (replacing the ▾ / ✕ font glyphs) */}
                {isValid ? <ChevronDownIcon size={12} /> : <CloseIcon size={12} />}
            </DataUriAction>
        </>
    );
};

/** Number (and slider) editor for INT/FLOAT widgets. */
export const NumberWidgetEditor: React.FC<{
    node: UINode;
    widget: UIWidget;
    def: WidgetDef;
    updateNodeWidget: (nodeId: string, widgetIdx: number, rawValue: string) => void;
    testId?: string;
}> = ({ node, widget, def, updateNodeWidget, testId }) => {
    const title = widgetControlTitle(def);
    const isInt = def.widgetType === 'INT';
    // FLOAT fields default to step "any" — the browser's implicit step=1
    // would otherwise flag every decimal value as invalid.
    const step: number | 'any' = def.step ?? (isInt ? 1 : 'any');
    const current = typeof widget.value === 'number' ? widget.value : Number(widget.value);

    // Commit the raw string — parseInputValue coerces via the registry def
    // so INT widgets always store integers.
    const commitRaw = (raw: string) => updateNodeWidget(node.id, widget.index, raw);

    // Commit with constraints applied (slider moves and blur). Empty fields
    // are left alone so the user can retype from scratch.
    const commitConstrained = (raw: string) => {
        if (raw.trim() === '') return;
        const n = Number(raw);
        if (isNaN(n)) return;
        commitRaw(String(clampWidgetNumber(n, def)));
    };

    // Slider layout when the registry asks for it and has a usable finite
    // range: a range track plus a compact number field showing the value.
    const useSlider =
        def.display === 'slider' &&
        typeof def.min === 'number' &&
        typeof def.max === 'number' &&
        def.max > def.min &&
        def.max <= Number.MAX_SAFE_INTEGER;

    if (useSlider) {
        const sliderValue = Number.isFinite(current) ? clampWidgetNumber(current, def) : (def.min as number);
        return (
            <div style={{ flex: '1 1 auto', display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <WidgetRangeInput
                    type="range"
                    min={def.min}
                    max={def.max}
                    step={step === 'any' ? 'any' : step}
                    value={sliderValue}
                    onChange={(e) => commitConstrained(e.target.value)}
                    title={title}
                    data-testid={testId ? `${testId}-slider` : undefined}
                />
                <WidgetNumberField
                    type="number"
                    style={{ flex: '0 0 auto', width: 76 }}
                    min={def.min}
                    max={def.max}
                    step={step}
                    value={displayValue(widget.value)}
                    onChange={(e) => commitRaw(e.target.value)}
                    onBlur={(e) => commitConstrained(e.target.value)}
                    title={title}
                    data-testid={testId}
                />
            </div>
        );
    }

    return (
        <WidgetNumberField
            type="number"
            min={def.min}
            max={typeof def.max === 'number' && def.max <= Number.MAX_SAFE_INTEGER ? def.max : undefined}
            step={step}
            value={displayValue(widget.value)}
            onChange={(e) => commitRaw(e.target.value)}
            onBlur={(e) => commitConstrained(e.target.value)}
            title={title}
            data-testid={testId}
        />
    );
};

// ── Field-directed streaming generation ─────────────────────────────────────
//
// The footer Generate button hands off to THIS component (the dialog closes and
// unmounts, so it cannot own the stream). The field then streams the answer
// directly into the controlled widget value, which is exactly the requested
// "Generate into the text field" behavior.
//
// THROTTLING: every delta writes through `updateNodeWidget`, and the real
// dashboard updates an immutable node tree per write (a full tree render), so a
// per-chunk write would re-render the whole workflow dozens of times a second.
// Writes are coalesced to at most one per FIELD_STREAM_WRITE_INTERVAL_MS, with
// the ACCUMULATED text (deltas are not appended locally). The final content is
// always written explicitly, outside the throttle, so the field can never settle
// on a stale partial.

/** At-most-once-per-interval throttle for streaming delta writes into the field. */
export const FIELD_STREAM_WRITE_INTERVAL_MS = 50;

/** How long a field-level stream failure stays visible before auto-clearing. */
export const FIELD_STREAM_STATUS_TTL_MS = 8000;

/** First line of an error for the single-line field status. */
const fieldStreamErrorText = (error: unknown): string => {
    const text = error instanceof Error ? error.message : String(error);
    const newline = text.indexOf('\n');
    return newline === -1 ? text : text.slice(0, newline);
};

/**
 * Owns one field-directed generation stream: throttled live writes, the final
 * write, the assistant history append + refetch and the stop control's abort.
 * A controller identity is the attempt token, so a superseded stream can never
 * paint, persist or clear newer state (and an aborted stream still wins the
 * token check so its partial text is flushed and recorded).
 */
const useFieldGeneration = (options: {
    nodeId: string;
    widgetIndex: number;
    updateNodeWidget: (nodeId: string, widgetIdx: number, rawValue: string) => void;
    /** Forced revision refetch after a reply was persisted. */
    loadHistory: (force: boolean) => Promise<void>;
}) => {
    const { nodeId, widgetIndex, updateNodeWidget, loadHistory } = options;
    const [streaming, setStreaming] = React.useState(false);
    const [status, setStatus] = React.useState('');

    // The newest attempt; identity is the attempt token.
    const controllerRef = React.useRef<AbortController | null>(null);
    // Latest text the server accumulated (deltas carry the full snapshot). It is
    // the partial to keep if the stream fails or is aborted without a result.
    const accumulatedRef = React.useRef('');
    // True once the server produced ANY text event (delta or reset). A failure
    // before the first event must leave the field's existing value untouched
    // instead of writing an empty partial over it.
    const touchedRef = React.useRef(false);
    // One pending throttled write (the newest accumulated text).
    const pendingTextRef = React.useRef<string | null>(null);
    const writeTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const statusTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const mountedRef = React.useRef(true);

    const clearWriteTimer = React.useCallback(() => {
        if (writeTimerRef.current !== null) {
            clearTimeout(writeTimerRef.current);
            writeTimerRef.current = null;
        }
    }, []);

    // Cancel the pending throttled write and return its text (null when none).
    const takePendingText = React.useCallback((): string | null => {
        clearWriteTimer();
        const pending = pendingTextRef.current;
        pendingTextRef.current = null;
        return pending;
    }, [clearWriteTimer]);

    // Coalescing write: the FIRST delta in an idle window schedules a write; the
    // following deltas only replace the pending snapshot. This caps tree updates
    // at ~20/s regardless of provider chunk rate.
    const scheduleWrite = React.useCallback(
        (content: string) => {
            pendingTextRef.current = content;
            if (writeTimerRef.current !== null) return;
            writeTimerRef.current = setTimeout(() => {
                writeTimerRef.current = null;
                const pending = pendingTextRef.current;
                pendingTextRef.current = null;
                if (pending !== null) updateNodeWidget(nodeId, widgetIndex, pending);
            }, FIELD_STREAM_WRITE_INTERVAL_MS);
        },
        [nodeId, updateNodeWidget, widgetIndex]
    );

    const showStatus = React.useCallback((message: string) => {
        if (statusTimerRef.current !== null) {
            clearTimeout(statusTimerRef.current);
            statusTimerRef.current = null;
        }
        if (!mountedRef.current) return;
        setStatus(message);
        if (message.length === 0) return;
        statusTimerRef.current = setTimeout(() => {
            statusTimerRef.current = null;
            if (mountedRef.current) setStatus('');
        }, FIELD_STREAM_STATUS_TTL_MS);
    }, []);

    // Unmount/replay guard: abort the stream and drop every timer. A late
    // continuation then fails both the mounted and the token check.
    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            controllerRef.current?.abort();
            controllerRef.current = null;
            clearWriteTimer();
            pendingTextRef.current = null;
            if (statusTimerRef.current !== null) {
                clearTimeout(statusTimerRef.current);
                statusTimerRef.current = null;
            }
        };
    }, [clearWriteTimer]);

    /**
     * Start one stream for a handoff request. The dialog has already flushed its
     * history and closed; this owns everything after that point.
     */
    const start = React.useCallback(
        (request: GenerateToFieldRequest) => {
            // A new handoff supersedes any older stream outright.
            controllerRef.current?.abort();
            const controller = new AbortController();
            controllerRef.current = controller;
            accumulatedRef.current = '';
            touchedRef.current = false;
            takePendingText();
            showStatus('');
            setStreaming(true);

            // Flush the partial (or final) text OUTSIDE the throttle so the
            // field always settles on exactly what this attempt produced.
            const writeFinal = (content: string) => {
                takePendingText();
                updateNodeWidget(nodeId, widgetIndex, content);
            };

            // Persist + refetch, guarded by the attempt token. A done reply is
            // always recorded; an aborted/failed PARTIAL is recorded only when it
            // is nonblank (the visible field must match the revisions list).
            const settleHistory = async (content: string) => {
                const history = request.history;
                if (history === null) return;
                const messages = [...request.messages, { role: 'assistant' as const, content }];
                try {
                    await saveChatHistory(
                        history.baseUrl,
                        history.workflowId,
                        history.chatboxKey,
                        messages
                    );
                } catch {
                    // Best-effort: the field keeps the generated text regardless.
                }
                if (!mountedRef.current || controllerRef.current !== controller) return;
                await loadHistory(true);
            };

            const run = async () => {
                try {
                    const result = await streamChatSample(
                        request.root,
                        request.conversationId,
                        request.messages,
                        request.model,
                        {
                            signal: controller.signal,
                            onDelta: (accumulated) => {
                                if (controllerRef.current !== controller) return;
                                touchedRef.current = true;
                                accumulatedRef.current = accumulated;
                                scheduleWrite(accumulated);
                            },
                            onReset: () => {
                                if (controllerRef.current !== controller) return;
                                touchedRef.current = true;
                                accumulatedRef.current = '';
                                scheduleWrite('');
                            }
                        }
                    );
                    if (!mountedRef.current || controllerRef.current !== controller) return;

                    if (result.aborted) {
                        // A user stop: keep exactly the partial text and record it
                        // if it carries content (a blank partial adds nothing). An
                        // abort before the first event leaves the field untouched.
                        accumulatedRef.current = result.content;
                        if (touchedRef.current) writeFinal(result.content);
                        if (result.content.trim().length > 0) await settleHistory(result.content);
                        return;
                    }

                    // `done` content is authoritative (the server may normalize
                    // the final answer) and always becomes the field value.
                    accumulatedRef.current = result.content;
                    writeFinal(result.content);
                    await settleHistory(result.content);
                } catch (error) {
                    if (!mountedRef.current || controllerRef.current !== controller) return;
                    // A stream-time failure keeps the partial text already shown
                    // (flushed now so the newest delta is visible) and surfaces the
                    // message in the field-level status, never a dialog. A failure
                    // before any text event must not blank the existing field.
                    const partial = accumulatedRef.current;
                    if (touchedRef.current) writeFinal(partial);
                    if (partial.trim().length > 0) await settleHistory(partial);
                    if (!mountedRef.current || controllerRef.current !== controller) return;
                    showStatus(fieldStreamErrorText(error));
                } finally {
                    // Only the current attempt clears the in-flight state; a newer
                    // handoff owns the controls from its own start.
                    if (controllerRef.current === controller) {
                        controllerRef.current = null;
                        if (mountedRef.current) setStreaming(false);
                    }
                }
            };

            void run();
        },
        [loadHistory, nodeId, scheduleWrite, showStatus, takePendingText, updateNodeWidget, widgetIndex]
    );

    /**
     * The stop control's action. The controller ref is deliberately NOT cleared:
     * the stream must still win its attempt-token check so it can flush and
     * persist the partial text, then clear the streaming state itself.
     */
    const stop = React.useCallback(() => {
        controllerRef.current?.abort();
    }, []);

    return { streaming, status, start, stop };
};

/**
 * Picks the widget control that matches the node's registry definition.
 * Unregistered nodes and registry widgets without constraints fall back to
 * the free-text field (previous behaviour for every widget).
 *
 * Exported for component-level tests.
 */
export const WidgetValueEditor: React.FC<{
    node: UINode;
    widget: UIWidget;
    updateNodeWidget: (nodeId: string, widgetIdx: number, rawValue: string) => void;
    /** Minimum visible textarea rows — the PROMPT tab passes 4. */
    minRows?: number;
    /** Show the Data URI image preview trigger — the PROMPT tab enables it. */
    previewDataUri?: boolean;
    testId?: string;
    /**
     * Saved workflow id owning this widget's chat history. Absent for unsaved
     * drafts (and standalone renders): no history GET, no revision selector.
     */
    workflowId?: string;
    /** Comfy API root for the chat-history routes; defaults to resolveBaseUrl(). */
    historyBaseUrl?: string;
}> = ({ node, widget, updateNodeWidget, minRows, previewDataUri, testId, workflowId, historyBaseUrl }) => {
    const def = comfyNodeRegistry[node.classType]?.widgets[widget.index];
    const title = widgetControlTitle(def);

    // One dialog state per rendered free-text widget. The dialog is local to
    // this field, so choosing a block always targets the same node/widget pair
    // that opened it (JSON tab, PROMPT tab and nested subgraph cards all render
    // through this component).
    const [generateOpen, setGenerateOpen] = React.useState(false);

    // Chat-history identity for this widget box: the server keys a history by
    // "<nodeId>:<widgetIndex>". Persistence is only possible once the workflow
    // has been saved (a workflow id exists).
    const chatboxKey = `${node.id}:${widget.index}`;
    const historyEnabled = workflowId !== undefined && workflowId.length > 0;

    // Assistant revisions loaded lazily from the chat history. The selector is
    // only rendered when at least one nonblank assistant block exists.
    const [revisions, setRevisions] = React.useState<ChatHistoryMessage[]>([]);
    const [revisionChoice, setRevisionChoice] = React.useState('');
    const historyRequested = React.useRef(false);
    const historyGeneration = React.useRef(0);
    const historyAbort = React.useRef<AbortController | null>(null);
    const historyMounted = React.useRef(true);

    // Unmount/replay guard: a late history answer must never paint, and a
    // superseded request is aborted.
    React.useEffect(() => {
        historyMounted.current = true;
        return () => {
            historyMounted.current = false;
            historyGeneration.current += 1;
            historyAbort.current?.abort();
            historyAbort.current = null;
        };
    }, []);

    // A different workflow (or a different box via a recycled card) starts a
    // fresh history identity; stale revisions must not leak across.
    React.useEffect(() => {
        historyRequested.current = false;
        historyGeneration.current += 1;
        historyAbort.current?.abort();
        historyAbort.current = null;
        setRevisions([]);
        setRevisionChoice('');
    }, [chatboxKey, workflowId]);

    /**
     * Lazy history read, triggered by the first interaction with the field.
     * `force` refetches when the dialog closes (choose or plain close) so its
     * just-saved revisions appear immediately. Failure is silent here: the
     * field itself must keep working without history, and the dialog already
     * surfaces its own error line when opened.
     */
    const loadHistory = React.useCallback(
        async (force: boolean) => {
            if (!historyEnabled) return;
            if (!force && historyRequested.current) return;
            historyRequested.current = true;
            const generation = ++historyGeneration.current;
            historyAbort.current?.abort();
            const controller = new AbortController();
            historyAbort.current = controller;
            try {
                const history = await fetchChatHistory(
                    historyBaseUrl ?? resolveBaseUrl(),
                    workflowId!,
                    chatboxKey,
                    { signal: controller.signal }
                );
                if (!historyMounted.current || generation !== historyGeneration.current) return;
                setRevisions(
                    history.messages.filter(
                        (message) => message.role === 'assistant' && message.content.trim().length > 0
                    )
                );
            } catch {
                if (!historyMounted.current || generation !== historyGeneration.current) return;
                if (controller.signal.aborted) return;
                setRevisions([]);
            } finally {
                if (historyAbort.current === controller) historyAbort.current = null;
            }
        },
        [chatboxKey, historyBaseUrl, historyEnabled, workflowId]
    );

    // Field-directed generation ownership: the dialog hands the request over and
    // closes, and this hook streams into the controlled field until done/abort/
    // error. It also records the reply in the chatbox history and refetches the
    // revision selector (the dialog is unmounted by then).
    const fieldGeneration = useFieldGeneration({
        nodeId: node.id,
        widgetIndex: widget.index,
        updateNodeWidget,
        loadHistory
    });

    // Selecting a revision writes its content into the widget through the SAME
    // path the dialog's block arrow uses. The select snaps back to its
    // placeholder so choosing the same revision again still fires onChange. The
    // empty placeholder MUST be ignored: `Number('')` is 0, which would
    // otherwise silently write revision 1 on selecting the placeholder.
    const chooseRevision = (value: string) => {
        setRevisionChoice('');
        if (value === '') return;
        const index = Number(value);
        if (!Number.isInteger(index) || index < 0 || index >= revisions.length) return;
        const revision = revisions[index];
        if (revision === undefined) return;
        updateNodeWidget(node.id, widget.index, revision.content);
    };

    // The same safe text conversion the free-text editor uses. Reading it here
    // keeps eligibility typed by the DECLARED widget type instead of trusting
    // the current value's JS type (a legacy workflow may hold 30 or false in a
    // STRING field; the editor still renders "30"/"false").
    const text = displayValue(widget.value);
    // Parse ONCE: the base64 branch below reuses this result instead of
    // rescanning a potentially multi-megabyte payload for eligibility.
    const parsedDataUri = parseBase64DataUri(text);

    // Eligibility is deliberately narrow:
    //   - a registered STRING widget is eligible even when its current value is
    //     malformed/legacy (converted through displayValue above);
    //   - an UNREGISTERED node stays eligible only for a genuine string (it has
    //     no declared type to justify coercing anything else);
    //   - fixed COMBO/INT/FLOAT/BOOLEAN fields, structured objects, the Data
    //     URI payload field and base64 payloads are excluded — the model cannot
    //     produce a valid replacement for those controls.
    // The object/COMBO/number/boolean render branches below also return before
    // the free-text row, so this flag only decides the action on the text row.
    const canGenerateText =
        ((def !== undefined && def.widgetType === 'STRING') ||
            (def === undefined && typeof widget.value === 'string')) &&
        def?.name !== 'data_uri' &&
        widget.inferredName !== 'data_uri' &&
        parsedDataUri === null;

    // Distinguish per-field actions for assistive tech while keeping the
    // "Generate text" verb: the field's registry label, inferred name, or #N.
    const generateFieldName =
        def?.label?.trim() || widget.inferredName?.trim() || `#${widget.index + 1}`;
    const generateLabel = `Generate text for ${generateFieldName}`;

    // Only generate-eligible fields expose the history integration; copy-only
    // paths (base64 payloads, JSON drafts) never fetch a chat history.
    const revisionSelectorEnabled = historyEnabled && canGenerateText;

    // Close (choice or plain close): hide the dialog and force a history
    // refetch so revisions saved by the dialog are reflected in the selector
    // even when the user closed WITHOUT choosing a block. The dialog awaits its
    // flushed PUT before invoking onClose/onAccept, so this GET reads the new
    // history deterministically.
    const finishGeneration = () => {
        setGenerateOpen(false);
        if (revisionSelectorEnabled) void loadHistory(true);
    };

    // COMBO with a fixed option list → dropdown. A current value that isn't
    // in the list (stale workflow, renamed file) is kept as an extra option
    // so the select displays it instead of snapping to the first entry.
    // COMBOs with an EMPTY option list (e.g. LoadImage's image picker, whose
    // choices are populated at runtime from the server) keep the free-text
    // field.
    if (def?.widgetType === 'COMBO' && def.options && def.options.length > 0) {
        const current = displayValue(widget.value);
        const options = def.options.includes(current) ? def.options : [current, ...def.options];
        return (
            <WidgetSelect
                value={current}
                onChange={(e) => updateNodeWidget(node.id, widget.index, e.target.value)}
                title={title}
                data-testid={testId}
            >
                {options.map((opt) => (
                    <option key={opt} value={opt}>
                        {opt}
                    </option>
                ))}
            </WidgetSelect>
        );
    }

    // INT / FLOAT → number input with min/max/step (slider variant when the
    // registry display mode asks for one).
    if (def?.widgetType === 'INT' || def?.widgetType === 'FLOAT') {
        return (
            <NumberWidgetEditor
                node={node}
                widget={widget}
                def={def}
                updateNodeWidget={updateNodeWidget}
                testId={testId}
            />
        );
    }

    // BOOLEAN → click-to-toggle button showing the current state.
    if (def?.widgetType === 'BOOLEAN') {
        const on = widget.value === true || widget.value === 'true' || widget.value === 1;
        return (
            <WidgetBoolToggle
                type="button"
                active={on}
                onClick={() => updateNodeWidget(node.id, widget.index, on ? 'false' : 'true')}
                title={title ?? (on ? 'true — click to switch off' : 'false — click to switch on')}
                data-testid={testId}
            >
                {on ? 'true' : 'false'}
            </WidgetBoolToggle>
        );
    }

    // Structured (plain-object) values — rgthree lora entries, header
    // objects, divider spacers — get the JSON object editor instead of the
    // useless "[object Object]" text.
    if (widget.value !== null && typeof widget.value === 'object' && !Array.isArray(widget.value)) {
        return (
            <ObjectWidgetEditor
                node={node}
                widget={widget}
                updateNodeWidget={updateNodeWidget}
                title={title}
                minRows={minRows}
                testId={testId}
            />
        );
    }

    // Power Lora Loader's trailing "➕ Add Lora" button serializes as an
    // empty string — it is a row-adding button in ComfyUI, not an editable
    // field, so show a read-only hint instead of a pointless text box.
    if (node.classType === POWER_LORA_LOADER_NODE_TYPE && typeof widget.value === 'string') {
        return (
            <DataUriPreview
                title="Adds a new lora row in ComfyUI — not an editable value"
                data-testid={testId}
            >
                ➕ Add Lora — rows are added in ComfyUI
            </DataUriPreview>
        );
    }

    // STRING, IMAGEUPLOAD, dynamic COMBO (empty options) and anything
    // without a registry definition → free-text field (multi-line capable).

    // The PROMPT tab shows a preview trigger before the Data URI field's
    // editor (compact summary or textarea) so a URL or base64 payload can be
    // inspected without rendering the image inline.
    const dataUriPreview =
        previewDataUri && def?.name === 'data_uri' ? (
            <DataUriImagePreview value={text} testId={testId} />
        ) : null;

    // A base64 data: URI (pasted image/video payloads) gets a compact
    // summary instead of the raw payload in the textarea — multi-megabyte
    // single-line values stall the browser's layout and carry no usable
    // information at a glance.
    if (parsedDataUri !== null) {
        return (
            <>
                {dataUriPreview}
                <Base64DataUriValue
                    text={text}
                    node={node}
                    widget={widget}
                    updateNodeWidget={updateNodeWidget}
                    placeholder={def?.placeholder}
                    minRows={minRows}
                    testId={testId}
                />
            </>
        );
    }

    // The wand is the dialog trigger while idle and the STOP control while a
    // field-directed generation streams; both actions keep the same corner.
    const handleGenerateAction = () => {
        if (fieldGeneration.streaming) {
            fieldGeneration.stop();
            return;
        }
        setGenerateOpen(true);
    };

    // The Data URI widget is the one STRING field whose value IS an image
    // payload. Desktop paste still runs through AutoGrowTextarea; the two
    // explicit actions give touch devices a route (see DataUriImageActions).
    // Eligible free-text values also get the wand generation action in the
    // CopyableTextarea bottom-right corner (copy keeps top-right); the dialog is
    // seeded with this field's current text. When the workflow and its history
    // are available, an assistant-revision selector overlays the bottom-left.
    return (
        <>
            {dataUriPreview}
            <PromptTextareaShell
                onFocusCapture={revisionSelectorEnabled ? () => void loadHistory(false) : undefined}
                onMouseDownCapture={revisionSelectorEnabled ? () => void loadHistory(false) : undefined}
            >
                <CopyableTextarea
                    value={text}
                    onChange={(e) => updateNodeWidget(node.id, widget.index, e.target.value)}
                    readOnly={false}
                    placeholder={def?.placeholder}
                    minRows={minRows}
                    title={title}
                    data-testid={testId}
                    copyTestId={testId ? `${testId}-copy` : undefined}
                    onGenerate={canGenerateText ? handleGenerateAction : undefined}
                    generateStreaming={canGenerateText && fieldGeneration.streaming}
                    generateLabel={
                        fieldGeneration.streaming ? 'Stop generating text' : generateLabel
                    }
                    generateTitle={
                        fieldGeneration.streaming
                            ? 'Stop generating — keeps the text streamed into this field so far'
                            : 'Generate text with a chat model — opens a dialog without changing this field'
                    }
                    generateTestId={testId ? `${testId}-generate` : undefined}
                />
                {/* Assistant revisions, oldest → newest. Only rendered once a
                    successful history read found at least one nonblank block;
                    selecting one writes it into the widget exactly like the
                    dialog's per-block arrow. */}
                {revisionSelectorEnabled && revisions.length > 0 && (
                    <RevisionSelect
                        value={revisionChoice}
                        aria-label="Assistant revisions for this field"
                        title="Load an assistant revision into this field"
                        onChange={(event) => chooseRevision(event.target.value)}
                        data-testid={testId ? `${testId}-revisions` : undefined}
                    >
                        <option value="">Revisions</option>
                        {revisions.map((_revision, index) => (
                            <option key={`revision-${index}`} value={String(index)}>
                                Revision {index + 1}
                            </option>
                        ))}
                    </RevisionSelect>
                )}
                {/* Field-level failure line for a field-directed stream: the
                    dialog is gone by then, so the message lives next to the wand
                    and revision row instead of reopening anything. */}
                {fieldGeneration.status && (
                    <FieldStreamStatus
                        role="alert"
                        title={fieldGeneration.status}
                        data-testid={testId ? `${testId}-stream-status` : undefined}
                    >
                        {fieldGeneration.status}
                    </FieldStreamStatus>
                )}
            </PromptTextareaShell>
            {def?.name === 'data_uri' && (
                <DataUriImageActions
                    onDataUri={(dataUri) => updateNodeWidget(node.id, widget.index, dataUri)}
                    testId={testId}
                />
            )}
            {generateOpen && canGenerateText && (
                <GenerateTextDialog
                    initialValue={text}
                    workflowId={historyEnabled ? workflowId : undefined}
                    chatboxKey={chatboxKey}
                    historyBaseUrl={historyBaseUrl}
                    onAccept={(content) => {
                        // Choosing a block is the only in-dialog write path:
                        // exactly that block's content, then close. The refetch
                        // inside finishGeneration makes the just-saved history
                        // selectable from the field.
                        updateNodeWidget(node.id, widget.index, content);
                        finishGeneration();
                    }}
                    onClose={finishGeneration}
                    onGenerateToField={(request) => {
                        // Generate is a HANDOFF: close this dialog (NOT through
                        // onAccept/finishGeneration — the reply is not here yet)
                        // and let this field own the stream. The dialog already
                        // flushed and awaited its history save before calling.
                        setGenerateOpen(false);
                        fieldGeneration.start(request);
                    }}
                />
            )}
        </>
    );
};
