/* eslint-disable @next/next/no-img-element */
import { AgentsBoard } from "@/components/AgentsBoard";
import { AnimatedArt } from "@/components/AnimatedArt";
import { Art } from "@/components/Art";
import { ClosingTitle } from "@/components/ClosingTitle";
import { Cta } from "@/components/Cta";
import { Install } from "@/components/Install";
import { LogoRiver } from "@/components/LogoRiver";
import { Nav } from "@/components/Nav";
import "./showcase.css";
import { Steps } from "@/components/Steps";
import { TextFit } from "@/components/TextFit";
import { links } from "./links";

const cutout = (name: string) => `/images/cutouts/${name}.webp`;
const footerCols = [
  { title: "Company", items: [["About", links.repository], ["Blog", links.repository], ["Contributing", links.contributing], ["Contact Us", links.issues], ["Trust", links.security]] },
  { title: "Platform", items: [["Error Monitoring", "#value-prop"], ["Logs", "#value-prop"], ["SDK Grouping", "#steps"], ["Tracing", links.architecture], ["Email Alerts", "#steps"], ["The Agent", links.deploying], ["Self-hosting", links.selfHost], ["REST API", links.api], ["Integrations", links.repository]] },
  { title: "Solutions", items: [["Web / Full Stack Development", links.node], ["Python Services", links.python], ["Background Workers", links.python], ["Serverless / PaaS", links.deploying], ["Multi-service Tracing", links.architecture], ["Release Tracking", links.node], ["Self-hosted Monitoring", links.selfHost]] },
  { title: "Get Help", items: [["Docs", links.node], ["Runbook", links.runbook], ["Glossary", links.glossary], ["GitHub Issues", links.issues], ["Dev Resources", links.contributing]] },
];

export default function Home() {
  return (
    <>
      <a className="skip-link" href="#main-content">Skip to content</a>
      <Nav />

      <main id="main-content">
        {/* ───────────── Hero ───────────── */}
        <section className="section hero" id="hero" aria-labelledby="hero-title">
          <div className="container hero-grid">
            <h1 id="hero-title" className="hero-title">
              <TextFit className="hero-l1">Bug</TextFit>
              <div className="hero-l2-row">
                <TextFit className="hero-l2">
                  Buster
                  <img className="hero-bug marketing" src={cutout("zapped-bug")} alt="" width={800} height={904} draggable={false} />
                </TextFit>
              </div>
            </h1>
            <div className="hero-ctas">
              <p>A thousand repeats of the same error land in <em>one issue</em>, with the logs to match.</p>
              <div className="hero-buttons">
                <Cta href={links.demo} variant="pink" size="lg">Try the live demo</Cta>
                <Cta href="#install" variant="yellow" size="lg">Set it up</Cta>
              </div>
            </div>
            <Art className="hero-art marketing" src={cutout("beetle-console")} alt="" width={4290} height={1935} priority sizes="(min-width: 1024px) 80rem, 100vw" />
          </div>
        </section>

        <LogoRiver />
        <Steps />

        <section className="crew" id="agents" aria-labelledby="agents-title">
          <div className="container">
            <div className="crew-intro">
              <h2 id="agents-title">Hot on<br />the trace.</h2>
              <AnimatedArt className="hound">
                <Art src={cutout("trace-hound")} alt="" width={1150} height={575} />
              </AnimatedArt>
            </div>
            <div className="crew-options">
              <article>
                <h3>Bring your coding agent</h3>
                <p>Give your agent a trail to follow, from a production error to its stack trace, request logs and release.</p>
                <Cta href={links.aiAgent} variant="secondary">Connect an agent</Cta>
              </article>
              <article>
                <h3>Run the BugBuster Agent</h3>
                <p>Run one Agent per host to batch events from your services, compress them and retry failed deliveries.</p>
                <Cta href={links.deploying} variant="secondary">Deploy the Agent</Cta>
              </article>
            </div>
            <details className="crew-map">
              <summary>Explore the agent connections</summary>
              <div className="agents-board-wrap"><AgentsBoard /></div>
            </details>
          </div>
        </section>

        <section className="section install-section" id="install" aria-labelledby="install-title">
          <div className="container install-grid">
            <div className="install-left">
              <h2 id="install-title" className="dlig">Wire it up.</h2>
              <p className="install-lead">Choose your stack and copy the setup code into your app.</p>
              <Install />
              <div>
                <Cta href={links.selfHost} variant="pink">Self-host BugBuster</Cta>
              </div>
            </div>
            <div className="install-deco marketing fx-timeline" aria-hidden="true">
              {/* The whole group sinks to the section's bottom as you scroll; inside it the crate
                  sinks further, so the code scroll appears to unroll out of the crate. */}
              <div className="deco-rig fx fx-path">
                <div className="deco-stack">
                  <Art className="deco-script fx" src={cutout("script")} alt="" width={1000} height={950} sizes="52vw" />
                  <Art className="deco-crate fx fx-path" src={cutout("crate")} alt="" width={1000} height={950} sizes="52vw" />
                  <div className="deco-magnifier fx fx-path">
                    <Art src={cutout("magnifier")} alt="" width={1533} height={1457} sizes="52vw" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section className="vault" id="security" aria-labelledby="security-title">
          <div className="container vault-layout">
            <AnimatedArt className="vault-art">
              <Art src={cutout("server-vault")} alt="" width={1150} height={1150} />
            </AnimatedArt>
            <div>
              <h2 id="security-title">Your bugs.<br />Your servers.</h2>
              <p>Host BugBuster on your own infrastructure. Each organization gets a separate database, and you can revoke API keys one service at a time.</p>
              <Cta href={links.security} variant="secondary">Security policy</Cta>
              <a href={links.issues}>Contact us ↗</a>
            </div>
          </div>
        </section>
        <section className="closing" aria-labelledby="closing-title">
          <div className="container">
            <ClosingTitle />
            <div className="closing-actions">
              <Cta href="#install" variant="pink" size="lg">Set it up</Cta>
              <Cta href={links.selfHost} variant="yellow" size="lg">Self-host it</Cta>
            </div>
          </div>
        </section>
      </main>

      <footer className="footer">
        <div className="footer-main">
          <div className="footer-container">
            <nav className="footer-cols" aria-label="Footer">
              {footerCols.map((col) => (
                <div key={col.title}>
                  <h3>{col.title}</h3>
                  <ul>
                    {col.items.map(([label, href]) => (
                      <li key={label}><a href={href}>{label}</a></li>
                    ))}
                  </ul>
                </div>
              ))}
            </nav>
            <div className="footer-bottom">
              <Art className="footer-dog" src={cutout("rufus-dog")} alt="Rufus the dog" width={304} height={196} sizes="12rem" />
              <div className="footer-center">
                <div className="footer-center-links">
                  <a href={links.license}>License</a>
                  <a href={links.security}>Security policy</a>
                  <a href={links.contributing}>Contributing</a>
                  <span className="footer-social">
                    <a href={links.repository} aria-label="GitHub">
                      <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" /></svg>
                    </a>
                  </span>
                </div>
                <p>© {new Date().getFullYear()} • BugBuster is MIT licensed open-source software.</p>
              </div>
              <a className="back-top" href="#top">Back to top ↑</a>
            </div>
            <TextFit className="footer-wordmark">
              <span>Bug</span><span>Buster</span>
            </TextFit>
          </div>
        </div>
      </footer>
    </>
  );
}
