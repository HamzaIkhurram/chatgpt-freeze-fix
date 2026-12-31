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
const TOGGLE_BUTTON = { x: 20, y: 210 };
const EMPTY_SPACE = { x: 400, y: 500 };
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

  static async open({ withExtension }) {
    const chat = new ChatPage();
    await chat.#launch();
    try {
      if (withExtension) await chat.#installExtension();
      await chat.#serveFixtures();
      await chat.#page.goto("https://chatgpt.com/");
      await chat.#page.waitForFunction(() => window.redraws > 3);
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
    const before = await withDeadline(this.#toggleLabel(), timeout);
    if (!before) return LOST_CLICK;
    const startedAt = performance.now();
    const elapsed = () => performance.now() - startedAt;

    await withDeadline(this.#page.mouse.click(TOGGLE_BUTTON.x, TOGGLE_BUTTON.y), timeout);
    while (elapsed() < timeout) {
      const label = await withDeadline(this.#toggleLabel(), timeout - elapsed());
      if (label && label !== before) return { tookEffect: true, latency: elapsed() };
      await sleep(POLL_INTERVAL_MS);
    }
    return LOST_CLICK;
  }

  async scrollWidgetOffscreen() {
    await withDeadline(this.#page.mouse.move(EMPTY_SPACE.x, EMPTY_SPACE.y));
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

  #toggleLabel() {
    return this.evaluate(() => document.querySelector("#toggle").textContent);
  }

  #redrawSample() {
    return this.evaluate(() => ({ redraws: window.redraws, time: performance.now() }));
  }
}
