"use client";

import { useEffect, useRef, useState } from "react";
import { links } from "@/app/links";
import { Brand } from "./Brand";
import { ThemeToggle } from "./ThemeToggle";

type Menu = { label: string; columns: 1 | 2; groups: { title?: string; items: [string, string][] }[] };

const menus: Menu[] = [
  {
    label: "Platform",
    columns: 2,
    groups: [
      {
        title: "Products",
        items: [
          ["Error Monitoring", "#value-prop"],
          ["SDK-side Grouping", "#steps"],
          ["Logs", "#value-prop"],
          ["Tracing", "#value-prop"],
          ["Email Alerts", "#steps"],
          ["The Agent", links.deploying],
        ],
      },
      {
        title: "SDKs & API",
        items: [
          ["Node.js", links.node],
          ["Python", links.python],
          ["REST API", links.api],
          ["AI Agent Setup", links.aiAgent],
        ],
      },
    ],
  },
  {
    label: "Solutions",
    columns: 2,
    groups: [
      {
        items: [
          ["Web / Full Stack Development", links.node],
          ["Python Services", links.python],
          ["Background Workers", links.python],
          ["Serverless / PaaS", links.deploying],
          ["Self-hosting", links.selfHost],
          ["Multi-service Tracing", links.architecture],
          ["Release Tracking", links.node],
          ["Error Storms", "#steps"],
          ["Architecture", links.architecture],
          ["Runbook", links.runbook],
          ["Glossary", links.glossary],
          ["All SDKs", links.repository],
        ],
      },
    ],
  },
  {
    label: "Resources",
    columns: 2,
    groups: [
      {
        title: "Learn",
        items: [
          ["Docs", links.node],
          ["Architecture", links.architecture],
          ["Glossary", links.glossary],
          ["Contributing", links.contributing],
        ],
      },
      {
        title: "Support",
        items: [
          ["GitHub Issues", links.issues],
          ["Security Policy", links.security],
          ["License", links.license],
        ],
      },
    ],
  },
];

function Chevron() {
  return (
    <svg className="chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M6 3.5L10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function Nav() {
  const [open, setOpen] = useState<string | null>(null);
  const [mobile, setMobile] = useState(false);
  const closeTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(null);
        setMobile(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const enter = (label: string) => {
    window.clearTimeout(closeTimer.current);
    setOpen(label);
  };
  const leave = () => {
    closeTimer.current = window.setTimeout(() => setOpen(null), 120);
  };

  return (
    <header className="site-header">
      <div className="header-inner">
        <Brand />

        <nav aria-label="Primary" className={`primary-nav${mobile ? " is-open" : ""}`}>
          <ul className="nav-list" onPointerLeave={(event) => {
            if (event.pointerType === "mouse" && !mobile) leave();
          }}>
            {menus.map((menu) => {
              const isOpen = open === menu.label;
              return (
                <li
                  key={menu.label}
                  className={`nav-item${isOpen ? " is-open" : ""}`}
                  onPointerEnter={(event) => {
                    if (event.pointerType === "mouse" && !mobile) enter(menu.label);
                  }}
                >
                  <button
                    type="button"
                    className="nav-trigger"
                    aria-expanded={isOpen}
                    onClick={() => setOpen(isOpen ? null : menu.label)}
                  >
                    <span>{menu.label}</span>
                    <Chevron />
                  </button>
                  {isOpen && (
                    <div className="nav-panel">
                      <div className={`nav-panel-grid cols-${menu.columns}`}>
                        {menu.groups.map((group, gi) => (
                          <div key={gi} className={group.title ? "nav-group" : "nav-group flat"}>
                            {group.title && <p>{group.title}</p>}
                            <ul>
                              {group.items.map(([label, href]) => (
                                <li key={label}>
                                  <a href={href} onClick={() => { setOpen(null); setMobile(false); }}>{label}</a>
                                </li>
                              ))}
                            </ul>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
            <li className="nav-item"><a className="nav-link" href={links.demo}>Live demo</a></li>
            <li className="nav-item"><a className="nav-link" href={links.node}>Docs</a></li>
            <li className="nav-item"><a className="nav-link" href={links.repository}>GitHub</a></li>
            <li className="nav-item"><a className="nav-link" href={links.dashboard}>Sign in</a></li>
          </ul>
        </nav>

        <div className="nav-right">
          <a className="nav-link hide-md" href={links.selfHost}>Self-host it</a>
          <ThemeToggle />
          <a className="cta cta--primary cta--pink cta--nav" href="#install"><span className="cta-face">Get started</span></a>
          <button
            type="button"
            className="menu-toggle"
            aria-label={mobile ? "Close menu" : "Open menu"}
            aria-expanded={mobile}
            onClick={() => setMobile(!mobile)}
          >
            <span /><span /><span />
          </button>
        </div>
      </div>
    </header>
  );
}
