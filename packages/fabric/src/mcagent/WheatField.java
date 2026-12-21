package mcagent;

import com.google.gson.JsonObject;
import java.util.List;
import java.util.function.Predicate;
import net.minecraft.core.BlockPos;
import net.minecraft.core.component.DataComponents;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.item.component.CustomData;
import net.minecraft.world.item.crafting.CraftingInput;
import net.minecraft.world.item.crafting.RecipeType;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.LeavesBlock;
import net.minecraft.world.level.gamerules.GameRules;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;

import static mcagent.GardenLedger.*;
import static mcagent.OrdersMod.*;

/** Main-thread half of the opt-in wheat duty. No remote harvesting, chunk
 * tickets, general crafting or access to ordinary ingredients. */
final class WheatField {
    private final MinecraftServer server;
    private final ServerLevel level;
    private final Settings config;
    private final GardenLedger ledger;
    private final GardenField field;
    private final PilotActions pilot;
    private final Predicate<BlockPos> protectedBed;
    private final ItemStack seeds, wheat, timber;
    private static final ItemStack STICK = new ItemStack(Items.STICK), BREAD = new ItemStack(Items.BREAD);

    WheatField(MinecraftServer server, Settings config, GardenLedger ledger, GardenField field,
               PilotActions pilot, Predicate<BlockPos> protectedBed) {
        this.server = server;
        this.level = server.overworld();
        this.config = config;
        this.ledger = ledger;
        this.field = field;
        this.pilot = pilot;
        this.protectedBed = protectedBed;
        seeds = marked(Items.WHEAT_SEEDS);
        wheat = marked(Items.WHEAT);
        timber = marked(Items.OAK_LOG);
    }

    private ItemStack marked(Item item) {
        var tag = new CompoundTag();
        tag.putString("mc_agent_wheat", ledger.marker().toString());
        var stack = new ItemStack(item);
        stack.set(DataComponents.CUSTOM_DATA, CustomData.of(tag));
        return stack;
    }

    private ItemStack hoe(int damage) {
        var stack = marked(Items.WOODEN_HOE);
        stack.setDamageValue(damage);
        return stack;
    }

    Grain balance(Inventory bag) {
        int wear = -1, empty = 0;
        for (int i = 0; i < 36; i++) {
            var s = bag.getItem(i);
            if (s.isEmpty()) ++empty;
            if (s.is(Items.WOODEN_HOE) && ItemStack.isSameItemSameComponents(s, hoe(s.getDamageValue()))) {
                if (wear != -1 || s.getCount() != 1) wear = 3;
                else wear = s.getDamageValue();
            }
        }
        return new Grain(DeliveryLedger.count(bag, 36, seeds), DeliveryLedger.count(bag, 36, wheat),
            DeliveryLedger.count(bag, 36, timber), wear, DeliveryLedger.count(bag, 36, STICK),
            DeliveryLedger.count(bag, 36, BREAD), empty);
    }

    private boolean naturalOak(BlockPos at) {
        if (!level.getBlockState(at).is(Blocks.OAK_LOG) || !level.getBlockState(at.above()).is(Blocks.OAK_LOG))
            return false;
        for (int dy = 2; dy <= 10; ++dy) {
            var state = level.getBlockState(at.above(dy));
            if (!state.is(Blocks.OAK_LOG))
                return state.is(Blocks.OAK_LEAVES) && !state.getValue(LeavesBlock.PERSISTENT);
        }
        return false;
    }

    private boolean reachable(ServerPlayer w, BlockPos at) {
        if (!level.hasChunkAt(at) || !PilotActions.inside(server, at) || !level.isInWorldBounds(at) ||
            !level.getWorldBorder().isWithinBounds(at) || w.blockPosition().distManhattan(at) != 1 ||
            w.getBlockY() != at.getY() || !w.isWithinBlockInteractionRange(at, 0) ||
            !level.getEntities((Entity)null, new AABB(at).inflate(9), e -> e instanceof Enemy && e.isAlive()).isEmpty())
            return false;
        // From the adjacent cell a ray to the centre of a trunk may enter
        // the log above first. Aim at a low, visible point on the target.
        var hit = level.clip(new ClipContext(w.getEyePosition(), Vec3.atBottomCenterOf(at).add(0, 0.12, 0),
            ClipContext.Block.OUTLINE, ClipContext.Fluid.ANY, w));
        return hit.getType() == HitResult.Type.BLOCK && hit.getBlockPos().equals(at);
    }

    private boolean wild(ServerPlayer w, BlockPos at, boolean log) {
        return field.inside(at) && pilot.undisturbed(at) && !protectedBed.test(at) &&
            w.level().mayInteract(w, at) && reachable(w, at) &&
            level.getEntities((Entity)null, new AABB(at).expandTowards(0, 1, 0),
                e -> e.isAlive() && !e.isSpectator()).isEmpty() &&
            List.of("grass_block", "dirt").contains(field.ground(at)) &&
            (log ? naturalOak(at) : level.getBlockState(at).is(Blocks.SHORT_GRASS) &&
                level.getBlockState(at.above()).isAir() && level.canSeeSky(at.above()));
    }

    private boolean recipe(int width, int height, List<ItemStack> inputs, ItemStack output, int count) {
        var in = CraftingInput.of(width, height, inputs);
        var r = server.getRecipeManager().getRecipeFor(RecipeType.CRAFTING, in, level);
        if (r.isEmpty()) return false;
        var result = r.get().value().assemble(in);
        return result.getCount() == count && ItemStack.isSameItemSameComponents(result, output);
    }

    private boolean workstation(ServerPlayer w, Terms t) {
        var at = pos(t.at());
        if (!t.at().equals(config.wheatTable()) || !reachable(w, at) || !level.getBlockState(at).is(Blocks.CRAFTING_TABLE))
            return false;
        if (t.action().equals("bread")) return recipe(3, 1, List.of(wheat, wheat, wheat), BREAD, 1);
        var plank = new ItemStack(Items.OAK_PLANKS);
        return recipe(1, 1, List.of(timber), plank, 4) && recipe(1, 2, List.of(plank, plank), STICK, 4) &&
            recipe(2, 3, List.of(plank, plank, STICK, ItemStack.EMPTY, STICK, ItemStack.EMPTY),
                new ItemStack(Items.WOODEN_HOE), 1);
    }

    private boolean eligible(ServerPlayer w, Terms t, Plot p) {
        Stock stock = field.stock(w.getInventory());
        if (!field.within(w) || w.getHealth() <= 10 || !level.getGameRules().get(GameRules.BLOCK_DROPS) ||
            stock == null || stock.food() >= BreadBudget.TARGET || !stock.equals(t.before()) ||
            !ledger.matches(stock.grain()) || !stock.grain().available(t.action())) return false;
        if (t.action().equals("reap"))
            return p != null && p.wheat() && p.at().equals(t.at()) && p.stage().equals("growing") &&
                t.used() < ledger.limits().total() && t.today() < ledger.limits().daily() &&
                field.ready(w, p) && field.age(pos(p.at())) == 7;
        if (t.action().equals("bread"))
            return t.plot().equals(t.id()) && ledger.plots().stream().anyMatch(q -> q.wheat() && q.stage().equals("growing"))
                && workstation(w, t);
        if (t.action().equals("seed") && ledger.plots().stream().anyMatch(q -> q.wheat() && q.stage().equals("growing")))
            return false;
        if (p != null || t.used() >= ledger.limits().total() || t.today() >= ledger.limits().daily() ||
            ledger.plots().size() >= 2 || ledger.plots().stream().anyMatch(q -> q.at().equals(t.at()))) return false;
        var at = pos(t.at());
        return switch (t.action()) {
            case "sow" -> !t.plot().equals(t.id()) && !ledger.opened(t.at()) &&
                List.of("dirt", "grass_block").contains(field.ground(at)) && field.ready(w, candidate(t));
            case "timber", "seed" -> t.plot().equals(t.id()) && wild(w, at, t.action().equals("timber"));
            case "hoe" -> t.plot().equals(t.id()) && workstation(w, t);
            default -> false;
        };
    }

    private Plot candidate(Terms t) {
        return new Plot(ledger.plots().size()+1, t.plot(), t.at(), field.ground(pos(t.at())),
            "bare", ledger.marker(), t.issuedAt(), "wheat");
    }

    private static void require(boolean ok) {
        if (!ok) throw new IllegalStateException("Incomplete wheat operation");
    }

    private static void consume(Inventory bag, ItemStack item, int need) {
        for (int i = 0; i < 36 && need > 0; i++) {
            var s = bag.getItem(i);
            if (ItemStack.isSameItemSameComponents(s, item))
                need -= bag.removeItem(i, Math.min(need, s.getCount())).getCount();
        }
        require(need == 0);
    }

    private static void add(Inventory bag, ItemStack item, int left) {
        for (int pass = 0; pass < 2 && left > 0; pass++)
            for (int i = 0; i < 36 && left > 0; i++) {
                var s = bag.getItem(i);
                if (s.isEmpty() != (pass == 1)) continue;
                int n = Math.min(left, DeliveryLedger.room(s, item));
                if (n <= 0) continue;
                bag.setItem(i, item.copyWithCount(s.getCount() + n));
                left -= n;
            }
        require(left == 0);
    }

    private int collect(ServerPlayer w, Terms t) {
        var at = pos(t.at());
        var bag = w.getInventory();
        boolean log = t.action().equals("timber"), crop = t.action().equals("reap");
        int grain = 0, gross = 0;
        for (var stack : Block.getDrops(level.getBlockState(at), level, at, null, w, ItemStack.EMPTY)) {
            if (crop && ItemStack.isSameItemSameComponents(stack, new ItemStack(Items.WHEAT)))
                grain += stack.getCount();
            else {
                require(ItemStack.isSameItemSameComponents(stack, new ItemStack(log ? Items.OAK_LOG : Items.WHEAT_SEEDS)));
                gross += stack.getCount();
            }
        }
        if (crop) {
            require(grain == 1 && gross >= 1 && gross <= 4);
            require(level.setBlockAndUpdate(at, Blocks.WHEAT.defaultBlockState()) && field.age(at) == 0);
            add(bag, wheat, 1);
            add(bag, seeds, gross - 1);
        } else {
            require(log ? gross == 1 : gross == 0 || gross == 1);
            require(level.removeBlock(at, false) && level.getBlockState(at).isAir());
            add(bag, log ? timber : seeds, gross);
        }
        return gross;
    }

    JsonObject process(ServerPlayer worker, Terms t) throws Exception {
        Plot plot = ledger.find(t.plot());
        if (!eligible(worker, t, plot)) return status("changed");
        if (t.action().equals("sow")) plot = candidate(t).with("growing");
        ledger.prepare(t);
        var bag = worker.getInventory();
        var at = pos(t.at());
        int gross = switch (t.action()) {
            case "hoe" -> {
                consume(bag, timber, 1);
                add(bag, hoe(0), 1);
                add(bag, STICK, 2);
                yield 1;
            }
            case "bread" -> {
                consume(bag, wheat, 3);
                add(bag, BREAD, 1);
                yield 1;
            }
            case "sow" -> {
                int damage = t.before().grain().hoe();
                consume(bag, seeds, 1);
                consume(bag, hoe(damage), 1);
                add(bag, hoe(damage + 1), 1);
                require(level.setBlockAndUpdate(at.below(), Blocks.FARMLAND.defaultBlockState()) &&
                    level.getBlockState(at).isAir() && level.setBlockAndUpdate(at, Blocks.WHEAT.defaultBlockState()) &&
                    field.unchanged(plot) && field.age(at) == 0);
                yield 0;
            }
            case "reap", "timber", "seed" -> collect(worker, t);
            default -> throw new IllegalStateException("Invalid wheat action");
        };
        bag.setChanged();
        worker.inventoryMenu.broadcastChanges();
        require(server.saveEverything(true, true, true));
        Proof proof = new Proof(t, "verified", java.util.UUID.randomUUID(), config.agent(), gross, field.stock(bag),
            plot == null ? -1 : field.age(at), System.currentTimeMillis());
        ledger.update(plot, proof);
        return JSON.toJsonTree(proof).getAsJsonObject();
    }
}
