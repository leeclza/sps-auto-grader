/**
 * Ringkasan isi spreadsheet (.xlsx / .ods, juga Google Sheets yang diekspor ke .xlsx) untuk dinilai Gemini.
 * Yang ditampilkan bukan cuma nilai sel, tapi juga hal yang biasanya dinilai di tugas praktik:
 * rumus, format angka, validasi data (dropdown), proteksi, filter/urutan, dan grafik.
 */
import JSZip from "jszip";

const MAX_ROWS = 150;
const MAX_CHARS = 60_000;

const decode = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&");

const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];

function colLetter(n: number) {
  let s = "";
  for (n += 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

// numFmtId bawaan Excel yang relevan.
function builtinFormat(id: number): string | null {
  if (id === 0) return null;
  if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47)) return "tanggal/waktu";
  if (id === 9 || id === 10) return "persen";
  if ([5, 6, 7, 8, 42, 44].includes(id)) return "mata uang";
  if (id >= 1 && id <= 4) return id <= 2 ? "angka" : "angka #,##0";
  return null;
}

const isDateFormat = (code: string) => code === "tanggal/waktu" || (/[dy]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]/g, "")) && !/#|0\.0/.test(code));

function serialToDate(v: number) {
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v * 86400000));
  return d.toISOString().slice(0, 10);
}

/** Uraikan satu aturan pemformatan bersyarat jadi teks singkat. */
function describeRule(sqref: string, tag: string, formulas: string[], dxfs: string[], x14Body = "") {
  const type = attr(tag, "type") ?? "?";
  const op = attr(tag, "operator");
  const text = attr(tag, "text");
  const dxfId = attr(tag, "dxfId");
  let style = dxfId !== undefined ? dxfs[Number(dxfId)] : "";
  if (!style && x14Body) {
    const fill = x14Body.match(/<(?:bgColor|fgColor) rgb="([0-9A-Fa-f]{6,8})"/)?.[1];
    style = fill ? `isi #${fill.slice(-6)}` : "";
  }
  const cond = [type, op, text && `"${decode(text)}"`, ...formulas.map((f) => decode(f))].filter(Boolean).join(" ");
  return `${sqref} [${cond}]${style ? ` → ${style}` : ""}`;
}

interface Out {
  lines: string[];
}
const push = (o: Out, s: string) => o.lines.push(s);

// ---------------- XLSX ----------------

export async function xlsxSummary(buf: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buf);
  const read = (p: string) => zip.file(p)?.async("string") ?? Promise.resolve("");

  const [wb, wbRels, sst, styles] = await Promise.all([
    read("xl/workbook.xml"),
    read("xl/_rels/workbook.xml.rels"),
    read("xl/sharedStrings.xml"),
    read("xl/styles.xml"),
  ]);
  const strings = [...sst.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    decode([...m[1].matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((t) => t[1]).join("")),
  );
  const customFmt = new Map([...styles.matchAll(/<numFmt [^>]*>/g)].map((m) => [Number(attr(m[0], "numFmtId")), decode(attr(m[0], "formatCode") ?? "")]));
  const xfs = [...(styles.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/)?.[1] ?? "").matchAll(/<xf [^>]*>/g)].map((m) => {
    const id = Number(attr(m[0], "numFmtId") ?? 0);
    return customFmt.get(id) ?? builtinFormat(id);
  });
  // Gaya pemformatan bersyarat (dxf): warna isi/teks, untuk melihat "merah"/"hijau".
  const dxfs = [...(styles.match(/<dxfs[^>]*>([\s\S]*?)<\/dxfs>/)?.[1] ?? "").matchAll(/<dxf>([\s\S]*?)<\/dxf>/g)].map((m) => {
    const fill = m[1].match(/<fill>[\s\S]*?<(?:bgColor|fgColor) rgb="([0-9A-Fa-f]{6,8})"/)?.[1];
    const font = m[1].match(/<font>[\s\S]*?<color rgb="([0-9A-Fa-f]{6,8})"/)?.[1];
    return [fill && `isi #${fill.slice(-6)}`, font && `teks #${font.slice(-6)}`].filter(Boolean).join(", ");
  });
  const rels = new Map([...wbRels.matchAll(/<Relationship [^>]*>/g)].map((m) => [attr(m[0], "Id"), attr(m[0], "Target")]));
  const sheets = [...wb.matchAll(/<sheet [^>]*>/g)].map((m) => ({
    name: decode(attr(m[0], "name") ?? ""),
    hidden: attr(m[0], "state") === "hidden",
    path: "xl/" + (rels.get(attr(m[0], "r:id")) ?? "").replace(/^\/?xl\//, ""),
  }));

  const o: Out = { lines: [`(Spreadsheet, ${sheets.length} sheet: ${sheets.map((s) => s.name).join(", ")})`] };

  for (const sh of sheets) {
    const xml = await read(sh.path);
    push(o, `\n=== Sheet "${sh.name}"${sh.hidden ? " (tersembunyi)" : ""} ===`);
    push(o, `Proteksi sheet: ${/<sheetProtection\b/.test(xml) ? "YA (sheet dilindungi)" : "tidak terdeteksi"}`);

    const colFormats = new Map<string, Map<string, number>>();
    const sharedMaster = new Map<string, string>();
    let rows = 0;
    for (const row of xml.matchAll(/<row [^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      if (!row[1]?.includes("<c ")) continue; // baris kosong (Google Sheets mengekspor ±1000 baris)
      const cells: string[] = [];
      let rowNum = "";
      for (const c of (row[1] ?? "").matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const tag = " " + c[1];
        const ref = attr(tag, "r") ?? "";
        rowNum = ref.replace(/[A-Z]+/, "");
        const col = ref.replace(/\d+/, "");
        const body = c[2] ?? "";
        const t = attr(tag, "t");
        const fmt = xfs[Number(attr(tag, "s") ?? 0)] ?? null;
        const raw = body.match(/<v>([^<]*)<\/v>/)?.[1];
        const fTag = body.match(/<f([^>]*)(?:\/>|>([^<]*)<\/f>)/);
        let formula: string | undefined;
        if (fTag) {
          const si = attr(fTag[1], "si");
          if (fTag[2]) {
            formula = "=" + decode(fTag[2]);
            if (si) sharedMaster.set(si, `${formula} (dari ${ref})`);
          } else if (si) formula = `[rumus disalin dari ${sharedMaster.get(si) ?? "sel lain"}]`;
        }
        let value: string | undefined;
        if (t === "s" && raw !== undefined) value = strings[Number(raw)];
        else if (t === "inlineStr") value = decode([...body.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((x) => x[1]).join(""));
        else if (raw !== undefined) value = decode(raw);
        if (value !== undefined && fmt && t !== "s" && t !== "str" && isDateFormat(fmt) && !isNaN(Number(value))) value = serialToDate(Number(value));
        if (value === undefined && !formula) continue;
        if (fmt && t !== "s") {
          const m = colFormats.get(col) ?? new Map();
          m.set(fmt, (m.get(fmt) ?? 0) + 1);
          colFormats.set(col, m);
        }
        cells.push(`${col}=${value ?? ""}${formula ? ` ⟨${formula}⟩` : ""}`);
      }
      if (!cells.length) continue;
      if (++rows > MAX_ROWS) {
        push(o, `(… baris berikutnya dipotong)`);
        break;
      }
      push(o, `Baris ${rowNum}: ${cells.join(" | ")}`);
    }

    if (colFormats.size) {
      push(o, "Format angka per kolom:");
      for (const [col, m] of [...colFormats].sort())
        push(o, `  ${col}: ${[...m].map(([f, n]) => `${f} (${n} sel)`).join("; ")}`);
    }

    const validations = [
      ...[...xml.matchAll(/<dataValidation ([^>]*)>([\s\S]*?)<\/dataValidation>/g)].map((m) => ({
        type: attr(" " + m[1], "type"),
        sqref: attr(" " + m[1], "sqref"),
        f: m[2].match(/<formula1>([\s\S]*?)<\/formula1>/)?.[1],
      })),
      ...[...xml.matchAll(/<x14:dataValidation ([^>]*)>([\s\S]*?)<\/x14:dataValidation>/g)].map((m) => ({
        type: attr(" " + m[1], "type"),
        sqref: m[2].match(/<xm:sqref>([^<]*)<\/xm:sqref>/)?.[1],
        f: m[2].match(/<xm:f>([^<]*)<\/xm:f>/)?.[1],
      })),
    ];
    push(o, validations.length
      ? `Validasi data (dropdown): ${validations.map((v) => `${v.sqref} jenis ${v.type ?? "?"}${v.f ? ` daftar ${decode(v.f)}` : ""}`).join("; ")}`
      : "Validasi data (dropdown): tidak ada");

    const cf = [
      ...[...xml.matchAll(/<conditionalFormatting [^>]*sqref="([^"]*)"[^>]*>([\s\S]*?)<\/conditionalFormatting>/g)].flatMap((m) =>
        [...m[2].matchAll(/<cfRule ([^>]*?)(?:\/>|>([\s\S]*?)<\/cfRule>)/g)].map((r) => describeRule(m[1], " " + r[1], [...(r[2] ?? "").matchAll(/<formula>([^<]*)<\/formula>/g)].map((f) => f[1]), dxfs)),
      ),
      ...[...xml.matchAll(/<x14:conditionalFormatting[^>]*>([\s\S]*?)<\/x14:conditionalFormatting>/g)].flatMap((m) => {
        const sq = m[1].match(/<xm:sqref>([^<]*)<\/xm:sqref>/)?.[1] ?? "?";
        return [...m[1].matchAll(/<x14:cfRule ([^>]*)>([\s\S]*?)<\/x14:cfRule>/g)].map((r) =>
          describeRule(sq, " " + r[1], [...r[2].matchAll(/<xm:f>([^<]*)<\/xm:f>/g)].map((f) => f[1]), dxfs, r[2]),
        );
      }),
    ];
    push(o, cf.length ? `Pemformatan bersyarat: ${cf.join("; ")}` : "Pemformatan bersyarat: tidak ada");

    const af = xml.match(/<autoFilter [^>]*?(?:\/>|>([\s\S]*?)<\/autoFilter>)/);
    if (af) {
      const fc = [...(af[1] ?? "").matchAll(/<filterColumn [^>]*colId="(\d+)"[^>]*>([\s\S]*?)<\/filterColumn>/g)].map(
        (m) => `kolom ke-${Number(m[1]) + 1}: ${[...m[2].matchAll(/val="([^"]*)"/g)].map((v) => decode(v[1])).join(", ") || "kriteria khusus"}`,
      );
      push(o, `Filter: aktif pada ${attr(af[0], "ref")}${fc.length ? `; disaring ${fc.join("; ")}` : " (tombol filter, belum ada saringan tersimpan)"}`);
    } else push(o, "Filter: tidak ada");
    const sort = xml.match(/<sortState [^>]*>([\s\S]*?)<\/sortState>/);
    if (sort) {
      const conds = [...sort[1].matchAll(/<sortCondition ([^>]*)\/?>/g)].map((m) => `${attr(" " + m[1], "ref")}${attr(" " + m[1], "descending") === "1" ? " menurun (besar→kecil)" : " menaik"}`);
      push(o, `Urutan tersimpan: ${conds.join("; ")}`);
    }
  }

  const pivots = Object.keys(zip.files).filter((f) => /^xl\/pivotTables\/pivotTable\d+\.xml$/.test(f)).sort();
  push(o, `\n=== Pivot table: ${pivots.length} ===`);
  for (const f of pivots) {
    const x = await read(f);
    const rel = await read(f.replace("pivotTables/", "pivotTables/_rels/") + ".rels");
    const cachePath = rel.match(/Target="([^"]*pivotCacheDefinition\d+\.xml)"/)?.[1];
    const cache = cachePath ? await read("xl/" + cachePath.replace(/^(\.\.\/)+/, "")) : "";
    const fields = [...cache.matchAll(/<cacheField [^>]*name="([^"]*)"/g)].map((m) => decode(m[1]));
    const source = cache.match(/<worksheetSource ([^>]*)\/?>/)?.[1];
    const rows = [...(x.match(/<rowFields[^>]*>([\s\S]*?)<\/rowFields>/)?.[1] ?? "").matchAll(/<field x="(-?\d+)"/g)].map((m) => fields[Number(m[1])] ?? `#${m[1]}`).filter((n) => !n.startsWith("#-"));
    const cols = [...(x.match(/<colFields[^>]*>([\s\S]*?)<\/colFields>/)?.[1] ?? "").matchAll(/<field x="(\d+)"/g)].map((m) => fields[Number(m[1])] ?? `#${m[1]}`);
    const data = [...x.matchAll(/<dataField ([^>]*)\/?>/g)].map((m) => decode(attr(" " + m[1], "name") ?? fields[Number(attr(" " + m[1], "fld"))] ?? "?"));
    push(o, `- lokasi ${attr(x.match(/<location [^>]*>/)?.[0] ?? "", "ref") ?? "?"}${source ? ` (sumber ${decode(attr(" " + source, "sheet") ?? "")}!${attr(" " + source, "ref") ?? ""})` : ""}; baris: ${rows.join(", ") || "-"}${cols.length ? `; kolom: ${cols.join(", ")}` : ""}; nilai: ${data.join(", ") || "-"}`);
  }

  const charts = Object.keys(zip.files).filter((f) => /^xl\/charts\/chart\d+\.xml$/.test(f)).sort();
  push(o, `\n=== Grafik: ${charts.length} ===`);
  for (const f of charts) {
    const x = await read(f);
    const types = [...new Set([...x.matchAll(/<c:(\w+Chart)>/g)].map((m) => m[1]))];
    const beforePlot = x.split("<c:plotArea>")[0];
    const titleOf = (s: string) => [...s.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => decode(m[1])).join("").trim();
    const mainTitle = titleOf(beforePlot.match(/<c:title>([\s\S]*?)<\/c:title>/)?.[1] ?? "");
    const axisTitles = [...(x.split("<c:plotArea>")[1] ?? "").matchAll(/<c:title>([\s\S]*?)<\/c:title>/g)].map((m) => titleOf(m[1])).filter(Boolean);
    const refs = [...new Set([...x.matchAll(/<c:f>([^<]*)<\/c:f>/g)].map((m) => decode(m[1])))];
    push(o, `- jenis ${types.join("+") || "?"}; judul: ${mainTitle ? `"${mainTitle}"` : "(tanpa judul)"}${axisTitles.length ? `; judul sumbu: ${axisTitles.map((t) => `"${t}"`).join(", ")}` : ""}; data: ${refs.join(", ") || "?"}`);
  }

  return o.lines.join("\n").slice(0, MAX_CHARS);
}

// ---------------- ODS (LibreOffice) ----------------

export async function odsSummary(buf: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buf);
  const content = (await zip.file("content.xml")?.async("string")) ?? "";
  const o: Out = { lines: ["(Spreadsheet ODS)"] };

  const validations = new Map(
    [...content.matchAll(/<table:content-validation ([^>]*)>/g)].map((m) => [attr(" " + m[1], "table:name"), decode(attr(" " + m[1], "table:condition") ?? "")]),
  );

  for (const t of content.matchAll(/<table:table ([^>]*)>([\s\S]*?)<\/table:table>/g)) {
    const name = decode(attr(" " + t[1], "table:name") ?? "");
    push(o, `\n=== Sheet "${name}" ===`);
    push(o, `Proteksi sheet: ${attr(" " + t[1], "table:protected") === "true" ? "YA (sheet dilindungi)" : "tidak terdeteksi"}`);
    const used = new Set<string>();
    let r = 0;
    for (const row of t[2].matchAll(/<table:table-row([^>]*)>([\s\S]*?)<\/table:table-row>/g)) {
      // Baris kosong berulang (mis. sisa sheet) memajukan nomor baris; yang di luar MAX_ROWS terpotong.
      const repeat = Number(attr(row[1], "table:number-rows-repeated") ?? 1);
      r += 1;
      if (r > MAX_ROWS) break;
      let c = 0;
      const cells: string[] = [];
      for (const cell of row[2].matchAll(/<table:(?:covered-)?table-cell([^>]*?)(?:\/>|>([\s\S]*?)<\/table:(?:covered-)?table-cell>)/g)) {
        const a = cell[1];
        const span = Math.min(Number(attr(a, "table:number-columns-repeated") ?? 1), 50);
        const text = decode([...(cell[2] ?? "").matchAll(/<text:p[^>]*>([\s\S]*?)<\/text:p>/g)].map((p) => p[1].replace(/<[^>]+>/g, "")).join(" "));
        const formula = attr(a, "table:formula");
        const type = attr(a, "office:value-type");
        const val = attr(a, "office:date-value") ?? attr(a, "office:value") ?? text;
        const vname = attr(a, "table:content-validation-name");
        if (vname) used.add(`${colLetter(c)} → ${validations.get(vname) ?? vname}`);
        if (val || formula) {
          const fmt = type && type !== "string" && type !== "float" ? ` {${type}${attr(a, "office:currency") ? " " + attr(a, "office:currency") : ""}}` : "";
          cells.push(`${colLetter(c)}=${decode(val ?? "")}${formula ? ` ⟨${decode(formula).replace(/^of:/, "")}⟩` : ""}${fmt}${text && text !== val ? ` (tampil "${text}")` : ""}`);
        }
        c += span;
      }
      if (cells.length) push(o, `Baris ${r}: ${cells.join(" | ")}`);
      r += repeat - 1;
    }
    push(o, used.size ? `Validasi data (dropdown): ${[...used].join("; ")}` : "Validasi data (dropdown): tidak ada");
  }
  push(o, /table:display-filter-buttons="true"/.test(content) ? "Filter: aktif" : "Filter: tidak ada");

  const charts: string[] = [];
  for (const f of Object.keys(zip.files).filter((f) => /^Object \d+\/content\.xml$/.test(f))) {
    const x = await zip.file(f)!.async("string");
    if (!/<chart:chart/.test(x)) continue;
    const cls = x.match(/chart:class="chart:(\w+)"/)?.[1];
    const title = x.match(/<chart:title[^>]*>([\s\S]*?)<\/chart:title>/)?.[1]?.replace(/<[^>]+>/g, "").trim();
    charts.push(`- jenis ${cls ?? "?"}; judul: ${title ? `"${decode(title)}"` : "(tanpa judul)"}`);
  }
  push(o, `\n=== Grafik: ${charts.length} ===`);
  o.lines.push(...charts);
  return o.lines.join("\n").slice(0, MAX_CHARS);
}
