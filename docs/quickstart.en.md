# MC-Agent-T quick start

MC-Agent-T runs a Minecraft Java Edition survival assistant called **lofii**. Mineflayer controls the player. A server-side Fabric mod verifies identity, inventory transfers and other world observations. DeepSeek can interpret player requests and suggest plans. The local runtime checks permissions and budgets before acting.

## Try the local simulation

Use Node.js 26 and pnpm 10.34.9. The default simulation needs no game account, server or model key. Choose a fresh directory so an existing `.env` cannot select a live world.

Version 0.13.0 adds optional self-care, short retreats and verified resumption. `SELF_CARE` defaults to `false`. Taking plain bread from the registered chest requires a separate policy on both sides. See the [configuration reference](reference/configuration.md#生存与领粮) and [release notes](releases/v0.13.0.md) in Chinese.

```sh
git clone https://github.com/antifield26/mc-agent-t.git
cd mc-agent-t
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

In a second terminal, from the same checkout, run the example below. The Chinese request asks for eight oak logs. The command returns a goal ID. Check its progress with `pnpm cli tasks` or `pnpm cli task <id>`.

```sh
pnpm cli health
pnpm cli goal "帮我收集 8 个橡木原木。"
pnpm cli tasks
```

Open <http://127.0.0.1:3180> and use the local token in `data/admin-token`. Keep this token private. Ctrl+C terminates the foreground server. The CLI command `stop` latches an emergency stop across restarts.

## Before connecting a game

The tested stack uses Minecraft Java 26.1.2, JDK 25, Fabric Loader 0.20.1, Fabric API and EasyAuth 3.5.2. Provide your own matching server JAR, use a dedicated account and test in an isolated world. Chinese is the primary language for in-game requests and documentation. Free-form requests require model credentials. Review what data is shared with the provider before connecting players.

- [Setup](development/setup.md) and [configuration](reference/configuration.md)
- [Player guide](player-guide.md) and [architecture](architecture/overview.md)
- [Contributing](../CONTRIBUTING.md) and [private security reports](../SECURITY.md)

The public history starts from a sanitized snapshot of v0.12.0. Earlier release hashes refer to the original builds. Historical tags, game files, deployment secrets and production backups are excluded.

[MIT license](../LICENSE) · [中文主页](../README.md)
