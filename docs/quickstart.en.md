# MC-Agent-T quick start

MC-Agent-T runs a Minecraft Java Edition survival assistant called **lofii**. Mineflayer controls the player. A server-side Fabric mod verifies identity, inventory transfers and other world observations. DeepSeek can interpret player requests and suggest plans. The local runtime checks permissions and budgets before acting.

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

With a Fabric bridge, the default dynamic session starts when the first player authenticates. Once the last player leaves, lofii pauses work and waits for a reconnect before logging out. The optional features below require separate authorization.

## Food and supplies

Use `/lofii 补给` for a private report or `pnpm cli supplies` for the operator view. When hungry, lofii can compare authorized routes to ripe carrots, berry bushes and chest rations. A [handoff](reference/configuration.md#自主觅食与当面递交) requires `CAMP_HANDOFF=true` and Fabric's `"campHandoff": true`. Stand within four blocks in survival mode holding plain bread. Enter `/lofii 递交 面包 2` and confirm the private quote within 30 seconds. Each transfer needs its own confirmation. Bread can top up the worker’s stock to four servings. One ordinary torch can cover a verified cabin lighting shortage.

## Camp garden

With a spawn pilot, dynamic sessions, self-care, a patrol supply zone and handoffs enabled, set `CAMP_GARDEN=true` and Fabric's `"campGarden": true`. An administrator must [designate each carrot plot in person](player-guide.md#管理员怎样指定一格地). Carrots and wheat share two fixed locations and a default harvest cap of four plants per Beijing day and sixteen in total. Check growth and usage with `/lofii 菜圃` or `pnpm cli garden`.

## Wheat self-supply and cabin recovery

To authorize planting wheat on vacant waterside soil, enable the garden, set `CAMP_WHEAT=true` and point Fabric's `wheatTable` at a [registered crafting table](reference/configuration.md#小麦自给) in the supply zone. Clearing short grass counts even when it yields no seeds. The worker can harvest an oak log, make a hoe, plant and replant wheat, and turn three units of its own grain into a loaf. When choosing where to harvest the third unit, lofii checks the walk to the crop and the onward path to the table. It takes the shortest safe combination it can verify. Baking is allowed even if the harvest used the final quota unit.

## Scheduled wheat care

With wheat enabled, set `AUTONOMY=true` and use the same [Beijing schedule](reference/configuration.md#空服农务) for `CAMP_FARM_SHIFT` and Fabric's `farmShift`. Allow up to four windows per day, each with one attempt lasting at most 20 minutes. Solo play advances the world clock and exposes lofii to hazards. It allows movement, eating carried food and wheat care. Chest access, other jobs and model calls are disabled. A player joining, a restart or a lost heartbeat ends the session.

With `"canopyWait":true` on both schedules, lofii may take one level step from open sky to an adjacent spot under natural oak leaves while both wheat plants are still growing. It checks for hazards and a route back to harvest. With two units of wheat, it also checks the route from the harvest spot to the registered table. This option defaults to off. The step counts toward the existing limits and can happen at most once per window. Leaves offer no guarantee against attacks.

If both sides can verify that the previous attempt started within 24 hours and ended in danger before any work, lofii checks conditions at the next login. Even a quiet arrival requires four continuous seconds of safety before work can start. A retreat or phantom watch supplies its own safety check.

Danger normally ends the session. Operators can opt into specific responses on both sides.

- `"retreat":true` allows a retreat of up to 12 steps on verified level ground from one ordinary creeper 7–9 blocks away, neither ignited nor priming.
- `"phantomWatch":true` allows stationary observation at login when one ordinary phantom is 8–9 blocks away and at least five blocks higher.
- With `"phantomWatch":true`, operators can also set `"phantomPair":true` to track a second ordinary phantom at login. It must be 12–17 blocks away and at least eight blocks higher. This option defaults to off. Both phantoms must stay visible, maintain their respective minimum heights and never get closer. The safety check starts only when both are at least 12 blocks away.
- `"phantomRecheck":true` requires `"phantomWatch":true` and defaults to off. If the previous attempt ended with `watchOccluded` before work began, a single qualifying phantom already hidden at login may be tracked in place for up to three seconds. If still hidden at the deadline or obscured again, the worker leaves.

Retreat and phantom observation share one attempt per window and a 15-second limit. The worker stands still during phantom observation. The worker leaves if either phantom approaches, drops below its minimum height or disappears. Damage or an additional threat also ends the attempt. Work can resume only after both sides confirm at least four continuous seconds of safety. Solo farming cannot resume a paused cabin order.

Use `pnpm cli farm` to inspect the latest attempt and up to three earlier results. Check [`last.recovery`](reference/api.md#空服农务) to see why the check ran and whether it passed. `last.growthMs` measures time spent waiting for crops to grow. A `last.canopy.status` of `sheltered` means both sides confirmed arrival. Confirm actual progress with `last.harvested` and `last.bread`. Players can ask privately with `/lofii 空服农务`.

Use `pnpm cli garden` to check `breadPlan`. When `source` is `receipts`, the wheat count reflects the last verified balance. The worker checks inventory again after login.

Run `pnpm cli farm-pause` before offline maintenance. Remove `canopyWait` from both schedules to turn off the move under leaves, or remove `phantomRecheck` to disable the visibility wait. To disable all phantom observation, also remove `phantomPair` and `phantomWatch`. Verify settings after restart and use `pnpm cli farm-resume` to allow future windows.

## Camp progress

With `PILOT_SITE_REVIEW=true`, a worker can [revisit a stalled cabin site](reference/configuration.md#营地木屋复勘) on the original order. Reviews require an authenticated player and an available worker. The default cap is three reviews per Beijing day and nine per order. Check progress with `/lofii 营地进度` or `pnpm cli camp`.

## Allowances and recovery

Run `pnpm cli limits` to inspect effective caps, spending and pending reservations. [GAME_LIMITS](reference/configuration.md#分项额度) applies to existing duties. Match garden, bread and restock limits on both sides. Verify the five release files and take a coordinated offline backup before upgrading. See the [deployment guide](deployment/production.md) and [release evidence](validation.md).

- [Setup](development/setup.md) and [configuration](reference/configuration.md)
- [Player guide](player-guide.md) and [architecture](architecture/overview.md)
- [Contributing](../CONTRIBUTING.md) and [private security reports](../SECURITY.md)

[MIT license](../LICENSE) · [中文主页](../README.md)
