import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { withLanguage } from "@/api/client.ts";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";
import type { GameSession, GameSessionSnapshot } from "./session.ts";

type Recording = { target: string; controller: AbortController; recorder?: MediaRecorder; text?: string };
const formats = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg", "audio/mp4"];

export function useVoiceInput(encodedId: string, session: GameSession, snap: GameSessionSnapshot, input: RefObject<HTMLTextAreaElement | null>) {
  const { language, t } = useApp();
  const { toast } = useToast();
  const [voiceState, setVoiceState] = useState<"idle" | "requesting" | "recording" | "transcribing">("idle");
  const active = useRef<Recording | null>(null);
  const cancel = useCallback(() => {
    const current = active.current;
    active.current = null;
    current?.controller.abort();
    const recorder = current?.recorder;
    if (!recorder) return;
    recorder.onstop = recorder.ondataavailable = recorder.onerror = null;
    if (recorder.state === "recording") try { recorder.stop(); } catch {}
    recorder.stream.getTracks().forEach((track) => track.stop());
  }, []);

  useLayoutEffect(() => {
    setVoiceState("idle");
    return cancel;
  }, [encodedId, cancel]);

  // A language switch replaces the session but keeps the same turn and edit target.
  const target = JSON.stringify([encodedId, snap.seen, snap.editing?.seq]);
  useLayoutEffect(() => {
    const recording = active.current;
    if (!recording || !snap.views || snap.sending || snap.working) return;
    if (recording.target !== target) {
      cancel();
      setVoiceState("idle");
      return;
    }
    if (!recording.text) return;
    active.current = null;
    session.setDraft([session.getSnapshot().draft.trim(), recording.text].filter(Boolean).join(" "));
    input.current?.focus();
  }, [target, voiceState, snap.views, snap.sending, snap.working, session, input, cancel]);

  async function toggleVoiceInput() {
    if (voiceState === "recording") { active.current?.recorder?.stop(); return; }
    if (voiceState !== "idle" || active.current) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      toast({ title: t("voice_mic_denied"), variant: "warning" });
      return;
    }
    const recording: Recording = { target, controller: new AbortController() };
    active.current = recording;
    const { signal } = recording.controller;
    const failed = (description?: string) => {
      if (signal.aborted) return;
      cancel();
      setVoiceState("idle");
      toast({ title: t("voice_failed"), description, variant: "destructive" });
    };
    setVoiceState("requesting");
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch {
      if (!signal.aborted) {
        active.current = null;
        setVoiceState("idle");
        toast({ title: t("voice_mic_denied"), variant: "warning" });
      }
      return;
    }
    const release = () => stream.getTracks().forEach((track) => track.stop());
    if (signal.aborted) return release();
    try {
      const mime = formats.find((m) => MediaRecorder.isTypeSupported(m));
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      const chunks: Blob[] = [];
      recording.recorder = rec;
      rec.onerror = () => failed();
      rec.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      rec.onstop = async () => {
        release();
        recording.recorder = undefined;
        if (signal.aborted) return;
        const blob = new Blob(chunks, { type: rec.mimeType || mime || "application/octet-stream" });
        if (!blob.size) return failed();
        setVoiceState("transcribing");
        try {
          const res = await fetch(withLanguage("/transcribe", language), { method: "POST", headers: { "content-type": blob.type }, body: blob, signal });
          const data = await res.json() as { ok?: boolean; text?: string; error?: { message?: string } };
          if (signal.aborted) return;
          if (!res.ok || !data.ok) return failed(data.error?.message);
          recording.text = data.text?.trim();
          if (!recording.text) active.current = null;
          setVoiceState("idle");
        } catch { failed(); }
      };
      rec.start();
      setVoiceState("recording");
    } catch {
      if (!recording.recorder) release();
      failed();
    }
  }

  return { voiceState, toggleVoiceInput };
}
