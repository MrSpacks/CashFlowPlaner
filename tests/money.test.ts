import { describe, expect, it } from "vitest";
import { budgetOutflow, isCategory } from "@/lib/categories";
import { addMonths, dateInMonth, daysInMonth, parseAmount } from "@/lib/forecast";

describe("budgetOutflow — сколько уйдёт по категории в прогнозе", () => {
  it("пока трачу меньше плана — считается остаток плана", () => {
    expect(budgetOutflow(8000, 2000, 3000)).toBe(6000);
  });
  it("превысил план — считается факт после даты баланса", () => {
    expect(budgetOutflow(8000, 2000, 7000)).toBe(7000);
  });
  it("без плана — только факт", () => {
    expect(budgetOutflow(0, 500, 1200)).toBe(1200);
  });
  it("будущий месяц — весь план", () => {
    expect(budgetOutflow(8000, 0, 0)).toBe(8000);
  });
  it("всё потрачено до баланса — больше ничего не уйдёт", () => {
    expect(budgetOutflow(8000, 9000, 0)).toBe(0);
  });
});

describe("даты и суммы", () => {
  it("addMonths через год", () => {
    expect(addMonths("2026-11", 2)).toBe("2027-01");
    expect(addMonths("2026-01", -1)).toBe("2025-12");
  });
  it("dateInMonth обрезает 31-е", () => {
    expect(dateInMonth("2026-11", 31)).toBe("2026-11-30");
    expect(dateInMonth("2027-02", 30)).toBe("2027-02-28");
    expect(dateInMonth("2026-11", null)).toBe("2026-11-01");
  });
  it("daysInMonth для високосного февраля", () => {
    expect(daysInMonth("2028-02")).toBe(29);
  });
  it("parseAmount понимает пробелы и запятую", () => {
    expect(parseAmount("12 500,50")).toBe(12500.5);
    expect(parseAmount("")).toBeNull();
    expect(parseAmount("abc")).toBeNull();
  });
  it("категории", () => {
    expect(isCategory("food")).toBe(true);
    expect(isCategory("drugs")).toBe(false);
  });
});

import { planStats } from "@/lib/dailyPlan";

describe("статистика плана дня", () => {
  const p = (date: string, done: number, total: number, energy?: number) => ({
    date,
    tasks: Array.from({ length: total }, (_, i) => ({ id: `t${i}` })),
    done: Object.fromEntries(Array.from({ length: done }, (_, i) => [`t${i}`, true])),
    feedback: energy ? { energy } : null,
  });
  it("серия: незаконченный сегодняшний день не рвёт серию", () => {
    const s = planStats([p("2026-11-24", 0, 4), p("2026-11-23", 3, 4), p("2026-11-22", 2, 4), p("2026-11-21", 1, 4)], "2026-11-24");
    expect(s.streak).toBe(2);
  });
  it("процент за неделю и энергия", () => {
    const s = planStats([p("2026-11-24", 2, 4, 4), p("2026-11-23", 4, 4, 2)], "2026-11-24");
    expect(s.week.pct).toBe(75);
    expect(s.week.energy).toBe(3);
  });
});

import { projectDividends, t212ToYahoo } from "@/lib/dividends";

describe("дивиденды", () => {
  it("тикеры Trading 212 → Yahoo", () => {
    expect(t212ToYahoo("MCD_US_EQ")).toBe("MCD");
    expect(t212ToYahoo("BRK.B_US_EQ")).toBe("BRK-B");
    expect(t212ToYahoo("VOW3d_EQ")).toBe("VOW3.DE");
    expect(t212ToYahoo("MCp_EQ")).toBe("MC.PA");
    expect(t212ToYahoo("VUAGl_EQ")).toBe("VUAG.L");
  });
  it("квартальные выплаты повторяются через год", () => {
    const pays = [
      { date: "2025-12-01", amount: 1.77 },
      { date: "2026-02-27", amount: 1.77 },
      { date: "2026-06-01", amount: 1.77 },
      { date: "2026-09-01", amount: 1.86 },
    ];
    const p = projectDividends(pays, "2026-11-26");
    expect(p.map((x) => x.date)).toEqual(["2026-12-01", "2027-02-27", "2027-06-01", "2027-09-01"]);
  });
  it("объявленная будущая выплата не дублируется оценкой", () => {
    const pays = [
      { date: "2025-12-01", amount: 1 },
      { date: "2026-12-01", amount: 1.1 },
    ];
    const p = projectDividends(pays, "2026-11-26");
    expect(p).toEqual([{ date: "2026-12-01", amount: 1.1, announced: true }]);
  });
});

import { guessCategory, merchantKey, parseBankCsv, parseCzAmount, rowHash } from "@/lib/bankCsv";

describe("импорт выписки CSV", () => {
  const csv = [
    "Číslo účtu;123456789/0300",
    "",
    'datum zaúčtování;částka;měna;zůstatek;číslo účtu protiúčtu;kód banky protiúčtu;název účtu protiúčtu;konstantní symbol;variabilní symbol;specifický symbol;označení operace;ID transakce;zpráva',
    '02.12.2026;-1 234,50;CZK;10 000,00;;;LIDL DEKUJEME ZA NAKUP;;;;Platba kartou;9001;',
    '03.12.2026;45 000,00;CZK;55 000,00;111/0100;0100;ZAMESTNAVATEL S.R.O.;;;;Příchozí úhrada;9002;Mzda',
    '04.12.2026;-389,00;CZK;54 611,00;;;Netflix.com;;;;Platba kartou;9003;',
  ].join("\r\n");
  it("находит заголовок, даты, суммы и продавцов", () => {
    const { rows } = parseBankCsv(csv);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ date: "2026-12-02", amount: -1234.5, currency: "CZK", merchant: "LIDL DEKUJEME ZA NAKUP", ref: "9001" });
    expect(rows[1].amount).toBe(45000);
  });
  it("категории по словам и по запомненным правилам", () => {
    const { rows } = parseBankCsv(csv);
    expect(guessCategory(rows[0], {})).toBe("food");
    expect(guessCategory(rows[2], {})).toBe("fun");
    expect(guessCategory({ merchant: "Kavarna u Rudy", note: "" }, { "kavarna u": "gifts" })).toBe("gifts");
    expect(merchantKey({ merchant: "LIDL DEKUJEME ZA NAKUP", note: "" })).toBe("lidl dekujeme");
  });
  it("одна и та же операция — один отпечаток", () => {
    const a = parseBankCsv(csv).rows[0];
    expect(rowHash(a)).toBe(rowHash({ ...a }));
    expect(rowHash(a)).not.toBe(rowHash(parseBankCsv(csv).rows[2]));
  });
  it("суммы в чешском формате", () => {
    expect(parseCzAmount("-1 234,50")).toBe(-1234.5);
    expect(parseCzAmount("1.234,50")).toBe(1234.5);
    expect(parseCzAmount("-389.00")).toBe(-389);
    expect(parseCzAmount("12 500 Kč")).toBe(12500);
  });
});

import { parseCsobStatement, statementHolder } from "@/lib/csobPdf";

describe("PDF-выписка ČSOB", () => {
  const lines = [
    "VÝPIS Z ÚČTU",
    "Období:   1. 12. 2026 - 31. 12. 2026",
    "Název účtu:   JAN NOVAK",
    "Datum Označení platby   Název protiúčtu   Identifikace   Částka   Zůstatek",
    "02.12.   Transakce platební kartou   2729   -1 234,50   8 765,50",
    "111111   1178   222222",
    "Místo: LIDL DEKUJEME   Praha 6",
    "Částka: 1234.5 CZK 30.11.2026",
    "Československá obchodní banka, a. s., Radlická 333/150",
    "VÝPIS Z ÚČTU",
    "Období:   1. 12. 2026 - 31. 12. 2026",
    "04.12.   Příchozí úhrada okamžitá   ACME s.r.o.   2775   38 600,00   47 365,50",
    "123456789/2010   777",
    "Faktura 12",
    "30.12.   Transakce platební kartou   2884   -1 009,26   46 356,24",
    "111111   1178   222222",
    "Místo: RYNEK 33   WROCLAW",
    "Částka: 180 PLN 28.12.2026",
  ];
  it("операции, даты покупки, продавцы и валюта", () => {
    const r = parseCsobStatement(lines);
    expect(r).toHaveLength(3);
    expect(r[0]).toMatchObject({ date: "2026-11-30", amount: -1234.5, merchant: "LIDL DEKUJEME", ref: "csob:2026-12-02:2729" });
    expect(r[1]).toMatchObject({ amount: 38600, merchant: "ACME s.r.o." });
    expect(r[1].note).toContain("Faktura 12");
    expect(r[2].note).toContain("180 PLN");
    expect(statementHolder(lines)).toBe("JAN NOVAK");
  });
});
