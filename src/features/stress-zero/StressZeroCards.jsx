import { useRef, useState } from "react";

const SCALE = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const HELPS = [["helps", "It helps"], ["partly", "Partly"], ["does not help", "It does not help"]];

export function Nums({ disabled = false, onPick, value }) {
  return (
    <div className="sz-row">
      {SCALE.map((number) => (
        <button className={`sz-n${value === number ? " on" : ""}`} disabled={disabled} key={number} onClick={() => onPick(number)} type="button">{number}</button>
      ))}
    </div>
  );
}

function Faith({ faith }) {
  return <div className="sz-faith"><small>What you hold</small>{faith}</div>;
}

export function StressZeroStartCard({ faith, locked, onBegin, post }) {
  const [start, setStart] = useState(null);
  const [minutes, setMinutes] = useState(10);
  const [useMemory, setUseMemory] = useState(false);
  const [brief, setBrief] = useState("");
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);
  const request = useRef(0);

  async function load(action) {
    request.current += 1;
    const mine = request.current;
    setLoading(true);
    setNote(action === "make" || !brief ? "DeepSeek is reading your memory. This takes about half a minute the first time." : "");
    const result = await post("/api/stress-zero/briefing", { action }).catch(() => null);
    if (mine !== request.current) return;
    setLoading(false);
    if (!result?.ok) { setNote(result?.body?.message || "The briefing could not be made. Try again."); return; }
    if (result.body.state === "no_memory") { setBrief(""); setNote("Your Task Node memory is empty, so there is nothing to brief the coach with yet."); return; }
    setBrief(result.body.briefing);
    const made = new Date(result.body.madeAt).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    setNote(`This is everything the coach will be told about you. DeepSeek made it on ${made} from your memory (${result.body.sourceChars.toLocaleString()} characters, cut to ${result.body.briefing.length.toLocaleString()}). Edit it or cut anything you do not want raised. Edits last for this session.${result.body.state === "refreshing" ? " Your memory has changed since; a new briefing is being made for next time." : ""}`);
  }
  return (
    <div className="sz-card">
      <h3>Before you begin</h3>
      <p className="sub">Ten minutes if it is a light night. Thirty if it is a heavy one.</p>
      <Faith faith={faith} />
      <div className="sz-lbl">Stress right now <i>0 is none, 10 is the worst</i></div>
      <Nums disabled={locked} onPick={setStart} value={start} />
      <div className="sz-lbl">Length</div>
      <div className="sz-row">
        {[10, 30].map((value) => (
          <button className={`sz-chip${minutes === value ? " on" : ""}`} disabled={locked} key={value} onClick={() => setMinutes(value)} type="button">{value} minutes</button>
        ))}
      </div>
      <div className="sz-lbl">What the coach knows about you <i>from your Task Node memory</i></div>
      <label className="sz-check">
        <input
          checked={useMemory}
          disabled={locked || loading}
          onChange={(event) => { setUseMemory(event.target.checked); if (event.target.checked && !brief) void load("get"); }}
          type="checkbox"
        />
        Use my Task Node memory in this session
      </label>
      {useMemory && (
        <>
          <p className="sub" style={{ margin: "8px 0" }}>{note}</p>
          {brief && <textarea className="sz-field sz-brief" maxLength={20000} onChange={(event) => setBrief(event.target.value)} readOnly={locked} rows={14} value={brief} />}
          <div className="sz-row" style={{ marginTop: 8 }}>
            <button className="sz-ghost" disabled={locked || loading} onClick={() => void load("make")} type="button">Make it again from memory</button>
          </div>
        </>
      )}
      <div className="sz-row" style={{ marginTop: 16 }}>
        <button
          className="sz-btn"
          disabled={locked || loading || start === null}
          onClick={() => onBegin({ start, minutes, context: useMemory ? brief.trim().slice(0, 20000) : "" })}
          type="button"
        >
          Begin
        </button>
      </div>
    </div>
  );
}

export function StressZeroWorkCard({ ask, faith, onCrush, thought }) {
  const [from, setFrom] = useState(null);
  const [to, setTo] = useState(null);
  const [why, setWhy] = useState("");
  const [found, setFound] = useState(null);
  const [status, setStatus] = useState("Mark how much it hurts now.");
  const [failed, setFailed] = useState(false);
  const [working, setWorking] = useState(false);
  const asked = useRef(false);

  async function work(pain) {
    if (asked.current) return;
    asked.current = true;
    setFailed(false);
    setStatus("The coach is working the thought…");
    setWorking(true);
    const reply = await ask("thought", { thought: thought.text, from: pain });
    setWorking(false);
    if (reply.error || !Array.isArray(reply.distortions)) {
      asked.current = false;
      setFailed(true);
      setStatus(`No reply from the coach${reply.error ? `: ${reply.error}` : "."}`);
      return;
    }
    setFound(reply);
    setStatus("Now you decide how much pain it merits.");
  }
  return (
    <div className="sz-card">
      <h3>“{thought.text}”</h3>
      <p className={`sub${failed ? " sz-warn" : ""}`}>{status} {failed && <button className="sz-ghost" onClick={() => void work(from)} type="button">Try again</button>}</p>
      <div className="sz-lbl">How much it hurts now</div>
      <Nums disabled={working || Boolean(found)} onPick={(value) => { setFrom(value); void work(value); }} value={from} />
      <div className="sz-lbl">1 · Its distortions <i>found by the coach</i></div>
      <div className="sz-dlist">
        {!found && <span>Shows once you mark how much it hurts.</span>}
        {found && found.distortions.length === 0 && <span>None found.</span>}
        {found?.distortions.map((item) => <div key={item.name}><b>{item.name}</b><span>{item.why}</span></div>)}
      </div>
      <div className="sz-lbl">2 · Does this thought help your intention?</div>
      <div className="sz-row">
        {HELPS.map(([key, label]) => <span className={`sz-chip${found?.helps === key ? " on" : ""}`} key={key}>{label}</span>)}
      </div>
      {found?.helps_why && <p className="sz-soft" style={{ margin: "8px 0 0" }}>{found.helps_why}</p>}
      <div className="sz-lbl">3 · Its right size <i>your target: by what you hold, how much pain does this merit?</i></div>
      <Faith faith={faith} />
      <Nums onPick={setTo} value={to} />
      <div className="sz-size"><b>{from === null ? "–" : `${from}/10 now`}</b>→<span>{to === null ? "–" : `target ${to}/10`}</span></div>
      <textarea className="sz-field" maxLength={6000} onChange={(event) => setWhy(event.target.value)} placeholder="Your reason, by what you hold. Why this much and not more." rows={5} style={{ marginTop: 10 }} value={why} />
      <div className="sz-lbl">4 · The positive intention under the thought <i>found by the coach</i></div>
      <p className="sz-soft" style={{ margin: 0 }}>{found ? found.positive_intention || "None found." : "Shows once you mark how much it hurts."}</p>
      <div className="sz-row" style={{ marginTop: 16 }}>
        <button
          className="sz-btn"
          disabled={!found || to === null || !why.trim()}
          onClick={() => onCrush({
            from, to, why: why.trim(), dists: found.distortions, dist: found.distortions.map((item) => item.name),
            helps: found.helps, helpsWhy: found.helps_why, positive: found.positive_intention,
          })}
          type="button"
        >
          Now crush it to that size
        </button>
      </div>
    </div>
  );
}

export function StressZeroWorkedCard({ thought }) {
  return (
    <div className="sz-card">
      <div className="sz-closed"><span>“{thought.text}”</span><span className="s">{thought.from} now · target {thought.to}</span></div>
      <div className="sz-muted" style={{ marginTop: 4 }}>{thought.dist.join(" · ") || "no distortion marked"}</div>
      {thought.positive && <p className="sz-soft" style={{ margin: "8px 0 0" }}><b>Under it:</b> {thought.positive}</p>}
      <p className="sz-soft" style={{ margin: "8px 0 0" }}><b>Your reason:</b> {thought.why}</p>
    </div>
  );
}

export function StressZeroCheckCard({ locked, onDone, start, thought }) {
  const [now, setNow] = useState(null);
  const [overall, setOverall] = useState(null);
  return (
    <div className="sz-card">
      <h3>Where is it now</h3>
      <p className="sub">“{thought.text}” was {thought.from}. You set its right size at {thought.to}.</p>
      <div className="sz-lbl">This thought hurts now</div>
      <Nums disabled={locked} onPick={setNow} value={now} />
      <div className="sz-lbl">Stress overall now <i>you started at {start}</i></div>
      <Nums disabled={locked} onPick={setOverall} value={overall} />
      <div className="sz-row" style={{ marginTop: 16 }}>
        <button className="sz-btn" disabled={locked || now === null || overall === null} onClick={() => onDone({ now, overall, keep: false })} type="button">
          {overall === 0 ? "Stress is zero. Close" : "Next thought"}
        </button>
        <button className="sz-ghost" disabled={locked || now === null} onClick={() => onDone({ now, overall, keep: true })} type="button">Keep working this thought</button>
      </div>
    </div>
  );
}
