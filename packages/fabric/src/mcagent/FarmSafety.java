package mcagent;

import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.dedicated.DedicatedServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.ExperienceOrb;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.item.PrimedTnt;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.entity.monster.Phantom;
import net.minecraft.world.entity.projectile.Projectile;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.phys.AABB;

import static mcagent.RetreatPath.Cell;

/** Shared checks for a stationary watch or a walking retreat. */
final class FarmSafety {
    private FarmSafety() {}

    static boolean fit(ServerPlayer p) {
        // Minecraft has not always received an onGround packet on the login
        // tick. A flat, solid floor is checked separately under every cell.
        return CampHandoff.available(p) && p.getHealth() >= 18 && p.getFoodData().getFoodLevel() >= 14 &&
            p.getY() == p.getBlockY() && !p.isSwimming() && !p.isSprinting() && p.getActiveEffects().isEmpty();
    }

    static boolean passable(MinecraftServer server, ServerPlayer p, Entity target, Cell cell) {
        return passable(server, p, target, null, cell);
    }

    static boolean passable(MinecraftServer server, ServerPlayer p, Entity target, Phantom second, Cell cell) {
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
            !(foot.isAir() || foot.is(Blocks.LEAF_LITTER) || target instanceof Phantom && foot.is(Blocks.SHORT_GRASS)) ||
            !level.getBlockState(at.above()).isAir())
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
        return level.getEntities(p, box.inflate(9), e -> e != target && e != second && e.isAlive() &&
            (e instanceof Enemy || e instanceof PrimedTnt || e instanceof Projectile ||
             box.intersects(e.getBoundingBox()) ||
             (e instanceof ItemEntity || e instanceof ExperienceOrb) && pickup.intersects(e.getBoundingBox()))).isEmpty();
    }
}
