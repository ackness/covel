import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/**
 * Native scrollable viewport with `scrollbar-gutter: stable` and themed thin scrollbars.
 * Avoids runtime `<style>` tag injection under strict nonce CSP and keeps touch momentum native.
 */
export function ScrollArea({ className, children, ...props }: ComponentProps<"div">) {
  return (
    <div data-slot="scroll-area" className={cn("covel-scroll relative min-h-0", className)} {...props}>
      {children}
    </div>
  );
}
