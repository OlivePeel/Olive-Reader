import { invoke } from "@tauri-apps/api/core";

export interface CustomFontEntry {
  family: string;
  fileName: string;
  format?: string;
  mimeType?: string;
  fileSize?: number;
}

interface CustomFontDataPayload {
  family: string;
  fileName: string;
  format: string;
  mimeType: string;
  base64Data: string;
}

const registeredFonts = new Map<string, CustomFontEntry>();

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Scan `<PortableRoot>/data/fonts/` and register discovered `.ttf`, `.otf`, and
 * `.woff2` files into `document.fonts` via the browser `FontFace` API.
 */
export async function loadCustomFonts(
  forceReload = false
): Promise<CustomFontEntry[]> {
  if (!isTauriRuntime() || typeof FontFace === "undefined") {
    return Array.from(registeredFonts.values());
  }

  let discovered: CustomFontEntry[];
  try {
    discovered = await invoke<CustomFontEntry[]>("list_custom_fonts");
  } catch (err) {
    console.error("Failed to list custom fonts from ./data/fonts/:", err);
    return Array.from(registeredFonts.values());
  }

  const results: CustomFontEntry[] = [];

  for (const info of discovered) {
    if (!forceReload && registeredFonts.has(info.fileName)) {
      results.push(registeredFonts.get(info.fileName)!);
      continue;
    }

    try {
      const payload = await invoke<CustomFontDataPayload>(
        "read_custom_font_base64",
        { fileName: info.fileName }
      );
      const buffer = base64ToArrayBuffer(payload.base64Data);
      const face = new FontFace(payload.family, buffer);
      const loadedFace = await face.load();
      document.fonts.add(loadedFace);

      const entry: CustomFontEntry = {
        family: payload.family,
        fileName: payload.fileName,
        format: payload.format,
        mimeType: payload.mimeType,
        fileSize: info.fileSize,
      };
      registeredFonts.set(entry.fileName, entry);
      results.push(entry);
    } catch (err) {
      console.error(
        `Failed to register custom font "${info.fileName}":`,
        err
      );
    }
  }

  // Prune entries whose files were removed from ./data/fonts/.
  const activeNames = new Set(discovered.map((f) => f.fileName));
  for (const existing of Array.from(registeredFonts.keys())) {
    if (!activeNames.has(existing)) {
      registeredFonts.delete(existing);
    }
  }

  return results;
}

/**
 * Return the currently registered custom fonts synchronously.
 */
export function getLoadedCustomFonts(): CustomFontEntry[] {
  return Array.from(registeredFonts.values());
}
