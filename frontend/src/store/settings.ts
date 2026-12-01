import { create } from "zustand";
import { persist } from "zustand/middleware";

/** "auto" follows the phone's light or dark setting. */
export type ThemeChoice = "auto" | "light" | "dark";

interface SettingsStore {
  vanName: string;
  setVanName: (v: string) => void;
  /** Saved per device. */
  theme: ThemeChoice;
  setTheme: (v: ThemeChoice) => void;
}

export const useSettingsStore = create<SettingsStore>()(
  persist(
    (set) => ({
      vanName: "Twitch",
      setVanName: (vanName) => set({ vanName }),
      // index.html applies the saved value before first paint; keep its
      // storage key and default in step with these.
      theme: "auto",
      setTheme: (theme) => set({ theme }),
    }),
    { name: "van-settings" },
  ),
);
