package mcagent;

import java.util.List;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.ai.attributes.Attributes;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.entity.monster.Phantom;
import net.minecraft.world.phys.Vec3;

import mcagent.PhantomWatch.Sight;

/** Authenticated login only. Bind both identities once, never by proximity on later ticks. */
final class FarmWatch {
    record View(long since, int entity, Integer second, String phase, Boolean recheck) {}
    private final Phantom target, second;
    private final Vec3 position;
    private final PhantomWatch watch;

    private FarmWatch(ServerPlayer p, Phantom target, Phantom second, boolean recheck, long now, long nano) {
        this.target = target;
        this.second = second;
        position = p.position();
        watch = new PhantomWatch(now, nano, sight(p, target), sight(p, second),
            recheck && second == null && !p.hasLineOfSight(target));
    }

    private static Sight sight(ServerPlayer p, Phantom mob) {
        return mob == null ? null : new Sight(p.distanceToSqr(mob), mob.getY() - p.getY());
    }

    private static boolean ordinary(Phantom mob) {
        return mob.getClass() == Phantom.class && mob.isAlive() && mob.getPhantomSize() == 0 &&
            mob.getScale() == 1 && mob.getAttributeValue(Attributes.ATTACK_DAMAGE) <= 6 &&
            !mob.isPassenger() && !mob.isVehicle() && mob.getActiveEffects().isEmpty() &&
            !mob.isInvisible() && !mob.isInvulnerable() && !mob.isNoGravity() && !mob.isSilent();
    }

    // Retain every corner of the previous guard box and cover the entire
    // 17-block sphere, including a companion directly above the player.
    private static List<Entity> others(MinecraftServer server, ServerPlayer p, Phantom target, Phantom second) {
        var box = p.getBoundingBox().inflate(16);
        return server.overworld().getEntities(p, box.inflate(1),
            e -> e != target && e != second && e instanceof Enemy && e.isAlive() &&
                (box.intersects(e.getBoundingBox()) || p.distanceToSqr(e) <= 17 * 17));
    }

    static FarmWatch begin(MinecraftServer server, ServerPlayer p, Phantom target, boolean pair, boolean recheck,
                           long now, long nano) {
        if (!ordinary(target) || !PhantomWatch.eligible(p.distanceToSqr(target), target.getY() - p.getY()))
            return null;
        Phantom second = null;
        if (pair) {
            var extra = others(server, p, target, null);
            if (extra.size() == 1 && extra.getFirst() instanceof Phantom other &&
                other.getId() != target.getId() && ordinary(other) && sight(p, other).eligibleSecond())
                second = other;
        }
        // interruption runs on this same tick. Any unbound enemy, including
        // an ineligible second phantom, ends the login as "additional".
        return new FarmWatch(p, target, second, recheck, now, nano);
    }

    boolean clear() { return watch.clear(); }
    boolean allows(long issuedAt) { return watch.allows(issuedAt); }
    View view() {
        return new View(watch.since(), target.getId(), second == null ? null : second.getId(),
            watch.phase(), watch.recheck ? Boolean.TRUE : null);
    }

    private static String lost(MinecraftServer server, ServerPlayer p, Phantom mob) {
        var level = server.overworld();
        if (mob.level() != level || level.getEntity(mob.getId()) != mob || !ordinary(mob) ||
            !level.hasChunkAt(mob.blockPosition()) || !sight(p, mob).trackable()) return "watchMissing";
        return null;
    }

    String interruption(MinecraftServer server, ServerPlayer p, long now, long nano, String ready) {
        if (!position.equals(p.position()) || !FarmSafety.fit(p)) return "environment";
        String failure = lost(server, p, target);
        if (failure == null && second != null) failure = lost(server, p, second);
        if (failure != null) return failure;
        if (!others(server, p, target, second).isEmpty()) return "additional";
        var cell = new RetreatPath.Cell(p.getBlockX(), p.getBlockY(), p.getBlockZ());
        if (!FarmSafety.passable(server, p, target, second, cell)) return "environment";
        return watch.observe(now, nano, sight(p, target), sight(p, second), ready,
            p.hasLineOfSight(target) && (second == null || p.hasLineOfSight(second)));
    }
}
