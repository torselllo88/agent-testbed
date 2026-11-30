// Renders the persistent left-sidebar chrome once, and owns the theme
// toggle. Route highlighting is handled separately by setActiveRoute() so
// the sidebar itself never needs to re-render on navigation.
import { iconBatch, iconDashboard, iconExperiment, iconInfo, iconMoon, iconPencil, iconScenario, iconSun } from "./icons.js";

const NAV_ITEMS = [
  // The research demo leads; the narrative Station Kestrel introduction (#/demo) is the public demo, last.
  { route: "research", href: "#/research", icon: iconInfo, label: "Research demo" },
  { route: "research-runs", href: "#/research/runs", icon: iconBatch, label: "Live runs" },
  { route: "home", href: "#/", icon: iconDashboard, label: "Overview" },
  { route: "scenarios", href: "#/scenarios", icon: iconScenario, label: "Scenarios" },
  { route: "experiments", href: "#/experiments", icon: iconExperiment, label: "Experiments" },
  { route: "batches", href: "#/batches", icon: iconBatch, label: "Batches" },
  { route: "demo", href: "#/demo", icon: iconInfo, label: "Public demo" },
];
/** Shown only when the server runs the internal workbench (GET /api/meta → workbench: true); inserted before the public demo. */
const WORKBENCH_ITEMS = [{ route: "pilot-g7", href: "#/pilot/g7", icon: iconPencil, label: "G7 annotation" }];

function navLinkHtml(item) {
  return `<a href="${item.href}" class="sidebar-nav-item" data-route="${item.route}"><span class="sidebar-icon">${item.icon()}</span>${item.label}</a>`;
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const toggle = document.getElementById("theme-toggle");
  if (toggle) toggle.innerHTML = theme === "dark" ? iconSun() : iconMoon();
}

function readStoredTheme() {
  try {
    return localStorage.getItem("theme");
  } catch {
    return null;
  }
}

export function initShell() {
  const sidebar = document.getElementById("sidebar");
  sidebar.innerHTML = `
    <a href="#/" class="brand">◆ Agent Testbed</a>
    <div class="sidebar-nav">
      ${NAV_ITEMS.map(navLinkHtml).join("")}
    </div>
    <button type="button" class="theme-toggle" id="theme-toggle" title="Toggle light/dark theme"></button>
  `;

  const theme = readStoredTheme() || (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  applyTheme(theme);

  // The workbench entries come after the server says it runs the workbench; the sidebar never waits for it.
  fetch("/api/meta")
    .then((r) => (r.ok ? r.json() : null))
    .then((meta) => {
      if (!meta?.workbench) return;
      const nav = sidebar.querySelector(".sidebar-nav");
      const last = nav.querySelector('[data-route="demo"]');
      for (const item of WORKBENCH_ITEMS) last.insertAdjacentHTML("beforebegin", navLinkHtml(item));
      const active = /^#\/pilot\/g7/.test(location.hash) ? "pilot-g7" : null;
      if (active) setActiveRoute(active);
    })
    .catch(() => {});

  document.getElementById("theme-toggle").addEventListener("click", () => {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    try {
      localStorage.setItem("theme", next);
    } catch {
      // Storage unavailable (private window, blocked site data) — the toggle still works for this page view.
    }
    applyTheme(next);
  });
}

/** Called by the router after every navigation — highlights the current section without re-rendering the sidebar. */
export function setActiveRoute(routeKey) {
  document.querySelectorAll(".sidebar-nav-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.route === routeKey);
  });
}
