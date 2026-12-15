import { useEffect, useRef, useState } from "react";
import { ChevronDown, Wind } from "lucide-react";
import { requestJson } from "../../api";
import { ModelOption, formatModeLabel } from "../chat/AppChatDialogs.jsx";
import { AssistantMessage, UserMessage } from "../chat/ChatMessages.jsx";
import { ComposerModeChip } from "../chat/ComposerModeChip.jsx";
import { ComposerSendButton } from "../chat/ComposerSendButton.jsx";
import { createErrorAssistantTurn, createPendingAssistantTurn, normalizeChatMessage } from "../chat/chat-turns";
import { StressZeroCheckCard, StressZeroStartCard, StressZeroWorkCard, StressZeroWorkedCard, Nums } from "./StressZeroCards.jsx";
import "./stress-zero.css";

const PLACEHOLDER = {
  intent: "My intention is…",
  grat: "I am grateful for…",
  thought: "The thought is…",
  talk: "Talk it through. Set the number above whenever it moves.",
};
const POST_EXAMPLE = "Consciousness is in the universe and it is expanding. I am a conduit for it to flow into the world.";

const post = (path, body) => requestJson(path, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

export function StressZeroSurface({ mode: chatMode = "Instant", modes = [], onExit, onMode }) {
  // Help is the signed-out chat mode; it is not offered here.
  const mode = chatMode === "Help" ? "Instant" : chatMode;
  const [faith, setFaith] = useState(null);
  const [faithDraft, setFaithDraft] = useState("");
  const [loadError, setLoadError] = useState("");
  const [step, setStep] = useState("start");
  const [entries, setEntries] = useState([{ id: 0, kind: "start" }]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [secs, setSecs] = useState(600);
  const [pain, setPain] = useState(null);
  const session = useRef({ start: null, context: "", intent: "", grat: "", thoughts: [], cur: null });
  const nextId = useRef(1);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const modelRef = useRef(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  useEffect(() => {
    if (!modelMenuOpen) return undefined;
    const close = (event) => { if (!modelRef.current?.contains(event.target)) setModelMenuOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [modelMenuOpen]);
  const threadRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    requestJson("/api/stress-zero/profile").then((result) => {
      if (cancelled) return;
      if (!result.ok) setLoadError(result.body?.message || `Stress Zero returned HTTP ${result.status}.`);
      else setFaith(result.body?.faith || "");
    }).catch(() => { if (!cancelled) setLoadError("Stress Zero could not be reached."); });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    if (step === "start" || step === "zero") return undefined;
    const timer = window.setInterval(() => setSecs((value) => Math.max(0, value - 1)), 1000);
    return () => window.clearInterval(timer);
  }, [step]);
  useEffect(() => {
    if (threadRef.current) threadRef.current.scrollTop = threadRef.current.scrollHeight;
  }, [entries]);
  const typing = ["intent", "grat", "thought", "talk"].includes(step) && !busy;
  useEffect(() => { if (typing) inputRef.current?.focus(); }, [typing, step]);

  const push = (entry) => {
    const id = nextId.current;
    nextId.current += 1;
    setEntries((list) => [...list, { ...entry, id }]);
    return id;
  };
  const patch = (id, change) => setEntries((list) => list.map((entry) => (entry.id === id ? { ...entry, ...change } : entry)));
  const guide = (big, small) => push({ kind: "ai", text: `**${big}**\n\n${small}` });

  async function ask(kind, extra = {}) {
    const s = session.current;
    const state = {
      context: s.context, intent: s.intent, grat: s.grat, start: s.start,
      thoughts: s.thoughts.slice(-40).map((t) => ({ text: t.text, from: t.from, to: t.to, now: t.now ?? null })),
      ...extra,
    };
    try {
      const result = await post("/api/stress-zero/guide", { kind, state, mode: modeRef.current });
      return result.ok ? result.body : { error: result.body?.message || `HTTP ${result.status}` };
    } catch {
      return { error: "The Stress Zero guide could not be reached." };
    }
  }
  async function say(kind, extra) {
    const id = push({ kind: "ai", pending: true, startedAt: Date.now() });
    const reply = await ask(kind, extra);
    patch(id, { pending: false, text: reply.text || "", error: reply.text ? "" : reply.error || "No reply." });
    return reply;
  }
  async function talk(text, show = true) {
    const t = session.current.cur;
    if (text) {
      t.chat.push({ role: "user", text, pain: t.cur });
      if (show) push({ kind: "me", text });
    }
    setBusy(true);
    const reply = await say("talk", {
      thought: t.text, from: t.from, to: t.to, why: t.why, positive: t.positive,
      dists: t.dists, helps: t.helps, helps_why: t.helpsWhy, chat: t.chat.slice(-40),
    });
    if (reply.text) t.chat.push({ role: "assistant", text: reply.text.slice(0, 20000) });
    else if (text) {
      // The coach never saw this message: take it back out and hand it back to the member.
      t.chat.pop();
      setInput(text);
    }
    setBusy(false);
  }
  const go = (next) => {
    setStep(next);
    if (next === "intent") guide("State your intention. With force.", "Say it as the thing you hold, acting through you tonight.");
    if (next === "grat") guide("Now gratitude.", "One thing that is making your life run smooth and lets that intention flow.");
    if (next === "thought") {
      guide(session.current.thoughts.length ? "Next thought." : "Now the thoughts. One at a time.", "Write the negative thought exactly as it sounds in your head.");
    }
  };

  async function submit() {
    const text = input.trim();
    if (!text || !typing) return;
    setInput("");
    const s = session.current;
    if (step === "talk") { await talk(text); return; }
    push({ kind: "me", text });
    if (step === "thought") {
      s.cur = { text, from: null, to: null, now: null, cur: null, dist: [], dists: [], chat: [] };
      setStep("work");
      push({ kind: "work", thought: s.cur });
      return;
    }
    if (step === "intent") s.intent = text; else s.grat = text;
    setBusy(true);
    const reply = await say(step);
    setBusy(false);
    if (reply.text) go(step === "intent" ? "grat" : "thought");
    else setInput(text);
  }
  function begin({ start, minutes, context }) {
    Object.assign(session.current, { start, context });
    setSecs(minutes * 60);
    go("intent");
  }
  function crush(id, worked) {
    const s = session.current;
    Object.assign(s.cur, worked, { cur: worked.from, chat: [] });
    s.thoughts.push(s.cur);
    patch(id, { kind: "worked" });
    setPain(worked.from);
    setStep("talk");
    void talk("", false);
  }
  function finishCheck(id, { now, overall, keep }) {
    const t = session.current.cur;
    t.now = now;
    patch(id, { done: true });
    if (keep) {
      t.cur = now;
      setPain(now);
      setStep("talk");
      void talk(`This thought still hurts ${now}/10. The size I set is ${t.to}/10.`);
    } else if (overall === 0) {
      setStep("zero");
      push({ kind: "zero" });
      void say("close");
    } else go("thought");
  }
  async function saveFaith() {
    const result = await post("/api/stress-zero/profile", { faith: faithDraft.trim() }).catch(() => null);
    if (result?.ok) setFaith(result.body.faith);
    else setLoadError(result?.body?.message || "Your belief could not be saved.");
  }

  const s = session.current;
  const shell = (thread, composer) => (
    <div className="chat-surface thread sz">
      <div className="chat-thread-shell">
        <div className="message-list" ref={threadRef}>{thread}</div>
        <div className="composer-dock">{composer}</div>
      </div>
    </div>
  );
  if (faith === null || faith === "") {
    return shell(
      <article className="assistant-message">
        {loadError && <p className="sz-warn">{loadError}</p>}
        {faith === "" && (
          <div className="sz-card">
            <h3>Set up Stress Zero</h3>
            <p className="sub">Stress Zero runs on a belief you actually hold. Write it once. Every session starts from it, and every thought gets sized against it.</p>
            <textarea className="sz-field" maxLength={4000} onChange={(event) => setFaithDraft(event.target.value)} placeholder="What do you hold to be true, beyond yourself?" rows={4} value={faithDraft} />
            <p className="sz-muted">Private to your Task Node account. Used only in Stress Zero.</p>
            <div className="sz-row">
              <button className="sz-btn" disabled={!faithDraft.trim()} onClick={() => void saveFaith()} type="button">Save and begin</button>
              <button className="sz-ghost" onClick={() => setFaithDraft(POST_EXAMPLE)} type="button">Use the post&apos;s example</button>
            </div>
          </div>
        )}
      </article>,
      // The mode chip is always there, so the member can leave even if loading hangs.
      <div className="composer-shell"><div className="composer"><ComposerModeChip exitLabel="Stress Zero" icon={Wind} label="Stress Zero" onExit={onExit} /></div></div>
    );
  }
  const card = (entry, body) => <article className="assistant-message" key={entry.id}>{body}</article>;
  return shell(
    entries.map((entry) => {
      if (entry.kind === "me") return <UserMessage key={entry.id} text={entry.text} />;
      if (entry.kind === "ai") {
        const message = entry.pending
          ? createPendingAssistantTurn(`sz-${entry.id}`, entry.startedAt)
          : entry.error
            ? createErrorAssistantTurn(`sz-${entry.id}`, `No reply from the coach: ${entry.error}`, entry.startedAt || Date.now())
            : normalizeChatMessage({ id: `sz-${entry.id}`, role: "assistant", text: entry.text });
        return <AssistantMessage key={entry.id} message={message} />;
      }
      if (entry.kind === "start") return card(entry, <StressZeroStartCard faith={faith} locked={step !== "start"} onBegin={begin} post={post} />);
      if (entry.kind === "work") return card(entry, <StressZeroWorkCard ask={ask} faith={faith} onCrush={(worked) => crush(entry.id, worked)} thought={entry.thought} />);
      if (entry.kind === "worked") return card(entry, <StressZeroWorkedCard thought={entry.thought} />);
      if (entry.kind === "check") return card(entry, <StressZeroCheckCard locked={Boolean(entry.done)} onDone={(result) => finishCheck(entry.id, result)} start={s.start} thought={entry.thought} />);
      return card(entry, (
        <>
          <div className="sz-card sz-zero"><div className="z">0</div><p className="sz-soft">Stress zero. Started at {s.start}.</p></div>
          <div className="sz-card sz-sum" style={{ marginTop: 16 }}>
            <h3>Tonight&apos;s record</h3>
            <dl style={{ margin: 0 }}>
              <dt>Intention</dt><dd>{s.intent}</dd>
              <dt>Gratitude</dt><dd>{s.grat}</dd>
              <dt>Thoughts</dt>
              {s.thoughts.map((t, index) => (
                <dd className="sz-closed" key={index}><span>{t.text}</span><span className="s">{t.from} → {t.now} <span className="sz-muted">(target {t.to})</span></span></dd>
              ))}
            </dl>
            <p className="sz-muted">This record is not saved. It is gone when you leave this screen.</p>
            <button className="sz-ghost" onClick={onExit} type="button">Done</button>
          </div>
        </>
      ));
    }),
    <div className="composer-shell">
      <form className="composer" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <div className="sz-chips">
          <ComposerModeChip exitLabel="Stress Zero" icon={Wind} label="Stress Zero" onExit={onExit} />
          {step !== "start" && <span className="chat-persona-chip">{Math.floor(secs / 60)}:{String(secs % 60).padStart(2, "0")}</span>}
          {s.context && <span className="chat-persona-chip">Memory on</span>}
        </div>
        {step === "talk" && (
          <div className="sz-pain">
            <span>This thought now</span>
            <Nums onPick={(value) => { s.cur.cur = value; setPain(value); }} value={pain} />
            <i>target {s.cur.to}</i>
          </div>
        )}
        <div className="composer-grid is-compact">
          <span className="composer-plus" />
          <textarea
            aria-label={PLACEHOLDER[step] || "Stress Zero"}
            className="composer-input"
            disabled={!typing}
            maxLength={6000}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent?.isComposing) { event.preventDefault(); void submit(); } }}
            placeholder={typing ? PLACEHOLDER[step] : ""}
            ref={inputRef}
            rows={1}
            value={input}
          />
          <div className="composer-tools">
            {step === "talk" && (
              <button className="sz-next" disabled={busy} onClick={() => { setInput(""); setStep("check"); push({ kind: "check", thought: s.cur }); }} type="button">Done with this thought</button>
            )}
            <div className="model-picker" ref={modelRef}>
              <button
                aria-expanded={modelMenuOpen}
                aria-label={`Choose model, current model: ${formatModeLabel(mode)}`}
                className="model-button"
                onClick={() => setModelMenuOpen((open) => !open)}
                title="Choose an AI model"
                type="button"
              >
                <span className="model-button-label">{formatModeLabel(mode)}</span>
                <ChevronDown className={modelMenuOpen ? "is-open" : ""} size={14} strokeWidth={1.75} />
              </button>
              {modelMenuOpen && (
                <div aria-label="AI models" className="model-menu" role="group">
                  {modes.filter((option) => option.label !== "Help").map((option) => (
                    <ModelOption
                      disabled={!option.enabled}
                      key={option.label}
                      mode={option}
                      onClick={() => { if (option.enabled) { onMode?.(option.label); setModelMenuOpen(false); } }}
                      selected={option.label === mode}
                    />
                  ))}
                </div>
              )}
            </div>
            <ComposerSendButton disabled={!typing || !input.trim()} />
          </div>
        </div>
      </form>
    </div>
  );
}
