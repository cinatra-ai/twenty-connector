# Twenty CRM

Twenty CRM connector for cinatra. Implements the `CrmConnector` interface and registers itself as the `twenty` provider behind the `crm-connector` facade, so all provider-agnostic `crm_*` operations (contacts, accounts, lists) route to a self-hosted Twenty workspace without any host-side code needing to name this package directly. The connector communicates with Twenty over the MCP `execute_tool` protocol, resolving the workspace server row and upstream bearer from the host's external MCP registry at call time. Administrators connect a workspace on the setup page, each one their own connection, and choose who can use it. On a new development instance the development hook connects the owner of the install. For local development, run `pnpm test` to execute unit tests and `pnpm lint` to check sources. Common failures: a `TwentyConfigError` means that the call has no enabled Twenty connection that it may use, or that the key of the connection cannot be read; a `TwentyMcpError` with HTTP 401 means that Twenty does not accept the key. Full documentation — overview, a complete quick start, settings & permissions, and troubleshooting — lives in the Integrations hub at https://docs.cinatra.ai/integrations/twenty/ (also available in this repo under `docs/`).

**Development services:** `cinatra/dev/README.md` describes how to run Twenty for local work on this connector.

## Works with

- `@cinatra-ai/crm-connector` (the facade extension that resolves this provider)
- Self-hosted Twenty workspace registered as an external MCP server in cinatra's external MCP registry

## Capabilities

- `crm_*` contact and account operations map to Twenty MCP `execute_tool` catalog tools (`create_person`, `create_company`, `update_person`, `update_company`, `find_people`, `find_companies`, `find_one_person`, `find_one_company`)
- `inLists` Twenty View pattern for cinatra Lists: search, get, create, add member, remove member via `get_views` and `create_view`
- Several connections side by side, each with its own sharing; a call uses the one that its person may use
- `twenty_status` and `twenty_instances_list` provider-specific MCP primitives (registered; handlers are stubs pending full wiring)
