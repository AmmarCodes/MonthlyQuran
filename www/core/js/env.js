window.env = {
  isExtension:
    typeof chrome !== "undefined" && !!chrome.runtime && !!chrome.runtime.id,
  isMobile: !!(window.Capacitor && window.Capacitor.isNative),
  isWeb:
    !(
      typeof chrome !== "undefined" &&
      !!chrome.runtime &&
      !!chrome.runtime.id
    ) && !(window.Capacitor && window.Capacitor.isNative),
  version: "1.5.2",
  supabase: {
    url: "https://ayrqrfmcstofopgkfeny.supabase.co",
    anonKey: "sb_publishable_eQtd2re4E1-wuyECOy5oRA_AKGRXM59",
    table: "monthly_quran_user_data",
    authEnabled: true,
    rowId: "default",
  },
};
