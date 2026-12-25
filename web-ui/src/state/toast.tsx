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
const EXIT_MS = 140;
const MAX_TOASTS = 4;

export function ToastProvider({ children, closeLabel }: { children: ReactNode; closeLabel: string }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
    setItems((prev) => prev.map((item) => (item.id === id ? { ...item, closing: true } : item)));
    const exitTimer = setTimeout(() => {
      timers.current.delete(`exit:${id}`);
      setItems((prev) => prev.filter((item) => item.id !== id));
    }, EXIT_MS);
    timers.current.set(`exit:${id}`, exitTimer);
  }, []);

  const toast = useCallback((input: ToastInput | string) => {
    const normalized: ToastInput = typeof input === "string" ? { title: input } : input;
    const ms = normalized.durationMs ?? DEFAULT_MS;
    let activeId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setItems((prev) => {
      const existing = prev.find(
        (item) =>
          !item.closing &&
          item.title === normalized.title &&
          item.description === normalized.description &&
          (item.variant ?? "default") === (normalized.variant ?? "default"),
      );
      if (existing) {
        activeId = existing.id;
        return prev;
      }
      return [...prev.slice(-(MAX_TOASTS - 1)), { id: activeId, ...normalized }];
    });
    const prevTimer = timers.current.get(activeId);
    if (prevTimer) clearTimeout(prevTimer);
    if (ms > 0) {
      const timer = setTimeout(() => dismiss(activeId), ms);
      timers.current.set(activeId, timer);
    }
    return activeId;
  }, [dismiss]);

  useEffect(() => () => {
    for (const timer of timers.current.values()) clearTimeout(timer);
    timers.current.clear();
  }, []);

  const api = useMemo(() => ({ toast, dismiss }), [toast, dismiss]);
  return (
    <ToastContext.Provider value={api}>
      {children}
      <ToastViewport items={items} onDismiss={dismiss} closeLabel={closeLabel} />
    </ToastContext.Provider>
  );
}

/** Tier 1 notification hook for transient action feedback (Saved, Copied, Restored, Key cleared). */
export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used within ToastProvider");
  return ctx;
}
