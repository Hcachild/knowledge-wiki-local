# Third-party notices

## Upstream prompts and wiki schema

`kw_local/upstream_prompts/analyzer_system.md` and
`kw_local/upstream_prompts/organizer_system.md`, together with the wiki schema
and agent instructions in `kw_local/prompts.py`, are adapted from
[anthropics/claude-quickstarts](https://github.com/anthropics/claude-quickstarts)
(`managed-agents/knowledge-wiki`), which is released under the MIT License.

Copyright (c) Anthropic PBC. Modifications: mount paths (`/mnt/memory`,
`/mnt/session/uploads/corpus`) replaced with local roots (`/wiki`, `/corpus`)
and the completion instruction changed to a plain JSON reply.

## Demo corpus

`corpus/*.txt` are public SEC EDGAR filings (Squarespace, Inc., 2024) fetched
by the upstream `fetch_data_room.py` script and converted to text. They are
public records and remain subject to SEC's terms of use.
