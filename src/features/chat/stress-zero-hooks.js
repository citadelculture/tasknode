import { lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Lightbulb, Sparkles, Wind } from "lucide-react";
import { requestJson } from "../../api";

export const StressZeroFocusChip = lazy(() => import("./StressZeroFocusDialog.jsx").then((m) => ({ default: m.StressZeroFocusChip })));
export const StressZeroFocusDialog = lazy(() => import("./StressZeroFocusDialog.jsx").then((m) => ({ default: m.StressZeroFocusDialog })));
export const StressZeroStartPanel = lazy(() => import("./StressZeroTracker.jsx").then((m) => ({ default: m.StressZeroStartPanel })));
export const StressZeroSessionBar = lazy(() => import("./StressZeroTracker.jsx").then((m) => ({ default: m.StressZeroSessionBar })));

export const STRESS_ZERO_STARTERS = [
  { icon: Wind, text: "My current stress is 7/10. Here is the thought I want to work down to 2/10: " },
  { icon: Sparkles, text: "Start a Stress Zero session — help me list my stressful thoughts and set a target stress level (0-10) for each." },
  { icon: Lightbulb, text: "I want to set an intention, name one gratitude, and then work my main stressful thought down to its target level." },
];

const EMPTY_STATE = {
  thought: "",
  startStress: null,
  currentStress: null,
  targetStress: null,
  overallStress: null,
  scoreHistory: [],
  workedThoughts: [],
};

function clampScore(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(10, Math.round(n))) : null;
}

function summarizeThought(text = "") {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > 140 ? `${clean.slice(0, 137)}...` : clean;
}

function hydrateFromTurns(turns = []) {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const saved = turns[i]?.metadata?.stressZero;
    if (saved && typeof saved === "object") {
      return {
        thought: typeof saved.thought === "string" ? saved.thought : "",
        startStress: clampScore(saved.startStress),
        currentStress: clampScore(saved.currentStress),
        targetStress: clampScore(saved.targetStress),
        overallStress: clampScore(saved.overallStress),
        scoreHistory: Array.isArray(saved.scoreHistory)
          ? saved.scoreHistory.map(clampScore).filter((v) => v !== null).slice(-20)
          : [],
        workedThoughts: Array.isArray(saved.workedThoughts)
          ? saved.workedThoughts.slice(-20).map((item) => ({
              text: String(item?.text || "").slice(0, 200),
              from: clampScore(item?.from),
              to: clampScore(item?.to),
              now: clampScore(item?.now),
            }))
          : [],
      };
    }
  }
  return null;
}

export function useStressZeroFocus({ accountId, active, signedOut, onSavedNotice }) {
  const [focus, setFocus] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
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

export function useStressZeroSession({ conversationId = "", turns = [], active = false } = {}) {
  const [state, setState] = useState(EMPTY_STATE);
  const [expanded, setExpanded] = useState(true);
  const hydratedKeyRef = useRef("");

  const threadIsStressZero = useMemo(
    () => turns.some((t) => t?.metadata?.chatPersona === "stress-zero" || Boolean(t?.metadata?.stressZero)),
    [turns]
  );

  useEffect(() => {
    const hydrated = hydrateFromTurns(turns);
    const sig = `${conversationId}:${turns.length}:${hydrated ? JSON.stringify(hydrated) : "none"}`;
    if (hydratedKeyRef.current === sig) return;
    if (hydrated) {
      hydratedKeyRef.current = sig;
      setState(hydrated);
    } else if (turns.length === 0) {
      hydratedKeyRef.current = sig;
      setState(EMPTY_STATE);
    }
  }, [conversationId, turns]);

  const setCurrentStress = useCallback((value) => {
    setState((prev) => ({
      ...prev,
      currentStress: value,
      startStress: prev.startStress === null ? value : prev.startStress,
    }));
  }, []);

  const setTargetStress = useCallback((value) => {
    setState((prev) => ({ ...prev, targetStress: value }));
  }, []);

  const setOverallStress = useCallback((value) => {
    setState((prev) => ({ ...prev, overallStress: value }));
  }, []);

  const finishThought = useCallback(() => {
    setState((prev) => {
      const hasAny = prev.thought.trim() || prev.currentStress !== null || prev.targetStress !== null;
      const entry = hasAny
        ? {
            text: prev.thought.trim() || "Worked thought",
            from: prev.startStress ?? prev.currentStress,
            to: prev.targetStress,
            now: prev.currentStress,
          }
        : null;
      return {
        ...prev,
        thought: "",
        startStress: null,
        currentStress: null,
        targetStress: null,
        scoreHistory: [],
        workedThoughts: entry ? [...prev.workedThoughts.slice(-19), entry] : prev.workedThoughts,
      };
    });
  }, []);

  const buildTurnPayload = useCallback((submittedText = "") => {
    if (!active && !threadIsStressZero) return undefined;
    const thought = state.thought.trim() || summarizeThought(submittedText);
    const startStress = state.startStress ?? state.currentStress;
    const nextHistory = state.currentStress !== null
      ? [...state.scoreHistory, state.currentStress].slice(-20)
      : state.scoreHistory;
    const snapshot = {
      thought,
      startStress,
      currentStress: state.currentStress,
      targetStress: state.targetStress,
      overallStress: state.overallStress,
      scoreHistory: nextHistory,
      workedThoughts: state.workedThoughts,
    };
    setState((prev) => ({ ...prev, thought, startStress, scoreHistory: nextHistory }));
    return snapshot;
  }, [active, state, threadIsStressZero]);

  return {
    state,
    expanded,
    setExpanded,
    threadIsStressZero,
    setCurrentStress,
    setTargetStress,
    setOverallStress,
    finishThought,
    buildTurnPayload,
  };
}
