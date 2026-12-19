import { useEffect, useRef } from "react";
import { ArrowUp, Sparkles } from "lucide-react";
import { distortionMeanings } from "../../../shared/stress-zero-distortions.js";
import { requestJson } from "../../api";

export async function guideThought(practice) {
  const active = practice.thoughts.at(-1);
  const analysis = active.analysis;
  const state = {
    intent: practice.intention, grat: practice.gratitude, thought: active.text,
    from: active.scores[0], to: active.target, why: active.targetReason, ratings: active.scores,
    thoughts: practice.thoughts.slice(0, -1).map(t => ({
      text: t.text, from: t.scores[0], to: t.target, now: t.scores.at(-1),
    })),
  };
  if (analysis) Object.assign(state, {
    dists: analysis.distortions, helps: analysis.helps, helps_why: analysis.helps_why,
    positive: analysis.positive_intention, chat: active.dialogue.slice(-40),
  });
  const result = await requestJson("/api/stress-zero/guide", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: analysis ? "talk" : "thought", mode: "Instant", state }),
    signal: AbortSignal.timeout(60000),
  });
  const body = result.body;
  if (!result.ok || !body?.ok || !(analysis ? body.text : body.opening && body.positive_intention)) {
    throw Error(body?.message || "The coach couldn’t finish. Your last step is saved.");
  }
  if (analysis) return { ...active, dialogue: [...active.dialogue, { role: "assistant", text: body.text }] };
  const { positive_intention, helps, helps_why, distortions, opening } = body;
  return {
    ...active, analysis: { positive_intention, helps, helps_why, distortions, opening },
    dialogue: [{ role: "assistant", text: opening }],
  };
}

function Reading({ analysis }) {
  const usefulness = { helps: "It helps", partly: "In part", "does not help": "It gets in the way" };
  return <div className="sz-reading">
    <div className="sz-motive">
      <b>The positive intention beneath the pain</b>
      <p>{analysis.positive_intention}</p>
    </div>
    <b>Possible cognitive distortions</b>
    {!analysis.distortions.length && <p>No clear distortion stood out.</p>}
    {analysis.distortions.length > 0 && <dl className="sz-patterns">
      {analysis.distortions.map(({ name, why }) => <div key={name}>
        <dt>{name === "Labeling" ? "Judging a whole person by one action" : name}</dt>
        {Object.hasOwn(distortionMeanings, name) && <dd className="sz-meaning">{distortionMeanings[name]}</dd>}
        <dd className="sz-reason">{why}</dd>
      </div>)}
    </dl>}
    <details className="sz-useful"><summary>Does this serve your intention? <strong>{usefulness[analysis.helps]}</strong></summary>
      <p>{analysis.helps_why}</p>
    </details>
  </div>;
}

export function Conversation({ thought, archived = false }) {
  const { analysis, dialogue = [] } = thought;
  const latest = useRef(null);
  useEffect(() => {
    if (!archived && dialogue.length > 1) latest.current?.scrollIntoView({ block: "start" });
  }, [dialogue.length, archived]);
  if (!analysis) return null;
  return <>
    <div className="sz-dialogue" role={archived ? undefined : "log"} aria-label="Discussion of this thought">
      {dialogue.map((turn, n) => <div key={n} ref={n === dialogue.length - 1 ? latest : null} className={"sz-" + turn.role}>
        {turn.role === "assistant" && <b><Sparkles aria-hidden="true" size={14}/>Stress Zero</b>}
        {turn.role === "user" && Number.isInteger(turn.pain) && turn.text !== "Pain now " + turn.pain + "/10" &&
          <small>Pain {turn.pain}/10</small>}
        <p>{turn.text}</p>
      </div>)}
    </div>
    <details className="sz-insight">
      <summary>Explore the positive intention and possible thinking patterns</summary>
      <Reading analysis={analysis}/>
    </details>
  </>;
}

export function ReplyBox({ value, setValue, send, busy, pain }) {
  return <div className="sz-reply">
    <textarea aria-label="Reply to Stress Zero" rows={2} maxLength={2000}
      value={value} onChange={e => setValue(e.target.value)}
      placeholder={pain === null ? "Reply to the coach…" : "What changed? Optional with a rating."}
      onKeyDown={e => {
        if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
        e.preventDefault();
        if ((value.trim() || pain !== null) && !busy) send();
      }}/>
    <button type="button" aria-label={pain === null ? "Send reply" : "Send with pain rating " + pain} disabled={busy || (!value.trim() && pain === null)} onClick={send}><ArrowUp size={18}/></button>
  </div>;
}
