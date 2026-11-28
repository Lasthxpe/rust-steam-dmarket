# rust-steam-dmarket

The tool is intended for comparing Rust skin prices between the Steam Community Market (SCM) and DMarket as prices change.

The tool is in active development. The end goal is to build a tracker that compares more third-party marketplaces against SCM and gives Rust players an alternative to subscription-based trading dashboards.

## Features

- Shows SCM's best ask and bid, and DMarket's best ask and bid (target). Prices are shown in USD.
- Lets you keep a personal watchlist of skins and optionally add your entry price and the quantity you hold.
- Lets you load a public Steam Rust inventory, adjust quantities, and add skins individually or in bulk.
- Estimates how much you'd get if you sold your holdings to DMarket targets, starting with the highest bid and checking how many units each bid can fill. The estimate is before fees.
- Highlights skins when the best DMarket bid is at least 75% of the best SCM ask. Use **Highlight qualifying skins** to toggle row styling and **Highlighted only** to show just the skins that meet the rule. Refreshes and browser alerts check the full watchlist. Auto-refresh every 10 minutes and browser alerts have separate controls.

## How to run it

You'll need Node.js 24 or newer. There are no dependencies to install.

Run this from the project folder:

```sh
npm start
```

Open [http://127.0.0.1:4180](http://127.0.0.1:4180/) in your browser. On Windows, you can also double-click **Start Dashboard.cmd**.

Click **Add skin**, enter the exact name from SCM, then click **Refresh prices**. Use **Edit** on a skin's row to update or remove it.

To add skins from Steam, choose **Import Steam inventory**, enter a SteamID64 or Steam Community profile link, and click **Load inventory**. The inventory must be public. The list is sorted by quantity owned and includes marketable items and items with evidence of a temporary Steam lock. Adjust the quantities you want to track, then use **Add** on a row or **Add all**. The window stays open, and skins already on the watchlist keep their existing quantities and entry prices. The import leaves entry prices blank.

Open **Settings** to turn on auto-refresh every 10 minutes or browser alerts. Keep the dashboard tab and local server open, and allow browser notifications when prompted. The first completed check sets the baseline for alerts.

If port 4180 is occupied, set `RUST_DASHBOARD_PORT` to an available port and open the address printed in the console.

### Steam request delay

Open **Settings** and go to **Steam requests** to change the delay. The default is 5 seconds and the minimum is 4 seconds. The tool saves the delay with your watchlist and uses it for Steam price and inventory requests, including requests still waiting to be sent.

If Steam returns HTTP 429, it’s rate limiting your requests. Try a longer delay before your next refresh.

- **4 seconds.** The fastest option, with a higher chance of hitting Steam’s rate limit. Use it if you’re comfortable handling rate limits or track fewer than 50 skins.
- **5 seconds.** The default and what I use. Start here for a balance between refresh speed and the chance of hitting the rate limit.
- **6 seconds.** Try this if you recently got a 429 or track more than 100 skins.
- **More than 6 seconds.** Use a longer delay for testing or if you got a 429 at 6 seconds in the past 24 hours.

## Local data

Your watchlist is stored locally in `~/.rust-skin-dashboard/watchlist.json`. Set `RUST_WATCHLIST_PATH` to use a different file outside the project folder. Run one server per watchlist file.

Price lookups send skin names to Steam and DMarket. Entry prices and quantities stay local. Steam prices returned in another currency are converted to USD using [Frankfurter reference rates](https://frankfurter.dev/). You don't need an account or an API key to use the tool.

Inventory lookup sends the supplied profile identifier to Steam. The local watchlist saves only the new skin names and quantities you choose to add.

## Tests

```sh
npm test
```

Tests use synthetic data and temporary watchlist files.
