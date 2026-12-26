package mcagent;

import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.ai.attributes.Attributes;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.entity.monster.Phantom;
import net.minecraft.world.phys.Vec3;

/** Authenticated login only. Keep the exact entity and the original player position. */
final class FarmWatch {
    record View(long since, int entity, String phase) {}
    private final Phantom target;
    private final Vec3 position;
    private final PhantomWatch watch;

    private FarmWatch(ServerPlayer p, Phantom target, long now, long nano) {
        this.target = target;
        position = p.position();
        watch = new PhantomWatch(now, nano, p.distanceToSqr(target), target.getY() - p.getY());
    }

    private static boolean ordinary(Phantom mob) {
        return mob.getClass() == Phantom.class && mob.isAlive() && mob.getPhantomSize() == 0 &&
            mob.getScale() == 1 && mob.getAttributeValue(Attributes.ATTACK_DAMAGE) <= 6 &&
            !mob.isPassenger() && !mob.isVehicle() && mob.getActiveEffects().isEmpty() &&
            !mob.isInvisible() && !mob.isInvulnerable() && !mob.isNoGravity() && !mob.isSilent();
    }

    static FarmWatch begin(ServerPlayer p, Phantom target, long now, long nano) {
        if (!ordinary(target) || !PhantomWatch.eligible(p.distanceToSqr(target), target.getY() - p.getY()))
            return null;
        return new FarmWatch(p, target, now, nano);
    }

    boolean clear() { return watch.clear(); }
    boolean allows(long issuedAt) { return watch.allows(issuedAt); }
    View view() { return new View(watch.since(), target.getId(), watch.phase()); }

    String interruption(MinecraftServer server, ServerPlayer p, long now, long nano, String ready) {
        var level = server.overworld();
        if (!position.equals(p.position()) || !FarmSafety.fit(p)) return "environment";
        if (target.level() != level || level.getEntity(target.getId()) != target ||
            !ordinary(target) || !level.hasChunkAt(target.blockPosition()) ||
            p.distanceToSqr(target) > 32 * 32 || !p.hasLineOfSight(target)) return "watchLost";
        if (!level.getEntities(p, p.getBoundingBox().inflate(16),
            e -> e != target && e instanceof Enemy && e.isAlive()).isEmpty()) return "additional";
        var cell = new RetreatPath.Cell(p.getBlockX(), p.getBlockY(), p.getBlockZ());
        if (!FarmSafety.passable(server, p, target, cell)) return "environment";
        return watch.observe(now, nano, p.distanceToSqr(target), target.getY() - p.getY(), ready);
    }
}
