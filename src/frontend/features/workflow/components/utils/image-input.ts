// ── Image → data URI entry points ──────────────────────────────────────
//
// The paste event is the desktop path: Ctrl/Cmd+V on a copied image hands the
// bitmap to AutoGrowTextarea through clipboardData, which turns it into the
// `data:<mime>;base64,...` value the UniversalDataToImage/AudioVideo nodes
// consume.
//
// Touch devices do not route clipboard images through a plain <textarea>:
// Chrome on Android inserts nothing when an image is tapped in the keyboard's
// clipboard panel (its AndroidMediaInsertion feature is off by default), and
// iOS Safari does not paste images into text inputs. The Data URI field
// therefore also exposes two explicit actions:
//   - "paste": reads the async clipboard, which exposes images on desktop and
//     Android Chrome (with a permission prompt);
//   - "img":   opens the platform image picker (gallery / camera), the
//     reliable route on iOS and a no-prompt fallback everywhere else.
//
// Both funnel through blobToDataUri so every route produces the same value
// shape, and clipboardImageFiles covers both clipboard shapes (items and
// files) because engines disagree about which one carries an image.

/** Clipboard payload subset shared by paste and drop events. */
export type ClipboardImagePayload = {
    items?: ArrayLike<{ kind?: string; type?: string; getAsFile?: () => File | null } | null> | null;
    files?: ArrayLike<File> | null;
};

const isImageMime = (type: string | undefined): boolean =>
    typeof type === 'string' && type.startsWith('image/');

/**
 * Every image file carried by a clipboard payload, in clipboard order.
 *
 * `items` is the authoritative representation, but not every engine fills it
 * for every paste: data: URIs pasted from a page arrive as string flavours,
 * and some mobile/WebKit paths expose the bitmap only in `files`. Both are
 * consulted; non-file items (text/html, text/plain) are ignored so their
 * `getAsFile()` null result cannot mask a real image.
 */
export function clipboardImageFiles(data: ClipboardImagePayload | null | undefined): File[] {
    if (data === null || data === undefined) return [];

    const images: File[] = [];
    const seen = new Set<File>();

    const push = (file: File | null | undefined, declaredType?: string): void => {
        if (file === null || file === undefined || typeof file !== 'object') return;
        if (!isImageMime(declaredType) && !isImageMime(file.type)) return;
        if (seen.has(file)) return;
        seen.add(file);
        images.push(file);
    };

    if (data.items !== null && data.items !== undefined) {
        for (const item of Array.from(data.items)) {
            if (item === null || item === undefined) continue;
            // Calling getAsFile() on a string flavour is harmless (null); this
            // also catches engines that omit `kind` on an image entry.
            push(item.getAsFile?.() ?? null, item.type);
        }
    }

    if (data.files !== null && data.files !== undefined) {
        for (const file of Array.from(data.files)) push(file);
    }

    return images;
}

/** Read a Blob as its base64 `data:` URI (the shape the Comfy node accepts). */
export function blobToDataUri(blob: Blob): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        if (typeof FileReader === 'undefined') {
            reject(new Error('FileReader is unavailable in this environment'));
            return;
        }

        const reader = new FileReader();
        reader.onerror = () => reject(reader.error ?? new Error('Failed to read the image data'));
        reader.onload = () => {
            if (typeof reader.result === 'string') resolve(reader.result);
            else reject(new Error('Failed to encode the image as a data URI'));
        };
        reader.readAsDataURL(blob);
    });
}

/** True for the text form of a data URI pasted/copied from elsewhere. */
export function isDataUriText(text: string): boolean {
    const trimmed = text.trim();
    return trimmed.startsWith('data:') && trimmed.indexOf(',') !== -1;
}

/**
 * Best-effort clipboard image/data-URI read through the async Clipboard API.
 *
 * Resolves the first image as a data URI, or the first `text/plain` flavour
 * that is itself a data URI. Returns null when the clipboard holds neither or
 * has no read API. A present API that rejects (insecure context, refused
 * permission) throws — callers fall back to the image picker.
 */
export async function readClipboardImageDataUri(): Promise<string | null> {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (clipboard === undefined || clipboard === null) return null;

    const readItems = clipboard.read;
    if (typeof readItems === 'function') {
        const items = await readItems.call(clipboard);

        // Images first — clipboard entries can carry an image plus its HTML /
        // plain-text alternative; the bitmap is the payload the node wants.
        for (const item of items) {
            const mime = item.types.find((type) => isImageMime(type));
            if (mime === undefined) continue;

            return blobToDataUri(await item.getType(mime));
        }

        // A copied data URI (base64 text) is accepted verbatim.
        for (const item of items) {
            if (!item.types.includes('text/plain')) continue;

            const text = await (await item.getType('text/plain')).text();
            if (isDataUriText(text)) return text.trim();
        }

        // read() reports every clipboard flavour — no second readText() call,
        // which on iOS would raise a second permission prompt.
        return null;
    }

    // Browsers without Clipboard.read() can still surface a copied data URI
    // through readText().
    const readText = clipboard.readText;
    if (typeof readText === 'function') {
        const text = await readText.call(clipboard);
        if (isDataUriText(text)) return text.trim();
    }

    return null;
}
