package mcagent;

import com.google.gson.JsonObject;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.LocalDate;
import java.util.List;
import java.util.UUID;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.Container;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.level.block.entity.ChestBlockEntity;

import static mcagent.OrdersMod.JSON;
import static mcagent.OrdersMod.status;

// All operations run on the Minecraft server thread. One durable journal
// covers the whole allowance, even after configuration changes and restarts.
final class RationLedger {
    record Policy(int floor, int daily, int total) {
        Policy {
            BreadBudget.validate(floor, daily, total);
        }
    }
    private static final String MARKER = "mc_agent_rations";
    private static final ItemStack BREAD = new ItemStack(Items.BREAD);
    private static final List<ItemStack> FOODS = List.of(BREAD, new ItemStack(Items.COOKED_BEEF),
        new ItemStack(Items.COOKED_PORKCHOP), new ItemStack(Items.BAKED_POTATO), new ItemStack(Items.APPLE),
        new ItemStack(Items.SWEET_BERRIES), new ItemStack(Items.CARROT));
    private final Path file = Path.of("mc-agent-orders", "rations.json");
    private final OrdersMod.Settings config;
    private final MinecraftServer server;
    private final DeliveryLedger ledger;
    private final Policy limits;
    private final UUID anchor;

    RationLedger(MinecraftServer server, OrdersMod.Settings config, DeliveryLedger ledger) {
        this.server = server;
        this.config = config;
        this.ledger = ledger;
        limits = config.rations();
        anchor = config.rationAnchor() == null ? null : UUID.fromString(config.rationAnchor());
    }

    private boolean matches(JsonObject data) {
        return config.world().equals(data.get("world").getAsString()) &&
            config.dimension().equals(data.get("dimension").getAsString()) &&
            JSON.toJsonTree(config.at()).equals(data.get("at"));
    }

    // Established installations can require an existing delivery proof
    // before the first withdrawal. Subsequent claims also require our seal.
    private boolean anchored(ChestBlockEntity chest) throws IOException {
        if (anchor == null) return true;
        var path = file.resolveSibling("receipts").resolve(anchor + ".json");
        var receipt = JSON.fromJson(Files.readString(path), JsonObject.class);
        var proof = UUID.fromString(receipt.get("proof").getAsString()).toString();
        return matches(receipt) && "delivered".equals(receipt.get("status").getAsString()) &&
            anchor.toString().equals(receipt.get("id").getAsString()) &&
            proof.equals(DeliveryLedger.custom(chest).copyTag().getStringOr("mc_agent_delivery_" + anchor, ""));
    }

    private static int amount(JsonObject entry, String field) {
        var value = entry.getAsJsonPrimitive(field);
        if (!value.isNumber()) throw new IllegalStateException("Non-numeric ration record");
        int n = value.getAsBigDecimal().intValueExact();
        if (n < 0) throw new IllegalStateException("Negative ration record");
        return n;
    }

    private JsonObject read() throws IOException {
        if (!Files.notExists(file)) return JSON.fromJson(Files.readString(file), JsonObject.class);
        var data = new JsonObject();
        data.addProperty("world", config.world());
        data.addProperty("dimension", config.dimension());
        data.add("at", JSON.toJsonTree(config.at()));
        data.addProperty("agent", config.agent());
        data.add("claims", new JsonObject());
        return data;
    }

    static int carried(Container inventory) {
        return FOODS.stream().mapToInt(item -> DeliveryLedger.count(inventory, 36, item)).sum();
    }

    private static int room(Container inventory) {
        int free = 0;
        for (int slot = 0; slot < 36; slot++) free += DeliveryLedger.room(inventory.getItem(slot), BREAD);
        return free;
    }

    private static int bread(Container inventory) {
        return DeliveryLedger.count(inventory, 36, BREAD);
    }

    private boolean move(ServerPlayer worker, ChestBlockEntity chest, int count, int before, int stock, String proof) {
        Container bag = worker.getInventory();
        int remaining = count;
        for (int slot = 0; slot < chest.getContainerSize() && remaining > 0; slot++) {
            for (int dest = 0; dest < 36 && remaining > 0; dest++) {
                var stack = chest.getItem(slot);
                if (!ItemStack.isSameItemSameComponents(stack, BREAD)) break;
                var prior = bag.getItem(dest);
                int n = Math.min(remaining, Math.min(stack.getCount(), DeliveryLedger.room(prior, BREAD)));
                if (n <= 0) continue;
                var moved = chest.removeItem(slot, n);
                if (moved.getCount() != n || !ItemStack.isSameItemSameComponents(moved, BREAD)) return false;
                bag.setItem(dest, moved.copyWithCount(prior.getCount() + n));
                remaining -= n;
            }
        }
        if (remaining != 0 || bread(bag) != before + count || DeliveryLedger.stock(chest, BREAD) != stock - count)
            return false;
        DeliveryLedger.mark(chest, MARKER, proof);
        bag.setChanged();
        worker.inventoryMenu.broadcastChanges();
        return server.saveEverything(true, true, true);
    }

    JsonObject process(String path, JsonObject request) {
        try {
            if (!matches(request)) return status("review");
            boolean observe = path.equals("/rations/status");
            boolean receipt = path.equals("/rations/receipt");
            if (!observe && !receipt && !path.equals("/rations/claim")) return status("review");
            if (!receipt && !JSON.toJsonTree(limits).equals(request.get("policy"))) return status("review");
            var target = ledger.destination(false);
            var worker = ledger.eligibleWorker(target);
            if (worker == null || !worker.isAlive() ||
                config.pilotVersion() != null && (worker.level() != server.overworld() ||
                    !PilotActions.inside(server, worker.blockPosition()) || !PilotActions.inside(server, target.pos())))
                return status("unavailable");
            var chest = target.chest();
            if (!anchored(chest)) return status("review");
            var data = read();
            if (!matches(data) || !config.agent().equals(data.get("agent").getAsString())) return status("review");
            var claims = data.getAsJsonObject("claims");
            var budget = new BreadBudget(limits.floor(), limits.daily(), limits.total(), System.currentTimeMillis());
            String proof = "";
            for (var entry : claims.entrySet()) {
                var r = entry.getValue().getAsJsonObject();
                if (!"claimed".equals(r.get("status").getAsString())) return status("review");
                int quantity = amount(r, "count"), held = amount(r, "carried"), bread = amount(r, "bread");
                int stock = amount(r, "stock"), stockAfter = amount(r, "stockAfter");
                LocalDate date = LocalDate.parse(r.get("day").getAsString());
                if (!entry.getKey().equals(UUID.fromString(r.get("id").getAsString()).toString()) ||
                    stock > 1728 || stockAfter < 1 || stock - stockAfter != quantity ||
                    amount(r, "breadAfter") - bread != quantity || bread > held ||
                    held >= BreadBudget.TARGET || quantity > BreadBudget.TARGET - held ||
                    r.get("time").getAsLong() <= 0) return status("review");
                proof = UUID.fromString(r.get("proof").getAsString()).toString();
                budget.account(date, quantity, amount(r, "today"), amount(r, "used"));
            }
            var tag = DeliveryLedger.custom(chest).copyTag();
            if (tag.contains(MARKER) != !claims.isEmpty() ||
                !proof.equals(tag.getStringOr(MARKER, ""))) return status("review");
            String id = observe ? "" : UUID.fromString(request.get("id").getAsString()).toString();
            if (claims.has(id)) return claims.getAsJsonObject(id);
            if (receipt) return status("review"); // Never turn a read into another withdrawal.

            var inventory = worker.getInventory();
            int stock = DeliveryLedger.stock(chest, BREAD);
            int held = carried(inventory);
            int before = bread(inventory);
            int bagRoom = room(inventory);
            int count = budget.available(stock, held, bagRoom);
            int today = budget.today(), used = budget.used();
            var result = status("observed");
            result.addProperty("stock", stock);
            result.addProperty("bread", before);
            result.addProperty("carried", held);
            result.addProperty("day", budget.day.toString());
            result.addProperty("today", today);
            result.addProperty("used", used);
            result.addProperty("count", count);
            if (observe) {
                // Advice is transient. It never forms part of a withdrawal or its receipt.
                if (request.has("includeSpace") && request.get("includeSpace").getAsBoolean()) {
                    var space = new JsonObject();
                    space.addProperty("chest", DeliveryLedger.capacity(chest, BREAD));
                    space.addProperty("bag", bagRoom);
                    result.add("space", space);
                }
                return result;
            }

            if (ledger.worker(target) != worker || worker.containerMenu != worker.inventoryMenu)
                return status("unavailable");
            long now = System.currentTimeMillis();
            long issued = request.get("issuedAt").getAsLong();
            if (issued < now - 5000 || issued > now + 1000 || !budget.day.equals(BreadBudget.date(now)) ||
                count < 1 || !result.equals(request.get("quote")))
                return status("changed");
            result.addProperty("id", id);
            result.addProperty("status", "prepared");
            proof = UUID.randomUUID().toString();
            result.addProperty("proof", proof);
            result.addProperty("used", used + count);
            result.addProperty("today", today + count);
            claims.add(id, result);
            DeliveryLedger.write(file, data, true);
            if (!move(worker, chest, count, before, stock, proof)) return status("review");
            result.addProperty("status", "claimed");
            result.addProperty("stockAfter", stock - count);
            result.addProperty("breadAfter", before + count);
            result.addProperty("time", System.currentTimeMillis());
            DeliveryLedger.write(file, data, true);
            return result;
        } catch (IOException | RuntimeException error) {
            System.getLogger("mc_agent_orders").log(System.Logger.Level.WARNING, "Ration ledger requires review", error);
            return status("review");
        }
    }
}
