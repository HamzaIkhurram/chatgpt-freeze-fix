# Privacy

ChatGPT Freeze Fix does not collect, send, store or sell any data. There is no account, analytics or server.

| Question                           | Answer                                       |
| ---------------------------------- | -------------------------------------------- |
| Does it send data anywhere?        | No. It makes no network requests             |
| Does it store anything?            | No. No cookies, local storage or databases   |
| Which sites does it run on?        | Only `chatgpt.com`                           |
| Which permissions does it ask for? | None beyond running on `chatgpt.com`         |
| Does it load code from elsewhere?  | No. Everything it runs is in this repository |
| Does it update itself?             | No. It changes only if you replace the files |

## What it can access

To do its job, the extension runs inside the ChatGPT page. Any script in that position could technically read the page, so here is exactly what this one uses:

- **Widget messages.** It delays updates from a widget to the page. It looks at the labels and ID numbers that identify a message and at error text, not at the content of your chat.
- **Clicks, key presses, pointer movement and scrolling.** It notes when they happen so widgets can respond quickly, and repeats a click or slider move inside a widget if ChatGPT rejected it. It does not read which keys you press or what you type.
- **Widget changes.** It notes which widget changed and whether it is on the screen, not what it says.

All of this stays in memory and is gone when you close or reload the tab.

Chrome may describe this as being able to "read and change your data on chatgpt.com". It shows that wording for any extension that runs on a site.

## Check it yourself

- Read the whole extension: [`freeze-fix.js`](extension/freeze-fix.js) and [`manifest.json`](extension/manifest.json). The code is not minified.
- Read the [privacy tests](tests/privacy.test.js). They fail if the script mentions network, storage, clipboard or page-text features, or if the manifest asks for a permission. They run on every change.
- Open Chrome's developer tools on ChatGPT and search the **Network** tab. No request comes from `freeze-fix.js`.
