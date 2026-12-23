import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useAuth } from "../auth/AuthContext";
import { useRealtime } from "../realtime/socket";
import { ChatStore, chatTransport, type ChatView } from "./chatStore";

const ChatContext = createContext<ChatStore | null>(null);

/**
 * Keeps the workspace's chat for as long as its pages are open, so the open panel, the draft, and
 * the unread count carry over from one page of the workspace to the next.
 */
export function ChatProvider({
  workspaceId,
  children,
}: {
  workspaceId: string;
  children: ReactNode;
}) {
  const socket = useRealtime();
  const selfId = useAuth().user?.id;
  const store = useMemo(
    () =>
      socket === null || selfId === undefined
        ? null
        : new ChatStore(selfId, chatTransport(socket, workspaceId)),
    [socket, selfId, workspaceId],
  );
  useEffect(() => {
    if (socket === null || store === null) return;
    const onConnect = () => store.connected();
    const onDisconnect = () => store.disconnected();
    // The socket may be in more than one workspace's chat: it stays in one it navigated from.
    const ours = (payload: unknown) =>
      typeof payload === "object" &&
      payload !== null &&
      (payload as { workspaceId?: unknown }).workspaceId === workspaceId;
    const onMessage = (payload: unknown) => {
      if (ours(payload)) store.received(payload);
    };
    const onClosed = (payload: unknown) => {
      if (ours(payload)) store.closed();
    };
    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.on("chat:message", onMessage);
    socket.on("chat:closed", onClosed);
    if (socket.connected) store.connected();
    return () => {
      store.disconnected();
      socket.off("connect", onConnect);
      socket.off("disconnect", onDisconnect);
      socket.off("chat:message", onMessage);
      socket.off("chat:closed", onClosed);
    };
  }, [socket, store, workspaceId]);
  return <ChatContext.Provider value={store}>{children}</ChatContext.Provider>;
}

const noSubscription = () => () => undefined;
const noView = () => null;

/** The workspace's chat, or null before the live connection exists. */
export function useChat(): { store: ChatStore; view: ChatView } | null {
  const store = useContext(ChatContext);
  const view = useSyncExternalStore<ChatView | null>(
    store?.subscribe ?? noSubscription,
    store?.getView ?? noView,
    noView,
  );
  return store === null || view === null ? null : { store, view };
}
