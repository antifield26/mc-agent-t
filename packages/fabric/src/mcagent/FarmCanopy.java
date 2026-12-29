package mcagent;

import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.LeavesBlock;
import mcagent.RetreatPath.Cell;

/** One preventive edge, only in a calm world. It never authorizes flight from danger. */
final class FarmCanopy {
    record Request(String farm, Cell from, Cell to) {}
    record View(Cell from, Cell to, String phase) {}
    private final Cell from, to;
    private final long started = System.currentTimeMillis(), began = System.nanoTime();
    private long arrived;

    private FarmCanopy(Cell from, Cell to) {
        this.from = from;
        this.to = to;
    }

    static FarmCanopy offer(MinecraftServer server, ServerPlayer w, Cell from, Cell to) {
        if (from == null || to == null || !from.equals(cell(w)) || from.y() != to.y() ||
            Math.abs((long)from.x() - to.x()) + Math.abs((long)from.z() - to.z()) != 1) return null;
        var step = new FarmCanopy(from, to);
        return step.safe(server, w) ? step : null;
    }

    private static Cell cell(ServerPlayer w) {
        return new Cell(w.getBlockX(), w.getBlockY(), w.getBlockZ());
    }

    private static boolean clear(MinecraftServer server, ServerPlayer w, Cell cell) {
        if (!FarmSafety.passable(server, w, null, cell)) return false;
        var floor = server.overworld().getBlockState(new BlockPos(cell.x(), cell.y() - 1, cell.z()));
        return floor.is(Blocks.GRASS_BLOCK) || floor.is(Blocks.DIRT) || floor.is(Blocks.STONE);
    }

    private boolean safe(MinecraftServer server, ServerPlayer w) {
        if (!FarmSafety.fit(w) || w.getFoodData().getFoodLevel() <= 16 ||
            !clear(server, w, from) || !clear(server, w, to)) return false;
        var level = server.overworld();
        if (!level.getEntities(w, w.getBoundingBox().inflate(17), e -> e instanceof Enemy && e.isAlive()).isEmpty())
            return false;
        var roof = level.getBlockState(new BlockPos(to.x(), to.y() + 2, to.z()));
        return level.canSeeSky(new BlockPos(from.x(), from.y() + 1, from.z())) &&
            roof.is(Blocks.OAK_LEAVES) && roof.getFluidState().isEmpty() &&
            !roof.getValue(LeavesBlock.PERSISTENT) && roof.getValue(LeavesBlock.DISTANCE) < 7;
    }

    boolean moving() { return arrived == 0; }
    boolean allows(long issuedAt) { return !moving() && issuedAt > arrived; }
    View view() { return new View(from, to, moving() ? "moving" : "sheltered"); }

    boolean advance(MinecraftServer server, ServerPlayer w) {
        long now = System.currentTimeMillis(), elapsed = System.nanoTime() - began;
        if (now < started || now - started >= 4000 || elapsed < 0 || elapsed >= 4_000_000_000L ||
            !safe(server, w)) return false;
        var here = cell(w);
        if (here.equals(to)) arrived = now;
        return here.equals(to) || here.equals(from);
    }
}
