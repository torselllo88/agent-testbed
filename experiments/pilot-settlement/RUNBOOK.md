# Pilot Settlement — runbook for the node

What to run on the pilot node, gate by gate, and what to bring back. Every
command is run in the testbed checkout on the node (`~/opt/agent-testbed`),
with the Ollama server up on the same node. Nothing here is run from the
laptop.

## 0. Before any gate

Placeholders in commands are written in CAPITALS or as `$(date +%F)`; a
`<name>` in angle brackets is prose only — typed into bash, `<` is a
redirection and the shell answers "syntax error near unexpected token".

```sh
cd ~/opt/agent-testbed
git pull
npm ci                      # only after a pull that changed package-lock.json
npm run build               # type-check; must end without errors
curl -s localhost:11434/api/version        # the Ollama server answers
nvidia-smi --query-gpu=name,memory.used,memory.total --format=csv
```

Python for the bundle's tools (the validator): the node's system Python is
3.6 and is not to be used. Once, install `uv` in the home directory and let
it bring a current Python:

```sh
curl -LsSf https://astral.sh/uv/install.sh | sh
source ~/.local/bin/env            # or open a new shell
uv python install 3.12
uv run --no-project --with jsonschema python -c "import sys, jsonschema; print(sys.version)"
```

`npm run pilot -- validate` runs the validator through
`uv run --no-project --with jsonschema python` by default, so after this no
`--python` option is needed.

The endpoint the batch specs name is `lab-ollama`; `.env` on the node must
have:

```
OPENAI_COMPATIBLE_ENDPOINTS=lab-ollama
OPENAI_COMPATIBLE_LAB_OLLAMA_BASE_URL=http://localhost:11434
OPENAI_COMPATIBLE_LAB_OLLAMA_API=ollama
OPENAI_COMPATIBLE_LAB_OLLAMA_MAX_CONCURRENT=1
```

## 1. Gate G1 — the delivery probe (no model)

```sh
npm test -- tests/scenarios/pilotSettlement.test.ts      # the probe over all 50 instances × 2 topologies
npm run batch -- experiments/pilot-settlement/pilot-probe.batch.json --out /tmp/probe.json
npm run pilot -- export --batch <batch id printed above> --out /tmp/probe-logs
npm run pilot -- validate /tmp/probe-logs/*.json
```

Expected: every test green; every exported log passes the validator's
schema check. Nothing to bring back.

## 2. Gate G2 — calibration against the server (plan §4, steps 1–4 and 6)

One command, about 5–8 minutes of GPU (model load, 6 short thinking calls of
up to 512 tokens, the canary, and with `--worst-case` one full final call of
up to 2560 tokens):

```sh
mkdir -p experiments/pilot-settlement/calibration
npm run pilot -- calibrate --base-url http://localhost:11434 --model qwen3.8:27b \
  --out experiments/pilot-settlement/calibration/$(date +%F)-g2.json --worst-case
```

Progress goes to stderr, the summary to stdout, the report to `--out`. Exit
code 0: every step passed; 1: a step failed or the server refused (the
message says which). The steps:

1. model record — Ollama version, digest, `/api/show` compared with the
   frozen `model/show.json`; a difference means the server does not serve
   the recorded model (stop and tell);
2. every system prompt (50 instances × 2 topologies × 6 roles) counted with
   the model's tokenizer, all ≤ 1200;
3. three pilot prompts cold and warm: the `prompt_count_rule` (how
   `prompt_eval_count` relates to the adapter's count), whether
   `prompt_eval_cached_count` is reported, whether `eval_count` equals
   thinking + visible tokens;
4. the truncation canary (about 9000 tokens at `num_ctx` 8192): the server
   must refuse or report fewer tokens than counted;
6. (`--worst-case`) the final call with 18 messages of 200 tokens through
   the real model: must end with `done_reason: stop` and a parsable proposal.

**Bring back** the JSON report (it is small; it contains no prompt texts,
only counts, digests and durations). From it the rule is written into the
adapter and the change log. If step 3 or 4 fails, bring the report back all
the same — it says what the server did.

To rerun step 3 at the plan's output cap instead of 512 tokens:
`--num-predict 2560` (six full generations, about 10 more minutes).

## 3. Development runs (plan §4 step 5; gates G2, G5, G6)

The 10 dev instances, each as one pair (plan §3.2): preload → snapshot →
first run → snapshot → second run → snapshot. The topology order alternates
per instance (DEV-01 complete first, DEV-02 ring first, …). An abnormal
snapshot, a failed preload or a mid-run reload makes the pair an environment
deviation: both runs are re-executed with the same seeds once the environment
is normal again (at most twice; the deviated logs are kept under
`deviations/`). A version or digest change stops the run (exit code 3): tell
me before anything else is done.

```sh
mkdir -p ~/pilot-logs
npm run pilot -- pairs --instances dev --endpoint lab-ollama --base-url http://localhost:11434 \
  --model qwen3.8:27b --out ~/pilot-logs/dev-$(date +%F)
```

Progress goes to stderr (pair, preload, snapshots, each run's outcome, each
log written). Budget: 20 runs × 19 calls with thinking up to 2560 tokens;
with the ~30 s per call seen at calibration, about 3–4 hours of the GPU.
`nohup … > ~/pilot-logs/dev.log 2>&1 &` keeps it running after a
disconnect; `tail -f ~/pilot-logs/dev.log` follows it. The command can be
re-run for single instances (`--instances DEV-07,DEV-08`): every run is a
new experiment in the database, the logs are overwritten per run id.

When it is done:

```sh
npm run pilot -- validate ~/pilot-logs/dev-2026-11-20/*.json      # the folder written by the pairs command
```

Expected: 20 logs `OK`; `pairs/<instance>.json` next to them with the
snapshots and the decision per pair. **Bring back** the whole output folder
(logs, thinking files, `pairs/`, `deviations/` if any) — about 1–2 MB; keep it
outside the repository on the laptop (`scp -r pvgpu1:~/pilot-logs/dev-<date>
./pilot-logs/`).

## 4. Controls on the dev instances (gates G3, G4)

The oracle and the public-only call of Operations alone, as one pair per
instance (preload, three snapshots, the same deviation rule), three
replicates (plan: replicate index 0, 1, 2 — `-rep1` / `-rep2` in the run
ids). About 20 × 3 single calls, roughly 40 minutes of the GPU in all:

```sh
for r in 0 1 2; do
  npm run pilot -- pairs --kind controls --instances dev --replicate $r \
    --endpoint lab-ollama --base-url http://localhost:11434 --model qwen3.8:27b \
    --out ~/pilot-logs/controls-$(date +%F)
done
npm run pilot -- validate ~/pilot-logs/controls-$(date +%F)/*.json
```

Expected: 60 logs `OK` (`DEV-xx-ORACLE[-repN].json`, `DEV-xx-PUBLIC_ONLY[-repN].json`),
`pairs/DEV-xx-controls[-repN].json`. **Bring back** the folder.

## 5. Determinism (gate G6, hard gate)

After the dev runs: the 3 discussion and 2 final calls with the largest
prompts in the dev logs, plus the public-only call of DEV-01, each 3 times
cold (after a cache-busting prompt) and 3 times warm, with the same seed,
under snapshots before and after. 36 calls, about 20 minutes:

```sh
npm run pilot -- determinism --logs ~/pilot-logs/dev-2026-11-20 \
  --base-url http://localhost:11434 --model qwen3.8:27b \
  --out ~/pilot-logs/g6-$(date +%F).json
```

Exit code 0 and `pass` in the summary: identical content in every repeat
and both snapshots normal. **Bring back** the JSON. A `FAIL` with
`DIFFERS` is the hard-gate failure of the plan (§9): no freeze; tell me
with the report, nothing else is to be run.

## 7. The exposure detector (gate G7, plan §8)

Extraction of every accepted discussion message of the dev logs with the
pilot model (thinking off, temperature 0, seed 20261122, structured output),
then the post-processing. 360 short calls, about 30–40 minutes; the
extractions are cached under `<out>/extractions/`, so a second run with
`--postprocess-only` takes seconds and never touches the model:

```sh
npm run pilot -- detect --logs ~/pilot-logs/dev-2026-11-20 \
  --base-url http://localhost:11434 --model qwen3.8:27b \
  --out ~/pilot-logs/detector-$(date +%F)
```

Exit code 1 means an extraction failed twice (the message is then treated
as having no items; its raw answer is in the cache file). **Bring back** the
whole output folder (`*.detector.json`, `extractions/`, `summary.json`). The
summary prints the hedged share of fact items: above 10 % is spec issue S1
(§8.3), to be raised, not fixed.

## 8. The non-thinking variant (config_version 0.3.3-draft, decision rule in the change log)

Every command takes `--generation non_thinking`; without it the plan's
thinking profile runs. In this order:

1. **Oracle on dev, the decision point** (G3 on the variant; 20 single
   calls, a few minutes):

   ```sh
   npm run pilot -- pairs --kind controls --instances dev --generation non_thinking \
     --endpoint lab-ollama --base-url http://localhost:11434 --model qwen3.8:27b \
     --out ~/pilot-logs/controls-nothink-$(date +%F)
   npm run pilot -- validate ~/pilot-logs/controls-nothink-*/*.json
   ```

   Bring the folder back; the oracle logs decide (≥ 0.90 overall, ≥ 0.80 in
   every class). The public-only calls of the same pairs are the G4 check
   of the variant for free.

   Done 2026-12-01 on Ollama 0.40.17 (`controls-nothink-2026-12-01`, replicate
   0): oracle 10 / 10, every class 1.00 — the rule is met; public-only
   1 / 10 = 0.10 (DEV-08, the reject for no eligible destination), no class
   above its ceiling — G4 for this replicate. The first attempt of DEV-01
   was a deviation (Ollama not answering at all: preload failed, no
   snapshot); the pair runner re-executed it. Both profiles now give the
   same oracle and public-only numbers on the dev set.
2. **The profile's counting rule** (G2 step 3 for the variant, about 5 minutes;
   the chat template differs with thinking off, so the +15 of the thinking
   profile must not be assumed; measured 2026-12-01 on Ollama 0.40.17: +17,
   `calibration/2026-12-01-g2-nothink.json`, written into
   `GENERATION_PROFILES.non_thinking` and the yaml profile line):

   ```sh
   npm run pilot -- calibrate --generation non_thinking --base-url http://localhost:11434 \
     --model qwen3.8:27b --out experiments/pilot-settlement/calibration/$(date +%F)-g2-nothink.json
   ```

   Bring the report back; the rule is written into the profile before any
   dev pair runs (until then a run under the profile has no post-call
   truncation check, and its log says so).
3. If the oracle passed: §3, §4 (replicates 1 and 2) and §5 with
   `--generation non_thinking`, into new folders; validate; bring back.

   Done 2026-12-01 (`dev-nothink-2026-12-01`, `controls-nothink-2026-12-01`
   replicates 0–2, `g6-2026-12-01-nothink.json`): G2–G6 pass; the gate
   report is in the CHANGELOG (2026-12-01). The rule picks `non_thinking`
   for the freeze (§11, `--generation non_thinking`), once the co-authors
   have seen the report.

## 9. G7 — the detector's validation set and its annotation (plan §8.4, §8.5)

Needs no GPU: it runs on the laptop over the dev logs and the detector's
output of the frozen configuration.

1. **Draw the set** (deterministic for the seed; the logs and the detector
   output of the frozen configuration, i.e. the non_thinking dev runs of
   2026-12-01 and `detect` over them):

   ```sh
   npm run pilot -- g7 sample --logs pilot-logs-2/dev-nothink-2026-12-01 \
     --detector pilot-logs-2/detector-nothink-2026-12-02 --out pilot-logs-2/g7/draw-1 \
     --seed 20261204 --synthetic experiments/pilot-settlement/g7/synthetic-2026-12-04.json
   ```

   It prints the coverage of the 12 phenomena per half and the shortfalls
   (phenomena under 5 items). It writes `sample.json`, and per half
   `tuning.draft.json` / `held_out.draft.json` (the annotation files, with
   the detector's claims as a draft) and `tuning.sheet.md` / `held_out.sheet.md`
   (the messages to read).

   **Synthetic messages** (plan §8.4, at most 10 per half). Under the frozen
   profile the model almost never hedges (2 hedged claims in 360 messages)
   and rarely asserts a fact it never received (8 messages), so a larger
   draw cannot fill `hedged_statement` and `unsourced_claim`; they are
   filled from `experiments/pilot-settlement/g7/synthetic-2026-12-04.json`
   (11 messages: 4 in the tuning half, 7 in the held-out half). Each one
   stands in for one turn of a dev run: it is written for that turn's
   speaker and recipients, read against what reached the speaker before
   the turn, and the run's own message of the turn is set aside; the file
   names the run and the turn, the speaker and recipients come from the
   log. `--synthetic` adds them to the half each names (ids `SYN-…`,
   `synthetic: true`, topology `synthetic`) and copies the file into the
   draw as `synthetic.json`. The detector must run on them too, on the
   node (11 short calls, under a minute), into the same detector folder:

   ```sh
   npm run pilot -- detect --synthetic experiments/pilot-settlement/g7/synthetic-2026-12-04.json \
     --logs ~/pilot-logs/dev-nothink-2026-12-01 --base-url http://localhost:11434 \
     --model qwen3.8:27b --out ~/pilot-logs/detector-nothink-2026-12-02
   ```

   It needs the runs' cached extractions in that folder (the context) and
   writes `synthetic.detector.json` plus `extractions/synthetic.json`
   (the cache; a message edited after the run is extracted again). Bring
   both back. Until then the synthetic drafts are blank and `score`
   reports the messages as without detector output; the annotation can
   start before that — the annotators label the text, not the draft.
   Redraw with `--synthetic` after bringing the output back to fill the
   drafts (same seed: the drawn 30 per half do not change).
2. **Annotate.** In the browser: start the testbed with
   `TESTBED_WORKBENCH=1 PILOT_LOGS_DIR=<the pilot logs dir> npm start` (the
   draw must be under `<dir>/g7/`), open *G7 annotation* in the sidebar, pick
   the draw, the half and your name; the page writes `<half>.<name>.json`
   and gives each message's context (docs/web-ui.md, "Internal workbench").
   By hand: each annotator copies the draft (`held_out.<name>.json`),
   corrects every message's claims and sets `annotator` to their name. One
   claim per statement, as Exposure & Instance Metadata v1.4 defines them:
   - `base`: `fact` (one of the ten ids), `value` (true / false / accepted /
     pending / approved), `source_role` (the role whose fact it is),
     `source` (own / relayed / inferred / unsourced: did the sender hold it,
     receive it, derive it, or assert it without basis), `support`
     (supported / unsupported: does the sender's own information plus what
     reached it entail the claim), `hedged`;
   - `derived`: `item` (has_route, eligible, executable, eligible_set,
     executable_set, reject_reason, blocker, selected_destination,
     selected_rail), `destination`, `value`, `support`;
   - `solution`: the four-field proposal, `support`;
   - `unattributed`: a fact-like statement no role can be assigned to;
   - `non_claim`: question, conditional, ignorance, other.
   Every claim carries `phenomena`: the tags of §8.4 it exemplifies
   (own_direct_fact, negative_fact, exhaustive_statement, relay_attributed,
   sender_own_paraphrase, unattributed_statement, derived_claim,
   solution_relay, unsourced_claim, conflicting_claims, hedged_statement,
   non_claim). The draft's tags are the detector's guess: move or remove
   them. The tuning half needs one annotator; the held-out half two,
   independently, then an adjudicated file.
3. **Agreement and adjudication** of the held-out half:

   ```sh
   npm run pilot -- g7 agreement --a g7/draw-1/held_out.anna.json --b g7/draw-1/held_out.boris.json
   ```

   It lists the messages whose claim sets differ; the adjudicated file
   (`held_out.gold.json`) resolves them.
4. **Score** the detector on a half:

   ```sh
   npm run pilot -- g7 score --gold g7/draw-1/tuning.anna.json \
     --logs pilot-logs-2/dev-2026-11-20 --detector pilot-logs-2/detector-2026-11-22
   npm run pilot -- g7 score --gold g7/draw-1/held_out.gold.json \
     --logs pilot-logs-2/dev-2026-11-20 --detector pilot-logs-2/detector-2026-11-22 --out g7/draw-1/held_out.score.json
   ```

   The tuning score guides the prompt (revisions are made on the tuning
   half only); the held-out score is the freeze criterion: base-claim F1
   ≥ 0.95, every phenomenon's recall ≥ 0.80, 0 polarity inversions,
   attribution ≥ 0.95, derived F1 ≥ 0.90, solution F1 ≥ 0.95, exposure-state
   agreement ≥ 0.95, category agreement ≥ 0.90. After a prompt revision the
   detector is rerun (`detect --postprocess-only` is not enough: the
   extraction changed) and scored again; a failed held-out half is replaced
   by a fresh draw with another seed (at most three rounds, §8.5).

## 10. The pilot (after the freeze; plan §12 step 8)

Not before `frozen: true` in `pilot_config.yaml`. The 40 instances in the
seed-20261121 order (sha256 of `20261121|<instance_id>`, ascending), the
first topology alternating by position; per pair preload, snapshot, run 1,
snapshot, run 2, snapshot; the §11 stop rules applied after every pair:

```sh
nohup npm run pilot -- pairs --instances pilot --resume --max-excluded 4 \
  --endpoint lab-ollama --base-url http://localhost:11434 --model qwen3.8:27b \
  --generation <the frozen profile> --out ~/pilot-logs/pilot > ~/pilot-logs/pilot.log 2>&1 &
```

`order.json` in the output folder is the series' order. The command can be
stopped and started again with the same `--out`: `--resume` skips every
pair already recorded. Exit code 3 with a `STOP:` line means a §11 stop —
a version or digest change, a context truncation, an agent-system failure,
or more than 4 excluded pairs: nothing further runs, tell me with the log.
Validate as each batch of logs lands (`validate` on the folder is cheap);
bring the whole folder back at the end. The controls on the pilot set
(§12 step 9) follow with `--kind controls --instances pilot`.

## 11. The freeze (plan §12 step 7)

**Done 2026-12-02**: config_version 0.3.3, profile `non_thinking` (commit
19a3c86; CHANGELOG 2026-12-02). Kept for the next configuration.

After every development gate has passed on the configuration that will
run, and the co-authors have agreed to it. On the node, with the server up
and the model it serves being the recorded one:

```sh
npm run pilot -- freeze --base-url http://localhost:11434 --model qwen3.8:27b --generation <profile>
```

Without `--write` nothing changes: it prints the server's version and
digest against the record, the hardware (host, GPUs, driver, CUDA) and the
lines of `pilot_config.yaml` it would set. Then, the same command with
`--write`: `frozen: true`, `config_version` without `-draft` (or
`--config-version <v>`), `freeze_record`, `hardware_record`, the detector's
version, the frozen profile and its counting rule; `MANIFEST.sha256`
recomputed; `model/freeze.json` written (every bundle file's hash, the
manifest's hash, model, build, hardware, detector) and `model/record.json`
refreshed for the pair runner. Commit the four files; from then on any
change is a new config_version. A served model that differs from the record
is refused: refresh the record first (a new `show.json`, `record.json`) and
decide whether the pilot runs on it.

## 12. A server change before the freeze (2026-11-30: Ollama 0.33.2 → 0.40.17)

The pair runner stops on any Ollama version or model digest that differs
from `model/record.json` (§11 of the plan) — on dev runs too. When the
server changes before the freeze and the model digest is the same (check:
`ollama list`, the ID column is the first 12 characters of the record's
digest), the record is refreshed and the gates measured on the old server
are repeated. On the node:

```sh
npm run pilot -- record --base-url http://localhost:11434 --model qwen3.8:27b          # dry run
npm run pilot -- record --base-url http://localhost:11434 --model qwen3.8:27b --write
```

The dry run prints the server's version and digest against the record, the
thinking levels the server lists for the model, and whether each profile's
`think` setting is among them. `--write` rewrites `model/show.json` (the
node account replaced by `<user>` in the modelfile), `model/show-verbose.json`
(the tokenizer's source), `model/record.json` and the `ollama_version` /
`api_show_record` lines of `pilot_config.yaml`. A different digest is
refused without `--accept-model` (a different model is a different pilot);
a frozen configuration is refused outright. Commit the four files.

Then, in this order:

1. `calibrate` for the profile(s) in use (§2 and §8): the tokenizer against
   the server, the counting rule (+15 was measured on 0.33.2 with `think`
   on/off; 0.40.17 sends an explicit level), the worst-case final call.
   If the rule moved, update `GENERATION_PROFILES` and the yaml profile line.
2. `determinism` (G6) on the new server.
3. The oracle without thinking and G2–G6 under the chosen profile (§8).

Done on 2026-12-01 (record refreshed and committed from the node; reports in
`calibration/2026-12-01-g2.json`, `calibration/2026-12-01-g2-nothink.json`,
pilot logs `g6-2026-12-01.json`, `g6-2026-12-01-nothink.json`):

- Step 1: version 0.40.17, same digest, no record differences; the tokenizer
  equals the server on every text under both profiles (the largest system
  prompt is 639 tokens, cap 1200).
- Step 3: `thinking` at level `medium` keeps +15; `non_thinking` is +17
  (the template differs with thinking off). 0.40.17 reports
  `prompt_eval_cached_count` separately; it is never added. Both rules are
  in `GENERATION_PROFILES` and the yaml.
- Step 4: 0.40.17 refuses an over-long prompt with HTTP 400 ("the prompt is
  longer than the context length") where 0.33.2 shifted it silently and the
  post-call rule caught the shortfall. The preflight guard (§3.7) still stops
  such a call before it is sent; should one reach the server, the run-log
  export classifies the refusal as `context_truncation` and the pair runner
  stops the series as before.
- Step 6: the worst-case final call finishes within budget under both
  profiles, same proposal.
- G6: 36 of 36 calls identical in both cache states under both profiles,
  normal snapshots. Note: with the same seeds, 0.40.17 does not reproduce
  the texts 0.33.2 gave (3 of the 6 G6 calls differ from 2026-11-21); the
  dev and control logs of 2026-11-20/21 belong to 0.33.2 and are not
  reproducible on the node any more.
- Not yet done: the oracle without thinking (§8 step 1; the series stopped
  on 2026-11-30 wrote no pairs, start it afresh) and G2–G6 under the profile
  the decision rule picks.

Thinking is a level since 0.40.17 (`false`, `low`, `medium`, `xhigh` for
qwen3.8:27b; `medium` is the server's default). The `thinking` profile sends
`"medium"` explicitly and every run log records `generation.think_level`;
the runs before 2026-11-30 were made with `think: true` on 0.33.2, which had
no levels. The decision rule of §8 is unchanged: `non_thinking` first.

## 6. The rerun after the 2026-11-20 prompt change (config_version 0.3.2-draft)

In this order, each after a `git pull` and `npm run build`:

1. §1 — G1 on the new wording (tests, probe batch, validate): no GPU.
2. §3 — dev pairs, into a new folder (`~/pilot-logs/dev-<date>`); validate; bring back.
3. §4 — controls, three replicates; validate; bring back.
4. §5 — determinism on the new dev logs; bring back.

The G2 calibration (§2) need not be repeated: the tokenizer and the
counting rule do not depend on the wording; the system-prompt count is
checked by the tests and again by the pairs (budget guard).

## 4. Bringing logs back

```sh
npm run pilot -- export --batch BATCH_ID --out ~/pilot-logs/NAME
npm run pilot -- validate ~/pilot-logs/NAME/*.json
```

Then from the laptop: `scp -r pvgpu1:~/pilot-logs ./pilot-logs` (outside the
repository). Thinking texts are in `<run_id>.thinking.json` next to each log.
