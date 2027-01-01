"use server";

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { db } from "@/db";
import {
  authUser,
  balanceSnapshots,
  calendarInvites,
  dailyPlans,
  type DailyFeedback,
  calendarMembers,
  calendars,
  conversations,
  eventParticipants,
  events,
  expenseItems,
  expenseShares,
  fixedExpenses,
  friendships,
  incomes,
  incomeSources,
  messages,
  notifications,
  oneTimeIncomes,
  payments,
  personalReminders,
  personalReminderSends,
  spendings,
  budgets,
  categoryRules,
  savingsGoals,
  investmentAccounts,
  profiles,
  pushSubscriptions,
  settlements,
  tripDeals,
  tripSettings,
} from "@/db/schema";
import { DICTIONARIES, isLocale } from "@/i18n/dictionaries";
import { getI18n } from "@/i18n/server";
import { auth, requireUser } from "@/lib/auth";
import { EVENT_PRIORITIES, EVENT_STATUSES, EVENT_TYPES, getDefaultCalendarId, getEditableEvent } from "@/lib/events";
import { cleanTimes } from "@/lib/personalReminders";
import { isCategory } from "@/lib/categories";
import { merchantKey } from "@/lib/bankCsv";
import { canUseInvest, encrypt, refreshSnapshot } from "@/lib/invest";
import { canUseDailyPlan } from "@/lib/dailyPlan";
import {
  BACK_SLOT_KEYS,
  canUseTrips,
  DEFAULT_BACK,
  DEFAULT_OUT,
  lastTripRefresh,
  OUT_SLOT_KEYS,
  refreshTripDeals,
  TRIP_MODES,
} from "@/lib/trips";
import { CURRENCIES, parseAmount, todayISO } from "@/lib/forecast";
import { getConversationForUser, markRead, recipientsOf } from "@/lib/chat";
import { friendStatus, USERNAME_RE } from "@/lib/people";
import { sendPushToUser } from "@/lib/push";
import { ensureCreatorParticipant, payerOf } from "@/lib/split";
import { randomBytes } from "node:crypto";

const str = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const currency = (fd: FormData) => {
  const c = str(fd, "currency").toUpperCase();
  return (CURRENCIES as readonly string[]).includes(c) ? c : "CZK";
};
const day = (fd: FormData, k: string) => {
  const n = parseInt(str(fd, k), 10);
  return Number.isFinite(n) && n >= 1 && n <= 31 ? n : null;
};
/** Куда вернуть после входа: только внутренние пути. */
const safeNext = (fd: FormData) => {
  const n = String(fd.get("next") ?? "");
  return n.startsWith("/") && !n.startsWith("//") ? n : "/";
};
const errorCode = (e: unknown) =>
  String((e as { body?: { code?: string } })?.body?.code ?? (e as Error)?.message ?? "");

// ---------- язык ----------
export async function setLanguage(fd: FormData) {
  const lang = str(fd, "lang");
  const jar = await cookies();
  if (isLocale(lang)) jar.set("lang", lang, { path: "/", maxAge: 60 * 60 * 24 * 365, sameSite: "lax" });
  else jar.delete("lang");
  revalidatePath("/", "layout");
}

// ---------- тема ----------
export async function setTheme(fd: FormData) {
  const v = str(fd, "theme");
  const jar = await cookies();
  if (v === "light" || v === "dark") jar.set("theme", v, { path: "/", maxAge: 60 * 60 * 24 * 365, sameSite: "lax" });
  else jar.delete("theme");
  revalidatePath("/", "layout");
}

// ---------- вход / регистрация ----------
export async function signInAction(fd: FormData) {
  let err = "";
  try {
    await auth.api.signInEmail({ body: { email: str(fd, "email").toLowerCase(), password: str(fd, "password") }, headers: await headers() });
  } catch (e) {
    err = /INVALID|PASSWORD|NOT_FOUND|CREDENTIAL/i.test(errorCode(e)) ? "invalid" : "generic";
  }
  const next = safeNext(fd);
  if (err) redirect(`/login?error=${err}${next !== "/" ? `&next=${encodeURIComponent(next)}` : ""}`);
  redirect(next);
}

export async function signUpAction(fd: FormData) {
  let err = "";
  try {
    await auth.api.signUpEmail({
      body: { name: str(fd, "name") || str(fd, "email").split("@")[0], email: str(fd, "email").toLowerCase(), password: str(fd, "password") },
      headers: await headers(),
    });
  } catch (e) {
    const code = errorCode(e);
    err = /EXIST/i.test(code) ? "exists" : /PASSWORD/i.test(code) ? "password" : "generic";
  }
  const next = safeNext(fd);
  if (err) redirect(`/register?error=${err}${next !== "/" ? `&next=${encodeURIComponent(next)}` : ""}`);
  redirect(next);
}

export async function signInGoogleAction(fd: FormData) {
  const res = await auth.api.signInSocial({ body: { provider: "google", callbackURL: safeNext(fd) }, headers: await headers() });
  if (res?.url) redirect(res.url);
  redirect("/login?error=generic");
}

/** «Забыли пароль?» — письмо со ссылкой. Ответ одинаковый, есть такой email или нет. */
export async function forgotPasswordAction(fd: FormData) {
  const email = str(fd, "email").toLowerCase();
  if (email) {
    try {
      await auth.api.requestPasswordReset({ body: { email, redirectTo: "/reset" }, headers: await headers() });
    } catch {
      // не раскрываем, есть ли такой пользователь
    }
  }
  redirect("/forgot?sent=1");
}

export async function resetPasswordAction(fd: FormData) {
  const token = str(fd, "token");
  const password = String(fd.get("password") ?? "");
  if (password.length < 8) redirect(`/reset?token=${encodeURIComponent(token)}&error=password`);
  try {
    await auth.api.resetPassword({ body: { newPassword: password, token } });
  } catch {
    redirect(`/reset?token=${encodeURIComponent(token)}&error=expired`);
  }
  redirect("/login?reset=1");
}

export async function signOutAction() {
  await auth.api.signOut({ headers: await headers() });
  redirect("/login");
}

// ---------- стартовый баланс ----------
export async function saveBalance(fd: FormData) {
  const user = await requireUser();
  const amount = parseAmount(fd.get("amount"));
  if (amount == null) return;
  const asOf = todayISO(); // баланс — «сколько у меня сейчас», без выбора даты
  await db.insert(balanceSnapshots).values({ ownerId: user.id, amount: amount.toFixed(2), currency: currency(fd), asOfDate: asOf });
  revalidatePath("/", "layout");
  redirect("/more/balance?saved=1");
}

// ---------- постоянные расходы ----------
export async function addFixedExpense(fd: FormData) {
  const user = await requireUser();
  const amount = parseAmount(fd.get("amount"));
  const name = str(fd, "name");
  if (amount == null || !name) return;
  await db.insert(fixedExpenses).values({
    ownerId: user.id,
    name,
    amount: amount.toFixed(2),
    currency: currency(fd),
    dayOfMonth: day(fd, "day"),
    category: isCategory(str(fd, "category")) ? str(fd, "category") : null,
  });
  revalidatePath("/", "layout");
}

export async function updateFixedExpense(fd: FormData) {
  const user = await requireUser();
  const amount = parseAmount(fd.get("amount"));
  const name = str(fd, "name");
  if (amount == null || !name) return;
  await db
    .update(fixedExpenses)
    .set({
      name,
      amount: amount.toFixed(2),
      currency: currency(fd),
      dayOfMonth: day(fd, "day"),
      category: isCategory(str(fd, "category")) ? str(fd, "category") : null,
    })
    .where(and(eq(fixedExpenses.id, str(fd, "id")), eq(fixedExpenses.ownerId, user.id)));
  revalidatePath("/", "layout");
}

export async function deleteFixedExpense(fd: FormData) {
  const user = await requireUser();
  await db.delete(fixedExpenses).where(and(eq(fixedExpenses.id, str(fd, "id")), eq(fixedExpenses.ownerId, user.id)));
  revalidatePath("/", "layout");
}

// ---------- доходы ----------
export async function addIncomeSource(fd: FormData) {
  const user = await requireUser();
  const name = str(fd, "name");
  if (!name) return;
  const isFixed = fd.get("isFixed") === "on";
  const amount = parseAmount(fd.get("amount"));
  await db.insert(incomeSources).values({
    ownerId: user.id,
    name,
    currency: currency(fd),
    payDay: day(fd, "payDay"),
    isFixed,
    defaultAmount: amount == null ? null : amount.toFixed(2),
  });
  revalidatePath("/", "layout");
}

export async function updateIncomeSource(fd: FormData) {
  const user = await requireUser();
  const name = str(fd, "name");
  if (!name) return;
  const amount = parseAmount(fd.get("amount"));
  await db
    .update(incomeSources)
    .set({
      name,
      currency: currency(fd),
      payDay: day(fd, "payDay"),
      isFixed: fd.get("isFixed") === "on",
      defaultAmount: amount == null ? null : amount.toFixed(2),
    })
    .where(and(eq(incomeSources.id, str(fd, "id")), eq(incomeSources.ownerId, user.id)));
  revalidatePath("/", "layout");
}

export async function deleteIncomeSource(fd: FormData) {
  const user = await requireUser();
  await db.delete(incomeSources).where(and(eq(incomeSources.id, str(fd, "id")), eq(incomeSources.ownerId, user.id)));
  revalidatePath("/", "layout");
}

/** Сохраняет ожидаемую и/или фактическую сумму дохода за месяц. */
export async function saveIncomeMonth(fd: FormData) {
  const user = await requireUser();
  const sourceId = str(fd, "sourceId");
  const month = str(fd, "month"); // YYYY-MM
  if (!/^\d{4}-\d{2}$/.test(month)) return;
  const [src] = await db
    .select({ id: incomeSources.id })
    .from(incomeSources)
    .where(and(eq(incomeSources.id, sourceId), eq(incomeSources.ownerId, user.id)))
    .limit(1);
  if (!src) return;

  const expected = parseAmount(fd.get("expected"));
  const actual = parseAmount(fd.get("actual"));
  const values = {
    expectedAmount: expected == null ? null : expected.toFixed(2),
    actualAmount: actual == null ? null : actual.toFixed(2),
    receivedAt: actual == null ? null : todayISO(),
  };
  await db
    .insert(incomes)
    .values({ sourceId, month: `${month}-01`, ...values })
    .onConflictDoUpdate({ target: [incomes.sourceId, incomes.month], set: values });
  revalidatePath("/", "layout");
}

// ---------- события ----------
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const isoOrNull = (fd: FormData, k: string) => (ISO.test(str(fd, k)) ? str(fd, k) : null);
const pick = <T extends readonly string[]>(v: string, list: T, fallback: T[number]): T[number] =>
  (list as readonly string[]).includes(v) ? (v as T[number]) : fallback;

function eventFields(fd: FormData) {
  const start = isoOrNull(fd, "start");
  let end = isoOrNull(fd, "end");
  if (start && end && end < start) end = start;
  const status = pick(str(fd, "status"), EVENT_STATUSES, start ? "planned" : "idea");
  const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
  const withTime = fd.get("withTime") === "on" && !!start;
  const startTime = withTime && HM.test(str(fd, "startTime")) ? str(fd, "startTime") : null;
  let endTime = withTime && startTime && HM.test(str(fd, "endTime")) ? str(fd, "endTime") : null;
  // Тот же день и конец раньше начала — конец не сохраняем.
  if (endTime && startTime && (!end || end === start) && endTime <= startTime) endTime = null;
  return {
    title: str(fd, "title").slice(0, 200),
    type: pick(str(fd, "type"), EVENT_TYPES, "other"),
    startDate: start,
    endDate: end,
    startTime,
    endTime,
    status,
    priority: pick(str(fd, "priority"), EVENT_PRIORITIES, "want"),
    recurrence: pick(str(fd, "recurrence"), ["none", "monthly", "yearly"] as const, fd.get("yearly") === "on" ? "yearly" : "none"),
    visibility: fd.get("private") === "on" ? ("private" as const) : ("calendar" as const),
    currency: currency(fd),
    notes: str(fd, "notes").slice(0, 2000) || null,
  };
}

/** Создать событие из данных формы (общая часть для обычной формы и отложенных офлайн-событий). */
async function insertEvent(user: { id: string; name: string }, fd: FormData): Promise<string | null> {
  const fields = eventFields(fd);
  if (!fields.title) return null;
  const calendarId = await getDefaultCalendarId(user.id, user.name);
  const [ev] = await db
    .insert(events)
    .values({ ...fields, calendarId, createdBy: user.id })
    .returning({ id: events.id });
  await db.insert(eventParticipants).values({ eventId: ev.id, userId: user.id, displayName: user.name || "—", role: "owner" });
  // Сумма прямо в форме события — первая трата (например, аренда каждый месяц).
  const amount = parseAmount(fd.get("amount"));
  if (amount != null && amount > 0) {
    await db.insert(expenseItems).values({
      eventId: ev.id,
      title: fields.title,
      amount: amount.toFixed(2),
      currency: fields.currency,
      isEstimate: fields.recurrence === "none",
      dueDate: fields.startDate,
    });
  }
  return ev.id;
}

export async function createEvent(fd: FormData) {
  const user = await requireUser();
  const id = await insertEvent(user, fd);
  if (!id) return;
  revalidatePath("/", "layout");
  redirect(`/events/${id}`);
}

/** Отправка события, созданного без интернета (из очереди на телефоне). */
export async function syncOfflineEvent(entries: [string, string][]) {
  const user = await requireUser();
  const fd = new FormData();
  for (const [k, v] of entries.slice(0, 50)) fd.append(String(k), String(v).slice(0, 2000));
  const id = await insertEvent(user, fd);
  revalidatePath("/", "layout");
  return id;
}

/** Отправка того, что сохранили без интернета: событие, трата, расход в событии, отметка «оплачено». */
export async function syncOffline(kind: string, entries: [string, string][]) {
  if (kind === "event") return syncOfflineEvent(entries);
  await requireUser();
  const fd = new FormData();
  for (const [k, v] of entries.slice(0, 50)) fd.append(String(k), String(v).slice(0, 2000));
  if (kind === "spending") await addSpending(fd);
  else if (kind === "expense") await addExpenseItem(fd);
  else if (kind === "paid") await toggleExpensePaid(fd);
  return "ok";
}

export async function updateEvent(fd: FormData) {
  const user = await requireUser();
  const ev = await getEditableEvent(str(fd, "id"), user.id);
  if (!ev) return;
  const fields = eventFields(fd);
  if (!fields.title) return;
  await db.update(events).set(fields).where(eq(events.id, ev.id));
  revalidatePath("/", "layout");
  redirect(`/events/${ev.id}`);
}

/** Быстрая смена статуса (например, идея → планирую). */
export async function setEventStatus(fd: FormData) {
  const user = await requireUser();
  const ev = await getEditableEvent(str(fd, "id"), user.id);
  if (!ev) return;
  await db
    .update(events)
    .set({ status: pick(str(fd, "status"), EVENT_STATUSES, ev.status) })
    .where(eq(events.id, ev.id));
  revalidatePath("/", "layout");
}

export async function deleteEvent(fd: FormData) {
  const user = await requireUser();
  const ev = await getEditableEvent(str(fd, "id"), user.id);
  if (!ev || ev.createdBy !== user.id) return; // удалить может только автор
  await db.delete(events).where(eq(events.id, ev.id));
  revalidatePath("/", "layout");
  redirect("/calendar");
}

// ---------- траты события ----------
async function itemForUser(itemId: string, userId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(itemId)) return null;
  const [it] = await db.select().from(expenseItems).where(eq(expenseItems.id, itemId)).limit(1);
  if (!it) return null;
  return (await getEditableEvent(it.eventId, userId)) ? it : null;
}


/** Доли траты из формы: поровну (на всех — без записей) или свои суммы (пустые — остаток поровну). */
async function saveShares(fd: FormData, itemId: string, parts: { id: string }[]) {
  await db.delete(expenseShares).where(eq(expenseShares.expenseItemId, itemId));
  if (parts.length < 2) return;
  const chosen = fd.getAll("split").map(String).filter((id) => parts.some((p) => p.id === id));
  if (chosen.length === 0) return;
  if (str(fd, "splitMode") === "custom") {
    const rows = chosen.map((participantId) => {
      const v = parseAmount(fd.get(`share_${participantId}`));
      return v != null && v >= 0
        ? { expenseItemId: itemId, participantId, shareType: "amount" as const, value: v.toFixed(2) }
        : { expenseItemId: itemId, participantId, shareType: "equal" as const, value: null };
    });
    await db.insert(expenseShares).values(rows);
    return;
  }
  if (chosen.length < parts.length) {
    await db.insert(expenseShares).values(chosen.map((participantId) => ({ expenseItemId: itemId, participantId, shareType: "equal" as const })));
  }
}

export async function addExpenseItem(fd: FormData) {
  const user = await requireUser();
  const ev = await getEditableEvent(str(fd, "eventId"), user.id);
  const amount = parseAmount(fd.get("amount"));
  const title = str(fd, "title").slice(0, 200);
  if (!ev || amount == null || !title) return;
  const parts = await db.select().from(eventParticipants).where(eq(eventParticipants.eventId, ev.id));
  const payer = parts.find((p) => p.id === str(fd, "payer"));

  const [item] = await db
    .insert(expenseItems)
    .values({
      eventId: ev.id,
      title,
      amount: amount.toFixed(2),
      currency: currency(fd),
      isEstimate: fd.get("estimate") === "on",
      dueDate: isoOrNull(fd, "due"),
      paidByParticipantId: payer?.id ?? null,
    })
    .returning({ id: expenseItems.id });

  // Поровну на всех — без записей (тогда делится и на тех, кто присоединится позже).
  await saveShares(fd, item.id, parts);
  revalidatePath("/", "layout");
}

/** Изменить трату: название, сумма, валюта, дата, кто платит, на кого делится. */
export async function updateExpenseItem(fd: FormData) {
  const user = await requireUser();
  const it = await itemForUser(str(fd, "id"), user.id);
  const amount = parseAmount(fd.get("amount"));
  const title = str(fd, "title").slice(0, 200);
  if (!it || amount == null || !title) return;
  const parts = await db.select().from(eventParticipants).where(eq(eventParticipants.eventId, it.eventId));
  const payer = parts.find((p) => p.id === str(fd, "payer"));

  await db
    .update(expenseItems)
    .set({
      title,
      amount: amount.toFixed(2),
      currency: currency(fd),
      dueDate: isoOrNull(fd, "due"),
      isEstimate: it.status === "paid" ? false : fd.get("estimate") === "on",
      ...(parts.length > 1 ? { paidByParticipantId: payer?.id ?? null } : {}),
    })
    .where(eq(expenseItems.id, it.id));

  if (parts.length > 1) await saveShares(fd, it.id, parts);
  revalidatePath("/", "layout");
  redirect(`/events/${it.eventId}`);
}

export async function deleteExpenseItem(fd: FormData) {
  const user = await requireUser();
  const it = await itemForUser(str(fd, "id"), user.id);
  if (!it) return;
  await db.delete(expenseItems).where(eq(expenseItems.id, it.id));
  revalidatePath("/", "layout");
  if (fd.get("back") === "1") redirect(`/events/${it.eventId}`);
}

/** Оплачено ↔ не оплачено. При оплате записываем платёж сегодняшним днём. */
export async function toggleExpensePaid(fd: FormData) {
  const user = await requireUser();
  const it = await itemForUser(str(fd, "id"), user.id);
  if (!it) return;
  if (it.status === "paid") {
    await db.delete(payments).where(eq(payments.expenseItemId, it.id));
    await db.update(expenseItems).set({ status: "unpaid" }).where(eq(expenseItems.id, it.id));
  } else {
    const prev = await db.select().from(payments).where(eq(payments.expenseItemId, it.id));
    const already = prev.filter((p) => p.currency === it.currency).reduce((a, p) => a + Number(p.amount), 0);
    const rest = Math.max(Number(it.amount) - already, 0);
    if (rest > 0) {
      const ev = await getEditableEvent(it.eventId, user.id);
      const parts = ev ? await db.select().from(eventParticipants).where(eq(eventParticipants.eventId, ev.id)) : [];
      await db.insert(payments).values({
        expenseItemId: it.id,
        participantId: ev ? payerOf(it, ev, parts) : null,
        amount: rest.toFixed(2),
        currency: it.currency,
        paidAt: todayISO(),
      });
    }
    await db.update(expenseItems).set({ status: "paid", isEstimate: false }).where(eq(expenseItems.id, it.id));
  }
  revalidatePath("/", "layout");
}

// ---------- участники ----------
const newToken = () => randomBytes(18).toString("base64url");

export async function addParticipant(fd: FormData) {
  const user = await requireUser();
  const ev = await getEditableEvent(str(fd, "eventId"), user.id);
  const input = str(fd, "name").slice(0, 120);
  if (!ev || !input) return;
  await ensureCreatorParticipant(ev, user.id === ev.createdBy ? user.name : "—");

  if (input.includes("@")) {
    const found = await findUserByEmail(input);
    if (found) {
      const [exists] = await db
        .select({ id: eventParticipants.id })
        .from(eventParticipants)
        .where(and(eq(eventParticipants.eventId, ev.id), eq(eventParticipants.userId, found.id)))
        .limit(1);
      if (!exists) {
        await db.insert(eventParticipants).values({ eventId: ev.id, userId: found.id, displayName: found.name, role: "editor" });
        await sendPushToUser(found.id, (loc) => ({
          title: "CashFlowPlaner",
          body: DICTIONARIES[isLocale(loc) ? loc : "en"].pt.pushAdded(user.name, ev.title),
          url: `/events/${ev.id}`,
          tag: `event-${ev.id}`,
        }));
      }
      revalidatePath(`/events/${ev.id}`);
      return;
    }
    // Не зарегистрирован — гость с приглашением по ссылке.
    await db.insert(eventParticipants).values({
      eventId: ev.id,
      displayName: input.split("@")[0].slice(0, 80),
      role: "editor",
      inviteToken: newToken(),
    });
    revalidatePath(`/events/${ev.id}`);
    redirect(`/events/${ev.id}?notfound=1`);
  }

  await db.insert(eventParticipants).values({ eventId: ev.id, displayName: input.slice(0, 80), role: "editor", inviteToken: newToken() });
  revalidatePath(`/events/${ev.id}`);
}

export async function removeParticipant(fd: FormData) {
  const user = await requireUser();
  const [p] = await db.select().from(eventParticipants).where(eq(eventParticipants.id, str(fd, "id"))).limit(1);
  if (!p) return;
  const ev = await getEditableEvent(p.eventId, user.id);
  if (!ev || p.userId === ev.createdBy) return; // создателя не удаляем
  // Траты, которые он оплачивал, переходят на создателя события.
  await db.update(expenseItems).set({ paidByParticipantId: null }).where(eq(expenseItems.paidByParticipantId, p.id));
  await db.delete(eventParticipants).where(eq(eventParticipants.id, p.id));
  revalidatePath(`/events/${ev.id}`);
}

/** Принять приглашение: гостевое место привязывается к аккаунту. */
export async function acceptInvite(fd: FormData) {
  const user = await requireUser();
  const token = str(fd, "token");
  const [p] = await db.select().from(eventParticipants).where(eq(eventParticipants.inviteToken, token)).limit(1);
  if (!p) redirect("/");
  const [already] = await db
    .select({ id: eventParticipants.id })
    .from(eventParticipants)
    .where(and(eq(eventParticipants.eventId, p.eventId), eq(eventParticipants.userId, user.id)))
    .limit(1);
  if (!already && !p.userId) {
    await db.update(eventParticipants).set({ userId: user.id, inviteToken: null }).where(eq(eventParticipants.id, p.id));
  }
  revalidatePath("/", "layout");
  redirect(`/events/${p.eventId}`);
}

/** Отметить возврат долга (from → to). */
export async function addSettlement(fd: FormData) {
  const user = await requireUser();
  const ev = await getEditableEvent(str(fd, "eventId"), user.id);
  const amount = parseAmount(fd.get("amount"));
  if (!ev || amount == null || amount <= 0) return;
  const parts = await db.select().from(eventParticipants).where(eq(eventParticipants.eventId, ev.id));
  const from = parts.find((p) => p.id === str(fd, "from"));
  const to = parts.find((p) => p.id === str(fd, "to"));
  if (!from || !to || from.id === to.id) return;
  await db.insert(settlements).values({
    eventId: ev.id,
    fromParticipantId: from.id,
    toParticipantId: to.id,
    amount: amount.toFixed(2),
    currency: ev.currency,
    settledAt: todayISO(),
  });
  revalidatePath("/", "layout");
}

export async function deleteSettlement(fd: FormData) {
  const user = await requireUser();
  const [st] = await db.select().from(settlements).where(eq(settlements.id, str(fd, "id"))).limit(1);
  if (!st || !(await getEditableEvent(st.eventId, user.id))) return;
  await db.delete(settlements).where(eq(settlements.id, st.id));
  revalidatePath("/", "layout");
}

// ---------- соединение календарей ----------
/** Соединить двух людей: каждый видит календарь другого. События остаются у авторов. */
async function connectCalendars(a: string, aName: string, b: string, bName: string) {
  const [ca, cb] = await Promise.all([getDefaultCalendarId(a, aName), getDefaultCalendarId(b, bName)]);
  await db
    .insert(calendarMembers)
    .values([
      { calendarId: ca, userId: b, role: "editor" },
      { calendarId: cb, userId: a, role: "editor" },
    ])
    .onConflictDoNothing();
}

/** Разъединить: каждый перестаёт видеть события другого (кроме тех, где он участник). */
async function disconnectCalendars(a: string, b: string) {
  const own = await db.select({ id: calendars.id, ownerId: calendars.ownerId }).from(calendars).where(inArray(calendars.ownerId, [a, b]));
  for (const c of own) {
    const other = c.ownerId === a ? b : a;
    await db.delete(calendarMembers).where(and(eq(calendarMembers.calendarId, c.id), eq(calendarMembers.userId, other)));
  }
}

// ---------- общий календарь ----------
export async function createCalendarInvite(fd: FormData) {
  const user = await requireUser();
  const calendarId = await getDefaultCalendarId(user.id, user.name);
  const role = str(fd, "role") === "editor" ? "editor" : "viewer";
  await db.insert(calendarInvites).values({
    calendarId,
    token: newToken(),
    role,
    createdBy: user.id,
    expiresAt: new Date(Date.now() + 14 * 24 * 3600 * 1000),
  });
  revalidatePath("/more/sharing");
}

export async function revokeCalendarInvite(fd: FormData) {
  const user = await requireUser();
  await db.delete(calendarInvites).where(and(eq(calendarInvites.id, str(fd, "id")), eq(calendarInvites.createdBy, user.id)));
  revalidatePath("/more/sharing");
}

export async function acceptCalendarInvite(fd: FormData) {
  const user = await requireUser();
  const [inv] = await db.select().from(calendarInvites).where(eq(calendarInvites.token, str(fd, "token"))).limit(1);
  if (!inv || inv.acceptedBy || (inv.expiresAt && inv.expiresAt < new Date())) redirect("/join/invalid");
  if (inv.inviteeUserId && inv.inviteeUserId !== user.id) redirect("/join/invalid");
  const [cal] = await db.select().from(calendars).where(eq(calendars.id, inv.calendarId)).limit(1);
  if (cal && cal.ownerId !== user.id) {
    const [owner] = await db.select({ name: authUser.name }).from(authUser).where(eq(authUser.id, cal.ownerId)).limit(1);
    await connectCalendars(cal.ownerId, owner?.name ?? "Calendar", user.id, user.name);
  }
  await db.update(calendarInvites).set({ acceptedBy: user.id }).where(eq(calendarInvites.id, inv.id));
  revalidatePath("/", "layout");
  redirect("/calendar");
}

export async function removeCalendarMember(fd: FormData) {
  const user = await requireUser();
  const other = str(fd, "userId");
  if (other && other !== user.id) await disconnectCalendars(user.id, other);
  revalidatePath("/", "layout");
}

export async function leaveCalendar(fd: FormData) {
  const user = await requireUser();
  const [cal] = await db.select({ ownerId: calendars.ownerId }).from(calendars).where(eq(calendars.id, str(fd, "calendarId"))).limit(1);
  if (cal && cal.ownerId !== user.id) await disconnectCalendars(user.id, cal.ownerId);
  revalidatePath("/", "layout");
}

// ---------- push-уведомления ----------
export async function savePushSubscription(json: string) {
  const user = await requireUser();
  let sub: { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  try {
    sub = JSON.parse(json);
  } catch {
    return false;
  }
  if (!sub.endpoint?.startsWith("https://") || !sub.keys?.p256dh || !sub.keys?.auth) return false;
  const { locale } = await getI18n();
  const values = { userId: user.id, endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth, locale };
  await db
    .insert(pushSubscriptions)
    .values(values)
    .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: values });
  return true;
}

export async function deletePushSubscription(endpoint: string) {
  const user = await requireUser();
  await db
    .delete(pushSubscriptions)
    .where(and(eq(pushSubscriptions.endpoint, endpoint), eq(pushSubscriptions.userId, user.id)));
  return true;
}

export async function sendTestPush() {
  const user = await requireUser();
  const sent = await sendPushToUser(user.id, (loc) => ({
    title: "CashFlowPlaner",
    body: DICTIONARIES[isLocale(loc) ? loc : "en"].rm.pushTest,
    url: "/",
    tag: "test",
  }), { store: false });
  return sent;
}

async function findUserByEmail(email: string) {
  const [u] = await db
    .select({ id: authUser.id, name: authUser.name })
    .from(authUser)
    .where(eq(sql`lower(${authUser.email})`, email.trim().toLowerCase()))
    .limit(1);
  return u ?? null;
}

/** Приглашение в календарь зарегистрированному пользователю по email. */
export async function inviteToCalendarByEmail(fd: FormData) {
  const user = await requireUser();
  const email = str(fd, "email");
  const role = str(fd, "role") === "viewer" ? "viewer" : "editor";
  const found = email.includes("@") ? await findUserByEmail(email) : null;
  if (!found || found.id === user.id) redirect("/more/sharing?notfound=1");

  const calendarId = await getDefaultCalendarId(user.id, user.name);
  const [member] = await db
    .select({ role: calendarMembers.role })
    .from(calendarMembers)
    .where(and(eq(calendarMembers.calendarId, calendarId), eq(calendarMembers.userId, found.id)))
    .limit(1);
  if (member) redirect("/more/sharing");
  // Старые неотвеченные приглашения этому человеку — заменяем новым.
  await db
    .delete(calendarInvites)
    .where(and(eq(calendarInvites.calendarId, calendarId), eq(calendarInvites.inviteeUserId, found.id), isNull(calendarInvites.acceptedBy)));
  await db.insert(calendarInvites).values({
    calendarId,
    token: newToken(),
    role,
    createdBy: user.id,
    inviteeUserId: found.id,
    expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000),
  });
  await sendPushToUser(found.id, (loc) => ({
    title: "CashFlowPlaner",
    body: DICTIONARIES[isLocale(loc) ? loc : "en"].sh.pushInvite(user.name),
    url: "/",
    tag: "calendar-invite",
  }));
  revalidatePath("/", "layout");
  redirect("/more/sharing?sent=1");
}

export async function declineCalendarInvite(fd: FormData) {
  const user = await requireUser();
  await db
    .delete(calendarInvites)
    .where(and(eq(calendarInvites.id, str(fd, "id")), eq(calendarInvites.inviteeUserId, user.id)));
  revalidatePath("/", "layout");
}

// ---------- профиль ----------
export async function updateProfile(fd: FormData) {
  const user = await requireUser();
  const name = str(fd, "name").slice(0, 80);
  const username = str(fd, "username").toLowerCase().replace(/^@/, "");
  const searchable = fd.get("searchable") === "on";
  if (!USERNAME_RE.test(username)) redirect("/profile?error=invalid");
  const [taken] = await db
    .select({ id: profiles.userId })
    .from(profiles)
    .where(and(sql`lower(${profiles.username}) = ${username}`, sql`${profiles.userId} <> ${user.id}`))
    .limit(1);
  if (taken) redirect("/profile?error=taken");
  if (name) await db.update(authUser).set({ name, updatedAt: new Date() }).where(eq(authUser.id, user.id));
  await db
    .insert(profiles)
    .values({ userId: user.id, username, searchable, displayName: name || null })
    .onConflictDoUpdate({ target: profiles.userId, set: { username, searchable, ...(name ? { displayName: name } : {}) } });
  revalidatePath("/", "layout");
  redirect("/profile?saved=1");
}

// ---------- друзья ----------
async function pushFriend(to: string, build: (t: (typeof DICTIONARIES)["en"]["fr"]) => string, url: string) {
  await sendPushToUser(to, (loc) => ({
    title: "CashFlowPlaner",
    body: build(DICTIONARIES[isLocale(loc) ? loc : "en"].fr),
    url,
    tag: "friends",
  }));
}

export async function sendFriendRequest(fd: FormData) {
  const user = await requireUser();
  const other = str(fd, "userId");
  if (!other || other === user.id) return;
  const [exists] = await db.select({ id: authUser.id }).from(authUser).where(eq(authUser.id, other)).limit(1);
  if (!exists) return;
  const rel = await friendStatus(user.id, other);
  if (rel.status === "incoming" && rel.id) {
    // Встречный запрос — сразу дружим.
    await db.update(friendships).set({ status: "accepted" }).where(eq(friendships.id, rel.id));
    await pushFriend(other, (t) => t.pushAccepted(user.name), "/people");
  } else if (rel.status === "none") {
    await db.insert(friendships).values({ requesterId: user.id, addresseeId: other }).onConflictDoNothing();
    await pushFriend(other, (t) => t.pushRequest(user.name), "/people");
  }
  revalidatePath("/", "layout");
}

export async function acceptFriendRequest(fd: FormData) {
  const user = await requireUser();
  const [f] = await db.select().from(friendships).where(eq(friendships.id, str(fd, "id"))).limit(1);
  if (!f || f.addresseeId !== user.id) return;
  await db.update(friendships).set({ status: "accepted" }).where(eq(friendships.id, f.id));
  await pushFriend(f.requesterId, (t) => t.pushAccepted(user.name), "/people");
  revalidatePath("/", "layout");
}

/** Отклонить / отменить запрос / удалить из друзей. */
export async function removeFriendship(fd: FormData) {
  const user = await requireUser();
  await db
    .delete(friendships)
    .where(and(eq(friendships.id, str(fd, "id")), or(eq(friendships.requesterId, user.id), eq(friendships.addresseeId, user.id))));
  revalidatePath("/", "layout");
}

/** Добавить друга участником события одним нажатием. */
export async function addFriendToEvent(fd: FormData) {
  const user = await requireUser();
  const ev = await getEditableEvent(str(fd, "eventId"), user.id);
  const friendId = str(fd, "userId");
  if (!ev || (await friendStatus(user.id, friendId)).status !== "friends") return;
  await ensureCreatorParticipant(ev, user.id === ev.createdBy ? user.name : "—");
  const [exists] = await db
    .select({ id: eventParticipants.id })
    .from(eventParticipants)
    .where(and(eq(eventParticipants.eventId, ev.id), eq(eventParticipants.userId, friendId)))
    .limit(1);
  if (!exists) {
    const [f] = await db.select({ name: authUser.name }).from(authUser).where(eq(authUser.id, friendId)).limit(1);
    await db.insert(eventParticipants).values({ eventId: ev.id, userId: friendId, displayName: f?.name ?? "—", role: "editor" });
    await sendPushToUser(friendId, (loc) => ({
      title: "CashFlowPlaner",
      body: DICTIONARIES[isLocale(loc) ? loc : "en"].pt.pushAdded(user.name, ev.title),
      url: `/events/${ev.id}`,
      tag: `event-${ev.id}`,
    }));
  }
  revalidatePath(`/events/${ev.id}`);
}

/** Пригласить друга в свой календарь (приглашение появится у него в приложении). */
export async function inviteFriendToCalendar(fd: FormData) {
  const user = await requireUser();
  const friendId = str(fd, "userId");
  if ((await friendStatus(user.id, friendId)).status !== "friends") return;
  const [f] = await db.select({ email: authUser.email }).from(authUser).where(eq(authUser.id, friendId)).limit(1);
  if (!f) return;
  const fd2 = new FormData();
  fd2.set("email", f.email);
  fd2.set("role", str(fd, "role") || "editor");
  await inviteToCalendarByEmail(fd2);
}

// ---------- чаты ----------
export async function sendMessage(conversationId: string, body: string) {
  const user = await requireUser();
  const text = body.trim().slice(0, 2000);
  if (!text) return null;
  const c = await getConversationForUser(conversationId, user.id);
  if (!c) return null;
  const [m] = await db.insert(messages).values({ conversationId: c.id, userId: user.id, body: text }).returning();
  await db.update(conversations).set({ lastMessageAt: m.createdAt }).where(eq(conversations.id, c.id));
  await markRead(c.id, user.id);

  let title = user.name;
  if (c.eventId) {
    const [ev] = await db.select({ title: events.title }).from(events).where(eq(events.id, c.eventId)).limit(1);
    title = ev?.title ?? title;
  }
  const preview = text.length > 120 ? `${text.slice(0, 117)}…` : text;
  const recipients = await recipientsOf(c, user.id);
  await Promise.all(
    recipients.map((uid) =>
      sendPushToUser(uid, () => ({
        title,
        body: c.eventId ? `${user.name}: ${preview}` : preview,
        url: `/chats/${c.id}`,
        tag: `chat-${c.id}`,
      }), { store: false }),
    ),
  );
  return { id: m.id, userId: m.userId, body: m.body, createdAt: m.createdAt.toISOString() };
}

// ---------- центр уведомлений ----------
export async function markAllNotificationsRead() {
  const user = await requireUser();
  await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(and(eq(notifications.userId, user.id), isNull(notifications.readAt)));
  revalidatePath("/", "layout");
}

export async function clearNotifications() {
  const user = await requireUser();
  await db.delete(notifications).where(eq(notifications.userId, user.id));
  revalidatePath("/", "layout");
}

// ---------- разовые доходы ----------
export async function addOneTimeIncome(fd: FormData) {
  const user = await requireUser();
  const title = str(fd, "title").slice(0, 120);
  const amount = parseAmount(fd.get("amount"));
  const date = isoOrNull(fd, "date");
  if (!title || amount == null || amount <= 0 || !date) return;
  await db.insert(oneTimeIncomes).values({ ownerId: user.id, title, amount: amount.toFixed(2), currency: currency(fd), date });
  revalidatePath("/", "layout");
}

export async function deleteOneTimeIncome(fd: FormData) {
  const user = await requireUser();
  await db.delete(oneTimeIncomes).where(and(eq(oneTimeIncomes.id, str(fd, "id")), eq(oneTimeIncomes.ownerId, user.id)));
  revalidatePath("/", "layout");
}

// ---------- личные напоминания ----------
export async function addPersonalReminder(fd: FormData) {
  const user = await requireUser();
  const title = str(fd, "title").slice(0, 80);
  const times = cleanTimes(fd.getAll("time"));
  if (!title || times.length === 0) return;
  await db.insert(personalReminders).values({ ownerId: user.id, title, times });
  revalidatePath("/more/reminders");
}

export async function updatePersonalReminder(fd: FormData) {
  const user = await requireUser();
  const title = str(fd, "title").slice(0, 80);
  const times = cleanTimes(fd.getAll("time"));
  if (!title || times.length === 0) return;
  await db
    .update(personalReminders)
    .set({ title, times, enabled: fd.get("enabled") === "on" })
    .where(and(eq(personalReminders.id, str(fd, "id")), eq(personalReminders.ownerId, user.id)));
  revalidatePath("/", "layout");
}

export async function deletePersonalReminder(fd: FormData) {
  const user = await requireUser();
  await db.delete(personalReminders).where(and(eq(personalReminders.id, str(fd, "id")), eq(personalReminders.ownerId, user.id)));
  revalidatePath("/", "layout");
}

/** «Готово» — убрать красную плашку. */
export async function markPersonalReminderDone(fd: FormData) {
  const user = await requireUser();
  const id = str(fd, "id");
  const [own] = await db
    .select({ id: personalReminders.id })
    .from(personalReminders)
    .where(and(eq(personalReminders.id, id), eq(personalReminders.ownerId, user.id)))
    .limit(1);
  if (!own) return;
  await db
    .update(personalReminderSends)
    .set({ doneAt: new Date() })
    .where(and(eq(personalReminderSends.reminderId, id), eq(personalReminderSends.slot, str(fd, "slot"))));
  revalidatePath("/", "layout");
}

// ---------- план дня (только для владельца) ----------
const TASK_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** Отметить задачу плана сделанной / несделанной. Вызывается из клиентского компонента. */
export async function toggleDailyTask(planId: string, taskId: string, value: boolean) {
  const user = await requireUser();
  if (!canUseDailyPlan(user.id) || !TASK_ID_RE.test(taskId)) return;
  await db
    .update(dailyPlans)
    .set({ done: sql`${dailyPlans.done} || ${JSON.stringify({ [taskId]: !!value })}::jsonb` })
    .where(and(eq(dailyPlans.id, planId), eq(dailyPlans.ownerId, user.id)));
  revalidatePath("/plan");
  revalidatePath("/");
}

/** Вечерний итог дня: энергия, что получилось, что помешало, страхи, другое. */
export async function saveDailyFeedback(fd: FormData) {
  const user = await requireUser();
  if (!canUseDailyPlan(user.id)) return;
  const id = str(fd, "id");
  const energyRaw = Number(str(fd, "energy"));
  const cut = (k: string) => str(fd, k).slice(0, 4000);
  const feedback: DailyFeedback = {
    energy: energyRaw >= 1 && energyRaw <= 5 ? Math.round(energyRaw) : null,
    wins: cut("wins"),
    blockers: cut("blockers"),
    fears: cut("fears"),
    other: cut("other"),
  };
  await db
    .update(dailyPlans)
    .set({ feedback, submittedAt: new Date() })
    .where(and(eq(dailyPlans.id, id), eq(dailyPlans.ownerId, user.id)));
  revalidatePath("/plan");
}

// ---------- инвестиции (Trading 212) ----------
export async function connectTrading212(fd: FormData) {
  const user = await requireUser();
  if (!canUseInvest(user.id)) return;
  const key = str(fd, "key");
  const secret = str(fd, "secret");
  const env = str(fd, "env") === "demo" ? "demo" : "live";
  if (!key || !secret) return;
  const row = { keyEnc: encrypt(key), secretEnc: encrypt(secret), env, lastError: null };
  await db
    .insert(investmentAccounts)
    .values({ ownerId: user.id, ...row })
    .onConflictDoUpdate({ target: investmentAccounts.ownerId, set: row });
  await refreshSnapshot(user.id, 0);
  revalidatePath("/", "layout");
}

export async function refreshInvestments() {
  const user = await requireUser();
  if (!canUseInvest(user.id)) return;
  await refreshSnapshot(user.id, 0.2);
  revalidatePath("/", "layout");
}

export async function disconnectTrading212() {
  const user = await requireUser();
  await db.delete(investmentAccounts).where(eq(investmentAccounts.ownerId, user.id));
  revalidatePath("/", "layout");
}

// ---------- дешёвые выходные ----------
/** Билет из «Дешёвых выходных» → идея (nápad) с названием, датами и ценой. */
export async function addTripIdea(fd: FormData) {
  const user = await requireUser();
  if (!canUseTrips(user.id)) return;
  const id = str(fd, "dealId");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;
  const [d] = await db.select().from(tripDeals).where(eq(tripDeals.id, id)).limit(1);
  if (!d) return;
  const { t } = await getI18n();
  const leg = (dep: string, arr: string | null, no: string | null) =>
    `${dep.slice(8, 10)}.${dep.slice(5, 7)}. ${dep.slice(11, 16)}${arr ? ` → ${arr.slice(11, 16)}` : ""}${no ? ` (${no})` : ""}`;
  const carrier = d.source === "ryanair" ? "Ryanair" : "RegioJet";
  const ideaFd = new FormData();
  ideaFd.set("title", `${d.mode === "plane" ? "✈️" : "🚆"} ${d.destName} · ${carrier}`);
  ideaFd.set("type", "trip");
  ideaFd.set("status", "idea");
  ideaFd.set("start", d.outDep.slice(0, 10));
  ideaFd.set("end", d.inDep.slice(0, 10));
  ideaFd.set("currency", d.currency);
  ideaFd.set("amount", String(d.price));
  ideaFd.set("notes", `${t.trp.there}: ${leg(d.outDep, d.outArr, d.outNo)}\n${t.trp.back}: ${leg(d.inDep, d.inArr, d.inNo)}\n${d.url}`);
  const evId = await insertEvent(user, ideaFd);
  if (!evId) return;
  revalidatePath("/", "layout");
  redirect(`/events/${evId}`);
}

export async function saveTripSettings(fd: FormData) {
  const user = await requireUser();
  if (!canUseTrips(user.id)) return;
  const max = parseAmount(fd.get("maxPrice"));
  const modes = TRIP_MODES.filter((m) => fd.get(`mode_${m}`) === "on");
  const outSlots = OUT_SLOT_KEYS.filter((k) => fd.get(`out_${k}`) === "on");
  const backSlots = BACK_SLOT_KEYS.filter((k) => fd.get(`back_${k}`) === "on");
  const minHours = Math.round(Number(fd.get("minHours")));
  const values = {
    maxPrice: (max != null && max > 0 ? Math.min(max, 1_000_000) : 2000).toFixed(2),
    modes: (modes.length ? modes : TRIP_MODES).join(","),
    outSlots: (outSlots.length ? outSlots : DEFAULT_OUT).join(","),
    backSlots: (backSlots.length ? backSlots : DEFAULT_BACK).join(","),
    minHours: Number.isFinite(minHours) ? Math.min(Math.max(minHours, 0), 60) : 20,
    sort: fd.get("sort") === "price" ? "price" : "value",
    notify: fd.get("notify") === "on",
  };
  await db.insert(tripSettings).values({ userId: user.id, ...values }).onConflictDoUpdate({ target: tripSettings.userId, set: values });
  revalidatePath("/", "layout");
}

/** «Обновить сейчас»: перезагрузить цены (не чаще раза в 10 минут). */
export async function refreshTripsNow() {
  const user = await requireUser();
  if (!canUseTrips(user.id)) return;
  const last = await lastTripRefresh();
  if (last && Date.now() - last.getTime() < 10 * 60 * 1000) return;
  await refreshTripDeals();
  revalidatePath("/", "layout");
}

// ---------- траты и бюджет ----------
/** Фото чека: уменьшенное на клиенте JPEG до ~400 КБ. */
async function receiptFrom(fd: FormData) {
  const f = fd.get("receipt");
  if (!(f instanceof File) || f.size === 0) return null;
  if (f.size > 1_500_000 || !/^image\/(jpeg|png|webp)$/.test(f.type)) return null;
  return { receipt: Buffer.from(await f.arrayBuffer()), receiptType: f.type };
}

export async function addSpending(fd: FormData) {
  const user = await requireUser();
  const amount = parseAmount(fd.get("amount"));
  if (amount == null || amount <= 0) return;
  const cat = str(fd, "category");
  const r = await receiptFrom(fd);
  await db.insert(spendings).values({
    ownerId: user.id,
    amount: amount.toFixed(2),
    currency: currency(fd),
    category: isCategory(cat) ? cat : "other",
    date: isoOrNull(fd, "date") ?? todayISO(),
    note: str(fd, "note").slice(0, 120) || null,
    ...(r ?? {}),
  });
  revalidatePath("/", "layout");
}

export async function updateSpending(fd: FormData) {
  const user = await requireUser();
  const amount = parseAmount(fd.get("amount"));
  if (amount == null || amount <= 0) return;
  const cat = str(fd, "category");
  const r = await receiptFrom(fd);
  await db
    .update(spendings)
    .set({
      amount: amount.toFixed(2),
      currency: currency(fd),
      category: isCategory(cat) ? cat : "other",
      date: isoOrNull(fd, "date") ?? todayISO(),
      note: str(fd, "note").slice(0, 120) || null,
      ...(r ?? {}),
    })
    .where(and(eq(spendings.id, str(fd, "id")), eq(spendings.ownerId, user.id)));
  revalidatePath("/", "layout");
  const back = str(fd, "back");
  if (back.startsWith("/spend")) redirect(back);
}

export async function deleteSpending(fd: FormData) {
  const user = await requireUser();
  await db.delete(spendings).where(and(eq(spendings.id, str(fd, "id")), eq(spendings.ownerId, user.id)));
  revalidatePath("/", "layout");
  const back = str(fd, "back");
  if (back.startsWith("/spend")) redirect(back);
}

export async function saveBudgets(fd: FormData) {
  const user = await requireUser();
  const cur = currency(fd);
  for (const [k, v] of fd.entries()) {
    if (!k.startsWith("limit_")) continue;
    const cat = k.slice(6);
    if (!isCategory(cat)) continue;
    const amount = parseAmount(v);
    if (amount == null || amount <= 0) {
      await db.delete(budgets).where(and(eq(budgets.ownerId, user.id), eq(budgets.category, cat)));
    } else {
      await db
        .insert(budgets)
        .values({ ownerId: user.id, category: cat, monthlyLimit: amount.toFixed(2), currency: cur })
        .onConflictDoUpdate({ target: [budgets.ownerId, budgets.category], set: { monthlyLimit: amount.toFixed(2), currency: cur } });
    }
  }
  revalidatePath("/", "layout");
}

// ---------- цели накоплений ----------
const GOAL_SOURCES = ["manual", "balance", "invest"] as const;
function goalFields(fd: FormData) {
  const target = parseAmount(fd.get("target"));
  const saved = parseAmount(fd.get("saved"));
  return {
    title: str(fd, "title").slice(0, 60),
    emoji: (str(fd, "emoji") || "🎯").slice(0, 8),
    target: target == null ? null : target.toFixed(2),
    saved: (saved ?? 0).toFixed(2),
    currency: currency(fd),
    source: pick(str(fd, "source"), GOAL_SOURCES, "manual"),
    deadline: isoOrNull(fd, "deadline"),
  };
}

export async function addGoal(fd: FormData) {
  const user = await requireUser();
  const f = goalFields(fd);
  if (!f.title || !f.target) return;
  await db.insert(savingsGoals).values({ ownerId: user.id, ...f, target: f.target });
  revalidatePath("/", "layout");
}

export async function updateGoal(fd: FormData) {
  const user = await requireUser();
  const f = goalFields(fd);
  if (!f.title || !f.target) return;
  await db
    .update(savingsGoals)
    .set({ ...f, target: f.target })
    .where(and(eq(savingsGoals.id, str(fd, "id")), eq(savingsGoals.ownerId, user.id)));
  revalidatePath("/", "layout");
}

/** «Отложить» — прибавить сумму к ручной цели. */
export async function depositToGoal(fd: FormData) {
  const user = await requireUser();
  const amount = parseAmount(fd.get("amount"));
  if (amount == null || amount === 0) return;
  await db
    .update(savingsGoals)
    .set({ saved: sql`${savingsGoals.saved} + ${amount.toFixed(2)}` })
    .where(and(eq(savingsGoals.id, str(fd, "id")), eq(savingsGoals.ownerId, user.id)));
  revalidatePath("/", "layout");
}

export async function deleteGoal(fd: FormData) {
  const user = await requireUser();
  await db.delete(savingsGoals).where(and(eq(savingsGoals.id, str(fd, "id")), eq(savingsGoals.ownerId, user.id)));
  revalidatePath("/", "layout");
}

// ---------- импорт выписки из банка ----------
export type ImportRow = { date: string; amount: number; currency: string; category: string; merchant: string; note: string; hash: string; remember: boolean };

/** Импорт списаний из CSV: дубли (тот же отпечаток) пропускаются, выбранные категории запоминаются по продавцу. */
export async function importSpendings(rows: ImportRow[], source: string) {
  const user = await requireUser();
  const clean = rows
    .slice(0, 2000)
    .filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.date) && Number.isFinite(r.amount) && r.amount !== 0 && r.hash);
  let added = 0;
  for (let i = 0; i < clean.length; i += 200) {
    const chunk = clean.slice(i, i + 200);
    const res = await db
      .insert(spendings)
      .values(
        chunk.map((r) => ({
          ownerId: user.id,
          date: r.date,
          amount: Math.abs(r.amount).toFixed(2),
          currency: /^[A-Z]{3}$/.test(r.currency) ? r.currency : "CZK",
          category: isCategory(r.category) ? r.category : "other",
          note: (r.merchant || r.note).slice(0, 120) || null,
          source: source.slice(0, 20),
          importHash: r.hash.slice(0, 300),
        })),
      )
      .onConflictDoNothing({ target: [spendings.ownerId, spendings.importHash] })
      .returning({ id: spendings.id });
    added += res.length;
  }
  const rules = new Map<string, string>();
  for (const r of clean) {
    if (!r.remember || !isCategory(r.category)) continue;
    const key = merchantKey(r);
    if (key) rules.set(key, r.category);
  }
  for (const [pattern, category] of rules) {
    await db
      .insert(categoryRules)
      .values({ ownerId: user.id, pattern, category })
      .onConflictDoUpdate({ target: [categoryRules.ownerId, categoryRules.pattern], set: { category } });
  }
  revalidatePath("/", "layout");
  return { added, skipped: clean.length - added };
}

/** PDF-выписка ČSOB → операции (разбор на сервере: в PDF нет таблицы, текст собирается по позициям). */
export async function parseStatementPdf(fd: FormData) {
  await requireUser();
  const f = fd.get("file");
  if (!(f instanceof File) || f.size === 0 || f.size > 8_000_000) return { rows: [], holder: "" };
  const { getDocumentProxy } = await import("unpdf");
  const { linesFromItems, parseCsobStatement, statementHolder } = await import("@/lib/csobPdf");
  const pdf = await getDocumentProxy(new Uint8Array(await f.arrayBuffer()));
  const lines: string[] = [];
  for (let p = 1; p <= Math.min(pdf.numPages, 60); p++) {
    const tc = await (await pdf.getPage(p)).getTextContent();
    lines.push(
      ...linesFromItems(
        (tc.items as { str?: string; transform?: number[]; width?: number }[])
          .filter((i) => typeof i.str === "string" && i.transform)
          .map((i) => ({ str: i.str!, x: i.transform![4], y: i.transform![5], w: i.width ?? 0 })),
      ),
    );
  }
  return { rows: parseCsobStatement(lines), holder: statementHolder(lines) };
}
