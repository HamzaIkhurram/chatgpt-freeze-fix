import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const EXTENSION_PATH = fileURLToPath(new URL("../extension", import.meta.url));
const FIXTURES = {
  "https://chatgpt.com/": "chat.html",
  "https://sandbox.test/": "sandbox.html",
};
const TOGGLE_LABEL = { x: 70, y: 220 };
const TOGGLE_ICON = { x: 20, y: 220 };
const HINT = { x: 170, y: 220 };
const DOT = { x: 270, y: 220 };
const EMPTY_SPACE = { x: 400, y: 500 };
const KEY_INTERVAL_MS = 100;
const CLICK_SETTLE_MS = 700;
const POLL_INTERVAL_MS = 20;
const STEP_DEADLINE_MS = 5000;
const LOST_CLICK = { tookEffect: false, latency: Infinity };

const withDeadline = (promise, ms = STEP_DEADLINE_MS) =>
  Promise.race([promise.catch(() => undefined), sleep(ms, undefined, { ref: false })]);

export class ChatPage {
  requestedUrls = [];
  #context;
  #page;
  #profile;

  static async open({ withExtension, widgets = 1 }) {
    const chat = new ChatPage();
    await chat.#launch();
    try {
      if (withExtension) await chat.#installExtension();
      await chat.#serveFixtures();
      await chat.#page.goto("https://chatgpt.com/");
      await chat.evaluate((count) => {
        while (window.widgets.length < count) window.addWidget();
      }, widgets);
      await chat.#page.waitForFunction(() => window.widgets.every(({ redraws }) => redraws > 3));
      return chat;
    } catch (error) {
      await chat.close();
      throw error;
    }
  }

  evaluate(callback, argument) {
    return this.#page.evaluate(callback, argument);
  }

  async stall(ms) {
    await withDeadline(
      this.evaluate((duration) => window.blockMainThread(duration), ms),
      ms + STEP_DEADLINE_MS,
    );
  }

  async clickToggle({ timeout }) {
    const before = await withDeadline(this.toggleLabel(), timeout);
    if (!before) return LOST_CLICK;
    const startedAt = performance.now();
    const elapsed = () => performance.now() - startedAt;

    await withDeadline(this.#page.mouse.click(TOGGLE_LABEL.x, TOGGLE_LABEL.y), timeout);
    while (elapsed() < timeout) {
      const label = await withDeadline(this.toggleLabel(), timeout - elapsed());
      if (label && label !== before) return { tookEffect: true, latency: elapsed() };
      await sleep(POLL_INTERVAL_MS);
    }
    return LOST_CLICK;
  }

  toggleLabel() {
    return this.evaluate(() => window.widgets[0].label);
  }

  /** How many times the button's action really ran. */
  toggles() {
    return this.evaluate(() => window.widgets[0].toggles);
  }

  /** Clicks the icon in the button. The sandbox rejects the first few attempts. */
  async clickIcon({ times = 1, rejections, propagateErrors = false }) {
    await this.evaluate((options) => Object.assign(window.widgets[0], options), {
      staleClicks: rejections,
      propagateErrors,
    });
    await this.#page.mouse.click(TOGGLE_ICON.x, TOGGLE_ICON.y, { clickCount: times });
    await sleep(CLICK_SETTLE_MS);
  }

  /** Triggers a hover action that the sandbox always rejects. */
  async pointAtHint() {
    await this.#page.mouse.move(HINT.x, HINT.y);
    await sleep(CLICK_SETTLE_MS);
  }

  /** Rests the pointer on a part of the widget that is replaced at every redraw. */
  async restOnAnimation() {
    await this.#page.mouse.move(DOT.x, DOT.y);
    await sleep(CLICK_SETTLE_MS);
  }

  setHidden(isHidden) {
    return this.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
      document.dispatchEvent(new Event("visibilitychange"));
    }, isHidden);
  }

  async leaveWidgets() {
    await withDeadline(this.#page.mouse.move(EMPTY_SPACE.x, EMPTY_SPACE.y));
  }

  /** Runs the callback while typing in the message box. */
  async whileTyping(callback) {
    await this.#page.focus(".composer");
    let isTyping = true;
    const typing = (async () => {
      while (isTyping) {
        await this.#page.keyboard.press("a");
        await sleep(KEY_INTERVAL_MS);
      }
    })();
    const result = await callback();
    isTyping = false;
    await typing;
    return result;
  }

  async scrollWidgetOffscreen() {
    await this.leaveWidgets();
    await withDeadline(this.evaluate(() => window.scrollTo(0, 3000)));
    await sleep(1500);
  }

  async redrawsPerSecond({ over }) {
    const first = await this.#redrawSample();
    await sleep(over);
    const last = await this.#redrawSample();
    return ((last.redraws - first.redraws) / (last.time - first.time)) * 1000;
  }

  async close() {
    await withDeadline(this.#context.close());
    await rm(this.#profile, { recursive: true, force: true, maxRetries: 5 });
  }

  async #launch() {
    this.#profile = await mkdtemp(join(tmpdir(), "chatgpt-freeze-fix-"));
    this.#context = await chromium.launchPersistentContext(this.#profile, {
      channel: "chrome",
      headless: true,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: ["--enable-unsafe-extension-debugging"],
    });
    this.#page = this.#context.pages()[0];
  }

  async #installExtension() {
    const session = await this.#context.browser().newBrowserCDPSession();
    await session.send("Extensions.loadUnpacked", { path: EXTENSION_PATH });
  }

  async #serveFixtures() {
    this.#context.on("request", (request) => this.requestedUrls.push(request.url()));
    for (const [url, file] of Object.entries(FIXTURES)) {
      const body = await readFile(new URL(`fixtures/${file}`, import.meta.url), "utf8");
      await this.#context.route(url, (route) => route.fulfill({ contentType: "text/html", body }));
    }
  }

  #redrawSample() {
    return this.evaluate(() => ({
      redraws: window.widgets.reduce((total, widget) => total + widget.redraws, 0),
      time: performance.now(),
    }));
  }
}
