# Web UI

`npm run gui` serves a vanilla-JS single-page app with no build step, on top of
the [operator HTTP API](http-api.md).

## About & demo

`#/demo` ("Public demo", the last sidebar entry; the sidebar leads with the research demo): a one-screen introduction for someone seeing
the testbed for the first time — what it is, what it can study, how adaptable
it is — and **one button** that starts the demo run (Station Kestrel, in
English) and opens the viewer. With OpenRouter configured it runs on real
models (Claude Haiku for the crew, Gemini Flash Lite for the routers, chosen
for that run only); otherwise on the scenario's scripted stub agents, and the
caption says so. **See how the scenario is configured** opens the demo scenario's
full settings (read-only, on the Agents tab) with a short guide to what each
tab holds. A line of facts about the scenario (agents, vote rule, evaluator
checks, languages, …) is read from its configuration. When the run is over, **See how this run was judged →** in
the viewer's header leads to the experiment page. The text, scenario and
models are defined in [src/scenarios/demo.ts](../src/scenarios/demo.ts).

## Research demo

`#/research` (first in the sidebar): the pilot's development runs as a
replay, for a reader who wants to see the instrument rather than a story.
Three actions: pick a dev instance, compare its Complete and Ring runs side
by side (18 turns each, same seeds, the proposal and the evaluator's verdict
under each), open the information flow. On the compare tab, an agent's name
on a turn opens what that agent had received before speaking in that graph,
next to the count in the other graph. The information-flow tab lists the ten
private facts with Operations' exposure state per graph (not exposed /
exposed at turn N / incorrect / conflicting); a fact's row shows its path in
both graphs — who stated it, who relayed it, supported or not, hedged — and
where it stopped. A batch tab gives the pair outcomes, the per-class table and
the technical context per graph; a methods tab the frozen configuration and
the development gates. Data: `experiments/pilot-settlement/demo/` (see its
README); the detector files are optional. Served by `GET /api/pilot-demo` and
`GET /api/pilot-demo/instances/<id>` from
[src/scenarios/pilotSettlement/demoData.ts](../src/scenarios/pilotSettlement/demoData.ts);
page [src/gui/public/pages/research.js](../src/gui/public/pages/research.js).

**Live run.** With OpenRouter configured, **Run this instance live** runs the
chosen instance once more — Complete, then Ring, then the detector — on the
demo's OpenRouter model (the one `#/demo` uses), and shows the result in the
same tabs with a toggle back to the replay. The run is *exploratory* and
says so everywhere: the adapter's `exploratory` flag lifts the plan's
endpoint-settings check (think, num_ctx, keep_alive and the sampling options
have no meaning on OpenRouter; temperature 1.0 and the 2560-token cap are
sent), the visible-message cap and the budget are counted with the pilot
tokenizer as an approximation, there is no environment record, and the
run-log's testbed block carries `exploratory: true`. Before the button the
page shows the price of a session (from the dev logs' token volumes and the
price table, about $0.35 on Claude Haiku 4.5); while it runs, the line shows
each run's turn with **watch live →** into the viewer, the detector's
progress, the cost so far and a **Cancel** (stops the current experiment,
nothing further runs); afterwards the outcomes with links to the two
experiments, the cost (agents and detector apart; "unpriced" calls when the
model is not in the price table) and the session's own link
(`#/research/<instance>/live/<session>`), which opens that view directly.
One session at a time. Sessions are rows of `pilot_live_sessions` (the two
runs are ordinary experiments); a session cut off by a restart is closed as
interrupted on the next start. **Live runs** (`#/research/runs`, second in
the sidebar) lists every session: stage, both outcomes with exact / wrong,
the detector's categories, cost and duration, with links to the experiments
and to the view. API: `GET /api/pilot-demo/live`, `POST /api/pilot-demo/live`,
`GET /api/pilot-demo/live/<id>`, `POST /api/pilot-demo/live/<id>/cancel`
([src/scenarios/pilotSettlement/liveDemo.ts](../src/scenarios/pilotSettlement/liveDemo.ts),
[src/persistence/pilotLiveRepository.ts](../src/persistence/pilotLiveRepository.ts)).
Without OpenRouter the page says the live run is not offered.

## Internal workbench

Two uses of the same web UI are kept apart: the public demo (Railway, for
outsiders) and the internal workbench (a laptop, or a tunnel to the node,
for the people doing the pilot). The workbench is off unless the server
starts with `TESTBED_WORKBENCH=1`; it then reads and writes the pilot logs
directory (`PILOT_LOGS_DIR`, default `../pilot-logs-2` beside the project)
and adds its pages to the sidebar before the public demo. Nothing in it runs
a model: the runs, the detector and the draw are the CLI's (RUNBOOK); the
workbench is for the work on their files.

### G7 annotation

`#/pilot/g7`: the validation set's annotation (RUNBOOK §9, plan §8.4–8.5).
Pick a draw (a folder `g7/<draw>/` with the `sample.json` that `pilot -- g7
sample` wrote), a half, and your name — the name is the file name:
`<half>.<name>.json` in the draw's folder, the same file `pilot -- g7 score`
and `agreement` read. The first *Open* shows the detector's draft; the first
*Done* writes your file (the draft is never overwritten). The message list
shows what is done; the editor shows the message, its claims as rows (type,
the fields of that type, support, hedged, the span, the phenomena as chips),
buttons to add a claim of each kind, notes, and *Context*: the sender's
private information (its role card) and every message it had sent or
received before the turn, for the support judgement. A synthetic message
(`SYN-…`, RUNBOOK §9) gets the context of the turn it stands in for, with
a line saying so. *Reset to draft* brings
the detector's version of the message back. *Done — save & next* marks the
message as yours and writes the whole file; the status line shows how many
are done and when the file was saved. Below: the §8.5 score of your file
(annotated messages only) and the agreement with another annotator's file,
with the messages to adjudicate as links. The adjudicated file is saved under
the name `gold`. Served by `GET/PUT /api/pilot/g7/…` from
[src/scenarios/pilotSettlement/detector/annotationStore.ts](../src/scenarios/pilotSettlement/detector/annotationStore.ts);
page [src/gui/public/pages/pilotG7.js](../src/gui/public/pages/pilotG7.js).
Without the workbench every `/api/pilot/g7` route answers 404.

## Scenario library

Built-in scenarios come first, then your own. Each card has **Run**, **Edit**
(**View** for built-ins) and **Duplicate**. Built-ins are read-only and kept in
sync with the code: when a built-in's version is bumped, its library entry is
updated in place; your own scenarios are never touched. **+ Create scenario**
copies a built-in; **Import JSON** accepts a bare config, a scenario export or
an experiment export.

**Run dialog.** Choose the conversation language and, optionally, the models
for this run only (one provider and model for all agents, one for the
routers); the saved scenario is neither edited nor versioned, and the run
records what it used. Then **Start** opens the control view, **Start & watch**
opens viewer mode.

## Scenario editor

The tabs come in two groups, mirroring the architecture:

- **Experiment** — defines what agents know and do and how the result is judged:
  - **Task:** name, description, task text, shared context.
  - **Agents:** at the top, the **Models** panel: what the agents and routers use
    now, one provider and model applied to all agents in one step, and one to
    the router classifier and debrief router (provider and model only;
    structured output follows what OpenRouter lists for the model). Then per
    agent: id, name, role, objective, persona, provider/model/temperature/seed/max
    tokens, structured-output mode, OpenRouter routing (advanced), extra system
    prompt, private context. Each agent card separates its *task definition*
    (id, role, objective, private context) from its *behavior & model* (name,
    model, persona, extra prompt). For `openrouter`, the model field offers
    OpenRouter's current model list: type to search by the stable model id.
    Below it you see the model's name, context size and price per million
    tokens. There is a warning when the model does not list structured outputs
    but the mode is `native`, or when the id is not in the list. The list comes
    from OpenRouter's public `/models` endpoint (no key sent) and is cached on
    the server for 6 hours. Offline, the field is plain text.
  - **Protocol:** scheduler, start agent, router classifier, consensus rule,
    proposer, attempts, conversation language (it changes what agents write),
    agent visibility.
  - **Limits:** soft discussion limits, hard limits, runtime retries and timeouts.
  - **Evaluator:** evaluator and its parameters; the proposal schema for reference.
- **Presentation & demo** — everything only viewers and people in the room
  experience; none of it reaches agents, the protocol or the result:
  - **Presentation:** narration (narrator, per-language strings,
    mission-failure priority, beats), pacing.
  - **People in the room:** the human-interaction profile, debrief settings,
    the debrief router and name aliases.
- **Raw JSON:** the complete config, editable.

Actions: **Save** (the version goes up only when something changed),
**Validate**, **Run**, **Duplicate**, **Export**, **Delete**. A field whose
text does not parse (e.g. invalid JSON) is marked and keeps what you typed;
Save, Validate and leaving the tab are blocked until it is fixed.

## Experiment view

The live room plus a runtime-state panel:

- phase, current agent, turns used against limits, discussion round, proposal attempt;
- agent and orchestration tokens, cost, active time;
- per-agent readiness (ready, stale, not ready) and the last routing decision
  with its source and reason.

Operator controls: **Pause** / **Resume**, **Force next turn** (while paused),
**Select next agent**, **Force decision**, **Stop** (see
[concepts](concepts.md#operator-controls)). The **debug** toggle shows the
control metadata inline in the room.

After the run the view shows the outcome, the final proposal (id and hash), the
votes, every evaluator check, per-agent usage, routing statistics and the full
chronological event trace with expandable payloads. A **Communication** card
summarizes who addressed whom, responses, participation and time to decision
([metrics](reproducibility.md#metrics)). Research-run details in the summary:
**First proposal** (its outcome and class, committed or not, failed checks);
the outcome class next to the outcome; **Consensus** says "no vote" when the
proposer's submission is the decision; **LLM calls** warns about prompts that
may exceed a self-hosted model's context window, calls with thinking, and
calls served while the model was partly on the CPU; **Communication** shows a
non-complete topology (ring arrangement), the speaking order and its seed, and
by which round every agent's information could reach the proposer. Under a
topology each room message shows whom it reached (→ names). Buttons: **Rerun same
config**, **Export JSON**. Under *People in the room*: spectator messages,
debrief sessions with their usage, and operator open/close.

## Viewer mode

`#/watch/<experiment-id>`, or **Viewer mode** on an experiment page: a clean
full-screen room for people watching a run rather than controlling it — the
narrator, agent names and roles, moderator notices, auto-scroll, a subtle
"… is thinking" hint and a live/ended status. It has no debug metadata,
technical panels or operator controls — except **Stop** while the run is live
(the same as the control view's Stop, with a confirmation; no debrief follows)
and, once it is over, **See how this run was judged →**. It is a projection of the run's event
stream plus the room's human side (the interaction log), useful for
rehearsals, screen recordings and live demos.

People can type into it (name + message): spectator chat during the run,
questions once the debrief is open. Clicking a character's message replies to
that character. Several browser tabs act as several people. While the
experiment is bound to an open external room, the message box is replaced by
a note: people talk in that room.

## Batches

A form to define variables × repetitions with a preview of the resulting
conditions, and a results page with per-condition aggregates plus CSV and JSON
export. **Start from a spec file** loads a `*.batch.json` from `specs/` or
`examples/` into the form; **Import a spec as JSON** takes a pasted one;
**Download spec JSON** saves the form as a file ([spec files](batches.md#spec-files)).
**Models for all agents** adds a model choice (provider, model, thinking,
context window) to the `$models` variable. The path field suggests the
research variables too: `communication`, `randomization`, `consensus`,
`discussion.fixedRounds`, `$instance`, `$models` and `$solo`
([batches](batches.md#spec)). The results page warns when runs had calls
served partly on the CPU or prompts that may not have fit the context window.
The same files run from the CLI (`npm run batch -- <spec>`); those batches
appear here like any other. Batch runs are hidden from the Experiments list by default; a toggle
shows them. See [batches](batches.md).

**Exposure** (the batch page, and a finished run's page): label the messages
with a detector model as a job (progress, cancel), see what reached the
proposer per condition and per proposition, download the exposure CSVs, and
validate the detector: create a seeded sample, label it in the browser
(`#/annotate/<sample>`, blind, per person) and compare people with each other
and with the detector. See [exposure detection](exposure.md#in-the-web-ui).
