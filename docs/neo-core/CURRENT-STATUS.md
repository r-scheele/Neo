# Neo Core Current Status

Updated 2026-12-18 (round 05). Programme master: [#128](https://github.com/r-scheele/Neo/issues/128).
Integration branch `programme/neo-core`.

## CURRENT MILESTONE

Milestones 4–5: the first commercial product (football competition and training academy
reuse), together with the remaining shared capabilities and the M2 runtime gaps.

## ACTIVE WORK

- Sixteen issue PRs are open against `programme/neo-core`. Each one is in independent review,
  repair or CI. The branch and PR table is in [HANDOFF.md](HANDOFF.md), and per-issue evidence
  is in the round-05 coordinator directory.
- Up to ten Codex implementation agents run in parallel, one issue each, with
  fresh-context Claude reviewers scoring every head against the programme gate.

## COMPLETED (merged into programme/neo-core)

- Foundations and engine: #129, #134–#146, #172, #173.
- Round 05: #226 (#174 context consolidation, part) and #224 (#153 football scenario and
  organiser review pages).
- Closed after the round-05 acceptance audit: #147, #149, #150, #151, #155, #160, #161, #162.
- Implementation PRs merged, issues still open pending the acceptance audit:
  - #147 (PRs #198, #210, #211, #215)
  - #148 (#193), #149 (#196), #150 (#216), #151 (#220), #152 (#222)
  - #155 (#208), #156 (#217)
  - #158 (#205), #159 (#207), #160 (#218), #161 (#221), #162 (#213), #163 (#195, #206),
    #164 (#212), #165 (#223), #166 (#197, #209)
  - Partial: #167 (#190, #204) and #170 (#214)

## VERIFIED

- Every merged PR passed GitHub Verify, the WhatsApp Lab regression and the full PostgreSQL
  suite at its merge head (#224 at 64a6c05, #226 at 85f93d7).
- Open PRs record focused PostgreSQL tests, typecheck, docs checks and reviewer mutation
  probes in their evidence directories. PR CI is the full-suite authority.

## BLOCKERS

No internal engineering blocker. External gates remain: production deployment, real money
and messages, live provider certification, physical Android qualification, paid
infrastructure and customer commercial validation (#157).

## NEXT ACTION

1. Merge each round-05 PR once its review passes and CI is green on the exact head.
2. Repair review findings and re-review. Merge `programme/neo-core` into conflicting
   branches without force-pushing.
3. After #228 (#154): start #168 and #169. After #227 (#175): start #166.
4. Close issues only after an evidence-backed acceptance check.
