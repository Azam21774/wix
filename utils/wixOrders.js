'use strict';
const { typeText } = require('./typing');
/**
 * Wix order automation (ported 1:1 from index.js) wrapped in a factory so every
 * Chrome window / account gets its own logger and site id.
 *
 *   const bot = createWixBot({ log, getSiteId });
 *   await bot.createOrderForCustomer(page, { itemName, itemPrice, itemInfo, customer, isFirst });
 */
function createWixBot({ log = () => {}, getSiteId = () => null, getTypingDelay = () => 30 } = {}) {
  // Orders list URL for the site this page belongs to (used only as a fallback
  // when the sidebar navigation fails).
  const ordersUrl = (page) => {
    const m = /dashboard\/([0-9a-f-]{36})/i.exec(page.url());
    const id = m ? m[1] : getSiteId();
    return id
      ? `https://manage.wix.com/dashboard/${id}/ecom-platform/orders-list?referralInfo=sidebar&sort=createdDate+desc&viewId=all-items-view`
      : 'https://manage.wix.com/dashboard';
  };

  async function getElementCenter(page, selector) {
    return page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      // Scroll only when the element is actually outside the window, and jump instead of
      // animating. Scrolling to "center" on every check made the pages jitter constantly.
      let rect = el.getBoundingClientRect();
      const outside = rect.top < 0 || rect.left < 0 || rect.bottom > innerHeight || rect.right > innerWidth;
      if (outside) {
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        rect = el.getBoundingClientRect();
      }
      const disabled =
        el.disabled ||
        el.getAttribute('aria-disabled') === 'true' ||
        el.getAttribute('data-disabled') === 'true';
      if (disabled || rect.width === 0 || rect.height === 0) return null;
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }, selector).catch(() => null);
  }

  async function realMouseClick(page, x, y) {
    // Moves the actual mouse cursor to the element's coordinates (in a few
    // steps, like a human would) and performs a real mouse-down/mouse-up via
    // the browser's input pipeline (CDP), instead of calling .click() on the
    // element directly. This behaves exactly like a physical mouse click and
    // is more reliable for buttons that sit under sticky headers, tooltips,
    // or that only respond to genuine pointer events.
    await page.mouse.move(x, y, { steps: 4 });
    await new Promise(r => setTimeout(r, 80));
    await page.mouse.down();
    await new Promise(r => setTimeout(r, 60));
    await page.mouse.up();
  }

  async function robustClick(page, selector, { timeout = 20000, retries = 5 } = {}) {
    // Waits for the element to be visible and not disabled, scrolls it into
    // view, then performs a genuine mouse-move + mouse-down/up at its exact
    // on-screen coordinates (see realMouseClick above). Retries a few times
    // if the element isn't ready yet, falling back to a direct JS .click()
    // only as a last resort.
    await page.waitForSelector(selector, { visible: true, timeout, polling: 100 });

    for (let attempt = 1; attempt <= retries; attempt++) {
      const center = await getElementCenter(page, selector);

      if (!center) {
        await new Promise(r => setTimeout(r, 150));
        continue;
      }

      try {
        await realMouseClick(page, center.x, center.y);
        return true;
      } catch (e) {
        // Fall back to a direct JS click, then try again on the next loop
        await page.evaluate((sel) => {
          const el = document.querySelector(sel);
          if (el) el.click();
        }, selector).catch(() => {});
        await new Promise(r => setTimeout(r, 150));
      }
    }

    throw new Error(`Could not click element "${selector}" after ${retries} attempts.`);
  }

  async function clickButtonByText(page, text) {
    // Finds a visible <button> whose text contains the given string and
    // clicks it. Used for popups like "Save your changes?" that don't have
    // a stable data-hook we can target directly.
    return page.evaluate((searchText) => {
      const buttons = Array.from(document.querySelectorAll('button'));
      const btn = buttons.find(b => {
        const txt = (b.textContent || '').trim();
        if (!txt.includes(searchText)) return false;
        const rect = b.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      if (btn) {
        btn.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        btn.click();
        return true;
      }
      return false;
    }, text).catch(() => false);
  }


  async function waitForButtonReady(page, selector, { timeout = 30000, stableMs = 800 } = {}) {
    // Wix greys out the "Create Order" button (loading / disabled look) while the
    // draft order is still being recalculated or saved after the customer is added.
    // Clicking in that state silently does nothing. Wix often does this with a
    // CSS class / aria-busy / spinner instead of the real `disabled` attribute,
    // so we check all of those, then require the button to stay "ready" for a
    // short period (stableMs) before we trust it.
    // The whole check runs INSIDE Chrome (one puppeteer call per wait instead of a
    // round trip every 150 ms), which keeps several windows from flooding the app.
    if (stableMs <= 0) timeout = Math.max(timeout, 50);
    return page.waitForFunction((sel, stable, key) => {
      const el = document.querySelector(sel);
      const store = window.__wocReady || (window.__wocReady = {});
      let ready = false;
      if (el) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const cs = getComputedStyle(el);
          const cls = (el.className && el.className.toString ? el.className.toString() : '').toLowerCase();
          const busy =
            el.disabled ||
            el.getAttribute('aria-disabled') === 'true' ||
            el.getAttribute('aria-busy') === 'true' ||
            el.getAttribute('data-disabled') === 'true' ||
            cs.pointerEvents === 'none' ||
            parseFloat(cs.opacity) < 0.9 ||
            /disabled|loading|busy/.test(cls) ||
            !!el.querySelector('[data-hook*="loader"], [data-hook*="spinner"], [class*="loader"], [class*="spinner"]');
          ready = !busy;
        }
      }
      if (!ready) { delete store[key]; return false; }
      if (!store[key]) store[key] = performance.now();
      return performance.now() - store[key] >= stable;
    }, { timeout, polling: 150 }, selector, stableMs, `${selector}#${Date.now()}${Math.random()}`)
      .then(() => true)
      .catch(() => false);
  }

  async function isButtonBusy(page, selector) {
    // true if the button exists but is currently greyed/loading
    const exists = await page.$(selector).then(el => !!el).catch(() => false);
    if (!exists) return false;
    const ready = await waitForButtonReady(page, selector, { timeout: 300, stableMs: 0 });
    return !ready;
  }

  async function dismissUnsavedChangesPopupIfAny(page) {
    // If the "Save your changes?" / "Discard" popup shows up, it means something
    // tried to navigate away from the draft. Never choose Discard/Save here -
    // just cancel out of it so we stay on the draft page.
    const hasDiscard = await page.evaluate(() =>
      Array.from(document.querySelectorAll('button')).some(b => /discard/i.test(b.textContent || '') && b.getBoundingClientRect().width > 0)
    ).catch(() => false);
    if (hasDiscard) {
      log('Unsaved-changes popup detected - cancelling it to stay on the draft page...');
      await clickButtonByText(page, 'Cancel');
      await page.waitForFunction(() => !Array.from(document.querySelectorAll('button')).some(b => /discard/i.test(b.textContent || '') && b.getBoundingClientRect().width > 0), { timeout: 5000, polling: 100 }).catch(() => {});
    }
    return hasDiscard;
  }


  async function smartClick(page, selector, { timeout = 20000, readyTimeout = 8000 } = {}) {
    // Smart wait: element must exist, be visible, be enabled (not greyed/loading)
    // and stay stable for a moment - only THEN do we click it.
    await page.waitForSelector(selector, { visible: true, timeout, polling: 100 });
    await waitForButtonReady(page, selector, { timeout: readyTimeout, stableMs: 300 });
    await robustClick(page, selector);
  }

  async function smartType(page, selector, text, { timeout = 20000 } = {}) {
    // Smart wait: field must be visible; after typing we verify the value really
    // landed in the field and retype if it didn't.
    await page.waitForSelector(selector, { visible: true, timeout, polling: 100 });
    for (let attempt = 1; attempt <= 3; attempt++) {
      await page.click(selector, { clickCount: 3 });
      await page.evaluate((sel) => { const el = document.querySelector(sel); if (el && el.select) el.select(); }, selector).catch(() => {});
      await typeText(page, selector, text, getTypingDelay());
      const value = await page.$eval(selector, el => el.value).catch(() => null);
      if (value === text || value === null) return;
      log(`Field "${selector}" did not hold the typed value - retrying (${attempt})...`);
    }
  }

  async function waitForGone(page, selector, timeout = 15000) {
    // Resolves once the element is no longer on the page / no longer visible.
    await page.waitForFunction((sel) => {
      const el = document.querySelector(sel);
      if (!el) return true;
      const r = el.getBoundingClientRect();
      return r.width === 0 || r.height === 0;
    }, { timeout, polling: 100 }, selector).catch(() => {});
  }

  async function waitAndClickButtonByText(page, text, timeout = 1500) {
    // Waits (briefly) for a visible button with this text; clicks it if it shows up.
    const appeared = await page.waitForFunction((t) =>
      Array.from(document.querySelectorAll('button')).some(b => (b.textContent || '').includes(t) && b.getBoundingClientRect().width > 0),
      { timeout, polling: 100 }, text).then(() => true).catch(() => false);
    if (!appeared) return false;
    return clickButtonByText(page, text);
  }

  async function goToOrdersList(page, { forceSalesClick = false } = {}) {
    // Always: click "Sales" first, then "Orders" (Orders lives inside Sales).
    // Smart waits everywhere - we act as soon as the element is there.
    // Sales is a toggle, so if clicking it didn't reveal "Orders" (it was
    // already open and just closed), we click it once more.
    const salesSelector = 'a[data-hook="giza-sidebar-item-sub-menu-cluster-sales/sidebar-item"]';
    const ordersLinkSelector = 'a[data-hook="sidebarsectionitem-button"][href*="orders-list"]';
    const createBtnSelector = 'button[data-hook="OrdersListPage__CreateOrderButton"]';

    const isVisible = async (sel) => !!(await getElementCenter(page, sel));
    const waitVisible = (sel, timeout) =>
      page.waitForFunction((s) => {
        const el = document.querySelector(s);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }, { timeout, polling: 100 }, sel).then(() => true).catch(() => false);
    const waitForCreateBtn = (timeout) =>
      page.waitForSelector(createBtnSelector, { visible: true, timeout, polling: 100 }).then(() => true).catch(() => false);
    const handleLeftoverDraftPopup = async () => {
      if (await waitAndClickButtonByText(page, 'Save & Continue', 1200)) {
        log('Leftover-draft popup handled ("Save & Continue").');
      }
    };

    for (let attempt = 1; attempt <= 3; attempt++) {
      // 1) Click "Sales" first - a REAL click that opens the dropdown (not just hover).
      //    We try several click methods, one at a time, and after each one check
      //    whether the "Orders" link has appeared. Only if it hasn't do we try
      //    the next method.
      // On the order details page the Sales menu is already open and "Orders" is
      // right there - then we click Orders directly (clicking Sales would close it).
      // (1st order: forceSalesClick = true, so Sales is ALWAYS clicked first)
      let ordersVisible = (forceSalesClick && attempt === 1) ? false : await waitVisible(ordersLinkSelector, 400);
      if (ordersVisible) log('Sales menu already open - "Orders" is visible, clicking it directly.');

      if (!ordersVisible) log(`Clicking "Sales" in the sidebar (attempt ${attempt})...`);
      if (!ordersVisible) await page.waitForSelector(salesSelector, { visible: true, timeout: 20000, polling: 100 }).catch(() => {});
      if (!ordersVisible) await handleLeftoverDraftPopup();

      const salesClickMethods = [
        async () => { await robustClick(page, salesSelector); },
        async () => { await page.click(salesSelector); },
        async () => { await page.evaluate((sel) => { const el = document.querySelector(sel); if (el) el.click(); }, salesSelector); },
        async () => {
          await page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (!el) return;
            ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(type =>
              el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window })));
          }, salesSelector);
        },
      ];

      for (let m = 0; m < salesClickMethods.length && !ordersVisible; m++) {
        await salesClickMethods[m]().catch(() => {});
        await handleLeftoverDraftPopup();
        // Smart wait: as soon as "Orders" shows up inside Sales we move on
        ordersVisible = await waitVisible(ordersLinkSelector, 2500);
        if (!ordersVisible) log(`Sales dropdown did not open with click method ${m + 1} - trying the next one...`);
      }
      if (!ordersVisible) continue;

      // 2) "Orders" is visible inside the opened Sales dropdown
      // 3) Click "Orders"
      log('Clicking "Orders" in the sidebar...');
      await smartClick(page, ordersLinkSelector).catch(e => log(`Orders click problem: ${e.message}`));
      await handleLeftoverDraftPopup();

      // 4) Wait until the Orders list is really loaded
      if (await waitForCreateBtn(15000)) return true;
      log('Orders page did not load yet - retrying...');
    }

    // Fallback: open the orders list URL directly
    log('Sidebar navigation failed - opening the Orders page directly...');
    await page.goto(ordersUrl(page), { waitUntil: 'domcontentloaded' }).catch(() => {});
    await handleLeftoverDraftPopup();
    return waitForCreateBtn(30000);
  }

  async function createOrderForCustomer(page, { itemName, itemPrice, itemInfo, customer, isFirst = false }) {
    const { firstName, lastName, email: customerEmail } = customer;

    log(`\n=== Creating order for ${firstName} ${lastName} (${customerEmail}) ===`);

    // ---------------- GO TO ORDERS (via sidebar: Sales -> Orders) ----------------
    const onOrdersPage = await goToOrdersList(page, { forceSalesClick: isFirst });
    if (!onOrdersPage) {
      throw new Error('Could not reach the Orders page via sidebar navigation.');
    }

    // ---------------- ADD NEW ORDER ----------------
    log('Clicking "Add New Order"...');
    await page.click('button[data-hook="OrdersListPage__CreateOrderButton"]');

    log('Clicking "Add Item"...');
    await page.waitForSelector('button[data-hook="ItemsCard__AddCatalogItemButton"]', { visible: true, timeout: 20000 });
    await page.click('button[data-hook="ItemsCard__AddCatalogItemButton"]');

    log('Clicking "Add Custom Item"...');
    await page.waitForSelector('[data-hook="add-custom-item-option"]', { visible: true, timeout: 20000 });
    await page.click('[data-hook="add-custom-item-option"]');

    // ---------------- FILL CUSTOM ITEM MODAL ----------------
    log('Filling item name...');
    await page.waitForSelector('input[name="title"]', { visible: true, timeout: 20000 });
    await page.click('input[name="title"]', { clickCount: 3 });
    await typeText(page, 'input[name="title"]', itemName, getTypingDelay());

    log('Filling item price...');
    await page.waitForSelector('input[name="price"]', { visible: true, timeout: 20000 });
    await page.click('input[name="price"]', { clickCount: 3 });
    await typeText(page, 'input[name="price"]', itemPrice, getTypingDelay());

    if (itemInfo) {
      log('Filling item info...');
      await page.waitForSelector('input[name="info"]', { visible: true, timeout: 20000 });
      await page.click('input[name="info"]', { clickCount: 3 });
      await typeText(page, 'input[name="info"]', itemInfo, getTypingDelay());
    } else {
      log('info.txt is empty/missing - skipping item info (it is optional).');
    }

    log('Clicking "Add to Order"...');
    await robustClick(page, 'button[data-hook="baseModalLayout-primary-button"]');
    await new Promise(r => setTimeout(r, 1500));

    // ---------------- ADD CUSTOMER ----------------
    log('Opening the customer picker dropdown...');
    await page.waitForSelector('div[data-hook="contact-picker-dropdown-input"] input[data-hook="wsr-input"]', { visible: true, timeout: 20000 });
    await page.click('div[data-hook="contact-picker-dropdown-input"] input[data-hook="wsr-input"]');

    log('Clicking "Add a New Customer"...');
    await page.waitForSelector('button[data-hook="contact-picker-footer"]', { visible: true, timeout: 20000 });
    await page.click('button[data-hook="contact-picker-footer"]');

    log('Filling customer first name...');
    await page.waitForSelector('div[data-hook="first-name-input"] input[data-hook="wsr-input"]', { visible: true, timeout: 20000 });
    await page.click('div[data-hook="first-name-input"] input[data-hook="wsr-input"]', { clickCount: 3 });
    await typeText(page, 'div[data-hook="first-name-input"] input[data-hook="wsr-input"]', firstName, getTypingDelay());

    log('Filling customer last name...');
    await page.waitForSelector('div[data-hook="last-name-input"] input[data-hook="wsr-input"]', { visible: true, timeout: 20000 });
    await page.click('div[data-hook="last-name-input"] input[data-hook="wsr-input"]', { clickCount: 3 });
    await typeText(page, 'div[data-hook="last-name-input"] input[data-hook="wsr-input"]', lastName, getTypingDelay());

    log('Filling customer email...');
    await page.waitForSelector('div[data-hook="email-input-0"] input[data-hook="wsr-input"]', { visible: true, timeout: 20000 });
    await page.click('div[data-hook="email-input-0"] input[data-hook="wsr-input"]', { clickCount: 3 });
    await typeText(page, 'div[data-hook="email-input-0"] input[data-hook="wsr-input"]', customerEmail, getTypingDelay());

    log('Clicking "Save"...');
    await robustClick(page, 'button[data-hook="baseModalLayout-primary-button"]');

    // Wix shows a "Contact has duplicate info" warning bar if the email
    // already belongs to another contact. If that happens, click Save again
    // to confirm and proceed anyway. If it doesn't appear, we just move on.
    const duplicateWarningShown = await page
      .waitForSelector('div[data-hook="warning-bar"]', { visible: true, timeout: 4000 })
      .then(() => true)
      .catch(() => false);

    if (duplicateWarningShown) {
      log('Duplicate contact warning shown - clicking "Save" again to confirm...');
      await robustClick(page, 'button[data-hook="baseModalLayout-primary-button"]');
    } else {
      log('No duplicate warning - customer saved, continuing...');
    }

    // ---------------- CREATE ORDER ----------------
    // Smart wait: as soon as the "Customer info" card shows the customer's
    // details AND the header "Create Order" button is enabled, we click it.
    // (No fixed sleeps / network-idle waits here.)
    log('Waiting for the customer details to appear in the Customer info card...');
    await page.waitForSelector('div[data-hook="CustomerCard__SelectedCustomerDetails"]', { visible: true, timeout: 30000, polling: 100 });
    await page.waitForFunction((first) => {
      const el = document.querySelector('[data-hook="CustomerCard__FullName"]');
      const txt = (el && el.textContent || '').trim().toLowerCase();
      return txt.length > 0 && txt.includes(String(first).toLowerCase());
    }, { timeout: 30000, polling: 100 }, firstName).catch(() => log('Customer name text not matched - continuing since the card is visible...'));
    log('Customer details are in the card.');

    const submitButtonSelector = 'button[data-hook="OrderDraftHeader__SubmitButton"]';
    const confirmPopupSelector = 'div[data-hook="SubmitDraftConfirm__ModalContent"] button[data-hook="baseModalLayout-primary-button"]';

    let orderSubmitConfirmed = false;

    for (let attempt = 1; attempt <= 3 && !orderSubmitConfirmed; attempt++) {
      await dismissUnsavedChangesPopupIfAny(page);

      log('Waiting for the header "Create Order" button to become enabled...');
      const ready = await waitForButtonReady(page, submitButtonSelector, { timeout: 30000 });
      if (!ready) {
        log('Button still greyed out after 30s - will try clicking anyway.');
      }

      log(`Clicking "Create Order" (attempt ${attempt})...`);
      await robustClick(page, submitButtonSelector);

      // Wait for the confirmation popup. If the button turns grey (= Wix is
      // processing our click) we keep waiting and DO NOT click again - a second
      // click mid-processing is what triggers the "Save your changes?" popup.
      const waitUntil = Date.now() + 30000;
      let popupShown = false;
      while (Date.now() < waitUntil) {
        popupShown = await page.$(confirmPopupSelector).then(el => !!el).catch(() => false);
        if (popupShown) break;

        const onDraftPage = await page.$(submitButtonSelector).then(el => !!el).catch(() => false);
        if (!onDraftPage) { orderSubmitConfirmed = true; break; } // navigated away = created

        if (await dismissUnsavedChangesPopupIfAny(page)) break; // go to next attempt

        // Button is enabled again AND no popup -> click didn't register; retry.
        const busy = await isButtonBusy(page, submitButtonSelector);
        if (!busy && Date.now() - (waitUntil - 30000) > 6000) break;

        await new Promise(r => setTimeout(r, 300));
      }

      if (orderSubmitConfirmed) break;

      if (popupShown) {
        log('Confirmation popup ("Create order and email the customer?") shown - clicking its "Create Order" button...');
        await waitForButtonReady(page, confirmPopupSelector, { timeout: 15000, stableMs: 400 });
        await robustClick(page, confirmPopupSelector);
        orderSubmitConfirmed = true;
        break;
      }

      log('No confirmation popup - the click likely did not register. Retrying...');
    }

    if (!orderSubmitConfirmed) {
      throw new Error('Could not confirm "Create Order" after multiple attempts.');
    }

    // ---------------- WAIT FOR THE ORDER DETAILS PAGE ----------------
    // After "Create Order" Wix opens the order details page ("Order #10017",
    // "You created this order manually."). The moment it shows up we stop
    // waiting. Read-only checks only - no mouse movement before that.
    log('Order submitted - waiting for the order details page (Order #...)...');
    await waitForGone(page, confirmPopupSelector, 20000);
    const orderPageShown = await page.waitForFunction(() => {
      // draft page must be gone
      if (document.querySelector('button[data-hook="OrderDraftHeader__SubmitButton"]')) return false;
      const headings = Array.from(document.querySelectorAll('h1, h2, [data-hook*="title"], [data-hook*="Title"]'));
      const hasOrderNumber = headings.some(h => /^\s*Order\s*#\s*\d+/i.test(h.textContent || ''));
      return hasOrderNumber || /Order\s*#\s*\d+/.test(document.title || '') || /\/order-details\//.test(location.href);
    }, { timeout: 30000, polling: 100 }).then(() => true).catch(() => false);
    log(orderPageShown ? 'Order details page is showing.' : 'Order details page not detected in 30s - continuing anyway...');

    // As soon as the order page is showing: wait 500ms, then go back to Orders
    await new Promise(r => setTimeout(r, 500));

    log(`Order created for ${firstName} ${lastName}.`);
  }


  return { createOrderForCustomer, goToOrdersList };
}

module.exports = { createWixBot };
