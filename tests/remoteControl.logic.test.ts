import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Server } from 'socket.io';
import { setupRemoteControl } from '../server/src/sockets/remoteControl.js';
import { generateToken } from '../server/src/middleware/auth.js';

class FakeSocket {
  id: string;
  rooms = new Set<string>();
  data: Record<string, unknown> = {};
  handshake: { auth: { token?: string } };
  handlers = new Map<string, (...args: any[]) => void>();
  messages = new Map<string, any[]>();
  io!: FakeIO;

  constructor(id: string, token?: string) {
    this.id = id;
    this.handshake = { auth: { token } };
    this.rooms.add(id);
  }
  on(name: string, fn: (...args: any[]) => void) { this.handlers.set(name, fn); }
  // Sent from server to this fake client.
  emit(name: string, value: any) { this.messages.set(name, [...(this.messages.get(name) || []), value]); }
  // Sent from this fake client to the server.
  clientEmit(name: string, value: any) { this.handlers.get(name)?.(value); }
  to(room: string) { return this.io.route(room, this.id); }
  last(name: string) { return this.messages.get(name)?.at(-1); }
}

class FakeIO {
  sockets = { sockets: new Map<string, FakeSocket>() };
  onConnection?: (socket: FakeSocket) => void;
  on(name: string, fn: (socket: FakeSocket) => void) {
    if (name === 'connection') this.onConnection = fn;
  }
  add(socket: FakeSocket) {
    socket.io = this;
    this.sockets.sockets.set(socket.id, socket);
    this.onConnection?.(socket);
    return socket;
  }
  route(room: string, exclude?: string) {
    return { emit: (name: string, value: any) => {
      for (const socket of this.sockets.sockets.values()) {
        if (socket.id !== exclude && socket.rooms.has(room)) socket.emit(name, value);
      }
    } };
  }
  to(room: string) { return this.route(room); }
}

test('two approvals required and input cannot continue after screen share ends', () => {
  const io = new FakeIO();
  setupRemoteControl(io as unknown as Server);
  const owner = io.add(new FakeSocket('owner', generateToken({ id: 'a', email: 'a@test.test', name: 'Alice' })));
  const viewer = io.add(new FakeSocket('viewer', generateToken({ id: 'b', email: 'b@test.test', name: 'Bob' })));
  const agent = io.add(new FakeSocket('agent'));
  owner.rooms.add('room'); viewer.rooms.add('room');

  owner.clientEmit('remote-control:sharing', { roomId: 'room', active: true });
  owner.clientEmit('remote-control:create-code', 'room');
  const code = owner.last('remote-control:pair-code').code;
  agent.clientEmit('remote-control:pair-agent', { code });
  assert.ok(agent.last('remote-control:paired'));
  viewer.clientEmit('remote-control:request', { ownerSocketId: 'owner', roomId: 'room' });
  assert.equal(owner.last('remote-control:incoming-request').controllerName, 'Bob');
  owner.clientEmit('remote-control:respond', { controllerSocketId: 'viewer', allow: true });

  // There is NO active session yet: only the desktop helper may grant final consent.
  const sessionId = agent.last('remote-control:agent-consent-request').sessionId;
  viewer.clientEmit('remote-control:input', { sessionId, event: { type: 'move', x: 0.5, y: 0.5 } });
  assert.equal(agent.last('remote-control:input'), undefined);

  agent.clientEmit('remote-control:agent-consent', { sessionId, allow: true });
  assert.ok(viewer.last('remote-control:started'));
  viewer.clientEmit('remote-control:input', { sessionId, event: { type: 'move', x: 0.5, y: 0.5 } });
  assert.equal(agent.last('remote-control:input').event.x, 0.5);

  owner.clientEmit('remote-control:sharing', { roomId: 'room', active: false });
  assert.ok(viewer.last('remote-control:stopped'));
  const previousCount = agent.messages.get('remote-control:input')?.length;
  viewer.clientEmit('remote-control:input', { sessionId, event: { type: 'move', x: 1, y: 1 } });
  assert.equal(agent.messages.get('remote-control:input')?.length, previousCount);
});
