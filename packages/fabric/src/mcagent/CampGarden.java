package mcagent;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.function.BooleanSupplier;
import java.util.function.Function;
import java.util.function.Predicate;
import java.util.regex.Pattern;
import net.minecraft.core.BlockPos;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;

import static mcagent.GardenLedger.*;
import static mcagent.OrdersMod.*;

/** A visit has no planting authority. Only a literal, in-person command pair
 * can create a carrot grant. Both codes and unconfirmed visits die with the session. */
final class CampGarden {
    private static final Pattern COMMAND = Pattern.compile("(来看菜地|开垦菜地|托管菜地|确认菜地|撤销菜地|取消菜地).*");
    private static final String CHANGED = "现场或授权已变化，请靠近我，重新对准同一格发起。";
    private final MinecraftServer server;
    private final Settings config;
    private final Function<ServerPlayer,UUID> session;
    private final Predicate<ServerPlayer> admin;
    private final Function<JsonObject, CompletableFuture<JsonObject>> review;
    private final BooleanSupplier handoffBlocked;
    private final GardenLedger ledger;
    private final GardenField field;
    private final Map<UUID, Offer> offers = new HashMap<>();
    private final Map<UUID, Integer> ages = new HashMap<>();
    private Visit visit;
    private Plot visitTarget;
    private long visitTick;
    private record Visit(UUID owner, UUID session, UUID workerSession, Point at, String stage, long expires) {}
    private record Offer(Plot plot, UUID session, UUID workerSession, Point playerAt, Point workerAt,
                         String code, long tick) {
        boolean expired() {
            long age = System.currentTimeMillis() - plot.time();
            return age < 0 || age >= 30000 || System.nanoTime() - tick >= 30_000_000_000L;
        }
    }

    CampGarden(MinecraftServer server, Settings config, PilotActions pilot, Function<ServerPlayer, UUID> session,
               Predicate<ServerPlayer> admin, BooleanSupplier handoffBlocked,
               Function<JsonObject, CompletableFuture<JsonObject>> review) {
        this.server = server;
        this.config = config;
        this.session = session;
        this.admin = admin;
        this.handoffBlocked = handoffBlocked;
        this.review = review;
        ledger = new GardenLedger(config, () -> server.getRespawnData().pos());
        field = new GardenField(server, ledger, pilot);
        if (config.wheatTable() != null && ledger.enabled())
            field.wheat = new WheatField(server, config, ledger, field, pilot, this::protects);
    }
    private ServerPlayer worker() { return server.getPlayerList().getPlayerByName(config.agent()); }
    private static void tell(ServerPlayer p, String message) {
        p.sendSystemMessage(Component.literal("lofii · " + message));
    }
    private boolean near(ServerPlayer p, ServerPlayer w) {
        return p != w && field.within(p) && field.within(w) && w.distanceToSqr(p) <= 16 &&
            p.hasLineOfSight(w) && w.hasLineOfSight(p);
    }
    private Plot target(ServerPlayer p, String action) {
        var hit = p.pick(4.0, 1.0F, false);
        if (!(hit instanceof BlockHitResult block) || hit.getType() != HitResult.Type.BLOCK) return null;
        BlockPos at = block.getBlockPos();
        boolean bare = field.age(at) < 0;
        if (bare && action.equals("托管菜地") || !bare && action.equals("开垦菜地")) return null;
        if (bare) at = at.above();
        var ground = field.ground(at);
        if (bare && (!ground.equals("dirt") && !ground.equals("grass_block") || ledger.opened(point(at)))) return null;
        int slot = ledger.plots().size()+1;
        for (var plot : ledger.plots()) {
            if (!plot.at().equals(point(at))) continue;
            if (plot.wheat()) return null;
            if (!plot.stage().equals("revoked") && !plot.stage().equals("paused"))
                return action.equals("来看菜地") && field.check(plot).equals("clear") ? plot : null;
            slot = plot.slot();
        }
        if (slot > 2) return null;
        Plot plot = new Plot(slot, UUID.randomUUID(), point(at), ground, bare ? "bare" : "growing",
            p.getUUID(), System.currentTimeMillis(), null);
        return field.check(plot).equals("clear") ? plot : null;
    }
    private boolean matches(ServerPlayer p, Offer offer) {
        var w = worker();
        if (offer.expired() || !ledger.enabled() || !admin.test(p) || !near(p, w) ||
            !offer.session().equals(session.apply(p)) || !offer.workerSession().equals(session.apply(w)) ||
            !offer.workerAt().equals(point(w.blockPosition())) || !offer.playerAt().equals(point(p.blockPosition())))
            return false;
        var expected = offer.plot();
        var actual = target(p, expected.stage().equals("bare") ? "开垦菜地" : "托管菜地");
        return actual != null && actual.slot() == expected.slot() && actual.at().equals(expected.at()) &&
            actual.soil().equals(expected.soil());
    }
    boolean command(ServerPlayer p, String input) {
        if (!COMMAND.matcher(input).matches()) return false;
        if (!admin.test(p) || p == worker()) { tell(p, "只有已认证管理员能指定或撤销菜地。"); return true; }
        if (!ledger.enabled()) { tell(p, ledger.blocked() ? "菜圃账本待核。" : "这个营地没有启用菜圃。"); return true; }
        UUID owner = p.getUUID();
        offers.values().removeIf(Offer::expired);
        if (input.matches("撤销菜地 [12]")) {
            int slot = Integer.parseInt(input.substring(5));
            if (slot > ledger.plots().size()) tell(p, "这一格还没有登记。");
            else {
                offers.clear();
                visit = null;
                try {
                    ledger.update(ledger.plots().get(slot-1).with("revoked"), null);
                    tell(p, "已撤销第 " + slot + " 格。保留现场、已交物资与原用量。");
                } catch (Exception e) { ledger.fail(e); tell(p, "账本待核，菜圃已停用。"); }
            }
            return true;
        }
        if (input.startsWith("确认菜地")) {
            var offer = offers.get(owner);
            if (offer == null || !input.equalsIgnoreCase("确认菜地 " + offer.code()) || !matches(p, offer)) {
                offers.remove(owner);
                tell(p, CHANGED);
            } else confirm(p, offer);
            return true;
        }
        offers.remove(owner);
        if (visit != null && owner.equals(visit.owner())) visit = null;
        if (input.equals("取消菜地")) { tell(p, "已取消本人的看地和待确认提议。"); return true; }
        if (!input.matches("来看菜地|开垦菜地|托管菜地")) {
            tell(p, "请用 /lofii 来看菜地、开垦菜地、托管菜地、取消菜地 或 撤销菜地 1。");
            return true;
        }
        var w = worker();
        if (!field.within(p) || !field.within(w)) {
            tell(p, "请等我到场。双方需在营地内以生存模式站稳并关闭容器。");
            return true;
        }
        Plot plot = target(p, input);
        if (plot == null) {
            tell(p, "请在保护区外对准靠水露天的空草方块、泥土或已有胡萝卜。避开占用和设施，最多登记两个固定位置。");
            return true;
        }
        boolean bare = plot.stage().equals("bare");
        if (input.equals("来看菜地")) {
            visit = new Visit(owner, session.apply(p), session.apply(w), plot.at(), plot.stage(),
                System.currentTimeMillis() + 90000);
            visitTick = System.nanoTime();
            visitTarget = plot;
            tell(p, "请在地边等我，90 秒内有安全通路才会过去。" + (ledger.find(plot.id()) != null ?
                "这格已经登记，无需重复确认。" :
                "见面后重新瞄准，用 /lofii " + (bare ? "开垦菜地" : "托管菜地") + "。这次只看地。"));
            return true;
        }
        if (!near(p,w)) { tell(p, "请先用 /lofii 来看菜地，见面后再指定。"); return true; }
        var offer = new Offer(plot, session.apply(p), session.apply(w), point(p.blockPosition()), point(w.blockPosition()),
            UUID.randomUUID().toString().substring(0,8), System.nanoTime());
        offers.put(owner, offer);
        Point at = plot.at();
        tell(p, "将把第 " + plot.slot() + " 格固定在作物位置 " + at.x()+","+at.y()+","+at.z() +
            (bare ? "，用另交的木锄和种用胡萝卜开垦一次" : "，托管已有胡萝卜") +
            "。缺粮收熟留一复种，共享每日 " + ledger.limits().daily() + " 株、累计 " +
            ledger.limits().total() + " 株。保持瞄准，30 秒内用 /lofii 确认菜地 " +
            offer.code() + "，放弃请用 /lofii 取消菜地。");
        return true;
    }

    private void confirm(ServerPlayer player, Offer offer) {
        Plot plot = offer.plot();
        JsonObject data = new JsonObject();
        data.addProperty("owner", plot.owner().toString());
        data.addProperty("session", offer.session().toString());
        data.addProperty("workerSession", offer.workerSession().toString());
        data.addProperty("issuedAt", System.currentTimeMillis());
        data.addProperty("stage", plot.stage());
        data.addProperty("world", config.world());
        data.add("at", JSON.toJsonTree(plot.at()));
        review.apply(data).whenComplete((res, error) -> server.execute(() -> {
            if (!offers.remove(plot.owner(), offer) ||
                player != server.getPlayerList().getPlayer(plot.owner()) || !authenticated(player)) return;
            if (error != null || res == null || !res.has("status") || !"allowed".equals(res.get("status").getAsString()) ||
                !matches(player, offer)) {
                tell(player, "未通过菜圃范围、现场或会话复核，没有登记。");
                return;
            }
            try {
                ledger.update(plot, null);
                offers.clear();
                visit = null;
                tell(player, "已登记第 " + plot.slot() + " 格。" + (plot.stage().equals("bare") ?
                    "请查 /lofii 菜圃，按缺口分别递交 木锄 和 种用胡萝卜。" : "只收成熟胡萝卜并留一复种。") +
                    "要停用请用 /lofii 撤销菜地 " + plot.slot() + "。");
            } catch (Exception e) { ledger.fail(e); tell(player, "菜圃登记待核，已停用。"); }
        }));
    }

    private Visit currentVisit() {
        if (visit == null) return null;
        var p = server.getPlayerList().getPlayer(visit.owner());
        var w = worker();
        long left = visit.expires() - System.currentTimeMillis();
        var cell = pos(visit.at());
        if (left <= 0 || left > 90000 || System.nanoTime()-visitTick >= 90_000_000_000L ||
            !admin.test(p) || !field.within(p) || !authenticated(w) || p.distanceToSqr(Vec3.atCenterOf(cell)) > 25 ||
            !visit.session().equals(session.apply(p)) || !visit.workerSession().equals(session.apply(w)) ||
            !field.check(visitTarget).equals("clear"))
            visit = null;
        if (visit != null && near(p, w) && field.ready(w, visitTarget)) {
            visit = null;
            tell(p, "我到菜地旁了。可以当面确认或用 /lofii 菜圃 查缺口。");
        }
        return visit;
    }

    // Losing the crop, rolling back its age, or swapping the soil invalidates
    // the grant, even when the same kind of crop later appears at that spot.
    void observe(BlockPos broken) {
        if (ledger.plots().isEmpty() || !ledger.enabled()) return;
        for (var plot : ledger.plots()) {
            if (plot.stage().equals("revoked") || plot.stage().equals("paused")) continue;
            var cell = pos(plot.at());
            if (!server.overworld().hasChunkAt(cell)) continue;
            int age = field.age(cell);
            Integer previous = ages.put(plot.id(), age);
            if (!cell.equals(broken) && !cell.below().equals(broken) && field.unchanged(plot) &&
                (previous == null || age >= previous)) continue;
            try { ledger.update(plot.with("paused"), null); }
            catch (Exception e) { ledger.fail(e); return; }
        }
    }
    JsonObject view(ServerPlayer w) {
        if (!config.campGarden() && !ledger.blocked()) return null;
        var result = new JsonObject();
        if (ledger.enabled() && ledger.intact()) try {
            var limit = ledger.budget(System.currentTimeMillis());
            result.addProperty("day", limit.day.toString());
            result.addProperty("today", limit.today());
            result.addProperty("used", limit.used());
            result.add("limits", JSON.toJsonTree(ledger.limits()));
            if (config.wheatTable() != null) result.add("wheatTable", JSON.toJsonTree(config.wheatTable()));
            var plots = new JsonArray();
            for (var plot : ledger.plots()) {
                var entry = new JsonObject();
                if (plot.wheat()) entry.addProperty("crop", plot.crop());
                entry.addProperty("slot", plot.slot());
                entry.addProperty("id", plot.id().toString());
                entry.add("at", JSON.toJsonTree(plot.at()));
                entry.addProperty("stage", plot.stage());
                entry.addProperty("age", field.age(pos(plot.at())));
                entry.addProperty("condition", field.check(plot));
                plots.add(entry);
            }
            result.add("plots", plots);
            if (authenticated(w)) {
                var stock = field.stock(w.getInventory());
                if (stock != null) {
                    if (field.wheat != null && !ledger.matches(stock.grain()))
                        result.addProperty("grainMismatch", true);
                    result.add("stock", JSON.toJsonTree(stock));
                }
            }
            if (currentVisit() != null) result.add("visit", JSON.toJsonTree(visit));
        } catch (Exception e) { ledger.fail(e); }
        result.addProperty("blocked", ledger.blocked());
        return result;
    }
    // Do not grant a preventive move when harvesting, crafting or another
    // obligation already takes precedence. Check both plots and actual stock.
    boolean growing(ServerPlayer w) {
        if (field.wheat == null || !ledger.enabled() || !ledger.intact() ||
            handoffBlocked.getAsBoolean() || currentVisit() != null || ledger.plots().size() != 2) return false;
        var budget = ledger.budget(System.currentTimeMillis());
        if (budget.today() >= ledger.limits().daily() || budget.used() >= ledger.limits().total()) return false;
        var stock = field.stock(w.getInventory());
        if (stock == null || stock.food() >= 4 || stock.grain() == null ||
            stock.grain().wheat() >= 3 || stock.grain().slots() < (stock.grain().wheat() == 2 ? 3 : 2) ||
            !ledger.matches(stock.grain())) return false;
        for (var plot : ledger.plots()) {
            if (!plot.wheat() || !"growing".equals(plot.stage()) || !"clear".equals(field.check(plot))) return false;
            int age = field.age(pos(plot.at()));
            if (age < 0 || age >= 7) return false;
        }
        return true;
    }

    boolean protects(BlockPos at) {
        for (var p : ledger.plots()) {
            if (p.stage().equals("revoked")) continue;
            if (Math.abs(at.getX()-p.at().x()) <= 4 && Math.abs(at.getZ()-p.at().z()) <= 4) return true;
        }
        return false;
    }

    // Only an outstanding bare plot can justify one ordinary seed or the
    // shared hoe. The grant UUID is included in both halves of the handoff.
    UUID material(ServerPlayer donor, String item) {
        var w = worker();
        if (!ledger.enabled() || !admin.test(donor) || !near(donor, w) || !ledger.intact() ||
            ledger.budget(System.currentTimeMillis()).used() >= ledger.limits().total()) return null;
        var stock = field.stock(w.getInventory());
        if (stock == null || item.equals("wooden_hoe") && stock.wear() >= 0) return null;
        var needed = ledger.plots().stream().filter(p -> p.stage().equals("bare")).toList();
        int n = item.equals("carrot") ? stock.seeds() : 0;
        if (n >= needed.size()) return null;
        // The seed supply is shared. A distant first grant must not prevent
        // hand delivery beside the other grant.
        for (var plot : needed)
            if (pos(plot.at()).distSqr(w.blockPosition()) <= 16 && field.check(plot).equals("clear"))
                return plot.id();
        return null;
    }
    ItemStack reserve(ItemStack stack) { return field.reserve(stack); }
    boolean blocked() { return ledger.blocked(); }

    JsonObject process(String path, JsonObject request, FarmShift farm) {
        // A delayed empty-server request must never inherit a new player's
        // authority. Only the original terms go into the existing journal.
        boolean solo = path.equals("/garden/shift");
        String shift = null;
        if (solo) {
            if (farm == null || request.size() != 2 || !request.has("shift") ||
                !request.get("shift").isJsonPrimitive() || !request.has("terms") ||
                !request.get("terms").isJsonObject()) return status("changed");
            shift = request.get("shift").getAsString();
            request = request.getAsJsonObject("terms");
        } else if (!path.equals("/garden/work") && !path.equals("/garden/receipt")) return status("review");
        // A malformed envelope is not evidence of a damaged garden. Reject it
        // before entering the ledger failure boundary, including on receipt reads.
        Terms t;
        try {
            t = JSON.fromJson(request, Terms.class);
            if (t == null || t.id() == null || t.plot() == null || t.at() == null || t.workerAt() == null ||
                t.workerSession() == null || t.action() == null || t.before() == null || t.day() == null ||
                t.version() == null || !t.version().equals(config.pilotVersion()) || !config.world().equals(t.world()) ||
                !JSON.toJsonTree(t).equals(request)) return status("review");
        } catch (RuntimeException invalid) { return status("review"); }
        try {
            if (!ledger.intact()) return status("review");
            Proof prior = ledger.receipt(t.id());
            if (prior != null) return prior.terms().equals(t) ? JSON.toJsonTree(prior).getAsJsonObject() : status("review");
            if (path.equals("/garden/receipt")) return status("review");
            if (!ledger.enabled() || handoffBlocked.getAsBoolean()) return status("changed");
            long now = System.currentTimeMillis();
            var limit = ledger.budget(now);
            Plot plot = ledger.find(t.plot());
            var w = worker();
            if (w == null || !authenticated(w) || now < t.issuedAt() || now-t.issuedAt() > 5000 ||
                !BreadBudget.date(t.issuedAt()).equals(limit.day) || !limit.day.toString().equals(t.day()) ||
                !ledger.limits().equals(GardenBudget.effective(t.limits())) ||
                limit.used() != t.used() || limit.today() != t.today() ||
                !point(w.blockPosition()).equals(t.workerAt()) ||
                !session.apply(w).equals(t.workerSession()) ||
                (solo ? !Grain.action(t.action()) || !farm.permits(shift, w, t.issuedAt()) :
                    server.getPlayerList().getPlayers().stream().noneMatch(p -> p != w && authenticated(p))))
                return status("changed");
            if (Grain.action(t.action())) {
                if (field.wheat == null || currentVisit() != null || offers.values().stream().anyMatch(o -> !o.expired()))
                    return status("changed");
                var response = field.wheat.process(w, t);
                if (response.has("proof") && (t.action().equals("sow") || t.action().equals("reap"))) ages.put(t.plot(), 0);
                return response;
            }
            if (plot == null || !plot.at().equals(t.at()) || !field.ready(w, plot) ||
                !field.eligible(plot, t, field.stock(w.getInventory()))) return status("changed");
            ledger.prepare(t);
            Proof proof = field.work(w, t, config.agent());
            ledger.update(plot.with("growing"), proof);
            ages.put(plot.id(), 0);
            return JSON.toJsonTree(proof).getAsJsonObject();
        } catch (Exception e) { ledger.fail(e); return status("review"); }
    }
}
