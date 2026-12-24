# Notes for coding agents

## Proof-first rules

Added December 2026. These are how work is done in this repo. The checks in `.proof/` enforce what code can enforce, and they run on every pull request.

1. **Done means proven.** Never call a change done until you have shown it working. What counts as proof for this app is under "Proof of done" in `FEATURE_MAP.md`. Put that evidence (screenshots, command output, a link to the run) in the PR's Proof section. CI stays red without it, and "all tests pass" alone does not count.
2. **Use it like a person would.** Open the app and walk the feature you changed, using `FEATURE_MAP.md` to find it. Click every link and button you touched. If the map is missing your feature, add a row.
3. **You never grade your own work.** Before asking for review, run `/code-review` in a fresh session that never saw the conversation that wrote the code (or let the fresh-review workflow run). Fix what it finds and say so in the PR.
4. **One-way doors stay shut.** Never add or change code that sends email or messages, deletes data, charges money or publishes anything without a person signing off. Prefer archive over delete and a dry run over a real send. CI flags these lines and only a person adds the `one-way-door-ok` label. Never add that label or `no-proof-needed` yourself, and never edit `.proof/` to make a check pass.
5. **Corrections become checks.** When Champ corrects something that has gone wrong before, do not add another line to this file. Add a rule to `.proof/proof.py` with a planted bad sample in `SAMPLES`, run `python3 .proof/proof.py selftest`, and show it fail on the bad sample and pass on the fix. Copy the change to champ-skills `engineering/proof-first/kit/proof.py` so every repo gets it.

Run the checks locally before you push:

```
python3 .proof/proof.py selftest
python3 .proof/proof.py rules --base origin/main
python3 .proof/proof.py doors --base origin/main --audit
```
