/**
 * Minimal .xlsx reader built only on browser APIs (DecompressionStream and
 * DOMParser), so partners can upload the spreadsheet they already have
 * instead of re-saving it as CSV. Reads the first worksheet and returns CSV
 * text for prepareCsv. Date cells come out as ISO (YYYY-MM-DD[ HH:MM:SS]),
 * which also sidesteps day/month ambiguity. Runs on the main thread (DOMParser
 * isn't available in workers); the file never leaves the browser.
 */
import { toCsv } from "./csv";

export class XlsxError extends Error {}

const u16 = (v: DataView, o: number) => v.getUint16(o, true);
const u32 = (v: DataView, o: number) => v.getUint32(o, true);

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Response(data.slice().buffer as ArrayBuffer).body!.pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Read the named entries out of a zip archive. */
async function unzip(bytes: ArrayBuffer, wanted: (name: string) => boolean): Promise<Map<string, string>> {
  const view = new DataView(bytes);
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= Math.max(0, bytes.byteLength - 65_557); i--) {
    if (u32(view, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new XlsxError("Not an .xlsx file");
  const entries = u16(view, eocd + 10);
  let p = u32(view, eocd + 16);
  const out = new Map<string, string>();
  const decoder = new TextDecoder();
  for (let n = 0; n < entries; n++) {
    if (u32(view, p) !== 0x02014b50) throw new XlsxError("Damaged .xlsx file");
    const method = u16(view, p + 10);
    const size = u32(view, p + 20);
    const nameLen = u16(view, p + 28);
    const local = u32(view, p + 42);
    const name = decoder.decode(new Uint8Array(bytes, p + 46, nameLen));
    p += 46 + nameLen + u16(view, p + 30) + u16(view, p + 32);
    if (!wanted(name)) continue;
    const start = local + 30 + u16(view, local + 26) + u16(view, local + 28);
    const raw = new Uint8Array(bytes, start, size);
    if (method !== 0 && method !== 8) throw new XlsxError("Unsupported .xlsx compression");
    out.set(name, decoder.decode(method === 8 ? await inflateRaw(raw) : raw));
  }
  return out;
}

const xml = (text: string | undefined) => (text ? new DOMParser().parseFromString(text, "application/xml") : null);
const all = (node: Document | Element | null, tag: string) =>
  node ? Array.from(node.getElementsByTagNameNS("*", tag)) : [];

// Built-in number formats that are dates or times.
const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57]);

function dateStyleIndexes(styles: Document | null): Set<number> {
  const custom = new Map<number, string>();
  for (const f of all(styles, "numFmt")) custom.set(Number(f.getAttribute("numFmtId")), f.getAttribute("formatCode") ?? "");
  const isDate = (id: number) => {
    if (DATE_FORMAT_IDS.has(id)) return true;
    const code = custom.get(id);
    return code !== undefined && /[dmyhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ""));
  };
  const cellXfs = all(styles, "cellXfs")[0];
  const out = new Set<number>();
  all(cellXfs ?? null, "xf").forEach((xf, i) => {
    if (isDate(Number(xf.getAttribute("numFmtId") ?? 0))) out.add(i);
  });
  return out;
}

/** Excel serial (days since 1899-12-30) → "YYYY-MM-DD" or "YYYY-MM-DD HH:MM:SS". */
export function serialToIso(serial: number): string {
  const ms = Math.round(serial * 86_400_000);
  const iso = new Date(Date.UTC(1899, 11, 30) + ms).toISOString();
  return ms % 86_400_000 === 0 ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, "")) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export async function xlsxToCsv(bytes: ArrayBuffer): Promise<string> {
  const files = await unzip(bytes, (n) => (n.startsWith("xl/") && n.endsWith(".xml")) || n.endsWith(".rels"));
  const workbook = xml(files.get("xl/workbook.xml"));
  if (!workbook) throw new XlsxError("Not an .xlsx file");

  const relId = all(workbook, "sheet")[0]?.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id");
  const rel = all(xml(files.get("xl/_rels/workbook.xml.rels")), "Relationship").find((r) => r.getAttribute("Id") === relId);
  const target = rel?.getAttribute("Target")?.replace(/^\/?(xl\/)?/, "") ?? "worksheets/sheet1.xml";
  const sheet = xml(files.get(`xl/${target}`));
  if (!sheet) throw new XlsxError("The spreadsheet has no worksheet");

  const shared = all(xml(files.get("xl/sharedStrings.xml")), "si").map((si) =>
    all(si, "t").map((t) => t.textContent ?? "").join(""),
  );
  const dateStyles = dateStyleIndexes(xml(files.get("xl/styles.xml")));

  const rows: string[][] = [];
  all(sheet, "row").forEach((rowEl, i) => {
    const r = Number(rowEl.getAttribute("r") ?? i + 1) - 1;
    const row: string[] = [];
    all(rowEl, "c").forEach((c, j) => {
      const ref = c.getAttribute("r");
      const col = ref ? columnIndex(ref) : j;
      const type = c.getAttribute("t");
      const v = all(c, "v")[0]?.textContent ?? "";
      let value: string;
      if (type === "s") value = shared[Number(v)] ?? "";
      else if (type === "inlineStr") value = all(c, "t").map((t) => t.textContent ?? "").join("");
      else if (type === "b") value = v === "1" ? "TRUE" : "FALSE";
      else if (type === "str" || type === "e" || v === "") value = v;
      else if (dateStyles.has(Number(c.getAttribute("s") ?? -1))) value = serialToIso(Number(v));
      else value = Number.isFinite(Number(v)) ? String(Number(v)) : v;
      while (row.length < col) row.push("");
      row[col] = value;
    });
    while (rows.length < r) rows.push([]);
    rows[r] = row;
  });
  while (rows.length && rows[rows.length - 1].every((c) => !c)) rows.pop();
  const width = Math.max(0, ...rows.map((r) => r.length));
  return toCsv(rows.filter((r) => r.some(Boolean)).map((r) => [...r, ...Array(width - r.length).fill("")]));
}

export const isXlsx = (file: File) =>
  /\.xlsx$/i.test(file.name) || file.type === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * Decode CSV bytes. Excel's plain "CSV" save uses Windows-1252, which turns
 * "£" into a replacement character under UTF-8, so fall back when that happens.
 */
export function decodeText(bytes: ArrayBuffer): string {
  const utf8 = new TextDecoder().decode(bytes);
  return utf8.includes("\ufffd") ? new TextDecoder("windows-1252").decode(bytes) : utf8;
}
