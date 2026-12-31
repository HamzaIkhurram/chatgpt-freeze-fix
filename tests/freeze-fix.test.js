import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ChatPage } from "./chat-page.js";

const STALL_MS = 3000;
const MAX_BROWSERS = 3;
// A redraw costs 45 ms, so 40% of the page's time is just under nine a second.
const MAX_REDRAWS_PER_SECOND = 10;

const scenario = (name, options, run) =>
  test(name, { timeout: 60_000 }, async () => {
    const chat = await ChatPage.open(options);
    try {
      await run(chat);
    } finally {
      await chat.close();
    }
  });

describe("without the extension", { concurrency: MAX_BROWSERS }, () => {
  scenario("a click after a stall is lost", { withExtension: false }, async (chat) => {
    await chat.stall(STALL_MS);
    const { tookEffect } = await chat.clickToggle({ timeout: 4000 });
    assert.equal(tookEffect, false);
  });

  scenario("an off-screen widget keeps redrawing", { withExtension: false }, async (chat) => {
    await chat.scrollWidgetOffscreen();
    assert.ok((await chat.redrawsPerSecond({ over: 3000 })) > 10);
  });
});

describe("with the extension", { concurrency: MAX_BROWSERS }, () => {
  scenario("a click after a stall works within a second", { withExtension: true }, async (chat) => {
    await chat.stall(STALL_MS);
    const { latency } = await chat.clickToggle({ timeout: 4000 });
    assert.ok(latency < 1000, `click took ${latency} ms`);
  });

  scenario("every one of eight clicks works", { withExtension: true }, async (chat) => {
    for (let click = 1; click <= 8; click += 1) {
      const { tookEffect } = await chat.clickToggle({ timeout: 2000 });
      assert.ok(tookEffect, `click ${click} was lost`);
    }
  });

  scenario(
    "an off-screen widget redraws about once a second",
    { withExtension: true },
    async (chat) => {
      await chat.scrollWidgetOffscreen();
      assert.ok((await chat.redrawsPerSecond({ over: 4000 })) <= 2);
    },
  );

  scenario(
    "a paused widget off-screen is slowed down too",
    { withExtension: true },
    async (chat) => {
      await chat.clickToggle({ timeout: 2000 });
      await chat.scrollWidgetOffscreen();
      assert.equal(await chat.toggleLabel(), "Play");
      assert.ok((await chat.redrawsPerSecond({ over: 4000 })) <= 2);
    },
  );

  scenario(
    "several widgets share one time budget",
    { withExtension: true, widgets: 3 },
    async (chat) => {
      const redraws = await chat.redrawsPerSecond({ over: 4000 });
      assert.ok(redraws <= MAX_REDRAWS_PER_SECOND, `${redraws} redraws a second`);
    },
  );

  scenario("typing a message does not speed widgets up", { withExtension: true }, async (chat) => {
    await chat.restOnAnimation();
    const redraws = await chat.whileTyping(() => chat.redrawsPerSecond({ over: 3000 }));
    assert.ok(redraws <= MAX_REDRAWS_PER_SECOND, `${redraws} redraws a second`);
  });

  for (const propagateErrors of [false, true]) {
    const report = propagateErrors ? "response" : "snapshot";
    scenario(`a click rejected in a ${report} runs once`, { withExtension: true }, async (chat) => {
      await chat.clickIcon({ rejections: 2, propagateErrors });
      assert.equal(await chat.toggles(), 1);
    });
  }

  scenario("a rejected double click runs twice", { withExtension: true }, async (chat) => {
    await chat.clickIcon({ times: 2, rejections: 2, propagateErrors: true });
    assert.equal(await chat.toggles(), 2);
  });

  scenario(
    "another rejected action never repeats a click",
    { withExtension: true },
    async (chat) => {
      await chat.clickToggle({ timeout: 2000 });
      await chat.pointAtHint();
      assert.equal(await chat.toggles(), 1);
    },
  );

  scenario("a hidden tab slows down and recovers", { withExtension: true }, async (chat) => {
    await chat.setHidden(true);
    await sleep(500);
    assert.ok((await chat.redrawsPerSecond({ over: 3000 })) <= 2);
    await chat.setHidden(false);
    await sleep(200);
    assert.ok((await chat.redrawsPerSecond({ over: 1000 })) > 4);
  });

  scenario("one long stall does not stop the animation", { withExtension: true }, async (chat) => {
    await chat.leaveWidgets();
    const gap = await chat.evaluate(async (duration) => {
      const [widget] = window.widgets;
      const nextRedraw = async () => {
        const { redraws } = widget;
        while (widget.redraws === redraws) await new Promise((resolve) => setTimeout(resolve, 0));
      };
      await nextRedraw();
      window.blockMainThread(duration);
      const stalledUntil = performance.now();
      await nextRedraw();
      return performance.now() - stalledUntil;
    }, STALL_MS);
    assert.ok(gap < 1000, `no redraw for ${gap} ms`);
  });

  scenario("no update is lost", { withExtension: true, widgets: 2 }, async (chat) => {
    await chat.stall(STALL_MS);
    await chat.clickToggle({ timeout: 2000 });
    await chat.scrollWidgetOffscreen();
    const lost = await chat.evaluate(() => window.widgets.map(({ lostUpdates }) => lostUpdates));
    assert.deepEqual(lost, [0, 0]);
  });

  scenario("held updates arrive together and in order", { withExtension: true }, async (chat) => {
    const { names, tasks } = await chat.evaluate(async () => {
      const { port1, port2 } = new MessageChannel();
      const names = [];
      let tasks = 0;
      let isNewTask = true;
      port1.addEventListener("message", ({ data }) => {
        names.push(data.name);
        if (!isNewTask) return;
        tasks += 1;
        isNewTask = false;
        queueMicrotask(() => (isNewTask = true));
      });
      port1.start();
      for (let name = 1; name <= 20; name += 1) {
        port2.postMessage({ __oaiDilMessage: true, event: "snapshot", name });
      }
      port2.postMessage({ __oaiDilMessage: true, kind: "response", name: 21 });
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { names, tasks };
    });
    assert.deepEqual(
      names,
      Array.from({ length: 21 }, (_, index) => index + 1),
    );
    assert.ok(tasks < 5, `updates arrived in ${tasks} tasks`);
  });

  scenario("a removed listener stops receiving", { withExtension: true }, async (chat) => {
    const received = await chat.evaluate(async () => {
      const { port1, port2 } = new MessageChannel();
      const names = [];
      const listener = ({ data }) => names.push(data.name);
      const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
      port1.addEventListener("message", listener);
      port1.start();
      port2.postMessage({ name: "before" });
      await settle();
      port1.removeEventListener("message", listener);
      port2.postMessage({ name: "after" });
      await settle();
      return names;
    });
    assert.deepEqual(received, ["before"]);
  });

  scenario("nothing is sent or stored", { withExtension: true }, async (chat) => {
    await chat.clickToggle({ timeout: 2000 });
    const stored = await chat.evaluate(async () => ({
      cookies: document.cookie,
      local: localStorage.length,
      session: sessionStorage.length,
      databases: (await indexedDB.databases()).length,
    }));
    assert.deepEqual(stored, { cookies: "", local: 0, session: 0, databases: 0 });
    const expected = ["https://chatgpt.com/", "https://sandbox.test/"];
    assert.deepEqual(
      chat.requestedUrls.filter((url) => !url.endsWith("/favicon.ico")),
      expected,
    );
  });
});
