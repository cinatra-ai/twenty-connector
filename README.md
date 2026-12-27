# Twenty CRM

Twenty CRM connector for cinatra. Implements the `CrmConnector` interface and registers itself as the `twenty` provider behind the `crm-connector` facade, so all provider-agnostic `crm_*` operations (contacts, accounts, lists) route to a self-hosted Twenty workspace without any host-side code needing to name this package directly. The connector communicates with Twenty over the MCP `execute_tool` protocol, resolving the workspace server row and upstream bearer from the host's external MCP registry at call time. Each organization connects one Twenty workspace. Its administrators can manage the connection on the setup page. On a new development instance the development hook connects the install owner's organization. For local development, run `pnpm test` to execute unit tests and `pnpm lint` to check sources. Common failures: a `TwentyConfigError` means no enabled workspace row is registered in the external MCP registry; a `TwentyMcpError` with HTTP 401 means the bearer is missing or expired. Full documentation — overview, a complete quick start, settings & permissions, and troubleshooting — lives in the Integrations hub at https://docs.cinatra.ai/integrations/twenty/ (also available in this repo under `docs/`).

**Development services:** `cinatra/dev/README.md` describes how to run Twenty for local work on this connector.

## Works with

- `@cinatra-ai/crm-connector` (the facade extension that resolves this provider)
- Self-hosted Twenty workspace registered as an external MCP server in cinatra's external MCP registry

## Capabilities

- `crm_*` contact and account operations map to Twenty MCP `execute_tool` catalog tools (`create_person`, `create_company`, `update_person`, `update_company`, `find_people`, `find_companies`, `find_one_person`, `find_one_company`)
- `inLists` Twenty View pattern for cinatra Lists: search, get, create, add member, remove member via `get_views` and `create_view`
- Workspace selection by the organization of each call
- `twenty_status` and `twenty_instances_list` provider-specific MCP primitives (registered; handlers are stubs pending full wiring)
