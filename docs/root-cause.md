# Root cause: animated ChatGPT widgets freeze the tab and drop clicks

**Summary:** A reply with one continuously animating widget can make the whole chat unresponsive. The page falls behind the widget sandbox's updates and does not catch up, and clicks on widget controls are silently lost.

**Environment:** ChatGPT web, Chrome 159, macOS 15, M2 with 16 GB. Seen on 30 December 2026. React DevTools was installed; muting its hook did not reduce CPU use.

## Steps to reproduce

1. Open a long reply that contains a timer-driven widget (mine had a rotating point with Pause and Reset buttons).
2. Leave the animation running for a few minutes. Any main-thread stall of a few seconds makes it happen sooner.
3. Click Pause, scroll, or type.

**Expected:** Pause works and the chat stays responsive.
**Actual:** Clicks have no effect and the tab can hang completely. Hung tabs also refused to reload or close for a while.

## Cause 1: no backpressure between sandbox and page

- The sandbox posts a `snapshot` event over a `MessagePort` about every 50 ms. It holds a list of edits to the widget, not a complete copy.
- Each one re-renders 1,328 components, about 95% of the widget's fibers, although about 6 of 55 attached values change.
- Main-thread cost is close to the 50 ms interval (roughly 70-110% of one core), so any stall leaves a queue that drains slowly or not at all.
- Typical timer delay was 27 ms while animating and 2-3 ms while paused. In one hang, 919 snapshots were waiting and the tab was using 2.2 GB.
- Snapshots keep arriving at 20 per second when the widget is paused, off-screen, or after switching to a new chat.

## Cause 2: callback IDs expire between snapshots

- Every snapshot issues new callback IDs and old ones expire shortly after.
- If the rendered snapshot is slightly stale, the click's `trigger` command is rejected with `Unknown DIL sandbox function 45592.` The error is not shown to the user or retried.

## Suggested fix

1. Apply all waiting snapshots before rendering once, and have the sandbox wait for an acknowledgement before sending the next. Snapshots are edits, so none can be skipped.
2. Keep callback IDs stable across snapshots, for example by node path and event name.
3. Update only the nodes whose values changed.
4. Suspend timers when the widget is off-screen, in a hidden tab, or in a chat that is no longer open.
5. Regression test: stall the main thread for 3 seconds, click Pause, and assert that it takes effect within 1 second.

**Quick way to size it:** count `Unknown DIL sandbox function` responses. Each one is a user action that failed.

## Evidence that this is the cause

Coalescing snapshots in the page while the tab was hung discarded the 919 waiting snapshots and brought typical timer delay to about 1 ms without a reload. With coalescing plus a retry on the callback error, 8 of 8 clicks on Pause/Play took effect.
