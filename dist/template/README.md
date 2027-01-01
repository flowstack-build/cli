# flowstack-starter

A trading app with live Hyperliquid prices, candles and orders. Push it to GitHub and
[Flowstack](https://flowstack.build) puts it online.

## Run it

You need [Node.js](https://nodejs.org) 22.12 or newer.

```sh
npm install
npm run dev
```

Open http://localhost:5173.

## Put it online

Do this once, when the app is ready to show: the first push makes it public. Skip it if the
app is on GitHub already, as after `flowstack init --github`.

With the [GitHub CLI](https://cli.github.com) signed in:

```sh
git add .
git commit -m "First version"
gh repo create flowstack-starter --private --source . --push
```

One to three minutes later, the app is at https://flowstack-starter.flowstack.build. The
app's address is the repository's name. The first repository to deploy a name keeps
it, so if yours is taken the deploy fails: run `gh repo rename <new name>`, then push
another commit. Progress is in the repository's Actions tab.

After that, every push to `master` updates the app, and every other branch gets
its own preview address until you delete the branch.

## Change it

Open this folder in Claude Code or Cursor and say what you want, for example
"add an order book next to the chart". `AGENTS.md` tells the agent how the app
works and what Flowstack can and cannot do yet.

## Use an API key

If a server route in `api/` needs a key, for example from a data provider, write it into a
file called `.env` in this folder, as `DATA_API_KEY=...`. Git ignores this file, and
`npm run dev` reads it. Once the app is on GitHub, store the whole file there. Run this in the
app's folder:

```sh
gh secret set FLOWSTACK_VALUES < .env
```

Then ask your agent to use `DATA_API_KEY` in a route. The next deploy gives it to the app, and
`.github/workflows/flowstack.yml` needs no change. The command replaces the whole list, so
keep `.env` complete.

- Only `api/` routes can read the key. Never put one in the page's code, which is public.
- Anyone can call an `api/` route, so anyone can use up a paid key through it. Set a
  spending limit at the provider.
- Never store exchange keys this way, neither yours nor a trader's.

## Trading

The app has an order ticket for Hyperliquid. A trader connects a wallet and approves a key that
the page has made: it can trade for 30 days, but not withdraw, and stays in their browser.

On localhost, trading is always practice with made-up money, and a bar on top says so. At the
app's flowstack.build address, orders are always real. Practice does not prove that an order
works at Hyperliquid, so try a change on a branch's preview too, with a small amount.
