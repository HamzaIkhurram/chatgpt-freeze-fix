(() => {
  "use strict";

  const INSTALLED = Symbol.for("chatgpt-freeze-fix.installed");
  if (window[INSTALLED]) return;
  window[INSTALLED] = true;

  const WIDGET_SELECTOR = "[data-dil-response]";
  const SLIDER_SELECTOR = '[data-d-component="slider"]';
  const SLIDER_THUMB_SELECTOR = '[role="slider"]';
  const EXPIRED_CALLBACK_ERROR = /^Unknown DIL sandbox function (\d+)/;

  const MAX_SHARE_WHILE_USER_IS_BUSY = 0.4;
  const BACKGROUND_INTERVAL_MS = 1000;
  const PAINT_TIMEOUT_MS = 1000;
  const INTERACTION_WINDOW_MS = 500;
  const SCROLL_SETTLE_MS = 150;
  const RETRY_WINDOW_MS = 2000;
  const MAX_RETRIES = 3;
  const PICTURE_SETTLE_MS = 50;
  const PROBE_INTERVAL_MS = 500;
  const MAX_PROBES = 6;
  /** How far a widget moves in one redraw of a sweep, as a share of the slider's length. */
  const SWEEP_STEP = 0.25;
  const MAX_SWEEP_MS = 250;
  const PICTURE_SWAP_MS = 8;

  /** Chrome gives the mouse this ID, and it always exists, even with no button pressed. */
  const MOUSE_POINTER_ID = 1;

  const PASSIVE_CAPTURE = { capture: true, passive: true };

  const elapsedSince = (time) => performance.now() - time;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const nextPaint = () => nextFrame().then(() => wait(0));

  const widgetAt = (target) => {
    const element = target instanceof Element ? target : target.parentElement;
    return element?.closest(WIDGET_SELECTOR) ?? null;
  };

  const isWidgetMessage = (message) => message?.__oaiDilMessage === true;
  const isSnapshot = (message) => isWidgetMessage(message) && message.event === "snapshot";
  const isResponse = (message) => isWidgetMessage(message) && message.kind === "response";
  const isTrigger = (message) => isWidgetMessage(message) && message.command === "trigger";

  const triggeredCallback = (trigger) => String(trigger.data?.id).replace("callback_", "");
  const expiredCallback = (error) => EXPIRED_CALLBACK_ERROR.exec(error?.message)?.[1];

  const isOnScreen = (element) => {
    const { top, bottom, width, height } = element.getBoundingClientRect();
    return bottom > 0 && top < window.innerHeight && width + height > 0;
  };

  /** Whether the user is doing something right now, and in which widget, if any. */
  class UserActivity {
    #widget = null;
    #lastSeenAt = -Infinity;

    get isBusy() {
      return elapsedSince(this.#lastSeenAt) < INTERACTION_WINDOW_MS;
    }

    get widget() {
      return this.isBusy ? this.#widget : null;
    }

    /** Returns whether the user has just turned to this widget or, for null, to the page. */
    record(widget) {
      const isNew = !this.isBusy || widget !== this.#widget;
      this.#widget = widget;
      this.#lastSeenAt = performance.now();
      return isNew;
    }
  }

  /** Which widget on the page each port draws. Nothing on the page says so directly. */
  class WidgetLinks {
    #widgets = new WeakMap();
    #guesses = new WeakMap();

    get(port) {
      const widget = this.#widgets.get(port)?.deref();
      return widget?.isConnected ? widget : null;
    }

    set(port, widget) {
      this.#widgets.set(port, new WeakRef(widget));
    }

    /** Something else can change by chance, so the same widget has to turn up twice in a row. */
    learn(port, changedWidgets) {
      const [widget] = changedWidgets.size === 1 ? changedWidgets : [];
      if (widget && this.#guesses.get(port)?.deref() === widget) this.set(port, widget);
      if (widget) this.#guesses.set(port, new WeakRef(widget));
      else this.#guesses.delete(port);
    }
  }

  class Click {
    #event;
    #target;

    widget;
    madeAt = performance.now();
    retriesLeft = MAX_RETRIES;

    constructor(event) {
      this.#event = event;
      this.#target = event.target;
      this.widget = widgetAt(event.target);
    }

    repeat() {
      this.#target.dispatchEvent(new PointerEvent("click", this.#event));
    }
  }

  /** Only the last position of a drag matters, so that is the one to repeat. */
  class SliderDrag {
    #slider;
    #width;
    #event;
    #target;

    widget;
    madeAt;
    retriesLeft;

    constructor(slider, event) {
      this.#slider = slider;
      this.#width = slider.getBoundingClientRect().width;
      this.widget = widgetAt(slider);
      this.#remember(event);
    }

    moveTo(event) {
      const from = this.#event;
      this.#remember(event);
      this.#retrace(from, event);
    }

    /** How far along the slider a value is, from 0 to 1. */
    progressOf(value) {
      const thumb = this.#slider.querySelector(SLIDER_THUMB_SELECTOR);
      const min = Number(thumb?.getAttribute("aria-valuemin"));
      const max = Number(thumb?.getAttribute("aria-valuemax"));
      return (value - min) / (max - min);
    }

    repeat() {
      if (this.#target.hasPointerCapture(this.#event.pointerId)) {
        this.#target.dispatchEvent(new PointerEvent("pointermove", this.#event));
      } else {
        this.#press();
      }
    }

    #remember(event) {
      this.#event = event;
      this.#target = event.target;
      this.madeAt = performance.now();
      this.retriesLeft = MAX_RETRIES;
    }

    /**
     * While the page is busy, Chrome merges the pointer's moves into one, so a fast drag arrives as
     * little more than its two ends. This also moves the slider to the places in between.
     */
    #retrace(from, to) {
      const { target, pointerId, pointerType, buttons } = to;
      let lastX = from.clientX;
      for (const { clientX, clientY, timeStamp } of to.getCoalescedEvents().slice(0, -1)) {
        const isStep = Math.abs(clientX - lastX) >= this.#width * SWEEP_STEP;
        if (!isStep || to.timeStamp - timeStamp > MAX_SWEEP_MS) continue;
        lastX = clientX;
        const pointer = { pointerId, pointerType, buttons, clientX, clientY };
        target.dispatchEvent(
          new PointerEvent("pointermove", { bubbles: true, cancelable: true, ...pointer }),
        );
      }
    }

    /** The user has let go, so moving no longer has any effect. */
    #press() {
      const { clientX, clientY } = this.#event;
      const press = {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
        pointerId: MOUSE_POINTER_ID,
        pointerType: "mouse",
      };
      // Pressing the thumb itself only focuses it. Pressing next to it moves it there.
      const track = this.#slider.querySelector(SLIDER_THUMB_SELECTOR)?.parentElement;
      const focused = document.activeElement;
      track?.dispatchEvent(new PointerEvent("pointerdown", { ...press, buttons: 1 }));
      track?.dispatchEvent(new PointerEvent("pointerup", press));
      // The slider takes the focus, but the user may be typing somewhere else by now.
      focused?.focus({ preventScroll: true });
    }
  }

  /** Repeats what the user did if the sandbox rejects it because the widget has already moved on. */
  class InputRetrier {
    #links;
    #triggers = [];
    #sending = null;
    #drag = null;
    #isDragging = false;

    constructor(links) {
      this.#links = links;
    }

    press(event) {
      const slider = event.target.closest?.(SLIDER_SELECTOR);
      this.#isDragging = Boolean(slider);
      // Pressing something else leaves the last drag alone, as its end may still need repeating.
      if (slider) this.#drag = new SliderDrag(slider, event);
      this.#send(slider ? this.#drag : null);
    }

    move(event) {
      const isDragging = this.#isDragging && event.target.hasPointerCapture?.(event.pointerId);
      this.#send(isDragging ? this.#drag : null);
      if (isDragging) this.#drag.moveTo(event);
    }

    click(event) {
      this.#send(widgetAt(event.target) ? new Click(event) : null);
    }

    /** Whatever the page sends from now on does not come from the last input. */
    stopSending() {
      this.#sending = null;
    }

    recordTrigger(port, message) {
      if (!this.#sending) return;
      if (this.#sending.widget) this.#links.set(port, this.#sending.widget);
      this.#triggers = this.#triggers.filter(({ input }) => this.#isRecent(input));
      this.#triggers.push({
        port,
        requestId: message.id,
        callback: triggeredCallback(message),
        input: this.#sending,
        progress: this.#sending.progressOf?.(message.data?.args?.[0]),
        sentAt: performance.now(),
      });
    }

    /** Returns the slider move that a response answers, or null if it answers something else. */
    findMove(port, requestId) {
      const trigger = this.#findTrigger(port, requestId);
      return trigger?.input instanceof SliderDrag ? trigger : null;
    }

    settle(port, requestId, expired) {
      const answered = this.#findTrigger(port, requestId);
      if (!answered) return;
      this.#triggers = this.#triggers.filter((trigger) => trigger !== answered);
      if (answered.callback === expired) this.#retry(answered.input);
    }

    #findTrigger(port, requestId) {
      return this.#triggers.find(
        (trigger) => trigger.port === port && trigger.requestId === requestId,
      );
    }

    async #retry(input) {
      if (input.retriesLeft === 0) return;
      input.retriesLeft -= 1;
      await nextPaint();
      if (!this.#isRecent(input) || this.#isSuperseded(input)) return;
      this.#send(input);
      input.repeat();
    }

    #isSuperseded(input) {
      const isOldDrag = input instanceof SliderDrag && input !== this.#drag;
      return isOldDrag || this.#triggers.some((trigger) => trigger.input === input);
    }

    #send(input) {
      this.#sending = input;
      setTimeout(() => {
        if (this.#sending === input) this.stopSending();
      }, 0);
    }

    #isRecent(input) {
      return elapsedSince(input.madeAt) < RETRY_WINDOW_MS;
    }
  }

  /**
   * Resolves to how long the page took to draw, without the idle wait for the next frame.
   * A hidden tab never paints, so its timing says nothing about the cost and the result is null.
   */
  const measureRender = async (render, settle) => {
    const startedHidden = document.hidden;
    const startedAt = performance.now();
    render();
    await wait(0);
    const renderCost = elapsedSince(startedAt);
    await settle();

    const frame = nextFrame().then(async () => {
      const paintStartedAt = performance.now();
      await wait(0);
      return elapsedSince(paintStartedAt);
    });
    const paintCost = await Promise.race([frame, wait(PAINT_TIMEOUT_MS)]);
    const isTimed = paintCost !== undefined && !startedHidden && !document.hidden;
    return isTimed ? renderCost + paintCost : null;
  };

  /** Resolves to the widgets that change while the page draws and shortly after. */
  const findChangedWidgets = async (draw) => {
    const widgets = new Set();
    const observer = new MutationObserver((mutations) => {
      for (const { target } of mutations) widgets.add(widgetAt(target));
    });
    observer.observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    await draw();
    await wait(PICTURE_SETTLE_MS);
    observer.disconnect();
    widgets.delete(null);
    return widgets;
  };

  /** Holds a widget's messages, so the page can take in all that are waiting and draw once. */
  class MessageGate {
    #deliver;
    #findMove;
    #scheduler;
    #held = [];
    #shownProgress = null;
    #lastCost = Infinity;

    port;
    isSweeping = false;
    isOffscreen = false;
    lastDrawnAt = -Infinity;
    lastProbedAt = -Infinity;
    probesLeft = MAX_PROBES;

    constructor(port, { deliver, findMove, scheduler }) {
      this.port = port;
      this.#deliver = deliver;
      this.#findMove = findMove;
      this.#scheduler = scheduler;
    }

    /** The page is waiting for more than a redraw, such as the answer to a click. */
    get isAwaited() {
      return this.#held.some((event) => !isSnapshot(event.data));
    }

    push(event) {
      this.#held.push(event);
      // An answer must not overtake the snapshots before it, but only snapshots are worth a wait.
      const canWait = isSnapshot(event.data) || (this.#held.length > 1 && !document.hidden);
      if (canWait) this.#scheduler.add(this);
      else this.flush();
    }

    /** Snapshots are edits, so all are delivered. In one task, the page draws them only once. */
    flush() {
      const events = this.#held;
      const rest = events.splice(this.#countForOneRedraw());
      this.dispose();
      this.isSweeping = rest.length > 0;
      if (this.isSweeping) {
        this.#held = rest;
        this.#scheduler.add(this);
      }
      for (const event of events) {
        try {
          this.#deliver(event);
        } catch (error) {
          reportError(error);
        }
      }
    }

    /**
     * Going straight to the end of a fast slider move looks like a jump, or like nothing at all if
     * both ends look the same, such as 0 and 360 degrees. So a long move takes a few redraws, unless
     * it is getting old or the page is waiting for something else, such as the answer to a click.
     */
    #countForOneRedraw() {
      const answers = this.#held.flatMap(({ data }, index) =>
        isSnapshot(data) ? [] : [{ move: this.#findMove(data.id), count: index + 1 }],
      );
      const isRejected = ({ count }) => expiredCallback(this.#held[count - 2]?.data.data?.error);
      const isStep = (answer) =>
        Math.abs(answer.move.progress - this.#shownProgress) >= SWEEP_STEP &&
        elapsedSince(answer.move.sentAt) < MAX_SWEEP_MS &&
        !isRejected(answer);
      const isOnlySliding = answers.every(({ move }) => move !== null);
      const step = isOnlySliding ? answers.find(isStep) : undefined;
      this.#shownProgress = (step ?? answers.at(-1))?.move?.progress ?? this.#shownProgress;
      return step?.count ?? this.#held.length;
    }

    dispose() {
      this.#held = [];
      this.#scheduler.remove(this);
    }

    /** Ignores a single slow redraw, which is usually the page being busy with something else. */
    typicalCost(cost) {
      const typical = Math.min(cost, this.#lastCost);
      this.#lastCost = cost;
      return typical;
    }
  }

  /**
   * Draws one widget at a time and lets the page paint in between, so updates never pile up.
   * Widgets only slow down when nobody can see them or when the user is busy with something else.
   */
  class DrawScheduler {
    #activity;
    #links;
    #waiting = new Set();
    #timer = null;
    #isDrawing = false;
    #restUntil = 0;
    #nextBackgroundAt = 0;

    constructor(activity, links) {
      this.#activity = activity;
      this.#links = links;
    }

    add(gate) {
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
      this.#waiting.forEach((gate) => this.#locate(gate));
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
      if (this.#isUrgent(a) !== this.#isUrgent(b)) return this.#isUrgent(a) ? -1 : 1;
      const [dueA, dueB] = [this.#dueAt(a), this.#dueAt(b)];
      return dueA === dueB ? a.lastDrawnAt - b.lastDrawnAt : dueA - dueB;
    }

    /** A time in the past means now. The longest overdue goes first, so every widget gets a turn. */
    #dueAt(gate) {
      if (this.#isUrgent(gate)) return gate.lastDrawnAt;
      if (this.#isUnseen(gate)) return this.#nextBackgroundAt;
      if (!this.#activity.isBusy) return gate.lastDrawnAt;
      return Math.min(this.#restUntil, gate.lastDrawnAt + BACKGROUND_INTERVAL_MS);
    }

    #isUrgent(gate) {
      return this.#isInUse(gate) || gate.isAwaited;
    }

    #isInUse(gate) {
      const { widget } = this.#activity;
      return !document.hidden && widget !== null && widget === this.#links.get(gate.port);
    }

    #isUnseen(gate) {
      return document.hidden || (gate.isOffscreen && !this.#isInUse(gate));
    }

    #locate(gate) {
      const widget = this.#links.get(gate.port);
      gate.isOffscreen = widget !== null && !isOnScreen(widget);
    }

    #shouldProbe(gate) {
      const isLinked = this.#links.get(gate.port) !== null;
      const isDue = gate.probesLeft > 0 && elapsedSince(gate.lastProbedAt) > PROBE_INTERVAL_MS;
      return (
        !isLinked && isDue && !this.#isUrgent(gate) && !this.#activity.isBusy && !document.hidden
      );
    }

    async #draw(gate) {
      this.#isDrawing = true;
      if (this.#shouldProbe(gate)) await this.#probe(gate);
      else await this.#redraw(gate);
      this.#isDrawing = false;
      this.#locate(gate);
      this.relocate();
    }

    async #redraw(gate) {
      const startedAt = performance.now();
      gate.lastDrawnAt = startedAt;
      // ChatGPT swaps a picture in just after the redraw, so a step could be over before it shows.
      const settle = () => gate.isSweeping && wait(PICTURE_SWAP_MS);
      const cost = await measureRender(() => gate.flush(), settle);
      if (cost !== null) {
        this.#restUntil = startedAt + gate.typicalCost(cost) / MAX_SHARE_WHILE_USER_IS_BUSY;
      }
      if (this.#isUnseen(gate)) this.#nextBackgroundAt = startedAt + BACKGROUND_INTERVAL_MS;
    }

    /**
     * Redraws one widget while all others stand still, to see which one it is. ChatGPT decodes a
     * picture before showing it, so one from an earlier redraw may still be on its way.
     */
    async #probe(gate) {
      gate.probesLeft -= 1;
      gate.lastProbedAt = performance.now();
      await wait(PICTURE_SETTLE_MS);
      const changedWidgets = await findChangedWidgets(() => this.#redraw(gate));
      if (!this.#activity.isBusy) this.#links.learn(gate.port, changedWidgets);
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
  const links = new WidgetLinks();
  const inputs = new InputRetrier(links);
  const scheduler = new DrawScheduler(activity, links);
  const subscriptions = new PortSubscriptions();

  const createSubscription = (port, listener) => {
    let expired;
    const deliver = (event) => {
      const { data: message } = event;
      if (isSnapshot(message)) expired = expiredCallback(message.data?.error) ?? expired;
      try {
        if (typeof listener === "function") listener.call(port, event);
        else listener.handleEvent(event);
      } finally {
        if (isResponse(message)) {
          // The sandbox reports an expired callback in the response or in a snapshot just before it.
          inputs.settle(port, message.id, expiredCallback(message.error) ?? expired);
          expired = undefined;
        }
      }
    };
    const findMove = (requestId) => inputs.findMove(port, requestId);
    const gate = new MessageGate(port, { deliver, findMove, scheduler });
    return { gate, handler: (event) => gate.push(event) };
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
      if (isTrigger(message)) inputs.recordTrigger(this, message);
      return postMessage.call(this, message, ...rest);
    };
  };

  const watchUser = () => {
    const follow = (widget) => {
      if (activity.record(widget)) scheduler.schedule();
    };
    for (const type of ["pointerdown", "click", "keydown", "input"]) {
      window.addEventListener(type, ({ target }) => follow(widgetAt(target)), PASSIVE_CAPTURE);
    }
    // Only dragging counts. Passing over a widget should not slow the others down.
    const followDrag = ({ target, buttons }) => {
      if (buttons !== 0) follow(widgetAt(target));
    };
    window.addEventListener("pointermove", followDrag, PASSIVE_CAPTURE);
    window.addEventListener("wheel", () => follow(null), PASSIVE_CAPTURE);

    const onUserInput = (type, listener) => {
      const ifTrusted = (event) => event.isTrusted && listener(event);
      window.addEventListener(type, ifTrusted, PASSIVE_CAPTURE);
    };
    onUserInput("pointerdown", (event) => inputs.press(event));
    onUserInput("pointermove", (event) => inputs.move(event));
    onUserInput("click", (event) => inputs.click(event));
    onUserInput("pointerover", () => inputs.stopSending());
    onUserInput("keydown", () => inputs.stopSending());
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
