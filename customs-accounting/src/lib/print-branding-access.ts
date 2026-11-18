import type { AuthUser } from "@/lib/auth-context";
import { canChangeSettingsField, parseSettingsAccess } from "@/lib/settings-access-policy";

export function getPrintBrandingAccess(user: AuthUser | null, managerPolicy: unknown) {
  const denied = { logo: false, watermark: false, stamp: false };
  if (!user || user.role === "client") return denied;
  if (user.role !== "admin") {
    const granted = user.permissions?.canTogglePrintBranding === true;
    return { logo: granted, watermark: granted, stamp: granted };
  }

  try {
    const policy = parseSettingsAccess(managerPolicy);
    return {
      logo: canChangeSettingsField(policy, "logoBase64"),
      stamp: canChangeSettingsField(policy, "stampBase64"),
      watermark: canChangeSettingsField(policy, "watermarkBase64")
        && canChangeSettingsField(policy, "showWatermark"),
    };
  } catch {
    return denied;
  }
}
