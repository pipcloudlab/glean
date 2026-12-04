<div align="center">
  <img src="./client/desktop/icon.png" alt="Glean" width="104" />
  <h1>Glean</h1>
  <p><strong>An open-source, self-hosted knowledge base, journal, and task workspace</strong></p>
  <p>Unified knowledge tree · Rich text / Markdown · Offline workspaces · AI Q&amp;A · Tasks and journals · Multi-client collaboration</p>
  <p>
    <a href="./README.md">简体中文</a> ·
    <a href="https://glean.pipcloud.cn/">Website</a> ·
    <a href="https://glean.pipcloud.cn/#/note/download">Downloads</a> ·
    <a href="./docs/tutorials/README.md">Documentation</a> ·
    <a href="./docs/tutorials/mcp.en.md">MCP Setup</a> ·
    <a href="./CHANGELOG.md">Changelog</a>
  </p>
</div>

<div align="center">

[![GitHub Release](https://img.shields.io/github/v/release/pipcloudlab/glean?display_name=tag&sort=semver)](https://github.com/pipcloudlab/glean/releases)
[![Docker Pulls](https://img.shields.io/docker/pulls/pipcloudlab/glean?logo=docker&logoColor=white)](https://hub.docker.com/r/pipcloudlab/glean)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](./LICENSE)
[![Node.js 24.22.1+](https://img.shields.io/badge/Node.js-24.22.1%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)

</div>

## About Glean

Glean brings notes, a knowledge tree, attachments, journals, tasks, AI, and access control into one system. Run it on a personal computer, server, or NAS, keep control of your data, and access it from the web, desktop, and mobile clients.

> [!IMPORTANT]
> Back up the database, attachments, and deployment configuration before upgrading, and verify that backups can be restored. Rolling back an application or Docker image does not roll back the database. Use HTTPS for public deployments and change the default administrator password immediately after the first sign-in.

## Features

| Area | Capabilities |
| --- | --- |
| Knowledge management | Unlimited hierarchy mixing folders, rich text, Markdown, and plain-text notes; drag and drop, sorting, favorites, tags, trash, and full-text search. |
| Editing and reading | Tiptap rich-text and CodeMirror Markdown editors with split preview, tables, code blocks, KaTeX, Mermaid, outline, comments, and version history. |
| Sync and offline | Incremental sync, save acknowledgements, draft recovery, conflict protection, and offline workspaces; cached attachments can be verified and repaired. |
| AI | OpenAI-compatible APIs, Qwen, Gemini, DeepSeek, Doubao, and Ollama for writing, summaries, tags, embeddings, and knowledge-base RAG Q&amp;A. |
| Journals and tasks | Journals, moments, moods, media, habits, hierarchical tasks, Kanban, calendar, Gantt/timeline, dependencies, recurrence, reminders, and templates. |
| Files and backups | File center, folders, tags, smart folders, and trash; local storage, S3, Cloudflare R2, MinIO, plus email and WebDAV backups. |
| Collaboration and sharing | Real-time editing, workspace roles, directory ACLs, passwords and expiration, guest comments, public knowledge spaces, and inline annotations. |
| Open platform and clients | Web, Windows, macOS, Linux, Android, iOS, and HarmonyOS projects; OpenAPI, TypeScript SDK, CLI, webhooks, plugins, and MCP Server. |

Knowledge-base Q&amp;A retrieves relevant context before sending matching passages to the configured model; it does not send every note on each question. When using an online model or embedding provider, the relevant text is sent to that provider. For sensitive information, use a local model or avoid storing it in plain text.

## Screenshots

| Workspace overview | Knowledge tree and documents |
| :---: | :---: |
| ![Workspace overview](./docs/screenshots/desktop-overview.png) | ![Knowledge tree](./docs/screenshots/desktop-knowledge-tree.png) |

| Rich-text editor | Markdown split view |
| :---: | :---: |
| ![Rich-text editor](./docs/screenshots/desktop-editor.png) | ![Markdown split view](./docs/screenshots/desktop-markdown.png) |

| Mobile sidebar | Mobile notes |
| :---: | :---: |
| ![Mobile sidebar](./docs/screenshots/mobile-sidebar.png) | ![Mobile note list](./docs/screenshots/mobile-list.png) |

See [`docs/screenshots`](./docs/screenshots/) for more.

## Docker quick start

Docker Engine and Docker Compose v2 are required.

```bash
git clone https://github.com/pipcloudlab/glean.git
cd glean
docker compose -f installer/docker/docker-compose.yml --project-directory . up -d
```

Open `http://<server-ip>:3001`.

Initial administrator account:

```text
Username: admin
Password: admin123
```

Change the password immediately after the first sign-in. To check status and logs:

```bash
docker compose -f installer/docker/docker-compose.yml --project-directory . ps
docker compose -f installer/docker/docker-compose.yml --project-directory . logs -f --tail=200 glean
```

Create a full backup before upgrading, then run:

```bash
docker compose -f installer/docker/docker-compose.yml --project-directory . pull
docker compose -f installer/docker/docker-compose.yml --project-directory . up -d
```

### HTTPS

You can reuse an existing Nginx, Lucky, or NAS reverse proxy. For a new deployment, the bundled Caddy template requires a correctly resolved public domain, reachable ports 80/443, and Docker Compose 2.24.4+.

Set the following in the root `.env` file:

```env
GLEAN_DOMAIN=note.example.com
```

Then start:

```bash
docker compose -f installer/docker/docker-compose.yml -f installer/docker/docker-compose.https.yml --project-directory . up -d
```

See [HTTPS deployment and verification](./docs/https-deployment.md).

### Data and configuration

The persistent container directory is **`/app/data`**, backed by the `glean-data` Docker volume by default. The SQLite database, attachments, backups, and generated JWT secret all live there.

- Full environment template: [`configs/.env.example`](./configs/.env.example)
- Deployment and NAS installation: [deployment guide](./docs/deployment.md)
- Attachment storage: [S3 / R2 / MinIO](./docs/object-storage.md)
- Remote backups: [WebDAV](./docs/webdav-backup.md) · [Email SMTP](./docs/backup-email-smtp.md)
- Managed updates and recovery: [Docker update guide](./docs/docker-online-update.md)

Copy backups to a separate disk or another device. WebDAV stores completed backup archives; it is not a live sync service, database directory, or attachment backend.

## Clients and NAS

| Platform | Availability |
| --- | --- |
| Web / Docker | Recommended server deployment; images support `amd64`, `arm64`, or multi-architecture builds. |
| Windows / macOS / Linux | Download from [Releases](https://github.com/pipcloudlab/glean/releases), or build with `npm run electron:build`. |
| Android | Download the Release APK or build with Capacitor in `client/web/`. |
| iOS | Use the Capacitor project with Apple signing; see the [iOS release guide](./docs/iOS-Release.md). |
| HarmonyOS | Open [`client/harmony/`](./client/harmony/) in DevEco Studio. |
| UGREEN UGOS / Feiniu fnOS | Use `.upk` / `.fpk` packages from Releases where available, or deploy with Docker. |
| Synology, QNAP, ZSpace, and others | Use Docker Compose and mount `/app/data`. |

Clients can connect through a LAN IP, IPv6 address, or HTTPS domain. Available installation packages vary by release; check the Releases assets for details.

## Local development

**Node.js 24.22.1+ (24.x)**, npm, and Git are required. Electron and native dependency builds also require the appropriate platform toolchain.

```bash
git clone https://github.com/pipcloudlab/glean.git
cd glean
npm install
npm run install:all
npm run dev
```

Alternatively, start the backend and frontend in separate terminals:

```bash
npm run dev:backend
npm run dev:frontend
```

The frontend defaults to `http://localhost:5173`. The development server proxies `/api` and `/ws` to `http://localhost:3001`.

Common commands:

```bash
npm run build:all          # Build backend and frontend
npm run electron:dev      # Electron development
npm run electron:build    # Build Electron packages
```

Run tests:

```bash
cd core
npm test

cd ../client/web
npm run test:run
```

### Repository layout

```text
glean/
├── client/web/        # React web app and Capacitor clients
├── client/desktop/    # Electron main process and packaging
├── client/clipper/    # Browser clipper extension
├── client/harmony/    # HarmonyOS ArkTS / ArkWeb client
├── core/              # API, database, sync, background jobs, SDK / CLI / MCP
├── docs/              # Deployment, tutorials, architecture, and design docs
├── scripts/           # Build, migration, test, and release scripts
└── installer/         # Docker, NAS, and other installation assets
```

## MCP and developer APIs

The Glean MCP Server connects to Claude Code, Cursor, VS Code, and other compatible clients. Within the scope of a Personal API Token, it can work with notes, the knowledge tree, tasks, files, and automations. Sensitive mutations require preview, explicit confirmation, and concurrency revision checks.

- [MCP setup guide in Chinese](./docs/tutorials/mcp.md)
- [MCP setup guide in English](./docs/tutorials/mcp.en.md)
- [glean-mcp package README](./core/glean-mcp/README.md)
- OpenAPI is available at `/api/openapi.json` after startup.

Repository development rules live in [AGENTS.md](./AGENTS.md). General AI skills are maintained in a separate Skill Hub and are no longer distributed through this repository's `.claude/skills/` or `.agents/skills/` directories. Installing a skill alone does not grant access to Glean data.

## Documentation and feedback

- [Tutorial center](./docs/tutorials/README.md)
- [ARM64 deployment](./docs/deploy-arm64.md)
- [Privacy policy](./docs/PRIVACY.md)
- [Changelog](./CHANGELOG.md)
- [GitHub Releases](https://github.com/pipcloudlab/glean/releases)
- [Issues and feature requests](https://github.com/pipcloudlab/glean/issues)

Issues and pull requests are welcome. Before submitting code, run the relevant builds, lint checks, and tests, and describe the verification performed in the PR.

## Current boundaries

- SQLite is the default and fully supported production database. PostgreSQL adaptation and migration remain under validation and are not yet an official production switch.
- Markdown/rich-text conversion preserves major structures, but complex HTML, extension nodes, and third-party syntax may require manual review.
- iOS, HarmonyOS, and some NAS packages depend on platform signing, architecture, and distribution constraints.
- Unsigned or unnotarized desktop packages may trigger operating-system security prompts; follow the platform-specific guide.

## Acknowledgements

Glean is a derivative of [nowen-note](https://github.com/cropflre/nowen-note) (GPL-3.0). Thanks to the original author and to all contributors of the open-source dependencies used by this project.

## License

Glean is licensed under the [GNU General Public License v3.0](./LICENSE).

<!-- CHANGELOG:BEGIN -->
<!-- Detailed release history lives in CHANGELOG.md. Keep the README focused on stable capabilities and recent highlights. -->
<!-- CHANGELOG:END -->
