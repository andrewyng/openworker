// Vitest global setup: initialize i18n synchronously so t() resolves inside
// components under test. Uses the English resources so existing English
// assertions keep working; without this, t("key") renders the key literal.
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en.json";

// Node >= 25 ships a built-in `localStorage`/`sessionStorage` global (undefined without
// --localstorage-file). Vitest's jsdom env skips window keys that already exist on the
// global, so jsdom's Storage never lands there and every storage call throws. Re-point
// both at jsdom's. A no-op on Node 20/22 (CI), where they are already jsdom's.
const jsdomWindow = (globalThis as { jsdom?: { window: Window } }).jsdom?.window;
if (jsdomWindow) {
  for (const key of ["localStorage", "sessionStorage"] as const) {
    if (globalThis[key] !== jsdomWindow[key]) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value: jsdomWindow[key],
      });
    }
  }
}

i18n.use(initReactI18next).init({
  resources: { en: { translation: en } },
  lng: "en",
  fallbackLng: "en",
  interpolation: { escapeValue: false },
  returnNull: false,
});
