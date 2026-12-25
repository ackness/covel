import { Search, X } from "lucide-react";
import { useRef, type ComponentProps, type KeyboardEvent } from "react";
import { IconButton } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { cn } from "@/lib/utils";

export type SearchFieldProps = Omit<ComponentProps<"input">, "type" | "value" | "onChange" | "size"> & {
  value: string;
  onValueChange: (next: string) => void;
  clearLabel: string;
  size?: "sm" | "md";
};

/** Search input with leading icon, clear button when non-empty, and Escape-to-clear without closing parent overlays. */
export function SearchField({
  value,
  onValueChange,
  clearLabel,
  size = "md",
  disabled,
  onKeyDown,
  className,
  ...props
}: SearchFieldProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && value.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      onValueChange("");
      return;
    }
    onKeyDown?.(event);
  };

  return (
    <div data-slot="search-field" data-size={size} className="relative flex w-full min-w-0 items-center">
      <Search
        className="pointer-events-none absolute start-2.5 size-3.5 text-muted-foreground"
        aria-hidden="true"
      />
      <Input
        ref={inputRef}
        type="search"
        value={value}
        disabled={disabled}
        onChange={(event) => onValueChange(event.target.value)}
        onKeyDown={handleKeyDown}
        className={cn(
          "ps-8 [&::-webkit-search-cancel-button]:hidden",
          value.length > 0 ? "pe-8" : "pe-2.5",
          size === "sm" && "h-8 text-xs",
          className,
        )}
        {...props}
      />
      {value.length > 0 && !disabled ? (
        <IconButton
          variant="ghost"
          size="icon-sm"
          aria-label={clearLabel}
          onClick={() => {
            onValueChange("");
            inputRef.current?.focus();
          }}
          className="absolute end-0.5 text-muted-foreground hover:text-foreground"
        >
          <X aria-hidden="true" />
        </IconButton>
      ) : null}
    </div>
  );
}
