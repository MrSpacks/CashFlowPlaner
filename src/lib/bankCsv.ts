/**
 * Разбор банковской выписки CSV (ČSOB и похожие чешские банки) — работает и в браузере, и в тестах.
 * Колонки ищутся по названиям, поэтому порядок и лишние колонки не важны.
 */
import type { Category } from "./categories";

export type BankRow = {
  date: string; // YYYY-MM-DD
  amount: number; // со знаком: минус — списание
  currency: string;
  merchant: string; // контрагент / продавец
  note: string; // сообщение, описание операции
  ref: string; // ID операции из банка, если есть
};

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** CSV с кавычками; разделитель — «;», «,» или табуляция (что чаще в первых строках). */
export function parseCsv(text: string): string[][] {
  const head = text.slice(0, 4000);
  const counts = [";", ",", "\t"].map((d) => [d, head.split(d).length] as const);
  const delim = counts.sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === delim) {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows.map((r) => r.map((x) => x.trim()));
}

const pick = (headers: string[], tests: RegExp[]) => {
  for (const t of tests) {
    const i = headers.findIndex((h) => t.test(h));
    if (i >= 0) return i;
  }
  return -1;
};

export function parseCzDate(s: string): string | null {
  const t = s.trim();
  let m = /^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/.exec(t);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(t);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return null;
}

export function parseCzAmount(s: string): number | null {
  let t = s.replace(/[\s\u00a0]/g, "").replace(/[A-Za-zКč€$£]+$/u, "");
  if (!t) return null;
  if (/,\d{1,2}$/.test(t)) t = t.replace(/\./g, "").replace(",", ".");
  else t = t.replace(/,/g, "");
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** Найти строку заголовков и колонки, разобрать операции. */
export function parseBankCsv(text: string): { rows: BankRow[]; columns: string[] } {
  const all = parseCsv(text.replace(/^\uFEFF/, ""));
  const hi = all.findIndex((r) => {
    const h = r.map(norm);
    return h.some((x) => /datum|date/.test(x)) && h.some((x) => /castka|amount|objem/.test(x));
  });
  if (hi < 0) return { rows: [], columns: [] };
  const headers = all[hi].map(norm);
  const iDate = pick(headers, [/datum zauctovani/, /datum provedeni/, /datum transakce/, /^datum$/, /datum/, /date/]);
  const iAmount = pick(headers, [/^castka$/, /castka/, /amount/, /objem/]);
  const iCur = pick(headers, [/^mena$/, /mena/, /currency/]);
  const iMerchant = pick(headers, [/nazev protiuctu/, /nazev uctu protistrany/, /protistrana/, /obchodnik/, /merchant/, /nazev/, /prijemce/, /counterparty/]);
  const iNote = pick(headers, [/zprava/, /poznamka/, /popis/, /oznaceni operace/, /informace/, /description/, /note/]);
  const iType = pick(headers, [/typ/, /druh/, /oznaceni operace/]);
  const iRef = pick(headers, [/id transakce/, /id pohybu/, /identifikace/, /reference/, /^id$/]);
  const rows: BankRow[] = [];
  for (const r of all.slice(hi + 1)) {
    const date = iDate >= 0 ? parseCzDate(r[iDate] ?? "") : null;
    const amount = iAmount >= 0 ? parseCzAmount(r[iAmount] ?? "") : null;
    if (!date || amount == null || amount === 0) continue;
    const merchant = (iMerchant >= 0 ? r[iMerchant] : "") || "";
    const note = [iNote >= 0 ? r[iNote] : "", iType >= 0 && iType !== iNote ? r[iType] : ""].filter(Boolean).join(" · ");
    rows.push({
      date,
      amount,
      currency: ((iCur >= 0 ? r[iCur] : "") || "CZK").toUpperCase().slice(0, 3),
      merchant: merchant.slice(0, 120),
      note: note.slice(0, 200),
      ref: iRef >= 0 ? (r[iRef] ?? "") : "",
    });
  }
  return { rows, columns: all[hi] };
}

/** Ключ продавца для запоминания категории: первые слова названия без цифр. */
export function merchantKey(row: Pick<BankRow, "merchant" | "note">) {
  const src = norm(row.merchant || row.note)
    .replace(/[0-9*#/\\.,:;()-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return src.split(" ").slice(0, 2).join(" ");
}

const KEYWORDS: [Category, RegExp][] = [
  ["food", /lidl|albert|billa|kaufland|tesco|penny|globus|rohlik|kosik|makro|coop|zabka|norma|potraviny|flop|jip|terno|hruska/],
  ["dining", /mcdonald|kfc|burger|restaurac|kavarn|cafe|coffee|starbucks|bistro|pizz|wolt|foodora|bolt food|damejidlo|pivnice|hospoda|bageterie|sushi|kebab/],
  ["transport", /shell|omv|mol |orlen|benzina|eurooil|tank ono|ceske drahy|cd\.cz|regiojet|leo express|litacka|dpp|pid |uber|bolt|parkov|dalnic|edalnice|autoservis|pneu/],
  ["home", /ikea|hornbach|obi |bauhaus|baumax|jysk|cez|pre |innogy|e\.on|eon |najem|vodafone|t-mobile|o2 |upc|vodovod|sipo|mall\.cz|alza|datart|planeo/],
  ["health", /lekarn|dr\.max|dr max|benu|pilulka|nemocnic|zubni|klinik|optik|rossmann|dm drogerie|teta drogerie/],
  ["fun", /netflix|spotify|steam|playstation|xbox|nintendo|kino|cinema|cinestar|disney|hbo|youtube|apple\.com|google play|ticketportal|goout|bowling/],
  ["clothes", /zara|h&m|h & m|reserved|decathlon|sportisimo|about you|zalando|lindex|c&a|primark|deichmann|ccc |humanic|new yorker/],
  ["gifts", /kvetin|florist|hracky|dárk|darek|sparkys/],
];

/** Категория по запомненным правилам, иначе по ключевым словам, иначе «другое». */
export function guessCategory(row: Pick<BankRow, "merchant" | "note">, rules: Record<string, string>): Category {
  const key = merchantKey(row);
  if (key && rules[key]) return rules[key] as Category;
  const text = ` ${norm(`${row.merchant} ${row.note}`)} `;
  for (const [cat, re] of KEYWORDS) if (re.test(text)) return cat;
  return "other";
}

/** Отпечаток операции: ID банка, а без него — дата+сумма+контрагент+текст. Хранится как есть (без коллизий). */
export function rowHash(r: BankRow) {
  return (r.ref ? `ref:${r.ref}` : `${r.date}|${r.amount.toFixed(2)}|${r.currency}|${norm(r.merchant)}|${norm(r.note)}`).slice(0, 300);
}
