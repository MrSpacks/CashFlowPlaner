"use client";

import { useState } from "react";
import { inputCls } from "@/components/ui";

/** Поле пароля с кнопкой «показать» — чтобы видеть, что набрано (опечатки на телефоне). */
export default function PasswordInput({ autoComplete, minLength = 8 }: { autoComplete: string; minLength?: number }) {
  const [show, setShow] = useState(false);
  return (
    <div className="relative">
      <input
        id="password"
        name="password"
        type={show ? "text" : "password"}
        required
        minLength={minLength}
        autoComplete={autoComplete}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        className={`${inputCls} pr-12`}
      />
      <button
        type="button"
        onClick={() => setShow((v) => !v)}
        aria-label={show ? "Skrýt heslo" : "Zobrazit heslo"}
        className="absolute inset-y-0 right-0 flex w-12 items-center justify-center text-lg text-slate-400"
      >
        {show ? "🙈" : "👁️"}
      </button>
    </div>
  );
}
