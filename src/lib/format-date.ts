/**
 * The New York calendar day of an instant, e.g. "Dec 18". Alpaca stamps a daily close at
 * 8pm ET, which is already the next day in Europe, so formatting it in the viewer's own
 * timezone labelled every Friday close as a Saturday.
 */
export function formatMarketDay(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "America/New_York" });
}

export function formatDistanceToNow(date: Date): string {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
