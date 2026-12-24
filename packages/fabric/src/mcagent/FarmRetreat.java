package mcagent;

import java.util.List;
import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.dedicated.DedicatedServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.util.ProblemReporter;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.ExperienceOrb;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.item.PrimedTnt;
import net.minecraft.world.entity.projectile.Projectile;
import net.minecraft.world.level.storage.TagValueOutput;
import net.minecraft.world.entity.monster.Creeper;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.phys.AABB;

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

    private static boolean fit(ServerPlayer p) {
        // Minecraft has not always received an onGround packet on the login
        // tick. A flat, solid floor is checked separately under every cell.
        return CampHandoff.available(p) && p.getHealth() >= 18 && p.getFoodData().getFoodLevel() >= 14 &&
            p.getY() == p.getBlockY() && !p.isSwimming() && !p.isSprinting() && p.getActiveEffects().isEmpty();
    }

    static FarmRetreat begin(MinecraftServer server, ServerPlayer p, Creeper c, long now, long nano) {
        if (!ordinary(c) || !fit(p)) return null;
        var source = new Point(c.getX(), c.getY(), c.getZ());
        var path = plan(feet(p), Math.sqrt(p.distanceToSqr(c)), source, cell -> passable(server, p, c, cell));
        if (path.isEmpty()) return null;
        return new FarmRetreat(c, source, path, now, nano);
    }

    private static boolean passable(MinecraftServer server, ServerPlayer p, Creeper target, Cell cell) {
        var level = server.overworld();
        var at = new BlockPos(cell.x(), cell.y(), cell.z());
        if (!(server instanceof DedicatedServer host) || !PilotActions.inside(server, at) ||
            !level.isInWorldBounds(at.below()) || !level.isInWorldBounds(at.above()) ||
            !level.getWorldBorder().isWithinBounds(at) || !level.hasChunkAt(at)) return false;
        var spawn = server.getRespawnData().pos();
        int radius = host.spawnProtectionRadius();
        if (radius > 0 && Math.max(Math.abs(spawn.getX() - cell.x()), Math.abs(spawn.getZ() - cell.z())) <= radius)
            return false;
        var floor = level.getBlockState(at.below());
        var foot = level.getBlockState(at);
        if (!(floor.is(Blocks.GRASS_BLOCK) || floor.is(Blocks.DIRT) || floor.is(Blocks.STONE) ||
              floor.is(Blocks.COBBLESTONE) || floor.is(Blocks.ANDESITE) || floor.is(Blocks.GRANITE) ||
              floor.is(Blocks.DIORITE) || floor.is(Blocks.DEEPSLATE)) ||
            !(foot.isAir() || foot.is(Blocks.LEAF_LITTER)) || !level.getBlockState(at.above()).isAir())
            return false;
        for (var near : BlockPos.betweenClosed(at.offset(-1, -1, -1), at.offset(1, 1, 1))) {
            if (!level.hasChunkAt(near)) return false;
            var block = level.getBlockState(near);
            if (block.is(Blocks.FIRE) || block.is(Blocks.SOUL_FIRE) || block.is(Blocks.LAVA) ||
                block.is(Blocks.CAMPFIRE) || block.is(Blocks.SOUL_CAMPFIRE) || block.is(Blocks.CACTUS) ||
                block.is(Blocks.SWEET_BERRY_BUSH) || block.is(Blocks.MAGMA_BLOCK)) return false;
        }
        var box = new AABB(at).expandTowards(0, 1, 0);
        var pickup = box.inflate(1.5, 1, 1.5);
        return level.getEntities(p, box.inflate(9), e -> e != target && e.isAlive() &&
            (e instanceof Enemy || e instanceof PrimedTnt || e instanceof Projectile ||
             box.intersects(e.getBoundingBox()) ||
             (e instanceof ItemEntity || e instanceof ExperienceOrb) && pickup.intersects(e.getBoundingBox()))).isEmpty();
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
