// Display names for registrar keys, shared by every page that shows one.

export const REGISTRAR_LABELS: Record<string, string> = {
  kfintech: "KFintech",
  mufg: "MUFG Intime",
  linkintime: "Link Intime",
  bigshare: "Bigshare",
  integratedregistry: "Integrated Registry",
  skyline: "Skyline",
  purva: "Purva Sharegistry",
  maashitla: "Maashitla",
};

/** Display name for a registrar key; unknown keys are shown as given. */
export function registrarLabel(key: string): string {
  return REGISTRAR_LABELS[key] ?? key;
}
