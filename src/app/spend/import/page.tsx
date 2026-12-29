import { eq } from "drizzle-orm";
import BankImport from "@/components/BankImport";
import PageHeader from "@/components/PageHeader";
import { BackLink, Card } from "@/components/ui";
import { db } from "@/db";
import { categoryRules } from "@/db/schema";
import { getI18n } from "@/i18n/server";
import { requireUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function ImportPage() {
  const user = await requireUser();
  const { t, intl } = await getI18n();
  const rules = await db.select().from(categoryRules).where(eq(categoryRules.ownerId, user.id));
  return (
    <>
      <BackLink href="/spend" label={t.sp.title} />
      <PageHeader title={`📄 ${t.imp.title}`} subtitle={t.imp.hint} />
      <div className="space-y-4 px-4">
        <Card>
          <h2 className="mb-1 text-sm font-semibold">{t.imp.howTitle}</h2>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-slate-600">
            {t.imp.how.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </Card>
        <BankImport
          rules={Object.fromEntries(rules.map((r) => [r.pattern, r.category]))}
          cats={t.cat}
          locale={intl}
          labels={{
            pick: t.imp.pick,
            parsed: t.imp.parsed,
            none: t.imp.none,
            showIncome: t.imp.showIncome,
            import: t.imp.import,
            done: t.imp.done,
            again: t.imp.again,
            all: t.imp.all,
            remember: t.imp.remember,
          }}
        />
      </div>
    </>
  );
}
