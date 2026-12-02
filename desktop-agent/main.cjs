const path = require('node:path');
const { app, BrowserWindow, ipcMain, dialog, globalShortcut } = require('electron');
const { io } = require('socket.io-client');

let win;
let socket;
let activeSession = null;
let inputQueue = Promise.resolve();
let heldButton = null;
let robot;

function notify(message, state = 'idle') {
  if (win && !win.isDestroyed()) win.webContents.send('helper-status', { message, state });
}

function releaseMouse() {
  if (!heldButton || !robot) return;
  try { robot.mouseToggle('up', heldButton); } catch (_) { /* best effort */ }
  heldButton = null;
}

function stopControl() {
  if (activeSession && socket?.connected) {
    socket.emit('remote-control:stop', { sessionId: activeSession });
  }
  activeSession = null;
  releaseMouse();
  notify('Remote control stopped. You can disconnect the helper.', 'paired');
}

function disconnect() {
  stopControl();
  if (socket) { socket.removeAllListeners(); socket.disconnect(); socket = null; }
  notify('Disconnected', 'idle');
}

const keyNames = {
  Enter: 'enter', Escape: 'escape', Backspace: 'backspace', Delete: 'delete',
  Tab: 'tab', ' ': 'space', Home: 'home', End: 'end', PageUp: 'pageup',
  PageDown: 'pagedown', Insert: 'insert', ArrowUp: 'up', ArrowDown: 'down',
  ArrowLeft: 'left', ArrowRight: 'right',
};

const shiftedSymbols = {
  '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7',
  '*': '8', '(': '9', ')': '0', '_': '-', '+': '=', '{': '[', '}': ']',
  '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`',
};

function executeInput(event) {
  if (!robot || !activeSession || !event || typeof event !== 'object') return;
  const screen = robot.getScreenSize();

  if (event.type === 'move' || event.type === 'down' || event.type === 'up') {
    const x = Math.max(0, Math.min(screen.width - 1, Math.round(event.x * (screen.width - 1))));
    const y = Math.max(0, Math.min(screen.height - 1, Math.round(event.y * (screen.height - 1))));
    robot.moveMouse(x, y);
    if (event.type === 'down') {
      const button = event.button === 'right' ? 'right' : 'left';
      releaseMouse();
      robot.mouseToggle('down', button);
      heldButton = button;
    } else if (event.type === 'up') {
      releaseMouse();
    }
  } else if (event.type === 'scroll') {
    robot.scrollMouse(Math.round(-event.deltaX / 35), Math.round(-event.deltaY / 35));
  } else if (event.type === 'key') {
    const modifiers = [];
    if (event.ctrlKey) modifiers.push('control');
    if (event.altKey) modifiers.push('alt');
    if (event.metaKey) modifiers.push(process.platform === 'darwin' ? 'command' : 'command');
    let key = keyNames[event.key] || event.key;
    if (shiftedSymbols[key]) { key = shiftedSymbols[key]; if (!modifiers.includes('shift')) modifiers.push('shift'); }
    if (event.shiftKey && !modifiers.includes('shift')) modifiers.push('shift');
    if (key.length === 1) key = key.toLowerCase();
    robot.keyTap(key, modifiers);
  }
}

async function connectAgent(serverUrl, code) {
  disconnect();
  let url;
  try { url = new URL(serverUrl); } catch (_) { throw new Error('Enter a valid ConnectX website URL.'); }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('Use an HTTPS website URL, or http://localhost:3000 for local development.');
  }
  if (typeof code !== 'string' || !/^[A-F\d]{12}$/i.test(code.trim())) {
    throw new Error('Enter the 12-character code shown in the ConnectX call.');
  }
  try { robot = require('@jitsi/robotjs'); }
  catch (err) { throw new Error(`Desktop input driver could not load: ${err.message}`); }

  const pairedCode = code.trim().toUpperCase();
  let firstConnect = true;
  socket = io(url.origin, { transports: ['websocket', 'polling'], reconnectionAttempts: 3, timeout: 10000 });
  socket.on('connect', () => {
    if (firstConnect) { socket.emit('remote-control:pair-agent', { code: pairedCode }); firstConnect = false; }
    else notify('Connection restored. Generate a fresh pair code in ConnectX.', 'error');
  });
  socket.on('connect_error', (err) => notify(`Could not connect: ${err.message}`, 'error'));
  socket.on('disconnect', () => { activeSession = null; releaseMouse(); notify('Connection lost. Pair again to continue.', 'error'); });
  socket.on('remote-control:paired', () => notify('Paired with the screen sharer. Waiting for a control request.', 'paired'));
  socket.on('remote-control:unpaired', () => disconnect());
  socket.on('remote-control:error', (data) => notify(data.message || 'Unable to pair.', 'error'));
  socket.on('remote-control:agent-consent-request', async (data) => {
    if (!socket?.connected || !data?.sessionId) return;
    const originalSocket = socket;
    const result = await dialog.showMessageBox(win, {
      type: 'warning', buttons: ['Deny', 'Allow control'], defaultId: 0, cancelId: 0,
      title: 'ConnectX remote-control permission',
      message: `${data.controllerName} wants to control your laptop.`,
      detail: 'They can open applications, edit and save your files, and use the mouse and keyboard until you stop control. Only allow someone you trust.',
      noLink: true,
    });
    if (socket !== originalSocket || !socket.connected) return;
    socket.emit('remote-control:agent-consent', { sessionId: data.sessionId, allow: result.response === 1 });
  });
  socket.on('remote-control:started', (data) => {
    activeSession = data.sessionId;
    notify(`CONTROL ACTIVE — ${data.controllerName}. Stop with Ctrl+Alt+Shift+X or the Stop button.`, 'active');
  });
  socket.on('remote-control:stopped', (data) => {
    activeSession = null; releaseMouse(); notify(data.reason || 'Control ended', 'paired');
  });
  socket.on('remote-control:input', (data) => {
    if (!activeSession || data?.sessionId !== activeSession) return;
    const intendedSession = activeSession;
    inputQueue = inputQueue.then(() => {
      if (activeSession === intendedSession) executeInput(data.event);
    }).catch((err) => {
      notify(`Input failed: ${err.message}`, 'error');
      stopControl();
    });
  });
  notify('Connecting to ConnectX...', 'waiting');
  return true;
}

app.whenReady().then(() => {
  win = new BrowserWindow({
    width: 480, height: 430, minWidth: 440, minHeight: 410,
    title: 'ConnectX Desktop Helper',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  if (!globalShortcut.register('CommandOrControl+Alt+Shift+X', stopControl)) {
    notify('Emergency shortcut unavailable; keep the Stop button accessible.', 'error');
  }
  ipcMain.handle('connect', async (_event, serverUrl, code) => connectAgent(serverUrl, code));
  ipcMain.handle('disconnect', () => disconnect());
  ipcMain.handle('stop', () => stopControl());
});

app.on('before-quit', () => { disconnect(); globalShortcut.unregisterAll(); });
app.on('window-all-closed', () => app.quit());
