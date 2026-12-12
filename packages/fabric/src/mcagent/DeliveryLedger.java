package mcagent;

import com.google.gson.JsonObject;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.UUID;
import net.minecraft.core.BlockPos;
import net.minecraft.core.component.DataComponentMap;
import net.minecraft.core.component.DataComponents;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.Container;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.item.component.CustomData;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.ChestBlock;
import net.minecraft.world.level.block.entity.ChestBlockEntity;
import net.minecraft.world.level.block.state.properties.ChestType;

final class DeliveryLedger {
    record Destination(ServerLevel level, BlockPos pos, ChestBlockEntity chest) {}
    static ItemStack sample(String item) {
        return switch (item) {
            case "oak_log" -> new ItemStack(Items.OAK_LOG);
            case "cobblestone" -> new ItemStack(Items.COBBLESTONE);
            case "stone_pickaxe" -> new ItemStack(Items.STONE_PICKAXE);
            default -> throw new IllegalArgumentException("Unsupported delivery item");
        };
    }

    private final MinecraftServer server;
    private final OrdersMod.Settings config;
    private final Path directory;
    DeliveryLedger(MinecraftServer server, OrdersMod.Settings config) throws IOException {
        this.server = server;
        this.config = config;
        directory = Path.of("mc-agent-orders", "receipts");
        Files.createDirectories(directory);
    }
    static void write(Path path, JsonObject data, boolean replace) throws IOException {
        Path temp = Files.createTempFile(path.getParent(),"receipt-", ".tmp");
        try {
            try (FileChannel file = FileChannel.open(temp, StandardOpenOption.WRITE)) {
                ByteBuffer bytes = StandardCharsets.UTF_8.encode(data.toString());
                while (bytes.hasRemaining()) file.write(bytes);
                file.force(true);
            }
            if (!replace && Files.exists(path)) throw new FileAlreadyExistsException(path.toString());
            Files.move(temp,path,StandardCopyOption.ATOMIC_MOVE,StandardCopyOption.REPLACE_EXISTING);
            // Linux production needs the rename itself durable before any world mutation.
            if (!System.getProperty("os.name").startsWith("Windows")) {
                try (FileChannel dir = FileChannel.open(path.getParent(),StandardOpenOption.READ)) { dir.force(true); }
            }
        } finally { Files.deleteIfExists(temp); }
    }
    static int count(Container inventory, int slots, ItemStack sample) {
        return count(inventory, slots, sample, false);
    }
    private static boolean matches(ItemStack stack, ItemStack sample, boolean allowUsedTool) {
        if (allowUsedTool && sample.is(Items.STONE_PICKAXE))
            return stack.is(Items.STONE_PICKAXE) &&
                (!stack.isDamageableItem() || stack.getDamageValue() < stack.getMaxDamage());
        return ItemStack.isSameItemSameComponents(sample, stack);
    }
    static int stock(Container chest, ItemStack sample) {
        return count(chest, chest.getContainerSize(), sample, true);
    }
    private static int count(Container inventory, int slots, ItemStack sample, boolean allowUsedTool) {
        int total = 0;
        for (int slot = 0; slot < slots; slot++) {
            ItemStack stack = inventory.getItem(slot);
            if (matches(stack, sample, allowUsedTool)) total += stack.getCount();
        }
        return total;
    }
    private static int room(ItemStack stack, ItemStack sample) {
        if (stack.isEmpty()) return sample.getMaxStackSize();
        return ItemStack.isSameItemSameComponents(stack,sample) ? stack.getMaxStackSize() - stack.getCount() : 0;
    }
    static int capacity(Container chest, ItemStack sample) {
        int space = 0;
        for (int slot = 0; slot < chest.getContainerSize(); slot++) space += room(chest.getItem(slot), sample);
        return space;
    }
    Destination destination(boolean load) {
        BlockPos pos = new BlockPos(config.at().x(),config.at().y(),config.at().z());
        for (ServerLevel level : server.getAllLevels()) {
            if (!level.dimension().identifier().toString().equals("minecraft:" + config.dimension())) continue;
            if (load) level.getChunkAt(pos);
            if (!level.hasChunkAt(pos)) return null;
            if (!level.getBlockState(pos).is(Blocks.CHEST) ||
                level.getBlockState(pos).getValue(ChestBlock.TYPE) != ChestType.SINGLE ||
                !(level.getBlockEntity(pos) instanceof ChestBlockEntity chest)) return new Destination(level, pos, null);
            return new Destination(level, pos, chest);
        }
        return null;
    }
    ServerPlayer eligibleWorker(Destination target) {
        ServerPlayer agent = server.getPlayerList().getPlayerByName(config.agent());
        if (target == null || target.chest() == null || !OrdersMod.authenticated(agent) ||
            agent.level() != target.level() || agent.isCreative() || agent.isSpectator() ||
            !agent.mayInteract(target.level(), target.pos()) ||
            !target.chest().canOpen(agent) || ChestBlock.isChestBlockedAt(target.level(), target.pos())) return null;
        return agent;
    }
    ServerPlayer worker(Destination target) {
        ServerPlayer agent = eligibleWorker(target);
        return agent != null && agent.isWithinBlockInteractionRange(target.pos(), 0) ? agent : null;
    }
    static CustomData custom(ChestBlockEntity chest) {
        return chest.components().getOrDefault(DataComponents.CUSTOM_DATA, CustomData.EMPTY);
    }
    static void mark(ChestBlockEntity chest, String marker, String proof) {
        chest.setComponents(DataComponentMap.builder().addAll(chest.components())
            .set(DataComponents.CUSTOM_DATA, custom(chest).update(tag -> tag.putString(marker, proof))).build());
        chest.setChanged();
    }
    boolean move(ServerPlayer agent, ChestBlockEntity chest, ItemStack sample, int quantity, String marker, String proof) {
        return move(agent, chest, sample, quantity, marker, proof, false);
    }
    private boolean move(ServerPlayer agent, ChestBlockEntity chest, ItemStack sample, int quantity, String marker, String proof, boolean allowUsedTool) {
        Container inventory = agent.getInventory();
        int carried = count(inventory, 36, sample, allowUsedTool);
        int before = count(chest, chest.getContainerSize(), sample, allowUsedTool);
        int remaining = quantity;
        for (int slot = 0; remaining > 0 && slot < 36; slot++) {
            ItemStack stack = inventory.getItem(slot);
            if (!matches(stack, sample, allowUsedTool)) continue;
            for (int dest = 0; remaining > 0 && dest < chest.getContainerSize(); dest++) {
                stack = inventory.getItem(slot);
                if (stack.isEmpty()) break;
                ItemStack prior = chest.getItem(dest);
                int add = Math.min(remaining, Math.min(stack.getCount(), room(prior, stack)));
                if (add == 0) continue;
                ItemStack moved = inventory.removeItem(slot, add);
                chest.setItem(dest, moved.copyWithCount(prior.getCount() + moved.getCount()));
                remaining -= moved.getCount();
            }
        }
        if (carried - count(inventory, 36, sample, allowUsedTool) != quantity ||
            count(chest, chest.getContainerSize(), sample, allowUsedTool) - before != quantity) return false;
        mark(chest, marker, proof);
        inventory.setChanged();
        agent.inventoryMenu.broadcastChanges();
        return server.saveEverything(true, true, true);
    }
    JsonObject process(JsonObject req, boolean transfer) {
        UUID id = UUID.fromString(req.get("id").getAsString());
        UUID.fromString(req.get("owner").getAsString());
        String item = req.get("item").getAsString();
        int quantity = req.get("count").getAsInt();
        ItemStack sample = sample(item);
        if (quantity < 1 || quantity > 64 ||
            !config.world().equals(req.get("world").getAsString()) || !config.dimension().equals(req.get("dimension").getAsString()) ||
            !OrdersMod.JSON.toJsonTree(config.at()).equals(req.get("at"))) return OrdersMod.status("review");
        Destination target = destination(!transfer);
        ChestBlockEntity chest = target == null ? null : target.chest();
        Path record = directory.resolve(id + ".json");
        String marker = "mc_agent_delivery_" + id;
        CustomData custom = chest == null ? CustomData.EMPTY : custom(chest);
        try {
            if (Files.exists(record)) {
                JsonObject saved = OrdersMod.JSON.fromJson(Files.readString(record),JsonObject.class);
                for (String field : new String[]{"id","owner","item","count","world","dimension","at"})
                    if (!req.get(field).equals(saved.get(field))) return OrdersMod.status("review");
                if (!"delivered".equals(saved.get("status").getAsString()) || chest == null ||
                    !custom.copyTag().getStringOr(marker,"").equals(saved.get("proof").getAsString())) return OrdersMod.status("review");
                return saved;
            }
            if (!transfer || custom.copyTag().contains(marker)) return OrdersMod.status("review");
            ServerPlayer agent = worker(target);
            if (agent == null) return OrdersMod.status("unavailable");
            Container inventory = agent.getInventory();
            if (req.has("stockTarget")) {
                int targetStock = req.get("stockTarget").getAsInt();
                if (targetStock < 1 || targetStock > 64) return OrdersMod.status("review");
                if (targetStock - stock(chest, sample) != quantity)
                    return OrdersMod.status("stock_changed");
            }
            boolean allowUsed = req.has("stockTarget") || (req.has("allowUsedTool") && req.get("allowUsedTool").getAsBoolean());
            int carried = count(inventory,36,sample,allowUsed);
            if (carried < quantity) return OrdersMod.status("short");
            if (capacity(chest, sample) < quantity) return OrdersMod.status("full");

            JsonObject saved = req.deepCopy();
            String proof = UUID.randomUUID().toString();
            saved.addProperty("proof",proof);
            saved.addProperty("status","prepared");
            write(record,saved,false);
            if (!move(agent, chest, sample, quantity, marker, proof, allowUsed)) return OrdersMod.status("review");
            saved.addProperty("status","delivered");
            saved.addProperty("time",System.currentTimeMillis());
            saved.addProperty("deposited",quantity);
            saved.addProperty("debited",quantity);
            write(record,saved,true);
            return saved;
        } catch (IOException e) { return OrdersMod.status("review"); }
    }
}
