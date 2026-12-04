/**
 * Turns a CSV file's text into the PII-free payload. Pure and DOM-free so it
 * can run in a Web Worker (see prepare.worker.ts) and in unit tests.
 */
import { parseCsv, toRecords } from "./csv";
import { inferDateOrder, toIsoDate, type DateOrder, type DateOrderGuess } from "./dates";
import {
  canonicalHeader,
  detectFormat,
  toUploadRow,
  type CsvFormat,
  type NoteKind,
  type SkipReason,
  type UploadRow,
} from "./formats";
import { clientHash, sha256Hex } from "./hash";

/** Fixes applied automatically. */
export type CorrectionKind = "headers" | "postcode-spacing" | "status-synonym";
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

export interface PrepareOptions {
  dateOrder?: DateOrder;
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

export async function prepareCsv(text: string, onProgress?: ProgressFn, opts: PrepareOptions = {}): Promise<PrepareResult> {
  const { header: rawHeader, records: rawRecords } = toRecords(parseCsv(text));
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

  const rows: UploadRow[] = [];
  const skipped: Partial<Record<SkipReason, number>> = {};
  const skipExamples: Partial<Record<SkipReason, string[]>> = {};
  const hashCache = new Map<string, string>();
  const hashExamples: Prepared["hashExamples"] = [];
  let dateFrom: string | null = null;
  let dateTo: string | null = null;
  let attendees = 0;
  const ctx = {
    dateOrder: order,
    note: (kind: NoteKind, example?: string) =>
      kind === "status-unknown" ? warnings.add(kind, example) : corrections.add(kind, example),
  };

  for (let i = 0; i < records.length; i++) {
    const parsed = format.map(records[i], ctx);
    if (typeof parsed === "string") {
      skipped[parsed] = (skipped[parsed] ?? 0) + 1;
      if (parsed === "missing or invalid date") {
        const ex = (skipExamples[parsed] ??= []);
        const raw = (records[i][eventCol] ?? "").trim() || "(blank)";
        if (ex.length < MAX_EXAMPLES && !ex.includes(raw)) ex.push(raw);
      }
    } else {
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
    }
    if (onProgress && (i % 250 === 0 || i === records.length - 1)) onProgress(i + 1, records.length);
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
    },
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
