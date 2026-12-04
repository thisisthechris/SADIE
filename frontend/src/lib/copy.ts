/**
 * Editable wording for the data hub.
 *
 * All plain-English descriptions of sections, maps, and data scope live here so
 * they can be changed without touching components. Glossary definitions live in
 * glossary.ts.
 */

export const SITE_NAME = "SADIE";

export const LANDING = {
  tagline: "A place-based data hub for Plymouth's ticketed cultural events.",
  intro:
    "SADIE brings together ticketed event data from partner arts and cultural organisations across Plymouth. It's published as a weekly report: every Monday it updates to cover the week that ended the day before, so partners can plan together and see their collective reach.",
  scopeNote:
    "Figures cover ticketed events only and count intended attendance (headcount), not tickets sold. CRM records without ticket data are excluded from ticket metrics.",
  sectionsHeading: "What you can explore",
};

export interface SectionCopy {
  title: string;
  description: string;
}

export const SECTIONS: Record<"insights" | "maps" | "analysis" | "exploration" | "help", SectionCopy> = {
  insights: {
    title: "Insights",
    description:
      "The weekly report: attendance, events and visitors for the latest week, compared with the week before.",
  },
  maps: {
    title: "Maps",
    description:
      "Where events and venues are across Plymouth. Use these to see the geography of the city's cultural activity.",
  },
  analysis: {
    title: "Analysis",
    description:
      "Trends by week, month or quarter, comparisons between periods or partners, and how events are categorised.",
  },
  exploration: {
    title: "Exploration",
    description:
      "How visitors move between venues and postcode areas, and how partners connect through shared audiences.",
  },
  help: {
    title: "Help",
    description: "Definitions of the terms used across the data hub.",
  },
};

export const MAPS = {
  venues: "Shows each venue that hosted ticketed events in the selected period.",
  events: "Shows where ticketed events took place in the selected period.",
  postcodePathways:
    "Shows the postcode sectors that visitors came from and the venues they went to.",
  journeyMap:
    "Shows the most common pathways between venues. Each line is a route that visitors took between two venues, and thicker lines mean more visitors took it.",
};

export const PLACE = {
  /** Used where the view used to be labelled "City Wide". */
  placeLabel: "All of Plymouth",
  compareLabel: "Compare with all of Plymouth →",
};

export const CHARTS = {
  countLabel: "Count",
  percentLabel: "% of total",
  percentHint: "Switch between raw counts and each bar's share of the total.",
};

export const FREE_VS_PAID = {
  title: "Free vs paid events",
  description:
    "How many events were free or paid, and how much of the intended attendance each accounts for. Price comes from ticketing exports; events whose export had no price are shown as \"price not recorded\".",
  groups: {
    free: "Free",
    paid: "Paid",
    unknown: "Price not recorded",
  },
  eventsLabel: "Events",
  attendanceLabel: "Intended attendance",
};

export const REPORT = {
  /** Heading prefix, followed by the long date of the report's Sunday. */
  weekEndingPrefix: "Week ending",
  cadence: "Weekly report · new data every Monday, covering the week to the previous Sunday.",
  customView: "You're viewing a custom range rather than the weekly report.",
  filteredLabel: "Custom view",
  resetLabel: "Back to weekly report",
  compareOptions: {
    week: { tab: "Week", previous: "previous week", current: "Latest week" },
    month: { tab: "Month", previous: "previous month", current: "Latest month" },
    quarter: { tab: "Quarter", previous: "previous quarter", current: "Latest quarter" },
  },
  trendBucketNote: {
    week: "Each point is one Monday–Sunday week.",
    month: "Each point is one calendar month.",
    quarter: "Each point is one calendar quarter.",
  },
};

export const UPLOAD = {
  title: "Upload data",
  intro:
    "Add your latest ticketing or attendance export. Your file is read and anonymised in this browser: names, emails and full postcodes never leave your device.",
  steps: ["Choose organisation", "Add a file", "Check", "Upload", "Done"],
  dropTitle: "Drop a CSV here",
  dropHint:
    "or click to choose a file. CSV or Excel (.xlsx) exports from Eventbrite, Digitickets, Monday.com, the box office and museum registers all work.",
  unreadable: "We couldn't read that file. Is it a CSV or Excel (.xlsx) export?",
  oldExcel: "That's an older Excel (.xls) file. Please save it as .xlsx or CSV and try again.",
  dropActive: "Let go, we've got it!",
  readingFile: "Reading your file…",
  crunching: (n: number) => `Crunching ${n.toLocaleString()} bookings…`,
  privacyTitle: "Anonymising on your device",
  privacyLine: "Emails are turned into one-way codes here. Only the codes are sent.",
  unrecognisedTitle: "We don't recognise these columns",
  unrecognisedHint:
    "Please export one of these formats. Column order, capitals and spaces don't matter, and extra columns are fine, but every column listed needs to be there:",
  duplicateTitle: "Looks like you've uploaded this file before",
  duplicateHint: "Uploading it again would double-count these bookings.",
  correctionsTitle: "We tidied up your file",
  correction: (kind: "headers" | "postcode-spacing" | "status-synonym" | "event-names", n: number, examples: string[]) =>
    ({
      headers: `Matched ${n} column name${n === 1 ? "" : "s"} written differently (${examples.join(", ")})`,
      "postcode-spacing": `Fixed ${n.toLocaleString()} postcode${n === 1 ? "" : "s"} with a stray space (like “PL4 5 HN”)`,
      "status-synonym": `Read ${n.toLocaleString()} attendance status${n === 1 ? "" : "es"} such as ${examples.map((e) => `“${e}”`).join(", ")} as attended`,
      "event-names": `Matched ${n.toLocaleString()} event name${n === 1 ? "" : "s"} that differed only in capitals or spacing (${examples.join(", ")})`,
    })[kind],
  warningsTitle: "Worth a quick check",
  warning: (kind: "status-unknown" | "purchase-after-event" | "far-dates", n: number, examples: string[]) =>
    ({
      "status-unknown": `${n.toLocaleString()} booking${n === 1 ? " has" : "s have"} an attendance status we don't recognise (${examples.map((e) => `“${e}”`).join(", ")}), counted as not attended`,
      "purchase-after-event": `${n.toLocaleString()} booking${n === 1 ? " was" : "s were"} bought after the event date (e.g. ${examples[0]}). If that looks wrong, try switching the date order.`,
      "far-dates": `${n.toLocaleString()} event date${n === 1 ? " is" : "s are"} more than two years from today (e.g. ${examples.join(", ")})`,
    })[kind],
  nothingUsable: (n: number) => `None of the ${n.toLocaleString()} rows could be used`,
  tryDateSwitch: "Most problems here are dates. Try “Switch” on the date line above, or re-export with dates as YYYY-MM-DD.",
  dateOrderWhy: {
    "day-over-12": "Some dates only make sense this way round (the first number is over 12).",
    "month-over-12": "Some dates only make sense this way round (the middle number is over 12).",
    "purchase-before-event": "Reading them this way puts every purchase before its event.",
    "uk-default": "Every date here could be read either way, so we've assumed UK order. Please check the example.",
    mixed: "This file mixes both orders. We've used the more common one; some rows may be skipped.",
    chosen: "You chose this order.",
  },
  sampleTitle: "How we've read your file",
  sampleMore: (n: number) => `…and ${n.toLocaleString()} more booking${n === 1 ? "" : "s"}.`,
  downloadSkipped: "Download the skipped rows",
  downloadSkippedHint: "Saved to your device with a Why_Skipped column. Fix them in Excel and upload just that file.",
  mergeTitle: "These event names look like the same event",
  overlapTitle: "This file overlaps an earlier upload",
  overlapItem: (label: string, from: string, to: string, n: number, when: string) =>
    `${label || "An earlier file"} (${from} → ${to}, ${n.toLocaleString()} bookings, uploaded ${new Date(when).toLocaleDateString("en-GB")})`,
  overlapHint:
    "If this is a fresh export that includes the same bookings, undo the earlier upload first so nothing is counted twice. If it's new bookings for the same dates, go ahead.",
  guideTitle: "How do I export my data?",
  guideTip:
    "Tip: you can upload the Excel (.xlsx) file directly. If you save as CSV, choose “CSV UTF-8”. Don't worry about column order or date style: we'll sort those out and show you what we changed.",
  previewTitle: "Exactly what we'll send",
  previewHint: "These are the first rows of the upload. Everything else in your file stays here.",
  staysHere: "Stays on your device",
  uploading: (done: number, total: number) => `Sending ${done.toLocaleString()} of ${total.toLocaleString()} rows…`,
  doneTitle: "All done, thank you!",
  doneLine: (n: number, weeks: number) =>
    `${n.toLocaleString()} bookings added across ${weeks} week${weeks === 1 ? "" : "s"}. Your data calendar is up to date.`,
  undo: "Undo this upload",
  undoConfirm: "Remove everything this upload added?",
  another: "Upload another file",
  historyTitle: "Recent uploads",
  noOrgs: "You aren't linked to an organisation yet. Ask a SADIE administrator to add you.",
};

/** Short export steps per upload format (keyed by CsvFormat id). */
export const EXPORT_GUIDE: Record<string, string[]> = {
  eventbrite: [
    "In Eventbrite, open the event's orders or attendee report.",
    "Export it as CSV or Excel.",
    "Drop the file here as it is; there's no need to edit or remove columns.",
  ],
  digitickets: [
    "In DigiTickets, run the bookings report for the dates you want.",
    "Export it as CSV or Excel.",
    "Drop the file here as it is.",
  ],
  monday: [
    "Open your events board in Monday.com.",
    "Use the board's menu to export it to Excel.",
    "Drop the .xlsx file here.",
  ],
  theatre: [
    "In the box office system, run the bookings report for the performances you want.",
    "Export it as CSV or Excel, including the attendance column.",
    "Drop the file here as it is.",
  ],
  "museum-attendance": [
    "Open the attendance register spreadsheet.",
    "Drop it here as .xlsx, or save it as CSV UTF-8 first.",
  ],
  "museum-booking": [
    "In the booking system, export the visit/session bookings report.",
    "Export it as CSV or Excel and drop it here as it is.",
  ],
};

export const DATA_CALENDAR = {
  title: "Data calendar",
  intro: "Each square is one Monday–Sunday week. Pale squares are weeks with no data yet: a quick upload fills the gap.",
  gap: "No data this week",
  coverageTitle: "Data coverage",
  coverageIntro: "Which partners have sent data for each of the last 52 weeks. Pale squares are gaps.",
};
