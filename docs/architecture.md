# How the code works

The extension is one content script, [`freeze-fix.js`](../extension/freeze-fix.js). It has no build step, so the code you read is the code that runs.

It starts before ChatGPT's own code and wraps `EventTarget.prototype.addEventListener`, which is how the page subscribes to widget updates. ChatGPT calls that method directly on its ports, so wrapping `MessagePort.prototype` has no effect.

```mermaid
flowchart LR
    Sandbox[Widget sandbox] -->|update every 50 ms| Gate[MessageGate]
    Gate -->|all held updates at once| Page[ChatGPT page]
    Page -->|click or slider move| Sandbox
    Scheduler[DrawScheduler] -->|your turn| Gate
    Sandbox -->|expired ID| Retrier[InputRetrier]
    Retrier -->|try again| Page
```

| Part                | Job                                                                                |
| ------------------- | ---------------------------------------------------------------------------------- |
| `MessageGate`       | Holds one widget's messages and delivers them together                             |
| `DrawScheduler`     | Decides which widget draws next, one at a time                                     |
| `WidgetLinks`       | Remembers which widget on the page each port draws                                 |
| `UserActivity`      | Remembers what you used in the last half second: a widget, or the rest of the page |
| `InputRetrier`      | Repeats a `Click` or `SliderDrag` that was rejected because its ID had expired     |
| `PortSubscriptions` | Links the page's listeners to their wrapped versions for removal                   |

## Rules the code keeps

- **Updates can't pile up.** The next redraw starts only after the page has painted the last one, and it takes in everything that arrived meanwhile. The only exception is a sweep, which is short.
- **A fast slider move is drawn as a sweep.** Drawing only its end would look like a jump, or like nothing at all from 0 to 360 degrees. So a widget moves about a quarter of the slider's length per redraw. Chrome merges pointer moves while the page is busy, so the places in between are taken from the merged event and sent to the slider too. A position older than 250 ms is skipped, and a waiting click ends the sweep at once, so a sweep can't become a new backlog.
- **No update is dropped.** Each one holds only what changed, so skipping one would corrupt the widget. Delivering several in one task is enough, because React then draws once.
- **Order never changes.** The sandbox answers each slider move or click right after its update. ChatGPT's slider returns to the sandbox's value when its last move is answered, so an answer that overtook its update would make the slider jump back. An answer waits for the updates before it, and that widget then draws next.
- **Animations run at full speed while you only watch.** Slowing them would make them stutter with nothing gained.
- **When you type, click, scroll or use a widget, the other visible widgets share about 40% of the page's time.** The wait after each redraw depends on how long that redraw took, so light widgets don't slow down.
- **The widget you are using always goes first.** Dragging counts as using it, but just passing over it doesn't. While you drag inside a very heavy widget, the others get about one redraw a second.
- **Widgets you can't see share one redraw a second.** They still get their turn beside a heavy animation, so their updates don't pile up either.
- **A widget is only slowed down for being off-screen once it is known which one it is.** Nothing on the page links a port to its widget. The link comes from the first click or drag, or from a short check: all widgets stand still for about a tenth of a second while one redraws, and the same widget has to change twice. Until then it runs at full speed.
- **A click or slider move runs at most once.** Only those rejected with `Unknown DIL sandbox function` are repeated, and those never ran. Each rejection is matched to its input by request ID, so another failed action cannot repeat it. Only the last position of a slider is repeated, even if you have clicked something else by then. There are at most three tries within two seconds.

Every limit is a named constant at the top of the script.
