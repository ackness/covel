import type { Ref } from "react";
import { Loader2, Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SeatRole } from "@covel/shared";
import { MAX_SAVE_NAME_LENGTH } from "@covel/shared/session";
import { Button } from "@/components/ui/button.js";

export type ModelLine =
  | { readonly kind: "ready"; readonly model: string }
  | { readonly kind: "unassigned" }
  | { readonly kind: "no-key" }
  | { readonly kind: "none" };

interface StartPanelProps {
  readonly isStarting: boolean;
  readonly canStart: boolean;
  readonly onStart: () => void;
  readonly startButtonRef?: Ref<HTMLButtonElement>;
  /** Optional note name the player gives the save they are about to start. */
  readonly saveName: string;
  readonly onSaveNameChange: (value: string) => void;
  readonly roles: readonly SeatRole[];
  readonly seatRole: SeatRole;
  readonly onSeatRoleChange: (role: SeatRole) => void;
  readonly model: ModelLine;
  /** Opens Settings → Models, the one place to change the model. */
  readonly onChangeModel: () => void;
  readonly customOpen: boolean;
  readonly onToggleCustom: () => void;
}

const ROLE_KEYS: Readonly<Record<SeatRole, string>> = {
  player: "Player",
  host: "Host",
  spectator: "Spectator",
};

/**
 * What a player needs to begin: Start, who they play as when there is a
 * choice, which model will run, and a way into the custom setup.
 */
export function StartPanel(props: StartPanelProps) {
  const { t } = useTranslation();
  const modelReady = props.model.kind === "ready";
  return (
    <section
      data-testid="start-panel"
      className="ui-prep-panel mb-6 overflow-hidden"
    >
      <div className="flex flex-col gap-4 px-4 py-4 sm:px-5 sm:py-5 lg:flex-row lg:items-start lg:justify-between lg:gap-6">
        <div className="flex min-w-0 flex-1 flex-col gap-3.5 sm:flex-row sm:items-start sm:gap-5">
          <Button
            ref={props.startButtonRef}
            type="button"
            size="lg"
            className="ui-prep-start-btn h-11 shrink-0 rounded-(--radius-control) px-7 text-[15px] font-semibold"
            disabled={!props.canStart}
            onClick={props.onStart}
          >
            {props.isStarting ? (
              <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
            ) : (
              <Play className="mr-1.5 h-4 w-4" />
            )}
            {props.isStarting
              ? t("session.startingGame", "Creating…")
              : t("session.startGame", "Start Game")}
          </Button>
          {props.roles.length > 1 && (
            <fieldset
              className="min-w-0 flex-1"
              disabled={props.isStarting}
              data-testid="seat-role"
            >
              <legend className="sr-only">{t("session.playAs")}</legend>
              <div className="flex flex-wrap items-center gap-2">
                {props.roles.map((role) => {
                  const selected = props.seatRole === role;
                  return (
                    <label
                      key={role}
                      className={`relative inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-(--radius-control) border px-3 py-1.5 text-[13px] leading-none transition-colors has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50 ${
                        selected
                          ? "border-primary/60 bg-primary/10 font-medium text-foreground"
                          : "border-(--rule-color) bg-(--surface-inset)/50 text-muted-foreground hover:border-(--rule-strong-color) hover:text-foreground"
                      }`}
                    >
                      <input
                        type="radio"
                        name="seat-role"
                        value={role}
                        checked={selected}
                        onChange={() => props.onSeatRoleChange(role)}
                        className="peer absolute inset-0 z-10 m-0 h-full w-full cursor-pointer opacity-0"
                      />
                      <span
                        aria-hidden="true"
                        className={`pointer-events-none flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
                          selected
                            ? "border-primary bg-primary"
                            : "border-muted-foreground/55 bg-background"
                        }`}
                      >
                        <span
                          className={`size-1.5 rounded-full bg-primary-foreground transition-transform ${
                            selected ? "scale-100" : "scale-0"
                          }`}
                        />
                      </span>
                      {t(`session.role${ROLE_KEYS[role]}`)}
                    </label>
                  );
                })}
              </div>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                {t(`session.role${ROLE_KEYS[props.seatRole]}Hint`)}
              </p>
            </fieldset>
          )}
        </div>

        <label className="flex w-full shrink-0 flex-col gap-1.5 text-xs font-medium text-muted-foreground lg:w-60 xl:w-68">
          {t("session.saveName")}
          <input
            type="text"
            className="ui-input-shell h-9.5 w-full px-3 text-sm font-normal text-foreground outline-none transition-colors placeholder:text-muted-foreground/75 focus:border-(--accent-primary)"
            maxLength={MAX_SAVE_NAME_LENGTH}
            placeholder={t("session.saveNamePlaceholder")}
            value={props.saveName}
            disabled={props.isStarting}
            onChange={(event) => props.onSaveNameChange(event.target.value)}
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-(--rule-color) bg-(--surface-inset)/35 px-4 py-3 sm:px-5">
        <p
          className={`flex min-w-0 items-start gap-2 text-[13px] leading-relaxed ${
            modelReady ? "text-muted-foreground" : "text-destructive"
          }`}
          role={modelReady ? undefined : "status"}
          data-testid="model-line"
        >
          <span
            aria-hidden="true"
            className={`mt-1.5 size-1.5 shrink-0 rounded-full ${
              modelReady ? "bg-(--accent-success)" : "bg-(--accent-danger)"
            }`}
          />
          <span className="min-w-0 flex-1">
            {props.model.kind === "ready"
              ? t("session.modelLineUsing", { model: props.model.model })
              : props.model.kind === "unassigned"
                ? t("session.modelLineUnassigned")
                : props.model.kind === "no-key"
                  ? t("session.modelLineNoKey")
                  : t("session.modelLineNone")}{" "}
            <Button
              type="button"
              variant="link"
              className="h-auto p-0 align-baseline text-[13px] font-medium"
              onClick={props.onChangeModel}
            >
              {props.model.kind === "ready"
                ? t("session.modelLineChange")
                : props.model.kind === "unassigned"
                  ? t("session.recoveryAiRoles")
                  : t("session.modelLineSetUp")}
            </Button>
          </span>
        </p>

        <p className="text-[13px] leading-relaxed text-muted-foreground">
          {props.customOpen
            ? t("session.customStartOpen")
            : t("session.recommendedSettings")}{" "}
          <Button
            type="button"
            variant="link"
            className="h-auto p-0 align-baseline text-[13px] font-medium"
            aria-expanded={props.customOpen}
            aria-controls="custom-start-content"
            onClick={props.onToggleCustom}
          >
            {props.customOpen
              ? t("session.customStartHide")
              : t("session.customStartShow")}
          </Button>
        </p>
      </div>
    </section>
  );
}
