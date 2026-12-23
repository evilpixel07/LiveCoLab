import {
  CHAT_PAGE,
  CHAT_PAGE_MAX,
  chatHistoryResponseSchema,
  chatMessageSchema,
  type ChatErrorCode,
  type ChatJoinAck,
  type ChatMessage,
  type ChatSendAck,
  type ChatSendPayload,
} from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { getJson } from "../lib/api";
import { backoffDelay } from "../realtime/socket";

// The workspace chat on this page (COL-02, PRD D57). Messages have gapless numbers, so the store
// keeps one unbroken run ending at the newest: a hole means messages were missed, and the newest
// page is read again. The store joins the chat while the panel is closed too, to count what
// arrives.

/** A message this person sent that the server has not confirmed. */
export interface PendingMessage {
  clientMsgId: string;
  body: string;
  /** Why it was refused; null while it is being sent or waits for the connection. */
  error: string | null;
}

export interface ChatView {
  /** `closed`: this person is no longer a member of the workspace. */
  status: "connecting" | "ready" | "closed";
  open: boolean;
  /** The newest page: not read yet, being read, shown, or not readable. */
  history: "idle" | "loading" | "ready" | "failed";
  older: "idle" | "loading" | "failed";
  hasOlder: boolean;
  messages: readonly ChatMessage[];
  pending: readonly PendingMessage[];
  /** Others' messages since the page loaded or the chat was last open; never saved. */
  unread: number;
}

export interface ChatTransport {
  join: (onAck: (ack: ChatJoinAck) => void) => void;
  send: (payload: Omit<ChatSendPayload, "workspaceId">, onAck: (ack: ChatSendAck) => void) => void;
  /** A page of messages, oldest first; null when it could not be read. */
  history: (query: { before?: number; limit: number }) => Promise<ChatMessage[] | null>;
}

const REFUSED: Record<ChatErrorCode, string> = {
  rate_limited: "You’re sending messages too quickly. Wait a few seconds, then try again.",
  invalid: "This message can’t be sent. Shorten it or remove unusual characters.",
  forbidden: "You can’t send messages in this chat.",
  not_found: "You no longer have access to this chat.",
  unauthenticated: "Your session has ended. Sign in again.",
  unavailable: "The message wasn’t sent. Try again.",
};

/** The messages by number, each once, from the last hole on. */
export function newestRun(messages: readonly ChatMessage[]): ChatMessage[] {
  const bySeq = [...new Map(messages.map((message) => [message.seq, message])).values()].sort(
    (a, b) => a.seq - b.seq,
  );
  let start = bySeq.length - 1;
  while (start > 0 && (bySeq[start - 1]?.seq ?? 0) + 1 === bySeq[start]?.seq) start -= 1;
  return bySeq.slice(Math.max(start, 0));
}

export class ChatStore {
  /** The text being written, kept while the panel is closed. */
  draft = "";
  private view: ChatView = {
    status: "connecting",
    open: false,
    history: "idle",
    older: "idle",
    hasOlder: false,
    messages: [],
    pending: [],
    unread: 0,
  };
  private readonly listeners = new Set<() => void>();
  /** Messages up to this number are read; null until the first join. */
  private readSeq: number | null = null;
  private refreshAgain = false;
  private joinAttempt = 0;
  private joinTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly selfId: string,
    private readonly transport: ChatTransport,
  ) {}

  getView = (): ChatView => this.view;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** The socket (re)connected: joins, reads what was missed, and sends what is waiting. */
  connected(): void {
    clearTimeout(this.joinTimer);
    this.transport.join((ack) => {
      if (!ack.ok) {
        if (ack.code === "not_found") this.closed();
        else if (ack.code !== "unauthenticated") {
          this.joinTimer = setTimeout(() => this.connected(), backoffDelay(this.joinAttempt));
          this.joinAttempt += 1;
        }
        return;
      }
      this.joinAttempt = 0;
      const known = this.view.messages.at(-1)?.seq ?? this.readSeq;
      this.readSeq ??= ack.lastSeq;
      this.update({ status: "ready" });
      if (known !== null && ack.lastSeq > known) void this.refresh();
      // Sending one again is safe: the server saves each `clientMsgId` once.
      for (const message of this.view.pending) {
        if (message.error === null) this.transmit(message);
      }
    });
  }

  disconnected(): void {
    clearTimeout(this.joinTimer);
    if (this.view.status === "ready") this.update({ status: "connecting" });
  }

  closed(): void {
    clearTimeout(this.joinTimer);
    this.update({ status: "closed" });
  }

  /** A `chat:message` from the server; a malformed one is ignored. */
  received(payload: unknown): void {
    const parsed = chatMessageSchema.safeParse(payload);
    if (parsed.success) this.add(parsed.data);
  }

  setOpen(open: boolean): void {
    if (open === this.view.open) return;
    this.update({ open });
    if (open && this.view.history !== "ready") void this.refresh();
  }

  /** Reads the newest page and joins it to what is here. */
  async refresh(): Promise<void> {
    if (this.view.history === "loading") {
      this.refreshAgain = true;
      return;
    }
    this.update({ history: "loading" });
    const page = await this.transport.history({ limit: CHAT_PAGE_MAX });
    if (page === null) this.update({ history: "failed" });
    else this.merge(page, { history: "ready" });
    if (this.refreshAgain) {
      this.refreshAgain = false;
      await this.refresh();
    }
  }

  async loadOlder(): Promise<void> {
    const first = this.view.messages[0];
    if (first === undefined || first.seq === 1 || this.view.older === "loading") return;
    this.update({ older: "loading" });
    const page = await this.transport.history({ before: first.seq, limit: CHAT_PAGE });
    if (page === null) this.update({ older: "failed" });
    else this.merge(page, { older: "idle" });
  }

  /** Sends a message now, or once the chat is connected. Blank text is ignored. */
  send(text: string): void {
    const body = text.trim();
    if (body === "" || this.view.status === "closed") return;
    const message = { clientMsgId: crypto.randomUUID(), body, error: null };
    this.update({ pending: [...this.view.pending, message] });
    this.transmit(message);
  }

  /** Sends a refused message again, under the same ID. */
  retry(clientMsgId: string): void {
    const message = this.view.pending.find((item) => item.clientMsgId === clientMsgId);
    if (message === undefined) return;
    this.setError(clientMsgId, null);
    this.transmit(message);
  }

  discard(clientMsgId: string): void {
    this.update({ pending: this.view.pending.filter((item) => item.clientMsgId !== clientMsgId) });
  }

  private transmit({ clientMsgId, body }: PendingMessage): void {
    if (this.view.status !== "ready") return;
    this.transport.send({ clientMsgId, body }, (ack) => {
      if (ack.ok) {
        this.add(ack.message);
        return;
      }
      this.setError(clientMsgId, REFUSED[ack.code]);
      if (ack.code === "not_found") this.closed();
    });
  }

  private setError(clientMsgId: string, error: string | null): void {
    this.update({
      pending: this.view.pending.map((item) =>
        item.clientMsgId === clientMsgId ? { ...item, error } : item,
      ),
    });
  }

  private add(message: ChatMessage): void {
    const last = this.view.messages.at(-1);
    if (last !== undefined && message.seq > last.seq + 1) {
      void this.refresh();
      return;
    }
    this.merge([message]);
  }

  private merge(messages: readonly ChatMessage[], change: Partial<ChatView> = {}): void {
    const merged = newestRun([...this.view.messages, ...messages]);
    const saved = new Set(
      messages.filter((item) => item.authorId === this.selfId).map((item) => item.clientMsgId),
    );
    this.update({
      ...change,
      messages: merged,
      hasOlder: (merged[0]?.seq ?? 1) > 1,
      pending: this.view.pending.filter((item) => !saved.has(item.clientMsgId)),
    });
  }

  private update(change: Partial<ChatView>): void {
    const next = { ...this.view, ...change };
    if (next.open) this.readSeq = next.messages.at(-1)?.seq ?? this.readSeq;
    const read = this.readSeq;
    next.unread =
      read === null
        ? 0
        : next.messages.filter((item) => item.seq > read && item.authorId !== this.selfId).length;
    this.view = next;
    for (const listener of this.listeners) listener();
  }
}

/** The chat events of `socket` and the history route, for one workspace. */
export function chatTransport(socket: Socket, workspaceId: string): ChatTransport {
  return {
    join(onAck) {
      if (socket.connected) socket.emit("chat:join", { workspaceId }, onAck);
    },
    send(payload, onAck) {
      if (socket.connected) socket.emit("chat:send", { workspaceId, ...payload }, onAck);
    },
    async history({ before, limit }) {
      const query = new URLSearchParams({ limit: String(limit) });
      if (before !== undefined) query.set("before", String(before));
      try {
        const { status, body } = await getJson(
          `/api/workspaces/${encodeURIComponent(workspaceId)}/chat?${query.toString()}`,
        );
        if (status !== 200) return null;
        return chatHistoryResponseSchema.safeParse(body).data?.messages ?? null;
      } catch {
        return null;
      }
    },
  };
}
