package mcagent;

import com.google.gson.JsonObject;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.UUID;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.monster.Creeper;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.entity.monster.Phantom;
import net.minecraft.world.level.GameType;

import static mcagent.OrdersMod.JSON;
import static mcagent.OrdersMod.authenticated;
import static mcagent.OrdersMod.status;

/** Runs exclusively on the server thread. A permit is never restored from disk. */
final class FarmShift {
    private record Attempt(UUID id, String world, String agent, String version, FarmWindow policy, FarmWindow.Stamp stamp) {}
    private static final Path FILE = Path.of("mc-agent-orders", "farm-shift.json");
    private static final Path SYNC = Path.of("/run/systemd/timesync/synchronized");
    private final MinecraftServer server;
    private final OrdersMod.Settings config;
    private final long boot = System.currentTimeMillis();
    private Attempt last;
    private String ended;
    private boolean failed, open;
    private long began, started, pulse;
    private ServerPlayer bound;
    private float health;
    private FarmRetreat retreat;
    private FarmWatch watch;
    private boolean recheck;
    private FarmCanopy canopy;

    FarmShift(MinecraftServer server, OrdersMod.Settings config) {
        this.server = server;
        this.config = config;
        try { last = read(); } catch (Exception e) { fail(e); }
    }
    private boolean identity(Attempt a) {
        return a != null && a.id() != null && config.world().equals(a.world()) &&
            config.agent().equals(a.agent()) && config.pilotVersion().equals(a.version()) &&
            a.policy() != null && a.stamp() != null;
    }
    private Attempt read() throws Exception {
        if (Files.notExists(FILE)) return null;
        if (Files.isSymbolicLink(FILE) || !Files.isRegularFile(FILE) || Files.size(FILE) > 4096)
            throw new IllegalStateException("Invalid farm marker file");
        var raw = JSON.fromJson(Files.readString(FILE), JsonObject.class);
        var a = JSON.fromJson(raw, Attempt.class);
        if (!identity(a) || !JSON.toJsonTree(a).equals(raw) ||
            a.policy().attempt(a.stamp().start(), null) == null || a.stamp().count() > a.policy().hours().size())
            throw new IllegalStateException("Invalid farm marker");
        return a;
    }
    private void fail(Exception error) {
        failed = true;
        System.getLogger("mc_agent_orders").log(System.Logger.Level.ERROR, "Farm shift requires review", error);
    }
    private boolean blocked() {
        return failed || config.farmShift().requireSync() && !Files.isRegularFile(SYNC);
    }
    private boolean occupied(ServerPlayer w) {
        return server.getPlayerList().getPlayers().stream().anyMatch(p -> p != w);
    }

    boolean exclusive() { return open; }

    JsonObject begin(JsonObject request) {
        long now = System.currentTimeMillis();
        var expected = config.farmShift().attempt(now, last == null ? null : last.stamp());
        if (request == null || expected == null || boot >= expected.start() || blocked() || open ||
            !server.getPlayerList().getPlayers().isEmpty()) return status("changed");
        // One-use request, tied to the previous durable attempt. Never save
        // a grant on disk or accept a stale or mismatched stamp after restart.
        var evidence = request.remove("recheck");
        if (evidence != null && (last == null || !JSON.toJsonTree(last.stamp()).equals(evidence) ||
            !config.farmShift().canRecheck(last.stamp(), expected) ||
            ended != null && !"watchOccluded".equals(ended))) return status("changed");
        Attempt a;
        try { a = JSON.fromJson(request, Attempt.class); }
        catch (RuntimeException malformed) { return status("changed"); }
        if (!identity(a) || !JSON.toJsonTree(a).equals(request) || !a.policy().equals(config.farmShift()) ||
            !expected.equals(a.stamp())) return status("changed");
        try {
            if (!java.util.Objects.equals(read(), last)) throw new IllegalStateException("Farm marker changed");
            DeliveryLedger.write(FILE, request, last != null);
            last = a;
            started = now;
            began = pulse = System.nanoTime();
            bound = null;
            ended = null;
            retreat = null;
            watch = null;
            canopy = null;
            recheck = evidence != null;
            open = true;
            var reply = status("reserved");
            reply.addProperty("id", a.id().toString());
            return reply;
        } catch (Exception e) {
            fail(e);
            return status("review");
        }
    }

    // New arrivals, including people still at the login screen, end the
    // permit even if they leave in between two HTTP observations.
    void join(ServerPlayer player) {
        if (open && (bound != null || !config.agent().equals(player.getGameProfile().name())))
            end("arrival");
    }
    private void end(String reason) {
        ended = reason;
        var w = bound;
        open = false;
        bound = null;
        retreat = null;
        watch = null;
        canopy = null;
        // A revoked login must also leave if the client has stopped responding.
        // Never disconnect a replacement connection with the same name.
        if (w != null && server.getPlayerList().getPlayerByName(config.agent()) == w)
            w.connection.disconnect(Component.literal("Farm shift ended"));
    }
    void tick() { tick(null); }
    private void tick(String watchReady) {
        if (!open) return;
        var w = server.getPlayerList().getPlayerByName(config.agent());
        if (occupied(w)) { end("arrival"); return; }
        long now = System.currentTimeMillis(), nano = System.nanoTime();
        long elapsed = (nano - began) / 1000000L;
        long until = config.farmShift().end(last.stamp());
        boolean watching = watch != null && !watch.clear();
        if (now >= until || elapsed >= until - started) { end(watching ? "watchTimeout" : null); return; }
        if (blocked() || now < started || nano < began ||
            Math.abs(now - started - elapsed) > 2000 ||
            nano - pulse >= (bound == null ? 15000000000L : 4000000000L) ||
            bound == null && elapsed >= 30000) { end(watching ? "watchStale" : null); return; }
        if (bound != null && (bound != w || !authenticated(w))) { end(watching ? "watchLost" : null); return; }
        if (!authenticated(w)) return;
        // Before binding, an empty server may still be unpausing. After
        // authentication the normal four-second watchdog always applies.
        boolean login = bound == null;
        if (login) { bound = w; health = w.getHealth(); pulse = nano; }
        if (!w.isAlive() || w.getHealth() < health || w.hurtTime > 0) { end("hurt"); return; }
        if (w.getHealth() < 16 ||
            w.isOnFire() || w.isInLava() || w.isInWater() || w.isPassenger() ||
            w.level() != server.overworld() || w.gameMode() != GameType.SURVIVAL ||
            !PilotActions.inside(server, w.blockPosition())) {
            end("environment"); return;
        }
        health = w.getHealth();
        if (canopy != null && canopy.moving()) {
            if (!canopy.advance(server, w)) end("environment");
            return;
        }
        if (watching) {
            String cause = watch.interruption(server, w, now, nano, watchReady);
            if (cause != null) end(cause);
            return;
        }
        if (retreat == null || retreat.clear()) {
            var near = server.overworld().getEntities((Entity)null, w.getBoundingBox().inflate(9),
                e -> e instanceof Enemy && e.isAlive() && e.distanceToSqr(w) <= 81);
            if (near.isEmpty()) return;
            if (retreat != null || watch != null) { end("again"); return; }
            if (near.size() != 1) { end("hostiles"); return; }
            if (near.getFirst() instanceof Phantom phantom) {
                if (login && config.farmShift().allowWatch() && until - now > RetreatPath.HOLD)
                    watch = FarmWatch.begin(server, w, phantom, config.farmShift().allowPair(), recheck, now, nano);
                if (watch == null) { end("phantom"); return; }
                String cause = watch.interruption(server, w, now, nano, null);
                if (cause != null) end(cause);
                return;
            }
            if (canopy != null || !(near.getFirst() instanceof Creeper c)) { end("hostile"); return; }
            if (!config.farmShift().allowRetreat() || until - now <= RetreatPath.HOLD) {
                end("unsafe"); return;
            }
            retreat = FarmRetreat.begin(server, w, c, now, nano);
            if (retreat == null) { end("noRoute"); return; }
        }
        String cause = retreat.interruption(server, w, nano, now);
        if (cause != null) end(cause);
    }
    JsonObject canopy(JsonObject request, CampGarden garden) {
        tick();
        if (request == null || !open || bound == null || canopy != null || !config.farmShift().allowCanopy() ||
            retreat != null && !retreat.clear() || watch != null && !watch.clear() ||
            config.farmShift().end(last.stamp()) - System.currentTimeMillis() <= 5000) return status("changed");
        FarmCanopy.Request step;
        try { step = JSON.fromJson(request, FarmCanopy.Request.class); }
        catch (RuntimeException malformed) { return status("changed"); }
        if (step == null || !JSON.toJsonTree(step).equals(request) || !last.id().toString().equals(step.farm()) ||
            !garden.growing(bound)) return status("changed");
        canopy = FarmCanopy.offer(server, bound, step.from(), step.to());
        return status(canopy == null ? "changed" : "reserved");
    }

    JsonObject view(ServerPlayer w, JsonObject request) {
        var ticket = request == null ? null : request.get("farm");
        var ready = request == null ? null : request.get("watchReady");
        boolean owner = open && ticket != null && ticket.isJsonPrimitive() &&
            ticket.getAsJsonPrimitive().isString() && last.id().toString().equals(ticket.getAsString());
        // Only this authenticated presence call can acknowledge this watch.
        // Keep the number's exact spelling: getAsLong() would truncate fractions.
        tick(owner && ready != null && ready.isJsonPrimitive() && ready.getAsJsonPrimitive().isNumber()
            ? ready.getAsString() : null);
        var data = new JsonObject();
        data.add("policy", JSON.toJsonTree(config.farmShift()));
        data.addProperty("time", System.currentTimeMillis());
        data.addProperty("occupied", occupied(w));
        data.addProperty("account", w != null);
        data.addProperty("blocked", blocked());
        if (last != null) data.add("last", JSON.toJsonTree(last.stamp()));
        if (ended != null) data.addProperty("ended", ended);
        data.addProperty("busy", open);
        if (open && owner) {
            pulse = System.nanoTime();
            data.addProperty("active", last.id().toString());
            if (retreat != null) data.add("retreat", JSON.toJsonTree(retreat.view()));
            if (watch != null) data.add("watch", JSON.toJsonTree(watch.view()));
            if (canopy != null) data.add("canopy", JSON.toJsonTree(canopy.view()));
        }
        return data;
    }

    boolean permits(String id, ServerPlayer w, long issuedAt) {
        tick();
        return open && !blocked() && w != null && bound == w && last.id().toString().equals(id) &&
            (retreat == null || retreat.allows(issuedAt)) &&
            (watch == null || watch.allows(issuedAt)) &&
            (canopy == null || canopy.allows(issuedAt)) &&
            issuedAt >= started && issuedAt < config.farmShift().end(last.stamp());
    }
}
