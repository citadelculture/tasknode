import { Conversation, guideThought, ReplyBox } from "./StressZeroCoach.jsx";
import { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, ChevronDown, History, MessageCircle, Wind, X } from "lucide-react";
import { requestJson } from "../../api";
import "./stress-zero-chat.css";

const path = "/api/stress-zero/sessions";
const empty = { step: "start", intention: "", gratitude: "", thoughts: [] };
const stages = ["Start", "Thought", "Reflect", "Review"];
const dateLabel = date => new Date(date).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

async function journal(body, offset = 0) {
  const result = await requestJson(body ? path : path + "?offset=" + offset, body ? {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  } : {});
  if (!result.ok || !result.body?.ok) throw Error(result.body?.message || "Couldn’t reach Memory. Try again.");
  return result.body;
}

const desiredPain = "How much pain feels appropriate for this situation?";
function Rating({ label, value, onChange, max = 10, min = 1 }) {
  return <fieldset className="sz-rating">
    <legend>{label}</legend>
    <div style={{ gridTemplateColumns: `repeat(${11 - min}, minmax(0, 1fr))` }}>{Array.from({ length: 11 - min }, (_, i) => i + min).map(n => (
      <button type="button" key={n} disabled={n > max} aria-pressed={value === n} onClick={() => onChange(n)}>{n}</button>
    ))}</div>
    <small><span>{min ? "Very little" : "None"}</span><span>Intense</span></small>
  </fieldset>;
}

function TargetReason({ target, value, onChange }) {
  if (target === null) return null;
  return <label className="sz-target-input">Why does {target}/10 feel like the right amount of pain?
    <textarea rows={2} required maxLength={2000} value={value} onChange={e => onChange(e.target.value)}
      placeholder="Explain in your own words what this level of pain would help you do or honor."/>
  </label>;
}

function SavedReason({ thought }) {
  return thought.targetReason && <p className="sz-target-reason"><b>Why I chose {thought.target}/10</b>{thought.targetReason}</p>;
}

function PainBar({ thought, score, setScore, send, hasReply, canSend, pending }) {
  const { scores, target } = thought;
  const last = scores.at(-1);
  const pain = score ?? last;
  const delta = pain - (score === null ? scores.at(-2) ?? last : last);
  const verb = pain === last ? "Still " : "Send ";
  return <div className="sz-pain-bar">
    <div className="sz-pain-stats">
      <strong aria-live="polite">Pain now {pain}/10</strong>
      {delta !== 0 && <span>{delta < 0 ? "↓" : "↑"} {Math.abs(delta)}</span>}
      <small>Start {scores[0]} · Goal {target}</small>
    </div>
    <div className="sz-pain-controls">
      <span>0</span>
      <input type="range" min={0} max={10} step={1} value={pain} aria-label="Pain now"
        disabled={pending} aria-valuetext={pain + " out of 10"} onChange={e => setScore(e.target.valueAsNumber)}/>
      <span>10</span>
      {canSend && !pending && <button type="button" className="sz-checkin" onClick={() => send(pain)}>
        {hasReply ? "Send reply + " : verb}{pain}/10
      </button>}
    </div>
    <small>{pending ? "Your update is saved. The slider reopens after the coach replies." : canSend
      ? "Slide left if pain eases, right if it rises. " + (score === null && !hasReply
        ? "Tap “Still " + last + "/10” if unchanged." : "Send your rating to the coach.")
      : "Set your pain level and review this thought below."}</small>
  </div>;
}

function Progress({ thought }) {
  const { scores, target } = thought;
  return <div className="sz-progress">
    <strong>{scores.length === 1 ? "Pain now " + scores[0] + "/10" : "Pain " + scores.join(" → ")}</strong>
    {target !== null && <span>Desired pain {target}/10</span>}
    {scores.length > 1 && (scores.at(-1) <= target ? <span><Check size={14}/> At target</span> : <span>Above target</span>)}
  </div>;
}

function Summary({ practice, onRepeat }) {
  return <div className="sz-summary">
    {practice.intention && <p><b>Intention</b> {practice.intention}</p>}
    {practice.gratitude && <p><b>Gratitude</b> {practice.gratitude}</p>}
    {practice.thoughts.map((t, i) => <div key={i}>
      <p>{t.text}</p><Progress thought={t}/><SavedReason thought={t}/>
      {t.analysis && <details><summary>Review the conversation</summary><Conversation thought={t} archived/></details>}
      {onRepeat && <button type="button" onClick={() => onRepeat(t.text)}>Revisit this thought <ArrowRight size={14}/></button>}
      {t.notes.map((note, n) => note && <p key={n}><b>Round {n + 1}</b> {note}</p>)}
    </div>)}
  </div>;
}

export function StressZeroHistory({ onResume, onRepeat, onDelete, refresh = 0 }) {
  const [page, setPage] = useState(null);
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let live = true;
    setError("");
    journal(null, offset).then(data => {
      if (!live) return;
      if (offset && !data.sessions.length) setOffset(0);
      else setPage(data);
    }).catch(e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [offset, reload, refresh]);
  async function remove(s) {
    setDeleting(true);
    try {
      await journal({ action: "delete", id: s.id, revision: s.revision });
      onDelete?.(s.id);
      setConfirm("");
      setPage(null);
      setReload(v => v + 1);
    } catch (e) { setError(e.message); }
    finally { setDeleting(false); }
  }
  if (error) return <div role="alert">{error} <button type="button" onClick={() => setReload(v => v + 1)}>Retry</button></div>;
  if (!page) return <p role="status">Loading sessions…</p>;
  return <div className="sz-history">
    <div className="sz-count"><strong>{page.completed}</strong> completed {page.completed === 1 ? "session" : "sessions"} <span>· {page.recent} in the last 7 days</span></div>
    {page.rated > 0 && <div className="sz-week">
      <div><b>Last 7 days</b><span>{page.reached} of {page.rated} thoughts reached target</span></div>
      <progress max={page.rated} value={page.reached} aria-label="Thoughts at target in finished sessions this week"/>
    </div>}
    {!page.total && <p>Your first saved step will appear here. Earlier conversations are still in Chat.</p>}
    {page.sessions.map(s => {
      const p = s.practice, last = p.thoughts.at(-1);
      return <details key={s.id}>
        <summary><div><small>{dateLabel(s.completedAt || s.updatedAt)} · {s.completedAt ? "Finished" : "In progress"}</small>
          <strong>{p.intention || last?.text || "Check-in"}</strong></div>
          <span>{p.thoughts.length === 1 ? last.scores[0] + (last.scores.length > 1 ? " → " + last.scores.at(-1) : "/10") : p.thoughts.length + " thoughts"}</span><ChevronDown size={16}/></summary>
        <Summary practice={p} onRepeat={s.completedAt ? onRepeat : null}/>
        <div className="sz-actions">
          {!s.completedAt && onResume && <button type="button" onClick={() => onResume(s)}>Resume session</button>}
          {confirm === s.id ? <>
            <button disabled={deleting} type="button" onClick={() => remove(s)}>Delete this log permanently</button>
            <button type="button" onClick={() => setConfirm("")}>Cancel</button>
          </> : <button type="button" onClick={() => setConfirm(s.id)}>Delete log</button>}
        </div>
      </details>;
    })}
    <div className="sz-actions">
      {offset > 0 && <button type="button" onClick={() => setOffset(0)}>Latest</button>}
      {offset + page.sessions.length < page.total && <button type="button" onClick={() => setOffset(offset + page.sessions.length)}>Older sessions</button>}
    </div>
    <small>Saved to your Task Node account. Deleting a log leaves separate chat messages intact.</small>
  </div>;
}

export function StressZeroPractice({ onExit, onFocus, focus, onChat, canChat }) {
  const [record, setRecord] = useState(() => ({ id: crypto.randomUUID(), revision: 0, practice: empty }));
  const [history, setHistory] = useState(false);
  const [text, setText] = useState("");
  const [score, setScore] = useState(null);
  const [target, setTarget] = useState(null);
  const [reason, setReason] = useState("");
  const [reply, setReply] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const top = useRef(null);
  const p = record.practice;
  const { thoughts, step } = p;
  const current = thoughts.at(-1);
  function resetFields() {
    setText(""); setScore(null); setTarget(null); setReason(""); setReply(""); setError("");
  }
  useEffect(() => { top.current?.scrollTo(0, 0); }, [step, history]);
  function open(next, thought = "") {
    resetFields();
    setHistory(false);
    setRecord(next || { id: crypto.randomUUID(), revision: 0, practice: thought ? { ...empty, step: "thought" } : empty });
    setText(thought);
  }
  function edit(patch) {
    setRecord({ ...record, practice: { ...p, ...patch } });
  }
  const needsTarget = step === "reflect" && current.target === null;
  const pending = current?.dialogue?.at(-1)?.role === "user";
  async function persist(base, practice) {
    const data = await journal({ action: "save", id: base.id, revision: base.revision, practice });
    setRecord(data.session);
    return data.session;
  }

  // Persist the user's entry before inference. A failed request or reload can
  // resume this exact thought without appending the same message a second time.
  async function save(nextStep, nextThoughts = thoughts, guide = false, retry = false) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const saved = retry ? record : await persist(record, { ...p, step: nextStep, thoughts: nextThoughts });
      resetFields();
      if (guide) {
        setWaiting(true);
        const answered = await guideThought(saved.practice);
        await persist(saved, { ...saved.practice, thoughts: [...saved.practice.thoughts.slice(0, -1), answered] });
      }
    } catch (e) {
      setError(e.name === "TimeoutError" ? "The coach timed out. Your last step is saved." : e.message);
    } finally {
      setWaiting(false);
      setSaving(false);
    }
  }
  const replaceThought = patch => [...thoughts.slice(0, -1), { ...current, ...patch }];
  const canSend = step === "reflect" && current.dialogue?.length < 199 && current.scores.length < 49;
  function recordPain(pain) {
    return pain === null ? {} : { scores: [...current.scores, pain], notes: [...current.notes, ""] };
  }
  function sendReply(pain = score) {
    if ((!reply.trim() && pain === null) || saving || pending || !canSend) return;
    const turn = { role: "user", text: reply.trim() || "Pain now " + pain + "/10" };
    if (pain !== null) turn.pain = pain;
    save("reflect", replaceThought({ dialogue: [...current.dialogue, turn], ...recordPain(pain) }), true);
  }
  function reviewThought() {
    const final = score ?? (current.scores.length === 1 ? current.scores[0] : null);
    save("review", replaceThought(recordPain(final)));
  }
  function coach() {
    if (step !== "reflect") return onChat(null);
    const analysis = current.analysis;
    const coachContext = analysis ? [
      "Initial hypotheses. Defer to later corrections from the user.",
      "Possible positive intention: " + analysis.positive_intention,
      ...analysis.distortions.map(d => d.name + " — " + d.why),
      "Usefulness: " + analysis.helps_why,
      ...current.dialogue.slice(-6).map(turn => turn.role + " — " + turn.text.slice(0, 1500)),
    ].join("\n") : "";
    onChat({
      coachContext: [current.targetReason && "User’s reason for choosing " + current.target + "/10: " + current.targetReason,
        coachContext].filter(Boolean).join("\n"),
      thought: current.text, startStress: current.scores[0], currentStress: current.scores.at(-1),
      targetStress: current.target, scoreHistory: current.scores.slice(-25),
      workedThoughts: thoughts.slice(0, -1).slice(-25).map(t => ({ text: t.text, from: t.scores[0], now: t.scores.at(-1), to: t.target })),
      intention: p.intention, gratitude: p.gratitude, reflection: current.dialogue?.findLast(t => t.role === "user")?.text.slice(0, 2000) || "",
    });
  }
  const done = step === "done";
  const next = (label, action, disabled = false) => <button type="button" className="sz-primary" onClick={action} disabled={disabled || saving}>
    {saving ? "Saving…" : label} <ArrowRight size={16}/>
  </button>;
  return <div className="sz-scroller" ref={top}>
    <section className="sz-practice" aria-label="Stress Zero">
      <header>
        <strong><Wind size={19}/>Stress Zero</strong>
        <button type="button" disabled={saving} onClick={() => setHistory(!history)}><History size={16}/>{history ? "Back" : "History"}</button>
        <button type="button" aria-label="Exit Stress Zero" disabled={saving} onClick={onExit}><X size={18}/></button>
      </header>
      {history ? <StressZeroHistory onResume={open} onRepeat={t => open(null, t)} onDelete={id => { if (id === record.id) open(); }}/> :
        <fieldset className="sz-work" disabled={saving}>
          {!done && <ol>{stages.map((title, i) => <li key={title} aria-current={title.toLowerCase() === step ? "step" : undefined}>
            {i + 1} {title === "Reflect" ? "Discuss" : title}</li>)}</ol>}
          {step === "start" && <>
            <h1>Set your intention.</h1>
            <label>What is the higher-order intention that you are trying to serve by reducing your stress?
              <textarea rows={3} maxLength={1000} value={p.intention} placeholder="My higher-order intention is…" onChange={e => edit({ intention: e.target.value })}/>
            </label>
            <label>I’m grateful for
              <span className="sz-hint">One thing that grounds you and makes you feel good about continuing this exercise.</span>
              <textarea rows={2} maxLength={1000} value={p.gratitude} placeholder="I’m grateful for…" onChange={e => edit({ gratitude: e.target.value })}/>
            </label>
            <div className="sz-actions">{next("Continue", () => save("thought"), !p.intention.trim() || !p.gratitude.trim())}
              <button type="button" onClick={() => p.intention.trim() || p.gratitude.trim() ? save("thought") : edit({ step: "thought" })}>Quick check-in</button>
              <button type="button" onClick={onFocus}>{focus ? "Edit focus" : "Set optional focus"}</button>
            </div>
          </>}
          {step === "thought" && <>
            <h1>{thoughts.length ? "What else is weighing on you?" : "What’s weighing on you?"}</h1>
            <label>Negative thought {thoughts.length + 1}<textarea rows={2} value={text} maxLength={500} placeholder="Write the thought as it comes to you." onChange={e => setText(e.target.value)}/></label>
            <Rating label="How much pain does this thought cause you right now?" value={score} onChange={n => {
              setScore(n);
              if (target > n) setTarget(null);
            }}/>
            <Rating label={desiredPain} value={target} max={score ?? 10} onChange={setTarget}/>
            <TargetReason target={target} value={reason} onChange={setReason}/>
            <small>The AI coach receives your thought, ratings, reasoning and session context.</small>
            <div className="sz-actions">{next("Talk it through", () => save("reflect", [...thoughts, {
              text: text.trim(), scores: [score], target, targetReason: reason.trim(), notes: [],
            }], true), !text.trim() || score === null || target === null || !reason.trim())}
              {thoughts.length ? <button type="button" onClick={() => save("done")}>Finish session</button> :
                <button type="button" onClick={() => edit({ step: "start" })}>Back</button>}
            </div>
          </>}
          {(step === "reflect" || step === "review") && <>
            {step === "review" && <h1>What changed?</h1>}
            <p className="sz-quote">{current.text}</p>
            <SavedReason thought={current}/>
            {(step === "review" || needsTarget || !current.analysis) && <Progress thought={current}/>}
          </>}
          {needsTarget && <>
            <Rating label={desiredPain} value={target} min={current.scores[0] === 0 ? 0 : 1} max={current.scores[0]} onChange={setTarget}/>
            <TargetReason target={target} value={reason} onChange={setReason}/>
            <div className="sz-actions">{next("Continue", () => save("reflect",
              replaceThought({ target, targetReason: reason.trim() }), !current.analysis || pending), target === null || !reason.trim())}</div>
          </>}
          {step === "reflect" && !needsTarget && <>
            {current.analysis && <PainBar thought={current} score={score} setScore={setScore}
              hasReply={Boolean(reply.trim())} send={sendReply} canSend={canSend} pending={pending}/>}
            <Conversation thought={current}/>
            {waiting && <p role="status">{current.analysis ? "Thinking through your reply…" : "Looking at the thought and what it might be protecting…"}</p>}
            {!saving && (!current.analysis || pending) && <div className="sz-actions">
              {next(pending ? "Retry reply" : "Analyze saved thought", () => save("reflect", thoughts, true, true))}
            </div>}
            {current.analysis && !waiting && !pending && <>
              {canSend && <ReplyBox value={reply} setValue={setReply} send={() => sendReply()} busy={saving} pain={score}/>}
              <div className="sz-actions">{next("Review at " + (score ?? current.scores.at(-1)) + "/10",
                reviewThought, Boolean(reply.trim()))}</div>
            </>}
          </>}
          {step === "review" && <>
            <p>{current.scores.at(-1) <= current.target ? "You reached the level you chose. Move to another thought or finish here." : "You’re still above your target. Try another angle, or leave this thought here for today."}</p>
            <div className="sz-actions">
              {current.scores.length < 49 && current.dialogue?.length < 199 && <button type="button" onClick={() => save("reflect")}>Another round</button>}
              {thoughts.length < 30 && <button type="button" onClick={() => save("thought")}>Next thought</button>}
              {next("Finish session", () => save("done"))}
            </div>
          </>}
          {done && <>
            <h1>Session complete</h1>
            <p>Saved in Memory · {dateLabel(record.completedAt)}</p>
            <Summary practice={p}/>
            <div className="sz-actions">{next("New session", () => open())}<button type="button" onClick={() => setHistory(true)}>View history</button></div>
          </>}
          {error && <p role="alert">{error}</p>}
          {!done && <footer><span>{record.revision ? "Last step saved in Memory" : "Steps save to Memory as you continue"}</span>
            {canChat && !needsTarget && step !== "thought" && <button type="button" onClick={coach}><MessageCircle size={15}/>Open full chat</button>}
          </footer>}
        </fieldset>}
    </section>
  </div>;
}
