# How the code works

The extension is one content script, [`freeze-fix.js`](../extension/freeze-fix.js). It has no build step, so the code you read is the code that runs.

It starts before ChatGPT's own code and wraps `MessagePort.addEventListener`, which is how the page receives widget updates.

```mermaid
flowchart LR
    Sandbox[Widget sandbox] -->|update every 50 ms| Gate[SnapshotGate]
    Gate -->|newest update only| Page[ChatGPT page]
    Page -->|click| Sandbox
    Sandbox -->|expired button ID| Retrier[ClickRetrier]
    Retrier -->|click again| Page
```

| Part                | Job                                                                 |
| ------------------- | ------------------------------------------------------------------- |
| `SnapshotGate`      | Holds the newest update and decides when to draw it                 |
| `RenderMeasurement` | Times one redraw and checks whether what changed is on the screen   |
| `UserActivity`      | Remembers whether you used the page in the last half second         |
| `ClickRetrier`      | Repeats a widget click that was rejected because its ID had expired |
| `PortSubscriptions` | Links the page's listeners to their wrapped versions for removal    |

## Rules the code keeps

- **Only widget updates are delayed.** Every other message goes straight through.
- **Order never changes.** A held update is delivered before any later message.
- **A click runs at most once.** Only clicks rejected with `Unknown DIL sandbox function` are repeated, and those never ran. There are at most three tries within two seconds.
- **Widgets take at most about 40% of the page's time** when you aren't using them. The wait after each redraw depends on how long that redraw took.

Every limit is a named constant at the top of the script.
