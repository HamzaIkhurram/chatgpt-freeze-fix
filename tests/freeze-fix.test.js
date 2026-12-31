import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ChatPage } from "./chat-page.js";

const STALL_MS = 3000;
const MAX_BROWSERS = 3;

const scenario = (name, { withExtension }, run) =>
  test(name, { timeout: 60_000 }, async () => {
    const chat = await ChatPage.open({ withExtension });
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

  scenario("stale snapshots are skipped in order", { withExtension: true }, async (chat) => {
    const received = await chat.evaluate(async () => {
      const { port1, port2 } = new MessageChannel();
      const names = [];
      port1.addEventListener("message", ({ data }) => names.push(data.name));
      port1.start();
      for (let name = 1; name <= 20; name += 1) {
        port2.postMessage({ __oaiDilMessage: true, event: "snapshot", name });
      }
      port2.postMessage({ __oaiDilMessage: true, kind: "response", name: 21 });
      await new Promise((resolve) => setTimeout(resolve, 200));
      return names;
    });
    assert.ok(received.length < 21, "no snapshot was skipped");
    assert.deepEqual(
      received,
      received.toSorted((a, b) => a - b),
    );
    assert.deepEqual(received.slice(-2), [20, 21]);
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
