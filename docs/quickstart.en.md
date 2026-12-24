# MC-Agent-T quick start

MC-Agent-T runs a Minecraft Java Edition survival assistant called **lofii**. Mineflayer controls the player. A server-side Fabric mod verifies identity, inventory transfers and other world observations. DeepSeek can interpret player requests and suggest plans. The local runtime checks permissions and budgets before acting.

## Scheduled wheat care in v0.20.0

Empty servers stay idle by default. To opt in after configuring wheat, set `AUTONOMY=true` and use the same [Beijing schedule](reference/configuration.md#空服农务) for `CAMP_FARM_SHIFT` and Fabric's `farmShift`. Up to four periods of at most 20 minutes are allowed per day. The worker may move safely, eat ordinary carried food and tend its own wheat. Each period has one opening opportunity. A restart, a lost heartbeat or any player joining ends the session. Normal duties still require an authenticated player. Solo sessions advance the world clock and expose the character to hazards. No chest access, other jobs or model calls are permitted during these sessions.

Danger normally ends a solo session. With separate permission, add `"retreat":true` to both schedules. A healthy worker facing one ordinary, unlit creeper 7–9 blocks away can walk along a verified level path in the supply area. It can try once per window, with at most 12 steps and 15 seconds including at least 4 continuous seconds of safety before reconsidering farm work. Damage, a blocked path, a new threat or lost observations end the session. The worker never attacks or clears a route.

Use `pnpm cli farm` to inspect the outcome, `pnpm cli farm-pause` to stop and `pnpm cli farm-resume` to allow future scheduled attempts. Players can ask privately with `/lofii 空服农务`.

## Wheat self-supply and cabin recovery

After enabling the garden below, optionally set `CAMP_WHEAT=true` and point Fabric's `wheatTable` at an existing crafting table registered in the pilot supply zone. This separately authorizes choosing vacant waterside soil. When automatic cabin reviews are enabled, site selection also tries to leave a clear patch and an entrance for the cabin. The two fixed positions and harvest limits are shared with carrots. Short grass costs one clearing attempt even without a seed. One harvested oak log supplies the hoe recipe. The agent replants mature wheat and crafts a loaf from three units of its own grain. See [configuration](reference/configuration.md#小麦自给).

## Allowances and recovery

Run `pnpm cli limits` to inspect effective caps, previous spending and pending reservations. The optional `GAME_LIMITS` object binds overrides to an existing pilot, duty or restock rule. Omitted limits keep their defaults. Pair garden, bread and restock changes with the corresponding Fabric settings. Verify the five release files and take an offline backup before switching. [Configuration](reference/configuration.md#分项额度) · [Release checklist](releases/v0.18.0.md)

## Camp garden

With an active spawn pilot, dynamic sessions, self-care, a patrol supply zone and handoffs, opt in with `CAMP_GARDEN=true` and `"campGarden": true` on Fabric. A logged-in administrator must point at each carrot plot in person. Use `/lofii 来看菜地` to invite lofii over. Point at a carrot crop and use `/lofii 托管菜地`, or at bare grass or dirt near water and use `/lofii 开垦菜地`. Confirm the private proposal while still looking at the same block. For bare soil, hand over a new plain wooden hoe and a planting carrot with `/lofii 递交 木锄` and `/lofii 递交 种用胡萝卜`. Confirm each separately. A single hoe serves both plots. Each opening consumes one seed and one point of durability.

When short of food, lofii can harvest mature carrots and replant one from the actual drops. By default, the two fixed plots share a daily cap of four plants in Beijing time and a lifetime cap of sixteen. Use `/lofii 菜圃` or `pnpm cli garden` to check progress. An administrator can revoke plot 1 with `/lofii 撤销菜地 1`. Revocation preserves the field, donated items and previous usage. [Garden guide in Chinese](player-guide.md#营地菜圃)

## Food and supplies

With self-care and an active patrol, lofii can compare ripe berry bushes along short, safe paths with bread available under an existing chest allowance. A verified harvest can break a tie between equally close bushes for seven days. The agent checks the site again before picking.

Use `/lofii 补给` to ask about supplies or `pnpm cli supplies` to inspect the operator view. In-person transfers require `CAMP_HANDOFF=true` on the Agent and `"campHandoff": true` in the Fabric bridge config. Both default to off. Stand within four blocks in survival mode with plain bread in your main hand. Use `/lofii 递交 面包 2`, read the private quote, then enter the confirmation command shown in game within 30 seconds. Each transfer needs a new confirmation. Use `/lofii 取消递交` to cancel a proposal or `/lofii 我的递交` to check your latest receipt. Transfers can top up the worker's food to four servings or provide one ordinary torch for a verified cabin lighting shortage. [Release notes in Chinese](releases/v0.15.0.md)

## Camp progress

An authorized spawn pilot can revisit a stalled cabin site on the same order. Set `PILOT_SITE_REVIEW=true` to opt in. Checks require an authenticated player, a ready worker and the original authority. Each order allows up to three reviews per Beijing day and nine in total. The counters survive restarts. If an automatic review finds a plot but no accessible coal, the unstarted order can check for safely reachable, exposed coal after the original delay. A spare torch or coal in the worker’s inventory also allows the next review. Ask `/lofii 营地进度` in game or use `pnpm cli camp` as the operator. See the [configuration reference](reference/configuration.md#营地木屋复勘) and [release notes](releases/v0.14.0.md) in Chinese.

## Try the local simulation

Use Node.js 26 and pnpm 10.34.9. The default simulation needs no game account, server or model key. Choose a fresh directory so an existing `.env` cannot select a live world.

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

[MIT license](../LICENSE) · [中文主页](../README.md)
