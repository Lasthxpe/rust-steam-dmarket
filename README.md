# rust-steam-dmarket

The tool is intended for comparing Rust skin prices between the Steam Community Market (SCM) and DMarket as prices change.

The tool is in active development. The end goal is to build a tracker that compares more third-party marketplaces against SCM and gives Rust players an alternative to subscription-based trading dashboards.

## Features

- Shows SCM's best ask and bid, and DMarket's best ask and bid (target). Prices are shown in USD.
- Lets you keep a personal watchlist of skins and optionally add your entry price and the quantity you hold.
- Estimates how much you'd get if you sold your holdings to DMarket targets, starting with the highest bid and checking how many units each bid can fill. The estimate is before fees.
- Highlights skins with an entry price when the best DMarket bid is no more than 25% below the best SCM ask. You can turn on auto-refresh every 10 minutes and browser alerts separately. Alerts work with manual refreshes too.

## How to run it

You'll need Node.js 24 or newer. There are no dependencies to install.

Run this from the project folder:

```sh
npm start
```

Open [http://127.0.0.1:4180](http://127.0.0.1:4180/) in your browser. On Windows, you can also double-click **Start Dashboard.cmd**.

Click **Add skin**, enter the exact name from SCM, then click **Refresh prices**. Use **Edit** on a skin's row to update or remove it.

Keep the dashboard tab and local server open if you use auto-refresh and alerts. Allow browser notifications when prompted. The first completed check sets the baseline for alerts. Large watchlists take longer to refresh because Steam requests are spaced out.

If port 4180 is occupied, set `RUST_DASHBOARD_PORT` to an available port and open the address printed in the console.

## Local data

Your watchlist is stored locally in `~/.rust-skin-dashboard/watchlist.json`. Set `RUST_WATCHLIST_PATH` to use a different file outside the project folder. Run one server per watchlist file.

Price lookups send skin names to Steam and DMarket. Entry prices and quantities stay local. Steam prices returned in another currency are converted to USD using [Frankfurter reference rates](https://frankfurter.dev/). You don't need an account or an API key to use the tool.

## Tests

```sh
npm test
```

Tests use synthetic data and temporary watchlist files.
