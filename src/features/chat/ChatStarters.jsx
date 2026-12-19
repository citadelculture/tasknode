import { CHAT_STARTER_PROMPTS } from "../../app/app-shell-shared.jsx";

export function ChatStarters({ onPick }) {
  return (
    <div className="chat-starter-prompts">
      {CHAT_STARTER_PROMPTS.map(({ icon: PromptIcon, text }) => (
        <button
          className="chat-starter-prompt"
          key={text}
          onClick={() => onPick(text)}
          type="button"
        >
          <PromptIcon aria-hidden="true" size={16} strokeWidth={1.75} />
          <span>{text}</span>
        </button>
      ))}
    </div>
  );
}
