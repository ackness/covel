import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ComponentProps,
  type HTMLAttributes,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import {
  ReadingDialogContext,
  useDialogGeneration,
  type ReadingExperimentVariant,
} from "./reading-context.js";

const BaseDialogOpenContext = createContext<boolean>(false);
const BaseDialogOutsideHandlerContext = createContext<MutableRefObject<
  ((event: Event) => void) | undefined
> | null>(null);

function resolveVariant(): ReadingExperimentVariant {
  const raw = import.meta.env.VITE_READING_CASE;
  if (raw === "native" || raw === "dialog-radix" || raw === "dialog-base") {
    return raw;
  }
  return "dialog-base";
}

function buildOutsidePointerEvent(rawEvent: Event | undefined): Event {
  const evt = new Event("pointerDownOutside", { cancelable: true });
  Object.defineProperty(evt, "target", {
    configurable: true,
    value: rawEvent?.target ?? null,
  });
  return evt;
}

export interface DialogProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  modal?: boolean | "trap-focus";
  children?: ReactNode;
}

function BaseDialogCore({
  open = false,
  defaultOpen,
  onOpenChange,
  modal = true,
  remountSeq,
  children,
}: DialogProps & { readonly remountSeq?: number }) {
  const outsideHandlerRef = useRef<((event: Event) => void) | undefined>(
    undefined,
  );

  return (
    <BaseDialogOutsideHandlerContext.Provider value={outsideHandlerRef}>
      <BaseDialogOpenContext.Provider value={Boolean(open)}>
        <BaseDialog.Root
          key={remountSeq}
          open={open}
          defaultOpen={defaultOpen}
          modal={modal}
          onOpenChange={(nextOpen, eventDetails) => {
            if (!nextOpen && eventDetails.reason === "outside-press") {
              const target = eventDetails.event?.target;
              // Parity with Radix baseline (`apps/web/src/components/ui/dialog.tsx`):
              // exempt only `[data-notice-host]`, NOT `[data-global-overlay]`.
              if (
                target instanceof Element &&
                target.closest("[data-notice-host]")
              ) {
                eventDetails.cancel();
                return;
              }
              const handler = outsideHandlerRef.current;
              if (handler) {
                const probe = buildOutsidePointerEvent(eventDetails.event);
                handler(probe);
                if (probe.defaultPrevented) {
                  eventDetails.cancel();
                  return;
                }
              }
            }
            onOpenChange?.(nextOpen);
          }}
        >
          {children}
        </BaseDialog.Root>
      </BaseDialogOpenContext.Provider>
    </BaseDialogOutsideHandlerContext.Provider>
  );
}

function InstrumentedBaseDialog(props: DialogProps) {
  const variant = resolveVariant();
  const cleanMeasure = import.meta.env.VITE_READING_CLEAN_MEASURE === "1";
  const { dialogInstanceId, remountSeq, remountDialog } = useDialogGeneration(
    Boolean(props.open),
    variant,
  );

  const ctx = useMemo(
    () => ({
      open: Boolean(props.open),
      dialogInstanceId,
      variant,
      cleanMeasure,
      remountDialog,
    }),
    [props.open, dialogInstanceId, variant, cleanMeasure, remountDialog],
  );

  return (
    <ReadingDialogContext.Provider value={ctx}>
      <BaseDialogCore {...props} remountSeq={remountSeq} />
    </ReadingDialogContext.Provider>
  );
}

function Dialog(props: DialogProps) {
  const cleanMeasure = import.meta.env.VITE_READING_CLEAN_MEASURE === "1";
  if (cleanMeasure) {
    return <BaseDialogCore {...props} />;
  }
  return <InstrumentedBaseDialog {...props} />;
}

type DialogPopupBaseProps = Omit<
  ComponentProps<typeof BaseDialog.Popup>,
  "initialFocus" | "children"
>;

type DialogContentProps = DialogPopupBaseProps & {
  children?: ReactNode;
  showCloseButton?: boolean;
  onOpenAutoFocus?: (event: Event) => void;
  onPointerDownOutside?: (event: Event) => void;
  initialFocus?: ComponentProps<typeof BaseDialog.Popup>["initialFocus"];
};

function DialogContent({
  className,
  children,
  showCloseButton = true,
  onOpenAutoFocus,
  onPointerDownOutside,
  initialFocus,
  ...props
}: DialogContentProps) {
  const { t } = useTranslation();
  const open = useContext(BaseDialogOpenContext);
  const cleanMeasure = import.meta.env.VITE_READING_CLEAN_MEASURE === "1";
  const outsideHandlerRef = useContext(BaseDialogOutsideHandlerContext);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const onOpenAutoFocusRef = useRef(onOpenAutoFocus);
  onOpenAutoFocusRef.current = onOpenAutoFocus;

  useEffect(() => {
    if (!outsideHandlerRef) return;
    outsideHandlerRef.current = onPointerDownOutside;
    return () => {
      if (outsideHandlerRef.current === onPointerDownOutside) {
        outsideHandlerRef.current = undefined;
      }
    };
  }, [outsideHandlerRef, onPointerDownOutside]);

  const hasOnOpenAutoFocus = Boolean(onOpenAutoFocus);
  const resolvedInitialFocus = useMemo(() => {
    if (initialFocus !== undefined) return initialFocus;
    if (!hasOnOpenAutoFocus) return undefined;
    return (interactionType: string) => {
      const handler = onOpenAutoFocusRef.current;
      if (handler) {
        const probe = new Event("openAutoFocus", { cancelable: true });
        handler(probe);
        if (probe.defaultPrevented) {
          const popupEl = popupRef.current;
          const active =
            typeof document !== "undefined" ? document.activeElement : null;
          if (popupEl && active && popupEl.contains(active)) {
            return false;
          }
          return popupEl;
        }
      }
      return interactionType === "touch" ? popupRef.current : true;
    };
  }, [initialFocus, hasOnOpenAutoFocus]);

  return (
    <BaseDialog.Portal>
      <BaseDialog.Backdrop
        data-state={open ? "open" : "closed"}
        className="ui-dialog-overlay fixed inset-0 z-50 bg-black/72 backdrop-blur-sm"
      />
      <BaseDialog.Popup
        ref={popupRef}
        data-slot="dialog-content"
        {...(!cleanMeasure ? { "data-exp-dialog-impl": "base-ui" } : {})}
        data-state={open ? "open" : "closed"}
        initialFocus={resolvedInitialFocus}
        className={cn(
          "ui-dialog-shell fixed left-[50%] top-[50%] z-50 grid w-[calc(100%-1rem)] max-w-lg translate-x-[-50%] translate-y-[-50%] gap-4 p-6",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <BaseDialog.Close
            data-slot="dialog-close"
            className="absolute right-3 top-3 z-10 flex size-10 items-center justify-center rounded-(--radius-control) border border-border/70 bg-background/90 text-muted-foreground shadow-sm backdrop-blur-sm transition-colors hover:bg-accent hover:text-accent-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none sm:right-4 sm:top-4 sm:size-8"
          >
            <X className="h-4 w-4" />
            <span className="sr-only">{t("common.close", "Close")}</span>
          </BaseDialog.Close>
        )}
      </BaseDialog.Popup>
    </BaseDialog.Portal>
  );
}

const DialogHeader = ({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "flex flex-col space-y-1.5 text-left",
      className,
      "min-w-0 pr-14",
    )}
    {...props}
  />
);

function DialogTitle({
  className,
  ...props
}: ComponentProps<typeof BaseDialog.Title>) {
  return (
    <BaseDialog.Title
      className={cn("ui-title text-lg leading-snug", className)}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: ComponentProps<typeof BaseDialog.Description>) {
  return (
    <BaseDialog.Description
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}

const DialogClose = BaseDialog.Close;

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
};
