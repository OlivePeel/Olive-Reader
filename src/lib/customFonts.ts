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

interface RegisteredFontRecord {
  entry: CustomFontEntry;
  face: FontFace;
}

const registeredFonts = new Map<string, RegisteredFontRecord>();
let inFlightLoad: Promise<CustomFontEntry[]> | null = null;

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

export function formatCssFontFamily(family: string): string {
  const escaped = family.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function inferFontFaceDescriptors(fileName: string): FontFaceDescriptors {
  const lower = fileName.replace(/\.[^.]+$/, "").toLowerCase();
  const compact = lower.replace(/[\s_-]+/g, "");

  let style: string = "normal";
  if (compact.includes("italic")) {
    style = "italic";
  } else if (compact.includes("oblique")) {
    style = "oblique";
  }

  let weight = "400";
  if (compact.includes("variable") || /(?:^|[\s_.-])vf(?:$|[\s_.-])/.test(lower)) {
    weight = "100 900";
  } else if (compact.includes("extralight") || compact.includes("ultralight")) {
    weight = "200";
  } else if (compact.includes("thin") || compact.includes("hairline")) {
    weight = "100";
  } else if (compact.includes("light")) {
    weight = "300";
  } else if (compact.includes("semibold") || compact.includes("demibold")) {
    weight = "600";
  } else if (compact.includes("extrabold") || compact.includes("ultrabold")) {
    weight = "800";
  } else if (compact.includes("black") || compact.includes("heavy")) {
    weight = "900";
  } else if (compact.includes("bold")) {
    weight = "700";
  } else if (compact.includes("medium")) {
    weight = "500";
  }

  return { weight, style };
}

/**
 * Scan `<PortableRoot>/data/fonts/` and register discovered `.ttf`, `.otf`, and
 * `.woff2` files into `document.fonts` via the browser `FontFace` API.
 */
export async function loadCustomFonts(
  forceReload = false
): Promise<CustomFontEntry[]> {
  if (!isTauriRuntime() || typeof FontFace === "undefined") {
    return getLoadedCustomFonts();
  }

  if (!forceReload && inFlightLoad) {
    return inFlightLoad;
  }

  const run = async (): Promise<CustomFontEntry[]> => {
    let discovered: CustomFontEntry[];
    try {
      discovered = await invoke<CustomFontEntry[]>("list_custom_fonts");
    } catch (err) {
      console.error("Failed to list custom fonts from ./data/fonts/:", err);
      return getLoadedCustomFonts();
    }

    const results: CustomFontEntry[] = [];

    for (const info of discovered) {
      const existing = registeredFonts.get(info.fileName);
      if (!forceReload && existing) {
        results.push(existing.entry);
        continue;
      }

      try {
        const payload = await invoke<CustomFontDataPayload>(
          "read_custom_font_base64",
          { fileName: info.fileName }
        );
        const buffer = base64ToArrayBuffer(payload.base64Data);
        const descriptors = inferFontFaceDescriptors(payload.fileName);
        const face = new FontFace(
          JSON.stringify(payload.family),
          buffer,
          descriptors
        );
        const loadedFace = await face.load();

        if (existing) {
          document.fonts.delete(existing.face);
        }
        document.fonts.add(loadedFace);

        const entry: CustomFontEntry = {
          family: payload.family,
          fileName: payload.fileName,
          format: payload.format,
          mimeType: payload.mimeType,
          fileSize: info.fileSize,
        };
        registeredFonts.set(entry.fileName, { entry, face: loadedFace });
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
    for (const [existingName, record] of Array.from(registeredFonts.entries())) {
      if (!activeNames.has(existingName)) {
        document.fonts.delete(record.face);
        registeredFonts.delete(existingName);
      }
    }

    return results;
  };

  if (forceReload) {
    return run();
  }

  inFlightLoad = run().finally(() => {
    inFlightLoad = null;
  });
  return inFlightLoad;
}

/**
 * Return the currently registered custom fonts synchronously.
 */
export function getLoadedCustomFonts(): CustomFontEntry[] {
  return Array.from(registeredFonts.values(), (record) => record.entry);
}
