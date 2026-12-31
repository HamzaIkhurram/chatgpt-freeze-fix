# ChatGPT Freeze Fix

[![Tests](https://github.com/HamzaIkhurram/chatgpt-freeze-fix/actions/workflows/test.yml/badge.svg)](https://github.com/HamzaIkhurram/chatgpt-freeze-fix/actions/workflows/test.yml)

A small Chrome extension that stops animated ChatGPT widgets from freezing your chat.

It only helps with replies that contain an animated widget. It does not speed up very long chats or slow servers.

**It collects nothing, sends nothing and stores nothing.** It asks for no extra permissions and runs only on `chatgpt.com`. [See how to check that yourself.](PRIVACY.md)

> Unofficial and temporary. Not affiliated with or endorsed by OpenAI.

<img src="docs/assets/how-it-works.png" alt="Diagram. Without the extension, a widget sends an update every 50 ms, 919 updates pile up, the page redraws once for each and clicks get lost. With the extension, updates are held and delivered in one go, so the page redraws once for all of them and clicks work. No update is skipped." width="600">

## Install

1. [Download the ZIP](https://github.com/HamzaIkhurram/chatgpt-freeze-fix/archive/refs/heads/main.zip) and unzip it. Keep the folder, because Chrome loads the extension from there.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the `extension` folder inside the unzipped folder.
4. Reload your ChatGPT tabs.

To uninstall, click **Remove** on the same page and reload ChatGPT.

Needs Chrome 111 or later. Tested in Chrome on macOS.

## The problem

When a ChatGPT reply contains an animated widget, the widget's code runs in a hidden sandbox. About 20 times a second, the sandbox sends the page an update, and the page redraws nearly the whole widget. Dragging a slider sends updates even faster.

A redraw can take about as long as the gap between updates. After one hiccup, old updates pile up and your clicks and scrolling wait behind them. A late click or slider move can also be rejected, because the ID it carries has already expired.

[Read the full analysis](docs/root-cause.md), including a suggested fix for OpenAI.

## What the extension does

| Problem                                                     | Fix                                                                                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Old updates pile up                                         | Applies everything that is waiting in one go, with a single redraw                                                       |
| Sliders lag behind and keep moving after you stop           | Skips the redraws for old positions, so the widget goes straight to the newest one                                       |
| A fast slider move looks like a jump, or like nothing       | Draws a few positions on the way, so you see the widget sweep round. It settles about a tenth of a second later          |
| Heavy widgets get in the way when you type, click or scroll | Widgets you aren't using share 40% of the page's time until you stop. The rest of the time, animations run at full speed |
| Widgets you can't see keep redrawing                        | They take turns, with one redraw a second between them                                                                   |
| Late clicks and slider moves are rejected without a trace   | Tries them again. They never ran, so they can't act twice                                                                |

## Limits

- Each redraw is as heavy as before. A slider in a very heavy widget still trails your pointer by about one redraw, and a fast move shows a few steps, not a fluid motion.
- While you are only watching, a heavy animation can keep the page as busy as it does without the extension. It just can't fall behind.
- It depends on how ChatGPT works internally, so a ChatGPT update can stop it working.
- A repeated click isn't a real one to ChatGPT, so it may refuse actions that need a real click.

## Development

Needs Node.js 22 or later and Google Chrome.

```bash
npm ci
npm test
```

The tests install the extension in a clean Chrome profile and open a [test page](tests/fixtures) that recreates the bug. They check that the page fails without the extension and works with it.

```text
extension/   The extension: a manifest, one script and icons
tests/       Browser and privacy tests
docs/        Root cause analysis
```

[How the code works](docs/architecture.md)
