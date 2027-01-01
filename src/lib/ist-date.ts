// src/lib/ist-date.ts
// Calendar-day helpers pinned to India Standard Time. IPO dates and GMP
// moves follow Indian market days, so "which day is this?" must be answered
// in IST, never by slicing a UTC ISO string (those disagree 00:00–05:30 IST).

const IST_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** yyyy-mm-dd of `date` as seen on an IST wall clock. */
export function istDate(date: Date = new Date()): string {
  return IST_DAY.format(date);
}
