/**
 * Turns a CSV file's text into the PII-free payload. Pure and DOM-free so it
 * can run in a Web Worker (see prepare.worker.ts) and in unit tests.
 */
import { parseCsv, toCsv, toRecords } from "./csv";
import { inferDateOrder, toIsoDate, type DateOrder, type DateOrderGuess } from "./dates";
import {
  canonicalHeader,
  detectFormat,
  toUploadRow,
  type CsvFormat,
  type NoteKind,
  type ParsedRow,
  type SkipReason,
  type UploadRow,
} from "./formats";
import { clientHash, sha256Hex } from "./hash";

/** Fixes applied automatically. */
export type CorrectionKind = "headers" | "postcode-spacing" | "status-synonym" | "event-names";
/** Things that look odd but don't stop the upload. */
export type WarningKind = "status-unknown" | "purchase-after-event" | "far-dates";

export interface Finding<K extends string> {
  kind: K;
  count: number;
  /** A few example values; dates, column names or statuses only, never personal data. */
  examples: string[];
}

export interface DateOrderInfo extends DateOrderGuess {
  /** True when the user picked the order rather than us inferring it. */
  overridden: boolean;
  /** ``example`` read with the chosen order, as YYYY-MM-DD. */
  exampleIso: string | null;
}

/** Two event names in one file that look like typos of each other. */
export interface TitleSuggestion {
  from: string;
  to: string;
  fromCount: number;
  toCount: number;
}

export interface PrepareOptions {
  dateOrder?: DateOrder;
  /** Event names the user chose to merge: from → to. */
  titleMerges?: Record<string, string>;
  /** YYYY-MM-DD; defaults to today. Used for the "far from today" warning. */
  today?: string;
}

const MAX_EXAMPLES = 3;
const FAR_DAYS = 730;

export interface Prepared {
  format: { id: string; label: string; personalColumns: string[]; usedColumns: string[] };
  header: string[];
  rows: UploadRow[];
  skipped: Partial<Record<SkipReason, number>>;
  /** Example bad values per skip reason (dates only; never emails or postcodes). */
  skipExamples: Partial<Record<SkipReason, string[]>>;
  skippedCount: number;
  dateOrder: DateOrderInfo;
  corrections: Finding<CorrectionKind>[];
  warnings: Finding<WarningKind>[];
  totalRows: number;
  dateFrom: string | null;
  dateTo: string | null;
  attendees: number;
  /** Two example emails and their hashes for the "scramble" animation; never uploaded. */
  hashExamples: { masked: string; hash: string }[];
  titleSuggestions: TitleSuggestion[];
  titleMerges: Record<string, string>;
  /**
   * The skipped rows exactly as they were in the file, plus a Why_Skipped
   * column, for the user to download and fix. Holds personal data, so it is
   * only ever turned into a local download, never sent anywhere.
   */
  skippedFile: string | null;
}

export type PrepareResult = { ok: true; prepared: Prepared } | { ok: false; header: string[] };

export type ProgressFn = (done: number, total: number) => void;

/** "jane.doe@example.com" → "j•••@e•••.com", for on-screen examples only. */
export function maskEmail(email: string): string {
  const [user, domain = ""] = email.trim().split("@");
  const [host, ...rest] = domain.split(".");
  return `${user.slice(0, 1)}•••@${host.slice(0, 1)}•••${rest.length ? "." + rest.join(".") : ""}`;
}

class Tally<K extends string> {
  private items = new Map<K, Finding<K>>();
  add(kind: K, example?: string) {
    const f = this.items.get(kind) ?? { kind, count: 0, examples: [] };
    f.count++;
    if (example !== undefined && f.examples.length < MAX_EXAMPLES && !f.examples.includes(example)) f.examples.push(example);
    this.items.set(kind, f);
  }
  list(): Finding<K>[] {
    return [...this.items.values()];
  }
}

const daysBetween = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

const tidyTitle = (t: string) => t.trim().replace(/\s+/g, " ");
const looseKey = (t: string) => tidyTitle(t).toLowerCase();
const lettersOnly = (t: string) => t.toLowerCase().replace(/[^a-z0-9]/g, "");

function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** Pairs of names that look like the same event typed differently ("Artist Talk" / "Artist Tallk"). */
export function suggestTitleMerges(counts: Map<string, number>): TitleSuggestion[] {
  const titles = [...counts.keys()].slice(0, 300);
  const out: TitleSuggestion[] = [];
  const used = new Set<string>();
  for (let i = 0; i < titles.length; i++) {
    for (let j = i + 1; j < titles.length; j++) {
      const [a, b] = [titles[i], titles[j]];
      if (used.has(a) || used.has(b)) continue;
      const [la, lb] = [lettersOnly(a), lettersOnly(b)];
      // "Workshop 1" and "Workshop 2" are different events, not typos.
      if (la.replace(/\d/g, "") === lb.replace(/\d/g, "") && la !== lb) continue;
      const longest = Math.max(la.length, lb.length);
      const similar = la === lb || (longest >= 6 && editDistance(la, lb, 2) <= Math.min(2, Math.floor(longest * 0.2)));
      if (!similar) continue;
      const [from, to] = (counts.get(a) ?? 0) > (counts.get(b) ?? 0) ? [b, a] : [a, b];
      out.push({ from, to, fromCount: counts.get(from) ?? 0, toCount: counts.get(to) ?? 0 });
      used.add(from);
    }
  }
  return out;
}

export async function prepareCsv(text: string, onProgress?: ProgressFn, opts: PrepareOptions = {}): Promise<PrepareResult> {
  const table = parseCsv(text);
  const { header: rawHeader, records: rawRecords } = toRecords(table);
  const format: CsvFormat | null = detectFormat(rawHeader);
  if (!format) return { ok: false, header: rawHeader };

  const corrections = new Tally<CorrectionKind>();
  const warnings = new Tally<WarningKind>();

  const header = canonicalHeader(rawHeader, format);
  rawHeader.forEach((h, i) => {
    if (format.header.includes(header[i]) && h !== header[i]) corrections.add("headers", `${h} → ${header[i]}`);
  });
  const records = rawRecords.map((r) => Object.fromEntries(rawHeader.map((h, i) => [header[i], r[h] ?? ""])));

  const { event: eventCol, purchase: purchaseCol } = format.dateColumns;
  const guess = inferDateOrder(records.map((r) => ({ event: r[eventCol], purchase: purchaseCol ? r[purchaseCol] : undefined })));
  const order = opts.dateOrder ?? guess.order;
  const dateOrder: DateOrderInfo = {
    ...guess,
    order,
    overridden: Boolean(opts.dateOrder && opts.dateOrder !== guess.order),
    exampleIso: guess.example ? toIsoDate(guess.example, order) : null,
  };
  const today = opts.today ?? new Date().toISOString().slice(0, 10);

  const skipped: Partial<Record<SkipReason, number>> = {};
  const skipExamples: Partial<Record<SkipReason, string[]>> = {};
  const skippedRows: string[][] = [];
  const ctx = {
    dateOrder: order,
    note: (kind: NoteKind, example?: string) =>
      kind === "status-unknown" ? warnings.add(kind, example) : corrections.add(kind, example),
  };

  // Pass 1: map every row.
  const parsedRows: ParsedRow[] = [];
  for (let i = 0; i < records.length; i++) {
    const parsed = format.map(records[i], ctx);
    if (typeof parsed === "string") {
      skipped[parsed] = (skipped[parsed] ?? 0) + 1;
      skippedRows.push([parsed, ...(table[i + 1] ?? [])]);
      if (parsed === "missing or invalid date") {
        const ex = (skipExamples[parsed] ??= []);
        const raw = (records[i][eventCol] ?? "").trim() || "(blank)";
        if (ex.length < MAX_EXAMPLES && !ex.includes(raw)) ex.push(raw);
      }
    } else {
      parsedRows.push(parsed);
    }
  }

  // Same event typed with different capitals or spacing: use the most common spelling.
  const spellings = new Map<string, Map<string, number>>();
  for (const r of parsedRows) {
    const k = looseKey(r.eventTitle);
    const m = spellings.get(k) ?? new Map<string, number>();
    m.set(tidyTitle(r.eventTitle), (m.get(tidyTitle(r.eventTitle)) ?? 0) + 1);
    spellings.set(k, m);
  }
  const canonicalTitle = new Map(
    [...spellings].map(([k, m]) => [k, [...m].reduce((best, cur) => (cur[1] > best[1] ? cur : best))[0]]),
  );
  for (const r of parsedRows) {
    const canon = canonicalTitle.get(looseKey(r.eventTitle))!;
    if (r.eventTitle !== canon) corrections.add("event-names", `“${r.eventTitle}” → “${canon}”`);
    r.eventTitle = canon;
  }

  const titleMerges = Object.fromEntries(
    Object.entries(opts.titleMerges ?? {}).filter(([from, to]) => from !== to && [...canonicalTitle.values()].includes(from)),
  );
  const counts = new Map<string, number>();
  for (const r of parsedRows) {
    r.eventTitle = titleMerges[r.eventTitle] ?? r.eventTitle;
    counts.set(r.eventTitle, (counts.get(r.eventTitle) ?? 0) + 1);
  }

  // Pass 2: hash and build the upload payload.
  const rows: UploadRow[] = [];
  const hashCache = new Map<string, string>();
  const hashExamples: Prepared["hashExamples"] = [];
  let dateFrom: string | null = null;
  let dateTo: string | null = null;
  let attendees = 0;
  for (let i = 0; i < parsedRows.length; i++) {
    const parsed = parsedRows[i];
    const key = parsed.email.trim().toLowerCase();
    let h = hashCache.get(key);
    if (!h) {
      h = await clientHash(parsed.email);
      hashCache.set(key, h);
      if (hashExamples.length < 2) hashExamples.push({ masked: maskEmail(parsed.email), hash: h });
    }
    rows.push(toUploadRow(parsed, h));
    attendees += parsed.attendedCount;
    if (!dateFrom || parsed.eventDate < dateFrom) dateFrom = parsed.eventDate;
    if (!dateTo || parsed.eventDate > dateTo) dateTo = parsed.eventDate;
    if (parsed.purchaseDate && parsed.purchaseDate > parsed.eventDate) {
      warnings.add("purchase-after-event", `${parsed.purchaseDate} for ${parsed.eventDate}`);
    }
    if (daysBetween(parsed.eventDate, today) > FAR_DAYS) warnings.add("far-dates", parsed.eventDate);
    if (onProgress && (i % 250 === 0 || i === parsedRows.length - 1)) onProgress(i + 1, parsedRows.length);
  }

  return {
    ok: true,
    prepared: {
      format: {
        id: format.id,
        label: format.label,
        personalColumns: format.personalColumns,
        usedColumns: format.usedColumns,
      },
      header,
      rows,
      skipped,
      skipExamples,
      skippedCount: records.length - rows.length,
      totalRows: records.length,
      dateFrom,
      dateTo,
      attendees,
      hashExamples,
      dateOrder,
      corrections: corrections.list(),
      warnings: warnings.list(),
      titleSuggestions: suggestTitleMerges(counts),
      titleMerges,
      skippedFile: skippedRows.length ? toCsv([["Why_Skipped", ...(table[0] ?? [])], ...skippedRows]) : null,
    },
  };
}

/**
 * Counts-only record of what the importer had to fix, stored with the upload
 * so staff can see which exports cause trouble. Never includes values.
 */
export function cleanupSummary(p: Prepared) {
  const tally = <K extends string>(fs: Finding<K>[]) => Object.fromEntries(fs.map((f) => [f.kind, f.count]));
  return {
    date_order: p.dateOrder.relevant ? p.dateOrder.order : null,
    date_order_reason: p.dateOrder.relevant ? (p.dateOrder.overridden ? "chosen" : p.dateOrder.reason) : null,
    corrections: tally(p.corrections),
    warnings: tally(p.warnings),
    skipped: { ...p.skipped },
    title_merges: Object.keys(p.titleMerges).length,
  };
}

export function fileFingerprint(bytes: ArrayBuffer): Promise<string> {
  return sha256Hex(bytes);
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
