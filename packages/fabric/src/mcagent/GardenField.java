package mcagent;

import java.util.UUID;
import net.minecraft.world.entity.Entity;
import net.minecraft.core.BlockPos;
import net.minecraft.core.component.DataComponents;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.dedicated.DedicatedServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.item.component.CustomData;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.CropBlock;
import net.minecraft.world.level.gamerules.GameRules;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;

import static mcagent.GardenLedger.*;

/** All reads and mutations run on the game thread. No chunk tickets or item entities. */
final class GardenField {
    private final MinecraftServer server;
    private final ServerLevel level;
    private final GardenLedger ledger;
    private final PilotActions pilot;
    private static final ItemStack CARROT = new ItemStack(Items.CARROT);

    GardenField(MinecraftServer server, GardenLedger ledger, PilotActions pilot) {
        this.server = server;
        this.level = server.overworld();
        this.ledger = ledger;
        this.pilot = pilot;
    }
    static boolean standing(ServerPlayer p) {
        return CampHandoff.available(p) && p.onGround() && !p.isPassenger() && !p.isSwimming() &&
            !p.isInWater() && !p.isInLava() && !p.isOnFire() && p.mayBuild();
    }
    boolean within(ServerPlayer p) {
        return standing(p) && p.level() == level && PilotActions.inside(server, p.blockPosition());
    }
    boolean inside(BlockPos at) {
        if (!(server instanceof DedicatedServer dedicated)) return false;
        BlockPos spawn = server.getRespawnData().pos();
        int radius = dedicated.spawnProtectionRadius();
        return PilotActions.inside(server, at) && level.isInWorldBounds(at) &&
            level.getWorldBorder().isWithinBounds(at) && (radius == 0 ||
            Math.max(Math.abs(at.getX()-spawn.getX()), Math.abs(at.getZ()-spawn.getZ())) > radius + 4);
    }
    private boolean watered(BlockPos soil) {
        for (int x = -4; x <= 4; ++x) for (int z = -4; z <= 4; ++z) {
            BlockPos q = soil.offset(x, 0, z);
            if (level.hasChunkAt(q) && level.getBlockState(q).is(Blocks.WATER) && level.getFluidState(q).isSource())
                return true;
        }
        return false;
    }
    String ground(BlockPos cell) {
        if (!level.hasChunkAt(cell)) return "";
        var soil = level.getBlockState(cell.below());
        return soil.is(Blocks.GRASS_BLOCK) ? "grass_block" : soil.is(Blocks.DIRT) ? "dirt" :
            soil.is(Blocks.FARMLAND) ? "farmland" : "";
    }
    int age(BlockPos cell) {
        if (!level.hasChunkAt(cell)) return -1;
        var crop = level.getBlockState(cell);
        return crop.is(Blocks.CARROTS) || crop.is(Blocks.WHEAT) ? crop.getValue(CropBlock.AGE) : -1;
    }
    boolean unchanged(Plot p) {
        BlockPos cell = pos(p.at());
        if (!level.hasChunkAt(cell)) return true;
        if (p.stage().equals("bare"))
            return ground(cell).equals(p.soil()) && level.getBlockState(cell).isAir();
        return ground(cell).equals("farmland") && age(cell) >= 0 &&
            level.getBlockState(cell).is(p.wheat() ? Blocks.WHEAT : Blocks.CARROTS);
    }
    String check(Plot p) {
        BlockPos cell = pos(p.at());
        if (!inside(cell)) return "protected";
        if (!level.getGameRules().get(GameRules.BLOCK_DROPS)) return "disabled";
        if (!level.hasChunkAt(cell)) return "unloaded";
        if (!unchanged(p)) return "changed";
        if ((p.stage().equals("bare") || p.wheat()) && !pilot.undisturbed(cell)) return "protected";
        if (!level.getBlockState(cell.above()).isAir() || !level.canSeeSky(cell.above())) return "covered";
        if (!watered(cell.below())) return "dry";
        if (!level.getEntities((Entity)null, new AABB(cell).expandTowards(0, 1, 0),
            e -> e.isAlive() && !e.isSpectator()).isEmpty()) return "occupied";
        if (!level.getEntities((Entity)null, new AABB(cell).inflate(9), e -> e instanceof Enemy && e.isAlive()).isEmpty())
            return "danger";
        return "clear";
    }
    boolean ready(ServerPlayer p, Plot plot) {
        if (!within(p) || p.getHealth() <= 10 || !check(plot).equals("clear")) return false;
        BlockPos at = pos(plot.at());
        if (at.getY() != p.getBlockY() || at.distManhattan(p.blockPosition()) != 1 ||
            !level.mayInteract(p, at) || !level.mayInteract(p, at.below()) ||
            !p.isWithinBlockInteractionRange(at.below(), 0)) return false;
        var hit = level.clip(new ClipContext(p.getEyePosition(), Vec3.atCenterOf(at.below()),
            ClipContext.Block.OUTLINE, ClipContext.Fluid.ANY, p));
        return hit.getType() == HitResult.Type.BLOCK &&
            (hit.getBlockPos().equals(at) || hit.getBlockPos().equals(at.below()));
    }

    // A dedicated component keeps donated seed out of every plain-food path.
    ItemStack reserve(ItemStack plain) {
        CompoundTag tag = new CompoundTag();
        tag.putString("mc_agent_garden", ledger.marker().toString());
        var reserved = plain.copy();
        reserved.set(DataComponents.CUSTOM_DATA, CustomData.of(tag));
        return reserved;
    }
    private ItemStack tool(int wear) {
        var stack = reserve(new ItemStack(Items.WOODEN_HOE));
        stack.setDamageValue(wear);
        return stack;
    }
    WheatField wheat;
    Stock stock(Inventory bag) {
        int room = 0, wear = -1, seeds = 0;
        ItemStack seed = reserve(CARROT);
        for (int i = 0; i < 36; ++i) {
            ItemStack s = bag.getItem(i);
            room += DeliveryLedger.room(s, CARROT);
            if (ItemStack.isSameItemSameComponents(s, seed)) seeds += s.getCount();
            if (s.is(Items.WOODEN_HOE) && ItemStack.isSameItemSameComponents(s, tool(s.getDamageValue()))) {
                if (wear != -1 || s.getCount() != 1 || s.getDamageValue() > 2) return null;
                wear = s.getDamageValue();
            }
        }
        if (seeds > 2) return null;
        return new Stock(seeds, wear, DeliveryLedger.count(bag, 36, CARROT), RationLedger.carried(bag), room,
            wheat == null ? null : wheat.balance(bag));
    }
    private static int slot(Inventory bag, ItemStack item) {
        for (int i = 0; i < 36; ++i)
            if (ItemStack.isSameItemSameComponents(bag.getItem(i), item)) return i;
        throw new IllegalStateException("Missing reserved item");
    }
    boolean eligible(Plot plot, Terms t, Stock stock) {
        if (plot.wheat() || stock == null || !stock.equals(t.before()) || t.used() >= ledger.limits().total()) return false;
        if (stock.grain() != null && !ledger.matches(stock.grain())) return false;
        if (t.action().equals("plant")) return plot.stage().equals("bare") &&
            !ledger.opened(plot.at()) && stock.seeds() > 0 && stock.wear() >= 0 && stock.wear() < 2;
        return t.action().equals("harvest") && plot.stage().equals("growing") &&
            age(pos(plot.at())) == 7 && stock.food() < BreadBudget.TARGET && stock.room() >= 4 &&
            t.today() < ledger.limits().daily() && level.getGameRules().get(GameRules.BLOCK_DROPS);
    }

    /** Call only after persisting the prepare record and checking room for the
     * full vanilla yield. Count exactly one of the actual drops as the replant. */
    Proof work(ServerPlayer worker, Terms t, String agent) {
        BlockPos cell = pos(t.at());
        Inventory bag = worker.getInventory();
        int gross = 0;
        if (t.action().equals("plant")) {
            int seed = slot(bag, reserve(CARROT)), hoe = slot(bag, tool(t.before().wear()));
            var spent = bag.removeItem(seed, 1);
            if (spent.getCount() != 1) throw new IllegalStateException("Missing seed");
            bag.getItem(hoe).setDamageValue(t.before().wear() + 1);
            if (!level.setBlockAndUpdate(cell.below(), Blocks.FARMLAND.defaultBlockState()) ||
                !level.getBlockState(cell).isAir()) throw new IllegalStateException("Tilling incomplete");
        } else {
            var drops = Block.getDrops(level.getBlockState(cell), level, cell, null, worker, ItemStack.EMPTY);
            for (var stack : drops) {
                if (!ItemStack.isSameItemSameComponents(stack, CARROT)) throw new IllegalStateException("Unexpected crop");
                gross += stack.getCount();
            }
            if (gross < 2 || gross > 5) throw new IllegalStateException("Unexpected yield");
        }
        if (!level.setBlockAndUpdate(cell, Blocks.CARROTS.defaultBlockState()) ||
            !level.getBlockState(cell.below()).is(Blocks.FARMLAND) || age(cell) != 0)
            throw new IllegalStateException("Planting incomplete");
        int left = Math.max(0, gross - 1);
        for (int pass = 0; pass < 2 && left > 0; ++pass) {
            for (int i = 0; i < 36 && left > 0; ++i) {
                var s = bag.getItem(i);
                if (s.isEmpty() != (pass == 1)) continue;
                int n = Math.min(left, DeliveryLedger.room(s, CARROT));
                if (n <= 0) continue;
                bag.setItem(i, CARROT.copyWithCount(s.getCount() + n));
                left -= n;
            }
        }
        bag.setChanged();
        worker.inventoryMenu.broadcastChanges();
        if (left != 0 || !server.saveEverything(true, true, true)) throw new IllegalStateException("Garden save failed");
        return new Proof(t, "verified", UUID.randomUUID(), agent, gross, stock(bag), age(cell), System.currentTimeMillis());
    }
}
