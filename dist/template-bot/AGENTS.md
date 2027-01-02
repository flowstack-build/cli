# flowstack-starter

A paper bot that runs on Flowstack: it trades with play money at Kraken's real prices, also while nobody has the page open.
This file is for the coding agent working on it. The user may never have run a server, so explain in plain words what you did.

## How it works

Flowstack calls `/api/run` once a minute. A run loads the candles that ended since the last one, asks the rule about each
of them in order, and saves trades, play money and the last candle in SQLite. Soon after the run, the server ends until the next minute.
Everything that is only in memory is then gone. Every `time` in the code and the database is the end of a candle.

| File | What | Change it for |
| --- | --- | --- |
| `strategy.js` | The rule, the markets, the length of a candle, the play money, fee and slippage | **Almost every wish of the user** |
| `strategy.test.js` | What the rule does with some prices | Every change of the rule |
| `bot.js` | One run, and the numbers for the page | Other kinds of trades, such as half of the money or short |
| `bot.test.js` | Checks each candle, fee and transaction | Only together with `bot.js` or `kraken.js`: [what has to stay true](#other-kinds-of-trades-or-other-prices) |
| `kraken.js` | Loads the candles | Another exchange |
| `alerts.js` | Messages to Discord or Telegram | Other texts |
| `database.js` | The tables | New data to keep |
| `local.js` | Lets the bot on this computer take the values for alerts only from `.env` | New values: add their names |
| `server.js` | The addresses `/api/run`, `/api/run-once` and `/api/state` | Rarely |
| `package.json` | `flowstack.cli` is the version of the Flowstack CLI whose starter this bot has. No field: the bot is from 0.6.1 or older | An update begins there and writes in the new one |
| `public/index.html` | The page, without a build | What the user wants to see |
| `vercel.json` | How often the bot runs, at most once a minute, in UTC | Rarely |

## Change the rule

`decide(candles, position, market)` returns `'buy'`, `'sell'` or nothing. For a stop, compare the newest `close` with `position.price`. Change `RULE` with it,
which the page shows, and set `IS_EXAMPLE` to `false`. `strategy.test.js` then fails: write there what the new rule does with these prices.

- **Use only the arguments,** no clock, no `fetch` and no random number. Otherwise the bot decides differently when it has to catch up.
- For a rule on hours or days, make the candles longer with `MINUTES`, not `CANDLES` larger: Kraken keeps 720, and what the rule needs is missing for catching up.
- Keep the list of markets below ten, because a run has 30 seconds. Never set `FEE` or `SLIPPAGE` to 0 to make the result look better.
- **Ask the user where they trade, and set `FEE` to what that exchange takes of a market order,** such as `0.001` for 0.1 %. A trade wins only if the price rises by more than
  `FEE` and `SLIPPAGE` twice: 1.7 % with the values of Kraken. Tell the user before you build a rule with a smaller target, because it loses every time.

A bot that has run already keeps its trades and its play money. What a change does to it:

- **`START_BALANCE`:** counts only for markets that the bot has not looked at yet. The others go on with what they have.
- **`MINUTES`:** the bot goes on with the first candle of the new length that ends after the last one that it looked at.
- **`FEE`, `SLIPPAGE`:** count from the next order on.
- **A market:** a new one, such as `XRP/USD`, starts with `START_BALANCE`. A removed one leaves the page with its trades and result, and goes on if it comes back.
- **To start again from nothing,** give the file in `database.js` another name. Tell the user first: the page then no longer shows the old trades.

## Other kinds of trades, or other prices

`bot.test.js` passes with every rule in `strategy.js`, so never change it for a rule. A bot that goes short, uses a part of the money, or takes something else than Kraken's candles needs
changes in `bot.js` or `kraken.js`. Then change the test with them, in the same commit, and tell the user what you changed in it.

- **Keep for every bot:** each candle or price counts once, also if two runs come at once. A run that fails saves nothing, and the next one makes up for it. Time that is lost for
  good is in `missed`. Every order pays `FEE` and `SLIPPAGE`, and the play money is what the saved trades add up to.
- **Only for this example:** the answer that `fetch` gives in the test, which is Kraken's, with 720 candles. And in `saved()`, that a buy takes all of the money and a sell ends the
  position. Write there how your bot has to count, worked out on its own and not copied from `bot.js`.

## Never break this

- **A candle trades once, and trades, play money and the last candle are saved together.** Keep all of that in the one `db.transaction()` in `bot.js`,
  read the last candle inside it, and never `await` in it. Two runs can come at the same time, and a run can break off anywhere.
- **Never make up a price.** If Kraken does not answer, the run fails, the page says so, and the next run catches up. No default, no last price, no sample data.
- **After HTTP 429, let the run fail too,** and never ask again in the same minute. Exchanges count per minute, and the next run starts with a new one: https://flowstack.build/docs/api-routes.md
- **Do the whole work before the answer** of `/api/run`, and in less than 30 seconds. No `setInterval` for the bot: the server does not stay on.
- Keep the check of `CRON_SECRET`. Flowstack sets the value and sends it. The answer to others never says more than "Unauthorized".
- Keep "play money" on the page and in the alerts, and what the bot missed. Put text on the page only with `textContent`.

## Try it on this computer

```sh
npm install
npm test
npm run dev
```

`npm install` can warn that `prebuild-install` is no longer maintained. It is a part of `better-sqlite3`: ignore that.

Open http://localhost:3000 and press "Run the bot once". The first run goes through the last hours of real candles, so the page shows at once what the rule
would have done. To see that again after a change, stop the server, delete `data.db`, and start it again.

## Put it online

The first push makes the page public and starts the bot. Ask the user before it.

```sh
git add .
git commit -m "First version"
gh repo create flowstack-starter --private --source . --push
```

It is then at https://flowstack-starter.flowstack.build, and starts with the first candle after its first run. Every push to `master` updates it, and keeps
its trades. Follow a deploy with the Flowstack MCP server's `deploy_status` with `wait`. A Flowstack account can have 3 live apps with a server like this one.

**Try a change on a branch:** its preview has a database of its own, trades nothing by itself, sends no alerts, and has the button, for everyone with the address. To see that the job
itself works there, ask the user first, and then call the Flowstack MCP server's `run_job` with `/api/run`.

## Messages to the user

**Once the bot is online, offer both by yourself.** Only the live app sends them.

### For each trade

1. Ask the user to write the values into a file `.env` in this folder, and never into the chat:
   - **Discord:** `DISCORD_WEBHOOK_URL=...`, the address of a webhook. It is in the settings of a channel, under Integrations, then Webhooks.
   - **Telegram:** `TELEGRAM_BOT_TOKEN=...` and `TELEGRAM_CHAT_ID=...`. The user writes `/newbot` to `@BotFather`, which gives the token, then any message to the new bot,
     and opens `https://api.telegram.org/bot<token>/getUpdates` in the browser. The number behind `"chat":{"id":` is the second value.
2. `npm run test-alert` sends one message.
3. Ask the user to store the file on GitHub with `gh secret set FLOWSTACK_VALUES < .env`. It replaces the whole list, so keep `.env` complete. Then push, or run the latest deploy again with `gh run rerun <id>`. An older one gets today's values too, but puts its old code live.

They come for trades from then on. If one fails, the next run tries it again. In rare cases it can come twice, with the same number.

### When the bot breaks

Flowstack itself can write to Discord, Slack or Telegram when the job has failed 3 times in a row, so after about 3 minutes, and once more when it works again. That needs no code,
only one more line in `.env`, which the user writes there. Then go on with step 3 above:

- **Discord or Slack:** `FLOWSTACK_JOB_ALERTS=...`, the address of a webhook. On Discord, it can be the same as for the trades.
- **Telegram:** `FLOWSTACK_JOB_ALERTS=https://api.telegram.org/bot<token>/sendMessage?chat_id=<number>`, with the two values from above.

The log of the deploy then says who gets a message. `npm run test-alert` does not try this one. There are at most 10 in 24 hours, so no message does not prove that all is well.
If a deploy fails, the bot goes on with the old version, and this sends nothing: wait for each deploy, and tell the user how it ended.

## When something is wrong

- **Read the app's log first:** `app_logs` of the Flowstack MCP server. It counts every run of the job by its HTTP status, and has the reason of each that failed.
- **To go back fast,** run the deploy of the version that worked again. The user can do it at https://app.flowstack.build, under "Put an earlier version live again", or you
  with `gh run list --event push --branch master` and `gh run rerun <id>`, for 30 days after its push. It takes one to three minutes, and uses the values of today. Cancel a deploy that is still running first.
- **Then undo the mistake, or the next push brings it back:** `git revert --no-edit <commit>`, and push. Never use `git reset` or a force push.
- Both ways leave the trades as they are, so the old code has to get along with `data.db` as it is now.
- **To stop the bot,** remove `crons` from `vercel.json`, so that `{}` is left, and push. The page then says that the bot is off. "Take offline" at https://app.flowstack.build also deletes its trades for good.
- There are no backups of `data.db`: https://flowstack.build/docs/own-server.md says how to keep a copy.

## What Flowstack cannot do

- **Place real orders from this bot.** Say so plainly. Never ask for a key of an exchange or a wallet, and store none: not in the code, not in `.env`, not on GitHub.
- Act within a second. The bot looks once a minute, and a run can be late. A trade that the page calls "noticed late" has a price that nobody could have got any more.
- Show what real trading would earn. This is a test of a rule: no order book, no market that moves because of the order.
