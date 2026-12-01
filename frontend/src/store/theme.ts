import { create } from "zustand";
import { token } from "../lib/tokens";
import { useSettingsStore } from "./settings";

// The theme actually showing, after "auto" is resolved. Anything that reads a
// color from JavaScript (the charts) subscribes, so it redraws on a change.
export const useThemeStore = create<{ resolved: "light" | "dark" }>(() => ({
  resolved: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
}));

// Call once at startup. Follows the saved choice and, on "auto", the phone.
export function startTheme() {
  const phoneDark = window.matchMedia("(prefers-color-scheme: dark)");

  const apply = () => {
    const choice = useSettingsStore.getState().theme;
    const dark = choice === "dark" || (choice === "auto" && phoneDark.matches);
    const resolved = dark ? "dark" : "light";
    document.documentElement.dataset.theme = resolved;
    // The browser's own bar takes the page color.
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", token("page"));
    useThemeStore.setState({ resolved });
  };

  phoneDark.addEventListener("change", apply);
  useSettingsStore.subscribe(apply);
  apply();
}
