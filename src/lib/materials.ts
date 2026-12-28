import * as cheerio from "cheerio";
import { generateJson, geminiErrorMessage } from "./gemini";
import { asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { materialPages, materials } from "@/db/schema";

const MAX_CRAWL_PAGES = 40;

export interface ExtractedPage {
  url?: string;
  title: string;
  content: string;
}

/** Tebak nomor pertemuan dari URL/judul, mis. "pertemuan-3.html" atau "Pertemuan 3". */
export function guessMeeting(...hints: (string | undefined | null)[]) {
  for (const h of hints) {
    const m = h?.match(/(?:pertemuan|meeting|minggu|week|p)[\s_-]*(\d{1,2})\b/i);
    if (m) return Number(m[1]);
  }
  return null;
}

function htmlToPage(html: string, url: string): ExtractedPage & { links: string[] } {
  const $ = cheerio.load(html);
  const links = $("a[href]")
    .map((_, a) => $(a).attr("href"))
    .get()
    .map((href) => {
      try {
        const u = new URL(href, url);
        u.hash = "";
        return u.toString();
      } catch {
        return null;
      }
    })
    .filter((u): u is string => !!u);

  $("script, style, noscript, svg, iframe, nav, footer, header nav").remove();
  const title = $("title").first().text().trim() || $("h1").first().text().trim() || url;
  const blocks: string[] = [];
  $("h1, h2, h3, h4, p, li, pre, code, td, th, blockquote, figcaption").each((_, el) => {
    // Hindari duplikasi teks dari elemen bersarang (mis. <code> di dalam <pre>/<p>).
    if ($(el).parents("p, li, pre, td, th, blockquote").length) return;
    const tag = el.tagName.toLowerCase();
    const text = tag === "pre" ? $(el).text() : $(el).text().replace(/\s+/g, " ").trim();
    if (!text) return;
    if (/^h[1-4]$/.test(tag)) blocks.push(`\n${"#".repeat(Number(tag[1]))} ${text}`);
    else if (tag === "li") blocks.push(`- ${text}`);
    else if (tag === "pre") blocks.push("```\n" + text.trim() + "\n```");
    else blocks.push(text);
  });
  let content = blocks.join("\n").trim();
  if (content.length < 200) content = $("body").text().replace(/\s+/g, " ").trim();
  return { url, title, content, links };
}

// ---------------------------------------------------------------------------
// Situs SPA (Vite + React, mis. informatika-itera.github.io/dtd): HTML-nya hanya
// <div id="root"> kosong, isi slide ada di chunk JS sebagai JSX hasil compile.
// ---------------------------------------------------------------------------

// Properti JSX yang berisi kelas/ikon/gaya, bukan teks materi.
const JSX_SKIP_PROPS = new Set(["className", "c", "n", "icon", "glyph", "tone", "src", "href", "target", "rel", "id", "key", "type", "variant", "style"]);
// Properti teks yang sebaiknya mulai di baris baru.
const JSX_BLOCK_PROPS = new Set(["title", "lede", "notes", "q", "desc", "label", "next", "quote", "cite", "caption"]);
const JSX_BLOCK_TAGS = /^(h[1-6]|p|li|ul|ol|tr|thead|tbody|table|div|br|blockquote|pre|section|figure|figcaption)$/;

/** Ambil teks dari chunk JSX hasil compile: literal `...` yang berupa isi, bukan nama tag/kelas/ikon. */
export function jsxChunkText(js: string): string {
  const out: string[] = [];
  // Cocokkan literal `...`, atau panggilan komponen jsx(Nama, ...) yang menandai batas blok.
  const re = /`((?:[^`\\]|\\.)*)`|jsxs?\)\((?=[A-Za-z_$])/g;
  for (let m; (m = re.exec(js)); ) {
    if (m[1] === undefined) {
      out.push("\n");
      continue;
    }
    const before = js.slice(Math.max(0, m.index - 40), m.index);
    const raw = m[1];
    if (/jsxs?\)\($/.test(before)) {
      // Nama tag: jadikan pemisah baris/sel saja.
      out.push(JSX_BLOCK_TAGS.test(raw) ? "\n" : /^t[dh]$/.test(raw) ? " | " : "");
      continue;
    }
    if (/import\($/.test(before)) continue;
    const key = before.match(/([A-Za-z_$][\w$]*):$/)?.[1];
    if (key && JSX_SKIP_PROPS.has(key)) continue;
    const text = raw.replace(/\$\{[^}]*\}/g, "").replace(/\\n/g, "\n").replace(/\\(.)/g, "$1");
    if (key && key !== "children") out.push(JSX_BLOCK_PROPS.has(key) ? "\n" : " ");
    out.push(text);
  }
  return out
    .join("")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n[ |]*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

async function fetchText(url: string, attempts = 3): Promise<string> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": "SPS-Auto-Grader/0.1 (materi kuliah)" } });
    if (!res.ok) throw new Error(`Gagal mengambil ${url} (HTTP ${res.status})`);
    return await res.text();
  } catch (e) {
    if (attempts <= 1) throw e;
    await new Promise((r) => setTimeout(r, 500));
    return fetchText(url, attempts - 1);
  }
}

// Bundle sebesar ini adalah runtime/vendor (React dsb.), bukan isi materi.
const MAX_CONTENT_BUNDLE_BYTES = 200_000;

/**
 * Baca halaman SPA lewat bundle JS-nya. Isi = chunk deck (dari atribut data-deck),
 * atau teks bundle entry bila halaman bukan deck (mis. halaman indeks berisi daftar pertemuan).
 * Link = href statis "*.html" di bundle, plus href ber-template `./pertemuan-${n}.html`
 * yang diisi dari daftar `number:N` (pertemuan tanpa slide, `deck:!1`, dilewati).
 */
async function spaPage(html: string, url: string): Promise<{ content: string; links: string[] } | null> {
  const srcs = [...html.matchAll(/<script[^>]+type="module"[^>]*src="([^"]+)"/g)].map((m) => new URL(m[1], url).toString());
  if (!srcs.length) return null;
  const bundles = await Promise.all(srcs.map(async (src) => ({ src, js: await fetchText(src).catch(() => "") })));

  const links = new Set<string>();
  for (const { js } of bundles) {
    for (const m of js.matchAll(/href:`([^`$]+\.html)`/g)) links.add(new URL(m[1], url).toString());
    const numbers = [...js.matchAll(/number:(\d+),[^{}]*?deck:!([01])/g)].filter((m) => m[2] === "0").map((m) => m[1]);
    for (const m of js.matchAll(/href:`([^`$]*)\$\{[^}]+\}([^`$?]*\.html)`/g)) {
      for (const n of numbers) links.add(new URL(m[1] + n + m[2], url).toString());
    }
  }

  const deck = html.match(/data-deck="(\d+)"/)?.[1];
  if (deck) {
    for (const { src, js } of bundles) {
      const chunk = js.match(new RegExp(`[{,]${deck}:[^{}]{0,120}?import\\(\`([^\`]+\\.js)\`\\)`))?.[1];
      if (chunk) return { content: jsxChunkText(await fetchText(new URL(chunk, src).toString())), links: [...links] };
    }
    return null; // halaman deck tapi chunk-nya tidak ketemu: jangan isi dengan teks runtime
  }
  const content = bundles
    .filter((b) => b.js.length <= MAX_CONTENT_BUNDLE_BYTES)
    .map((b) => jsxChunkText(b.js))
    .join("\n")
    .trim();
  return { content, links: [...links] };
}

async function fetchHtml(url: string) {
  const res = await fetch(url, { headers: { "User-Agent": "SPS-Auto-Grader/0.1 (materi kuliah)" } });
  if (!res.ok) throw new Error(`Gagal mengambil ${url} (HTTP ${res.status})`);
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("application/pdf")) {
    return { pdf: Buffer.from(await res.arrayBuffer()) };
  }
  return { html: await res.text() };
}

/**
 * Ambil materi dari link. Jika `crawl` aktif, ikuti tautan dalam folder yang sama
 * (mis. https://informatika-itera.github.io/dtd/ → pertemuan-1.html, pertemuan-2.html, ...).
 */
export async function extractFromUrl(startUrl: string, crawl: boolean): Promise<ExtractedPage[]> {
  const base = new URL(startUrl);
  const scope = base.origin + base.pathname.replace(/[^/]*$/, "");
  const queue = [base.toString()];
  const seen = new Set<string>();
  const pages: ExtractedPage[] = [];

  while (queue.length && pages.length < MAX_CRAWL_PAGES) {
    const url = queue.shift()!;
    if (seen.has(url)) continue;
    seen.add(url);
    const fetched = await fetchHtml(url);
    if (fetched.pdf) {
      pages.push({ url, title: decodeURIComponent(url.split("/").pop() || url), content: await extractPdf(fetched.pdf) });
      continue;
    }
    const page = htmlToPage(fetched.html!, url);
    if (page.content.length < 200) {
      const spa = await spaPage(fetched.html!, url).catch(() => null);
      if (spa && spa.content.length > page.content.length) {
        page.content = spa.content;
        page.links.push(...spa.links);
      }
    }
    pages.push({ url: page.url, title: page.title, content: page.content });
    if (crawl) {
      for (const link of page.links) {
        if (link.startsWith(scope) && !seen.has(link) && /(\.html?|\/|\.pdf)$/i.test(new URL(link).pathname)) {
          queue.push(link);
        }
      }
    }
  }
  return pages;
}

async function extractPdf(buf: Buffer) {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(buf)), { mergePages: true });
  return text.trim();
}

export async function extractFromFile(file: File): Promise<string> {
  const buf = Buffer.from(await file.arrayBuffer());
  const name = file.name.toLowerCase();
  if (name.endsWith(".pdf")) return extractPdf(buf);
  if (name.endsWith(".docx")) {
    const mammoth = await import("mammoth");
    return (await mammoth.extractRawText({ buffer: buf })).value.trim();
  }
  if (name.endsWith(".html") || name.endsWith(".htm")) return htmlToPage(buf.toString("utf8"), "file://" + name).content;
  if (/\.(txt|md|markdown|py|c|cpp|java|js|ts|ipynb|csv|json)$/.test(name)) return buf.toString("utf8");
  throw new Error("Format file belum didukung. Gunakan PDF, DOCX, HTML, TXT/MD, atau file kode.");
}

/**
 * "Pelajari" materi: minta Gemini meringkas dan mengekstrak konsep kunci,
 * yang nanti dipakai sebagai patokan saat menilai jawaban mahasiswa.
 * Teks lengkap tetap disimpan di MaterialPage dan ikut dikirim saat grading.
 */
export async function learnMaterial(materialId: string) {
  const material = await db.query.materials.findFirst({
    where: eq(materials.id, materialId),
    with: { pages: { orderBy: asc(materialPages.order) } },
  });
  if (!material) throw new Error(`Materi ${materialId} tidak ditemukan`);
  const text = material.pages.map((p) => `## ${p.title ?? ""}\n${p.content}`).join("\n\n").slice(0, 200_000);
  try {
    const result = await generateJson<{ summary: string; keyConcepts: string[] }>(
      `Kamu adalah asisten dosen mata kuliah ${material.subject}. Pelajari materi berikut dan hasilkan JSON:
{"summary": "ringkasan materi 1-2 paragraf dalam Bahasa Indonesia",
 "keyConcepts": ["daftar konsep/kompetensi kunci yang bisa dinilai dari tugas mahasiswa"]}

Judul materi: ${material.title}

MATERI:
${text}`,
    );
    await db
      .update(materials)
      .set({
        status: "ready",
        error: null,
        summary: result.summary,
        keyConcepts: JSON.stringify(result.keyConcepts ?? []),
      })
      .where(eq(materials.id, materialId));
  } catch (e) {
    // Teks materi tetap tersimpan & tetap bisa dipakai grading walau ringkasan AI gagal.
    await db.update(materials).set({ status: "error", error: geminiErrorMessage(e) }).where(eq(materials.id, materialId));
  }
}
