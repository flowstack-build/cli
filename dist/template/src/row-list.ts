export interface Row {
  key: string;
  title: string;
  detail: string;
  /** Colors the row through `data-tone`. */
  tone?: string;
  actions: { label: string; run: () => void; disabled?: boolean }[];
}

/** A list with buttons whose text can change many times a second. It keeps its elements, so a click never misses. */
export class RowList {
  private items = new Map<string, HTMLLIElement>();

  constructor(private list: HTMLElement) {}

  show(rows: Row[]) {
    const shown = rows.map(row => {
      const item = this.items.get(row.key) ?? this.create();
      const [title, detail, ...buttons] = item.children as unknown as HTMLElement[];
      title!.textContent = row.title;
      detail!.textContent = row.detail;
      item.dataset.tone = row.tone ?? '';
      buttons.forEach((element, i) => {
        const button = element as HTMLButtonElement;
        const action = row.actions[i];
        button.hidden = !action;
        if (!action) return;
        button.textContent = action.label;
        button.setAttribute('aria-label', `${action.label}: ${row.title}`);
        button.disabled = action.disabled ?? false;
        button.onclick = action.run;
      });
      return item;
    });
    for (const item of this.items.values()) if (!shown.includes(item)) item.remove();
    this.items = new Map(rows.map((row, i) => [row.key, shown[i]!]));
    // Moving an element drops its focus and a press that has not been released, so rows in the right place stay there.
    shown.forEach((item, i) => { if (item !== this.list.children[i]) this.list.insertBefore(item, this.list.children[i] ?? null); });
  }

  private create() {
    const item = document.createElement('li');
    const [title, detail] = [document.createElement('strong'), document.createElement('span')];
    const buttons = [0, 1].map(() => Object.assign(document.createElement('button'), { type: 'button' }));
    item.append(title, detail, ...buttons);
    return item;
  }
}
