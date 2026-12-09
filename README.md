<img src="art/tracker-logo.png" width="80" height="80" alt="">

# rust-steam-dmarket

The tool is intended for comparing Rust skin prices between the Steam Community Market (SCM) and DMarket as prices change.

The tool is in active development. The end goal is to build a tracker that compares more third-party marketplaces against SCM and gives Rust players an alternative to subscription-based trading dashboards.

## Features

- Shows SCM's best ask and bid, and DMarket's best ask and bid (target). Prices are shown in USD.
- Optionally compares Steam and DMarket sales recorded by [SCMM](https://rust.scmm.app). Enable either or both markets under **Settings → Watchlist → Sales volume** and choose 7 or 30 days. Both markets count through the day before yesterday (UTC), allowing an extra day for reporting. Missing daily counts are shown as partial coverage. Hover over a skin name or icon, or focus the name with your keyboard to see its sales volume. Click the name to open Steam. Daily counts are fetched on demand and cached per skin and market. Volume lookups do not use the Steam price request queue.
- Shows the ask spread for each skin. A $10 Steam ask and an $8 DMarket ask give a spread of −20%. Click **Ask spread** to sort the watchlist.
- Lets you keep a personal watchlist of skins and optionally add your entry price and the quantity you hold.
- Lets you load a public Steam Rust inventory, adjust quantities, and add skins individually or in bulk.
- Estimates how much you'd get if you sold your holdings to DMarket targets, starting with the highest bid and checking how many units each bid can fill. The estimate excludes known trade-locked units and is before fees.
- By default, highlights skins when the best DMarket bid is at least 75% of the best SCM ask. Change **Highlight threshold (%)** under **Settings → Watchlist** to use a different percentage. Saving it updates the watchlist right away. **Highlight qualifying skins**, **Highlighted only**, and browser alerts all use the same threshold. Alerts check the full watchlist for new matches when prices refresh.

## How to run it

You'll need Node.js 24 or newer. There are no dependencies to install.

Run this from the project folder:

```sh
npm start
```

Open [http://127.0.0.1:4180](http://127.0.0.1:4180/) in your browser. On Windows, you can also double-click **Start Dashboard.cmd**.

Click **Add skin**, enter the exact name from SCM, then click **Refresh prices**. During a price update, **Stop refresh** pauses the current run. Click **Continue refresh** to finish the remaining Steam, DMarket, and target ladder checks. The server remembers the pause if you reload the page. If auto refresh is on, its next interval starts when the refresh stops. Click **↻** beside **Edit** to refresh one skin. During a full refresh, this moves its pending checks to the front of each market’s queue. Steam still uses your configured request delay. Use **Edit** on a skin's row to update or remove it.

Click a column heading to sort the watchlist. On smaller screens each skin has its own price card. Open **Filters** to change the order or show only qualifying skins. The **Price guide** explains asks, bids, highlights and the instant-sell estimate.

To clear all saved skins, quantities, and entry prices, open **Settings**, click **Reset watchlist**, and confirm. This also stops the current price refresh and clears its cached quotes.

If DMarket can’t refresh a skin’s price, the dashboard keeps any previous quote and marks it as stale. Prices for the skins that refreshed successfully still update.

To add skins from Steam, choose **Import Steam inventory**, enter a SteamID64 or Steam Community profile link, and click **Load inventory**. The inventory must be public. The list is sorted by quantity owned and includes marketable items and items with evidence of a temporary Steam lock. Adjust the quantities you want to track, then use **Add** on a row or **Add all**. The window stays open, and skins already on the watchlist keep their existing quantities and entry prices. The import leaves entry prices blank.

For one-click updates, use **Save account & sync** in the import window. The dashboard saves the public Steam ID with your local watchlist. Click **Refresh inventory** on the main page to add new skins and update matching quantities and trade locks. When a previously synced skin leaves a fully verified inventory, its quantity drops to zero and its entry price stays on the watchlist. Use **Settings → Watchlist → Manage account** to open the import window again, or **Forget account** to disconnect it and keep the current holdings.

If you import only part of a stack, the tool counts the unlocked units first. A lock beside the quantity marks locked units. For a partially locked stack, the number beside the lock shows how many are locked. When Steam shows an unlock time, those units count toward the instant-sell estimate once the time passes. For locks without a known end time or skins added before the tool saved locks, load your own inventory again and click **Update trade locks**. This keeps your held quantities and entry prices.

If Steam can’t confirm a trade lock, the preview still shows the units it could confirm. Load the inventory again later to check the skipped units.

Open **Settings** to turn on **Auto refresh** or browser alerts. The auto-refresh interval defaults to 10 minutes. Enter a different interval and click **Save interval** to change it. Keep the dashboard tab and local server open, and allow browser notifications when prompted. The first completed check sets the baseline for alerts.

The auto-refresh countdown starts when the current refresh finishes, including when you refresh manually. If the full interval has already passed since the last refresh finished when you turn on **Auto refresh**, the tool starts a refresh right away.

The tracker saves your refresh interval, auto-refresh and browser alert switches, Steam request delay, highlight settings, and sort order with your watchlist. You can close the browser and stop the server. When you reopen the tracker, it picks up those settings again. Resetting the watchlist keeps them too. If you switch browsers, allow notifications in the new browser to keep receiving alerts.

If port 4180 is occupied, set `RUST_DASHBOARD_PORT` to an available port and open the address printed in the console.

### Steam request delay

Open **Settings** and go to **Steam requests** to change the delay. The default is 5 seconds and the minimum is 4 seconds. The tool saves the delay with your watchlist and uses it for Steam price and inventory requests, including requests still waiting to be sent. Inventory lookups go ahead of queued price requests and may need extra requests to check trade locks.

If Steam returns HTTP 429, it’s rate limiting your requests. Try a longer delay before your next refresh.

- **4 seconds.** The fastest option, with a higher chance of hitting Steam’s rate limit. Use it if you’re comfortable handling rate limits or track fewer than 50 skins.
- **5 seconds.** The default and what I use. Start here for a balance between refresh speed and the chance of hitting the rate limit.
- **6 seconds.** Try this if you recently got a 429 or track more than 100 skins.
- **More than 6 seconds.** Use a longer delay for testing or if you got a 429 at 6 seconds in the past 24 hours.

## Local data

Your watchlist is stored locally in `~/.rust-skin-dashboard/watchlist.json`. Set `RUST_WATCHLIST_PATH` to use a different file outside the project folder. Run one server per watchlist file.

Price lookups send skin names to Steam and DMarket. Entry prices and quantities stay local. Steam prices returned in another currency are converted to USD using [Frankfurter reference rates](https://frankfurter.dev/). You don't need an account or an API key to use the tool.

The first time you view a skin's icon in the watchlist or inventory preview, the tracker downloads the Steam thumbnail to `cache/skin-icons/` in the project folder. Both views reuse that file, even after a restart or when Steam is offline. Git ignores the downloaded icons.

Inventory lookup sends the supplied profile identifier to Steam. The local watchlist saves the skin names, quantities, and trade-lock details you choose to add or update.

## Tests

```sh
npm test
```

Tests use synthetic data and temporary watchlist files.
