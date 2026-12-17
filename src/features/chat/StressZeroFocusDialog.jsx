import { useEffect, useState } from "react";
import { Lightbulb, Lock, Pencil, Sparkles, Wind, X } from "lucide-react";
import { requestJson } from "../../api";
import "./stress-zero-chat.css";

export const STRESS_ZERO_STARTERS = [
  { icon: Wind, text: "My current stress is 7/10. Here is the thought I want to work down to 2/10: " },
  { icon: Sparkles, text: "Start a Stress Zero session — help me list my stressful thoughts and set a target stress level (0-10) for each." },
  { icon: Lightbulb, text: "I want to set an intention, name one gratitude, and then work my main stressful thought down to its target level." },
];

export function StressZeroFocusChip({ focus = "", onOpen }) {
  return (
    <button
      aria-label={focus ? "Edit Stress Zero focus" : "Set optional Stress Zero focus"}
      className="stress-zero-focus-chip"
      onClick={onOpen}
      title={focus ? `Focus: ${focus}` : "Set or edit optional guiding focus"}
      type="button"
    >
      <Pencil size={11} strokeWidth={2.2} />
      <span>{focus ? "Edit focus" : "Optional focus"}</span>
    </button>
  );
}

export function StressZeroEmptyMeta({ focus = "", loaded = false, onOpen, signedOut = false }) {
  return (
    <div className="stress-zero-empty-meta">
      <p className="stress-zero-empty-sub">
        Set a current stress level (0–10) and target stress level (0–10) for each thought, then work it down to zero. Saved to chat history and Task Node memory.
      </p>
      {!signedOut && loaded && (
        <div className="stress-zero-focus-banner">
          <span className="stress-zero-focus-text">
            {focus ? <><strong>Focus:</strong> {focus}</> : "No saved focus set — bring whatever focus you want in chat."}
          </span>
          <button className="stress-zero-focus-edit" onClick={onOpen} type="button">
            {focus ? "Edit / Clear" : "Set focus"}
          </button>
        </div>
      )}
    </div>
  );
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

export function StressZeroFocusDialog({ initialFocus = "", onCancel, onSaved, open }) {
  const [draft, setDraft] = useState(initialFocus);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    setDraft(initialFocus || "");
    setError("");
    const closeOnEscape = (event) => {
      if (event.key === "Escape" && !saving) onCancel?.();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [initialFocus, onCancel, open, saving]);

  if (!open) return null;

  async function save(nextText) {
    setSaving(true);
    setError("");
    try {
      const result = await requestJson("/api/stress-zero/profile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ faith: String(nextText || "").trim() }),
      });
      if (!result.ok) {
        throw new Error(result.body?.message || `Stress Zero focus update returned HTTP ${result.status}.`);
      }
      onSaved?.(result.body?.faith || "");
    } catch (saveError) {
      setError(saveError?.message || "Your Stress Zero focus could not be updated.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="dialog-backdrop i-ching-setup-backdrop" role="presentation">
      <section
        aria-labelledby="stress-zero-focus-title"
        aria-modal="true"
        className="login-dialog i-ching-setup-dialog"
        role="dialog"
      >
        <button
          aria-label="Close Stress Zero focus"
          className="dialog-close"
          disabled={saving}
          onClick={() => onCancel?.()}
          type="button"
        >
          <X size={19} strokeWidth={1.8} />
        </button>
        <div className="i-ching-setup-mark">
          <Wind size={18} strokeWidth={1.9} />
          <span>Stress Zero</span>
        </div>
        <h2 id="stress-zero-focus-title">Optional guiding focus</h2>
        <p>
          Optional background lens for Stress Zero chats (for example, what you are grounded in or optimizing for).
          Edit or clear this anytime. Stress Zero will never assume it is true if you leave it blank or steer elsewhere in chat.
        </p>
        <form
          className="i-ching-setup-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save(draft);
          }}
        >
          <label>
            <span>Guiding focus (optional)</span>
            <textarea
              className="stress-zero-focus-textarea"
              disabled={saving}
              maxLength={4000}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="Leave blank, or write what you want to stay grounded in..."
              rows={4}
              value={draft}
            />
          </label>
          <div className="i-ching-private-note">
            <Lock size={14} strokeWidth={1.9} />
            <span>Private to your Task Node account. Editable or clearable anytime.</span>
          </div>
          {error && <div className="i-ching-setup-error" role="alert">{error}</div>}
          <div className="i-ching-setup-actions">
            <button
              className="i-ching-cancel-button"
              disabled={saving}
              onClick={() => onCancel?.()}
              type="button"
            >
              Cancel
            </button>
            {Boolean(initialFocus || draft.trim()) && (
              <button
                className="i-ching-cancel-button"
                disabled={saving}
                onClick={() => void save("")}
                type="button"
              >
                Clear focus
              </button>
            )}
            <button
              className="continue-button"
              disabled={saving}
              type="submit"
            >
              {saving ? "Saving..." : "Save focus"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
