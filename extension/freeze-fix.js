(() => {
  "use strict";

  const INSTALLED = Symbol.for("chatgpt-freeze-fix.installed");
  if (window[INSTALLED]) return;
  window[INSTALLED] = true;

  const WIDGET_SELECTOR = "[data-dil-response]";
  const EXPIRED_CALLBACK_ERROR = "Unknown DIL sandbox function";

  const MAX_MAIN_THREAD_SHARE = 0.4;
  const OFFSCREEN_INTERVAL_MS = 1000;
  const PAINT_TIMEOUT_MS = 1000;
  const INTERACTION_WINDOW_MS = 500;
  const SCROLL_SETTLE_MS = 150;
  const CLICK_RETRY_WINDOW_MS = 2000;
  const MAX_CLICK_RETRIES = 3;
  const MAX_SAMPLED_CHANGES = 20;

  const PASSIVE_CAPTURE = { capture: true, passive: true };

  const elapsedSince = (time) => performance.now() - time;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const nextPaint = () =>
    new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));

  const isInsideWidget = (target) => Boolean(target.closest?.(WIDGET_SELECTOR));

  const isWidgetMessage = (message) => message?.__oaiDilMessage === true;
  const isSnapshot = (message) => isWidgetMessage(message) && message.event === "snapshot";
  const isExpiredCallback = (message) =>
    isWidgetMessage(message) &&
    String(message.error?.message ?? message.error ?? "").includes(EXPIRED_CALLBACK_ERROR);

  const isOnScreen = (node) => {
    const element = node instanceof Element ? node : node.parentElement;
    if (!element?.isConnected) return false;
    const { top, bottom, width, height } = element.getBoundingClientRect();
    return bottom > 0 && top < window.innerHeight && width + height > 0;
  };

  class UserActivity {
    #lastSeenAt = -Infinity;

    get isRecent() {
      return elapsedSince(this.#lastSeenAt) < INTERACTION_WINDOW_MS;
    }

    record() {
      this.#lastSeenAt = performance.now();
    }
  }

  class ClickRetrier {
    #target = null;
    #clickedAt = -Infinity;
    #retriesLeft = 0;

    remember(target) {
      this.#target = target;
      this.#clickedAt = performance.now();
      this.#retriesLeft = MAX_CLICK_RETRIES;
    }

    async retry() {
      if (!this.#canRetry()) return;
      this.#retriesLeft -= 1;
      const target = this.#target;
      await nextPaint();
      if (target.isConnected) target.click();
    }

    #canRetry() {
      return this.#retriesLeft > 0 && elapsedSince(this.#clickedAt) < CLICK_RETRY_WINDOW_MS;
    }
  }

  class RenderMeasurement {
    #startedAt = performance.now();
    #changedNodes = [];
    #observer = new MutationObserver((mutations) => this.#sample(mutations));

    constructor() {
      for (const widget of document.querySelectorAll(WIDGET_SELECTOR)) {
        this.#observer.observe(widget, {
          subtree: true,
          childList: true,
          attributes: true,
          characterData: true,
        });
      }
    }

    finish() {
      this.#observer.disconnect();
      const isOffscreen = this.#changedNodes.length > 0 && !this.#changedNodes.some(isOnScreen);
      return { cost: elapsedSince(this.#startedAt), isOffscreen };
    }

    #sample(mutations) {
      const remaining = MAX_SAMPLED_CHANGES - this.#changedNodes.length;
      this.#changedNodes.push(...mutations.slice(0, remaining).map(({ target }) => target));
    }
  }

  class SnapshotGate {
    #deliver;
    #activity;
    #pending = null;
    #timer = null;
    #isRendering = false;
    #isOffscreen = false;
    #lastRenderAt = -Infinity;
    #interval = 0;

    constructor(deliver, activity) {
      this.#deliver = deliver;
      this.#activity = activity;
    }

    push(snapshot) {
      this.#pending = snapshot;
      this.#schedule();
    }

    flush() {
      if (!this.#pending) return;
      const snapshot = this.#pending;
      this.#pending = null;
      this.#deliver(snapshot);
    }

    reschedule() {
      this.#cancelTimer();
      this.#schedule();
    }

    resume() {
      this.#interval = 0;
      this.reschedule();
    }

    resumeIfOffscreen() {
      if (this.#isOffscreen) this.resume();
    }

    dispose() {
      this.#cancelTimer();
      this.#pending = null;
    }

    #schedule() {
      const isBusy = this.#timer !== null || this.#isRendering;
      if (!this.#pending || isBusy || document.hidden) return;
      this.#timer = setTimeout(() => this.#render(), this.#nextDelay());
    }

    #nextDelay() {
      if (this.#activity.isRecent) return 0;
      return Math.max(0, this.#interval - elapsedSince(this.#lastRenderAt));
    }

    #render() {
      this.#timer = null;
      if (!this.#pending || document.hidden) return;
      this.#isRendering = true;
      this.#lastRenderAt = performance.now();
      const measurement = new RenderMeasurement();
      try {
        this.flush();
      } finally {
        this.#settle(measurement);
      }
    }

    async #settle(measurement) {
      await Promise.race([nextPaint(), wait(PAINT_TIMEOUT_MS)]);
      const { cost, isOffscreen } = measurement.finish();
      this.#isOffscreen = isOffscreen;
      this.#interval = isOffscreen ? OFFSCREEN_INTERVAL_MS : cost / MAX_MAIN_THREAD_SHARE;
      this.#isRendering = false;
      this.#schedule();
    }

    #cancelTimer() {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  class PortSubscriptions {
    #byPort = new WeakMap();

    get(port, listener) {
      return this.#byPort.get(port)?.get(listener);
    }

    add(port, listener, subscription) {
      if (!this.#byPort.has(port)) this.#byPort.set(port, new Map());
      this.#byPort.get(port).set(listener, subscription);
    }

    delete(port, listener) {
      this.#byPort.get(port)?.delete(listener);
    }
  }

  const activity = new UserActivity();
  const clicks = new ClickRetrier();
  const gates = new Set();
  const subscriptions = new PortSubscriptions();

  const createSubscription = (port, listener) => {
    const deliver = (event) =>
      typeof listener === "function" ? listener.call(port, event) : listener.handleEvent(event);
    const gate = new SnapshotGate(deliver, activity);

    const handler = (event) => {
      if (isSnapshot(event.data)) {
        gate.push(event);
        return;
      }
      gate.flush();
      deliver(event);
      if (isExpiredCallback(event.data)) clicks.retry();
    };

    return { gate, handler };
  };

  const interceptMessagePorts = () => {
    const { addEventListener, removeEventListener } = MessagePort.prototype;

    const unsubscribe = (port, listener) => {
      const { gate } = subscriptions.get(port, listener);
      gate.dispose();
      gates.delete(gate);
      subscriptions.delete(port, listener);
    };

    MessagePort.prototype.addEventListener = function (type, listener, options) {
      if (type !== "message" || !listener) {
        return addEventListener.call(this, type, listener, options);
      }
      let subscription = subscriptions.get(this, listener);
      if (!subscription) {
        subscription = createSubscription(this, listener);
        subscriptions.add(this, listener, subscription);
        gates.add(subscription.gate);
        options?.signal?.addEventListener("abort", () => unsubscribe(this, listener), {
          once: true,
        });
      }
      return addEventListener.call(this, type, subscription.handler, options);
    };

    MessagePort.prototype.removeEventListener = function (type, listener, options) {
      const subscription = type === "message" && subscriptions.get(this, listener);
      if (!subscription) return removeEventListener.call(this, type, listener, options);
      unsubscribe(this, listener);
      return removeEventListener.call(this, type, subscription.handler, options);
    };
  };

  const watchUser = () => {
    const recordActivity = () => {
      activity.record();
      gates.forEach((gate) => gate.reschedule());
    };

    for (const type of ["pointerdown", "click", "keydown", "input"]) {
      window.addEventListener(type, recordActivity, PASSIVE_CAPTURE);
    }

    for (const type of ["pointerover", "pointermove"]) {
      window.addEventListener(
        type,
        ({ target }) => {
          if (!isInsideWidget(target)) return;
          if (activity.isRecent) activity.record();
          else recordActivity();
        },
        PASSIVE_CAPTURE,
      );
    }

    window.addEventListener(
      "click",
      ({ isTrusted, target }) => {
        if (isTrusted && isInsideWidget(target)) clicks.remember(target);
      },
      PASSIVE_CAPTURE,
    );
  };

  const watchVisibility = () => {
    document.addEventListener("visibilitychange", () => {
      gates.forEach((gate) => gate.resume());
    });

    let settleTimer = null;
    window.addEventListener(
      "scroll",
      () => {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          gates.forEach((gate) => gate.resumeIfOffscreen());
        }, SCROLL_SETTLE_MS);
      },
      PASSIVE_CAPTURE,
    );
  };

  interceptMessagePorts();
  watchUser();
  watchVisibility();
})();
