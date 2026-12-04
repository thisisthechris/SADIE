/**
 * Date reading for partner exports. Spreadsheets re-save dates in whatever
 * the PC's locale prefers, so the same column can arrive as 2026-09-27,
 * 27/09/2026, 9/27/26, 2026/09/27 08:00, "Sep 27, 2026" or an Excel serial.
 * Mirrors imports/parsers.py::infer_date_order / _parse_dt.
 */

export type DateOrder = "dmy" | "mdy";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Slashed/dotted numeric date whose day/month order is unknown, e.g. 9/27/26 or 03.11.2026. */
const NUMERIC_RE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})(?!\d)/;
const YEAR_FIRST_RE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/;
const DAY_MON_YEAR_RE = /^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{2}|\d{4})(?!\d)/;
const MON_DAY_YEAR_RE = /^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)/;
const EXCEL_SERIAL_RE = /^\d{5}(\.\d+)?$/;

export function ymd(y: number, mo: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

const fullYear = (y: string) => (y.length === 2 ? 2000 + +y : +y);

function monthIndex(name: string): number {
  const i = MONTHS.indexOf(name.slice(0, 3).toLowerCase());
  return i < 0 ? -1 : i + 1;
}

/** Parse a date cell to YYYY-MM-DD. ``order`` only matters for numeric dates like 03/04/26. */
export function toIsoDate(value: string, order: DateOrder = "dmy"): string | null {
  const v = (value ?? "").trim();
  if (!v) return null;
  let m = v.match(YEAR_FIRST_RE);
  if (m) return ymd(+m[1], +m[2], +m[3]);
  m = v.match(NUMERIC_RE);
  if (m) {
    const [a, b] = [+m[1], +m[2]];
    return order === "mdy" ? ymd(fullYear(m[3]), a, b) : ymd(fullYear(m[3]), b, a);
  }
  m = v.match(DAY_MON_YEAR_RE);
  if (m && monthIndex(m[2]) > 0) return ymd(fullYear(m[3]), monthIndex(m[2]), +m[1]);
  m = v.match(MON_DAY_YEAR_RE);
  if (m && monthIndex(m[1]) > 0) return ymd(+m[3], monthIndex(m[1]), +m[2]);
  if (EXCEL_SERIAL_RE.test(v)) {
    const serial = Math.floor(+v);
    // 1982–2064; anything else is more likely an ID than a date.
    if (serial < 30000 || serial > 60000) return null;
    return new Date(Date.UTC(1899, 11, 30) + serial * 86_400_000).toISOString().slice(0, 10);
  }
  return null;
}

/** True if ``value`` is a numeric date whose day/month order matters. */
export function isOrderSensitive(value: string): boolean {
  return NUMERIC_RE.test((value ?? "").trim());
}

export interface DateOrderGuess {
  order: DateOrder;
  /** False when the file has no numeric dates, so the order makes no difference. */
  relevant: boolean;
  /** True when nothing in the file settles it and UK day/month was assumed. */
  ambiguous: boolean;
  reason: "day-over-12" | "month-over-12" | "purchase-before-event" | "uk-default" | "mixed";
  /** A raw value from the file, to show how it was read. */
  example: string | null;
}

export interface DatePair {
  event: string;
  purchase?: string;
}

/**
 * Work out whether a file's numeric dates are day- or month-first.
 *  1. A first part over 12 (27/09/26) means day-first; a second part over 12 (9/27/26) means month-first.
 *  2. Otherwise, prefer the order that puts purchases on or before the event.
 *  3. Otherwise assume UK day/month and flag it as a guess.
 */
export function inferDateOrder(pairs: DatePair[]): DateOrderGuess {
  let dmyVotes = 0;
  let mdyVotes = 0;
  let example: string | null = null;
  let dmyExample: string | null = null;
  let mdyExample: string | null = null;
  for (const p of pairs) {
    for (const raw of [p.event, p.purchase]) {
      const m = (raw ?? "").trim().match(NUMERIC_RE);
      if (!m) continue;
      example ??= raw!.trim();
      if (+m[1] > 12 && +m[2] <= 12) {
        dmyVotes++;
        dmyExample ??= raw!.trim();
      } else if (+m[2] > 12 && +m[1] <= 12) {
        mdyVotes++;
        mdyExample ??= raw!.trim();
      }
    }
  }
  if (!example) return { order: "dmy", relevant: false, ambiguous: false, reason: "uk-default", example: null };
  if (dmyVotes && mdyVotes) {
    const order: DateOrder = mdyVotes > dmyVotes ? "mdy" : "dmy";
    return { order, relevant: true, ambiguous: true, reason: "mixed", example: order === "mdy" ? mdyExample : dmyExample };
  }
  if (dmyVotes) return { order: "dmy", relevant: true, ambiguous: false, reason: "day-over-12", example: dmyExample };
  if (mdyVotes) return { order: "mdy", relevant: true, ambiguous: false, reason: "month-over-12", example: mdyExample };

  const lateCount = (order: DateOrder) =>
    pairs.filter((p) => {
      const ev = toIsoDate(p.event, order);
      const pu = p.purchase ? toIsoDate(p.purchase, order) : null;
      return ev && pu && pu > ev;
    }).length;
  const [dmyLate, mdyLate] = [lateCount("dmy"), lateCount("mdy")];
  if (mdyLate < dmyLate) return { order: "mdy", relevant: true, ambiguous: false, reason: "purchase-before-event", example };
  if (dmyLate < mdyLate) return { order: "dmy", relevant: true, ambiguous: false, reason: "purchase-before-event", example };
  return { order: "dmy", relevant: true, ambiguous: true, reason: "uk-default", example };
}
