import {
  Fragment,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { ArrowRight, Pencil, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TurnNodeSummary } from "@covel/shared/branch";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { branchChildren } from "@/lib/branch-tree.js";
import { isImeComposing } from "@/lib/ime-composition.js";
import { useSession } from "@/stores/session-store.js";
import type { SessionActions } from "@/stores/session-store/context.js";

interface RouteRowProps {
  node: TurnNodeSummary;
  route: string | undefined;
  current: boolean;
  disabled: boolean;
  onSwitch: SessionActions["switchBranch"];
  onRename: SessionActions["renameBranchNode"];
  onDelete: SessionActions["deleteBranchNode"];
}

function RouteRow({
  node,
  route,
  current,
  disabled,
  onSwitch,
  onRename,
  onDelete,
}: RouteRowProps) {
  const { t } = useTranslation();
  const [label, setLabel] = useState<string | null>(null);
  const inputId = useId();
  const renameButton = useRef<HTMLButtonElement>(null);
  const root = node.parentNodeId === null;
  const turn = t(root ? "session.branches.opening" : "session.branches.turn", {
    turn: node.logicalTurn,
  });
  const preview = node.inputSummary?.content;
  const name = [turn, route, node.label].filter(Boolean).join(" · ");
  const closeEditor = () => {
    setLabel(null);
    renameButton.current?.focus();
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (label === null || disabled) return;
    if (await onRename(node.id, label.trim() || null)) closeEditor();
  };
  const control = "size-8 pointer-coarse:size-11";
  return (
    <li
      className="relative min-w-0 pb-4"
      aria-current={current ? "step" : undefined}
    >
      <span
        aria-hidden="true"
        className={`absolute top-3 left-[-1.05rem] size-2.5 rounded-full border border-border ${current ? "bg-primary" : "bg-background"}`}
      />
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="text-sm font-medium">{turn}</span>
            {route && (
              <span className="text-xs text-muted-foreground">{route}</span>
            )}
            {current && (
              <span className="text-xs font-medium text-primary">
                {t("session.branches.current")}
              </span>
            )}
          </div>
          {node.label && (
            <p className="wrap-break-word text-sm">{node.label}</p>
          )}
          {preview && (
            <p className="line-clamp-2 text-sm text-muted-foreground">
              {preview}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {!current && (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className={control}
              disabled={disabled}
              aria-label={t("session.branches.switchAria", { name })}
              title={t("session.branches.switch")}
              onClick={() => void onSwitch(node.id)}
            >
              <ArrowRight aria-hidden="true" />
            </Button>
          )}
          {!root && (
            <>
              <Button
                ref={renameButton}
                type="button"
                size="icon-sm"
                variant="ghost"
                className={control}
                disabled={disabled}
                aria-expanded={label !== null}
                aria-label={t("session.branches.renameAria", { name })}
                title={t("session.branches.rename")}
                onClick={() => setLabel(node.label ?? "")}
              >
                <Pencil aria-hidden="true" />
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className={control}
                disabled={disabled}
                aria-label={t("session.branches.deleteAria", { name })}
                title={t("session.branches.delete")}
                onClick={() => void onDelete(node.id)}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </>
          )}
        </div>
      </div>
      {label !== null && (
        <form
          className="mt-2 flex flex-wrap items-center gap-2"
          onSubmit={(event) => void submit(event)}
        >
          <label className="sr-only" htmlFor={inputId}>
            {t("session.branches.renameAria", { name })}
          </label>
          <input
            ref={(element) => {
              if (element && document.activeElement === renameButton.current)
                element.focus();
            }}
            id={inputId}
            data-branch-rename-input=""
            className="h-9 min-w-32 flex-1 rounded-(--radius-control) border border-input bg-background px-2 text-sm pointer-coarse:min-h-11"
            maxLength={256}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event)) {
                // Safari's final candidate key can otherwise submit the form.
                if (event.key === "Enter" && !event.nativeEvent.isComposing)
                  event.preventDefault();
                return;
              }
              if (
                event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey
              )
                return;
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              } else if (event.key === "Escape" && !disabled) {
                event.preventDefault();
                event.stopPropagation();
                closeEditor();
              }
            }}
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            disabled={disabled}
            onClick={closeEditor}
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            size="sm"
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            disabled={disabled}
          >
            {t("common.save")}
          </Button>
        </form>
      )}
    </li>
  );
}

interface SessionBranchesDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenSnapshots: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}

function BranchTreeContent() {
  const { t } = useTranslation();
  const {
    state,
    switchBranch,
    renameBranchNode,
    deleteBranchNode,
    refreshBranches,
  } = useSession();
  const tree = state.branchTree;
  const nodes = tree?.nodes ?? [];
  const children = branchChildren(nodes);
  const disabled = state.executing || state.branchSwitching;
  const renderLine = (start: TurnNodeSummary, route?: string): ReactNode[] => {
    const result: ReactNode[] = [];
    let next: TurnNodeSummary | undefined = start;
    while (next) {
      const node: TurnNodeSummary = next;
      const siblings = children.get(node.id) ?? [];
      result.push(
        <RouteRow
          key={node.id}
          node={node}
          route={node === start ? route : undefined}
          current={node.id === tree?.activeNodeId}
          disabled={disabled}
          onSwitch={switchBranch}
          onRename={renameBranchNode}
          onDelete={deleteBranchNode}
        />,
      );
      if (siblings.length > 1) {
        result.push(
          <li key={`split-${node.id}`} className="pl-2">
            <ol className="border-l border-border pl-3">
              {siblings.map((child, index) => (
                <Fragment key={child.id}>
                  {renderLine(
                    child,
                    t("session.branches.routePill", {
                      current: index + 1,
                      total: siblings.length,
                    }),
                  )}
                </Fragment>
              ))}
            </ol>
          </li>,
        );
        break;
      }
      next = siblings[0];
    }
    return result;
  };
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-5">
      {nodes.length ? (
        <ol className="ml-1 border-l border-border pl-3">
          {nodes
            .filter((node) => node.parentNodeId === null)
            .map((root) => (
              <Fragment key={root.id}>{renderLine(root)}</Fragment>
            ))}
        </ol>
      ) : (
        <div className="space-y-2 text-sm text-muted-foreground">
          <p>
            {t(
              tree ? "session.branches.empty" : "session.branches.unavailable",
            )}
          </p>
          {!tree && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              onClick={() => void refreshBranches()}
            >
              {t("session.retry")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function SessionBranchesDrawer({
  open,
  onOpenChange,
  onOpenSnapshots,
  onCloseAutoFocus,
}: SessionBranchesDrawerProps) {
  const { t } = useTranslation();
  const titleRef = useRef<HTMLHeadingElement>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="session-branches-drawer"
        className="inset-y-0 right-0 top-0 left-auto flex h-dvh w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none p-0 sm:w-[clamp(26rem,38vw,40rem)] pointer-coarse:*:data-[slot=dialog-close]:size-11"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          titleRef.current?.focus();
        }}
        onEscapeKeyDown={(event) => {
          if (
            isImeComposing(event) ||
            (event.target instanceof HTMLElement &&
              event.target.hasAttribute("data-branch-rename-input"))
          ) {
            event.preventDefault();
          }
        }}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader className="border-b border-border p-5 pr-16 text-left">
          <DialogTitle ref={titleRef} tabIndex={-1}>
            {t("session.branches.menuLabel")}
          </DialogTitle>
          <DialogDescription>
            {t("session.branches.description")}
          </DialogDescription>
        </DialogHeader>
        <BranchTreeContent />
        <div className="border-t border-border p-5 text-sm text-muted-foreground">
          <p>{t("session.branches.footer")}</p>
          <Button
            type="button"
            variant="link"
            className="min-h-6 px-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            onClick={() => {
              onOpenChange(false);
              onOpenSnapshots();
            }}
          >
            {t("session.menuSnapshots")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
