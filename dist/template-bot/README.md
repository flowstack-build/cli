# flowstack-starter

A bot that trades with play money at real prices of Kraken. It never places an order.

- **Try it on your computer** with [Node.js](https://nodejs.org) 22.12 or newer: run `npm install`, then `npm run dev`. Open http://localhost:3000 and press "Run the bot once".
- **Change what it trades and when** in `strategy.js`, or tell your coding agent what you want. The rule in there is only an example, and it loses money: at a fee of 0.8 % for each order, a trade wins only if the price rises by more than 1.7 %. Set `FEE` to what your own exchange takes.
- **Put it online** with the [GitHub CLI](https://cli.github.com). The page is then public, and the bot runs every minute without your computer:

```sh
git add .
git commit -m "First version"
gh repo create flowstack-starter --private --source . --push
```

One to three minutes later, it is at https://flowstack-starter.flowstack.build, and every push to `master` updates it. [Flowstack](https://flowstack.build) keeps its trades.
For messages to Discord or Telegram, and everything else, see `AGENTS.md`.
