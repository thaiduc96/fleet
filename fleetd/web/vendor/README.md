# Vendored: xterm.js

The dashboard's live terminal (Terminal tab) uses [xterm.js](https://github.com/xtermjs/xterm.js),
copied here unchanged from the npm packages below, so fleetd serves it itself: no Node, no CDN,
and the iPhone app needs nothing but the tailnet.

| File | Package | npm tarball SHA-256 |
|---|---|---|
| `xterm.js`, `xterm.css` | `@xterm/xterm@5.5.0` (`lib/`, `css/`) | `bd954fa721872170188cc5d7e83e88db3c83c9a18a4e8d24c2783d26491f59d2` |
| `addon-fit.js` | `@xterm/addon-fit@0.10.0` (`lib/`) | `917ac44972453d5eed52edc1e50260c76398ce48cf2290c2e60671102bba0b33` |
| `addon-unicode11.js` | `@xterm/addon-unicode11@0.8.0` (`lib/`) | `0202c50aaa686eceb13301875788f6465d35bd0d3304bf26a913a0278e434d0f` |

MIT licensed: `LICENSE-xterm` (xterm.js), `LICENSE-xterm-addons` (both addons).
`../src/xterm.d.ts` declares the part of their API that `../src/app.ts` uses.

To update: run `npm pack @xterm/xterm@<version> @xterm/addon-fit@<version> @xterm/addon-unicode11@<version>`
in an empty folder, copy the same files over, update this table, then check the Terminal tab
on a Mac and on an iPhone.
