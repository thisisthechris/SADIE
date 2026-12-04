/**
 * Recognised partner CSV formats, ported from imports/parsers.py.
 *
 * Each mapper reads only the columns it needs and returns a ``ParsedRow`` that
 * still holds the email (needed for hashing in the browser). ``toUploadRow``
 * then builds the payload from an explicit allowlist, so names, emails,
 * booking references, notes and full postcodes can never be serialised.
 */
import { toIsoDate, type DateOrder } from "./dates";
import { hasSplitInward, postcodeSector } from "./postcode";

export { toIsoDate };

export interface ParsedRow {
  email: string;
  postcode: string;
  eventTitle: string;
  eventDate: string; // YYYY-MM-DD
  purchaseDate: string | null;
  ticketQuantity: number;
  attendedCount: number;
  ticketPrice: number | null;
  venueName: string | null;
  hasTicketData: boolean;
}

/** The only fields sent to the server for each booking. */
export interface UploadRow {
  client_hash: string;
  postcode_sector: string;
  event_title: string;
  event_date: string;
  purchase_date: string | null;
  ticket_quantity: number;
  attended_count: number;
  ticket_price: string | null;
  venue_name: string | null;
  has_ticket_data: boolean;
}

export type SkipReason = "missing email" | "missing or invalid postcode" | "missing or invalid date" | "missing event";

/** Things a mapper fixed or couldn't interpret, reported back as "we tidied up your file". */
export type NoteKind = "postcode-spacing" | "status-synonym" | "status-unknown";

export interface MapContext {
  dateOrder: DateOrder;
  note: (kind: NoteKind, example?: string) => void;
}

export interface CsvFormat {
  id: string;
  label: string;
  header: string[];
  /** Columns holding personal data, shown as "stays on your device". */
  personalColumns: string[];
  /** Columns the mapper reads (postcodes only as a sector; emails only as a hash). */
  usedColumns: string[];
  /** Date columns, used to work out whether the file's dates are day- or month-first. */
  dateColumns: { event: string; purchase?: string };
  map: (r: Record<string, string>, ctx: MapContext) => ParsedRow | SkipReason;
}

// ── value helpers (mirror _to_int / _to_price / _attendance_kind) ──────────────────

function toInt(value: string, fallback: number): number {
  const n = parseFloat((value ?? "").trim());
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function toPrice(value: string): number | null {
  const n = parseFloat((value ?? "").trim().replace(/[£,]/g, ""));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

const text = (v: string | undefined) => (v ?? "").trim();

const ATTENDED = new Set(["attended", "checkedin", "present", "yes", "y", "attendedinfull"]);
const PARTIAL = new Set(["partial", "partiallyattended", "partlyattended"]);
const NO_SHOW = new Set(["noshow", "no", "n", "absent", "didnotattend", "dna", "notattended", "cancelled", "canceled", "refunded"]);

// Booking states that say nothing about attendance: counted as booked but not attended.
const BOOKED = new Set(["confirmed", "booked", "registered", "reserved", "pending", "interested", "waitlisted", "waitlist"]);

/** Read an attendance status loosely: "Checked in", "no-show", "ATTENDED" etc. */
export function attendanceKind(raw: string, ctx: MapContext): "attended" | "partial" | "none" {
  const value = text(raw);
  const key = value.toLowerCase().replace(/[\s_-]+/g, "");
  if (ATTENDED.has(key) || PARTIAL.has(key)) {
    if (value !== "Attended" && value !== "Partial") ctx.note("status-synonym", value);
    return ATTENDED.has(key) ? "attended" : "partial";
  }
  if (!NO_SHOW.has(key) && !BOOKED.has(key)) ctx.note("status-unknown", value || "(blank)");
  return "none";
}

function base(
  r: Record<string, string>,
  ctx: MapContext,
  cols: { email: string; postcode: string; event: string; date: string },
): Pick<ParsedRow, "email" | "postcode" | "eventTitle" | "eventDate"> | SkipReason {
  const email = text(r[cols.email]);
  const postcode = text(r[cols.postcode]);
  const eventTitle = text(r[cols.event]);
  const eventDate = toIsoDate(r[cols.date], ctx.dateOrder);
  if (!email) return "missing email";
  if (!postcodeSector(postcode)) return "missing or invalid postcode";
  if (!eventDate) return "missing or invalid date";
  if (!eventTitle) return "missing event";
  if (hasSplitInward(postcode)) ctx.note("postcode-spacing");
  return { email, postcode, eventTitle, eventDate };
}

// ── formats ──────────────────────────────────────────────────────────────────

export const FORMATS: CsvFormat[] = [
  {
    id: "eventbrite",
    label: "Eventbrite",
    header: ["Order_ID", "Event_Name", "Event_Date", "First_Name", "Last_Name", "Email", "Postcode", "Ticket_Type", "Quantity", "Ticket_Price", "Purchase_Date", "Attendance_Status"],
    personalColumns: ["Order_ID", "First_Name", "Last_Name", "Email", "Postcode"],
    usedColumns: ["Event_Name",  "Event_Date",  "Postcode",  "Quantity",  "Ticket_Price",  "Purchase_Date",  "Attendance_Status"],
    dateColumns: { event: "Event_Date", purchase: "Purchase_Date" },
    map: (r, ctx) => {
      const b = base(r, ctx, { email: "Email", postcode: "Postcode", event: "Event_Name", date: "Event_Date" });
      if (typeof b === "string") return b;
      const qty = toInt(r.Quantity, 1);
      const status = attendanceKind(r.Attendance_Status, ctx);
      return {
        ...b,
        purchaseDate: toIsoDate(r.Purchase_Date, ctx.dateOrder),
        ticketQuantity: qty,
        attendedCount: status === "none" ? 0 : qty,
        ticketPrice: toPrice(r.Ticket_Price),
        venueName: null,
        hasTicketData: true,
      };
    },
  },
  {
    id: "digitickets",
    label: "Digitickets",
    header: ["Booking_Reference", "Booking_Date", "Visit", "Email", "Postcode", "Ticket_Type", "Quantity", "Order_Value", "Donation", "Gift_Aid", "Promo_Code"],
    personalColumns: ["Booking_Reference", "Email", "Postcode", "Gift_Aid"],
    usedColumns: ["Visit",  "Booking_Date",  "Postcode",  "Quantity",  "Order_Value"],
    dateColumns: { event: "Booking_Date" },
    map: (r, ctx) => {
      const b = base(r, ctx, { email: "Email", postcode: "Postcode", event: "Visit", date: "Booking_Date" });
      if (typeof b === "string") return b;
      const qty = toInt(r.Quantity, 1);
      const orderValue = toPrice(r.Order_Value);
      return {
        ...b,
        purchaseDate: b.eventDate,
        ticketQuantity: qty,
        attendedCount: qty,
        ticketPrice: orderValue !== null && qty > 0 ? Math.round((orderValue / qty) * 100) / 100 : null,
        venueName: null,
        hasTicketData: true,
      };
    },
  },
  {
    id: "monday",
    label: "Monday.com CRM",
    header: ["Item", "Contact_Name", "Email", "Postcode", "Event", "Event_Date", "Status", "Comments"],
    personalColumns: ["Item", "Contact_Name", "Email", "Postcode", "Comments"],
    usedColumns: ["Event",  "Event_Date",  "Postcode",  "Status"],
    dateColumns: { event: "Event_Date" },
    map: (r, ctx) => {
      const b = base(r, ctx, { email: "Email", postcode: "Postcode", event: "Event", date: "Event_Date" });
      if (typeof b === "string") return b;
      return {
        ...b,
        purchaseDate: b.eventDate,
        ticketQuantity: 1,
        attendedCount: attendanceKind(r.Status, ctx) === "none" ? 0 : 1,
        ticketPrice: null,
        venueName: null,
        hasTicketData: false,
      };
    },
  },
  {
    id: "theatre",
    label: "Theatre Box Office",
    header: ["Booking_ID", "Customer_Email", "Customer_Postcode", "Customer_Name", "Performance", "Performance_Date", "Venue", "Tickets", "Seat_Category", "Booking_Channel", "Membership_Status", "Attendance"],
    personalColumns: ["Booking_ID", "Customer_Email", "Customer_Postcode", "Customer_Name", "Membership_Status"],
    usedColumns: ["Performance",  "Performance_Date",  "Customer_Postcode",  "Venue",  "Tickets",  "Attendance"],
    dateColumns: { event: "Performance_Date" },
    map: (r, ctx) => {
      const b = base(r, ctx, { email: "Customer_Email", postcode: "Customer_Postcode", event: "Performance", date: "Performance_Date" });
      if (typeof b === "string") return b;
      const tickets = toInt(r.Tickets, 1);
      return {
        ...b,
        purchaseDate: b.eventDate,
        ticketQuantity: tickets,
        attendedCount: text(r.Attendance) ? toInt(r.Attendance, tickets) : tickets,
        ticketPrice: null,
        venueName: text(r.Venue) || null,
        hasTicketData: true,
      };
    },
  },
  {
    id: "museum-attendance",
    label: "Museum Attendance Register",
    header: ["Booking_Reference", "Event", "Date", "Name", "Email", "Postcode", "Tickets_Booked", "Attended", "Notes"],
    personalColumns: ["Booking_Reference", "Name", "Email", "Postcode", "Notes"],
    usedColumns: ["Event",  "Date",  "Postcode",  "Tickets_Booked",  "Attended"],
    dateColumns: { event: "Date" },
    map: (r, ctx) => {
      const b = base(r, ctx, { email: "Email", postcode: "Postcode", event: "Event", date: "Date" });
      if (typeof b === "string") return b;
      const tickets = toInt(r.Tickets_Booked, 1);
      return {
        ...b,
        purchaseDate: b.eventDate,
        ticketQuantity: tickets,
        attendedCount: toInt(r.Attended, tickets),
        ticketPrice: null,
        venueName: null,
        hasTicketData: true,
      };
    },
  },
  {
    id: "museum-booking",
    label: "Museum Booking Export",
    header: ["Booking_Reference", "Session", "Visit_Date", "Email", "Postcode", "Adults", "Children", "Total_Attendees", "Booking_Date"],
    personalColumns: ["Booking_Reference", "Email", "Postcode"],
    usedColumns: ["Session",  "Visit_Date",  "Postcode",  "Total_Attendees",  "Booking_Date"],
    dateColumns: { event: "Visit_Date", purchase: "Booking_Date" },
    map: (r, ctx) => {
      const b = base(r, ctx, { email: "Email", postcode: "Postcode", event: "Session", date: "Visit_Date" });
      if (typeof b === "string") return b;
      const total = toInt(r.Total_Attendees, 1);
      return {
        ...b,
        purchaseDate: toIsoDate(r.Booking_Date, ctx.dateOrder) ?? b.eventDate,
        ticketQuantity: total,
        attendedCount: total,
        ticketPrice: null,
        venueName: null,
        hasTicketData: true,
      };
    },
  },
];

/** "Event Date", "event-date" and "EVENT_DATE " all become "event_date". */
export function normaliseHeader(h: string): string {
  return h.replace(/^\ufeff/, "").trim().toLowerCase().replace(/[\s\-_]+/g, "_");
}

/**
 * Find the format whose columns are all present, ignoring case, spacing,
 * column order and extra columns (like the server's match_header). When
 * several match, the one using the most columns wins.
 */
export function detectFormat(header: string[]): CsvFormat | null {
  const present = new Set(header.map(normaliseHeader));
  const matches = FORMATS.filter((f) => f.header.every((c) => present.has(normaliseHeader(c))));
  return matches.sort((a, b) => b.header.length - a.header.length)[0] ?? null;
}

/** Map each file column to the format's spelling of it (unmatched columns keep their own name). */
export function canonicalHeader(header: string[], format: CsvFormat): string[] {
  const canon = new Map(format.header.map((c) => [normaliseHeader(c), c]));
  const seen = new Set<string>();
  return header.map((h) => {
    const c = canon.get(normaliseHeader(h));
    if (!c || seen.has(c)) return h.trim();
    seen.add(c);
    return c;
  });
}

/** Build the upload payload from an explicit allowlist — nothing else is copied. */
export function toUploadRow(row: ParsedRow, clientHash: string): UploadRow {
  return {
    client_hash: clientHash,
    postcode_sector: postcodeSector(row.postcode),
    event_title: row.eventTitle,
    event_date: row.eventDate,
    purchase_date: row.purchaseDate,
    ticket_quantity: row.ticketQuantity,
    attended_count: row.attendedCount,
    ticket_price: row.ticketPrice === null ? null : row.ticketPrice.toFixed(2),
    venue_name: row.venueName,
    has_ticket_data: row.hasTicketData,
  };
}
