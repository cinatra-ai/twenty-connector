# Development services

`cinatra/dev/services/compose.yml` starts Twenty v2.7.3 (server, worker, Postgres, Redis) for local work on this connector. It needs Docker and an image download of about 500 MB on the first start. Every login in the file is a fixed development value, so never use it for production. Run the commands in the root folder of this repository.

1. Start Twenty and wait until it is ready: `docker compose -f cinatra/dev/services/compose.yml up -d --wait`. The first start creates the database and takes two minutes or more. If Compose reports the server as unhealthy on a slow machine, run the command again. Twenty answers on `http://localhost:3300`.
2. Add the demo workspace: `docker exec cinatra-twenty-1 yarn command:prod workspace:seed:dev --light`. Sign in with `tim@apple.dev`; the password is the same text. Cinatra's development setup does this step itself.
3. Stop: `docker compose -f cinatra/dev/services/compose.yml down`. Add `-v` to delete the data too.

Set a variable in the shell or in `cinatra/dev/services/.env` (git ignores the file):

| Variable | Default | Meaning |
|---|---|---|
| `TWENTY_DEV_HTTP_PORT` | `3300` | Port of Twenty on this machine |
| `TWENTY_DEV_DB_PORT` | `5532` | Port of Postgres on this machine |
| `TWENTY_DEV_REDIS_PORT` | `6479` | Port of Redis on this machine (no login) |
| `TWENTY_CONTAINER_PREFIX` | `cinatra-twenty` | Start of every container name |
| `TWENTY_TAG` | the pinned release | Another Twenty release |
| `TWENTY_DEV_DB_PASSWORD` | `cinatra-twenty-dev` | Password of the Postgres user `postgres`; letters, digits, `-` and `_` only, and set before the first start |
| `TWENTY_ENCRYPTION_KEY` | a fixed demo value | Key for the secrets Twenty stores; set before the first start |
| `TWENTY_APP_SECRET` | a fixed demo value | Secret Twenty signs its tokens with |

Cinatra's development setup finds Twenty by the container name `cinatra-twenty-1` and port 3300. With another prefix or port, enter the connection on the setup page.

The services are those of the `twenty` profile in the Cinatra repository. The differences: every port is published on `127.0.0.1` only, every image is bound to a digest, the ports, the container prefix and the database password are variables, no profile is needed, and the project has its own name and so its own data. Both use the same container names and ports, so run only one at a time and remove the other with `down` first.

Webhooks from this Twenty cannot reach an application on the same machine: Twenty refuses private addresses, and v2.7.3 has no list of allowed hosts, only the switch `OUTBOUND_HTTP_SAFE_MODE_ENABLED` for all outgoing requests. The connector uses no webhooks, so the protection stays on.
