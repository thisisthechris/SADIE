import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseCsv } from "./csv";
import { inferDateOrder } from "./dates";
import { FORMATS, detectFormat, toIsoDate } from "./formats";
import { clientHash } from "./hash";
import { postcodeSector } from "./postcode";
import { chunk, maskEmail, prepareCsv, suggestTitleMerges } from "./prepare";
import { decodeText, xlsxToCsv } from "./xlsx";

// Shared with imports/tests_hashing.py — change both together.
const CLIENT_VECTOR = "19c168e17a9846400f8072d2841c3a3e36d7b2592e5179a5671a52f93ffc1bf2";

const csv = (header: string[], ...rows: string[][]) =>
  [header, ...rows].map((r) => r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",")).join("\r\n");

const fmt = (id: string) => FORMATS.find((f) => f.id === id)!.header;

describe("clientHash", () => {
  it("matches the server's client_hash for the shared vector", async () => {
    expect(await clientHash("  Jane.Doe@Example.com ")).toBe(CLIENT_VECTOR);
  });
});

describe("parseCsv", () => {
  it("handles BOM, quotes, embedded commas/newlines and CRLF", () => {
    expect(parseCsv('\ufeffa,b\r\n"x, y","say ""hi""\nthere"\r\n\r\n')).toEqual([
      ["a", "b"],
      ["x, y", 'say "hi"\nthere'],
    ]);
  });
});

describe("postcodeSector", () => {
  it("reduces full and messy postcodes to a sector", () => {
    expect(postcodeSector("pl4 5ab")).toBe("PL4 5");
    expect(postcodeSector("PL45AB")).toBe("PL4 5");
    expect(postcodeSector("PL4 5 HN")).toBe("PL4 5");
    expect(postcodeSector("PL4")).toBe("");
    expect(postcodeSector("not a postcode")).toBe("");
  });
});

describe("toIsoDate", () => {
  it("reads ISO, UK day-first and long dates, rejecting nonsense", () => {
    expect(toIsoDate("2026-01-31")).toBe("2026-01-31");
    expect(toIsoDate("2025-11-29 10:00:00.000003")).toBe("2025-11-29");
    expect(toIsoDate("03/11/2026")).toBe("2026-11-03");
    expect(toIsoDate("3 Nov 2026")).toBe("2026-11-03");
    expect(toIsoDate("31/02/2026")).toBeNull();
    expect(toIsoDate("")).toBeNull();
  });

  it("reads spreadsheet re-saves: year-first slashes, US order, month names and Excel serials", () => {
    expect(toIsoDate("2026/08/10 08:00:00")).toBe("2026-08-10");
    expect(toIsoDate("9/27/26", "mdy")).toBe("2026-09-27");
    expect(toIsoDate("9/27/26")).toBeNull();
    expect(toIsoDate("Sep 27, 2026")).toBe("2026-09-27");
    expect(toIsoDate("27-Sep-26")).toBe("2026-09-27");
    expect(toIsoDate("46292")).toBe("2026-09-27");
    expect(toIsoDate("123")).toBeNull();
  });
});

describe("inferDateOrder", () => {
  it("uses a part over 12 as proof of the order", () => {
    expect(inferDateOrder([{ event: "9/27/26" }, { event: "1/2/26" }])).toMatchObject({ order: "mdy", ambiguous: false });
    expect(inferDateOrder([{ event: "27/9/26" }])).toMatchObject({ order: "dmy", ambiguous: false });
  });

  it("breaks ties by keeping purchases before the event", () => {
    const guess = inferDateOrder([{ event: "11/6/26", purchase: "2026/10/08 09:00:00" }]);
    expect(guess).toMatchObject({ order: "mdy", ambiguous: false, reason: "purchase-before-event" });
  });

  it("falls back to UK order and flags the guess, or says it doesn't matter", () => {
    expect(inferDateOrder([{ event: "03/04/26" }])).toMatchObject({ order: "dmy", ambiguous: true, relevant: true });
    expect(inferDateOrder([{ event: "2026-04-03" }])).toMatchObject({ relevant: false });
  });
});

describe("detectFormat", () => {
  it("recognises all six partner exports and nothing else", () => {
    for (const f of FORMATS) expect(detectFormat(f.header)?.id).toBe(f.id);
    expect(detectFormat(["Email", "Postcode"])).toBeNull();
  });

  it("ignores case, spacing, column order and extra columns", () => {
    const messy = [...fmt("eventbrite")].reverse().map((h) => h.toLowerCase().replace(/_/g, " "));
    expect(detectFormat([...messy, "Notes"])?.id).toBe("eventbrite");
    expect(detectFormat(fmt("eventbrite").slice(1))).toBeNull();
  });

  it("only lists real header columns as used or personal", () => {
    for (const f of FORMATS) {
      for (const c of [...f.usedColumns, ...f.personalColumns]) expect(f.header, `${f.id}: ${c}`).toContain(c);
    }
  });
});

describe("prepareCsv", () => {
  const eventbrite = csv(
    fmt("eventbrite"),
    ["EVB-1", "Gig", "2026-01-31", "Jane", "Doe", "jane.doe@example.com", "PL4 5 HN", "GA", "2", "2.85", "2025-11-29 10:00", "Attended"],
    ["EVB-2", "Gig", "2026-02-02", "Bob", "Smith", "bob@example.com", "PL1 2AB", "GA", "1", "0", "2025-12-01", "No Show"],
    ["EVB-3", "Gig", "2026-02-02", "No", "Email", "", "PL1 2AB", "GA", "1", "0", "2025-12-01", "Attended"],
    ["EVB-4", "Gig", "2026-02-02", "Bad", "Code", "x@example.com", "nowhere", "GA", "1", "0", "2025-12-01", "Attended"],
  );

  it("maps rows, counts skips and summarises the file", async () => {
    const result = await prepareCsv(eventbrite);
    if (!result.ok) throw new Error("not recognised");
    const p = result.prepared;
    expect(p.format.label).toBe("Eventbrite");
    expect(p.rows).toHaveLength(2);
    expect(p.skipped).toEqual({ "missing email": 1, "missing or invalid postcode": 1 });
    expect([p.dateFrom, p.dateTo, p.attendees]).toEqual(["2026-01-31", "2026-02-02", 2]);
    expect(p.rows[0]).toEqual({
      client_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      postcode_sector: "PL4 5",
      event_title: "Gig",
      event_date: "2026-01-31",
      purchase_date: "2025-11-29",
      ticket_quantity: 2,
      attended_count: 2,
      ticket_price: "2.85",
      venue_name: null,
      has_ticket_data: true,
    });
    expect(p.rows[1].attended_count).toBe(0);
  });

  it("never puts names, emails, booking refs or full postcodes in the payload", async () => {
    const result = await prepareCsv(eventbrite);
    if (!result.ok) throw new Error("not recognised");
    const body = JSON.stringify({ rows: result.prepared.rows });
    for (const pii of ["jane.doe@example.com", "bob@example.com", "Jane", "Doe", "Smith", "EVB-1", "5HN", "2AB", "@"]) {
      expect(body).not.toContain(pii);
    }
    // Same person → same hash; different people → different hashes.
    const again = await prepareCsv(eventbrite);
    if (!again.ok) throw new Error();
    expect(again.prepared.rows[0].client_hash).toBe(result.prepared.rows[0].client_hash);
    expect(result.prepared.rows[0].client_hash).not.toBe(result.prepared.rows[1].client_hash);
  });

  it("maps the theatre export including venue and attendance", async () => {
    const result = await prepareCsv(
      csv(
        fmt("theatre"),
        ["B1", "a@b.co", "PL1 1AA", "Ann Lee", "Hamlet", "05/11/2026", "Lyric", "3", "Stalls", "Web", "Member", "2"],
      ),
    );
    if (!result.ok) throw new Error();
    expect(result.prepared.rows[0]).toMatchObject({
      event_date: "2026-11-05",
      ticket_quantity: 3,
      attended_count: 2,
      venue_name: "Lyric",
      postcode_sector: "PL1 1",
    });
    expect(JSON.stringify(result.prepared.rows)).not.toMatch(/Ann Lee|a@b\.co|Member/);
  });

  // Shaped like the client's Excel re-saved exports (OCT003/PC002).
  const usDates = (event: string, purchase: string, status = "Attended") =>
    csv(fmt("eventbrite"), ["EVB-9", "Show", event, "Ann", "Lee", "ann@example.com", "PL5 6 WX", "GA", "1", "10.9", purchase, status]);

  it("reads US-order dates from a re-saved export and says so", async () => {
    const result = await prepareCsv(usDates("8/28/26", "2026/08/27 09:00:00"), undefined, { today: "2026-12-01" });
    if (!result.ok) throw new Error();
    const p = result.prepared;
    expect(p.skippedCount).toBe(0);
    expect(p.rows[0]).toMatchObject({ event_date: "2026-08-28", purchase_date: "2026-08-27" });
    expect(p.dateOrder).toMatchObject({ order: "mdy", reason: "month-over-12", example: "8/28/26", exampleIso: "2026-08-28" });
    expect(p.corrections).toEqual([{ kind: "postcode-spacing", count: 1, examples: [] }]);
    expect(p.warnings).toEqual([]);
  });

  it("infers month-first when only purchase dates disambiguate, and honours an override", async () => {
    const text = usDates("11/6/26", "2026/10/08 09:00:00");
    const inferred = await prepareCsv(text, undefined, { today: "2026-12-01" });
    const forced = await prepareCsv(text, undefined, { dateOrder: "dmy", today: "2026-12-01" });
    if (!inferred.ok || !forced.ok) throw new Error();
    expect(inferred.prepared.rows[0].event_date).toBe("2026-11-06");
    expect(forced.prepared.rows[0].event_date).toBe("2026-06-11");
    expect(forced.prepared.dateOrder.overridden).toBe(true);
    expect(forced.prepared.warnings).toEqual([
      { kind: "purchase-after-event", count: 1, examples: ["2026-10-08 for 2026-06-11"] },
    ]);
  });

  it("reads attendance status variants and flags ones it doesn't know", async () => {
    const statuses = ["Checked In", "no-show", "Maybe"];
    const results = await Promise.all(statuses.map((s) => prepareCsv(usDates("8/28/26", "8/1/26", s))));
    const ps = results.map((r) => (r.ok ? r.prepared : null)!);
    expect(ps.map((p) => p.rows[0].attended_count)).toEqual([1, 0, 0]);
    expect(ps[0].corrections).toContainEqual({ kind: "status-synonym", count: 1, examples: ["Checked In"] });
    expect(ps[1].warnings).toEqual([]);
    expect(ps[2].warnings).toContainEqual({ kind: "status-unknown", count: 1, examples: ["Maybe"] });
  });

  it("maps renamed/reordered columns and shows only date values as skip examples", async () => {
    const text = [
      "event date,EMAIL,Postcode,Event Name,Order_ID,First_Name,Last_Name,Ticket_Type,Quantity,Ticket_Price,Purchase_Date,Attendance_Status",
      "2026-13-45,jo@example.com,PL1 1AA,Gig,EVB-1,Jo,Bloggs,GA,1,5,,Attended",
      "2026-01-02,sam@example.com,PL1 1AA,Gig,EVB-2,Sam,Smith,GA,1,5,,Attended",
    ].join("\n");
    const result = await prepareCsv(text);
    if (!result.ok) throw new Error();
    const p = result.prepared;
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0]).toMatchObject({ event_title: "Gig", event_date: "2026-01-02" });
    expect(p.corrections[0]).toMatchObject({ kind: "headers", count: 3 });
    expect(p.skipExamples).toEqual({ "missing or invalid date": ["2026-13-45"] });
  });

  it("treats booking states like Confirmed as not attended without flagging them", async () => {
    const result = await prepareCsv(usDates("8/28/26", "8/1/26", "Confirmed"));
    if (!result.ok) throw new Error();
    expect(result.prepared.rows[0].attended_count).toBe(0);
    expect(result.prepared.warnings).toEqual([]);
  });

  const titled = (...titles: string[]) =>
    csv(
      fmt("eventbrite"),
      ...titles.map((t, i) => [`EVB-${i}`, t, "2026-03-01", "A", "B", `p${i}@example.com`, "PL1 1AA", "GA", "1", "5", "", "Attended"]),
    );

  it("unifies event names that differ only in capitals or spacing", async () => {
    const result = await prepareCsv(titled("Artist Talk", "artist  talk ", "Artist Talk"));
    if (!result.ok) throw new Error();
    expect(result.prepared.rows.map((r) => r.event_title)).toEqual(["Artist Talk", "Artist Talk", "Artist Talk"]);
    expect(result.prepared.corrections).toContainEqual({ kind: "event-names", count: 1, examples: ["“artist  talk” → “Artist Talk”"] });
  });

  it("suggests merging typo'd event names and applies the merge when asked", async () => {
    const text = titled("Artist Talk", "Artist Talk", "Artist Tallk");
    const first = await prepareCsv(text);
    if (!first.ok) throw new Error();
    expect(first.prepared.titleSuggestions).toEqual([{ from: "Artist Tallk", to: "Artist Talk", fromCount: 1, toCount: 2 }]);
    const merged = await prepareCsv(text, undefined, { titleMerges: { "Artist Tallk": "Artist Talk" } });
    if (!merged.ok) throw new Error();
    expect(new Set(merged.prepared.rows.map((r) => r.event_title))).toEqual(new Set(["Artist Talk"]));
    expect(merged.prepared.titleSuggestions).toEqual([]);
  });

  it("doesn't suggest merging numbered sessions", () => {
    expect(suggestTitleMerges(new Map([["Workshop 1", 3], ["Workshop 2", 3], ["Kids' Day", 1], ["Kids Day", 4]]))).toEqual([
      { from: "Kids' Day", to: "Kids Day", fromCount: 1, toCount: 4 },
    ]);
  });

  it("offers the skipped rows back, untouched, with the reason", async () => {
    const result = await prepareCsv(eventbrite);
    if (!result.ok) throw new Error();
    const lines = result.prepared.skippedFile!.trim().split("\r\n");
    expect(lines[0]).toBe(`Why_Skipped,${fmt("eventbrite").join(",")}`);
    expect(lines.slice(1).map((l) => l.split(",")[0])).toEqual(["missing email", "missing or invalid postcode"]);
    expect(lines[2]).toContain("x@example.com,nowhere");
    // Kept on the device only: never part of the upload rows.
    expect(JSON.stringify(result.prepared.rows)).not.toContain("x@example.com");
  });

  it("returns the header when the format isn't recognised", async () => {
    expect(await prepareCsv("Email,Postcode\nx@y.z,PL1 1AA")).toEqual({ ok: false, header: ["Email", "Postcode"] });
  });
});

describe("helpers", () => {
  it("masks emails for on-screen examples and chunks arrays", () => {
    expect(maskEmail("jane.doe@example.co.uk")).toBe("j•••@e•••.co.uk");
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});

/** Build a minimal .xlsx (zip of XML parts), deflating like Excel does. */
function makeXlsx(files: Record<string, string>): ArrayBuffer {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = enc.encode(name);
    const data = new Uint8Array(deflateRawSync(enc.encode(text)));
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(8, 8, true);
    lv.setUint32(18, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(20, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + cdSize + 22);
  let p = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, p);
    p += part.length;
  }
  return out.buffer;
}

describe("xlsxToCsv", () => {
  it("reads the first sheet, shared strings and date-formatted cells as ISO", async () => {
    const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
    const r = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
    const bytes = makeXlsx({
      "xl/workbook.xml": `<workbook ${ns} ${r}><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      "xl/sharedStrings.xml": `<sst ${ns}><si><t>Event_Name</t></si><si><t>Event_Date</t></si><si><r><t>Artist, </t></r><r><t>Talk</t></r></si></sst>`,
      "xl/styles.xml": `<styleSheet ${ns}><numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy hh:mm"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>`,
      "xl/worksheets/sheet1.xml": `<worksheet ${ns}><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="D1" t="inlineStr"><is><t>Price</t></is></c></row>
        <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" s="1"><v>46292</v></c><c r="C2" s="2"><v>46244.75</v></c><c r="D2"><v>0.61</v></c></row>
      </sheetData></worksheet>`,
    });
    expect(await xlsxToCsv(bytes)).toBe(
      'Event_Name,Event_Date,,Price\r\n"Artist, Talk",2026-09-27,2026-08-10 18:00:00,0.61\r\n',
    );
  });

  it("rejects files that aren't zips", async () => {
    await expect(xlsxToCsv(new TextEncoder().encode("Event,Date\n").buffer)).rejects.toThrow();
  });
});

describe("decodeText", () => {
  it("falls back to Windows-1252 for Excel's plain CSV saves", () => {
    expect(decodeText(new Uint8Array([0xa3, 0x35]).buffer)).toBe("£5");
    expect(decodeText(new TextEncoder().encode("£5").buffer)).toBe("£5");
  });
});
