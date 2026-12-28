# cimigraph-lfg — plan → gate → work → review

Thin pipeline orchestrator over three existing skills: `cimigraph-plan`
produces the plan (asking up front how deep to go), the user chooses at a
blocking gate to proceed or stop (an explicit deepen request is still
honored), `cimigraph-work` executes it as verified atomic commits, and
`cimigraph-review` reviews the result (the open PR if one exists, else the
branch diff against the default branch). One bounded fix cycle for review
findings, then a final report. It never pushes or opens a PR on its own.

## Invocation

| CLI | How to invoke |
|-----|---------------|
| **Claude Code** | `/cimigraph-lfg <task description>` or `/cimigraph-lfg docs/plans/<plan>.md` |
| **Codex CLI** | Ask: "run the cimigraph pipeline on <task>" (Codex reads `AGENTS.md`), or install the skill user-level (below) |

### Codex (user-level install)

```
mkdir -p ~/.agents/skills/cimigraph-lfg
cp -R .claude/skills/cimigraph-lfg/. ~/.agents/skills/cimigraph-lfg/
```

Optionally, for an explicit slash command, create
`~/.codex/prompts/cimigraph-lfg.md`:

```markdown
---
description: cimigraph pipeline — plan (depth asked up front), user gate, work, PR review
argument-hint: <task description or plan path>
---
Use the cimigraph-lfg skill for: $ARGUMENTS

Read the first skill file that exists, in order:
`.agents/skills/cimigraph-lfg/SKILL.md` (repo),
`.claude/skills/cimigraph-lfg/SKILL.md` (repo), then
`~/.agents/skills/cimigraph-lfg/SKILL.md` (user install).
Follow its lanes in order, invoking the real cimigraph-plan / cimigraph-work /
cimigraph-review skills for each lane. Stop at the plan gate for the user's choice.
```

## The three lanes

| Lane | Skill | Gate |
|------|-------|------|
| Plan | `cimigraph-plan` (repo `.agents/` → repo `.claude/` → `~/.agents/`) | Depth asked up front; blocking gate: proceed / stop |
| Work | `cimigraph-work` (repo `.agents/` → repo `.claude/` → `~/.agents/`) | Structural drift routes back to the plan gate |
| Review | `cimigraph-review` (repo `.agents/` → repo `.claude/` → `~/.agents/`) | One fix cycle max, then report |

## Threshold governance (maintainers)

The Lane 1 planning boundary (~35 turns) is a promoted benchmark policy from
the cimigraph repository's `eval/workflow_bench/` paired candidate loop.
Re-evaluate it offline whenever the named model or tool harness changes, and
at least every 90 days; update the SKILL.md threshold only after the
deterministic promotion gate shows no quality regression. Reading agents
never self-edit it from a live task.
