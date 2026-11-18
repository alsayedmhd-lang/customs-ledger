import { useRef, useState, type ComponentPropsWithoutRef } from "react";
import { useAuth } from "@/lib/auth-context";
import { savePrintLogoAdjustment, useCompanySettings, type PrintTemplate } from "@/lib/company-settings-context";
import { usePrintImageSize } from "@/lib/use-print-stamp-size";

export type PrintLogoProps = Pick<ComponentPropsWithoutRef<"img">, "style" | "title"> & {
  "data-resizable-print-logo"?: string;
};

export function usePrintLogoAdjustment(template: PrintTemplate, allowed: boolean, isAR: boolean) {
  const { token } = useAuth();
  const { settings, setSettings } = useCompanySettings();
  const field = `${template}LogoOffset` as const;
  const size = usePrintImageSize(template, "logo", allowed, isAR);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const savingRef = useRef(false);
  const position = settings[field] ?? 0;
  const enabled = allowed && Boolean(token);

  async function move(delta: number) {
    if (!enabled || !token || savingRef.current) return;
    const next = Math.max(-200, Math.min(200, position + delta));
    savingRef.current = true;
    setSaving(true);
    setError(false);
    try {
      const result = await savePrintLogoAdjustment(field, next, token);
      setSettings((current) => ({ ...current, ...result }));
    } catch {
      setError(true);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const logoProps: PrintLogoProps = {
    ...size.props,
    style: { height: size.size, transform: `translateY(${(settings.logoHeight ?? 0) - position}px)` },
  };
  const controls = enabled ? (
    <div className="flex items-center gap-2 text-sm">
      <span>{isAR ? "موضع الشعار" : "Logo position"}</span>
      <button type="button" className="rounded border bg-white px-2 disabled:opacity-50"
        disabled={saving || position <= -200} onClick={() => void move(-1)}
        aria-label={isAR ? "إنزال الشعار" : "Lower logo"}>↓</button>
      <output dir="ltr" aria-live="polite">{position}</output>
      <button type="button" className="rounded border bg-white px-2 disabled:opacity-50"
        disabled={saving || position >= 200} onClick={() => void move(1)}
        aria-label={isAR ? "رفع الشعار" : "Raise logo"}>↑</button>
      <span>{isAR ? "حجم الشعار" : "Logo size"}</span>
      <output dir="ltr" aria-live="polite">{size.offset}</output>
      {(error || size.error) && <span role="alert" className="text-red-700">
        {error ? (isAR ? "تعذر حفظ موضع الشعار" : "Could not save logo position") : size.error}
      </span>}
    </div>
  ) : null;

  return { logoProps, controls, size: size.size };
}

export function PrintStampSizeCounter({ isAR, offset }: { isAR: boolean; offset: number }) {
  return (
    <div className="flex items-center gap-2 text-sm">
      <span>{isAR ? "حجم الختم" : "Stamp size"}</span>
      <output dir="ltr" aria-live="polite">{offset}</output>
    </div>
  );
}
