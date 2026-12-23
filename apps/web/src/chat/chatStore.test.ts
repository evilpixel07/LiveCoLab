import type { ChatJoinAck, ChatMessage, ChatSendAck } from "@livecolab/shared";
import { describe, expect, it } from "vitest";
import { ChatStore, newestRun } from "./chatStore";

const WORKSPACE = "6f1d1c8e-8f43-4a5e-9a51-2b4b1e0f6a10";
const SELF = "1d6f9a8e-3c2b-4e1a-9f0d-7b5c4a3e2d1f";
const ANA = "2a7e8b9c-4d3e-4f2a-8b1c-6d5e4f3a2b1c";

function message(
  seq: number,
  authorId = ANA,
  clientMsgId: string = crypto.randomUUID(),
): ChatMessage {
  return {
    id: crypto.randomUUID(),
    workspaceId: WORKSPACE,
    seq,
    clientMsgId,
    authorId,
    name: authorId === SELF ? "Me" : "Ana",
    body: `m${seq}`,
    createdAt: "2026-12-23T10:00:00.000Z",
  };
}

/** A store on a fake server that has `saved` messages; sends wait for `answer`. */
function setup(count = 0) {
  const saved = Array.from({ length: count }, (_, at) => message(at + 1));
  const sends: { clientMsgId: string; body: string; answer: (ack: ChatSendAck) => void }[] = [];
  const server = { saved, sends, failHistory: false, join: null as ChatJoinAck | null };
  const store = new ChatStore(SELF, {
    join: (onAck) => onAck(server.join ?? { ok: true, lastSeq: saved.at(-1)?.seq ?? 0 }),
    send: (payload, answer) => sends.push({ ...payload, answer }),
    history: ({ before = Infinity, limit }) =>
      Promise.resolve(
        server.failHistory ? null : saved.filter((item) => item.seq < before).slice(-limit),
      ),
  });
  const arrive = (item: ChatMessage) => {
    saved.push(item);
    store.received(item);
  };
  return { store, server, arrive };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const seqs = (store: ChatStore) => store.getView().messages.map((item) => item.seq);
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, at) => from + at);

describe("newestRun", () => {
  it("orders messages, keeps each once, and starts after the last hole", () => {
    const five = message(5);
    expect(newestRun([five, message(2), message(4), message(1), five]).map((m) => m.seq)).toEqual([
      4, 5,
    ]);
    expect(newestRun([])).toEqual([]);
  });
});

describe("unread count", () => {
  it("counts others' messages since the page loaded or the chat was last open", async () => {
    const { store, arrive } = setup(3);
    store.connected();
    expect(store.getView().unread).toBe(0);
    arrive(message(4));
    arrive(message(5, SELF));
    arrive(message(6));
    expect(store.getView().unread).toBe(2);

    store.setOpen(true);
    await settle();
    expect(store.getView().unread).toBe(0);
    expect(seqs(store)).toEqual(range(1, 6));
    arrive(message(7));
    store.setOpen(false);
    expect(store.getView().unread).toBe(0);
    arrive(message(8));
    expect(store.getView().unread).toBe(1);
  });

  it("counts what arrived while the connection was down", async () => {
    const { store, server } = setup(3);
    store.connected();
    store.disconnected();
    server.saved.push(message(4), message(5));
    store.connected();
    await settle();
    expect(store.getView().unread).toBe(2);
  });
});

describe("history", () => {
  it("opens on the newest page and adds older ones above it to the first message", async () => {
    const { store } = setup(170);
    store.connected();
    store.setOpen(true);
    await settle();
    expect(seqs(store)).toEqual(range(71, 170));
    expect(store.getView().hasOlder).toBe(true);
    await store.loadOlder();
    expect(seqs(store)).toEqual(range(21, 170));
    await store.loadOlder();
    expect(seqs(store)).toEqual(range(1, 170));
    expect(store.getView().hasOlder).toBe(false);
  });

  it("reads the newest page again when a message shows that some were missed", async () => {
    const { store, server, arrive } = setup(2);
    store.connected();
    store.setOpen(true);
    await settle();
    server.saved.push(message(3));
    arrive(message(4));
    await settle();
    expect(seqs(store)).toEqual([1, 2, 3, 4]);
  });

  it("keeps the messages shown when a page cannot be read, and reads it on request", async () => {
    const { store, server } = setup(120);
    server.failHistory = true;
    store.connected();
    store.setOpen(true);
    await settle();
    expect(store.getView().history).toBe("failed");
    server.failHistory = false;
    await store.refresh();
    server.failHistory = true;
    await store.loadOlder();
    expect(store.getView().older).toBe("failed");
    expect(seqs(store)).toEqual(range(21, 120));
  });
});

describe("sending", () => {
  it("shows a message at once and replaces it with the saved one, whichever copy is first", () => {
    const { store, server } = setup();
    store.connected();
    store.send("  hi  ");
    store.send("   ");
    expect(store.getView().pending).toMatchObject([{ body: "hi", error: null }]);
    const [sent] = server.sends;
    const saved = message(1, SELF, sent?.clientMsgId);
    store.received(saved);
    sent?.answer({ ok: true, message: saved });
    expect(store.getView().pending).toEqual([]);
    expect(seqs(store)).toEqual([1]);
  });

  it("holds messages while disconnected and sends them in order, under the same IDs", () => {
    const { store, server } = setup();
    store.connected();
    store.send("one");
    store.disconnected();
    store.send("two");
    expect(server.sends.map((item) => item.body)).toEqual(["one"]);
    store.connected();
    // "one" may not have reached the server, so it goes again with its own ID.
    expect(server.sends.map((item) => item.body)).toEqual(["one", "one", "two"]);
    expect(server.sends[1]?.clientMsgId).toBe(server.sends[0]?.clientMsgId);
  });

  it("keeps a refused message with the reason, to try again or discard", () => {
    const { store, server } = setup();
    store.connected();
    store.send("too fast");
    server.sends[0]?.answer({ ok: false, code: "rate_limited" });
    const [refused] = store.getView().pending;
    expect(refused?.error).toMatch(/too quickly/);
    // A reconnect does not send it by itself.
    store.disconnected();
    store.connected();
    expect(server.sends).toHaveLength(1);
    store.retry(refused?.clientMsgId ?? "");
    expect(server.sends[1]?.clientMsgId).toBe(refused?.clientMsgId);
    expect(store.getView().pending[0]?.error).toBeNull();
    store.discard(refused?.clientMsgId ?? "");
    expect(store.getView().pending).toEqual([]);
  });
});

describe("access", () => {
  it("closes when the person is not, or no longer, a member", () => {
    const removed = setup();
    removed.store.connected();
    removed.store.closed();
    removed.store.send("still here?");
    expect(removed.store.getView()).toMatchObject({ status: "closed", pending: [] });

    const outsider = setup();
    outsider.server.join = { ok: false, code: "not_found" };
    outsider.store.connected();
    expect(outsider.store.getView().status).toBe("closed");
  });
});
