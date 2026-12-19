import { lazy, useEffect, useState } from "react";
import { requestJson } from "../../api";

export const StressZeroFocusChip = lazy(() => import("./StressZeroFocusDialog.jsx").then((m) => ({ default: m.StressZeroFocusChip })));
export const StressZeroFocusDialog = lazy(() => import("./StressZeroFocusDialog.jsx").then((m) => ({ default: m.StressZeroFocusDialog })));
export const StressZeroPractice = lazy(() => import("./StressZeroTracker.jsx").then((m) => ({ default: m.StressZeroPractice })));
export const StressZeroHistory = lazy(() => import("./StressZeroTracker.jsx").then((m) => ({ default: m.StressZeroHistory })));

export function useStressZeroFocus({ accountId, active, signedOut, onSavedNotice }) {
  const [focus, setFocus] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setLoaded(false);
    setFocus("");
    setOpen(false);
    if (signedOut || !active) return undefined;
    let cancelled = false;
    requestJson("/api/stress-zero/profile")
      .then((result) => {
        if (cancelled) return;
        if (result.ok) {
          setFocus(result.body?.faith || "");
          setLoaded(true);
        }
      })
      .catch(() => { if (!cancelled) setLoaded(true); });
    return () => { cancelled = true; };
  }, [accountId, active, signedOut]);
  const handleSaved = (nextFocus) => {
    setFocus(nextFocus);
    setLoaded(true);
    setOpen(false);
    onSavedNotice?.(nextFocus ? "Updated your optional Stress Zero focus." : "Cleared your saved Stress Zero focus.");
  };
  return { focus, loaded, open, setOpen, handleSaved };
}
