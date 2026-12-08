# Wix Order Console

A single-window Electron app that creates Wix orders for several accounts at once. Every account has its own Chrome window and its own recipients, and the app can be stopped and resumed at any time.

## Run it

```
npm install
npm start
```

Google Chrome must be installed. If it is not found automatically, set the path under Settings > Chrome path.

## How to use it

1. **Accounts > + Add**: paste one account per line as `email:password`. (You can also use Import with a .txt or .csv file.)
2. Select an account, then **Recipients > + Add** and paste one recipient per line as `firstname,lastname,email`. Every account keeps its own list, and recipients are never shared between accounts.
3. **Item** tab: enter the item name, price and optional info. The same item is used by all accounts.
4. Click **Open and fill** next to an account (or **Open all**). Chrome opens maximized and the Wix email and password are filled in.
5. Finish logging in yourself in each Chrome window (captcha included). The account status changes to "Logged in".
6. Click **Start all**. Each account creates orders for its own recipients in its own Chrome window.

## Stop and resume

- **Stop** finishes the order that is being created, then stops.
- **Resume** continues with the next pending recipient of every account, even after the app was closed and reopened.
- **Restart** marks every recipient as pending again. Use it only if you want new orders for everyone.
- A recipient is saved as created or failed right after its order, so nothing is created twice.

## Chrome windows

- An account's Chrome window closes automatically when all of its orders are created. If some orders failed, the window stays open so you can check it. This can be turned off in Settings.
- Quitting the app closes every Chrome window it opened. If orders are running, the app finishes the order in progress first, then closes Chrome and quits.
- Each account uses its own Chrome profile, so logins are usually kept. If Chrome was closed, Start reopens it with the saved profile.

## Other details

- Three failed orders in a row put an account in "Needs attention" and stop that account only. Check its Chrome window, then start again. Use **Retry failed** to queue failed recipients again.
- Adding a recipient with an email that already exists in the same account is skipped.
- Accounts and recipients are saved in the app data folder on this computer, passwords included, as plain text.

## Project layout

- `main.js`, `preload.js`: Electron main process and IPC.
- `utils/BrowserSmtp.js`: Chrome launch and close, puppeteer connect and disconnect, window maximize (CDP `Browser.getWindowForTarget` and `Browser.setWindowBounds`), page title and Wix dashboard readiness checks.
- `utils/runner.js`: one worker per account, stop and resume.
- `utils/wixOrders.js`: the order automation.
- `utils/parse.js`, `utils/store.js`: input parsing and saved state.
- `renderer/`: the interface.
- `test/runner.test.js`: `npm test` checks the stop, resume and Chrome-closing logic without Chrome.
