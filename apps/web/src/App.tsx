import { useEffect, useState } from 'react';
import { CardGallery } from './components/CardGallery';
import { Game } from './components/Game';
import { HeroBanner } from './components/HeroBanner';
import { Home } from './components/Home';
import { JoinForm } from './components/JoinForm';
import { Lobby } from './components/Lobby';
import { TablePreview } from './components/TablePreview';
import { useGame } from './store';

const ROOM_PATH = /^\/r\/([A-Za-z0-9]{6})\/?$/;

function roomFromPath(): string | null {
  const m = location.pathname.match(ROOM_PATH);
  return m ? (m[1] as string).toUpperCase() : null;
}

export function navigate(path: string) {
  history.pushState(null, '', path);
  dispatchEvent(new PopStateEvent('popstate'));
}

export function App() {
  const [code, setCode] = useState(roomFromPath);
  useEffect(() => {
    const onPop = () => setCode(roomFromPath());
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, []);

  if (import.meta.env.DEV && location.pathname === '/cards') return <CardGallery />;
  if (import.meta.env.DEV && location.pathname === '/table') return <TablePreview />;

  return (
    <>
      {code ? <RoomScreen key={code} code={code} /> : <Home />}
      {code && <ConnectionStatus />}
      <Toast />
    </>
  );
}

function RoomScreen({ code }: { code: string }) {
  const { conn, ready, playerId, room, game, lobbyView, closedReason, connect } = useGame();
  const [watching, setWatching] = useState(false);

  useEffect(() => {
    connect(code);
    return () => useGame.getState().disconnect();
  }, [code, connect]);

  if (closedReason) {
    return (
      <Centered>
        <p className="text-lg">{closedReason}</p>
        <button className="btn-secondary mt-6" onClick={() => navigate('/')}>
          Back home
        </button>
      </Centered>
    );
  }
  if (!room || !ready) {
    return (
      <Centered>
        <p className="animate-pulse text-muted">{conn === 'connecting' ? 'Connecting…' : 'Loading room…'}</p>
      </Centered>
    );
  }
  if (!playerId) {
    if (room.status !== 'lobby') {
      if (watching && game) return <Game />;
      return (
        <div className="mx-auto flex min-h-full max-w-md flex-col justify-center gap-4 p-6 text-center">
          <HeroBanner />
          <p className="mt-2 text-lg font-semibold">This game has already started.</p>
          <p className="text-sm text-muted">
            Room <span className="font-mono text-fg">{room.code}</span> · {room.players.length} players
          </p>
          <button className="btn-primary" onClick={() => setWatching(true)} disabled={!game}>
            👀 Watch this game
          </button>
          <p className="text-xs text-subtle">Spectators see the table live, but never anyone's cards.</p>
          <button className="btn-secondary" onClick={() => navigate('/')}>
            Back home
          </button>
        </div>
      );
    }
    return <JoinForm room={room} />;
  }
  if (room.status === 'lobby' || (lobbyView && room.status === 'finished' && room.hostId !== playerId)) return <Lobby />;
  if (!game) return <Centered>Dealing cards…</Centered>;
  return <Game />;
}

export function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-full flex-col items-center justify-center p-6 text-center">{children}</div>;
}

function Toast() {
  const toast = useGame((s) => s.toast);
  if (!toast) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 top-4 z-50 flex justify-center px-4">
      <div role="status" className="rounded-full bg-raised-2/95 px-4 py-2 text-sm shadow-lg ring-1 ring-line">{toast}</div>
    </div>
  );
}

function ConnectionStatus() {
  const { conn, ready, closedReason, reconnect } = useGame();
  if (closedReason || (conn === 'open' && ready) || conn === 'idle') return null;
  return (
    <div className="fixed inset-x-0 bottom-4 z-50 flex justify-center px-4">
      <div className="flex items-center gap-3 rounded-2xl bg-raised px-4 py-3 text-sm shadow-lg ring-1 ring-line">
        <p role="status">{conn === 'open' ? 'Restoring your seat…' : 'Connecting to the room…'}</p>
        <button className="btn-secondary px-3 py-1.5" onClick={reconnect}>Reconnect now</button>
      </div>
    </div>
  );
}
