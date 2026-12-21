package mcagent;

import com.google.gson.JsonObject;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;
import net.minecraft.core.BlockPos;

import static mcagent.OrdersMod.JSON;
import static mcagent.OrdersMod.Point;
import static mcagent.OrdersMod.status;

/** Two fixed cells. Revocation never erases a harvest or frees a third location. */
final class GardenLedger {
    record Plot(int slot, UUID id, Point at, String soil, String stage, UUID owner, long time, String crop) {
        Plot with(String next) { return new Plot(slot, id, at, soil, next, owner, time, crop); }
        boolean wheat() { return "wheat".equals(crop); }
    }
    record Stock(int seeds, int wear, int carrots, int food, int room, Grain grain) {}
    record Terms(UUID id, UUID plot, Point at, Point workerAt, UUID workerSession,
                 String world, String version, String action, Stock before,
                 String day, int today, int used, long issuedAt, GardenBudget.Policy limits) {}
    record Proof(Terms terms, String status, UUID proof, String agent, int gross, Stock after,
                 int age, long time) {}
    private record Book(UUID marker, String world, String agent, String version, Point center,
                        List<Plot> plots, List<Proof> receipts) {}
    private final OrdersMod.Settings config;
    private final java.util.function.Supplier<BlockPos> spawn;
    private final Path root = Path.of("mc-agent-orders", "garden");
    private final Path file = root.resolve("ledger.json");
    private final Path head = root.resolve("head.json");
    private final Path pending = root.resolve("pending.json");
    private Book book;
    private String digest;
    private boolean failed;

    GardenLedger(OrdersMod.Settings config, java.util.function.Supplier<BlockPos> spawn) {
        this.config = config;
        this.spawn = spawn;
        if (!config.campGarden() && Files.notExists(root)) return;
        try {
            if (Files.notExists(root)) {
                Files.createDirectories(root);
                store(List.of(), List.of(), UUID.randomUUID(), false);
            } else {
                digest = JSON.fromJson(Files.readString(head), JsonObject.class).get("sha256").getAsString();
                if (!digest.equals(hash())) throw new IOException("Incomplete garden ledger");
                var raw = JSON.fromJson(Files.readString(file), JsonObject.class);
                book = JSON.fromJson(raw, Book.class);
                if (!JSON.toJsonTree(book).equals(raw)) throw new IOException("Invalid garden ledger");
                validate(book);
            }
        } catch (Exception e) { fail(e); }
    }
    static Point point(BlockPos p) { return new Point(p.getX(), p.getY(), p.getZ()); }
    static BlockPos pos(Point p) { return new BlockPos(p.x(), p.y(), p.z()); }
    void fail(Exception e) {
        failed = true;
        System.getLogger("mc_agent_orders").log(System.Logger.Level.ERROR, "Garden requires review", e);
    }
    private String hash() throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(file)));
    }
    private void store(List<Plot> plots, List<Proof> receipts, UUID marker, boolean replace) throws Exception {
        Book next = new Book(marker, config.world(), config.agent(), config.pilotVersion(), point(spawn.get()),
            List.copyOf(plots), List.copyOf(receipts));
        validate(next);
        DeliveryLedger.write(file, JSON.toJsonTree(next).getAsJsonObject(), replace);
        var pointer = new JsonObject();
        String sha = hash();
        pointer.addProperty("sha256", sha);
        DeliveryLedger.write(head, pointer, replace);
        digest = sha;
        book = next;
    }
    boolean blocked() {
        return failed || !Files.notExists(pending) ||
            (book != null && (((!book.plots().isEmpty() || !book.receipts().isEmpty()) && !book.center().equals(point(spawn.get()))) ||
                !Files.isRegularFile(file) || !Files.isRegularFile(head)));
    }
    GardenBudget.Policy limits() { return GardenBudget.effective(config.gardenLimits()); }
    boolean enabled() { return config.campGarden() && book != null && !blocked(); }
    // Recheck durable evidence at the bridge and before an exchange, without
    // hashing on every game tick. A mismatch requires review and a reload.
    boolean intact() {
        if (book == null || blocked()) return false;
        try {
            require(digest.equals(hash()) &&
                digest.equals(JSON.fromJson(Files.readString(head), JsonObject.class).get("sha256").getAsString()));
            return true;
        } catch (Exception e) { fail(e); return false; }
    }
    UUID marker() { return book.marker(); }
    List<Plot> plots() { return book == null ? List.of() : book.plots(); }
    Plot find(UUID id) {
        return plots().stream().filter(p -> p.id().equals(id)).findFirst().orElse(null);
    }
    Proof receipt(UUID id) {
        return book == null ? null : book.receipts().stream().filter(p -> p.terms().id().equals(id)).findFirst().orElse(null);
    }
    private static void require(boolean ok) {
        if (!ok) throw new IllegalStateException("Inconsistent garden record");
    }
    private static boolean stock(Stock s) {
        return s.seeds() >= 0 && s.seeds() <= 2 && s.wear() >= -1 && s.wear() <= 2 &&
            s.carrots() >= 0 && s.carrots() + s.room() <= 2304 && s.food() >= s.carrots() && s.food() <= 2304 && s.room() >= 0 && s.room() <= 2304;
    }
    private void validate(Book b) {
        require(b.marker() != null && config.world().equals(b.world()) && config.agent().equals(b.agent()) &&
            b.version() != null && b.version().equals(config.pilotVersion()) && ((b.plots().isEmpty() && b.receipts().isEmpty()) || point(spawn.get()).equals(b.center())) &&
            b.plots().size() <= 2 && b.receipts().size() <= 4096 + 1365 + 2 + 2 + 4096);
        var ids = new HashSet<UUID>();
        var cells = new HashSet<Point>();
        int n = 0;
        for (var p : b.plots()) {
            require(p.slot() == ++n && p.id() != null && ids.add(p.id()) && p.owner() != null &&
                p.at() != null && cells.add(p.at()) && p.time() > 0 &&
                (p.crop() == null || p.wheat() && p.owner().equals(b.marker()) && !"bare".equals(p.stage()) &&
                    !"farmland".equals(p.soil())) &&
                List.of("grass_block","dirt","farmland").contains(p.soil()) &&
                List.of("bare","growing","paused","revoked").contains(p.stage()));
        }
        var opened = new HashSet<Point>();
        var wheat = new HashSet<UUID>();
        Grain prior = null;
        for (var r : b.receipts()) {
            Terms t = r.terms();
            Stock s = t.before(), a = r.after();
            require(t.id() != null && ids.add(t.id()) && t.plot() != null && t.at() != null &&
                t.workerSession() != null && t.workerAt() != null && t.world().equals(b.world()) &&
                t.version().equals(b.version()) && t.issuedAt() > 0 && r.time() >= t.issuedAt() &&
                r.proof() != null && ids.add(r.proof()) && r.agent().equals(b.agent()) &&
                r.status().equals("verified") && stock(s) && stock(a));
            if (Grain.action(t.action())) {
                boolean sow = t.action().equals("sow"), reap = t.action().equals("reap");
                int bread = t.action().equals("bread") ? 1 : 0;
                require(s.grain() != null && s.grain().matches(prior) && s.food() < BreadBudget.TARGET &&
                    t.limits() != null && (bread == 1 || t.today() < t.limits().daily()) &&
                    s.grain().verifies(t.action(), r.gross(), a.grain()) && s.food() + bread == a.food() &&
                    s.carrots() == a.carrots() && s.wear() == a.wear() && s.seeds() == a.seeds() &&
                    a.room() == s.room() + 64 * (a.grain().slots() - s.grain().slots()) &&
                    r.age() == (sow || reap ? 0 : -1));
                if (sow || reap) {
                    require(b.plots().stream().anyMatch(p -> p.wheat() && p.at().equals(t.at()) && p.id().equals(t.plot())));
                    require(sow ? opened.add(t.at()) && wheat.add(t.plot()) : wheat.contains(t.plot()));
                } else require(t.id().equals(t.plot()));
                prior = a.grain();
                continue;
            }
            require(cells.contains(t.at()) && r.age() == 0 &&
                b.plots().stream().noneMatch(p -> p.wheat() && p.at().equals(t.at())));
            if (s.grain() != null || a.grain() != null)
                require(s.grain() != null && s.grain().matches(prior) &&
                    a.grain() != null && a.grain().matches(s.grain()));
            if (t.action().equals("plant")) {
                require(opened.add(t.at()) && r.gross() == 0 && s.wear() >= 0 && s.seeds() > 0 &&
                    s.wear() + 1 == a.wear() && s.seeds() - 1 == a.seeds() &&
                    s.carrots() == a.carrots() && s.food() == a.food() &&
                    a.room() == s.room() + (s.seeds() == 1 ? 64 : 0));
            } else {
                int net = r.gross() - 1;
                require(t.action().equals("harvest") && net >= 1 && net <= 4 && s.room() >= 4 &&
                    s.food() < BreadBudget.TARGET && s.seeds() == a.seeds() && s.wear() == a.wear() &&
                    s.carrots() + net == a.carrots() && s.food() + net == a.food() && s.room() - net == a.room());
            }
        }
        for (var p : b.plots()) {
            require(!"bare".equals(p.stage()) || !opened.contains(p.at()));
            if (p.wheat()) require(wheat.contains(p.id()));
        }
        budget(b, System.currentTimeMillis());
    }
    private GardenBudget budget(Book b, long now) {
        var limit = new GardenBudget(now);
        for (Proof r : b.receipts()) {
            Terms t = r.terms();
            limit.account(t.issuedAt(), t.day(), t.today(), t.used(),
                t.action().equals("harvest") || t.action().equals("reap"), t.limits(), t.action().equals("bread"));
        }
        return limit;
    }
    GardenBudget budget(long now) { return budget(book, now); }
    boolean matches(Grain actual) {
        if (actual == null || !actual.valid()) return false;
        for (var p : book.receipts().reversed())
            if (Grain.action(p.terms().action())) return actual.matches(p.after().grain());
        return actual.matches(null);
    }
    boolean opened(Point at) {
        return book.receipts().stream().anyMatch(p -> p.terms().at().equals(at) && p.terms().action().equals("plant"));
    }

    // The prepare file survives any crash between a game change and both durable
    // records. Neither a retry nor a later proposal can clear an uncertain write.
    void prepare(Object intent) throws Exception {
        require(enabled() && intact());
        var entry = status("prepared");
        entry.addProperty("prior", digest);
        entry.add("intent", JSON.toJsonTree(intent));
        DeliveryLedger.write(pending, entry, false);
    }
    void update(Plot plot, Proof proof) throws Exception {
        if (proof == null) prepare(plot);
        require(Files.isRegularFile(pending));
        var plots = new ArrayList<>(book.plots());
        if (plot != null) {
            if (plot.slot() == plots.size() + 1) plots.add(plot);
            else plots.set(plot.slot() - 1, plot);
        }
        var receipts = new ArrayList<>(book.receipts());
        if (proof != null) receipts.add(proof);
        store(plots, receipts, book.marker(), true);
        Files.delete(pending);
    }
}
