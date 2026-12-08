# Wix Order Console

A single-window Electron app that creates Wix orders for several accounts at once. Every account has its own Chrome window, all of them work through one shared recipient list, and the app can be stopped and resumed at any time.

## Run it from source

```
npm install
npm start
```

Google Chrome must be installed. If it is not found automatically, set the path under Settings > Chrome path.

## How to use it

1. **Accounts > + Add**: paste one account per line as `email:password`. (You can also use Import with a .txt or .csv file.)
2. **Recipients > + Add**: paste one recipient per line as `firstname,lastname,email`. There is one list for all accounts.
3. **Item** tab: enter the item name, price and optional info. The same item is used by all accounts.
4. Click **Open and fill** next to an account (or **Open all**). Chrome opens maximized and the Wix email and password are filled in.
5. Finish logging in yourself in each Chrome window (captcha included). The account status changes to "Logged in".
6. Click **Start all**. Every Chrome window takes recipients from the shared list (see below).

## License login

The app opens on a login page. Enter the **username** and **license key** you were given.

- The first login activates the key on this PC. One key works on one PC; on another PC you get "already activated on another device".
- You stay logged in: next time the app checks the saved login and opens the console directly.
- The license is checked again every 5 minutes and at the exact expiry time. If it is revoked, expired or activated elsewhere, running windows finish their current order, nothing new starts and the login page shows the reason.
- No internet: the app keeps working for up to 6 hours after the last successful check (never past the expiry date), then asks you to try again.
- The header shows who is logged in and how long the license has left. **Log out** forgets the login on this PC (stop the automation first).
- The login is saved in `license.json` in the data folder, encrypted by Windows. The PC id sent to the server is a hash of the Windows machine id, so moving or renaming the exe does not change it.
- Server address: `API_BASE` in `utils/license.js`.

## How recipients are shared

- First round is round-robin: recipient 1 goes to Chrome 1, recipient 2 to Chrome 2, recipient 3 to Chrome 3.
- After that no window waits for another: the moment a Chrome finishes an order it takes the next unprocessed recipient. A slow window simply does fewer.
- A recipient is marked "Creating" (and saved) the instant a window takes it, so two windows can never take the same one and none is skipped.
- If a window is not logged in, is stopped or stops after 3 failures, the others keep going and finish the list.
- Recipients added while orders are running are picked up automatically.

## Stop and resume

- **Stop** finishes the order that is being created, then stops.
- **Resume** continues with the next pending recipient in the shared list, even after the app was closed and reopened.
- **Restart** marks every recipient as pending again. Use it only if you want new orders for everyone.

## Created recipients

- A recipient whose order was created shows as Created. It appears under the **Created** filter and stays in **All**.
- **Remove from Created** (on the row) or **Remove all from Created** moves recipients back to Pending. Nothing is deleted: name, email and order history stay, and the order already in Wix is not cancelled. The next Start or Resume creates a new order for them (a window that is running picks them up straight away).
- Each recipient remembers how many orders were created for it, and when and by which account the last one was made (hover the row). This is saved and kept after restarting the app.
- A recipient is saved as created or failed right after its order, so nothing is created twice.
- If the app or PC crashes in the middle of an order, that one recipient is marked failed ("Interrupted") instead of pending, because Wix may already have created its order. Check Wix, then use **Retry failed** if needed.

## Chrome windows

- An account's Chrome window closes automatically when the shared list is finished. If some orders failed, the window stays open so you can check it. This can be turned off in Settings.
- Quitting the app closes every Chrome window it opened. If orders are running, the app finishes the order in progress first, then closes Chrome and quits.
- Each account uses its own Chrome profile, so logins are usually kept. If Chrome was closed, Start reopens it with the saved profile.

## Settings

- **Typing speed (ms)**: `0` types each field instantly. Any other number types one character at a time with that many milliseconds between characters (default 30). It applies from the next field, even while orders are running. If a field ignores instant typing, the app types it normally so the order does not fail.
- **Accounts at once**: how many Chrome windows work at the same time. `0` (default) runs all accounts together. Lower it if the PC is slow; the other accounts wait in a queue.
- **Lighter Chrome**: does not load images while orders run. Uses less CPU and RAM with several windows. Off by default.
- **Chrome path**: only needed if Chrome is not found automatically.

## Several Chrome windows at the same time

Each Chrome window keeps working even when other windows are stacked on top of it. The app starts Chrome with window-occlusion detection and background throttling switched off, and tells each tab that it is focused. It never pulls a window to the front, so you can keep using other programs. Do not minimize the Chrome windows; leaving them covered is fine.

What keeps 3-4 windows smooth:
- Chrome windows start one after another (1.5 s apart) instead of all loading the heavy Wix dashboard at once.
- Chrome runs with fewer processes: cross-site iframes stay in the tab's own process, and the back-forward page cache, smooth scrolling, animations (reduced motion), translate, sync, crash reporting and other background services are off.
- While orders run, analytics/telemetry and videos are blocked inside Chrome (optional: images too).
- The app does not attach to Chrome's service workers.
- Pages no longer scroll on every check (that caused the jittering); they only jump to a button that is off screen.
- The app window updates at most 4 times a second, log lines are sent in batches, and only the visible recipient rows are sent to it.

These Chrome settings apply when Chrome is started by the app. If a Chrome window from an older version is still open, close it and use Open and fill again.

## Windows portable exe

The portable exe needs no installation: copy it anywhere and double-click it. Its data (accounts, recipients, progress and the Chrome profiles) is stored in a `WixOrderConsoleData` folder next to the exe, so moving the folder moves everything. Google Chrome must be installed on the PC.

Build it yourself:

```
npm install
npm run dist
```

The result is `dist/WixOrderConsole-1.2.0-portable.exe`.

Build it on GitHub (no local setup): push this project to the repository, open the **Actions** tab, choose **Build Windows portable exe** and click **Run workflow**. When it finishes, download the exe from the run's **Artifacts**. Pushing a tag such as `v1.0.0` also attaches the exe to a GitHub Release.

Windows SmartScreen may warn about an unsigned app the first time. Choose "More info" and then "Run anyway".

## Troubleshooting

- **Stuck on "Connecting"**: every step now has a time limit and writes a line to Activity. If a step fails, the account shows the reason. Close any dialog open in that Chrome window and press Start again.
- **"Open your site dashboard"**: the Chrome window is on a Wix page that has no Sales menu (for example the list of sites). Open the site dashboard, then press Start.
- **"Not logged in"**: use Open and fill for that account, log in, then press Start.

## Other details

- Three failed orders in a row put an account in "Needs attention" and stop that account only. Check its Chrome window, then start again. Use **Retry failed** to queue failed recipients again.
- Adding a recipient with an email that is already in the list is skipped.
- Upgrading from the older version: each account's own recipient list is merged into the shared list automatically. Recipients already created stay created.
- Accounts and recipients are saved in the app data folder on this computer, passwords included, as plain text.

## Project layout

- `main.js`, `preload.js`: Electron main process and IPC.
- `utils/BrowserSmtp.js`: Chrome launch and close, puppeteer connect and disconnect, window maximize (CDP `Browser.getWindowForTarget` and `Browser.setWindowBounds`), page title and Wix dashboard readiness checks.
- `utils/runner.js`: one worker per account (Chrome window), stop and resume.
- `utils/license.js`, `utils/deviceId.js`, `renderer/login.*`: license login.
- `utils/recipientQueue.js`: the shared recipient queue (round-robin first round, then first free window takes the next).
- `utils/wixOrders.js`: the order automation.
- `utils/parse.js`, `utils/store.js`: input parsing and saved state.
- `renderer/`: the interface.
- `test/runner.test.js`: `npm test` checks round-robin, no duplicates or skips, stop, resume, crash recovery and Chrome-closing logic without Chrome.
- `.github/workflows/build-windows.yml`: builds the portable exe on GitHub.
- `build/icon.png`: app icon.
