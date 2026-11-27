# Groundwork

**Your to-do list, built as a town.**

Groundwork is a task board where every task is a building on its own lot in a 3D town. New tasks get a foundation, ongoing tasks rise with a crane and scaffolding, and done tasks become finished buildings. It's open source, self-hosted, works offline, and comes with an MCP server so an AI assistant can manage your tasks.

![A Groundwork town](docs/town-day.jpg)

| New | Ongoing | Done |
|---|---|---|
| ![Foundation](docs/stage-new.jpg) | ![Frame and crane](docs/stage-ongoing.jpg) | ![Finished building](docs/stage-done.jpg) |

## Features

- **Three lanes: New, Ongoing, Done.** On phones, the board uses tabs, quick add and big Start / Mark done buttons.
- **A 3D town per board.** Each task becomes its own building:
  - Size (story points) sets the height.
  - Type sets the building style: offices, houses and apartments, workshops, warehouses.
  - Checklist progress raises the frame floor by floor.
  - The town has day and night, traffic that follows the roads, and people on the pavements.
- **Several towns,** for example Personal and Work. Connected towns share a highway, and you can see your neighbouring towns at the end of it.
- **Dependencies.** A task can wait on other tasks, in the same town or a connected one. You can't start or finish it until they're done, and a line in the town links the buildings.
- **People.** Assign tasks to people and filter the board by person.
- **Sign-in.** An admin account plus users that admins create (admin or member). Passwords are checked by the server and stored as salted PBKDF2 hashes.
- **Live sync.** Every open browser and phone updates instantly.
- **MCP server.** Claude or any MCP client can list, add, update, move and link tasks, add people, and found and connect towns.
- **Fully offline.** three.js and the fonts are bundled, and a Content-Security-Policy blocks outside requests.
- **No dependencies.** It's plain Node 18+ and one HTML file.

## Quick start (Docker)

```bash
git clone https://github.com/sarag5/groundwork.git
cd groundwork
cp .env.example .env
```

Set `MCP_TOKEN` in `.env` to a random secret, for example from `openssl rand -hex 24`. Then start it:

```bash
docker compose up -d --build
```

Open http://localhost:8787 and create the admin account. The username is `admin` and you choose the password. Add more people under **your name → Admin · Manage users**.

| What | Command |
|---|---|
| Stop | `docker compose stop` |
| Logs | `docker logs -f groundwork` |
| Update after changes | `docker compose up -d --build` |
| Back up | `docker run --rm -v groundwork_groundwork-data:/data -v "$PWD":/backup alpine cp /data/groundwork.json /backup/` |

By default only your own computer can reach it. To use it from a phone on your Wi-Fi, change the port mapping in `docker-compose.yml` to `"8787:8787"`. To reach it from outside your home network, put it behind HTTPS and set `COOKIE_SECURE=true`.

### Without Docker

```bash
MCP_TOKEN=your-secret node server/server.mjs
```

Data is stored in `./data`.

## Connect an AI assistant (MCP)

The server exposes MCP at `http://localhost:8787/mcp` (Streamable HTTP). It requires `Authorization: Bearer <MCP_TOKEN>`.

**Claude Code**

```bash
claude mcp add --transport http groundwork http://localhost:8787/mcp --header "Authorization: Bearer $MCP_TOKEN"
```

**Claude desktop app, or any client that only speaks stdio.** Add this to the client's MCP config. The bridge picks up the token inside the container.

```json
"groundwork": { "command": "docker", "args": ["exec", "-i", "groundwork", "node", "server/stdio-bridge.mjs"] }
```

**Tools:** `list_towns`, `list_tasks`, `get_task`, `create_task`, `update_task`, `move_task`, `delete_task`, `add_dependency`, `remove_dependency`, `add_person`, `add_town`, `connect_towns`.

The server enforces the same rules as the app:

- A task can't start or finish while it's waiting.
- Dependencies only work within a town or between connected towns.
- Dependency loops are refused.

Try asking:

- "What's blocked on my Work board?"
- "Add a task to Personal: renew car insurance, due Friday, size 2."
- "Plan weekend trip should wait on Renew passport."

The AI changes appear in the app immediately.

## Project layout

| Path | What it is |
|---|---|
| `groundwork.html` | The whole app: board, 3D town (three.js), sign-in, admin. |
| `server/server.mjs` | Self-hosted server: serves the app, sign-in and sessions, user admin, storage, live updates (SSE), MCP endpoint. |
| `server/stdio-bridge.mjs` | Lets stdio-only MCP clients talk to the server. |
| `shared/groundwork-core.mjs` | Task model, rules and MCP tool definitions. |
| `mcp-server/groundwork-mcp.mjs` | Stdio MCP server for running the app as a Claude artifact (see below). |
| `vendor/` | Bundled three.js and fonts, with their licences. |

### Running it as a Claude artifact

`groundwork.html` can also be published as a Claude artifact, where it keeps its data in the artifact's own storage. In that mode, `mcp-server/groundwork-mcp.mjs` queues AI changes, and the page applies them while it's open in the Claude desktop app. On claude.ai the sign-in screen is only a lock screen; access is controlled by the artifact's sharing.

## Licence

MIT (see `LICENSE`). Bundled three.js is MIT, and the fonts are under the SIL Open Font License 1.1 (see `vendor/`).
