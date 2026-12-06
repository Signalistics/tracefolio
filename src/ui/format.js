// Display formatting for dates the API returns as ISO-8601 strings, for byte counts, and for counts of comments.

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const full = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const STEPS = [
  ["second", 60],
  ["minute", 60],
  ["hour", 24],
  ["day", 7],
  ["week", 4.35],
  ["month", 12],
  ["year", Infinity],
];

// "3 hours ago", "yesterday", "2 months ago".
export function timeAgo(iso) {
  let amount = (Date.parse(iso) - Date.now()) / 1000;
  for (const [unit, size] of STEPS) {
    if (Math.abs(amount) < size) return relative.format(Math.round(amount), unit);
    amount /= size;
  }
  return full.format(new Date(iso));
}

// "22 Nov 2026, 14:05" in the viewer's locale.
export function fullTime(iso) {
  return full.format(new Date(iso));
}

// "22 Nov 2026".
export function shortDate(iso) {
  return day.format(new Date(iso));
}

const UNITS = ["B", "KB", "MB", "GB"];

// "12 B", "3.4 KB", "100 MB": a byte count for a person to read.
export function fileSize(bytes) {
  let amount = bytes;
  let unit = 0;
  while (amount >= 1024 && unit < UNITS.length - 1) {
    amount /= 1024;
    unit++;
  }
  return `${unit === 0 || amount >= 100 ? Math.round(amount) : amount.toFixed(1).replace(/\.0$/, "")} ${UNITS[unit]}`;
}

// "1 comment", "4 comments".
export const commentCount = (n) => (n === 1 ? "1 comment" : `${n} comments`);
