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
const SLIDER = { left: 350, y: 220, length: 300 };
const EMPTY_SPACE = { x: 400, y: 500 };
const MOVE_INTERVAL_MS = 8;
const MOVES_PER_SWEEP = 25;
const MOVES_PER_FLICK = 10;
const FLICK_STALL_MS = 150;
const STALL_START_MS = 30;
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

  static async open({ withExtension, widgets = 1, redrawCost }) {
    const chat = new ChatPage();
    await chat.#launch();
    try {
      if (withExtension) await chat.#installExtension();
      await chat.#serveFixtures();
      await chat.#page.goto("https://chatgpt.com/");
      await chat.evaluate(
        ({ count, options }) => {
          while (window.widgets.length < count) window.addWidget(options);
        },
        { count: widgets, options: { redrawCost } },
      );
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

  async clickToggle({ timeout, widget = 0 }) {
    const before = await withDeadline(this.toggleLabel(widget), timeout);
    if (!before) return LOST_CLICK;
    const startedAt = performance.now();
    const elapsed = () => performance.now() - startedAt;

    await withDeadline(this.#page.mouse.click(TOGGLE_LABEL.x, TOGGLE_LABEL.y), timeout);
    while (elapsed() < timeout) {
      const label = await withDeadline(this.toggleLabel(widget), timeout - elapsed());
      if (label && label !== before) return { tookEffect: true, latency: elapsed() };
      await sleep(POLL_INTERVAL_MS);
    }
    return LOST_CLICK;
  }

  toggleLabel(widget = 0) {
    return this.evaluate((index) => window.widgets[index].label, widget);
  }

  /** How many times the button's action really ran. */
  toggles(widget = 0) {
    return this.evaluate((index) => window.widgets[index].toggles, widget);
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

  /** The value that the widget has really drawn. */
  sliderValue() {
    return this.evaluate(() => window.widgets[0].value);
  }

  /** Sweeps through the values as fast as a mouse reports, without waiting for the page. */
  async dragSlider({ through, release = false }) {
    const { mouse } = this.#page;
    const [start, ...stops] = through;
    await mouse.move(SLIDER.left + start, SLIDER.y);
    await mouse.down();
    const moves = [];
    let from = start;
    for (const to of stops) {
      for (let step = 1; step <= MOVES_PER_SWEEP; step += 1) {
        const value = Math.round(from + ((to - from) * step) / MOVES_PER_SWEEP);
        moves.push(mouse.move(SLIDER.left + value, SLIDER.y));
        await sleep(MOVE_INTERVAL_MS);
      }
      from = to;
    }
    await Promise.all(moves);
    if (release) await mouse.up();
    return this.#redrawsUntilSettled();
  }

  /**
   * Moves the slider from end to end in about a tenth of a second, while the page is too busy to
   * notice, so Chrome merges the moves into one. Returns the values drawn.
   */
  async flickSlider() {
    const { mouse } = this.#page;
    await mouse.move(SLIDER.left, SLIDER.y);
    await mouse.down();
    await sleep(CLICK_SETTLE_MS);
    const drawn = this.#drawnValues();
    const stalled = this.stall(FLICK_STALL_MS);
    await sleep(STALL_START_MS);
    const moves = [];
    for (let step = 1; step <= MOVES_PER_FLICK; step += 1) {
      const value = Math.round((SLIDER.length * step) / MOVES_PER_FLICK);
      moves.push(mouse.move(SLIDER.left + value, SLIDER.y));
      await sleep(MOVE_INTERVAL_MS);
    }
    await Promise.all([stalled, ...moves]);
    await mouse.up();
    return drawn;
  }

  /** Moves the slider once. The sandbox rejects the first few attempts. */
  async moveSlider({ to, rejections, release, thenClick = false }) {
    const { mouse } = this.#page;
    await mouse.move(SLIDER.left + to / 2, SLIDER.y);
    await mouse.down();
    await sleep(CLICK_SETTLE_MS);
    await this.evaluate((count) => (window.widgets[0].staleMoves = count), rejections);
    await mouse.move(SLIDER.left + to, SLIDER.y);
    if (release) await mouse.up();
    if (thenClick) await mouse.click(TOGGLE_LABEL.x, TOGGLE_LABEL.y);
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

  /** Puts the last widget far below the others, as in a long answer. */
  moveLastWidgetAway() {
    return this.evaluate(() => {
      document.querySelector(".widget:last-child").style.marginTop = "3000px";
      window.dispatchEvent(new Event("scroll"));
    });
  }

  /** Scrolls a widget to where the first one is at the start, so the pointer finds its parts. */
  async scrollToWidget(widget) {
    await this.evaluate((index) => {
      const elements = document.querySelectorAll(".widget");
      window.scrollTo(0, elements[index].offsetTop - elements[0].offsetTop);
    }, widget);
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

  /** How often the slider's value still changes on screen although the pointer has stopped. */
  async #redrawsUntilSettled() {
    return (await this.#drawnValues()).length;
  }

  /** Every new value the slider's widget draws from now on, until it has had time to settle. */
  #drawnValues() {
    return this.evaluate(async (duration) => {
      const [widget] = window.widgets;
      const end = performance.now() + duration;
      const values = [];
      let { value } = widget;
      while (performance.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (widget.value !== value) values.push(widget.value);
        value = widget.value;
      }
      return values;
    }, CLICK_SETTLE_MS);
  }

  #redrawSample() {
    return this.evaluate(() => ({
      redraws: window.widgets.reduce((total, widget) => total + widget.redraws, 0),
      time: performance.now(),
    }));
  }
}
