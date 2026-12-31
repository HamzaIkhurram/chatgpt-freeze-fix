import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ChatPage } from "./chat-page.js";

const STALL_MS = 3000;
const MAX_BROWSERS = 3;
// The sandbox sends 20 updates a second. A redraw costs 45 ms, so 40% of the page's time is just
// under nine redraws a second.
const MIN_REDRAWS_AT_FULL_SPEED = 14;
const MAX_REDRAWS_WHEN_SLOWED = 10;

const scenario = (name, options, run) =>
  test(name, { timeout: 60_000 }, async () => {
    const chat = await ChatPage.open(options);
    try {
      await run(chat);
    } finally {
      await chat.close();
    }
  });

/** Two widgets that the page can just keep up with, until a slider asks for more redraws. */
const TWO_LIGHT_WIDGETS = { widgets: 2, redrawCost: 20 };
const HARD_DRAG = [150, 20, 280, 60, 10, 290, 40, 280, 20, 290, 10, 280, 30, 290, 20, 217];

/** Drags the slider of one widget while another plays far below, then goes there to pause it. */
const pauseAfterDraggingAnother = async (chat) => {
  await chat.moveLastWidgetAway();
  await chat.scrollToWidget(1);
  for (const label of ["Play", "Pause"]) {
    await chat.clickToggle({ widget: 1, timeout: 2000 });
    assert.equal(await chat.toggleLabel(1), label, "the button already failed before the drag");
  }
  await chat.scrollToWidget(0);
  await chat.dragSlider({ through: HARD_DRAG, release: true });
  await chat.scrollToWidget(1);
  return chat.clickToggle({ widget: 1, timeout: 3000 });
};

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

  scenario(
    "dragging a slider breaks the pause button of a widget playing below",
    { withExtension: false, ...TWO_LIGHT_WIDGETS },
    async (chat) => {
      const { tookEffect } = await pauseAfterDraggingAnother(chat);
      assert.equal(tookEffect, false);
      assert.equal(await chat.toggles(1), 2);
    },
  );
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
    "an off-screen widget still gets a turn beside a heavy animation",
    { withExtension: true, widgets: 2 },
    async (chat) => {
      await chat.leaveWidgets();
      await chat.moveLastWidgetAway();
      const redraws = await chat.evaluate(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const before = window.widgets.map((widget) => widget.redraws);
        await new Promise((resolve) => setTimeout(resolve, 5000));
        return window.widgets.map((widget, index) => widget.redraws - before[index]);
      });
      const [visible, offscreen] = redraws;
      assert.ok(visible >= 5 * MIN_REDRAWS_AT_FULL_SPEED, `${visible} redraws on screen`);
      assert.ok(offscreen >= 3 && offscreen <= 7, `${offscreen} redraws off-screen`);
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
    "an animation the user only watches runs at full speed",
    { withExtension: true },
    async (chat) => {
      await chat.leaveWidgets();
      const redraws = await chat.redrawsPerSecond({ over: 3000 });
      assert.ok(redraws >= MIN_REDRAWS_AT_FULL_SPEED, `${redraws} redraws a second`);
    },
  );

  for (const widgets of [1, 3]) {
    scenario(
      `typing a message slows ${widgets} heavy widget(s) down`,
      { withExtension: true, widgets },
      async (chat) => {
        await chat.restOnAnimation();
        const redraws = await chat.whileTyping(() => chat.redrawsPerSecond({ over: 3000 }));
        assert.ok(redraws <= MAX_REDRAWS_WHEN_SLOWED, `${redraws} redraws a second`);
      },
    );
  }

  scenario(
    "typing a message does not slow a light widget down",
    { withExtension: true, redrawCost: 5 },
    async (chat) => {
      await chat.leaveWidgets();
      const redraws = await chat.whileTyping(() => chat.redrawsPerSecond({ over: 3000 }));
      assert.ok(redraws >= MIN_REDRAWS_AT_FULL_SPEED, `${redraws} redraws a second`);
    },
  );

  scenario(
    "a click works while several heavy widgets animate",
    { withExtension: true, widgets: 4 },
    async (chat) => {
      const { latency } = await chat.clickToggle({ timeout: 4000 });
      assert.ok(latency < 1000, `click took ${latency} ms`);
    },
  );

  scenario("a slider stops when the pointer stops", { withExtension: true }, async (chat) => {
    const late = await chat.dragSlider({ through: [150, 20, 280, 60, 10, 290, 40, 217] });
    assert.ok(late <= 3, `the slider kept moving ${late} times`);
    assert.equal(await chat.sliderValue(), 217);
  });

  scenario(
    "dragging a slider leaves the pause button of a widget playing below working",
    { withExtension: true, ...TWO_LIGHT_WIDGETS },
    async (chat) => {
      const { latency } = await pauseAfterDraggingAnother(chat);
      assert.ok(latency < 1000, `click took ${latency} ms`);
      assert.equal(await chat.toggleLabel(1), "Play");
      assert.equal(await chat.toggles(1), 3);
      assert.equal(await chat.sliderValue(), 217);
    },
  );

  scenario("a widget sweeps through a fast slider move", { withExtension: true }, async (chat) => {
    const flicks = [];
    const hasSwept = () =>
      flicks.some((values) => values.filter((value) => value > 50 && value < 250).length >= 2);
    // On a slow computer, a flick can be too old to be worth drawing by the time the page is free.
    while (!hasSwept() && flicks.length < 3) {
      const values = await chat.flickSlider();
      flicks.push(values);
      assert.deepEqual(
        values,
        values.toSorted((a, b) => a - b),
      );
      assert.equal(await chat.sliderValue(), 300);
    }
    assert.ok(hasSwept(), `only drew ${flicks.join(" and ")}`);
  });

  scenario(
    "a heavy neighbour makes way for a slider",
    { withExtension: true, widgets: 2 },
    async (chat) => {
      const redraws = () => chat.evaluate(() => window.widgets.map((widget) => widget.redraws));
      const [sliderBefore, neighbourBefore] = await redraws();
      await chat.dragSlider({ through: [150, 20, 280, 60, 10, 290, 40, 280, 20, 217] });
      const [slider, neighbour] = await redraws();
      const share = (neighbour - neighbourBefore) / (slider - sliderBefore);
      assert.ok(share < 0.6, `the neighbour got ${share} redraws for each of the slider's`);
      assert.equal(await chat.sliderValue(), 217);
    },
  );

  for (const release of [true, false]) {
    const state = release ? "released" : "still held";
    scenario(
      `a rejected slider move counts when ${state}`,
      { withExtension: true },
      async (chat) => {
        await chat.moveSlider({ to: 200, rejections: 2, release });
        assert.equal(await chat.sliderValue(), 200);
      },
    );
  }

  scenario(
    "a rejected slider move counts when something else is clicked at once",
    { withExtension: true },
    async (chat) => {
      await chat.moveSlider({ to: 200, rejections: 2, release: true, thenClick: true });
      assert.equal(await chat.sliderValue(), 200);
      assert.equal(await chat.toggles(), 1);
      assert.equal(await chat.evaluate(() => document.activeElement.className), "toggle");
    },
  );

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
