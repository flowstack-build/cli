import { direction, formatPercent, formatPrice, formatUsd } from './format';
import type { Market } from './hyperliquid';

/** The searchable list of markets. Rows are created once, then only their numbers change. */
export class MarketList {
  private rows = new Map<string, { item: HTMLLIElement; button: HTMLButtonElement; price: HTMLElement; change: HTMLElement; volume: HTMLElement }>();

  constructor(private list: HTMLElement, private onSelect: (coin: string) => void) {}

  show(markets: Market[]) {
    this.rows.clear();
    this.list.replaceChildren(...markets.map(market => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      const [name, price, volume, change] = ['name', 'price', 'volume', 'change'].map(className => {
        const cell = document.createElement('span');
        cell.className = className;
        return cell;
      });
      name.textContent = market.coin;
      button.type = 'button';
      button.append(name, price, volume, change);
      button.onclick = () => this.onSelect(market.coin);
      item.append(button);
      this.rows.set(market.coin, { item, button, price, change, volume });
      this.update(market);
      return item;
    }));
  }

  update(market: Market) {
    const row = this.rows.get(market.coin);
    if (!row) return;
    const change = (market.price / market.previousDayPrice - 1) * 100;
    row.price.textContent = formatPrice(market.price, market.sizeDecimals);
    row.volume.textContent = formatUsd(market.dayVolumeUsd);
    row.change.textContent = formatPercent(change);
    row.change.dataset.direction = direction(change);
  }

  select(coin: string) {
    for (const [name, row] of this.rows) row.button.setAttribute('aria-current', String(name === coin));
  }

  /** Shows only markets whose name contains `text`, and returns how many that is. */
  filter(text: string): number {
    let shown = 0;
    for (const [name, row] of this.rows) {
      row.item.hidden = !name.toLowerCase().includes(text.trim().toLowerCase());
      if (!row.item.hidden) shown++;
    }
    return shown;
  }
}
