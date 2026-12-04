"""
Parsers for the partner test-data CSV exports (see csv_exports/).

Each partner/vendor export has a distinct, fixed set of column headers. We
dispatch on the exact header tuple read from each file rather than trusting
filenames, so a parser is only ever applied to rows it actually understands.

SECURITY: Name/Email columns are read here and turned into a salted SHA-256
`user_hash` immediately — the raw email is never attached to the returned
`NormalizedBooking`, never logged, and name columns are never read at all.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta
from decimal import Decimal, InvalidOperation
from pathlib import Path

from dateutil import parser as dateutil_parser
from django.utils import timezone

from .hashing import hash_email

# Organisation code -> real partner name. Numeric suffixes (Museum001..010,
# Theatre001..012, etc.) are all the SAME organisation — just separate export
# batches — so this maps only the letter-prefix/folder code.
ORG_CODE_MAP = {
    "Museum": "The Box",
    "OCT": "Ocean Conservation Trust",
    "PC": "Plymouth Culture",
    "RI": "Real Ideas Organisation",
    "Theatre": "Theatre Royal Plymouth",
    "AUP": "Arts University Plymouth",
}

_PREFIX_RE = re.compile(r"^([A-Za-z]+)\d+_")


class UnknownOrganisationCode(ValueError):
    """Raised when a file/folder can't be resolved to a known org code."""


# Booking-reference prefixes that override the filename-based org code.
# e.g. Museum001_attendance.csv carries AUP-AUP-* refs → AUP, not Museum.
_BOOKING_REF_PREFIX_TO_ORG: dict[str, str] = {
    "AUP": "AUP",
    "MUS": "Museum",
}


def _sniff_org_from_booking_ref(file_path: Path, fallback: str) -> str:
    """Peek at the first data row's Booking_Reference to confirm the org code."""
    import csv as _csv

    try:
        with file_path.open(newline="", encoding="utf-8-sig") as fh:
            reader = _csv.DictReader(fh)
            for row in reader:
                ref = (row.get("Booking_Reference") or "").strip()
                prefix = ref.split("-")[0]
                if prefix in _BOOKING_REF_PREFIX_TO_ORG:
                    return _BOOKING_REF_PREFIX_TO_ORG[prefix]
                break  # only need the first row
    except Exception:  # noqa: BLE001
        pass
    return fallback


def resolve_org_code(file_path: Path) -> str:
    """
    Resolve the partner org code for a CSV file.

    1. Try a filename prefix like 'Museum003_attendance.csv' -> 'Museum'.
    2. Otherwise fall back to the immediate parent folder name, e.g.
       'OCT/digitickets_export.csv' -> 'OCT'.
    3. For Museum attendance files, sniff the first Booking_Reference to
       distinguish AUP data (AUP-AUP-* refs) from The Box data (MUS-Museum-*).
    """
    match = _PREFIX_RE.match(file_path.name)
    code = match.group(1) if match else file_path.parent.name
    if code not in ORG_CODE_MAP:
        raise UnknownOrganisationCode(f"Cannot resolve organisation code for {file_path.name!r} (got {code!r})")
    # Museum*_attendance.csv files may carry AUP-AUP-* refs — confirm via sniff.
    if code == "Museum" and "_attendance" in file_path.stem:
        code = _sniff_org_from_booking_ref(file_path, fallback=code)
    return code


@dataclass
class NormalizedBooking:
    """A single booking/attendance row, normalized across all source formats.

    Deliberately holds NO raw PII — only a pre-computed `user_hash`.
    """

    org_code: str
    channel: str
    event_title: str
    event_datetime: datetime
    postcode: str
    user_hash: str
    ticket_quantity: int
    attended_count: int
    purchase_datetime: datetime
    venue_name: str | None = None
    has_ticket_data: bool = True
    # Price of one ticket, when the export provides it; None means unknown.
    ticket_price: Decimal | None = None

    @property
    def attended(self) -> bool:
        return self.attended_count > 0


# Numeric dates whose day/month order is unknown (9/27/26, 03.11.2026), plus any trailing time.
_NUMERIC_DATE_RE = re.compile(r"^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})(?!\d)(.*)$")
_YEAR_FIRST_RE = re.compile(r"^(\d{4})[/.](\d{1,2})[/.](\d{1,2})(?!\d)(.*)$")
_EXCEL_SERIAL_RE = re.compile(r"^\d{5}(\.\d+)?$")


def _parse_dt(value: str, date_order: str = "dmy") -> datetime | None:
    """
    Parse a CSV datetime string into an aware datetime, or None if blank/invalid.

    ``date_order`` ("dmy" or "mdy") decides how numeric dates like 03/04/26 are
    read; see ``infer_date_order``. Mirrors frontend/src/lib/upload/dates.ts.
    """
    value = (value or "").strip()
    if not value:
        return None
    if m := _NUMERIC_DATE_RE.match(value):
        first, second, year, rest = int(m[1]), int(m[2]), m[3], m[4]
        month, day = (first, second) if date_order == "mdy" else (second, first)
        value = f"{2000 + int(year) if len(year) == 2 else int(year):04d}-{month:02d}-{day:02d}{rest}"
    elif m := _YEAR_FIRST_RE.match(value):
        value = f"{m[1]}-{int(m[2]):02d}-{int(m[3]):02d}{m[4]}"
    elif _EXCEL_SERIAL_RE.match(value):
        # 1982–2064; anything else is more likely an ID than a date.
        if not 30000 <= float(value) <= 60000:
            return None
        return timezone.make_aware(datetime(1899, 12, 30) + timedelta(days=int(float(value))))
    try:
        # Numeric forms are already ISO by now; dayfirst would wrongly swap ISO month/day.
        dt = dateutil_parser.parse(value)
    except (ValueError, OverflowError):
        return None
    if timezone.is_naive(dt):
        dt = timezone.make_aware(dt)
    return dt


def infer_date_order(pairs: Iterable[tuple[str, str | None]]) -> str:
    """
    Work out whether a file's numeric dates are day-first ("dmy") or month-first ("mdy").

    ``pairs`` are (event date, purchase date or None) per row, as raw strings.
      1. A first part over 12 (27/09/26) means day-first; a second part over 12 (9/27/26) month-first.
      2. Otherwise, prefer the order that puts purchases on or before the event.
      3. Otherwise assume UK day/month.
    Mirrors inferDateOrder in frontend/src/lib/upload/dates.ts.
    """
    pairs = list(pairs)
    dmy_votes = mdy_votes = 0
    for event, purchase in pairs:
        for raw in (event, purchase):
            m = _NUMERIC_DATE_RE.match((raw or "").strip())
            if not m:
                continue
            first, second = int(m[1]), int(m[2])
            if first > 12 >= second:
                dmy_votes += 1
            elif second > 12 >= first:
                mdy_votes += 1
    if dmy_votes or mdy_votes:
        return "mdy" if mdy_votes > dmy_votes else "dmy"

    def late(order: str) -> int:
        count = 0
        for event, purchase in pairs:
            ev, pu = _parse_dt(event, order), _parse_dt(purchase or "", order)
            if ev and pu and pu.date() > ev.date():
                count += 1
        return count

    return "mdy" if late("mdy") < late("dmy") else "dmy"


_ATTENDED = {"attended", "checkedin", "present", "yes", "y", "attendedinfull"}
_PARTIAL = {"partial", "partiallyattended", "partlyattended"}


def _attendance_kind(status: str) -> str:
    """Read an attendance status loosely ("Checked in", "PARTIAL", "no-show") as attended/partial/none."""
    key = re.sub(r"[\s_-]+", "", (status or "").strip().lower())
    if key in _ATTENDED:
        return "attended"
    if key in _PARTIAL:
        return "partial"
    return "none"


def _to_int(value: str, default: int = 0) -> int:
    value = (value or "").strip()
    if not value:
        return default
    try:
        return int(float(value))
    except ValueError:
        return default


def _to_price(value: str) -> Decimal | None:
    """Parse a money string ('2.85', '£12', '1,200.00') into a Decimal, or None."""
    value = (value or "").strip().replace("£", "").replace(",", "")
    if not value:
        return None
    try:
        price = Decimal(value)
    except InvalidOperation:
        return None
    return price if price >= 0 else None


def _clean_postcode(raw: str) -> str:
    """
    Clean up this test data's slightly malformed postcodes before handing
    off to analytics.geocoding.normalize_postcode.

    Some exports render e.g. 'PL4 5 HN' (outward code, then the inward
    code split across two space-separated tokens) instead of 'PL4 5HN'.
    Merge a trailing lone digit + 2-letter token pair back together.
    """
    raw = (raw or "").strip().upper()
    parts = raw.split()
    if len(parts) == 3 and len(parts[1]) == 1 and parts[1].isdigit() and len(parts[2]) == 2 and parts[2].isalpha():
        parts = [parts[0], parts[1] + parts[2]]
    return " ".join(parts)


# ---------------------------------------------------------------------------
#  Per-source parsers
# ---------------------------------------------------------------------------


def parse_eventbrite_row(row: dict, org_code: str, date_order: str = "dmy") -> NormalizedBooking | None:
    email = row.get("Email", "")
    postcode = _clean_postcode(row.get("Postcode", ""))
    event_dt = _parse_dt(row.get("Event_Date", ""), date_order)
    if not email or not postcode or not event_dt:
        return None

    quantity = _to_int(row.get("Quantity", ""), default=1)
    # "Partial" means at least some of the party attended; we don't have a
    # per-seat breakdown so the full party is counted as attended headcount.
    attended_count = 0 if _attendance_kind(row.get("Attendance_Status", "")) == "none" else quantity
    purchase_dt = _parse_dt(row.get("Purchase_Date", ""), date_order) or event_dt

    return NormalizedBooking(
        org_code=org_code,
        channel="Eventbrite",
        event_title=(row.get("Event_Name") or "").strip(),
        event_datetime=event_dt,
        postcode=postcode,
        user_hash=hash_email(email),
        ticket_quantity=quantity,
        attended_count=attended_count,
        purchase_datetime=purchase_dt,
        ticket_price=_to_price(row.get("Ticket_Price", "")),
    )


def parse_digitickets_row(row: dict, org_code: str, date_order: str = "dmy") -> NormalizedBooking | None:
    email = row.get("Email", "")
    postcode = _clean_postcode(row.get("Postcode", ""))
    # No distinct event-date column in this export — Booking_Date doubles as
    # both the visit/event date and the purchase date.
    booking_dt = _parse_dt(row.get("Booking_Date", ""), date_order)
    if not email or not postcode or not booking_dt:
        return None

    quantity = _to_int(row.get("Quantity", ""), default=1)
    # Order_Value is the whole order (donations are a separate column).
    order_value = _to_price(row.get("Order_Value", ""))
    ticket_price = None
    if order_value is not None and quantity > 0:
        ticket_price = (order_value / quantity).quantize(Decimal("0.01"))

    return NormalizedBooking(
        org_code=org_code,
        channel="Digitickets",
        event_title=(row.get("Visit") or "").strip(),
        # truncate to midnight so same-title same-day bookings share one Event
        event_datetime=booking_dt.replace(hour=0, minute=0, second=0, microsecond=0),
        postcode=postcode,
        user_hash=hash_email(email),
        ticket_quantity=quantity,
        attended_count=quantity,  # no no-show tracking in this export
        purchase_datetime=booking_dt,
        ticket_price=ticket_price,
    )


def parse_monday_row(row: dict, org_code: str, date_order: str = "dmy") -> NormalizedBooking | None:
    email = row.get("Email", "")
    postcode = _clean_postcode(row.get("Postcode", ""))
    event_dt = _parse_dt(row.get("Event_Date", ""), date_order)
    if not email or not postcode or not event_dt:
        return None

    attended_count = 0 if _attendance_kind(row.get("Status", "")) == "none" else 1

    return NormalizedBooking(
        org_code=org_code,
        channel="Monday.com CRM",
        event_title=(row.get("Event") or "").strip(),
        event_datetime=event_dt,
        postcode=postcode,
        user_hash=hash_email(email),
        ticket_quantity=1,
        attended_count=attended_count,
        purchase_datetime=event_dt,
        has_ticket_data=False,  # a CRM record, not a real ticket transaction
    )


def parse_theatre_row(row: dict, org_code: str, date_order: str = "dmy") -> NormalizedBooking | None:
    email = row.get("Customer_Email", "")
    postcode = _clean_postcode(row.get("Customer_Postcode", ""))
    # No distinct purchase-date column in this export — Performance_Date
    # doubles as both the event date and the purchase date.
    event_dt = _parse_dt(row.get("Performance_Date", ""), date_order)
    if not email or not postcode or not event_dt:
        return None

    tickets = _to_int(row.get("Tickets", ""), default=1)
    attendance_raw = (row.get("Attendance") or "").strip()
    # Attendance is a headcount (<= Tickets); blank means not recorded —
    # assume full attendance in that case.
    attended_count = _to_int(attendance_raw, default=tickets) if attendance_raw else tickets

    return NormalizedBooking(
        org_code=org_code,
        channel="Theatre Box Office",
        event_title=(row.get("Performance") or "").strip(),
        event_datetime=event_dt,
        postcode=postcode,
        user_hash=hash_email(email),
        ticket_quantity=tickets,
        attended_count=attended_count,
        purchase_datetime=event_dt,
        venue_name=(row.get("Venue") or "").strip() or None,
    )


def parse_museum_attendance_row(row: dict, org_code: str, date_order: str = "dmy") -> NormalizedBooking | None:
    email = row.get("Email", "")
    postcode = _clean_postcode(row.get("Postcode", ""))
    # No distinct purchase-date column — Date doubles as both.
    event_dt = _parse_dt(row.get("Date", ""), date_order)
    if not email or not postcode or not event_dt:
        return None

    tickets = _to_int(row.get("Tickets_Booked", ""), default=1)
    attended_count = _to_int(row.get("Attended", ""), default=tickets)

    return NormalizedBooking(
        org_code=org_code,
        channel="Museum Attendance Register",
        event_title=(row.get("Event") or "").strip(),
        event_datetime=event_dt,
        postcode=postcode,
        user_hash=hash_email(email),
        ticket_quantity=tickets,
        attended_count=attended_count,
        purchase_datetime=event_dt,
    )


def parse_museum_booking_export_row(row: dict, org_code: str, date_order: str = "dmy") -> NormalizedBooking | None:
    email = row.get("Email", "")
    postcode = _clean_postcode(row.get("Postcode", ""))
    event_dt = _parse_dt(row.get("Visit_Date", ""), date_order)
    if not email or not postcode or not event_dt:
        return None

    total_attendees = _to_int(row.get("Total_Attendees", ""), default=1)
    purchase_dt = _parse_dt(row.get("Booking_Date", ""), date_order) or event_dt

    return NormalizedBooking(
        org_code=org_code,
        channel="Museum Booking Export",
        event_title=(row.get("Session") or "").strip(),
        event_datetime=event_dt,
        postcode=postcode,
        user_hash=hash_email(email),
        ticket_quantity=total_attendees,
        attended_count=total_attendees,  # no no-show tracking in this export
        purchase_datetime=purchase_dt,
    )


# Dispatch table: exact CSV header tuple -> (parser function, human label).
HEADER_PARSERS = {
    (
        "Order_ID",
        "Event_Name",
        "Event_Date",
        "First_Name",
        "Last_Name",
        "Email",
        "Postcode",
        "Ticket_Type",
        "Quantity",
        "Ticket_Price",
        "Purchase_Date",
        "Attendance_Status",
    ): (parse_eventbrite_row, "Eventbrite"),
    (
        "Booking_Reference",
        "Booking_Date",
        "Visit",
        "Email",
        "Postcode",
        "Ticket_Type",
        "Quantity",
        "Order_Value",
        "Donation",
        "Gift_Aid",
        "Promo_Code",
    ): (parse_digitickets_row, "Digitickets"),
    (
        "Item",
        "Contact_Name",
        "Email",
        "Postcode",
        "Event",
        "Event_Date",
        "Status",
        "Comments",
    ): (parse_monday_row, "Monday.com CRM"),
    (
        "Booking_ID",
        "Customer_Email",
        "Customer_Postcode",
        "Customer_Name",
        "Performance",
        "Performance_Date",
        "Venue",
        "Tickets",
        "Seat_Category",
        "Booking_Channel",
        "Membership_Status",
        "Attendance",
    ): (parse_theatre_row, "Theatre Box Office"),
    (
        "Booking_Reference",
        "Event",
        "Date",
        "Name",
        "Email",
        "Postcode",
        "Tickets_Booked",
        "Attended",
        "Notes",
    ): (parse_museum_attendance_row, "Museum Attendance Register"),
    (
        "Booking_Reference",
        "Session",
        "Visit_Date",
        "Email",
        "Postcode",
        "Adults",
        "Children",
        "Total_Attendees",
        "Booking_Date",
    ): (parse_museum_booking_export_row, "Museum Booking Export"),
}


# Parser -> (event date column, purchase date column or None), for infer_date_order.
DATE_COLUMNS = {
    parse_eventbrite_row: ("Event_Date", "Purchase_Date"),
    parse_digitickets_row: ("Booking_Date", None),
    parse_monday_row: ("Event_Date", None),
    parse_theatre_row: ("Performance_Date", None),
    parse_museum_attendance_row: ("Date", None),
    parse_museum_booking_export_row: ("Visit_Date", "Booking_Date"),
}


def normalise_header(name: str) -> str:
    """'Event Date', 'event-date' and 'EVENT_DATE ' all become 'event_date'."""
    return re.sub(r"[\s\-_]+", "_", (name or "").lstrip("\ufeff").strip().lower())


@dataclass
class HeaderMatch:
    parser: object
    label: str
    # File column name -> the format's spelling, for columns the format uses.
    rename: dict[str, str]


def match_header(header: list[str]) -> HeaderMatch | None:
    """
    Find the format whose columns are all present, ignoring case, spacing,
    column order and extra columns. When several match, the one using the
    most columns wins. Mirrors detectFormat in frontend/src/lib/upload/formats.ts.
    """
    present = {normalise_header(h): h for h in reversed(header)}
    best = None
    for columns, (parser, label) in HEADER_PARSERS.items():
        if all(normalise_header(c) in present for c in columns) and (best is None or len(columns) > len(best[0])):
            best = (columns, parser, label)
    if best is None:
        return None
    columns, parser, label = best
    return HeaderMatch(parser, label, {present[normalise_header(c)]: c for c in columns})


def get_parser_for_header(header: list[str]):
    """Return (parser_fn, label) for a CSV header, or None if unrecognised."""
    match = match_header(header)
    return (match.parser, match.label) if match else None
