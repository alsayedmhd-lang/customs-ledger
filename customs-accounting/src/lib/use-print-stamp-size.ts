import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/lib/auth-context";
import { savePrintLogoAdjustment, useCompanySettings, type PrintTemplate, type PrintSizeOffsetField } from "@/lib/company-settings-context";

export function usePrintStampSize(template: PrintTemplate, allowed: boolean, isAR: boolean) {
  return usePrintImageSize(template, "stamp", allowed, isAR);
}

export function usePrintImageSize(template: PrintTemplate, kind: "logo" | "stamp", allowed: boolean, isAR: boolean) {
  const { token } = useAuth();
  const { settings, setSettings } = useCompanySettings();
  const isLogo = kind === "logo";
  const field: PrintSizeOffsetField = isLogo ? `${template}LogoSizeOffset` : `${template}StampSizeOffset`;
  const base = isLogo ? (template === "invoice" ? settings.logoSize || 45 : settings.logoSize ?? 80)
    : settings.invoiceStampSize ?? 150;
  const savedOffset = settings[field] ?? 0;
  const attribute = isLogo ? "data-resizable-print-logo" : "data-resizable-print-stamp";
  const [preview, setPreview] = useState<number>();
  const [failed, setFailed] = useState(false);
  const requested = useRef<number | undefined>(undefined);
  const displayed = useRef<number | undefined>(undefined);
  const saving = useRef(false);
  const enabled = allowed && !!token;

  useEffect(() => {
    if (!enabled || !token) return;
    const authToken = token;
    async function save() {
      saving.current = true;
      try {
        while (requested.current !== undefined) {
          const size = requested.current;
          requested.current = undefined;
          const result = await savePrintLogoAdjustment(field, size, authToken);
          setSettings((current) => ({ ...current, ...result }));
        }
      } catch {
        requested.current = undefined;
        setFailed(true);
      } finally {
        saving.current = false;
        displayed.current = undefined;
        setPreview(undefined);
      }
    }
    function wheel(event: WheelEvent) {
      if (!event.ctrlKey || !event.deltaY || !(event.target instanceof Element)
          || !event.target.closest(`[${attribute}]`)) return;
      event.preventDefault();
      event.stopPropagation();
      const current = displayed.current ?? savedOffset;
      const min = Math.max(-200, Math.min(0, 40 - base));
      const max = Math.min(200, Math.max(0, 200 - base));
      const size = Math.max(min, Math.min(max, current + (event.deltaY < 0 ? 2 : -2)));
      if (size === current) return;
      requested.current = size;
      displayed.current = size;
      setPreview(size);
      setFailed(false);
      if (!saving.current) void save();
    }
    window.addEventListener("wheel", wheel, { capture: true, passive: false });
    return () => window.removeEventListener("wheel", wheel, true);
  }, [attribute, enabled, field, token, base, savedOffset, setSettings]);

  return {
    size: base + (preview ?? savedOffset),
    offset: preview ?? savedOffset,
    enabled,
    error: failed ? (isLogo
      ? (isAR ? "تعذر حفظ حجم الشعار" : "Could not save logo size")
      : (isAR ? "تعذر حفظ حجم الختم" : "Could not save stamp size")) : "",
    props: {
      [attribute]: enabled ? "" : undefined,
      title: enabled ? (isLogo
        ? (isAR ? "Ctrl + عجلة الماوس لتغيير حجم الشعار" : "Ctrl + mouse wheel to resize the logo")
        : (isAR ? "Ctrl + عجلة الماوس لتغيير حجم الختم" : "Ctrl + mouse wheel to resize the stamp")) : undefined,
    },
  };
}
