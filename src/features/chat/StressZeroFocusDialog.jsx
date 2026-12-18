import { useEffect, useState } from "react";
import { Lock, Pencil, Wind, X } from "lucide-react";
import { requestJson } from "../../api";
import "./stress-zero-chat.css";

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
