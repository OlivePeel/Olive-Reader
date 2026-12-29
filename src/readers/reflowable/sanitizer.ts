export interface SanitizeOptions {
  bookId: number;
  chapterHref: string;
  dataUriMap?: Readonly<Record<string, string>>;
  useOliveProtocol?: boolean;
}

export interface FootnoteContent {
  id: string;
  label: string;
  html: string;
}

export interface SanitizedChapter {
  html: string;
  footnotes: Record<string, FootnoteContent>;
  referencedAssets: string[];
  plainText: string;
}

const FORBIDDEN_ELEMENTS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "base",
  "meta",
  "link",
  "style",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "option",
  "optgroup",
  "noscript",
  "frame",
  "frameset",
  "audio",
  "video",
  "source",
  "track",
  "canvas",
  "template",
  "foreignobject",
  "head",
  "title",
]);

const ALLOWED_ELEMENTS = new Set([
  "article",
  "section",
  "div",
  "p",
  "span",
  "br",
  "hr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
  "code",
  "kbd",
  "samp",
  "var",
  "em",
  "i",
  "strong",
  "b",
  "u",
  "s",
  "del",
  "ins",
  "mark",
  "small",
  "sub",
  "sup",
  "abbr",
  "cite",
  "dfn",
  "q",
  "time",
  "ruby",
  "rt",
  "rp",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "table",
  "caption",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "colgroup",
  "col",
  "figure",
  "figcaption",
  "img",
  "a",
  "aside",
  "header",
  "footer",
  "main",
  "nav",
  "address",
  "details",
  "summary",
]);

const SAFE_PASSTHROUGH_ATTRS = new Set([
  "id",
  "title",
  "lang",
  "dir",
  "alt",
  "colspan",
  "rowspan",
  "scope",
  "headers",
  "start",
  "reversed",
  "cite",
  "datetime",
  "role",
  "aria-label",
  "aria-labelledby",
  "aria-describedby",
  "aria-hidden",
]);

const ALLOWED_STYLE_PROPERTIES = new Set([
  "text-align",
  "font-style",
  "font-weight",
  "text-indent",
  "text-decoration",
  "margin-top",
  "margin-bottom",
  "padding-left",
  "list-style-type",
  "page-break-before",
  "break-before",
  "page-break-after",
  "break-after",
]);

const FOOTNOTE_ID_PATTERN =
  /^(?:(?:fn|ftn|footnote|endnote)[-_:.a-z0-9]*|(?:note|en|ref|n)[-_:.]*\d[-_:.a-z0-9]*)$/i;
const EXTERNAL_URL_PATTERN = /^(https?:|ftp:|file:|\/\/)/i;
const DANGEROUS_URL_PATTERN = /^(javascript:|vbscript:|data:(?!image\/(png|jpeg|jpg|gif|webp|avif);base64,))/i;

function safePercentDecode(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

/**
 * Resolve a chapter-relative resource reference (e.g. `../images/fig1.png`)
 * against the chapter's archive path (`OEBPS/text/ch01.xhtml`), rejecting
 * path traversal outside archive root and any external URLs.
 */
export function resolveRelativeBookPath(
  chapterHref: string,
  relativeRef: string
): string | null {
  const withoutHash = relativeRef.split("#")[0]?.split("?")[0]?.trim() ?? "";
  if (!withoutHash) {
    return null;
  }
  if (
    EXTERNAL_URL_PATTERN.test(withoutHash) ||
    DANGEROUS_URL_PATTERN.test(withoutHash) ||
    /^mailto:/i.test(withoutHash) ||
    /^data:/i.test(withoutHash)
  ) {
    return null;
  }

  const decodedRef = safePercentDecode(withoutHash).replace(/\\/g, "/");
  if (decodedRef.includes("\0") || /^[a-zA-Z]:/.test(decodedRef)) {
    return null;
  }

  const normalizedChapter = safePercentDecode(chapterHref).replace(/\\/g, "/").replace(/^\/+/, "");
  const lastSlash = normalizedChapter.lastIndexOf("/");
  const baseDir = lastSlash >= 0 ? normalizedChapter.slice(0, lastSlash) : "";

  const combined = decodedRef.startsWith("/") || !baseDir
    ? decodedRef.replace(/^\/+/, "")
    : `${baseDir}/${decodedRef}`;

  const stack: string[] = [];
  for (const segment of combined.split("/")) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (stack.length === 0) {
        return null;
      }
      stack.pop();
    } else {
      stack.push(segment);
    }
  }

  return stack.length > 0 ? stack.join("/") : null;
}

/**
 * Build a safe custom-protocol URI compatible with Windows WebView2
 * (`http://olive.localhost/book/{bookId}/{encodedPath}`) and non-Windows
 * webviews (`olive://localhost/book/{bookId}/{encodedPath}`).
 */
export function buildOliveResourceUrl(bookId: number, resourcePath: string): string {
  const encoded = resourcePath
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const isWindows =
    typeof navigator !== "undefined" && /windows/i.test(navigator.userAgent);
  const origin = isWindows ? "http://olive.localhost" : "olive://localhost";
  return `${origin}/book/${bookId}/${encoded}`;
}

function getEpubTypeTokens(el: Element): string[] {
  const raw =
    el.getAttribute("epub:type") ??
    el.getAttributeNS("http://www.idpf.org/2007/ops", "type") ??
    "";
  return raw
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function isFootnoteReferenceElement(el: Element, rawHref: string): boolean {
  const epubTypes = getEpubTypeTokens(el);
  if (epubTypes.includes("noteref") || epubTypes.includes("annoref")) {
    return true;
  }

  const role = (el.getAttribute("role") ?? "").toLowerCase();
  if (role === "doc-noteref") {
    return true;
  }

  const cls = (el.getAttribute("class") ?? "").toLowerCase();
  if (cls.includes("noteref") || cls.includes("footnote-ref") || cls.includes("fnref")) {
    return true;
  }

  const hashIdx = rawHref.indexOf("#");
  if (hashIdx >= 0) {
    const fragment = rawHref.slice(hashIdx + 1).trim();
    if (fragment && FOOTNOTE_ID_PATTERN.test(fragment)) {
      return true;
    }
    if (
      fragment &&
      el.parentElement?.tagName.toLowerCase() === "sup" &&
      !EXTERNAL_URL_PATTERN.test(rawHref)
    ) {
      return true;
    }
  }

  return false;
}

function isFootnoteDefinitionElement(el: Element): boolean {
  const epubTypes = getEpubTypeTokens(el);
  if (
    epubTypes.includes("footnote") ||
    epubTypes.includes("endnote") ||
    epubTypes.includes("rearnote") ||
    epubTypes.includes("note")
  ) {
    return true;
  }

  const role = (el.getAttribute("role") ?? "").toLowerCase();
  if (role === "doc-footnote" || role === "doc-endnote") {
    return true;
  }

  const id = (el.getAttribute("id") ?? "").trim();
  const tag = el.tagName.toLowerCase();
  if (
    id &&
    FOOTNOTE_ID_PATTERN.test(id) &&
    (tag === "aside" || tag === "li" || tag === "div" || tag === "p" || tag === "section")
  ) {
    return true;
  }

  return false;
}

function sanitizeInlineStyle(rawStyle: string): string {
  const kept: string[] = [];
  for (const decl of rawStyle.split(";")) {
    const colon = decl.indexOf(":");
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();
    if (!ALLOWED_STYLE_PROPERTIES.has(prop)) continue;
    if (!val) continue;
    const lowerVal = val.toLowerCase();
    if (
      lowerVal.includes("url(") ||
      lowerVal.includes("expression") ||
      lowerVal.includes("javascript:") ||
      lowerVal.includes("http:") ||
      lowerVal.includes("https:") ||
      lowerVal.includes("@import") ||
      lowerVal.includes("-moz-binding") ||
      lowerVal.includes("behavior")
    ) {
      continue;
    }
    const cleanedVal = val.replace(/!important/gi, "").trim();
    if (cleanedVal) {
      kept.push(`${prop}: ${cleanedVal}`);
    }
  }
  return kept.join("; ");
}

function sanitizeClassList(rawClass: string): string {
  return rawClass
    .split(/\s+/)
    .filter((token) => /^[a-zA-Z0-9_-]{1,64}$/.test(token))
    .join(" ");
}

/**
 * Strictly sanitize EPUB/HTML chapter markup using DOMParser:
 * - Strips scripts, iframes, objects, embeds, inline `on*` handlers, and external URLs
 * - Rewrites relative asset/image `src` attributes to `olive://book/{bookId}/...`
 *   (or data URI fallback from `dataUriMap`)
 * - Preserves footnote references and extracts inline footnote definitions
 * - Tags standalone Light Novel illustrations for full-page non-clipped framing
 */
export function sanitizeBookHtml(
  rawHtml: string,
  options: SanitizeOptions
): SanitizedChapter {
  const parser = new DOMParser();
  const looksLikeXhtml =
    /\.x(?:html|ml)$/i.test(options.chapterHref) ||
    /^\s*<\?xml\b/i.test(rawHtml) ||
    /xmlns\s*=\s*["']http:\/\/www\.w3\.org\/1999\/xhtml["']/i.test(rawHtml);

  let parsedDoc: Document;
  if (looksLikeXhtml) {
    const xhtmlDoc = parser.parseFromString(rawHtml, "application/xhtml+xml");
    if (!xhtmlDoc.querySelector("parsererror") && xhtmlDoc.body) {
      parsedDoc = xhtmlDoc;
    } else {
      const expanded = rawHtml.replace(
        /<(title|style|script)\b([^>]*?)\s*\/>/gi,
        "<$1$2></$1>"
      );
      parsedDoc = parser.parseFromString(expanded, "text/html");
    }
  } else {
    parsedDoc = parser.parseFromString(rawHtml, "text/html");
  }
  const outDoc = document.implementation.createHTMLDocument("");
  const container = outDoc.createElement("div");

  const referencedAssetSet = new Set<string>();
  const footnotes: Record<string, FootnoteContent> = {};
  const useOlive = options.useOliveProtocol !== false;

  const resolveImageSrc = (
    rawSrc: string
  ): { src: string; resourcePath: string | null } | null => {
    const trimmed = rawSrc.trim();
    if (!trimmed) return null;
    if (/^data:image\/(png|jpeg|jpg|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i.test(trimmed)) {
      return { src: trimmed, resourcePath: null };
    }
    if (EXTERNAL_URL_PATTERN.test(trimmed) || DANGEROUS_URL_PATTERN.test(trimmed)) {
      return null;
    }
    const normalized = resolveRelativeBookPath(options.chapterHref, trimmed);
    if (!normalized) {
      return null;
    }
    referencedAssetSet.add(normalized);
    const dataFallback = options.dataUriMap?.[normalized];
    if (dataFallback) {
      return { src: dataFallback, resourcePath: normalized };
    }
    if (useOlive) {
      return {
        src: buildOliveResourceUrl(options.bookId, normalized),
        resourcePath: normalized,
      };
    }
    return { src: "", resourcePath: normalized };
  };

  const sanitizeNode = (node: Node): Node | null => {
    if (node.nodeType === Node.TEXT_NODE) {
      return outDoc.createTextNode(node.textContent ?? "");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return null;
    }

    const srcEl = node as Element;
    const tag = srcEl.tagName.toLowerCase();

    if (FORBIDDEN_ELEMENTS.has(tag)) {
      return null;
    }

    // Safely convert EPUB SVG cover/illustration wrappers (`<svg><image href="..."/></svg>`)
    // into clean sandboxed `<img>` figures while stripping raw SVG markup.
    if (tag === "svg") {
      const svgImg = srcEl.querySelector("image");
      if (!svgImg) {
        return null;
      }
      const rawHref =
        svgImg.getAttribute("href") ??
        svgImg.getAttribute("xlink:href") ??
        svgImg.getAttributeNS("http://www.w3.org/1999/xlink", "href") ??
        "";
      const resolved = resolveImageSrc(rawHref);
      if (!resolved) {
        return null;
      }
      const fig = outDoc.createElement("figure");
      fig.setAttribute("class", "olive-illustration-frame");
      fig.setAttribute("data-olive-illustration", "true");

      const img = outDoc.createElement("img");
      if (resolved.src) {
        img.setAttribute("src", resolved.src);
      }
      if (resolved.resourcePath) {
        img.setAttribute("data-olive-resource", resolved.resourcePath);
      }
      img.setAttribute("alt", svgImg.getAttribute("alt") ?? "Book illustration");
      img.setAttribute("data-olive-illustration", "true");
      img.setAttribute("loading", "eager");
      img.setAttribute("decoding", "async");
      fig.appendChild(img);
      return fig;
    }

    // Unknown/non-allowlisted container elements (e.g. custom XML tags) unwrap their children safely.
    if (!ALLOWED_ELEMENTS.has(tag)) {
      const frag = outDoc.createDocumentFragment();
      for (const child of Array.from(srcEl.childNodes)) {
        const cleanChild = sanitizeNode(child);
        if (cleanChild) {
          frag.appendChild(cleanChild);
        }
      }
      return frag;
    }

    // Image handling (strictly offline-safe).
    if (tag === "img") {
      const rawSrc = srcEl.getAttribute("src") ?? "";
      const resolved = resolveImageSrc(rawSrc);
      if (!resolved) {
        const alt = (srcEl.getAttribute("alt") ?? "").trim();
        if (!alt) return null;
        const placeholder = outDoc.createElement("span");
        placeholder.setAttribute("class", "olive-external-image");
        placeholder.textContent = `[Image blocked offline: ${alt}]`;
        return placeholder;
      }

      const img = outDoc.createElement("img");
      if (resolved.src) {
        img.setAttribute("src", resolved.src);
      }
      if (resolved.resourcePath) {
        img.setAttribute("data-olive-resource", resolved.resourcePath);
      }
      const alt = srcEl.getAttribute("alt");
      img.setAttribute("alt", alt ?? "");
      if (srcEl.getAttribute("data-olive-illustration") === "true") {
        img.setAttribute("data-olive-illustration", "true");
      }
      img.setAttribute("loading", "eager");
      img.setAttribute("decoding", "async");
      return img;
    }

    const cleanEl = outDoc.createElement(tag);

    // Copy safe attributes only (dropping all `on*` event handlers and unsafe URLs).
    for (const attr of Array.from(srcEl.attributes)) {
      const nameLower = attr.name.toLowerCase();
      if (nameLower.startsWith("on")) {
        continue;
      }
      if (SAFE_PASSTHROUGH_ATTRS.has(nameLower)) {
        cleanEl.setAttribute(nameLower, attr.value);
      } else if (nameLower === "class") {
        const safeClass = sanitizeClassList(attr.value);
        if (safeClass) {
          cleanEl.setAttribute("class", safeClass);
        }
      } else if (nameLower === "style") {
        const safeStyle = sanitizeInlineStyle(attr.value);
        if (safeStyle) {
          cleanEl.setAttribute("style", safeStyle);
        }
      } else if (nameLower === "data-olive-illustration" && attr.value === "true") {
        cleanEl.setAttribute("data-olive-illustration", "true");
      } else if (nameLower === "data-external-url") {
        cleanEl.setAttribute("data-external-url", attr.value);
      }
    }

    // Anchor handling: block external navigation and javascript:, preserve internal & footnote links.
    if (tag === "a") {
      const rawHref = (srcEl.getAttribute("href") ?? "").trim();
      const existingExternal = srcEl.getAttribute("data-external-url");
      if (!rawHref && existingExternal) {
        cleanEl.setAttribute(
          "class",
          `${cleanEl.getAttribute("class") ?? ""} olive-external-link`.trim()
        );
        cleanEl.setAttribute("aria-disabled", "true");
        cleanEl.setAttribute("title", "External link disabled in offline reader");
      } else if (rawHref) {
        if (DANGEROUS_URL_PATTERN.test(rawHref)) {
          // Drop dangerous href completely.
        } else if (EXTERNAL_URL_PATTERN.test(rawHref) || /^mailto:/i.test(rawHref)) {
          cleanEl.setAttribute(
            "class",
            `${cleanEl.getAttribute("class") ?? ""} olive-external-link`.trim()
          );
          cleanEl.setAttribute("data-external-url", rawHref);
          cleanEl.setAttribute("aria-disabled", "true");
          cleanEl.setAttribute("title", "External link disabled in offline reader");
        } else {
          const isNoteRef = isFootnoteReferenceElement(srcEl, rawHref);
          const hashIdx = rawHref.indexOf("#");
          const pathPart = hashIdx >= 0 ? rawHref.slice(0, hashIdx) : rawHref;
          const fragment = hashIdx >= 0 ? rawHref.slice(hashIdx + 1) : "";

          let resolvedInternalHref = "";
          if (!pathPart && fragment) {
            resolvedInternalHref = `#${fragment}`;
          } else {
            const resolvedPath = resolveRelativeBookPath(options.chapterHref, pathPart);
            if (resolvedPath) {
              resolvedInternalHref = fragment
                ? `${resolvedPath}#${fragment}`
                : resolvedPath;
            }
          }

          if (resolvedInternalHref) {
            cleanEl.setAttribute("href", fragment ? `#${fragment}` : "#");
            cleanEl.setAttribute("data-olive-internal-href", resolvedInternalHref);
            if (isNoteRef) {
              cleanEl.setAttribute("data-olive-noteref", "true");
              if (fragment) {
                cleanEl.setAttribute("data-olive-footnote-target", fragment);
              }
              cleanEl.setAttribute("data-olive-footnote-href", resolvedInternalHref);
              cleanEl.setAttribute(
                "class",
                `${cleanEl.getAttribute("class") ?? ""} olive-noteref`.trim()
              );
            }
          }
        }
      }
    }

    // Recursively sanitize child nodes.
    for (const child of Array.from(srcEl.childNodes)) {
      const cleanChild = sanitizeNode(child);
      if (cleanChild) {
        cleanEl.appendChild(cleanChild);
      }
    }

    // Mark standalone Light Novel illustration containers so CSS fits them to a single page cleanly.
    if (tag === "p" || tag === "div" || tag === "figure") {
      const imgs = cleanEl.querySelectorAll("img");
      if (imgs.length === 1) {
        const clonedText = (cleanEl.textContent ?? "").trim();
        const figcaptionText = (cleanEl.querySelector("figcaption")?.textContent ?? "").trim();
        const nonCaptionLen = Math.max(0, clonedText.length - figcaptionText.length);
        if (nonCaptionLen <= 2) {
          cleanEl.setAttribute("data-olive-illustration", "true");
          imgs[0].setAttribute("data-olive-illustration", "true");
        }
      }
    }

    // Capture footnote definitions for inline popup rendering.
    if (isFootnoteDefinitionElement(srcEl)) {
      const fnId = (cleanEl.getAttribute("id") ?? "").trim();
      if (fnId) {
        cleanEl.setAttribute("data-olive-footnote-def", fnId);
        const epubTypes = getEpubTypeTokens(srcEl);
        if (
          tag === "aside" &&
          (epubTypes.includes("footnote") || epubTypes.includes("endnote"))
        ) {
          cleanEl.setAttribute("data-olive-aside-footnote", "true");
        }
        const label = fnId.replace(/^[-_]+/, "");
        footnotes[fnId] = {
          id: fnId,
          label,
          html: cleanEl.innerHTML.trim(),
        };
      }
    }

    return cleanEl;
  };

  const bodySource = parsedDoc.body ?? parsedDoc.documentElement;
  if (bodySource) {
    for (const child of Array.from(bodySource.childNodes)) {
      const cleanChild = sanitizeNode(child);
      if (cleanChild) {
        container.appendChild(cleanChild);
      }
    }
  }

  // Secondary pass: index any referenced `#id` elements that didn't carry explicit
  // footnote attributes (e.g. plain `<p id="n12">...</p>` referenced by a noteref).
  const noterefLinks = container.querySelectorAll("[data-olive-footnote-target]");
  for (const link of Array.from(noterefLinks)) {
    const targetId = link.getAttribute("data-olive-footnote-target");
    if (!targetId || footnotes[targetId]) continue;
    const escapedId =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(targetId)
        : targetId.replace(/([^\w-])/g, "\\$1");
    const targetEl = container.querySelector(`[id="${escapedId}"]`);
    if (targetEl) {
      targetEl.setAttribute("data-olive-footnote-def", targetId);
      footnotes[targetId] = {
        id: targetId,
        label: (link.textContent ?? targetId).trim() || targetId,
        html: targetEl.innerHTML.trim(),
      };
    }
  }

  const plainText = (container.textContent ?? "").replace(/\s+/g, " ").trim();

  return {
    html: container.innerHTML,
    footnotes,
    referencedAssets: Array.from(referencedAssetSet),
    plainText,
  };
}
