import type { MetadataRoute } from "next";
import { THEME_COLORS } from "@/components/app/theme-color";

/**
 * Web app manifest. Without one, iOS saves the exact URL being viewed as the home-screen app's
 * start URL and scopes the app to that path, so it reopens on an old week and shows Safari's bars
 * when you leave that path. `/week` redirects to the current week.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/week",
    name: "Weekly Planner",
    short_name: "Planner",
    description: "A weekly planning notebook with a Sunday AI planning call.",
    start_url: "/week",
    scope: "/",
    display: "standalone",
    background_color: THEME_COLORS.light,
    theme_color: THEME_COLORS.light,
    icons: [
      { src: "/icon.svg", sizes: "any", type: "image/svg+xml" },
      { src: "/apple-icon", sizes: "180x180", type: "image/png" },
    ],
  };
}
