import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/** Merges conditional class names with Tailwind conflict resolution (canonical shadcn utility). */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
