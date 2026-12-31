(() => {
  "use strict";

  const INSTALLED = Symbol.for("chatgpt-freeze-fix.installed");
  if (window[INSTALLED]) return;
  window[INSTALLED] = true;

  const WIDGET_SELECTOR = "[data-dil-response]";
  const EXPIRED_CALLBACK_ERROR = /^Unknown DIL sandbox function (\d+)/;

  const MAX_MAIN_THREAD_SHARE = 0.4;
  const BACKGROUND_INTERVAL_MS = 1000;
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

  const widgetAt = (target) => target.closest?.(WIDGET_SELECTOR) ?? null;

  const isWidgetMessage = (message) => message?.__oaiDilMessage === true;
  const isSnapshot = (message) => isWidgetMessage(message) && message.event === "snapshot";
  const isResponse = (message) => isWidgetMessage(message) && message.kind === "response";
  const isTrigger = (message) => isWidgetMessage(message) && message.command === "trigger";

  const triggeredCallback = (trigger) => String(trigger.data?.id).replace("callback_", "");
  const expiredCallback = (error) => EXPIRED_CALLBACK_ERROR.exec(error?.message)?.[1];

  const isOnScreen = (node) => {
    const element = node instanceof Element ? node : node.parentElement;
    if (!element?.isConnected) return false;
    const { top, bottom, width, height } = element.getBoundingClientRect();
    return bottom > 0 && top < window.innerHeight && width + height > 0;
  };

  class UserActivity {
    #widget = null;
    #lastSeenAt = -Infinity;

    get widget() {
      return elapsedSince(this.#lastSeenAt) < INTERACTION_WINDOW_MS ? this.#widget : null;
    }

    /** Returns whether the user has just turned to this widget. */
    record(widget) {
      const isNew = widget !== this.widget;
      this.#widget = widget;
      this.#lastSeenAt = performance.now();
      return isNew;
    }
  }

  class ClickRetrier {
    #triggers = [];
    #sending = null;

    remember(event) {
      const { target } = event;
      this.#send({ event, target, clickedAt: performance.now(), retriesLeft: MAX_CLICK_RETRIES });
    }

    /** Whatever the page sends from now on does not come from the last click. */
    stopSending() {
      this.#sending = null;
    }

    recordTrigger(port, message) {
      if (!this.#sending) return;
      this.#triggers = this.#triggers.filter(({ click }) => this.#isRecent(click));
      const callback = triggeredCallback(message);
      this.#triggers.push({ port, requestId: message.id, callback, click: this.#sending });
    }

    settle(port, requestId, expired) {
      const isAnswered = (trigger) => trigger.port === port && trigger.requestId === requestId;
      const answered = this.#triggers.find(isAnswered);
      if (!answered) return;
      this.#triggers = this.#triggers.filter((trigger) => trigger !== answered);
      if (answered.callback === expired) this.#retry(answered.click);
    }

    async #retry(click) {
      if (click.retriesLeft === 0) return;
      click.retriesLeft -= 1;
      await nextPaint();
      if (!this.#isRecent(click) || !click.target.isConnected) return;
      this.#send(click);
      click.target.dispatchEvent(new PointerEvent("click", click.event));
    }

    #send(click) {
      this.#sending = click;
      setTimeout(() => {
        if (this.#sending === click) this.stopSending();
      }, 0);
    }

    #isRecent(click) {
      return elapsedSince(click.clickedAt) < CLICK_RETRY_WINDOW_MS;
    }
  }

  class RenderMeasurement {
    #startedAt = performance.now();
    #startedHidden = document.hidden;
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
      // A hidden tab never paints, so its timing says nothing about the cost.
      const isTimed = !this.#startedHidden && !document.hidden;
      return {
        cost: isTimed ? elapsedSince(this.#startedAt) : null,
        changedNodes: this.#changedNodes,
      };
    }

    #sample(mutations) {
      const remaining = MAX_SAMPLED_CHANGES - this.#changedNodes.length;
      this.#changedNodes.push(...mutations.slice(0, remaining).map(({ target }) => target));
    }
  }

  /** Where on the page a widget last changed something. Weak, so closed chats can be freed. */
  class Footprint {
    #nodes = [];

    update(changedNodes) {
      if (changedNodes.length > 0) this.#nodes = changedNodes.map((node) => new WeakRef(node));
    }

    isOffscreen() {
      return this.#isKnown && !this.#some(isOnScreen);
    }

    isInside(widget) {
      return !this.#isKnown || this.#some((node) => widget.contains(node));
    }

    get #isKnown() {
      return this.#nodes.length > 0;
    }

    #some(test) {
      return this.#nodes.map((node) => node.deref()).some((node) => node && test(node));
    }
  }

  class SnapshotGate {
    #deliver;
    #scheduler;
    #held = [];
    #footprint = new Footprint();
    #lastCost = Infinity;

    isOffscreen = false;
    lastDrawnAt = -Infinity;

    constructor(deliver, scheduler) {
      this.#deliver = deliver;
      this.#scheduler = scheduler;
    }

    push(snapshot) {
      this.#held.push(snapshot);
      this.#scheduler.add(this);
    }

    /** Snapshots are edits, so all are delivered. In one task, the page draws them only once. */
    flush() {
      const snapshots = this.#held;
      this.dispose();
      for (const snapshot of snapshots) {
        try {
          this.#deliver(snapshot);
        } catch (error) {
          reportError(error);
        }
      }
    }

    dispose() {
      this.#held = [];
      this.#scheduler.remove(this);
    }

    locate(changedNodes = []) {
      this.#footprint.update(changedNodes);
      this.isOffscreen = this.#footprint.isOffscreen();
    }

    isInside(widget) {
      return this.#footprint.isInside(widget);
    }

    /** Ignores a single slow redraw, which is usually the page being busy with something else. */
    typicalCost(cost) {
      const typical = Math.min(cost, this.#lastCost);
      this.#lastCost = cost;
      return typical;
    }
  }

  /** Draws one widget at a time, so all widgets together share one time budget. */
  class DrawScheduler {
    #activity;
    #waiting = new Set();
    #timer = null;
    #isDrawing = false;
    #restUntil = 0;
    #nextBackgroundAt = 0;

    constructor(activity) {
      this.#activity = activity;
    }

    add(gate) {
      if (this.#waiting.has(gate)) return;
      this.#waiting.add(gate);
      this.schedule();
    }

    remove(gate) {
      if (this.#waiting.delete(gate)) this.schedule();
    }

    resume() {
      this.#restUntil = 0;
      this.#nextBackgroundAt = 0;
      this.schedule();
    }

    relocate() {
      this.#waiting.forEach((gate) => gate.locate());
      this.schedule();
    }

    schedule() {
      clearTimeout(this.#timer);
      if (this.#isDrawing || this.#waiting.size === 0) return;
      const gate = [...this.#waiting].reduce((first, other) =>
        this.#compare(other, first) < 0 ? other : first,
      );
      const delay = Math.max(0, this.#dueAt(gate) - performance.now());
      this.#timer = setTimeout(() => this.#draw(gate), delay);
    }

    #compare(a, b) {
      const [dueA, dueB] = [this.#dueAt(a), this.#dueAt(b)];
      return dueA === dueB ? a.lastDrawnAt - b.lastDrawnAt : dueA - dueB;
    }

    #dueAt(gate) {
      if (this.#isInUse(gate)) return gate.lastDrawnAt;
      if (this.#activity.widget) return this.#nextBackgroundAt;
      return Math.max(this.#restUntil, this.#isBackground(gate) ? this.#nextBackgroundAt : 0);
    }

    #isInUse(gate) {
      const { widget } = this.#activity;
      return !document.hidden && widget !== null && gate.isInside(widget);
    }

    #isBackground(gate) {
      if (this.#isInUse(gate)) return false;
      return document.hidden || gate.isOffscreen || this.#activity.widget !== null;
    }

    async #draw(gate) {
      const startedAt = performance.now();
      const measurement = new RenderMeasurement();
      this.#isDrawing = true;
      gate.lastDrawnAt = startedAt;
      gate.flush();
      await Promise.race([nextPaint(), wait(PAINT_TIMEOUT_MS)]);

      const { cost, changedNodes } = measurement.finish();
      gate.locate(changedNodes);
      if (cost !== null) {
        this.#restUntil = startedAt + gate.typicalCost(cost) / MAX_MAIN_THREAD_SHARE;
      }
      if (this.#isBackground(gate)) this.#nextBackgroundAt = startedAt + BACKGROUND_INTERVAL_MS;
      this.#isDrawing = false;
      this.relocate();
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
  const scheduler = new DrawScheduler(activity);
  const subscriptions = new PortSubscriptions();

  const createSubscription = (port, listener) => {
    const deliver = (event) =>
      typeof listener === "function" ? listener.call(port, event) : listener.handleEvent(event);
    const gate = new SnapshotGate(deliver, scheduler);
    let expired;

    const handler = (event) => {
      const message = event.data;
      if (isSnapshot(message)) {
        expired = expiredCallback(message.data?.error) ?? expired;
        gate.push(event);
        return;
      }
      gate.flush();
      try {
        deliver(event);
      } finally {
        if (isResponse(message)) {
          // The sandbox reports an expired callback in the response or in a snapshot just before it.
          clicks.settle(port, message.id, expiredCallback(message.error) ?? expired);
          expired = undefined;
        }
      }
    };

    return { gate, handler };
  };

  const interceptMessagePorts = () => {
    // ChatGPT calls EventTarget's own methods on its ports, so replacing MessagePort's is not enough.
    const { addEventListener, removeEventListener } = EventTarget.prototype;
    const { postMessage } = MessagePort.prototype;

    const unsubscribe = (port, listener) => {
      subscriptions.get(port, listener)?.gate.dispose();
      subscriptions.delete(port, listener);
    };

    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (type !== "message" || !listener || !(this instanceof MessagePort)) {
        return addEventListener.call(this, type, listener, options);
      }
      let subscription = subscriptions.get(this, listener);
      if (!subscription) {
        subscription = createSubscription(this, listener);
        subscriptions.add(this, listener, subscription);
        options?.signal?.addEventListener("abort", () => unsubscribe(this, listener), {
          once: true,
        });
      }
      return addEventListener.call(this, type, subscription.handler, options);
    };

    EventTarget.prototype.removeEventListener = function (type, listener, options) {
      const subscription = type === "message" && subscriptions.get(this, listener);
      if (!subscription) return removeEventListener.call(this, type, listener, options);
      unsubscribe(this, listener);
      return removeEventListener.call(this, type, subscription.handler, options);
    };

    MessagePort.prototype.postMessage = function (message, ...rest) {
      if (isTrigger(message)) clicks.recordTrigger(this, message);
      return postMessage.call(this, message, ...rest);
    };
  };

  const watchUser = () => {
    const followUser = ({ target }) => {
      const widget = widgetAt(target);
      if (widget && activity.record(widget)) scheduler.schedule();
    };
    // Not pointerover: an animation moving under a resting pointer fires it all the time.
    for (const type of ["pointerdown", "pointermove", "click", "keydown", "input"]) {
      window.addEventListener(type, followUser, PASSIVE_CAPTURE);
    }

    for (const type of ["pointerdown", "pointerover", "pointermove", "keydown"]) {
      window.addEventListener(type, () => clicks.stopSending(), PASSIVE_CAPTURE);
    }
    window.addEventListener(
      "click",
      (event) => {
        if (event.isTrusted && widgetAt(event.target)) clicks.remember(event);
      },
      PASSIVE_CAPTURE,
    );
  };

  const watchVisibility = () => {
    document.addEventListener("visibilitychange", () => scheduler.resume());

    let settleTimer = null;
    window.addEventListener(
      "scroll",
      () => {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => scheduler.relocate(), SCROLL_SETTLE_MS);
      },
      PASSIVE_CAPTURE,
    );
  };

  interceptMessagePorts();
  watchUser();
  watchVisibility();
})();
