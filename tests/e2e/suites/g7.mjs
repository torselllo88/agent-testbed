// Internal workbench — G7 annotation (#/pilot/g7): the sidebar entry the server announces, the draw and the
// half, the detector's draft opened under a name, a message's context, a claim edited and tagged, "Done" saving
// the annotator's file (persisted across a reload), the score panel; and the token-protected server, started
// without the workbench, neither announces it nor serves its routes.
import { APP, openPage } from "../lib/browser.mjs";

const SECURE_APP = process.env.E2E_SECURE_APP;
const TOKEN = process.env.E2E_OPERATOR_TOKEN;
const { send, js, waitFor, shot, click, type, selectValue, text, step, finish } = await openPage({ name: "g7" });

await send("Runtime.enable");
await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 1100, deviceScaleFactor: 1, mobile: false });

await step("the sidebar shows the workbench entry before the public demo, and the page lists the draw", async () => {
  await send("Page.navigate", { url: `${APP}/#/research` });
  await waitFor(`!!document.querySelector('.sidebar-nav-item[data-route="pilot-g7"]')`, "workbench entry");
  const items = await js(`[...document.querySelectorAll(".sidebar-nav-item")].map((a) => a.textContent.trim())`);
  if (items.indexOf("G7 annotation") !== items.length - 2 || items[items.length - 1] !== "Public demo") throw new Error(`sidebar order: ${items.join(" | ")}`);
  await click('.sidebar-nav-item[data-route="pilot-g7"]');
  await waitFor(`document.querySelectorAll("#g7-draw option").length === 1`, "draw listed");
  if ((await js(`document.querySelector("#g7-draw").value`)) !== "draw-1") throw new Error("draw");
  if (!(await js(`document.querySelector('.sidebar-nav-item[data-route="pilot-g7"]').classList.contains("active")`))) throw new Error("entry not active");
  const half = await text("#g7-half");
  if (!half.includes("tuning half · 30 messages") || !half.includes("held-out half · 30 messages")) throw new Error(`halves: ${half}`);
});

await step("opening the tuning half under a name shows the draft: 30 messages, none annotated, the editor on the first", async () => {
  await type("#g7-name", "e2e");
  await click("#g7-open");
  await waitFor(`document.querySelectorAll(".g7-item").length === 30`, "message list");
  const status = await text("#g7-status");
  if (!status.includes("0 of 30 annotated") || !status.includes("detector's draft")) throw new Error(`status: ${status}`);
  if ((await js(`document.querySelectorAll(".g7-item.done").length`)) !== 0) throw new Error("done items on a draft");
  if (!(await js(`document.querySelector(".g7-item.active")?.dataset.index === "0"`))) throw new Error("first message not active");
  if (!(await js(`document.querySelector(".g7-text")?.textContent.length > 20`))) throw new Error("message text");
  if (!(await js(`location.hash === "#/pilot/g7"`)) && !(await js(`location.hash.startsWith("#/pilot/g7/draw-1/tuning")`))) throw new Error("hash");
  await shot("g7-draft");
});

await step("context: the sender's role card and what reached it before the turn", async () => {
  // A message past the first turns, so there is something before it.
  await click('.g7-item[data-index="5"]');
  await waitFor(`document.querySelector(".g7-item.active")?.dataset.index === "5"`, "sixth message");
  await click("#g7-context");
  await waitFor(`!!document.querySelector(".g7-role-card pre")`, "role card");
  const ctx = await text("#g7-context-panel");
  if (!ctx.includes("private information") || !ctx.includes("Before turn")) throw new Error(`context: ${ctx.slice(0, 160)}`);
  await shot("g7-context");
  await click("#g7-context");
  await waitFor(`document.querySelector("#g7-context-panel").classList.contains("hidden")`, "context hidden");
});

await step("editing a claim: a phenomenon chip, a field, a note, then Done saves the file and moves on", async () => {
  await click('.g7-item[data-index="0"]');
  await waitFor(`document.querySelector(".g7-item.active")?.dataset.index === "0"`, "first message");
  const claims = await js(`document.querySelectorAll(".g7-claim").length`);
  if (claims === 0) {
    await click('[data-add="non_claim"]');
    await waitFor(`document.querySelectorAll(".g7-claim").length === 1`, "claim added");
  }
  await click('.g7-claim[data-claim-block="0"] [data-chip="hedged_statement"]');
  if (!(await js(`document.querySelector('.g7-claim[data-claim-block="0"] [data-chip="hedged_statement"]').classList.contains("active")`))) throw new Error("chip not toggled");
  const hasSupport = await js(`!!document.querySelector('.g7-claim[data-claim-block="0"] [data-field="support"]')`);
  if (hasSupport) await selectValue('.g7-claim[data-claim-block="0"] [data-field="support"]', "undefined");
  await type("#g7-notes", "checked in e2e");
  await waitFor(`document.querySelector("#g7-status").textContent.includes("unsaved")`, "unsaved marker");
  await click("#g7-save-next");
  await waitFor(`document.querySelector("#g7-status").textContent.includes("1 of 30 annotated")`, "saved");
  const status = await text("#g7-status");
  if (!status.includes("saved")) throw new Error(`status: ${status}`);
  if ((await js(`document.querySelector(".g7-item.active")?.dataset.index`)) !== "1") throw new Error("did not move to the next message");
  if ((await js(`document.querySelector('.g7-item[data-index="0"] .badge').textContent`)) !== "e2e") throw new Error("first message not marked as the annotator's");
  await shot("g7-saved");
});

await step("the file persists: a fresh open shows the annotation, and the listing names the file", async () => {
  await send("Page.navigate", { url: `${APP}/#/pilot/g7/draw-1/tuning` });
  await waitFor(`document.querySelectorAll("#g7-draw option").length === 1`, "page again");
  const half = await text("#g7-half");
  if (!half.includes("e2e 1/30")) throw new Error(`files in the half label: ${half}`);
  if ((await js(`document.querySelector("#g7-name").value`)) !== "e2e") throw new Error("name not remembered");
  await click("#g7-open");
  await waitFor(`document.querySelectorAll(".g7-item").length === 30`, "message list");
  if (!(await text("#g7-status")).includes("1 of 30 annotated")) throw new Error("count after reload");
  if ((await js(`document.querySelector(".g7-item.active")?.dataset.index`)) !== "1") throw new Error("should open on the first message still in draft");
  await click('.g7-item[data-index="0"]');
  await waitFor(`document.querySelector("#g7-notes")?.value === "checked in e2e"`, "note persisted");
  if (!(await js(`document.querySelector('.g7-claim[data-claim-block="0"] [data-chip="hedged_statement"]').classList.contains("active")`))) throw new Error("chip not persisted");
  const support = await js(`document.querySelector('.g7-claim[data-claim-block="0"] [data-field="support"]')?.value ?? "undefined"`);
  if (support !== "undefined") throw new Error(`support: ${support}`);
  // Reset to draft brings the detector's version back (the chip off again).
  await click("#g7-reset");
  await waitFor(`!document.querySelector('.g7-claim[data-claim-block="0"] [data-chip="hedged_statement"]')?.classList.contains("active")`, "reset");
});

await step("the score panel runs §8.5 on the saved file; agreement waits for a second file", async () => {
  await click("#g7-score");
  await waitFor(`!!document.querySelector(".g7-metrics")`, "metrics table");
  const out = await text("#g7-score-out");
  if (!out.includes("base-claim F1") || !out.includes("on 1 annotated of 30 messages") || !out.includes("recall · own direct fact")) throw new Error(`score: ${out.slice(0, 200)}`);
  if (!(await js(`document.querySelector("#g7-agree").disabled`))) throw new Error("agreement should be disabled without another file");
  await shot("g7-score");
});

if (SECURE_APP && TOKEN) {
  await step("a server without the workbench neither announces it nor serves its routes", async () => {
    const headers = { Authorization: `Bearer ${TOKEN}` };
    const meta = await (await fetch(`${SECURE_APP}/api/meta`, { headers })).json();
    if (meta.workbench !== false) throw new Error("workbench announced");
    const r = await fetch(`${SECURE_APP}/api/pilot/g7`, { headers });
    if (r.status !== 404) throw new Error(`status ${r.status}`);
  });
}

await finish();
