import { useSettingsStore, type ThemeChoice } from "../../store/settings";
import { Button } from "../ui";

const CHOICES: { id: ThemeChoice; label: string }[] = [
  { id: "auto", label: "Auto" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

// Used by the System drawer and by the component gallery, so every component
// can be looked at in both themes.
export function ThemePicker() {
  const theme = useSettingsStore((s) => s.theme);
  const setTheme = useSettingsStore((s) => s.setTheme);

  return (
    <div
      data-vc="theme-picker"
      role="group"
      aria-label="Theme"
      className="grid grid-cols-3 gap-2"
    >
      {CHOICES.map((c) => (
        <Button
          key={c.id}
          variant={c.id === theme ? "solid" : "outline"}
          aria-pressed={c.id === theme}
          onClick={() => setTheme(c.id)}
        >
          {c.label}
        </Button>
      ))}
    </div>
  );
}
