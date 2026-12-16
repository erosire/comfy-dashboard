// ── Image → data URI entry points ──────────────────────────────────────
//
// The native paste event is the textarea path: Ctrl/Cmd+V on a copied image
// hands the bitmap to AutoGrowTextarea through clipboardData, which turns it
// into the `data:<mime>;base64,...` value the UniversalDataToImage/AudioVideo
// nodes consume. The explicit Data URI asset picker (WidgetValueEditor →
// AssetPickerDialog) is the touch/gallery route and writes the same value
// shape through fetchMediaAsDataUri.
//
// Both routes funnel through blobToDataUri/consistent base64 encoding, and
// clipboardImageFiles covers both clipboard shapes (items and files) because
// engines disagree about which one carries an image.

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
