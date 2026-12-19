package mcagent;

import com.google.gson.JsonObject;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.UUID;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.level.block.ChestBlock;
import net.minecraft.world.level.block.entity.ChestBlockEntity;

import static mcagent.OrdersMod.JSON;
import static mcagent.OrdersMod.status;

/** All operations run on the Minecraft server thread. */
final class RestockLedger {
    record Increase(String rule, int base, int total) {
        Increase {
            if (!UUID.fromString(rule).toString().equals(rule) || base < 1 || total <= base)
                throw new IllegalArgumentException("Invalid restock increase");
        }
    }

    private static final String BOX = "mc_agent_restock_box";
    private final MinecraftServer server;
    private final OrdersMod.Settings config;
    private final DeliveryLedger deliveries;
    private final Path directory = Path.of("mc-agent-orders", "restock");
    private final Path current = directory.resolve("current.json");

    RestockLedger(MinecraftServer server, OrdersMod.Settings config, DeliveryLedger deliveries) throws IOException {
        this.server = server;
        this.config = config;
        this.deliveries = deliveries;
        Files.createDirectories(directory);
    }

    JsonObject process(String operation, JsonObject request) throws IOException {
        String id = uuid(request, operation.equals("authorize") ? "id" : "rule");
        JsonObject latest = read(current);
        boolean isCurrent = latest != null && latest.get("id").getAsString().equals(id);
        Path archive = directory.resolve(id + ".json");
        if (operation.equals("authorize")) {
            if (latest != null && !consistent(latest, uuid(latest, "id"))) return status("review");
            return authorize(request, id, latest, isCurrent, archive);
        }
        JsonObject state = isCurrent ? latest : read(archive);
        if (state != null && !consistent(state, id)) return status("review");
        return switch (operation) {
            case "revoke" -> revoke(id, state, isCurrent ? current : archive);
            case "observe" -> {
                if (state == null) yield status("missing");
                if (revoked(state)) yield information(state, false);
                if (!isCurrent || !paired(request, state)) {
                    JsonObject result = status("review");
                    result.addProperty("limit", limit(state));
                    yield result;
                }
                yield information(state, true);
            }
            case "receipt", "deliver" -> transfer(operation.equals("deliver"), request, state, isCurrent);
            default -> throw new IllegalArgumentException("Unknown restock operation");
        };
    }

    private JsonObject authorize(JsonObject rule, String id, JsonObject latest, boolean isCurrent, Path archive) throws IOException {
        int low = number(rule, "threshold", 1, 1727);
        number(rule, "target", low + 1, 1728);
        number(rule, "limit", 1, Integer.MAX_VALUE);
        if (!destinationMatches(rule)) return status("review");
        JsonObject zone = rule.getAsJsonObject("zone");
        JsonObject at = rule.getAsJsonObject("at");
        if (!config.dimension().equals(zone.get("dimension").getAsString())) return status("review");
        for (String axis : new String[]{"x", "y", "z"}) {
            int coordinate = at.get(axis).getAsInt();
            if (coordinate < zone.getAsJsonObject("min").get(axis).getAsInt() ||
                coordinate > zone.getAsJsonObject("max").get(axis).getAsInt()) return status("review");
        }
        if (isCurrent)
            return rule.equals(latest.getAsJsonObject("rule")) ? information(latest, true) : status("review");
        if (Files.exists(archive)) return status("inactive");
        if (latest != null && (latest.has("pending") || (!revoked(latest) && left(latest) > 0))) return status("busy");
        DeliveryLedger.Destination target = deliveries.destination(true);
        if (target == null || target.chest() == null) return status("unavailable");
        ChestBlockEntity chest = target.chest();
        String identity = tag(chest).getStringOr(BOX, "");
        if (identity.isEmpty()) {
            identity = UUID.randomUUID().toString();
            DeliveryLedger.mark(chest, BOX, identity);
            if (!server.saveEverything(true, true, true)) return status("review");
        }
        if (latest != null) {
            Path previous = directory.resolve(uuid(latest, "id") + ".json");
            DeliveryLedger.write(previous, latest, true);
        }
        JsonObject next = new JsonObject();
        next.addProperty("id", id);
        next.add("rule", rule);
        next.addProperty("box", identity);
        next.addProperty("used", 0);
        next.addProperty("revoked", false);
        next.add("receipts", new JsonObject());
        DeliveryLedger.write(current, next, true);
        return information(next, false);
    }

    private JsonObject revoke(String id, JsonObject state, Path file) throws IOException {
        if (state == null) {
            state = new JsonObject();
            state.addProperty("id", id);
            state.addProperty("revoked", true);
            state.addProperty("used", 0);
            state.add("receipts", new JsonObject());
            DeliveryLedger.write(file, state, false);
        } else if (!revoked(state)) {
            state.addProperty("revoked", true);
            DeliveryLedger.write(file, state, true);
        }
        return information(state, false);
    }

    private JsonObject information(JsonObject state, boolean load) {
        JsonObject result = status(revoked(state) ? "revoked" : "active");
        result.addProperty("used", state.get("used").getAsInt());
        result.addProperty("pending", state.has("pending"));
        if (revoked(state)) return result;
        result.addProperty("limit", limit(state));
        JsonObject rule = state.getAsJsonObject("rule");
        if (!destinationMatches(rule)) return withStatus(result, "review");
        DeliveryLedger.Destination target = deliveries.destination(load);
        if (target == null) return withStatus(result, "unavailable");
        if (!boxMatches(state, target.chest()) || !latestMatches(state, target.chest()))
            return withStatus(result, "review");
        ItemStack sample = new ItemStack(Items.OAK_LOG);
        result.addProperty("stock", DeliveryLedger.count(target.chest(), target.chest().getContainerSize(), sample));
        result.addProperty("space", ChestBlock.isChestBlockedAt(target.level(), target.pos()) ? 0 :
            DeliveryLedger.capacity(target.chest(), sample));
        ServerPlayer agent = deliveries.eligibleWorker(target);
        result.addProperty("accessible", agent != null);
        result.addProperty("reachable", agent != null && agent.isWithinBlockInteractionRange(target.pos(), 0));
        result.addProperty("carried", agent == null ? 0 : DeliveryLedger.count(agent.getInventory(), 36, sample));
        return result;
    }

    private JsonObject transfer(boolean write, JsonObject request, JsonObject state, boolean isCurrent) throws IOException {
        String batch = uuid(request, "batch");
        int maximum = number(request, "maximum", 1, 64);
        if (state == null) return status("review");
        JsonObject receipts = state.getAsJsonObject("receipts");
        JsonObject prior = receipts.getAsJsonObject(batch);
        if (prior != null) {
            if (prior.get("maximum").getAsInt() != maximum) return status("review");
            DeliveryLedger.Destination target = deliveries.destination(!write);
            if (target == null) return status("unavailable");
            return boxMatches(state, target.chest()) && receiptMatches(batch, prior, target.chest()) ?
                prior : status("review");
        }
        if (revoked(state)) return status("revoked");
        if (!write || !isCurrent || state.has("pending") || !paired(request, state) ||
            !destinationMatches(state.getAsJsonObject("rule")))
            return status("review");
        DeliveryLedger.Destination target = deliveries.destination(false);
        if (target == null) return status("unavailable");
        ChestBlockEntity chest = target.chest();
        if (!boxMatches(state, chest) || !latestMatches(state, chest)) return status("review");
        ItemStack sample = new ItemStack(Items.OAK_LOG);
        int stock = DeliveryLedger.count(chest, chest.getContainerSize(), sample);
        int gap = state.getAsJsonObject("rule").get("target").getAsInt() - stock;
        if (gap <= 0 || left(state) <= 0) {
            JsonObject result = status(gap <= 0 ? "satisfied" : "exhausted");
            result.addProperty("stock", stock);
            return result;
        }
        int space = DeliveryLedger.capacity(chest, sample);
        if (space == 0 || ChestBlock.isChestBlockedAt(target.level(), target.pos())) return status("full");
        ServerPlayer agent = deliveries.worker(target);
        if (agent == null) return status("unavailable");
        int quantity = Math.min(Math.min(maximum, gap), Math.min(left(state), space));
        if (DeliveryLedger.count(agent.getInventory(), 36, sample) < quantity) return status("short");

        JsonObject record = status("prepared");
        record.addProperty("batch", batch);
        record.addProperty("rule", uuid(state, "id"));
        record.addProperty("maximum", maximum);
        record.addProperty("item", "oak_log");
        record.addProperty("world", config.world());
        record.addProperty("dimension", config.dimension());
        record.add("at", JSON.toJsonTree(config.at()));
        String proof = UUID.randomUUID().toString();
        record.addProperty("proof", proof);
        record.addProperty("count", quantity);
        receipts.add(batch, record);
        state.addProperty("pending", batch);
        DeliveryLedger.write(current, state, true);
        if (!deliveries.move(agent, chest, sample, quantity, marker(batch), proof)) return status("review");
        record.addProperty("status", "delivered");
        record.addProperty("deposited", quantity);
        record.addProperty("debited", quantity);
        record.addProperty("stockAfter", stock + quantity);
        record.addProperty("time", System.currentTimeMillis());
        record.addProperty("used", state.get("used").getAsInt() + quantity);
        state.add("used", record.get("used"));
        state.addProperty("last", batch);
        state.remove("pending");
        DeliveryLedger.write(current, state, true);
        return record;
    }

    private boolean destinationMatches(JsonObject rule) {
        return config.world().equals(rule.get("world").getAsString()) &&
            config.dimension().equals(rule.get("dimension").getAsString()) && JSON.toJsonTree(config.at()).equals(rule.get("at"));
    }

    private static JsonObject read(Path file) throws IOException {
        if (Files.notExists(file)) return null;
        JsonObject state = JSON.fromJson(Files.readString(file), JsonObject.class);
        if (state == null) throw new IOException("Empty restock ledger");
        return state;
    }

    private static boolean revoked(JsonObject state) { return state.get("revoked").getAsBoolean(); }

    private Increase increase(JsonObject state) {
        Increase value = config.restockLimit();
        return value != null && value.rule().equals(uuid(state, "id")) ? value : null;
    }

    private int limit(JsonObject state) {
        int base = number(state.getAsJsonObject("rule"), "limit", 1, Integer.MAX_VALUE);
        Increase value = increase(state);
        if (value == null) return base;
        if (base != value.base()) throw new IllegalArgumentException("Restock limit changed");
        return value.total();
    }

    private boolean paired(JsonObject request, JsonObject state) {
        Increase value = increase(state);
        return value == null ? !request.has("increase") :
            JSON.toJsonTree(value).equals(request.get("increase")) && limit(state) == value.total();
    }

    private int left(JsonObject state) {
        return Math.max(0, limit(state) - number(state, "used", 0, Integer.MAX_VALUE));
    }

    // Check the complete receipt chain independently of JSON member order and
    // of today's cap. Lowering a cap must not erase a previous delivery.
    private static boolean consistent(JsonObject state, String id) {
        try {
            if (!id.equals(uuid(state, "id")) || !state.getAsJsonPrimitive("revoked").isBoolean()) return false;
            int used = number(state, "used", 0, Integer.MAX_VALUE);
            var receipts = state.getAsJsonObject("receipts");
            if (!state.has("rule"))
                return revoked(state) && used == 0 && receipts.isEmpty() && !state.has("pending") && !state.has("last");
            var rule = state.getAsJsonObject("rule");
            if (!id.equals(uuid(rule, "id"))) return false;
            int target = number(rule, "target", number(rule, "threshold", 1, 1727) + 1, 1728);
            number(rule, "limit", 1, Integer.MAX_VALUE);
            uuid(state, "box");
            var chain = new java.util.TreeMap<Integer, Integer>();
            String last = null, pending = null;
            for (var entry : receipts.entrySet()) {
                var record = entry.getValue().getAsJsonObject();
                String batch = uuid(record, "batch");
                if (!entry.getKey().equals(batch) || !uuid(record, "rule").equals(id) ||
                    !"oak_log".equals(record.get("item").getAsString())) return false;
                for (String field : new String[]{"at", "world", "dimension"})
                    if (!rule.get(field).equals(record.get(field))) return false;
                uuid(record, "proof");
                int count = number(record, "count", 1, number(record, "maximum", 1, 64));
                switch (record.get("status").getAsString()) {
                    case "prepared" -> {
                        if (pending != null) return false;
                        pending = batch;
                    }
                    case "delivered" -> {
                        number(record, "debited", count, count);
                        number(record, "deposited", count, count);
                        number(record, "stockAfter", count, target);
                        if (record.get("time").getAsBigDecimal().longValueExact() <= 0) return false;
                        int after = number(record, "used", count, used);
                        if (chain.put(after, count) != null) return false;
                        if (after == used) last = batch;
                    }
                    default -> { return false; }
                }
            }
            int previous = 0;
            for (var step : chain.entrySet()) {
                if (step.getKey() - step.getValue() != previous) return false;
                previous = step.getKey();
            }
            return used == previous &&
                (last == null ? !state.has("last") : last.equals(uuid(state, "last"))) &&
                (pending == null ? !state.has("pending") : pending.equals(uuid(state, "pending")));
        } catch (RuntimeException malformed) {
            return false;
        }
    }

    private static String uuid(JsonObject object, String field) {
        String raw = object.get(field).getAsString();
        String id = UUID.fromString(raw).toString();
        if (!id.equals(raw)) throw new IllegalArgumentException("Invalid UUID");
        return id;
    }

    private static int number(JsonObject object, String field, int min, int max) {
        var value = object.getAsJsonPrimitive(field);
        if (!value.isNumber()) throw new IllegalArgumentException("Expected integer " + field);
        int integer = value.getAsBigDecimal().intValueExact();
        if (integer < min || integer > max) throw new IllegalArgumentException("Invalid " + field);
        return integer;
    }

    private static CompoundTag tag(ChestBlockEntity chest) { return DeliveryLedger.custom(chest).copyTag(); }
    private static String marker(String batch) { return "mc_agent_restock_" + batch; }

    private static boolean boxMatches(JsonObject state, ChestBlockEntity chest) {
        return chest != null && tag(chest).getStringOr(BOX, "").equals(state.get("box").getAsString());
    }

    private static boolean latestMatches(JsonObject state, ChestBlockEntity chest) {
        if (!state.has("last")) return true;
        String batch = state.get("last").getAsString();
        return receiptMatches(batch, state.getAsJsonObject("receipts").getAsJsonObject(batch), chest);
    }

    private static boolean receiptMatches(String batch, JsonObject record, ChestBlockEntity chest) {
        return record.get("status").getAsString().equals("delivered") &&
            tag(chest).getStringOr(marker(batch), "").equals(record.get("proof").getAsString());
    }

    private static JsonObject withStatus(JsonObject result, String next) {
        result.addProperty("status", next);
        return result;
    }
}
