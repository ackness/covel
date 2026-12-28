import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ToastViewport, type ToastItem, type ToastVariant } from "@/components/ui/toast.tsx";

export type ToastInput = {
  title: string;
  description?: string;
  variant?: ToastVariant;
  durationMs?: number;
};

type ToastApi = {
  toast: (input: ToastInput | string) => string;
  dismiss: (id: string) => void;
};

const ToastContext = createContext<ToastApi | null>(null);
const DEFAULT_MS = 4500;
const RESUME_MIN_MS = 600;
const EXIT_MS = 140;
const MAX_TOASTS = 4;

type TimerMeta = {
  remainingMs: number;
  startedAt: number | null;
  hovered: boolean;
  focused: boolean;
};

export function ToastProvider({ children, closeLabel }: { children: ReactNode; closeLabel: string }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const itemsRef = useRef<ToastItem[]>([]);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const metaRef = useRef(new Map<string, TimerMeta>());

  const clearTimer = useCallback((key: string) => {
    const timer = timers.current.get(key);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(key);
    }
  }, []);

  const updateItems = useCallback((next: ToastItem[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  const dismiss = useCallback((id: string) => {
    const target = itemsRef.current.find((item) => item.id === id);
    if (!target || target.closing || timers.current.has(`exit:${id}`)) return;
    clearTimer(id);
    metaRef.current.delete(id);
    updateItems(itemsRef.current.map((item) => (item.id === id ? { ...item, closing: true } : item)));
    const exitTimer = setTimeout(() => {
      timers.current.delete(`exit:${id}`);
      updateItems(itemsRef.current.filter((item) => item.id !== id));
    }, EXIT_MS);
    timers.current.set(`exit:${id}`, exitTimer);
  }, [clearTimer, updateItems]);

  const scheduleAutoDismiss = useCallback((id: string, ms: number) => {
    clearTimer(id);
    if (ms <= 0) return;
    const meta = metaRef.current.get(id);
    if (!meta || meta.hovered || meta.focused) return;
    meta.startedAt = Date.now();
    const timer = setTimeout(() => dismiss(id), ms);
    timers.current.set(id, timer);
  }, [clearTimer, dismiss]);

  const setHold = useCallback((id: string, kind: "hovered" | "focused", active: boolean) => {
    const meta = metaRef.current.get(id);
    const target = itemsRef.current.find((item) => item.id === id);
    if (!meta || !target || target.closing) return;
    const wasHeld = meta.hovered || meta.focused;
    meta[kind] = active;
    const isHeld = meta.hovered || meta.focused;
    if (!wasHeld && isHeld) {
      clearTimer(id);
      if (meta.startedAt !== null) {
        const elapsed = Date.now() - meta.startedAt;
        meta.remainingMs = Math.max(RESUME_MIN_MS, meta.remainingMs - elapsed);
        meta.startedAt = null;
      }
    } else if (wasHeld && !isHeld && meta.remainingMs > 0) {
      scheduleAutoDismiss(id, meta.remainingMs);
    }
  }, [clearTimer, scheduleAutoDismiss]);

  const toast = useCallback((input: ToastInput | string) => {
    const normalized: ToastInput = typeof input === "string" ? { title: input } : input;
    const ms = normalized.durationMs ?? DEFAULT_MS;
    const variant = normalized.variant ?? "default";
    const existing = itemsRef.current.find(
      (item) =>
        !item.closing &&
        item.title === normalized.title &&
        item.description === normalized.description &&
        (item.variant ?? "default") === variant,
    );
    const activeId = existing ? existing.id : `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    if (!existing) {
      const current = itemsRef.current;
      const evicted = current.length >= MAX_TOASTS ? current.slice(0, current.length - (MAX_TOASTS - 1)) : [];
      for (const old of evicted) {
        clearTimer(old.id);
        clearTimer(`exit:${old.id}`);
        metaRef.current.delete(old.id);
      }
      updateItems([...current.slice(-(MAX_TOASTS - 1)), { id: activeId, ...normalized }]);
    }
    const prevMeta = metaRef.current.get(activeId);
    metaRef.current.set(activeId, {
      remainingMs: ms,
      startedAt: null,
      hovered: prevMeta?.hovered ?? false,
      focused: prevMeta?.focused ?? false,
    });
    if (ms > 0) scheduleAutoDismiss(activeId, ms);
    else clearTimer(activeId);
    return activeId;
  }, [clearTimer, scheduleAutoDismiss, updateItems]);

  useEffect(() => () => {
    for (const timer of timers.current.values()) clearTimeout(timer);
    timers.current.clear();
    metaRef.current.clear();
  }, []);

  const api = useMemo(() => ({ toast, dismiss }), [toast, dismiss]);
  return (
    <ToastContext.Provider value={api}>
      {children}
      <ToastViewport
        items={items}
        onDismiss={dismiss}
        onPause={(id, kind) => setHold(id, kind, true)}
        onResume={(id, kind) => setHold(id, kind, false)}
        closeLabel={closeLabel}
      />
    </ToastContext.Provider>
  );
}

/** Tier 1 notification hook for transient action feedback (Saved, Copied, Restored, Key cleared). */
export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used within ToastProvider");
  return ctx;
}
