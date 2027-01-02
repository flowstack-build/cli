import { CandleChart } from './chart';
import { direction, formatPercent, formatPrice, formatUsd } from './format';
import {
  fetchCandles, fetchMarkets, INTERVALS, readCandle, readPrice, readStats,
  type Candle, type Interval, type RawCandle, type RawStats,
} from './hyperliquid';
import { MarketList } from './market-list';
import { beat } from './pause';
import { scrollByCode } from './steady-clicks';
import { HyperliquidStream, type StreamStatus } from './stream';
import { TradePanel } from './trade-panel';
import { account, prices } from './trading';

const CANDLES_SHOWN = 500;
const APP_NAME = document.title;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

const { markets } = prices;
let coin = '';
let interval: Interval = '5m';
let stopMarketStream = () => {};
let marketsRequest = new AbortController();
let candleRequest = new AbortController();
let volatilityRequest = new AbortController();

const chart = new CandleChart($('chart'));
/** Whether the trader went from the order ticket to the list, and so wants to get back there. */
let isFromTicket = false;
const list = new MarketList($('market-list'), next => {
  selectMarket(next);
  // At once: a smooth scroll would pass the trading buttons under a finger that taps twice.
  if (isFromTicket) {
    scrollByCode(() => $('trade').scrollIntoView());
    holdTicket();
  } else scrollByCode(() => window.scrollTo(0, 0));
  isFromTicket = false;
});
$('other-coin').onclick = () => { isFromTicket = true; };
$('all-markets').onclick = () => { isFromTicket = false; };
$('to-ticket').onclick = holdTicket;

/** The second tap of a finger must not press a trading button that has just come under it. */
function holdTicket() {
  $('trade').inert = true;
  setTimeout(() => { $('trade').inert = false; }, 1_000);
}

const trade = new TradePanel();

/** Shows a loading, empty or error message in place. Pass `retry` to add a button, or no text to clear it. */
function setMessage(id: string, text = '', retry?: () => void) {
  const element = $(id);
  element.hidden = !text;
  element.replaceChildren(text);
  if (!retry) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Retry';
  button.onclick = retry;
  element.append(button);
}

function showStatus(status: StreamStatus) {
  const wasDown = document.body.dataset.stream === 'reconnecting';
  document.body.dataset.stream = status;
  $('status').textContent = {
    connecting: 'Connecting',
    live: 'Live',
    reconnecting: 'Disconnected, prices are paused',
  }[status];
  // Anything that happened while disconnected was missed. Load it again, and show "-" until it is there.
  if (status === 'live' && wasDown) {
    for (const market of markets.values()) list.update(Object.assign(market, { price: NaN }));
    if (coin) selectMarket(coin);
    void loadMarkets();
  } else showQuote();
}

function showTitle() {
  if (!coin) return;
  const market = markets.get(coin);
  const paused = document.body.dataset.stream === 'reconnecting';
  document.title = `${paused ? 'Paused' : market ? formatPrice(market.price, market.sizeDecimals) : '-'} ${coin} | ${APP_NAME}`;
}

function showQuote() {
  const market = markets.get(coin);
  trade.showMarket(market);
  if (!market) {
    for (const id of ['price', 'volume', 'open-interest', 'funding']) $(id).textContent = '-';
    $('change').textContent = '';
    return showTitle();
  }
  const change = (market.price / market.previousDayPrice - 1) * 100;
  $('price').textContent = formatPrice(market.price, market.sizeDecimals);
  $('change').textContent = `${formatPercent(change)} 24h`;
  $('change').dataset.direction = direction(change);
  $('volume').textContent = formatUsd(market.dayVolumeUsd);
  $('open-interest').textContent = formatUsd(market.openInterest * market.price);
  $('funding').textContent = formatPercent(market.hourlyFunding * 100, 4);
  showTitle();
}

/** Loads every market. After that it refreshes their numbers, and changes the list only for new and delisted markets. */
async function loadMarkets() {
  marketsRequest.abort();
  const { signal } = marketsRequest = new AbortController();
  if (!markets.size) for (const id of ['markets-message', 'chart-message']) setMessage(id, 'Loading markets');
  try {
    const loaded = await fetchMarkets(signal);
    if (signal.aborted) return;
    if (!loaded.length) throw new Error('Hyperliquid returned no markets.');
    setMessage('markets-message');
    const wasListed = markets.has(coin);
    const names = new Set(loaded.map(market => market.coin));
    const isSameList = names.size === markets.size && loaded.every(market => markets.has(market.coin));
    // Hyperliquid keeps sending the last price of a delisted market, which would look live.
    for (const name of markets.keys()) if (!names.has(name)) markets.delete(name);
    for (const market of loaded) markets.set(market.coin, Object.assign(markets.get(market.coin) ?? market, market));
    if (isSameList) loaded.forEach(market => list.update(market));
    else {
      list.show(loaded);
      list.select(coin);
      filterMarkets();
    }
    if (!coin) selectMarket(loaded[0].coin);
    else if (markets.has(coin) !== wasListed) selectMarket(coin);
    else showQuote();
  } catch (error) {
    if (signal.aborted) return;
    if (markets.size) return setMessage('markets-message', `24h numbers did not update. ${messageOf(error)}`, loadMarkets);
    // On a phone the market list is below the first screen, so the reason and Retry go where the chart would be.
    setMessage('markets-message', 'Markets did not load.');
    setMessage('chart-message', `Markets did not load. ${messageOf(error)}`, loadMarkets);
  }
}

function filterMarkets() {
  const text = $<HTMLInputElement>('search').value;
  setMessage('search-message', list.filter(text) ? '' : `No market matches "${text}".`);
}

function selectMarket(next: string) {
  coin = next;
  $('coin').textContent = `${coin}-USD perpetual`;
  list.select(coin);
  showQuote();
  $('range').textContent = $('hourly-move').textContent = '-';
  chart.clear();
  void loadChart();
  void loadVolatility();
}

/** Loads candle history and follows the market live. Called again for every market or interval change. */
async function loadChart() {
  stopMarketStream();
  candleRequest.abort();
  const { signal } = candleRequest = new AbortController();
  if (!coin) return;
  const market = markets.get(coin);
  if (!market) return setMessage('chart-message', `Hyperliquid does not list ${coin} any more.`);

  // Candles that arrive before the history does are held back, then applied on top of it.
  let early: Candle[] | undefined = [];
  const stopCandles = stream.subscribe<RawCandle>({ type: 'candle', coin, interval }, raw => {
    const candle = readCandle(raw);
    if (early) return void early.push(candle);
    chart.update(candle);
    setMessage('chart-message');
  });
  const stopStats = stream.subscribe<{ ctx: RawStats }>({ type: 'activeAssetCtx', coin }, ({ ctx }) => {
    Object.assign(market, readStats(ctx));
    list.update(market);
    showQuote();
  });
  stopMarketStream = () => { stopCandles(); stopStats(); };

  setMessage('chart-message', 'Loading candles');
  try {
    const candles = await fetchCandles(coin, interval, Date.now() - CANDLES_SHOWN * INTERVALS[interval], signal);
    if (signal.aborted) return;
    chart.show(candles, market);
    early.forEach(candle => chart.update(candle));
    setMessage('chart-message', candles.length || early.length ? '' : `No ${interval} candles for ${coin} yet.`);
    early = undefined;
  } catch (error) {
    if (signal.aborted) return;
    stopCandles();
    chart.clear();
    setMessage('chart-message', `Candles did not load. ${messageOf(error)}`, loadChart);
  }
}

/** The one panel that goes through this app's own server code, in api/volatility/[coin].ts. */
async function loadVolatility() {
  volatilityRequest.abort();
  const { signal } = volatilityRequest = new AbortController();
  setMessage('volatility-message');
  if (!markets.has(coin)) return;
  try {
    const response = await fetch(`/api/volatility/${encodeURIComponent(coin)}`, { signal }).catch(() => {
      throw new Error('Could not reach the app\'s server.');
    });
    const body = await response.json().catch(() => ({ error: `The API route did not return JSON (HTTP ${response.status}).` }));
    if (signal.aborted) return;
    if (!response.ok || body.error) throw new Error(body.error);
    $('range').textContent = formatPercent(body.rangePct).replace('+', '');
    $('hourly-move').textContent = formatPercent(body.averageHourlyMovePct).replace('+', '');
  } catch (error) {
    if (!signal.aborted) setMessage('volatility-message', `24h range did not load. ${messageOf(error)}`, loadVolatility);
  }
}

for (const name of Object.keys(INTERVALS) as Interval[]) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = name;
  button.setAttribute('aria-pressed', String(name === interval));
  button.onclick = () => {
    interval = name;
    for (const other of $('intervals').children) other.setAttribute('aria-pressed', String(other === button));
    void loadChart();
  };
  $('intervals').append(button);
}
$('search').oninput = () => { if (markets.size) filterMarkets(); };

const stream = new HyperliquidStream(showStatus);
prices.isLive = () => stream.isLive();
// Every market's price, but only every 10 seconds or so. The selected market updates faster, in loadChart().
stream.subscribe<{ mids: Record<string, string> }>({ type: 'allMids' }, ({ mids }) => {
  for (const market of markets.values()) {
    if (market.coin === coin || !(market.coin in mids)) continue;
    market.price = readPrice(mids[market.coin]);
    list.update(market);
  }
});
// A browser can stop the timers of a hidden tab for a minute. Prices still come every second and show that nothing sleeps.
stream.subscribe({ type: 'activeAssetCtx', coin: 'BTC' }, () => { account.checkAwake(); beat(); });
void loadMarkets();

/** Loads again every `period`. A hidden tab skips it, and catches up as soon as it is shown. */
function refreshEvery(period: number, load: () => Promise<void>) {
  let last = Date.now();
  setInterval(() => {
    if (document.hidden || Math.abs(Date.now() - last) < period) return;
    last = Date.now();
    void load();
  }, 1_000);
}
// The stream does not carry 24h numbers for the whole list.
refreshEvery(60_000, loadMarkets);
refreshEvery(5 * 60_000, loadVolatility);
