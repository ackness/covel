import { Eye, EyeOff, X } from "lucide-react";
import { useEffect, useState, type ComponentProps } from "react";
import { IconButton } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { cn } from "@/lib/utils";

export type SecretInputProps = Omit<ComponentProps<"input">, "type"> & {
  showLabel: string;
  hideLabel: string;
  clearLabel?: string;
  onClear?: () => void;
};

/** Password / API-key input with accessible show/hide toggle, optional clear action, and no autocomplete/spellcheck. */
export function SecretInput({
  showLabel,
  hideLabel,
  clearLabel,
  onClear,
  disabled,
  value,
  className,
  ...props
}: SecretInputProps) {
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    if (disabled) setRevealed(false);
  }, [disabled]);

  const hasValue = typeof value === "string" ? value.length > 0 : Boolean(value);
  const showClear = Boolean(onClear && clearLabel && hasValue && !disabled);

  return (
    <div data-slot="secret-input" className="relative flex w-full min-w-0 items-center">
      <Input
        type={revealed ? "text" : "password"}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        value={value}
        className={cn(showClear ? "pe-16" : "pe-9", className)}
        {...props}
      />
      <div className="absolute end-1 flex items-center gap-0.5">
        {showClear ? (
          <IconButton
            variant="ghost"
            size="icon-sm"
            aria-label={clearLabel!}
            onClick={onClear}
            className="text-muted-foreground hover:text-foreground"
          >
            <X aria-hidden="true" />
          </IconButton>
        ) : null}
        <IconButton
          variant="ghost"
          size="icon-sm"
          disabled={disabled}
          aria-label={revealed ? hideLabel : showLabel}
          aria-pressed={revealed}
          onClick={() => setRevealed((prev) => !prev)}
          className="text-muted-foreground hover:text-foreground"
        >
          {revealed ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
        </IconButton>
      </div>
    </div>
  );
}
