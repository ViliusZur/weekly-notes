"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

function isStandalone() {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function localDay(time: number) {
  const date = new Date(time);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/**
 * iOS often resumes a home-screen app instead of relaunching it, so the start URL alone doesn't
 * bring you back to this week. When the app comes back on a later day than it was last used
 * (overnight, or into a new week), go to the current week. A same-day switch stays put.
 */
export function ResumeToCurrentWeek() {
  const router = useRouter();

  useEffect(() => {
    if (!isStandalone()) return;
    let lastActive = Date.now();

    function onShow() {
      if (localDay(lastActive) !== localDay(Date.now())) router.replace("/week");
      lastActive = Date.now();
    }
    function onVisibilityChange() {
      if (document.visibilityState === "visible") onShow();
      else lastActive = Date.now();
    }
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) onShow();
    }
    function onPageHide() {
      lastActive = Date.now();
    }

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [router]);

  return null;
}
