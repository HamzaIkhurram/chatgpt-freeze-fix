# How the code works

The extension is one content script, [`freeze-fix.js`](../extension/freeze-fix.js). It has no build step, so the code you read is the code that runs.

It starts before ChatGPT's own code and wraps `EventTarget.prototype.addEventListener`, which is how the page subscribes to widget updates. ChatGPT calls that method directly on its ports, so wrapping `MessagePort.prototype` has no effect.

```mermaid
flowchart LR
    Sandbox[Widget sandbox] -->|update every 50 ms| Gate[SnapshotGate]
    Gate -->|all held updates at once| Page[ChatGPT page]
    Page -->|click| Sandbox
    Scheduler[DrawScheduler] -->|your turn| Gate
    Sandbox -->|expired button ID| Retrier[ClickRetrier]
    Retrier -->|click again| Page
```

| Part                | Job                                                                  |
| ------------------- | -------------------------------------------------------------------- |
| `SnapshotGate`      | Holds one widget's updates and delivers them together                |
| `DrawScheduler`     | Decides which widget draws next, one at a time                       |
| `RenderMeasurement` | Times one redraw and notes what changed                              |
| `Footprint`         | Remembers where a widget draws, to tell if it is on screen or in use |
| `UserActivity`      | Remembers which widget you used in the last half second              |
| `ClickRetrier`      | Repeats a widget click that was rejected because its ID had expired  |
| `PortSubscriptions` | Links the page's listeners to their wrapped versions for removal     |

## Rules the code keeps

- **Only widget updates are delayed.** Every other message goes straight through.
- **No update is dropped.** Each one holds only what changed, so skipping one would corrupt the widget. Delivering several in one task is enough, because React then draws once.
- **Order never changes.** Held updates are delivered before any later message.
- **A click runs at most once.** Only clicks rejected with `Unknown DIL sandbox function` are repeated, and those never ran. Each rejection is matched to its click by request ID, so another failed action cannot repeat it. There are at most three tries within two seconds.
- **All widgets together take about 40% of the page's time** when you aren't using them. The wait after each redraw depends on how long that redraw took. Typing or clicking elsewhere on the page doesn't speed them up.
- **A widget you are using draws at full speed.** The others then share one redraw a second.

Every limit is a named constant at the top of the script.
