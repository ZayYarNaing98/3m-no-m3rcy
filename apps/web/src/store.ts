import {
  CHAT_HISTORY,
  type ChatMessage,
  type ErrorInfo,
  type GameEvent,
  type PlayerView,
  type Reaction,
  type RoomView,
  type ServerMessage,
  type Throwable,
} from '@nomercy/engine';
import { create } from 'zustand';
import { describeEvent } from './events';
import { scheduleEvents } from './fxTiming';
import { loadAvatar } from './avatar';

type Conn = 'idle' | 'connecting' | 'open' | 'closed';
type Ack = { ok: true } | { ok: false; error: ErrorInfo };

interface SavedSeat {
  token: string;
  name: string;
}

interface State {
  code: string | null;
  conn: Conn;
  /** True once we know whether our saved token still owns a seat. */
  ready: boolean;
  playerId: string | null;
  room: RoomView | null;
  game: PlayerView | null;
  stateVersion: number;
  deadline: number | null;
  log: string[];
  /** Latest batch of game events, for animations. `seq` changes on every batch. */
  fx: { seq: number; events: GameEvent[] };
  /** Latest emoji reaction from anyone at the table. */
  reaction: { seq: number; playerId: string; emoji: Reaction } | null;
  /** Latest thing one player threw at another. */
  thrown: { seq: number; fromId: string; targetId: string; item: Throwable } | null;
  chat: ChatMessage[];
  chatOpen: boolean;
  /** Messages from others that arrived while the chat panel was closed. */
  chatUnread: number;
  toast: string | null;
  /** This player left the results screen for the lobby while the host decides what's next. */
  lobbyView: boolean;
  closedReason: string | null;

  connect(code: string): void;
  reconnect(): void;
  disconnect(): void;
  send(type: string, payload?: object): Promise<Ack>;
  join(name: string): Promise<Ack>;
  rename(name: string): Promise<Ack>;
  leave(): Promise<void>;
  react(emoji: Reaction): Promise<Ack>;
  throwAt(targetId: string, item: Throwable): Promise<Ack>;
  sendChat(text: string): Promise<Ack>;
  setChatOpen(open: boolean): void;
  showToast(message: string): void;
  setLobbyView(lobbyView: boolean): void;
}

const seatKey = (code: string) => `nomercy:seat:${code}`;
export const NAME_KEY = 'nomercy:name';
const AUTO_JOIN_KEY = 'nomercy:autojoin';

/** Marks a room to join without asking for a name again. */
export function setAutoJoin(code: string): void {
  try {
    sessionStorage.setItem(AUTO_JOIN_KEY, code);
  } catch {
    // Storage unavailable; the join form just asks as usual.
  }
}

/** True once if this room was marked by setAutoJoin. */
export function takeAutoJoin(code: string): boolean {
  try {
    const marked = sessionStorage.getItem(AUTO_JOIN_KEY) === code;
    sessionStorage.removeItem(AUTO_JOIN_KEY);
    return marked;
  } catch {
    return false;
  }
}

export function loadSeat(code: string): SavedSeat | null {
  try {
    const raw = localStorage.getItem(seatKey(code));
    return raw ? (JSON.parse(raw) as SavedSeat) : null;
  } catch {
    return null;
  }
}

function saveSeat(code: string, seat: SavedSeat | null) {
  try {
    if (seat) localStorage.setItem(seatKey(code), JSON.stringify(seat));
    else localStorage.removeItem(seatKey(code));
  } catch {
    // Storage unavailable (private mode); the seat just won't survive a refresh.
  }
}

let socket: WebSocket | null = null;
let intentionalClose = false;
let retry = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let requestSeq = 0;
const pending = new Map<string, (ack: Ack) => void>();
let pendingName = '';

function settlePending() {
  for (const resolve of pending.values()) resolve({ ok: false, error: { code: 'closed', message: 'Disconnected' } });
  pending.clear();
}

function closeSocket() {
  const previous = socket;
  socket = null;
  previous?.close();
  settlePending();
}

// A failed WebSocket handshake doesn't expose its HTTP status to the browser.
// Only a definitive lookup should turn a network interruption into a closed room.
export async function roomExists(code: string): Promise<boolean | null> {
  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`, {
      signal: AbortSignal.timeout(5000),
      cache: 'no-store',
    });
    if (res.status === 400) return false;
    if (!res.ok) return null;
    const { exists } = (await res.json()) as { exists?: boolean };
    return typeof exists === 'boolean' ? exists : null;
  } catch {
    return null;
  }
}

export const useGame = create<State>((set, get) => ({
  code: null,
  conn: 'idle',
  ready: false,
  playerId: null,
  room: null,
  game: null,
  stateVersion: 0,
  deadline: null,
  log: [],
  fx: { seq: 0, events: [] },
  reaction: null,
  thrown: null,
  chat: [],
  chatOpen: false,
  chatUnread: 0,
  toast: null,
  lobbyView: false,
  closedReason: null,

  connect(code) {
    clearTimeout(retryTimer);
    if (socket && get().code === code && get().conn !== 'closed') return;
    closeSocket();
    if (get().code !== code) retry = 0;
    intentionalClose = false;
    set({ code, conn: 'connecting', ready: false, closedReason: null, ...(get().code !== code ? freshRoom() : {}) });

    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/rooms/${code}/ws`);
    socket = ws;
    let opened = false;

    ws.onopen = async () => {
      if (socket !== ws) return;
      opened = true;
      retry = 0;
      set({ conn: 'open' });
      const seat = loadSeat(code);
      if (!seat) {
        set({ ready: true });
        return;
      }
      const ack = await get().send('room:rejoin', { playerToken: seat.token });
      if (socket !== ws) return;
      if (!ack.ok && (ack.error.code === 'timeout' || ack.error.code === 'closed')) {
        ws.close();
        return;
      }
      if (!ack.ok) {
        saveSeat(code, null);
        set({ playerId: null });
      }
      set({ ready: true });
    };

    ws.onmessage = (e) => {
      if (socket === ws) handleMessage(JSON.parse(e.data as string) as ServerMessage);
    };

    ws.onclose = async (e) => {
      if (socket !== ws) return;
      if (!opened && !intentionalClose) {
        const exists = await roomExists(code);
        if (socket !== ws) return;
        if (exists === false) {
          socket = null;
          saveSeat(code, null);
          set({ conn: 'closed', playerId: null, closedReason: 'This room has expired or the invite link is invalid.' });
          return;
        }
      }
      socket = null;
      settlePending();
      if (e.code === 4001) {
        saveSeat(code, null);
        set({ conn: 'closed', playerId: null, closedReason: 'The host removed you from the room.' });
        return;
      }
      if (e.code === 4000) {
        set({ conn: 'closed', closedReason: 'This room is open in another tab.' });
        return;
      }
      if (intentionalClose) {
        set({ conn: 'closed' });
        return;
      }
      set({ conn: 'connecting' });
      const delay = Math.min(10_000, 500 * 2 ** retry++);
      retryTimer = setTimeout(() => get().connect(code), delay);
    };
  },

  reconnect() {
    const { code, closedReason } = get();
    if (!code || closedReason) return;
    clearTimeout(retryTimer);
    closeSocket();
    retry = 0;
    get().connect(code);
  },

  disconnect() {
    intentionalClose = true;
    clearTimeout(retryTimer);
    closeSocket();
    set({ code: null, conn: 'idle', ...freshRoom() });
  },

  send(type, payload = {}) {
    return new Promise<Ack>((resolve) => {
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        resolve({ ok: false, error: { code: 'offline', message: 'Not connected' } });
        return;
      }
      const requestId = `q${++requestSeq}`;
      const timer = setTimeout(() => {
        pending.get(requestId)?.({ ok: false, error: {
          code: 'timeout', message: 'No response yet. Check the table before trying again.',
        } });
      }, 10_000);
      const finish = (ack: Ack) => {
        clearTimeout(timer);
        pending.delete(requestId);
        resolve(ack);
      };
      pending.set(requestId, finish);
      try {
        socket.send(JSON.stringify({ type, requestId, payload }));
      } catch {
        finish({ ok: false, error: { code: 'closed', message: 'Disconnected' } });
      }
    }).then((ack) => {
      if (!ack.ok && ack.error.code !== 'closed') get().showToast(ack.error.message);
      return ack;
    });
  },

  async join(name) {
    pendingName = name;
    return get().send('room:join', { name, avatar: loadAvatar() });
  },

  async rename(name) {
    const ack = await get().send('room:rename', { name });
    const code = get().code;
    if (ack.ok) {
      const seat = code ? loadSeat(code) : null;
      if (code && seat) saveSeat(code, { ...seat, name: name.trim() });
      try {
        localStorage.setItem(NAME_KEY, name.trim());
      } catch {
        // Storage unavailable; the new name just won't be suggested next time.
      }
    }
    return ack;
  },

  async leave() {
    const code = get().code;
    await get().send('room:leave');
    if (code) saveSeat(code, null);
    get().disconnect();
  },

  react(emoji) {
    return get().send('room:react', { emoji });
  },

  throwAt(targetId, item) {
    return get().send('room:throw', { targetId, item });
  },

  sendChat(text) {
    return get().send('room:chat', { text });
  },

  setLobbyView(lobbyView) {
    set({ lobbyView });
  },

  setChatOpen(open) {
    set(open ? { chatOpen: true, chatUnread: 0 } : { chatOpen: false });
  },

  showToast(message) {
    clearTimeout(toastTimer);
    set({ toast: message });
    toastTimer = setTimeout(() => set({ toast: null }), 3000);
  },
}));

// Table state (game and room) can be held back briefly so an elimination or a
// win plays out on screen before seats change and the results sheet appears.
let holdUntil = 0;
let held: Partial<State> | null = null;
let holdTimer: ReturnType<typeof setTimeout> | undefined;

function setTable(update: Partial<State>) {
  const wait = holdUntil - Date.now();
  if (wait <= 0) {
    useGame.setState(update);
    return;
  }
  held = { ...held, ...update };
  clearTimeout(holdTimer);
  holdTimer = setTimeout(() => {
    const pending = held;
    held = null;
    if (pending) useGame.setState(pending);
  }, wait);
}

function clearHold() {
  holdUntil = 0;
  held = null;
  clearTimeout(holdTimer);
}

function holdForClimax(events: GameEvent[]) {
  if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const { climax } = scheduleEvents(events);
  if (climax === null) return;
  // A win also gets time for "Winner!" and the fanfare before the results sheet.
  const extra = events.some((e) => e.type === 'won') ? 900 : 50;
  holdUntil = Math.max(holdUntil, Date.now() + climax + extra);
}

const logTimers = new Set<ReturnType<typeof setTimeout>>();

function freshRound() {
  clearHold();
  for (const timer of logTimers) clearTimeout(timer);
  logTimers.clear();
  return { game: null, stateVersion: 0, deadline: null, log: [], lobbyView: false };
}

function freshRoom() {
  return {
    ...freshRound(),
    ready: false,
    playerId: null,
    room: null,
    chat: [],
    chatOpen: false,
    chatUnread: 0,
  };
}

function handleMessage(msg: ServerMessage) {
  const { getState: get, setState: set } = useGame;
  switch (msg.type) {
    case 'ack': {
      const resolve = pending.get(msg.requestId);
      pending.delete(msg.requestId);
      resolve?.(msg.ok ? { ok: true } : { ok: false, error: msg.error });
      break;
    }
    case 'welcome': {
      const prev = loadSeat(msg.roomCode);
      saveSeat(msg.roomCode, { token: msg.playerToken, name: prev?.name ?? pendingName });
      set({ playerId: msg.playerId });
      break;
    }
    case 'room:state': {
      const previous = held?.room ?? get().room;
      // A rematch can skip the lobby, even while the last win is still animating.
      const newRound = msg.room.status === 'playing' &&
        (previous?.status !== 'playing' || previous.gamesPlayed !== msg.room.gamesPlayed);
      if (newRound || (msg.room.status === 'lobby' && previous?.status !== 'lobby')) {
        set({ ...freshRound(), room: msg.room });
      } else {
        setTable({ room: msg.room });
      }
      break;
    }
    case 'game:state':
      setTable({ game: msg.game, stateVersion: msg.stateVersion, deadline: msg.deadline });
      break;
    case 'game:events': {
      // "Out" and "won" lines wait for their moment on screen, like the table does.
      const { at } = scheduleEvents(msg.events);
      const climaxes: GameEvent[] = msg.events.filter((e) => e.type === 'eliminated' || e.type === 'won');
      appendLog(msg.events.filter((e) => !climaxes.includes(e)));
      for (const e of climaxes) {
        const timer = setTimeout(() => {
          logTimers.delete(timer);
          appendLog([e]);
        }, at[msg.events.indexOf(e)] ?? 0);
        logTimers.add(timer);
      }
      set({ fx: { seq: get().fx.seq + 1, events: msg.events } });
      holdForClimax(msg.events);
      break;
    }
    case 'chat:history':
      set({ chat: msg.messages });
      break;
    case 'chat': {
      const { chat, chatOpen, chatUnread, playerId } = get();
      const mine = msg.message.playerId === playerId;
      set({
        chat: [...chat, msg.message].slice(-CHAT_HISTORY),
        chatUnread: chatOpen || mine ? chatUnread : chatUnread + 1,
      });
      break;
    }
    case 'reaction':
      set({ reaction: { seq: (get().reaction?.seq ?? 0) + 1, playerId: msg.playerId, emoji: msg.emoji } });
      break;
    case 'throw':
      set({
        thrown: { seq: (get().thrown?.seq ?? 0) + 1, fromId: msg.fromId, targetId: msg.targetId, item: msg.item },
      });
      break;
    case 'notice':
      get().showToast(msg.text);
      break;
    case 'error':
      get().showToast(msg.error.message);
      break;
  }
}

function appendLog(events: GameEvent[]) {
  const { game, playerId, log } = useGame.getState();
  const names = new Map(game?.players.map((p) => [p.id, p.id === playerId ? 'You' : p.name]) ?? []);
  const lines = events.map((e) => describeEvent(e, (id) => names.get(id) ?? 'Someone')).filter((l): l is string => !!l);
  useGame.setState({ log: [...log, ...lines].slice(-40) });
}
