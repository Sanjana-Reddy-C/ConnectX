import React, { useEffect, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';

type ActiveSession = {
  sessionId: string;
  ownerSocketId: string;
  controllerSocketId: string;
  controllerName: string;
};

type Input =
  | { type: 'move' | 'down' | 'up'; x: number; y: number; button?: 'left' | 'right' }
  | { type: 'scroll'; deltaX: number; deltaY: number }
  | { type: 'key'; key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean };

export function useRemoteControl(socket: Socket, roomId: string, stream: MediaStream | null) {
  const [sharedScreens, setSharedScreens] = useState<Set<string>>(new Set());
  const [pairCode, setPairCode] = useState('');
  const [agentReady, setAgentReady] = useState(false);
  const [incoming, setIncoming] = useState<{ controllerSocketId: string; controllerName: string } | null>(null);
  const [requestPending, setRequestPending] = useState(false);
  const [active, setActive] = useState<ActiveSession | null>(null);
  const [notice, setNotice] = useState('');

  // Mouse coordinates are meaningful only when sharing the ENTIRE primary monitor.
  // Sharing an individual window or browser tab remains view-only.
  const sharingWholeScreen = !!stream?.getVideoTracks()[0] &&
    stream.getVideoTracks()[0].readyState === 'live' &&
    stream.getVideoTracks()[0].getSettings().displaySurface === 'monitor';

  useEffect(() => {
    const onShares = (data: { ownerSocketIds?: string[] }) =>
      setSharedScreens(new Set(data.ownerSocketIds || []));
    const onShareState = (data: { ownerSocketId: string; active: boolean }) =>
      setSharedScreens((current) => {
        const next = new Set(current);
        if (data.active) next.add(data.ownerSocketId);
        else next.delete(data.ownerSocketId);
        return next;
      });
    const onCode = (data: { code: string }) => { setPairCode(data.code); setNotice('Enter this code in the desktop helper on your laptop.'); };
    const onAgent = (data: { ready: boolean }) => {
      setAgentReady(data.ready);
      if (data.ready) { setPairCode(''); setNotice('Desktop helper connected. Call participants can request control.'); }
    };
    const onIncoming = (data: { controllerSocketId: string; controllerName: string }) => setIncoming(data);
    const onPending = () => { setRequestPending(true); setNotice('Waiting for the sharer to approve.'); };
    const onDeclined = () => { setRequestPending(false); setNotice('Remote control request was declined.'); };
    const onStarted = (data: ActiveSession) => {
      setActive(data); setIncoming(null); setRequestPending(false);
      setNotice('Remote control is active. Either side can stop it at any time.');
    };
    const onStopped = (data: { reason: string }) => {
      setActive(null); setIncoming(null); setRequestPending(false); setNotice(data.reason);
    };
    const onError = (data: { message: string }) => { setRequestPending(false); setNotice(data.message); };

    socket.on('remote-control:shares', onShares);
    socket.on('remote-control:sharing-state', onShareState);
    socket.on('remote-control:pair-code', onCode);
    socket.on('remote-control:agent-ready', onAgent);
    socket.on('remote-control:incoming-request', onIncoming);
    socket.on('remote-control:request-pending', onPending);
    socket.on('remote-control:declined', onDeclined);
    socket.on('remote-control:started', onStarted);
    socket.on('remote-control:stopped', onStopped);
    socket.on('remote-control:error', onError);
    const refresh = () => socket.emit('remote-control:list-shares', roomId);
    socket.on('user-joined-room', refresh);
    socket.on('connect', refresh);
    refresh();
    return () => {
      socket.off('remote-control:shares', onShares);
      socket.off('remote-control:sharing-state', onShareState);
      socket.off('remote-control:pair-code', onCode);
      socket.off('remote-control:agent-ready', onAgent);
      socket.off('remote-control:incoming-request', onIncoming);
      socket.off('remote-control:request-pending', onPending);
      socket.off('remote-control:declined', onDeclined);
      socket.off('remote-control:started', onStarted);
      socket.off('remote-control:stopped', onStopped);
      socket.off('remote-control:error', onError);
      socket.off('user-joined-room', refresh);
      socket.off('connect', refresh);
    };
  }, [socket, roomId]);

  useEffect(() => {
    const sync = () => socket.emit('remote-control:sharing', { roomId, active: sharingWholeScreen });
    socket.on('connect', sync);
    if (socket.connected) sync();
    if (!sharingWholeScreen) { setPairCode(''); setAgentReady(false); setIncoming(null); }
    return () => {
      socket.off('connect', sync);
      if (socket.connected) socket.emit('remote-control:sharing', { roomId, active: false });
    };
  }, [socket, roomId, sharingWholeScreen]);

  const stop = () => {
    if (active) socket.emit('remote-control:stop', { sessionId: active.sessionId });
  };

  const sendInput = (event: Input) => {
    if (active && active.controllerSocketId === socket.id && socket.connected) {
      socket.emit('remote-control:input', { sessionId: active.sessionId, event });
    }
  };

  return {
    sharedScreens, sharingWholeScreen, pairCode, agentReady, incoming,
    requestPending, active, notice, sendInput, stop,
    createCode: () => socket.emit('remote-control:create-code', roomId),
    request: (ownerSocketId: string) => socket.emit('remote-control:request', { roomId, ownerSocketId }),
    respond: (allow: boolean) => {
      if (incoming) socket.emit('remote-control:respond', { controllerSocketId: incoming.controllerSocketId, allow });
      setIncoming(null);
      if (allow) setNotice('Waiting for confirmation on the desktop helper.');
    },
  };
}

export type RemoteControlState = ReturnType<typeof useRemoteControl>;

export function RemoteControlPanel({ control }: { control: RemoteControlState }) {
  return (
    <div className="flex flex-col gap-1 max-w-[300px] text-xs text-slate-200">
      {control.sharingWholeScreen && !control.agentReady && (
        <button type="button" onClick={control.createCode}
          className="px-3 py-2 rounded-lg bg-cyan-700 hover:bg-cyan-600 text-white">
          Connect desktop helper
        </button>
      )}
      {control.pairCode && <span className="font-mono text-amber-300 select-text">Pair code: {control.pairCode}</span>}
      {control.incoming && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-800 p-2">
          <span>{control.incoming.controllerName} wants to control your laptop.</span>
          <button onClick={() => control.respond(true)} className="px-2 py-1 bg-emerald-700 rounded">Allow</button>
          <button onClick={() => control.respond(false)} className="px-2 py-1 bg-rose-700 rounded">Decline</button>
        </div>
      )}
      {control.active && (
        <button onClick={control.stop} className="px-3 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white">
          Stop remote control
        </button>
      )}
      {control.notice && <span className="text-slate-400 truncate" title={control.notice}>{control.notice}</span>}
    </div>
  );
}

interface SurfaceProps {
  children: React.ReactNode;
  ownerSocketId: string;
  isSharing: boolean;
  control: RemoteControlState;
  socket: Socket;
}

/** Overlay for the video tile that already contains the peer's WebRTC stream. */
export function RemoteControlSurface({ children, ownerSocketId, isSharing, control, socket }: SurfaceProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const lastMove = useRef(0);
  const heldButton = useRef<'left' | 'right' | null>(null);
  const controlling = control.active?.ownerSocketId === ownerSocketId &&
    control.active.controllerSocketId === socket.id;
  const coveredScreen = isSharing || control.sharedScreens.has(ownerSocketId);

  const coordinates = (clientX: number, clientY: number) => {
    const video = rootRef.current?.querySelector('video');
    if (!video || !video.videoWidth || !video.videoHeight) return null;
    const rect = video.getBoundingClientRect();
    const scale = Math.min(rect.width / video.videoWidth, rect.height / video.videoHeight);
    const shownWidth = video.videoWidth * scale;
    const shownHeight = video.videoHeight * scale;
    const left = rect.left + (rect.width - shownWidth) / 2;
    const top = rect.top + (rect.height - shownHeight) / 2;
    const x = (clientX - left) / shownWidth;
    const y = (clientY - top) / shownHeight;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!controlling || Date.now() - lastMove.current < 35) return;
    const point = coordinates(e.clientX, e.clientY);
    if (!point) return;
    lastMove.current = Date.now();
    control.sendInput({ type: 'move', ...point });
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!controlling || (e.target as HTMLElement).closest('button')) return;
    const point = coordinates(e.clientX, e.clientY);
    if (!point || (e.button !== 0 && e.button !== 2)) return;
    e.preventDefault();
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture(e.pointerId);
    const button = e.button === 2 ? 'right' : 'left';
    heldButton.current = button;
    control.sendInput({ type: 'move', ...point });
    control.sendInput({ type: 'down', ...point, button });
  };

  const releaseButton = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!controlling || !heldButton.current) return;
    const point = coordinates(e.clientX, e.clientY) || { x: 0.5, y: 0.5 };
    control.sendInput({ type: 'up', ...point, button: heldButton.current });
    heldButton.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!controlling || (e.target as HTMLElement).closest('button')) return;
    if (e.key === 'Escape' && e.ctrlKey && e.shiftKey) { e.preventDefault(); control.stop(); return; }
    if (e.key.length !== 1 && !/^(Enter|Escape|Backspace|Delete|Tab| |Home|End|PageUp|PageDown|Insert|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|F([1-9]|1[0-2]))$/.test(e.key)) return;
    e.preventDefault();
    control.sendInput({ type: 'key', key: e.key, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey });
  };

  return (
    <div ref={rootRef} className={`relative h-full min-h-0 ${coveredScreen ? 'remote-control-screen' : ''} ${controlling ? 'outline outline-2 outline-emerald-400 cursor-crosshair' : ''}`}
      tabIndex={controlling ? 0 : undefined}
      onPointerMove={onPointerMove} onPointerDown={onPointerDown} onPointerUp={releaseButton} onPointerCancel={releaseButton}
      onContextMenu={controlling ? (e) => e.preventDefault() : undefined}
      onWheel={controlling ? (e) => {
        e.preventDefault();
        control.sendInput({ type: 'scroll', deltaX: e.deltaX, deltaY: e.deltaY });
      } : undefined}
      onKeyDown={onKeyDown}
    >
      {children}
      {coveredScreen && !controlling && !control.active && (
        <button type="button" disabled={control.requestPending} onClick={() => control.request(ownerSocketId)}
          className="absolute top-3 right-3 z-30 px-3 py-2 rounded-lg bg-cyan-700 hover:bg-cyan-600 disabled:opacity-50 text-white text-xs">
          {control.requestPending ? 'Request pending...' : 'Request control'}
        </button>
      )}
      {controlling && <span className="absolute bottom-12 right-3 bg-emerald-700 text-white text-xs px-2 py-1 rounded pointer-events-none">Control active — click screen to type</span>}
    </div>
  );
}

<a
  href="https://github.com/Sanjana-Reddy-C/ConnectX/releases/download/v1.0.0/ConnectX.Desktop.Helper.1.0.0.exe"
  target="_blank"
  rel="noopener noreferrer"
  className="inline-flex items-center justify-center gap-2 px-4 py-2
             bg-blue-600 hover:bg-blue-700 text-white rounded-lg
             font-medium transition-colors"
>
  Download Desktop Helper
</a>