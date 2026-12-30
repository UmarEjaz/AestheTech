"use client";

import { Toaster as SonnerToaster } from "sonner";
import { useTheme } from "next-themes";
import type { ReactElement } from "react";

/** How long a toast stays: long enough to read a sentence (hovering it keeps it open). Longer ones set their own. */
export const TOAST_MS = 5_000;

export function Toaster(): ReactElement {
  const { theme } = useTheme();

  return (
    <SonnerToaster
      theme={theme as "light" | "dark" | "system"}
      position="bottom-right"
      richColors
      closeButton
      toastOptions={{
        duration: TOAST_MS,
        classNames: {
          toast:
            "group toast group-[.toaster]:bg-background group-[.toaster]:text-foreground group-[.toaster]:border-border group-[.toaster]:shadow-lg",
          description: "group-[.toast]:text-muted-foreground",
          actionButton:
            "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
          cancelButton:
            "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
          // Close-button position (top-right of the toast; on hover with a mouse, always on touch) lives in app/globals.css.
        },
      }}
    />
  );
}
