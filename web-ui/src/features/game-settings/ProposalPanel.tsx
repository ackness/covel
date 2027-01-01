import type { Json } from "#kernel";
import type { Proposal } from "#contracts/propose";
import { Sparkles, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { postApi } from "@/api/client.ts";
import { PanelSection, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { proposalCards } from "@/lib/headless.ts";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

export function ProposalPanel({
  gameId,
  seen,
  onCall,
  onDone,
  onSetupModels,
  onDirtyChange,
}: {
  gameId: string;
  seen: number;
  onCall: (name: string, input: Json, at?: number, signal?: AbortSignal) => Promise<{ ok: true; value: Json } | { ok: false; code: string; message: string }>;
  onDone: () => void;
  onSetupModels?: () => Promise<void> | void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { info, language, t } = useApp();
  const { toast } = useToast();

  const [wish, setWish] = useState("");
  const [working, setWorking] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [confirming, setConfirming] = useState(false);
  const workingRef = useRef(false);
  const stoppingRef = useRef(false);
  const confirmingRef = useRef(false);
  const reviewAcRef = useRef<AbortController | null>(null);

  useEffect(() => () => { reviewAcRef.current?.abort(); }, []);

  useEffect(() => {
    onDirtyChange?.(Boolean(wish.trim() || proposal));
    return () => onDirtyChange?.(false);
  }, [wish, proposal, onDirtyChange]);

  if (!info) return null;

  if (!info.hasModel) {
    const canSetup = info.canEditModels || (info.publicModels?.allowed.length ?? 0) > 0;
    return (
      <PanelSection
        title={t("review")}
        action={canSetup && onSetupModels ? <Button variant="secondary" size="xs" onClick={() => void onSetupModels()}>{t("setup_models")}</Button> : undefined}
      >
        <p className="text-xs text-muted-foreground">{t(canSetup ? "no_model_ui" : "no_model_demo")}</p>
      </PanelSection>
    );
  }

  const handleReview = async () => {
    if (!wish.trim() || workingRef.current) return;
    workingRef.current = true;
    stoppingRef.current = false;
    const ac = new AbortController();
    reviewAcRef.current = ac;
    setWorking(true);
    setStopping(false);
    setErrorMsg("");
    setProposal(null);
    const res = await onCall("propose@1/propose", { text: wish.trim() }, seen, ac.signal);
    if (reviewAcRef.current === ac) reviewAcRef.current = null;
    workingRef.current = false;
    stoppingRef.current = false;
    setWorking(false);
    setStopping(false);
    if (!res.ok) {
      setErrorMsg(res.message || t(res.code));
      return;
    }
    const next = res.value as Proposal;
    const cards = proposalCards(next.add, info.plugins, language);
    if (cards.length === 0) {
      setErrorMsg(next.note ?? t("invalid_input"));
      return;
    }
    setProposal(next);
  };

  const handleStop = async () => {
    if (!workingRef.current || stoppingRef.current) return;
    stoppingRef.current = true;
    setStopping(true);
    setErrorMsg("");
    const res = await postApi<null>(`/games/${encodeURIComponent(gameId)}/stop`, null);
    if (!workingRef.current) {
      stoppingRef.current = false;
      setStopping(false);
      return;
    }
    if (res && typeof res === "object" && "ok" in res && !res.ok) {
      stoppingRef.current = false;
      setStopping(false);
      setErrorMsg(res.error.message || t(res.error.code));
      return;
    }
    reviewAcRef.current?.abort();
  };

  const handleConfirm = async () => {
    if (!proposal || confirmingRef.current) return;
    confirmingRef.current = true;
    setConfirming(true);
    setErrorMsg("");
    const res = await onCall("kernel@1/change", { add: proposal.add }, seen);
    confirmingRef.current = false;
    setConfirming(false);
    if (res.ok) {
      setProposal(null);
      setWish("");
      onDirtyChange?.(false);
      toast({ title: t("saved"), variant: "success" });
      onDone();
    } else {
      setErrorMsg(res.message || t(res.code));
    }
  };

  const cards = proposal ? proposalCards(proposal.add, info.plugins, language) : [];

  return (
    <PanelSection title={t("review")}>
      {proposal ? (
        <div className="space-y-3">
          {cards.map((card, idx) => (
            <SurfaceCard key={idx} className="space-y-1.5 py-2.5">
              <strong className="text-sm font-semibold text-foreground">{card.title}</strong>
              {card.rows.length > 0 ? (
                <div className="space-y-1 pt-1">
                  {card.rows.map((r, rIdx) => (
                    <div key={rIdx} className="flex items-baseline justify-between gap-2 text-xs">
                      <span className="text-muted-foreground">{r.name}</span>
                      <span className="text-foreground">{r.value}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </SurfaceCard>
          ))}
          {errorMsg ? <Alert variant="destructive">{errorMsg}</Alert> : null}
          <div className="flex items-center justify-end gap-2">
            <Button variant="secondary" size="sm" disabled={confirming} onClick={() => setProposal(null)}>
              {t("cancel")}
            </Button>
            <Button variant="primary" size="sm" loading={confirming} onClick={() => void handleConfirm()}>
              {t("confirm")}
            </Button>
          </div>
        </div>
      ) : (
        <form
          className="space-y-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            void handleReview();
          }}
        >
          <Textarea
            autoGrow
            rows={3}
            value={wish}
            disabled={working}
            placeholder={t("wish")}
            aria-label={t("wish")}
            onChange={(e) => setWish(e.target.value)}
          />
          {errorMsg ? <Alert variant="destructive">{errorMsg}</Alert> : null}
          <div className="flex items-center justify-end gap-2">
            {working ? (
              <Button variant="destructive" size="sm" loading={stopping} onClick={() => void handleStop()}>
                <Square aria-hidden="true" />
                {t("stop")}
              </Button>
            ) : null}
            <Button type="submit" variant="primary" size="sm" loading={working} disabled={!wish.trim()}>
              <Sparkles aria-hidden="true" />
              {t("review")}
            </Button>
          </div>
        </form>
      )}
    </PanelSection>
  );
}
