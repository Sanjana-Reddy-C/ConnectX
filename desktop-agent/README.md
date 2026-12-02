# ConnectX remote desktop control

This is an opt-in helper for the laptop **being screen-shared**. The participant controlling
the laptop only needs the ConnectX website; the person sharing their screen also needs this helper.

## One-time setup

1. In the ConnectX repo root, run `npm install` and `npm run dev`.
2. Create a root `.env` containing a private `JWT_SECRET` of at least 32 characters.
   On Windows PowerShell generate one with:
   `[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))`
   Keep this value private and use the same value each time the server starts.
3. On the Windows laptop being shared, open a second terminal in `desktop-agent` and run:

   ```powershell
   npm install
   npm start
   ```

   If a native binary cannot load with Electron, rebuild it for the installed Electron version:
   `npx @electron/rebuild -f -w @jitsi/robotjs`

## Start a remote-control session

1. Both participants log into ConnectX and join a **video call**.
2. The person sharing clicks **Share Screen**, then chooses **Entire Screen** and the primary monitor.
   Window or tab sharing remains view-only. For multi-monitor setups this prototype maps to
   the primary monitor only.
3. In the sharer's call window, click **Connect desktop helper** and read the 12-character code.
4. On the sharer's computer, enter the ConnectX server URL and pairing code in the desktop helper.
   The desktop helper must be able to reach the **same Socket.IO server** that hosts the call.
5. The other caller clicks **Request control** over the shared video.
6. The sharer approves in the browser, and separately clicks **Allow control** in the desktop helper.
7. The controller clicks the video to focus it. Mouse clicks, dragging, scrolling, typing and
   keyboard shortcuts now operate on the sharer's desktop, including file edits in applications
   such as VS Code.

## Stop control immediately

- Click **Stop remote control** in the call or **Stop control** in the desktop helper.
- On the sharer's laptop, press **Ctrl + Alt + Shift + X** while the helper is open.
- Stopping the screen share, leaving the call, closing/disconnecting the helper, or losing the
  connection also revokes control. Pair again for any subsequent screen-sharing session.

## Security and scope

- Pairing codes are single-use, randomly generated and expire after two minutes.
- The sharer's browser approval AND desktop approval are required for each control session.
- The server accepts input only from the approved logged-in controller in the same call.
- Sessions expire after 30 minutes. At most one participant can control a sharer's screen.
- No background installation, unattended access, direct file transfer, file API or shell execution
  is included. File editing is performed via visible mouse and keyboard actions.
- Keep ConnectX behind HTTPS when connecting across the internet. Never run production using a
  default JWT signing secret. The helper does not require your password or login token.
- This code has been statically built, but test it on two actual Windows machines before deploying.
