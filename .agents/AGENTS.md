# Agent repository rule

Never create, dispatch, delegate to, or use subagents in this repository. Perform all
planning, research, review, implementation, and verification inline in the primary
agent. Do not call subagent or delegation tools even when work could be parallelized or
a workflow recommends multi-agent execution. The root `AGENTS.md` remains authoritative.
Only a later explicit user instruction that specifically revokes this rule may change
it.

Every user-controlled upload must use the centralized upload-security boundary
defined by the root `AGENTS.md`. Never trust filenames, extensions, declared MIME, or
client-only checks, and never create an ad-hoc path that stores raw unvalidated bytes.
