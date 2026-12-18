package mcagent;

import com.google.gson.JsonObject;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.function.Function;
import java.util.regex.Pattern;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.level.GameType;

import static mcagent.OrdersMod.JSON;
import static mcagent.OrdersMod.authenticated;
import static mcagent.OrdersMod.status;

// Only a literal, authenticated in-game command can arm a transfer. The Agent
// knows the proposed quantities but never receives the confirmation code.
final class CampHandoff {
    private static final Pattern OFFER = Pattern.compile("递交\\s+(面包|火把|木锄|种用胡萝卜)(?:\\s+([1-4]))?");
    private static final Pattern CONFIRM = Pattern.compile("确认递交\\s+([0-9a-fA-F]{8})");
    private static final long LIFETIME = 30_000;
    private static final String CHANGED = "递交条件已变化。请靠近我，拿好普通物品并重新发起。";
    private static final String REVIEW = "递交结果待核，请先用 /lofii 我的递交 查询，暂勿再交。";

    private final MinecraftServer server;
    private final OrdersMod.Settings config;
    private final CampGarden garden;
    private final Function<ServerPlayer, UUID> session;
    private final Function<JsonObject, CompletableFuture<JsonObject>> ask;
    private final Path directory = Path.of("mc-agent-orders", "handoffs");
    private final Path pending = directory.resolve("pending.json");
    private final Map<UUID, Proposal> offers = new HashMap<>();

    record Terms(UUID id, UUID owner, UUID session, UUID workerSession, String world, String dimension,
                 OrdersMod.Point donorAt, OrdersMod.Point workerAt, String item, int count,
                 int slot, int held, int before, int carried, UUID garden) {}
    private static final class Proposal {
        final Terms terms;
        final long created = System.currentTimeMillis();
        final long tick = System.nanoTime();
        final String code = UUID.randomUUID().toString().substring(0, 8);
        boolean shown;
        long armed;
        Proposal(Terms terms) { this.terms = terms; }
        boolean expired() {
            long age = System.currentTimeMillis() - created;
            return age < 0 || age >= LIFETIME || System.nanoTime() - tick >= LIFETIME * 1_000_000;
        }
    }

    CampHandoff(MinecraftServer server, OrdersMod.Settings config, Function<ServerPlayer,UUID> session, CampGarden garden,
                Function<JsonObject, CompletableFuture<JsonObject>> ask) throws IOException {
        this.server = server;
        this.config = config;
        this.garden = garden;
        this.session = session;
        this.ask = ask;
        if (config.campHandoff()) Files.createDirectories(directory);
    }

    boolean blocked() { return !Files.notExists(pending); }

    private static OrdersMod.Point at(ServerPlayer p) {
        return new OrdersMod.Point(p.getBlockX(), p.getBlockY(), p.getBlockZ());
    }

    static boolean available(ServerPlayer p) {
        return authenticated(p) && p.isAlive() && p.gameMode() == GameType.SURVIVAL &&
            !p.isSleeping() && !p.isUsingItem() && p.containerMenu == p.inventoryMenu &&
            p.inventoryMenu.getCarried().isEmpty();
    }

    private static ItemStack sample(String item) {
        return new ItemStack(switch (item) {
            case "bread" -> Items.BREAD;
            case "torch" -> Items.TORCH;
            case "carrot" -> Items.CARROT;
            case "wooden_hoe" -> Items.WOODEN_HOE;
            default -> throw new IllegalArgumentException("Unexpected handoff item");
        });
    }

    private ItemStack received(Terms terms) {
        var plain = sample(terms.item());
        return terms.garden() == null ? plain : garden.reserve(plain);
    }
    private ServerPlayer worker() {
        return server.getPlayerList().getPlayerByName(config.agent());
    }

    private Terms measure(ServerPlayer donor, String item, int count, UUID id) {
        ServerPlayer recipient = worker();
        if (!available(donor) || !available(recipient) || donor == recipient ||
            donor.level() != recipient.level() || donor.distanceToSqr(recipient) > 16 ||
            !donor.hasLineOfSight(recipient) || !recipient.hasLineOfSight(donor) ||
            (config.pilotVersion() != null && (recipient.level() != server.overworld() ||
              !PilotActions.inside(server, donor.blockPosition()) ||
              !PilotActions.inside(server, recipient.blockPosition())))) return null;

        var kind = sample(item);
        var hand = donor.getMainHandItem();
        if (!ItemStack.isSameItemSameComponents(hand, kind) || hand.getCount() < count || count < 1) return null;
        if (garden.blocked()) return null;
        UUID plot = null;
        if (item.equals("carrot") || item.equals("wooden_hoe")) {
            plot = garden.material(donor, item);
            if (plot == null) return null;
            kind = garden.reserve(kind);
        }
        var bag = recipient.getInventory();
        int carried = RationLedger.carried(bag);
        if (item.equals("bread") ? count + carried > BreadBudget.TARGET : count != 1) return null;
        int space = 0;
        for (int slot = 0; slot < 36; slot++) {
            ItemStack stack = bag.getItem(slot);
            if (item.equals("torch") && (stack.is(Items.TORCH) || stack.is(Items.COAL))) return null;
            space += DeliveryLedger.room(stack, kind);
        }
        if (space < count) return null;
        return new Terms(id, donor.getUUID(), session.apply(donor), session.apply(recipient), config.world(),
            donor.level().dimension().identifier().getPath(), at(donor), at(recipient), item, count,
            donor.getInventory().getSelectedSlot(), hand.getCount(), DeliveryLedger.count(bag, 36, kind), carried, plot);
    }

    private boolean matches(ServerPlayer donor, Terms t) {
        return t.equals(measure(donor, t.item(), t.count(), t.id()));
    }
    private static void tell(ServerPlayer p, String text) {
        p.sendSystemMessage(Component.literal("lofii · " + text));
    }

    boolean command(ServerPlayer player, String text) {
        if (!text.equals("取消递交") && !text.startsWith("确认递交") &&
            !text.equals("递交") && !text.startsWith("递交 ")) return false;
        if (!config.campHandoff()) {
            tell(player, "这个营地没有启用当面递交。");
            return true;
        }
        UUID owner = player.getUUID();
        offers.values().removeIf(Proposal::expired);
        if (text.equals("取消递交")) {
            Proposal old = offers.get(owner);
            if (old != null && old.armed != 0) tell(player, "已确认，正在核对递交结果。");
            else {
                offers.remove(owner);
                tell(player, "已取消尚未确认的递交。");
            }
            return true;
        }
        if (text.startsWith("确认递交")) {
            Proposal old = offers.get(owner);
            var confirmation = CONFIRM.matcher(text);
            if (old != null && old.armed != 0) tell(player, "正在核对原递交，未重复发起。");
            else if (old == null || !old.shown || !confirmation.matches() ||
                !old.code.equalsIgnoreCase(confirmation.group(1)) || !matches(player, old.terms)) {
                offers.remove(owner);
                tell(player, "确认无效或已过期。" + CHANGED);
            } else {
                old.armed = System.currentTimeMillis();
                request(player, old, true);
            }
            return true;
        }
        Proposal prior = offers.get(owner);
        if (prior != null && prior.armed != 0) {
            tell(player, "正在核对原递交，请稍候。");
            return true;
        }
        offers.remove(owner);
        var offer = OFFER.matcher(text);
        if (!offer.matches()) {
            tell(player, "手持普通物品，可用 /lofii 递交 面包 2 或 /lofii 递交 火把。");
            return true;
        }
        int n = offer.group(2) == null ? 1 : Integer.parseInt(offer.group(2));
        String item = switch (offer.group(1)) {
            case "面包" -> "bread";
            case "木锄" -> "wooden_hoe";
            case "种用胡萝卜" -> "carrot";
            default -> "torch";
        };
        Terms terms = measure(player, item, n, UUID.randomUUID());
        if (terms == null || offers.size() >= 128) tell(player, "请核对缺口、数量和主手，双方须在生存模式下相距不超过 4 格且彼此可见。");
        else if (!Files.notExists(pending)) tell(player, REVIEW);
        else {
            Proposal proposal = new Proposal(terms);
            offers.put(owner, proposal);
            request(player, proposal, false);
        }
        return true;
    }

    private void request(ServerPlayer player, Proposal proposal, boolean confirmed) {
        Terms t = proposal.terms;
        JsonObject body = new JsonObject();
        body.addProperty("phase", confirmed ? "confirm" : "offer");
        body.addProperty("issuedAt", confirmed ? proposal.armed : proposal.created);
        body.add("terms", JSON.toJsonTree(t));
        ask.apply(body).whenComplete((response, error) -> server.execute(() -> {
            if (offers.get(t.owner()) != proposal) return;
            if (server.getPlayerList().getPlayer(t.owner()) != player || !authenticated(player) ||
                !session.apply(player).equals(t.session())) {
                offers.remove(t.owner());
                return;
            }
            if (error != null || response == null || !response.has("status")) {
                offers.remove(t.owner());
                tell(player, confirmed ? REVIEW : "暂时无法核实补给需要，未发起递交。");
                return;
            }
            if (!confirmed && response.get("status").getAsString().equals("offer")) {
                if (proposal.expired() || !matches(player, t)) {
                    offers.remove(t.owner());
                    tell(player, CHANGED);
                    return;
                }
                proposal.shown = true;
                long left = (LIFETIME - (System.currentTimeMillis() - proposal.created)) / 1000;
                String item = switch (t.item()) {
                    case "bread" -> t.count() + " 个普通面包";
                    case "carrot" -> "1 根普通胡萝卜，留作菜圃种用";
                    case "wooden_hoe" -> "1 把全新普通木锄，留作菜圃开垦";
                    default -> "1 支普通火把，用于原木屋照明";
                };
                tell(player, "将从你主手的 " + t.held() + " 件物品中交给我 " + item +
                    "。保持主手不变，在 " + Math.max(1, left) + " 秒内输入 /lofii 确认递交 " +
                    proposal.code + "，放弃请用 /lofii 取消递交。");
                return;
            }
            offers.remove(t.owner());
            tell(player, response.has("message") ? response.get("message").getAsString() :
                (confirmed ? REVIEW : CHANGED));
        }));
    }

    // Every exchange runs on the server thread. A prepared record left by a
    // crash blocks new debits even when the accompanying Agent DB is older.
    JsonObject process(String path, JsonObject input) {
        try {
            if (!path.equals("/handoff/receive") && !path.equals("/handoff/receipt")) return status("review");
            var terms = input.getAsJsonObject("terms");
            Terms t = JSON.fromJson(terms, Terms.class);
            if (t.id() == null || !JSON.toJsonTree(t).equals(terms) || !config.world().equals(t.world())) return status("review");
            Path file = directory.resolve(t.id() + ".json");
            if (!Files.notExists(file)) {
                var saved = JSON.fromJson(Files.readString(file), JsonObject.class);
                if (!terms.equals(saved.get("terms")) || !input.get("issuedAt").equals(saved.get("issuedAt")) ||
                    !config.agent().equals(saved.get("agent").getAsString()) ||
                    !"received".equals(saved.get("status").getAsString())) return status("review");
                return saved;
            }
            if (path.equals("/handoff/receipt") || !Files.notExists(pending)) return status("review");
            Proposal proposal = offers.get(t.owner());
            long issued = input.get("issuedAt").getAsLong(), now = System.currentTimeMillis();
            ServerPlayer sender = server.getPlayerList().getPlayer(t.owner());
            if (!config.campHandoff() || proposal == null || proposal.armed == 0 ||
                proposal.armed != issued || now < issued || now - issued > 5000 || proposal.expired() ||
                !proposal.terms.equals(t) || !matches(sender, t)) return status("changed");
            proposal.armed = -1; // consume the confirmation before attempting any write
            var proof = status("prepared");
            proof.add("terms", terms);
            proof.addProperty("agent", config.agent());
            proof.addProperty("proof", UUID.randomUUID().toString());
            proof.addProperty("issuedAt", issued);
            DeliveryLedger.write(pending, proof, false);
            if (!move(sender, worker(), t)) return status("review");
            proof.addProperty("status", "received");
            proof.addProperty("heldAfter", sender.getMainHandItem().getCount());
            proof.addProperty("after", DeliveryLedger.count(worker().getInventory(), 36, received(t)));
            proof.addProperty("carriedAfter", RationLedger.carried(worker().getInventory()));
            proof.addProperty("time", System.currentTimeMillis());
            DeliveryLedger.write(file, proof, false);
            Files.delete(pending);
            return proof;
        } catch (IOException | RuntimeException error) {
            System.getLogger("mc_agent_orders").log(System.Logger.Level.WARNING, "Handoff requires review", error);
            return status("review");
        }
    }

    private boolean move(ServerPlayer sender, ServerPlayer recipient, Terms t) {
        var kind = sample(t.item());
        var bag = recipient.getInventory();
        ItemStack moved = sender.getInventory().removeItem(t.slot(), t.count());
        if (moved.getCount() != t.count() || !ItemStack.isSameItemSameComponents(moved, kind)) return false;
        if (t.garden() != null) {
            kind = received(t);
            moved = garden.reserve(moved);
        }
        int left = t.count();
        // Merge identical stacks first. Never use equipment or the cursor.
        for (int pass = 0; pass < 2 && left > 0; pass++) {
            for (int slot = 0; slot < 36 && left > 0; slot++) {
                var prior = bag.getItem(slot);
                if (prior.isEmpty() != (pass == 1)) continue;
                int n = Math.min(left, DeliveryLedger.room(prior, kind));
                if (n <= 0) continue;
                bag.setItem(slot, moved.copyWithCount(prior.getCount() + n));
                left -= n;
            }
        }
        if (left != 0 || sender.getMainHandItem().getCount() != t.held() - t.count() ||
            DeliveryLedger.count(bag, 36, kind) != t.before() + t.count() ||
            RationLedger.carried(bag) != t.carried() + (t.item().equals("bread") ? t.count() : 0))
            return false;
        sender.getInventory().setChanged();
        bag.setChanged();
        sender.inventoryMenu.broadcastChanges();
        recipient.inventoryMenu.broadcastChanges();
        return server.saveEverything(true, true, true);
    }
}
