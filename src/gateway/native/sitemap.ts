import { promisify } from "node:util";
import zlib from "node:zlib";

const gunzip = promisify(zlib.gunzip);

/** One sitemap file: either a list of pages or a list of further sitemap files. */
export interface SitemapFile {
  kind: "urlset" | "index";
  locs: string[];
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, name: string) => {
    if (name[0] !== "#") return XML_ENTITIES[name.toLowerCase()] ?? whole;
    const code = name[1].toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";

/** The sitemap vocabulary: http or https, any published version. */
const SITEMAP_NAMESPACE = /^https?:\/\/www\.sitemaps\.org\/schemas\/sitemap\/[\d.]+\/?$/i;

interface SitemapNamespaces {
  /** The namespace `xmlns="…"` gives unprefixed elements. */
  defaultUri?: string;
  /** Prefix to URI, as declared with `xmlns:prefix="…"` on the root element. */
  prefixes: Map<string, string>;
}

/** Remove XML comments, in one pass, so a commented-out <loc> is not content. */
function stripComments(text: string): string {
  let out = "";
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf("<!--", at);
    if (open === -1) return out + text.slice(at);
    out += text.slice(at, open);
    const close = text.indexOf("-->", open + 4);
    if (close === -1) return out;
    at = close + 3;
  }
  return out;
}

/** The first element start tag, skipping the XML declaration, doctypes and processing instructions. */
function rootStartTag(text: string): string | undefined {
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf("<", at);
    if (open === -1) return undefined;
    if (text.startsWith("<?", open) || text.startsWith("<!", open)) {
      const close = text.indexOf(">", open + 2);
      if (close === -1) return undefined;
      at = close + 1;
      continue;
    }
    const close = text.indexOf(">", open + 1);
    if (close === -1) return undefined;
    return text.slice(open + 1, close);
  }
  return undefined;
}

function readNamespaces(tag: string): SitemapNamespaces {
  const namespaces: SitemapNamespaces = { prefixes: new Map() };
  const declaration = /xmlns(?::([A-Za-z_][\w.-]*))?\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = declaration.exec(tag)) !== null) {
    const uri = match[2] ?? match[3] ?? "";
    if (match[1]) namespaces.prefixes.set(match[1], uri);
    else namespaces.defaultUri = uri;
  }
  return namespaces;
}

/** Whether an element belongs to the sitemap vocabulary, so `<image:loc>` is not a page. */
function isSitemapElement(name: string, namespaces: SitemapNamespaces): boolean {
  const colon = name.indexOf(":");
  if (colon === -1) {
    return namespaces.defaultUri === undefined || SITEMAP_NAMESPACE.test(namespaces.defaultUri);
  }
  const uri = namespaces.prefixes.get(name.slice(0, colon));
  return uri !== undefined && SITEMAP_NAMESPACE.test(uri);
}

/** The end of the closing tag for `name` at `at`, or undefined when the element is not that one. */
function closingTag(text: string, at: number, name: string): number | undefined {
  if (!text.startsWith("</", at)) return undefined;
  const end = text.indexOf(">", at + 2);
  if (end === -1) return undefined;
  return text.slice(at + 2, end).trim() === name ? end + 1 : undefined;
}

/**
 * The text of every sitemap `<loc>…</loc>` element, in document order,
 * whatever prefix the document gives it; `<image:loc>` and other extension
 * elements are left out. One pass over the text, with no pattern that can back
 * up: a sitemap is whatever the site sends, and a search that backs up can be
 * made to take hours by a body of a few hundred bytes.
 */
function locValues(text: string, namespaces: SitemapNamespaces): string[] {
  const values: string[] = [];
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf("<", at);
    if (open === -1) break;
    if (text.startsWith(CDATA_OPEN, open)) {
      const end = text.indexOf(CDATA_CLOSE, open + CDATA_OPEN.length);
      if (end === -1) break;
      at = end + CDATA_CLOSE.length;
      continue;
    }
    const tagEnd = text.indexOf(">", open + 1);
    if (tagEnd === -1) break;
    const raw = text.slice(open + 1, tagEnd);
    if (raw.startsWith("/") || raw.startsWith("!") || raw.startsWith("?")) {
      at = tagEnd + 1;
      continue;
    }
    const name = raw.trim().split(/[\s/]/, 1)[0] ?? "";
    const colon = name.indexOf(":");
    const local = (colon === -1 ? name : name.slice(colon + 1)).toLowerCase();
    if (local !== "loc" || !isSitemapElement(name, namespaces) || raw.trimEnd().endsWith("/")) {
      at = tagEnd + 1;
      continue;
    }

    const next = text.indexOf("<", tagEnd + 1);
    if (next === -1) break;
    let value: string;
    let closeAt: number | undefined;
    if (text.startsWith(CDATA_OPEN, next) && !text.slice(tagEnd + 1, next).trim()) {
      const end = text.indexOf(CDATA_CLOSE, next + CDATA_OPEN.length);
      // An unclosed CDATA section swallows the rest of the document.
      if (end === -1) break;
      value = text.slice(next + CDATA_OPEN.length, end);
      // Whatever sits inside the section is its text, a "<loc>" included: search on from its end.
      const after = text.indexOf("<", end + CDATA_CLOSE.length);
      if (after === -1) break;
      if (text.slice(end + CDATA_CLOSE.length, after).trim()) {
        at = after;
        continue;
      }
      closeAt = closingTag(text, after, name);
    } else {
      value = text.slice(tagEnd + 1, next);
      closeAt = closingTag(text, next, name);
    }
    if (closeAt === undefined) {
      at = next;
      continue;
    }
    value = value.trim();
    if (value) values.push(value);
    at = closeAt;
  }
  return values;
}

/**
 * Read the <loc> entries of a sitemap or sitemap index. A namespace-prefixed
 * document is read by its declared namespaces, extension elements such as
 * `<image:loc>` are not page locations, and an entry inside an XML comment is
 * not an entry. A body with no markup is read as the plain-text form: one URL
 * per line.
 */
export function parseSitemap(text: string): SitemapFile {
  const source = stripComments(text);
  if (!source.includes("<")) {
    return { kind: "urlset", locs: source.split(/\s+/).filter((line) => /^https?:\/\//i.test(line)) };
  }
  const root = rootStartTag(source);
  const namespaces: SitemapNamespaces = root ? readNamespaces(root) : { prefixes: new Map() };
  const rootName = root ? (root.trim().split(/[\s/]/, 1)[0] ?? "") : "";
  const colon = rootName.indexOf(":");
  const kind = (colon === -1 ? rootName : rootName.slice(colon + 1)).toLowerCase() === "sitemapindex" ? "index" : "urlset";
  return { kind, locs: locValues(source, namespaces).map(decodeXml) };
}

/**
 * Sitemaps are often served as .gz files, which is not a transfer encoding,
 * so the body arrives still compressed. Returns the body unpacked when it
 * starts with the gzip signature, unchanged otherwise. Throws when the
 * unpacked size would pass `maxBytes`.
 */
export async function unpackIfGzip(body: Buffer, maxBytes: number): Promise<Buffer> {
  if (body.length < 2 || body[0] !== 0x1f || body[1] !== 0x8b) return body;
  return gunzip(body, { maxOutputLength: maxBytes });
}
