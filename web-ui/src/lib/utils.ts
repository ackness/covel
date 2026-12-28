import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/** Merges conditional class names with Tailwind conflict resolution (canonical shadcn utility). */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/** Formats an ISO timestamp consistently with a 4-digit year (`medium` date + `short` time). */
export function formatDateTime(value: string | number, language: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  try { return new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" }).format(date); } catch { return String(value); }
}

/** Triggers a browser file download for a Blob and revokes the temporary object URL shortly after. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  Object.assign(document.createElement("a"), { href: url, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
