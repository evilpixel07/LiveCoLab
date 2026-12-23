import { CHAT_MESSAGE_MAX_LENGTH, presenceColor, type ChatMessage } from "@livecolab/shared";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { useAuth } from "../auth/AuthContext";
import { AlertIcon, ClockIcon, LockIcon } from "../components/icons";
import { EmptyState, FailedState, LoadingSkeleton } from "../components/states";
import type { ChatStore, ChatView, PendingMessage } from "./chatStore";

const TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** This close to the end, the list follows new messages; this close to the top, it reads older. */
const END_PX = 40;
const TOP_PX = 80;

function Message({ message, own }: { message: ChatMessage; own: boolean }) {
  return (
    <li className="chat-message">
      <div className="chat-message-head">
        <span className={`presence-dot presence-color-${presenceColor(message.authorId)}`} />
        <span className="chat-author">{own ? `${message.name} (you)` : message.name}</span>
        <time className="meta" dateTime={message.createdAt}>
          {TIME_FORMAT.format(new Date(message.createdAt))}
        </time>
      </div>
      <p className="chat-body">{message.body}</p>
    </li>
  );
}

function Pending({
  message,
  waiting,
  store,
}: {
  message: PendingMessage;
  waiting: boolean;
  store: ChatStore;
}) {
  return (
    <li className="chat-message">
      <p className="chat-body">{message.body}</p>
      {message.error === null ? (
        <p className="meta chat-sending">
          <ClockIcon small />
          {waiting ? "Waiting for the connection" : "Sending"}
        </p>
      ) : (
        <>
          <div className="form-error" role="alert">
            <AlertIcon />
            <p>{message.error}</p>
          </div>
          <div className="comment-actions">
            <button
              type="button"
              className="button"
              onClick={() => store.retry(message.clientMsgId)}
            >
              Try again
            </button>
            <button
              type="button"
              className="button"
              onClick={() => store.discard(message.clientMsgId)}
            >
              Discard
            </button>
          </div>
        </>
      )}
    </li>
  );
}

function Composer({ store, focus }: { store: ChatStore; focus: boolean }) {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(store.draft);
  const [wantsFocus] = useState(focus);
  useEffect(() => {
    if (wantsFocus) field.current?.focus();
  }, [wantsFocus]);

  function change(next: string) {
    store.draft = next;
    setText(next);
  }
  function submit() {
    if (text.trim() === "") return;
    store.send(text);
    change("");
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter also ends an input method's composition, which must not send.
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  }
  return (
    <form
      className="chat-composer"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        submit();
        field.current?.focus();
      }}
    >
      <label className="field-label" htmlFor={id}>
        Message
      </label>
      <textarea
        ref={field}
        id={id}
        className="field-input chat-input"
        rows={2}
        maxLength={CHAT_MESSAGE_MAX_LENGTH}
        aria-describedby={`${id}-hint`}
        value={text}
        onChange={(event) => change(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className="chat-composer-end">
        <span id={`${id}-hint`} className="meta">
          Enter sends, Shift+Enter adds a line
        </span>
        <button type="submit" className="button button-primary">
          Send
        </button>
      </div>
    </form>
  );
}

function Messages({ store, view }: { store: ChatStore; view: ChatView }) {
  const selfId = useAuth().user?.id;
  const { messages, pending } = view;
  const list = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const shown = useRef({ first: 0, last: 0, pending: 0, height: 0 });
  const [hasNew, setHasNew] = useState(false);
  const last = messages.at(-1);
  // Only messages that arrive while the panel is open are read out, not the history.
  const [heardSeq, setHeardSeq] = useState<number | null>(null);
  if (heardSeq === null && view.history === "ready") setHeardSeq(last?.seq ?? 0);
  const announced =
    heardSeq !== null && last !== undefined && last.seq > heardSeq && last.authorId !== selfId
      ? `${last.name}: ${last.body}`
      : "";

  useLayoutEffect(() => {
    const element = list.current;
    if (element === null) return;
    const before = shown.current;
    const first = messages[0]?.seq ?? 0;
    const newest = messages.at(-1)?.seq ?? 0;
    if (atEnd.current || pending.length > before.pending) {
      element.scrollTop = element.scrollHeight;
    } else if (first < before.first) {
      // Older messages went in above: keep the ones being read where they are.
      element.scrollTop += element.scrollHeight - before.height;
    } else if (newest > before.last) {
      setHasNew(true);
    }
    shown.current = { first, last: newest, pending: pending.length, height: element.scrollHeight };
  }, [messages, pending]);

  function onScroll() {
    const element = list.current;
    if (element === null) return;
    atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < END_PX;
    if (atEnd.current) setHasNew(false);
    if (element.scrollTop < TOP_PX && view.hasOlder && view.older === "idle") {
      void store.loadOlder();
    }
  }
  return (
    <div className="chat-log-frame">
      <div
        ref={list}
        className="chat-log"
        role="log"
        aria-live="off"
        aria-label="Messages"
        tabIndex={0}
        onScroll={onScroll}
      >
        {view.hasOlder ? (
          <div className="chat-older">
            {view.older === "failed" ? (
              <p className="meta" role="alert">
                Older messages could not be loaded.
              </p>
            ) : null}
            <button
              type="button"
              className="button"
              disabled={view.older === "loading"}
              onClick={() => void store.loadOlder()}
            >
              {view.older === "loading" ? "Loading older messages" : "Load older messages"}
            </button>
          </div>
        ) : null}
        {messages.length === 0 && pending.length === 0 ? (
          <EmptyState title="No messages yet" headingLevel={3}>
            Send the first message. Everyone in this workspace can read it.
          </EmptyState>
        ) : (
          <ol className="chat-list">
            {messages.map((message) => (
              <Message key={message.id} message={message} own={message.authorId === selfId} />
            ))}
            {pending.map((message) => (
              <Pending
                key={message.clientMsgId}
                message={message}
                waiting={view.status !== "ready"}
                store={store}
              />
            ))}
          </ol>
        )}
      </div>
      {hasNew ? (
        <button
          type="button"
          className="button chat-new"
          onClick={() => {
            const element = list.current;
            if (element !== null) element.scrollTop = element.scrollHeight;
          }}
        >
          New messages
        </button>
      ) : null}
      <p className="visually-hidden" role="status">
        {announced}
      </p>
    </div>
  );
}

/** The workspace chat (COL-02, DESIGN.md "Presence and chat"): its messages and the composer. */
export function ChatPanel({
  store,
  view,
  focus,
}: {
  store: ChatStore;
  view: ChatView;
  /** Puts the cursor in the message box, when this person just opened the panel. */
  focus: boolean;
}) {
  if (view.status === "closed") {
    return (
      <div className="chat-notice">
        <LockIcon />
        <p>You no longer have access to this chat.</p>
      </div>
    );
  }
  return (
    <div className="chat-panel">
      {view.history === "ready" || view.messages.length > 0 ? (
        <Messages store={store} view={view} />
      ) : view.history === "failed" ? (
        <FailedState title="Could not load the chat" onRetry={() => void store.refresh()}>
          Check your connection and try again.
        </FailedState>
      ) : (
        <LoadingSkeleton shape="table" label="Loading the chat" />
      )}
      <Composer store={store} focus={focus} />
    </div>
  );
}
