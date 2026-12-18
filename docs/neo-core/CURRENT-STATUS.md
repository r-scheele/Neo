# Neo Core Current Status

Updated 2026-12-18 (round 05). Programme master: [#128](https://github.com/r-scheele/Neo/issues/128).
Integration branch `programme/neo-core` at `daca5e2`.

## CURRENT MILESTONE

Milestones 4–5: the first commercial product (football competition and training academy
reuse), together with the remaining shared capabilities and the M2 runtime gaps.

## ACTIVE WORK

- [#224](https://github.com/r-scheele/Neo/pull/224) for [#153](https://github.com/r-scheele/Neo/issues/153):
  awaiting CI and the final review gate.
- Ten parallel agents, one per item: #154, the #153 follow-ups, #167, #170, #171, #174,
  #175, #176, #177, and an acceptance audit. Branches, bases, migrations and databases
  are in [HANDOFF.md](HANDOFF.md).

## COMPLETED (merged into programme/neo-core)

- Foundations and engine: #129, #134–#146, #172, #173.
- Implementation PRs merged, issues still open pending the acceptance audit:
  - #147 (PRs #198, #210, #211, #215)
  - #148 (#193), #149 (#196), #150 (#216), #151 (#220), #152 (#222)
  - #155 (#208), #156 (#217)
  - #158 (#205), #159 (#207), #160 (#218), #161 (#221), #162 (#213), #163 (#195, #206),
    #164 (#212), #165 (#223), #166 (#197, #209)
  - Partial: #167 (#190, #204) and #170 (#214)

## VERIFIED

- Every merged PR passed GitHub Verify and the full PostgreSQL suite at its merge head.
- #224 local evidence:
  - TypeScript passes.
  - The focused set passes 22/22.
  - Screenshots show 0 px overflow at 390px and 1280px.
  - The full local suite was still running at handoff.

## BLOCKERS

No internal engineering blocker. External gates remain: production deployment, real money
and messages, live provider certification, physical Android qualification, paid
infrastructure and customer commercial validation (#157).

## NEXT ACTION

1. Integrate #224.
2. Review and integrate the round-05 PRs in dependency order.
3. Close the issues the audit confirms complete, and schedule its gaps.
4. Then start #168, #169 and #157.
