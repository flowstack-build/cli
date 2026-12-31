import { CandlestickSeries, createChart, HistogramSeries, type UTCTimestamp } from 'lightweight-charts';
import { priceDecimals } from './format';
import type { Candle, Market } from './hyperliquid';

const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Candles with volume underneath. Docs: https://tradingview.github.io/lightweight-charts/docs */
export class CandleChart {
  private chart;
  private candles;
  private volume;
  private last?: Candle;

  constructor(container: HTMLElement) {
    this.chart = createChart(container, {
      autoSize: true,
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.22 } },
      localization: { timeFormatter: (time: UTCTimestamp) => `${new Date(time * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC` },
      timeScale: { borderVisible: false, timeVisible: true, rightOffset: 4 },
    });
    this.candles = this.chart.addSeries(CandlestickSeries, { borderVisible: false });
    this.volume = this.chart.addSeries(HistogramSeries, {
      priceScaleId: 'volume', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false,
    });
    this.volume.priceScale().applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
    this.paint();
    // Safari can start this code before the stylesheet is there, and then the colors are empty.
    if (document.readyState !== 'complete') addEventListener('load', () => this.paint());
  }

  private paint() {
    const [up, down, line] = [token('--up'), token('--down'), token('--line')];
    this.chart.applyOptions({
      layout: { background: { color: 'transparent' }, textColor: token('--muted'), fontFamily: token('--font') },
      grid: { vertLines: { color: line }, horzLines: { color: line } },
    });
    this.candles.applyOptions({ upColor: up, wickUpColor: up, downColor: down, wickDownColor: down });
    this.volume.applyOptions({ color: token('--volume') });
  }

  /** Replaces everything on the chart, for a new market or interval. */
  show(candles: Candle[], market: Market) {
    const last = candles.at(-1);
    const precision = priceDecimals(last?.close ?? market.price, market.sizeDecimals);
    this.candles.applyOptions({ priceFormat: { type: 'price', precision, minMove: 10 ** -precision } });
    this.candles.setData(candles.map(candle => ({ ...candle, time: seconds(candle) })));
    this.volume.setData(candles.map(candle => ({ time: seconds(candle), value: candle.volume })));
    this.last = last;
    this.chart.priceScale('right').applyOptions({ autoScale: true });
    this.chart.timeScale().setVisibleLogicalRange({ from: candles.length - 100, to: candles.length + 4 });
  }

  /** Removes everything, so that one market's candles never show under another's name. */
  clear() {
    this.candles.setData([]);
    this.volume.setData([]);
    this.last = undefined;
  }

  /** Updates the newest candle, or adds the next one. Volume only grows, so a smaller one means an older update. */
  update(candle: Candle) {
    if (this.last && (candle.time < this.last.time || (candle.time === this.last.time && candle.volume < this.last.volume))) return;
    this.last = candle;
    this.candles.update({ ...candle, time: seconds(candle) });
    this.volume.update({ time: seconds(candle), value: candle.volume });
  }
}

const seconds = (candle: Candle) => candle.time / 1000 as UTCTimestamp;
