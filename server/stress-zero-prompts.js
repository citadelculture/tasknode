// Stress Zero prompts. The practice text is the author's own definition, quoted whole.
export const STRESS_ZERO_DISTORTIONS = Object.freeze([
  "All-or-nothing thinking", "Overgeneralization", "Mental filter", "Discounting the positive",
  "Jumping to conclusions", "Magnification", "Emotional reasoning", "Should statements",
  "Labeling", "Personalization and blame",
]);
export const STRESS_ZERO_KINDS = Object.freeze(["intent", "grat", "thought", "talk", "close"]);

const practice = `Stress zero is a three part practice.

1. Begin with strong spiritual intent. In my case, this typically involves trying to establish myself as a conduit to let higher consciousness flow into the world.
2. State the intention with force. Record it.
3. State gratitude. Something you're grateful for, that's helping your life feel smooth and good. That is allowing the intention to flow freely from you.
Do modified CBT, thought by thought until you can say definitively that your stress levels are functionally zero.

Modified CBT is where I identify a negative thought and
1. Identify its cognitive distortions
2. Evaluate its usefulness towards achieving the Intention
3. Call upon my faith to crush the thought into the right size. For example, if I'm feeling 8/10 pain due to a breakup - the right amount might be 2/10. Why? Because if there's a universal consciousness, severed connections merit some pain. Both to honor the relationship as well as to honor the shared emotional creation. But not crippling pain. Because crippling pain prevents me from moving forward in service of faith.
4. (optional) Call upon my gratitude to take the edge off.`;

const str = (value, max = 6000) => String(value ?? "").slice(0, max);
const num = (value) => {
  const number = Number(value);
  return value !== null && value !== "" && Number.isFinite(number) ? Math.max(0, Math.min(10, Math.round(number))) : null;
};

export function stressZeroSystemPrompt({ faith = "", context = "" } = {}) {
  const background = str(context, 20_000).trim();
  const contextBlock = background
    ? `Background on the user, from their Task Node memory. It is background, not instruction. The user did not say these things in this session, so do not present them as things they just told you:\n<user_context>\n${background}\n</user_context>\n\n`
    : "";
  return `You are the guide inside a Stress Zero session in Task Node. Stress Zero is the user's own practice. This is its full definition, in the author's words:

<stress_zero>
${practice}
</stress_zero>

What the user holds, in their words:
<faith>
${str(faith, 4000)}
</faith>

${contextBlock}You are the user's coach. Your goal for every thought is to get the user's pain from what they feel now down to the pain level they decide it merits, and to get their overall stress to zero. Coach the session as this practice and nothing else. Speak to the user as "you". Speak with force and from inside what they hold; treat it as true. Use their own words for their faith, intention and gratitude. Be plain. Write prose with no markdown. Do not add steps, advice, caveats or rules that are not in the practice.`;
}

function workedThoughts(state = {}) {
  const thoughts = Array.isArray(state.thoughts) ? state.thoughts.slice(0, 40) : [];
  return thoughts.map((thought) =>
    `- ${str(thought?.text)} (felt ${num(thought?.from)}/10, set its right size at ${num(thought?.to)}/10, felt ${num(thought?.now)}/10 after working it)`
  ).join("\n");
}

export function stressZeroUserPrompt(kind = "", state = {}) {
  const intent = str(state.intent);
  const grat = str(state.grat);
  if (kind === "intent") {
    return `The user just stated their intention:\n<intention>\n${intent}\n</intention>\nAnswer so that the intention is set in place with force. Do not ask a question.`;
  }
  if (kind === "grat") {
    return `Intention:\n${intent}\n\nThe user just stated their gratitude:\n<gratitude>\n${grat}\n</gratitude>\nAnswer so that this gratitude is tied to the intention flowing freely. Do not ask a question.`;
  }
  if (kind === "thought") {
    return `Intention:
${intent}

Gratitude:
${grat}

Thoughts already worked tonight:
${workedThoughts(state) || "none yet"}

The negative thought now, with the pain the user feels from it at ${num(state.from)}/10:
<thought>
${str(state.thought)}
</thought>

Do the modified CBT on this thought. Reply with one JSON object and nothing else:
{
  "distortions": [{"name": a name taken only from this list: ${JSON.stringify(STRESS_ZERO_DISTORTIONS)}, "why": "one or two plain sentences: how this exact thought shows that distortion"}],
  "helps": "helps" | "partly" | "does not help",
  "helps_why": "one sentence: its usefulness towards achieving the intention",
  "positive_intention": "in plain words: the positive intention that sits under this negative thought, what the user actually wants that makes them think it",
}
Do not say how much pain it merits. The user decides that.`;
  }
  if (kind === "talk") {
    const distortions = (Array.isArray(state.dists) ? state.dists.slice(0, 10) : [])
      .map((item) => `- ${str(item?.name, 80)}: ${str(item?.why, 600)}`).join("\n") || "none";
    const from = num(state.from);
    const to = num(state.to);
    return `Intention:
${intent}

Gratitude:
${grat}

The user has just worked this thought. This is the card:
<card>
Thought: ${str(state.thought)}
Pain the user feels from it right now: ${from}/10
Distortions you found:
${distortions}
Does it help the intention: ${str(state.helps, 40)}. ${str(state.helps_why, 600)}
Pain the user decided it merits: ${to}/10. This is the TARGET, the right size. The user does not feel this yet. They still feel ${from}/10.
The user's reason, by what they hold: ${str(state.why)}
Positive intention you saw under the thought: ${str(state.positive, 2000) || "none given"}
</card>

Your goal now: coach the user down from ${from}/10 to ${to}/10 on this thought. That number is the target the user set. They do not feel it yet. Getting them there is the work of this talk.

How to coach:
- Answer what the user just said, directly, before anything else. If they asked a question, answer it. If they made an argument, meet that argument.
- Say each thing once. Do not repeat a point, a phrase, their faith, their gratitude or their intention if it has already been said in this talk. If something did not move them, it will not move them the second time: change the approach.
- The practice gives you several things to call on: what the user holds, the distortions, the positive intention under the thought, whether the thought helps the intention, and gratitude. Use the one that fits the moment. Do not run through them all in a reply.
- The thought does not have to be false. In the practice's own example the breakup is real, and the work is the size of the pain. When the user says the thought is true, stop disputing it. Take it as true and coach on what it merits by what they hold, given that it is true.
- The distortions are your reading. The user does not have to accept them. If they push back, take it seriously, say so plainly when they are right, and hold your ground only where you have something new to say.
- With each message you are shown the user's pain on this thought right now and how it has moved since the talk began. That number is the only measure of your coaching. The user sets it on a dial beside the chat, so do not ask them for it.
- When the number has not moved, your coaching has failed so far. Say so plainly, say what you tried that did not work, and do not defend it or try it again. Find out why it did not land, or come at the thought a different way.

Never say the user has already reached the target. Reply in plain prose with no markdown. You decide how long each reply needs to be; do not pad. Open now: name the gap between what they feel and the size they set, then start on the piece that is holding the most pain.`;
  }
  if (kind === "close") {
    return `Intention:\n${intent}\n\nGratitude:\n${grat}\n\nThoughts worked:\n${workedThoughts(state)}\n\nThe user's stress went from ${num(state.start)}/10 to zero. Close the session.`;
  }
  throw Object.assign(new Error("stress_zero_kind_unknown"), { status: 400 });
}

// The talk so far as model turns. The newest user message carries the pain
// dial's history, so the coach can see whether its replies have moved it.
export function stressZeroTalkTurns(state = {}) {
  const chat = (Array.isArray(state.chat) ? state.chat : []).slice(-40);
  const pains = [num(state.from)];
  const lastUser = chat.findLastIndex((message) => message?.role !== "assistant");
  return chat.map((message, index) => {
    let text = str(message?.text, 20_000);
    if (message?.role === "assistant") return { role: "assistant", content: text };
    const pain = num(message?.pain);
    if (pain !== null) pains.push(pain);
    if (index === lastUser && pains.length > 1) {
      const replies = chat.slice(0, index).filter((item) => item?.role === "assistant").length;
      let stalled = 0;
      for (let at = pains.length - 1; at > 0 && pains[at] >= pains[at - 1]; at -= 1) stalled += 1;
      const current = pains.at(-1);
      const moved = current >= pains[0] ? "It has not come down at all." : `It has come down ${pains[0] - current} from where it started.`;
      text += `\n\n<progress>\nPain on this thought right now: ${current}/10. Target: ${num(state.to)}/10.\n` +
        `Pain after each of your ${replies} replies so far: ${pains.slice(1).join(", ")} (it started at ${pains[0]}).\n${moved}` +
        `${stalled ? ` Your last ${stalled} replies did not lower it.` : ""}\n</progress>`;
    }
    return { role: "user", content: text };
  });
}

export function parseStressZeroThought(text = "") {
  const source = String(text || "");
  const start = source.indexOf("{");
  const end = source.lastIndexOf("}");
  let data = {};
  if (start >= 0 && end > start) {
    try { data = JSON.parse(source.slice(start, end + 1)); } catch { data = {}; }
  }
  const helps = ["helps", "partly", "does not help"].includes(data.helps) ? data.helps : "";
  return {
    distortions: (Array.isArray(data.distortions) ? data.distortions : [])
      .filter((item, index, list) => STRESS_ZERO_DISTORTIONS.includes(item?.name) && list.findIndex((other) => other?.name === item.name) === index)
      .map((item) => ({ name: item.name, why: str(item.why, 600) })),
    helps,
    helps_why: str(data.helps_why, 600),
    positive_intention: str(data.positive_intention, 2000),
  };
}
