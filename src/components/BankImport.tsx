"use client";

import { useMemo, useState, useTransition } from "react";
import { importSpendings, parseStatementPdf } from "@/app/actions";
import { guessCategory, merchantKey, parseBankCsv, rowHash, type BankRow } from "@/lib/bankCsv";
import { CATEGORIES, CATEGORY_ICON, type Category } from "@/lib/categories";

type Labels = {
  pick: string;
  parsed: string; // "{n} операций, списаний {m}"
  none: string;
  showIncome: string;
  import: string; // "Импортировать {n}"
  done: string; // "Добавлено {a}, уже были {s}"
  again: string;
  all: string;
  remember: string;
};

type Item = BankRow & { category: Category; on: boolean; auto: Category; key: string };

/** Загрузка выписки: файл читается в телефоне (UTF-8 или windows-1250), список с категориями, импорт одной кнопкой. */
export default function BankImport({
  rules,
  labels,
  cats,
  locale,
}: {
  rules: Record<string, string>;
  labels: Labels;
  cats: Record<Category, string>;
  locale: string;
}) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [incomeToo, setIncomeToo] = useState(false);
  const [result, setResult] = useState<{ added: number; skipped: number } | null>(null);
  const [pending, start] = useTransition();
  const [loading, setLoading] = useState(false);

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    setResult(null);
    setLoading(true);
    let rows: BankRow[] = [];
    let holder = "";
    try {
      if (/\.pdf$/i.test(f.name) || f.type === "application/pdf") {
        const fd = new FormData();
        fd.append("file", f);
        const res = await parseStatementPdf(fd);
        rows = res.rows;
        holder = res.holder;
      } else {
        const buf = await f.arrayBuffer();
        let text = new TextDecoder("utf-8").decode(buf);
        if (text.includes("\uFFFD")) text = new TextDecoder("windows-1250").decode(buf);
        rows = parseBankCsv(text).rows;
      }
    } finally {
      setLoading(false);
      e.target.value = "";
    }
    const self = holder.toLowerCase();
    setItems(
      rows.map((r) => {
        const auto = guessCategory(r, rules);
        // Переводы самому себе и пополнение брокера — не траты: по умолчанию не отмечены.
        const transfer = (self && r.merchant.toLowerCase() === self) || /trading 212|revolut|xtb|portu|fondee/i.test(r.merchant);
        return { ...r, category: auto, auto, on: r.amount < 0 && !transfer, key: merchantKey(r) };
      }),
    );
  }

  const visible = useMemo(() => (items ?? []).filter((i) => incomeToo || i.amount < 0), [items, incomeToo]);
  const chosen = visible.filter((i) => i.on);
  const fmt = (n: number, cur: string) => {
    try {
      return new Intl.NumberFormat(locale, { style: "currency", currency: cur, maximumFractionDigits: 2 }).format(n);
    } catch {
      return `${n} ${cur}`;
    }
  };

  const setCat = (idx: number, c: Category) =>
    setItems((cur) => {
      if (!cur) return cur;
      const key = cur[idx].key;
      // Та же категория сразу подставляется для того же продавца ниже по списку.
      return cur.map((it, j) => (j === idx || (key && it.key === key && it.category === it.auto) ? { ...it, category: c } : it));
    });

  function submit() {
    start(async () => {
      const res = await importSpendings(
        chosen.map((i) => ({
          date: i.date,
          amount: i.amount,
          currency: i.currency,
          category: i.category,
          merchant: i.merchant,
          note: i.note,
          hash: rowHash(i),
          remember: i.category !== i.auto || i.category !== "other",
        })),
        "csob",
      );
      setResult(res);
      setItems(null);
    });
  }

  if (result)
    return (
      <div className="space-y-3">
        <p className="rounded-xl bg-emerald-50 px-3 py-3 text-sm text-emerald-800">
          ✅ {labels.done.replace("{a}", String(result.added)).replace("{s}", String(result.skipped))}
        </p>
        <button onClick={() => setResult(null)} className="w-full rounded-xl px-3 py-2.5 text-sm font-medium ring-1 ring-slate-300">
          {labels.again}
        </button>
      </div>
    );

  return (
    <div className="space-y-3">
      <label className="flex h-12 cursor-pointer items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 text-sm font-semibold text-white">
        {loading ? "…" : `📄 ${labels.pick}`}
        <input type="file" accept=".csv,.pdf,text/csv,text/plain,application/pdf" className="hidden" onChange={onFile} />
      </label>

      {items && items.length === 0 && <p className="text-sm text-rose-600">{labels.none}</p>}

      {items && items.length > 0 && (
        <>
          <div className="flex items-center justify-between gap-2 text-sm">
            <span className="text-slate-500">
              {labels.parsed.replace("{n}", String(items.length)).replace("{m}", String(items.filter((i) => i.amount < 0).length))}
            </span>
            <label className="flex items-center gap-1.5 text-xs text-slate-500">
              <input type="checkbox" checked={incomeToo} onChange={(e) => setIncomeToo(e.target.checked)} className="accent-emerald-600" />
              {labels.showIncome}
            </label>
          </div>
          <label className="flex items-center gap-2 px-1 text-xs text-slate-500">
            <input
              type="checkbox"
              checked={chosen.length === visible.length}
              onChange={(e) => setItems((cur) => cur && cur.map((it) => (incomeToo || it.amount < 0 ? { ...it, on: e.target.checked } : it)))}
              className="accent-emerald-600"
            />
            {labels.all}
          </label>
          <ul className="divide-y divide-slate-100 overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-slate-200">
            {items.map((it, idx) =>
              incomeToo || it.amount < 0 ? (
                <li key={idx} className={`flex items-start gap-2 px-3 py-2.5 ${it.on ? "" : "opacity-50"}`}>
                  <input
                    type="checkbox"
                    checked={it.on}
                    onChange={(e) => setItems((cur) => cur && cur.map((x, j) => (j === idx ? { ...x, on: e.target.checked } : x)))}
                    className="mt-1 h-4 w-4 shrink-0 accent-emerald-600"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <p className="truncate text-sm font-medium">{it.merchant || it.note || "—"}</p>
                      <span className={`shrink-0 text-sm font-medium tabular-nums ${it.amount < 0 ? "" : "text-emerald-700"}`}>{fmt(it.amount, it.currency)}</span>
                    </div>
                    <p className="truncate text-xs text-slate-400">
                      {it.date.split("-").reverse().join(".")}
                      {it.merchant && it.note ? ` · ${it.note}` : ""}
                    </p>
                    <select
                      value={it.category}
                      onChange={(e) => setCat(idx, e.target.value as Category)}
                      className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs"
                    >
                      {CATEGORIES.map((c) => (
                        <option key={c} value={c}>
                          {CATEGORY_ICON[c]} {cats[c]}
                        </option>
                      ))}
                    </select>
                  </div>
                </li>
              ) : null,
            )}
          </ul>
          <p className="text-xs text-slate-400">{labels.remember}</p>
          <button
            onClick={submit}
            disabled={pending || chosen.length === 0}
            data-pending={pending || undefined}
            className="sticky bottom-24 h-12 w-full rounded-xl bg-emerald-600 text-sm font-semibold text-white shadow-lg disabled:opacity-50"
          >
            {labels.import.replace("{n}", String(chosen.length))}
          </button>
        </>
      )}
    </div>
  );
}
