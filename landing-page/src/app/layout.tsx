import type { Metadata } from "next";
import { IBM_Plex_Mono, Rubik } from "next/font/google";
import localFont from "next/font/local";
import type { ReactNode } from "react";
import { themeBootScript } from "@/components/themeBoot";
import "./globals.css";

// Body font: Rubik.
const rubik = Rubik({
  subsets: ["latin"],
  weight: ["400", "500", "700"],
  style: ["normal", "italic"],
  variable: "--font-rubik",
  display: "swap",
});

const busterBlock = localFont({
  src: "./fonts/BusterBlock.woff2",
  variable: "--font-buster-block",
  display: "block",
  weight: "400",
  fallback: ["Impact", "Haettenschweiler", "Arial Narrow Bold", "sans-serif"],
});

const mono = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-ibm-plex-mono",
  display: "swap",
});

export const metadata: Metadata = {
  metadataBase: new URL("https://bugbuster.app"),
  twitter: { card: "summary_large_image" },
  title: "BugBuster — Error monitoring that folds the storm",
  description:
    "Open-source, self-hosted error monitoring. BugBuster groups repeated errors inside your app, links issues to request logs, and runs on infrastructure you control.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${rubik.variable} ${busterBlock.variable} ${mono.variable}`} suppressHydrationWarning>
      <head>
        {/* Applies the saved/system theme before first paint (no flash). */}
        <script dangerouslySetInnerHTML={{ __html: themeBootScript }} />
      </head>
      <body id="top" suppressHydrationWarning>
        {children}
        {/* Scanline layer for the theme-switch glitch; only shown mid-transition. */}
        <div className="glitch-scan" aria-hidden="true" />
      </body>
    </html>
  );
}
