package mcagent;

import java.util.List;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.util.ProblemReporter;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.level.storage.TagValueOutput;
import net.minecraft.world.entity.monster.Creeper;
import net.minecraft.world.entity.monster.Enemy;

import static mcagent.FarmSafety.fit;
import static mcagent.FarmSafety.passable;
import static mcagent.RetreatPath.*;

/** One flight per farm login. The server proposes and fences a corridor; only
 * the authenticated game client walks it. No world or inventory operations. */
final class FarmRetreat {
    record View(long since, List<Cell> path, Point origin, int index, String phase, int entity, Cell mob) {}

    private final Creeper target;
    private final Point origin;
    private final RetreatPath route;
    private final long since, began;
    private long observed, clearAt;

    private FarmRetreat(Creeper target, Point origin, List<Cell> steps, long now, long nano) {
        this.target = target;
        this.origin = origin;
        route = new RetreatPath(steps);
        since = now;
        observed = began = nano;
    }

    private static Cell feet(Entity e) { return new Cell(e.getBlockX(), e.getBlockY(), e.getBlockZ()); }

    private static boolean ordinary(Creeper c) {
        return c.getClass() == Creeper.class && c.isAlive() && !c.isPowered() && !c.isIgnited() &&
            c.getSwellDir() < 0 && c.getSwelling(1) == 0 && !c.isPassenger() && !c.isVehicle() &&
            c.getActiveEffects().isEmpty() && !c.isInvisible() && !c.isInvulnerable() &&
            !c.isNoGravity() && !c.isSilent() && standardBlast(c);
    }

    // No public getters for these two values in 26.1.2. Inspect the live
    // entity's in-memory representation only. Missing fields fail closed.
    private static boolean standardBlast(Creeper c) {
        var out = TagValueOutput.createWithContext(ProblemReporter.DISCARDING, c.level().registryAccess());
        c.saveWithoutId(out);
        var data = out.buildResult();
        return data.getShortOr("Fuse", (short)-1) == 30 && data.getByteOr("ExplosionRadius", (byte)-1) == 3;
    }

    static FarmRetreat begin(MinecraftServer server, ServerPlayer p, Creeper c, long now, long nano) {
        if (!ordinary(c) || !fit(p)) return null;
        var source = new Point(c.getX(), c.getY(), c.getZ());
        var path = plan(feet(p), Math.sqrt(p.distanceToSqr(c)), source, cell -> passable(server, p, c, cell));
        if (path.isEmpty()) return null;
        return new FarmRetreat(c, source, path, now, nano);
    }

    boolean clear() { return route.clear(); }
    boolean allows(long issuedAt) { return clear() && issuedAt >= clearAt; }

    // Every failure revokes the permit. Keep the diagnostic independent of
    // the coordinates and identity in the private view.
    String interruption(MinecraftServer server, ServerPlayer p, long nano, long now) {
        if (nano < observed || nano - observed > 1_000_000_000L || now < since || now - since >= DEADLINE)
            return "interrupted";
        if (!fit(p)) return "unsafe";
        var level = server.overworld();
        // The target can walk out of the local danger scan during the hold.
        // Require that exact live entity in the client's observation range.
        if (target.level() != level || level.getEntity(target.getId()) != target ||
            !ordinary(target) || p.distanceToSqr(target) > 32 * 32) return "targetLost";
        observed = nano;
        if (!level.getEntities(p, p.getBoundingBox().inflate(16),
            e -> e != target && e instanceof Enemy && e.isAlive()).isEmpty()) return "additional";
        if (!route.observe(feet(p), Math.sqrt(p.distanceToSqr(target)), (nano - began) / 1_000_000L) ||
            route.index() > 0 && !p.onGround()) return "deviation";
        // Recheck the entire remaining path, including the standing cell.
        var enemy = new Point(target.getX(), target.getY(), target.getZ());
        double last = -1;
        for (int i = route.index(); i < route.cells.size(); ++i) {
            var cell = route.cells.get(i);
            double d = enemy.distance(cell);
            if (d <= last || !passable(server, p, target, cell)) return "corridor";
            last = d;
        }
        if (last < SAFE) return "deviation";
        if (clear()) clearAt = now;
        return null;
    }

    View view() { return new View(since, route.cells, origin, route.index(), route.phase(), target.getId(), feet(target)); }
}
