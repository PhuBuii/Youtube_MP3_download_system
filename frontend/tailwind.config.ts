import type { Config } from "tailwindcss";

// Colours come from CSS variables (see styles.css) so light/dark share one class set.
const token = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["Inter", "ui-sans-serif", "system-ui", "sans-serif"],
      },
      colors: {
        bg: token("bg"),
        card: token("card"),
        fg: token("fg"),
        muted: token("muted"),
        line: token("line"),
        subtle: token("subtle"),
        primary: token("primary"),
        "primary-fg": token("primary-fg"),
        accent: token("accent"),
        ok: token("ok"),
        warn: token("warn"),
        danger: token("danger"),
      },
    },
  },
  plugins: [],
} satisfies Config;
