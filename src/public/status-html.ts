import { cleanText, escapeHtml } from "../lib/text";
import { utcText } from "../lib/time";
import type { DayLevel, PublicDay, PublicIncident, PublicService, StatusPage } from "../services/status-page";
import { headline, incidentTitle, outcomeText, percent, STAGES, STATES } from "./status-words";

/*
 * The status page as HTML: no script, nothing loaded, readable without colour or hover. Every text goes
 * through `escapeHtml`, in element content and attributes alike, and none is read as Markdown or a link.
 * No `style` attributes: the policy allows the one <style> by its hash and nothing else.
 */

/** Light, and dark by the visitor's setting. Fonts are named, not loaded. */
const STYLE = `
:root{color-scheme:light dark;--bg:#FAFAF8;--card:#FFF;--ink:#071E39;--muted:#4E5F73;--line:#E4E4DF;--soft:#ECECE8;
--banner:#071E39;--edge:#071E39;--up:#00705F;--up-bg:#CDF5E1;--down:#B3261E;--down-bg:#FDE4DF;--warn:#8A5300;--warn-bg:#FFEFC7;--off:#4E5F73;--off-bg:#ECECE8;
--good:#00B99C;--minor:#8A5300;--major:#B3261E;--none:#D5D5CF}
@media(prefers-color-scheme:dark){:root{--bg:#071E39;--card:#0E2A4A;--ink:#FFF7E9;--muted:#9DB0C4;--line:#0E2A4A;--soft:#1D3A5C;
--banner:#0E2A4A;--edge:#1D3A5C;--up:#00B99C;--up-bg:none;--down:#FF8A7A;--down-bg:none;--warn:#FFEFC7;--warn-bg:none;--off:#9DB0C4;--off-bg:none;
--minor:#FFEFC7;--major:#FF8A7A;--none:#2B4A6E}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow-wrap:anywhere}
.page{max-width:808px;min-height:100vh;min-height:100dvh;margin:0 auto;padding:36px 24px 48px;display:flex;flex-direction:column;gap:28px}
h1,.title{font-family:"Space Grotesk",Inter,system-ui,sans-serif;font-weight:600}
p,h1,h2,h3,ul,ol{margin:0;padding:0}
ul,ol{list-style:none}
header{display:flex;flex-direction:column;gap:12px}
main{display:flex;flex-direction:column;gap:inherit}
.name{display:flex;gap:12px;align-items:center}
.name svg{flex:none;width:40px;height:40px;border-radius:10px}
.title{font-size:20px}
.muted{color:var(--muted)}
.text{white-space:pre-line}
.mono{font-family:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}
.banner{padding:24px 26px;border:1px solid var(--edge);border-radius:12px;background:var(--banner);color:#FFF7E9;display:flex;flex-direction:column;gap:8px}
.banner h1{font-size:30px;line-height:1.25;letter-spacing:-.01em}
.banner .muted{color:#9DB0C4}
.chip{display:inline-flex;align-items:center;flex:none;height:24px;padding:0 10px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}
.banner .chip{align-self:flex-start;background:#FFEFC7;color:#071E39}
.banner.down .chip{background:#FF8A7A}
h2{margin:0 0 8px;font-size:12px;font-weight:600;color:var(--muted);letter-spacing:.04em;text-transform:uppercase}
.card{border:1px solid var(--line);border-radius:10px;background:var(--card)}
.card>li{padding:16px 20px;border-bottom:1px solid var(--soft);display:flex;flex-direction:column;gap:10px}
.card>li:last-child{border-bottom:0}
.row{display:flex;gap:4px 12px;align-items:center;justify-content:space-between}
h3{min-width:0;font-size:15px;font-weight:600}
.facts{flex:none;display:flex;gap:12px;align-items:center}
.operational{background:var(--up-bg);color:var(--up)}
.chip.down{background:var(--down-bg);color:var(--down)}
.degraded{background:var(--warn-bg);color:var(--warn)}
.maintenance,.no_data{background:var(--off-bg);color:var(--off)}
.bar{display:flex;gap:2px;height:26px}
.bar li{position:relative;flex:1 1 0;min-width:0;background:var(--good)}
.bar .minor{background:var(--minor)}
.bar .major{background:var(--major)}
.bar .none{background:var(--none)}
.ends{display:flex;justify-content:space-between;margin-top:6px;font-size:12.5px;color:var(--muted)}
.hide{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.wrap{flex-wrap:wrap;align-items:baseline}
.updates{display:flex;flex-direction:column;gap:10px}
.more{margin-top:8px;font-size:12.5px}
footer{margin-top:auto;display:flex;gap:8px;align-items:center;justify-content:center;font-size:12.5px;color:var(--muted)}
footer svg{width:20px;height:20px;border-radius:5px}
footer a{color:inherit}
@media(max-width:640px){
.page{padding:28px 18px 24px;gap:22px}
.name svg{width:34px;height:34px;border-radius:9px}
.title{font-size:18px}
.banner{padding:18px;gap:6px}
.banner h1{font-size:26px}
.card>li{padding:14px 16px;gap:8px}
.bar{height:18px;gap:1px}
}
@media(prefers-color-scheme:dark){.banner.down{border-color:#FF8A7A}.card .chip{height:auto;padding:0;font-size:13px}}
@media(forced-colors:active){.bar li{forced-color-adjust:none}}
`;

let hash: Promise<string> | undefined;
/** For the policy. The digest is made once in the life of an isolate, on first use. */
export const styleHash = (): Promise<string> =>
  (hash ??= crypto.subtle.digest("SHA-256", new TextEncoder().encode(STYLE)).then((digest) => `sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`));

const BIRD = `<path fill="#CDF5E1" d="M0 0h1254v1254H0z"/>\
<path fill="#071E39" d="M198 585C220 372 397 205 612 205C766 205 897 293 961 429L1122 541L1000 597L920 729L565 905L259 776Z"/>\
<path fill="#00B99C" d="M198 585C346 565 497 651 578 776L510 929L424 1002C275 925 182 759 198 585Z"/>\
<path fill="#FFF7E9" d="M424 1002C513 768 747 630 1000 597C1015 847 832 1048 600 1048C536 1048 476 1030 424 1002Z"/>\
<path fill="#00B99C" d="M844 591C851 519 895 449 961 429L1122 541Z"/><circle cx="673" cy="432" r="54.5" fill="#FFF7E9"/>`;
const LOGO = `<svg viewBox="0 0 1254 1254" aria-hidden="true">${BIRD}</svg>`;
const ICON = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1254 1254">${BIRD}</svg>`)}`;

const time = (at: string): string => `<time datetime="${escapeHtml(at)}">${escapeHtml(utcText(at))}</time>`;

/** "17 Dec 2026" */
const dayText = (day: string): string => utcText(`${day}T00:00:00.000Z`).split(",")[0]!;
const LEVELS: Record<DayLevel, string> = { good: "no downtime", minor: "some downtime", major: "outage", none: "no data" };

function dayItem({ day, uptime, level }: PublicDay): string {
  const text = escapeHtml(`${dayText(day)}: ${uptime === null ? "" : `${percent(uptime)}, `}${LEVELS[level]}`);
  return `<li class="${level}" title="${text}"><span class="hide">${text}</span></li>`;
}

function serviceItem({ name, state, uptime_90d, days }: PublicService): string {
  const figure = uptime_90d === null ? "" : `<span class="mono muted"><span class="hide">Uptime </span>${percent(uptime_90d)}</span>`;
  const bar = days.length ? `<ol class="bar" aria-label="${escapeHtml(name)}, day by day, oldest first">${days.map(dayItem).join("")}</ol>` : "";
  return `<li><div class="row"><h3>${escapeHtml(name)}</h3><span class="facts">${figure}<span class="chip ${state}">${STATES[state]}</span></span></div>${bar}</li>`;
}

const updateText = ({ stage, body, at }: PublicIncident["updates"][number]): string =>
  `<span class="mono muted">${time(at)}</span> <strong>${STAGES[stage]}.</strong> <span class="text">${escapeHtml(body)}</span>`;

function incidentItem(incident: PublicIncident): string {
  const open = incident.closed_at === null;
  const updates = incident.updates.map((update) => `<li>${updateText(update)}</li>`).join("");
  const more = incident.more_updates ? `<p class="muted">${incident.more_updates} earlier ${incident.more_updates === 1 ? "update is" : "updates are"} not shown.</p>` : "";
  // An open one says since when; a closed one how long it took, and when it began.
  const outcome = open ? `<span class="muted">Since ${time(incident.opened_at)}</span>` : `<span class="muted">${outcomeText(incident)}</span>`;
  const right = open ? `<span class="chip ${incident.impact}">Ongoing</span>` : `<span class="mono muted">${time(incident.opened_at)}</span>`;
  return `<li><div class="row wrap"><div><h3>${escapeHtml(incidentTitle(incident))}</h3>${outcome}</div>${right}</div>\
${updates ? `<ol class="updates">${updates}</ol>` : ""}${more}</li>`;
}

/** In the banner, which is for the gist: the whole text is under Incidents. */
const GIST_MAX = 280;

function banner(page: StatusPage): string {
  const trouble = page.state === "partial_outage" || page.state === "major_outage";
  const open = page.incidents.filter(({ closed_at }) => closed_at === null);
  const since = open.map(({ opened_at }) => opened_at).sort()[0];
  const latest = open.flatMap(({ updates }) => updates).sort((a, b) => (a.at < b.at ? 1 : -1))[0];
  const checked = page.last_checked_at === null ? "" : `Last checked ${time(page.last_checked_at)}.`;
  const facts = [trouble && since ? `Since ${time(since)}.` : "", checked].filter(Boolean).join(" ");
  const down = trouble && page.services.some(({ state }) => state === "down");
  return `<div class="banner${down ? " down" : ""}">${trouble ? `<span class="chip">${escapeHtml(page.label)}</span>` : ""}<h1>${escapeHtml(headline(page))}</h1>\
${facts ? `<p class="muted">${facts}</p>` : ""}${latest ? `<p>${updateText({ ...latest, body: cleanText(latest.body, GIST_MAX) })}</p>` : ""}</div>`;
}

/** `address` is the page's own, without a suffix. */
export function renderPage(page: StatusPage, address: string): string {
  const { pathname } = new URL(address);
  const services = page.services.length
    ? `<ul class="card">${page.services.map(serviceItem).join("")}</ul>${page.services.some(({ days }) => days.length) ? `<div class="ends" aria-hidden="true"><span>90 days ago</span><span>Today</span></div>` : ""}`
    : `<p class="muted">No services are shown here yet.</p>`;
  const quiet = page.incidents.some(({ closed_at }) => closed_at !== null) ? "" : `<p class="muted more">No ${page.incidents.length ? "other " : ""}incidents in the last 14 days</p>`;
  const more = page.more_incidents ? `<p class="muted more">${page.more_incidents} more in the last 14 days ${page.more_incidents === 1 ? "is" : "are"} not shown.</p>` : "";
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(page.title)}</title>
<link rel="icon" href="${escapeHtml(ICON)}"><link rel="alternate" type="application/atom+xml" title="${escapeHtml(page.title)}" href="${escapeHtml(pathname)}/feed.xml">
<style>${STYLE}</style></head>
<body><div class="page">
<header><div class="name">${LOGO}<span class="title">${escapeHtml(page.title)}</span></div>${page.intro === null ? "" : `<p class="muted text">${escapeHtml(page.intro)}</p>`}</header>
<main>${banner(page)}
<section><h2>Services, last 90 days</h2>${services}</section>
<section><h2>Incidents</h2>${page.incidents.length ? `<ul class="card">${page.incidents.map(incidentItem).join("")}</ul>` : ""}${quiet}${more}</section></main>
<footer>${LOGO}<a href="https://finch.od2.studio" rel="noopener">Powered by Finch</a></footer>
</div></body>
</html>
`;
}
