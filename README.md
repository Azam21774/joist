# Joist Mailer

Run:            npm install && npm start
Mac app build:  npm run dist:mac   -> dist/*.dmg, dist/*.zip
Windows exe:    npm run dist:win   -> dist/*.exe (portable)

## How it works
- **🔑 Open / Login** (top bar): opens a separate Chrome for every account that isn't logged in yet and logs it in. It does NOT start sending.
- **+ Add → "Add + Open / Login"**: paste 2-3 (or more) `email:password` lines, and the new accounts are added and logged in right away.
- **▶ Start All**: starts sending. Every logged-in Chrome sends its own batches **in parallel**. Any closed account is opened too and joins as soon as it's logged in.
- Each Chrome is fully separate (own process, own profile, own port) and runs at full speed even when it's behind other windows.
- Chrome windows are **never closed** by the bot on errors or when the run finishes. If an account hits an error, its window stays open and its recipients go to the other Chromes. Click **Retry login** on it to try again in the same window.
- Windows close only when you click **Close** / **Remove** or quit the app.

## Build the portable Windows exe
1. Install Node.js (LTS) from https://nodejs.org if you don't have it.
2. Double-click **build-exe.bat**.
3. When it finishes, the `dist` folder opens with **Joist-Mailer-Portable-1.0.0.exe**: one file, no install, and you can copy it anywhere.

Google Chrome must be installed on the PC that runs the exe (or set the Chrome path in Settings).
The logo files are in `build/` (icon.svg source, icon.ico for Windows, icon.png for Mac).

## License login
- The app opens on a login page. Enter your **username** and **license key**, and the key is activated for this PC (`/api/license/activate`).
- The login is remembered. On the next start the app checks the license automatically and opens straight away.
- While the app is open, the license is re-checked every 5 minutes and again at the moment it expires (`/api/license/validate`).
- If the license is revoked, expires or gets moved to another device, sending stops and the login page shows the reason. Chrome windows stay open.
- Short internet drops (up to 30 minutes) don't log you out.
- A key works on one PC only. The Device ID is shown at the bottom of the login page.
- The license server address is in `src/license.js` (API_BASE).
