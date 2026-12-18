import { Check, ChevronDown, ChevronUp, Pencil, Plus, Wind } from "lucide-react";
import "./stress-zero-chat.css";

const SCALE = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

function ScoreRow({ label, hint, value, onPick, highlightZero = false }) {
  return (
    <div className="sz-tracker-row">
      <div className="sz-tracker-label">
        <span>{label}</span>
        {hint && <small>{hint}</small>}
      </div>
      <div className="sz-scale" role="radiogroup" aria-label={label}>
        {SCALE.map((n) => {
          const active = value === n;
          const isZero = highlightZero && n === 0 && active;
          return (
            <button
              aria-checked={active}
              className={`sz-scale-btn${active ? " is-active" : ""}${isZero ? " is-zero" : ""}`}
              key={n}
              onClick={() => onPick(active ? null : n)}
              role="radio"
              type="button"
            >
              {n}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function StressZeroStartPanel({ focus = "", focusLoaded = false, onOpenFocus, session, signedOut = false }) {
  const { state, setCurrentStress, setTargetStress, setOverallStress } = session;
  const reached = state.currentStress !== null && state.targetStress !== null && state.currentStress <= state.targetStress;

  return (
    <section className="sz-panel sz-start-panel" aria-label="Stress Zero session setup">
      <div className="sz-panel-head">
        <div className="sz-panel-title">
          <Wind size={16} strokeWidth={2} />
          <span>Stress Zero</span>
          <small>Persisted to chat history &amp; Task Node memory</small>
        </div>
        {!signedOut && focusLoaded && (
          <button className="sz-focus-btn" onClick={onOpenFocus} type="button">
            <Pencil size={12} strokeWidth={2} />
            <span>{focus ? "Edit / Clear focus" : "Set optional focus"}</span>
          </button>
        )}
      </div>
      {!signedOut && focusLoaded && focus && (
        <div className="sz-focus-line">
          <span className="sz-focus-label">Focus</span>
          <span className="sz-focus-value">{focus}</span>
        </div>
      )}
      <p className="sz-panel-sub">
        Pick your current stress level and target stress level (0–10) for the first thought, then type it below.
      </p>
      <div className="sz-tracker-rows">
        <ScoreRow label="Thought stress now" hint="0 = calm, 10 = peak" value={state.currentStress} onPick={setCurrentStress} />
        <ScoreRow label="Target stress it merits" hint="where you want this thought" value={state.targetStress} onPick={setTargetStress} />
        <ScoreRow label="Overall stress now" hint="goal: 0" value={state.overallStress} onPick={setOverallStress} highlightZero />
      </div>
      {(state.currentStress !== null || state.targetStress !== null || state.overallStress !== null) && (
        <div className={`sz-progress-strip${reached ? " is-reached" : ""}`}>
          <span>
            Active thought:{" "}
            <strong>{state.currentStress === null ? "–" : `${state.currentStress}/10`}</strong>
            {" → "}
            <strong>target {state.targetStress === null ? "–" : `${state.targetStress}/10`}</strong>
          </span>
          {state.overallStress !== null && (
            <span className="sz-overall-pill">Overall: {state.overallStress}/10</span>
          )}
        </div>
      )}
    </section>
  );
}

export function StressZeroSessionBar({ focus = "", onOpenFocus, session, signedOut = false }) {
  const { state, expanded, setExpanded, setCurrentStress, setTargetStress, setOverallStress, finishThought } = session;
  const reached = state.currentStress !== null && state.targetStress !== null && state.currentStress <= state.targetStress;
  const isZero = state.overallStress === 0;

  return (
    <section className="sz-session-bar" aria-label="Stress Zero progress tracker">
      <div className="sz-bar-top">
        <div className="sz-bar-summary">
          <span className="sz-bar-badge">
            <Wind size={13} strokeWidth={2} />
            Stress Zero
          </span>
          <span className={`sz-bar-metric${reached ? " is-reached" : ""}`}>
            {reached && <Check size={13} strokeWidth={2.4} />}
            <span>
              {state.currentStress === null ? "Set stress" : `${state.currentStress}/10`}
              {" → "}
              {state.targetStress === null ? "target –" : `target ${state.targetStress}/10`}
            </span>
          </span>
          {state.overallStress !== null && (
            <span className={`sz-bar-overall${isZero ? " is-zero" : ""}`}>
              Overall {state.overallStress}/10{isZero ? " · Zero" : ""}
            </span>
          )}
          {state.workedThoughts.length > 0 && (
            <span className="sz-bar-count">{state.workedThoughts.length} worked</span>
          )}
        </div>
        <div className="sz-bar-actions">
          {!signedOut && (
            <button
              className="sz-bar-action"
              onClick={onOpenFocus}
              title={focus ? `Focus: ${focus}` : "Set optional guiding focus"}
              type="button"
            >
              <Pencil size={12} strokeWidth={2} />
              <span>{focus ? "Edit focus" : "Focus"}</span>
            </button>
          )}
          <button
            className="sz-bar-action"
            onClick={finishThought}
            title="Log this thought and start rating the next thought"
            type="button"
          >
            <Plus size={13} strokeWidth={2.1} />
            <span>Next thought</span>
          </button>
          <button
            aria-expanded={expanded}
            aria-label={expanded ? "Collapse Stress Zero controls" : "Expand Stress Zero controls"}
            className="sz-bar-toggle"
            onClick={() => setExpanded((open) => !open)}
            type="button"
          >
            {expanded ? <ChevronUp size={15} strokeWidth={2} /> : <ChevronDown size={15} strokeWidth={2} />}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="sz-bar-body">
          {state.thought && (
            <div className="sz-active-thought">
              <small>Active thought</small>
              <span>“{state.thought}”</span>
            </div>
          )}
          <div className="sz-tracker-rows is-compact">
            <ScoreRow label="This thought now" value={state.currentStress} onPick={setCurrentStress} />
            <ScoreRow label="Target stress" value={state.targetStress} onPick={setTargetStress} />
            <ScoreRow label="Overall stress" value={state.overallStress} onPick={setOverallStress} highlightZero />
          </div>
          {state.workedThoughts.length > 0 && (
            <div className="sz-worked-strip">
              <small>Worked in this chat</small>
              <div className="sz-worked-list">
                {state.workedThoughts.map((item, idx) => (
                  <span className="sz-worked-pill" key={`${idx}-${item.text.slice(0, 16)}`}>
                    <span>{item.text.length > 48 ? `${item.text.slice(0, 45)}...` : item.text}</span>
                    <strong>
                      {item.from ?? "–"}→{item.now ?? "–"}
                      {item.to !== null ? ` (t:${item.to})` : ""}
                    </strong>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
