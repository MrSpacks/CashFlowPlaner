/**
 * Разбор PDF-выписки ČSOB («VÝPIS Z ÚČTU»). Чистые функции: строки текста → операции.
 * Строки собираются из позиций текста PDF (см. linesFromItems), колонки разделены 3 пробелами.
 */
import type { BankRow } from "./bankCsv";
import { parseCzAmount } from "./bankCsv";

type Item = { str: string; x: number; y: number; w: number };

/** Текст страницы → строки: элементы с одной высотой в строку, большие промежутки → «   ». */
export function linesFromItems(items: Item[]): string[] {
  const rows = new Map<number, Item[]>();
  for (const it of items) {
    if (!it.str.trim()) continue;
    const k = Math.round(it.y / 2);
    const arr = rows.get(k) ?? [];
    arr.push(it);
    rows.set(k, arr);
  }
  return [...rows.keys()]
    .sort((a, b) => b - a)
    .map((k) => {
      let line = "";
      let end: number | null = null;
      for (const it of rows.get(k)!.sort((a, b) => a.x - b.x)) {
        if (end != null) {
          const gap = it.x - end;
          line += gap > 6 ? "   " : gap > 0.8 ? " " : "";
        }
        line += it.str;
        end = it.x + it.w;
      }
      return line;
    });
}

const MONEY = /^-?\d{1,3}(?:[ \u00a0]\d{3})*,\d{2}$/;
const START = /^(\d{2})\.(\d{2})\.\s{3}(.*)$/;
const FOOTER = /^(Československá obchodní banka|zapsaná v obchodním rejstříku|VÝPIS Z ÚČTU|Prosíme Vás|Pokud při zúčtování|Vklad na tomto účtu|o systému pojištění|uvedený v zápatí|pro měny států)/;

/** Владелец счёта из «Název účtu: …» — переводы самому себе при импорте не отмечаются. */
export function statementHolder(lines: string[]) {
  const m = lines.map((l) => /Název účtu:\s+(.+)$/.exec(l.trim())).find(Boolean);
  return m ? m[1].trim() : "";
}

export function parseCsobStatement(lines: string[]): BankRow[] {
  // Год берём из «Období: 1. 11. 2026 - 30. 11. 2026» (выписка через Новый год — месяцы конца относятся к году конца).
  const per = lines.map((l) => /Období:\s+(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})\s*-\s*(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/.exec(l)).find(Boolean);
  const startMonth = per ? Number(per[2]) : 1;
  const startYear = per ? Number(per[3]) : new Date().getFullYear();
  const endYear = per ? Number(per[6]) : startYear;
  const yearFor = (m: number) => (endYear > startYear && m < startMonth ? endYear : startYear);

  const out: (BankRow & { _type: string; _name: string; _acct: string; _msgs: string[] })[] = [];
  let cur: (typeof out)[number] | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (FOOTER.test(line)) {
      cur = null;
      continue;
    }
    const m = START.exec(line);
    if (m) {
      const segs = m[3].split(/\s{3,}/).map((s) => s.trim());
      const n = segs.length;
      if (n >= 3 && MONEY.test(segs[n - 1]) && MONEY.test(segs[n - 2])) {
        const amount = parseCzAmount(segs[n - 2]);
        const ident = /^\d+$/.test(segs[n - 3]) ? segs[n - 3] : "";
        const head = segs.slice(0, ident ? n - 3 : n - 2);
        const month = Number(m[2]);
        const date = `${yearFor(month)}-${m[2]}-${m[1]}`;
        cur = {
          date,
          amount: amount ?? 0,
          currency: "CZK",
          merchant: "",
          note: "",
          ref: ident ? `csob:${date}:${ident}` : "",
          _type: head[0] ?? "",
          _name: head.slice(1).join(" "),
          _acct: "",
          _msgs: [],
        };
        out.push(cur);
        continue;
      }
    }
    if (!cur) continue;
    const place = /^Místo:\s*(.*)$/.exec(line);
    if (place) {
      const parts = place[1].split(/\s{3,}/);
      cur.merchant = parts[0].trim();
      const inner = parts.slice(1).join(" ");
      const orig = /Částka:\s*([\d.,]+)\s+([A-Z]{3})\s+(\d{2})\.(\d{2})\.(\d{4})/.exec(inner);
      if (orig && orig[2] !== "CZK") cur._msgs.push(`${orig[1]} ${orig[2]}`);
      continue;
    }
    const orig = /^Částka:\s*([\d.,]+)\s+([A-Z]{3})\s+(\d{2})\.(\d{2})\.(\d{4})/.exec(line);
    if (orig) {
      // Реальная дата покупки (а не дата списания) и сумма в валюте покупки.
      cur.date = `${orig[5]}-${orig[4]}-${orig[3]}`;
      if (orig[2] !== "CZK") cur._msgs.push(`${orig[1]} ${orig[2]}`);
      continue;
    }
    const acct = /^(\d[\d-]*\/\d{4})/.exec(line);
    if (acct) {
      cur._acct = acct[1];
      continue;
    }
    if (/^[\d\s]+$/.test(line)) continue; // VS / KS / SS
    cur._msgs.push(line);
  }
  return out.map(({ _type, _name, _acct, _msgs, ...r }) => ({
    ...r,
    merchant: (r.merchant || _name).slice(0, 120),
    note: [_type, ...(_msgs.length ? _msgs : []), !r.merchant && !_name && _acct ? `→ ${_acct}` : ""].filter(Boolean).join(" · ").slice(0, 200),
  }));
}
