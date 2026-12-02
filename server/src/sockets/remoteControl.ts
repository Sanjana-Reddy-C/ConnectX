import { randomBytes } from 'node:crypto';
import type { Server, Socket } from 'socket.io';
import { verifyToken } from '../middleware/auth.js';

type ControlInput =
  | { type: 'move' | 'down' | 'up'; x: number; y: number; button?: 'left' | 'right' }
  | { type: 'scroll'; deltaX: number; deltaY: number }
  | { type: 'key'; key: string; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; metaKey?: boolean };

type PendingControl = {
  controllerId: string;
  name: string;
  roomId: string;
  sessionId?: string;
  expiresAt?: number;
};

type ActiveControl = {
  sessionId: string;
  ownerId: string;
  controllerId: string;
  agentId: string;
  roomId: string;
  startedAt: number;
};

const MAX_SESSION_MS = 30 * 60 * 1000;
const PAIR_CODE_MS = 2 * 60 * 1000;
const APPROVAL_MS = 60 * 1000;

function validInput(value: unknown): value is ControlInput {
  if (!value || typeof value !== 'object') return false;
  const event = value as Record<string, unknown>;
  if (event.type === 'move' || event.type === 'down' || event.type === 'up') {
    return typeof event.x === 'number' && Number.isFinite(event.x) && event.x >= 0 && event.x <= 1 &&
      typeof event.y === 'number' && Number.isFinite(event.y) && event.y >= 0 && event.y <= 1 &&
      (event.button === undefined || event.button === 'left' || event.button === 'right');
  }
  if (event.type === 'scroll') {
    return typeof event.deltaX === 'number' && Number.isFinite(event.deltaX) && Math.abs(event.deltaX) <= 2000 &&
      typeof event.deltaY === 'number' && Number.isFinite(event.deltaY) && Math.abs(event.deltaY) <= 2000;
  }
  if (event.type === 'key') {
    const allowedKeys = new Set([
      'Enter', 'Escape', 'Backspace', 'Delete', 'Tab', ' ', 'Home', 'End',
      'PageUp', 'PageDown', 'Insert', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
      ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
    ]);
    return typeof event.key === 'string' && (event.key.length === 1 || allowedKeys.has(event.key)) &&
      ['ctrlKey', 'altKey', 'shiftKey', 'metaKey'].every((key) => event[key] === undefined || typeof event[key] === 'boolean');
  }
  return false;
}

/** All control decisions live on the server; clients cannot select a destination agent. */
export function setupRemoteControl(io: Server) {
  const sharing = new Map<string, string>(); // browser socket -> call room
  const pairCodes = new Map<string, { ownerId: string; roomId: string; expiresAt: number }>();
  const agents = new Map<string, string>(); // browser socket -> paired desktop socket
  const pending = new Map<string, PendingControl>();
  const active = new Map<string, ActiveControl>();
  const inputLimits = new Map<string, { at: number; count: number }>();

  const connected = (id: string) => io.sockets.sockets.get(id);
  const member = (socket: Socket | undefined, roomId: string) => !!socket && socket.rooms.has(roomId);

  const error = (socket: Socket, message: string) => {
    socket.emit('remote-control:error', { message });
  };

  const stop = (ownerId: string, reason = 'Remote control ended') => {
    const session = active.get(ownerId);
    active.delete(ownerId);
    pending.delete(ownerId);
    if (!session) return;
    const payload = { sessionId: session.sessionId, ownerSocketId: ownerId, reason };
    for (const id of [ownerId, session.controllerId, session.agentId]) {
      io.to(id).emit('remote-control:stopped', payload);
    }
  };

  const unpair = (ownerId: string, reason = 'Desktop helper disconnected') => {
    stop(ownerId, reason);
    const agentId = agents.get(ownerId);
    if (agentId) io.to(agentId).emit('remote-control:unpaired');
    agents.delete(ownerId);
    pending.delete(ownerId);
    io.to(ownerId).emit('remote-control:agent-ready', { ready: false });
  };

  const stopSharing = (ownerId: string) => {
    const roomId = sharing.get(ownerId);
    if (!roomId) return;
    sharing.delete(ownerId);
    unpair(ownerId, 'Screen sharing stopped');
    for (const [code, value] of pairCodes) if (value.ownerId === ownerId) pairCodes.delete(code);
    io.to(roomId).emit('remote-control:sharing-state', { ownerSocketId: ownerId, active: false });
  };

  io.on('connection', (socket) => {
    const token = socket.handshake.auth?.token;
    const user = typeof token === 'string' ? verifyToken(token) : null;
    const isBrowser = () => !!user;

    socket.on('remote-control:sharing', (data: { roomId?: string; active?: boolean }) => {
      if (!isBrowser() || !data || typeof data.roomId !== 'string' || !member(socket, data.roomId)) return;
      if (data.active === true) {
        const previousRoom = sharing.get(socket.id);
        if (previousRoom && previousRoom !== data.roomId) stopSharing(socket.id);
        sharing.set(socket.id, data.roomId);
        socket.to(data.roomId).emit('remote-control:sharing-state', { ownerSocketId: socket.id, active: true });
      } else if (data.active === false) {
        stopSharing(socket.id);
      }
    });

    socket.on('remote-control:list-shares', (roomId: string) => {
      if (!isBrowser() || typeof roomId !== 'string' || !member(socket, roomId)) return;
      const ownerSocketIds = [...sharing.entries()]
        .filter(([id, room]) => room === roomId && member(connected(id), roomId))
        .map(([id]) => id);
      socket.emit('remote-control:shares', { ownerSocketIds });
    });

    socket.on('remote-control:create-code', (roomId: string) => {
      if (!isBrowser() || typeof roomId !== 'string' || sharing.get(socket.id) !== roomId || !member(socket, roomId)) {
        return error(socket, 'Share your entire screen before pairing the desktop helper.');
      }
      unpair(socket.id, 'New pairing requested');
      for (const [code, value] of pairCodes) if (value.ownerId === socket.id) pairCodes.delete(code);
      const code = randomBytes(6).toString('hex').toUpperCase();
      pairCodes.set(code, { ownerId: socket.id, roomId, expiresAt: Date.now() + PAIR_CODE_MS });
      socket.emit('remote-control:pair-code', { code, expiresInSeconds: 120 });
    });

    // Desktop helper uses a one-time code, never the user's login JWT.
    socket.on('remote-control:pair-agent', (data: { code?: string }) => {
      if (isBrowser()) return error(socket, 'Use a separate desktop helper connection.');
      const code = typeof data?.code === 'string' ? data.code.trim().toUpperCase() : '';
      const entry = pairCodes.get(code);
      if (!entry || entry.expiresAt < Date.now() || sharing.get(entry.ownerId) !== entry.roomId ||
          !member(connected(entry.ownerId), entry.roomId)) return error(socket, 'Pairing code is invalid or expired.');
      pairCodes.delete(code);
      const oldOwnerId = socket.data.remoteControlOwnerId as string | undefined;
      if (oldOwnerId && agents.get(oldOwnerId) === socket.id) unpair(oldOwnerId, 'Desktop helper paired with a different call');
      unpair(entry.ownerId, 'Desktop helper reconnected');
      agents.set(entry.ownerId, socket.id);
      socket.data.remoteControlOwnerId = entry.ownerId;
      socket.emit('remote-control:paired', { roomId: entry.roomId });
      io.to(entry.ownerId).emit('remote-control:agent-ready', { ready: true });
    });

    socket.on('remote-control:request', (data: { ownerSocketId?: string; roomId?: string }) => {
      if (!isBrowser() || !data || typeof data.ownerSocketId !== 'string' || typeof data.roomId !== 'string') return;
      const { ownerSocketId, roomId } = data;
      if (ownerSocketId === socket.id || !member(socket, roomId) || !member(connected(ownerSocketId), roomId) ||
          sharing.get(ownerSocketId) !== roomId) return error(socket, 'The selected participant is not sharing their screen.');
      if (!agents.has(ownerSocketId) || !connected(agents.get(ownerSocketId)!)) return error(socket, 'The sharer needs to pair their desktop helper first.');
      if (active.has(ownerSocketId)) return error(socket, 'Another participant is controlling this screen.');
      if (pending.has(ownerSocketId) && pending.get(ownerSocketId)!.expiresAt! < Date.now()) pending.delete(ownerSocketId);
      if (pending.has(ownerSocketId)) return error(socket, 'Another remote-control request is in progress.');
      pending.set(ownerSocketId, { controllerId: socket.id, name: user!.name, roomId, expiresAt: Date.now() + APPROVAL_MS });
      io.to(ownerSocketId).emit('remote-control:incoming-request', { controllerSocketId: socket.id, controllerName: user!.name });
      socket.emit('remote-control:request-pending');
    });

    socket.on('remote-control:respond', (data: { controllerSocketId?: string; allow?: boolean }) => {
      if (!isBrowser() || !data) return;
      const request = pending.get(socket.id);
      if (!request || request.controllerId !== data.controllerSocketId || sharing.get(socket.id) !== request.roomId) return;
      if (!request.expiresAt || request.expiresAt < Date.now()) {
        pending.delete(socket.id);
        return error(socket, 'The control request expired. Ask the participant to try again.');
      }
      if (!data.allow) {
        pending.delete(socket.id);
        io.to(request.controllerId).emit('remote-control:declined');
        return;
      }
      const agentId = agents.get(socket.id);
      if (!agentId || !connected(agentId) || !member(connected(request.controllerId), request.roomId)) {
        pending.delete(socket.id);
        return error(socket, 'Desktop helper or participant disconnected.');
      }
      request.sessionId = randomBytes(16).toString('hex');
      request.expiresAt = Date.now() + APPROVAL_MS;
      io.to(agentId).emit('remote-control:agent-consent-request', {
        sessionId: request.sessionId, controllerName: request.name,
      });
    });

    socket.on('remote-control:agent-consent', (data: { sessionId?: string; allow?: boolean }) => {
      const ownerId = socket.data.remoteControlOwnerId as string | undefined;
      if (!ownerId || agents.get(ownerId) !== socket.id || !data) return;
      const request = pending.get(ownerId);
      if (!request || request.sessionId !== data.sessionId || !request.expiresAt) return;
      if (request.expiresAt < Date.now()) {
        pending.delete(ownerId);
        io.to(request.controllerId).emit('remote-control:declined');
        return;
      }
      pending.delete(ownerId);
      if (!data.allow || !member(connected(request.controllerId), request.roomId) || !member(connected(ownerId), request.roomId) ||
          sharing.get(ownerId) !== request.roomId) {
        io.to(request.controllerId).emit('remote-control:declined');
        return;
      }
      const session: ActiveControl = {
        sessionId: request.sessionId!, ownerId, controllerId: request.controllerId, agentId: socket.id,
        roomId: request.roomId, startedAt: Date.now(),
      };
      active.set(ownerId, session);
      const state = { sessionId: session.sessionId, ownerSocketId: ownerId, controllerSocketId: session.controllerId, controllerName: request.name };
      for (const id of [ownerId, request.controllerId, socket.id]) io.to(id).emit('remote-control:started', state);
    });

    socket.on('remote-control:input', (data: { sessionId?: string; event?: unknown }) => {
      if (!isBrowser() || !data || typeof data.sessionId !== 'string' || !validInput(data.event)) return;
      const session = [...active.values()].find((s) => s.controllerId === socket.id && s.sessionId === data.sessionId);
      if (!session) return;
      if (Date.now() - session.startedAt > MAX_SESSION_MS || !member(socket, session.roomId) ||
          !member(connected(session.ownerId), session.roomId) || sharing.get(session.ownerId) !== session.roomId ||
          agents.get(session.ownerId) !== session.agentId || !connected(session.agentId)) {
        stop(session.ownerId, 'Remote control expired or a participant left');
        return;
      }
      const limit = inputLimits.get(socket.id) || { at: Date.now(), count: 0 };
      if (Date.now() - limit.at > 1000) { limit.at = Date.now(); limit.count = 0; }
      if (++limit.count > 100) return;
      inputLimits.set(socket.id, limit);
      io.to(session.agentId).emit('remote-control:input', { sessionId: session.sessionId, event: data.event });
    });

    socket.on('remote-control:stop', (data: { sessionId?: string }) => {
      if (!data || typeof data.sessionId !== 'string') return;
      const session = [...active.values()].find((s) => s.sessionId === data.sessionId);
      if (session && [session.ownerId, session.controllerId, session.agentId].includes(socket.id)) {
        stop(session.ownerId, 'Stopped by a participant');
      }
    });

    const cleanup = () => {
      stopSharing(socket.id);
      for (const [ownerId, request] of pending) {
        if (request.controllerId === socket.id) pending.delete(ownerId);
      }
      for (const [ownerId, session] of active) {
        if (session.controllerId === socket.id) stop(ownerId, 'Controller disconnected');
      }
      for (const [ownerId, agentId] of agents) {
        if (agentId === socket.id) unpair(ownerId);
      }
      inputLimits.delete(socket.id);
    };
    socket.on('leave-room', cleanup);
    socket.on('disconnect', cleanup);
  });
}
