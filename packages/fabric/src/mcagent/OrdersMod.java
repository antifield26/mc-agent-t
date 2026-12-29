package mcagent;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.mojang.brigadier.arguments.StringArgumentType;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import net.fabricmc.api.ModInitializer;
import net.fabricmc.fabric.api.command.v2.CommandRegistrationCallback;
import net.fabricmc.fabric.api.event.lifecycle.v1.ServerLifecycleEvents;
import net.fabricmc.fabric.api.event.lifecycle.v1.ServerTickEvents;
import net.fabricmc.fabric.api.event.player.PlayerBlockBreakEvents;
import net.fabricmc.fabric.api.networking.v1.ServerPlayConnectionEvents;
import net.fabricmc.loader.api.FabricLoader;
import net.minecraft.commands.Commands;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.permissions.LevelBasedPermissionSet;
import xyz.nikitacartes.easyauth.interfaces.PlayerAuth;

public final class OrdersMod implements ModInitializer {
    static final Gson JSON = new Gson();
    private final HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(3)).build();
    private HttpServer listener;
    private ExecutorService threads;
    private Settings settings;
    private MinecraftServer server;
    private final PilotActions pilotActions = new PilotActions(()->settings);
    private DeliveryLedger ledger;
    private RationLedger rations;
    private CampHandoff handoffs;
    private CampGarden garden;
    private FarmShift farm;
    private RestockLedger restocks;
    private final java.util.Map<ServerPlayer, UUID> sessions = new java.util.WeakHashMap<>();
    UUID session(ServerPlayer player) {
        return sessions.computeIfAbsent(player, ignored -> UUID.randomUUID());
    }
    private JsonObject presence() { return presence(null); }
    private JsonObject presence(JsonObject request) {
        JsonObject result = status("observed");
        var humans = new com.google.gson.JsonArray();
        ServerPlayer worker = server.getPlayerList().getPlayerByName(settings.agent);
        var spawn = server.getRespawnData();
        var at = spawn.pos();
        JsonObject origin = new JsonObject();
        origin.addProperty("dimension",spawn.dimension().identifier().getPath());
        if (server instanceof net.minecraft.server.dedicated.DedicatedServer dedicated)
            origin.addProperty("protectionRadius", dedicated.spawnProtectionRadius());
        origin.add("at",JSON.toJsonTree(new Point(at.getX(),at.getY(),at.getZ())));
        result.add("spawn",origin);
        if(settings.pilotVersion()!=null)result.addProperty("pilotVersion",settings.pilotVersion());
        if (farm != null) result.add("farm", farm.view(worker, request));
        result.addProperty("worker", authenticated(worker));
        result.addProperty("campHandoff", settings.campHandoff());
        result.addProperty("handoffBlocked", handoffs.blocked());
        var beds = garden.view(worker);
        if (beds != null) result.add("garden", beds);
        if (authenticated(worker)) {
            result.addProperty("workerSession", session(worker).toString());
            result.addProperty("workerDimension", worker.level().dimension().identifier().getPath());
            result.add("workerAt", JSON.toJsonTree(new Point(worker.getBlockX(), worker.getBlockY(), worker.getBlockZ())));
        }
        result.addProperty("world", settings.world);
        for (var p : server.getPlayerList().getPlayers()) {
            if (p == worker || !authenticated(p)) continue;
            JsonObject entry = new JsonObject();
            entry.addProperty("uuid", p.getUUID().toString());
            entry.addProperty("session", session(p).toString());
            entry.addProperty("name", p.getGameProfile().name());
            entry.addProperty("dimension", p.level().dimension().identifier().getPath());
            entry.add("at", JSON.toJsonTree(new Point(p.getBlockX(),p.getBlockY(),p.getBlockZ())));
            entry.addProperty("hungry", p.getFoodData().getFoodLevel() < 14);
            entry.addProperty("admin", admin(p));
            humans.add(entry);
        }
        result.add("players", humans);
        return result;
    }
    private Assistance assistance;
    record Point(int x, int y, int z) {}
    record Settings(String token, int agentPort, int bridgePort, String agent, String world, String dimension,
                    Point at, String pilotVersion, RationLedger.Policy rations, String rationAnchor,
                    boolean campHandoff, boolean campGarden, GardenBudget.Policy gardenLimits,
                    RestockLedger.Increase restockLimit, Point wheatTable, FarmWindow farmShift) {}

    static boolean authenticated(ServerPlayer player) {
        return player != null && ((PlayerAuth) player).easyAuth$isAuthenticated();
    }
    private boolean admin(ServerPlayer p) {
        return authenticated(p) && server.getPlayerList().isOp(p.nameAndId()) &&
            server.getProfilePermissions(p.nameAndId()).level().isEqualOrHigherThan(LevelBasedPermissionSet.ADMIN.level());
    }
    static JsonObject status(String state) {
        JsonObject data = new JsonObject();
        data.addProperty("status", state);
        return data;
    }
    private int command(ServerPlayer player, String input) {
        if (!authenticated(player)) return 0;
        if (input.isEmpty()) {
            player.sendSystemMessage(Component.literal("lofii · 已认证账户 " + player.getUUID()));
            return 1;
        }
        boolean administrator = admin(player);
        if (settings == null || input.length() > 256) {
            player.sendSystemMessage(Component.literal("无法使用委托服务"));
            return 0;
        }
        if (garden != null && garden.command(player, input.strip())) return 1;
        if (handoffs != null && handoffs.command(player, input.strip())) return 1;
        JsonObject body = new JsonObject();
        body.addProperty("owner", player.getUUID().toString());
        body.addProperty("player", player.getGameProfile().name());
        body.addProperty("text", input);
        body.addProperty("admin", administrator);
        UUID issuedSession = session(player);
        body.addProperty("session", issuedSession.toString());
        body.addProperty("dialogue", true);
        body.addProperty("requestId", UUID.randomUUID().toString());
        body.addProperty("issuedAt", System.currentTimeMillis());
        JsonObject scene = new JsonObject();
        scene.addProperty("world", settings.world);
        scene.addProperty("dimension", player.level().dimension().identifier().getPath());
        scene.add("at", JSON.toJsonTree(new Point(player.getBlockX(), player.getBlockY(), player.getBlockZ())));
        var hit = player.pick(32.0, 1.0F, false);
        if (hit instanceof net.minecraft.world.phys.BlockHitResult target &&
            target.getType() == net.minecraft.world.phys.HitResult.Type.BLOCK &&
            player.level().hasChunkAt(target.getBlockPos())) {
            var block = target.getBlockPos();
            scene.add("hit", JSON.toJsonTree(new Point(block.getX(), block.getY(), block.getZ())));
        }
        body.add("scene", scene);
        if (assistance != null) assistance.capture(player, body);
        HttpRequest request = request("command", body);
        MinecraftServer current = server;
        client.sendAsync(request, HttpResponse.BodyHandlers.ofString()).exceptionallyCompose(error -> {
            // Fixed-format commands can perform their work outside the message UUID ledger.
            if (input.endsWith("值守") || input.startsWith("补充") || input.startsWith("路况 ")
                || input.strip().matches("(接受|拒绝|停止)\\s+[a-fA-F0-9-]{36}"))
                return CompletableFuture.failedFuture(error);
            return CompletableFuture.supplyAsync(() -> server == current && settings != null
                && current.getPlayerList().getPlayer(player.getUUID()) == player && authenticated(player)
                && issuedSession.equals(session(player)) && admin(player) == administrator, current).thenCompose(allowed -> allowed
                    ? client.sendAsync(request, HttpResponse.BodyHandlers.ofString())
                    : CompletableFuture.failedFuture(error));
        }).whenComplete((response, error) ->
            current.execute(() -> {
                if (server != current || settings == null) return;
                boolean online = current.getPlayerList().getPlayer(player.getUUID()) == player && authenticated(player);
                String message = "委托服务暂不可用，可稍后查单";
                String ack = null;
                if (error != null || response.statusCode() != 200)
                    System.getLogger("mc_agent_orders").log(System.Logger.Level.WARNING, "Agent command failed: " +
                        (error == null ? response.statusCode() : error.getClass().getSimpleName()));
                if (error == null && response.statusCode() == 200) {
                    JsonObject data = JSON.fromJson(response.body(), JsonObject.class);
                    message = data.get("message").getAsString();
                    if (data.has("ack")) ack = data.get("ack").getAsString();
                }
                if (online) player.sendSystemMessage(Component.literal(message));
                if (ack != null) {
                    JsonObject reply = status(online ? "sent" : "offline");
                    reply.addProperty("id", ack);
                    reply.addProperty("owner", player.getUUID().toString());
                    client.sendAsync(request("ack",reply),HttpResponse.BodyHandlers.discarding());
                }
            }));
        return 1;
    }
    private HttpRequest request(String endpoint, JsonObject body) {
        return HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + settings.agentPort + "/bridge/" + endpoint))
            .timeout(Duration.ofSeconds(12)).header("Authorization", "Bearer " + settings.token)
            .header("Content-Type","application/json").POST(HttpRequest.BodyPublishers.ofString(JSON.toJson(body))).build();
    }

    private JsonObject notifyPlayer(JsonObject request) throws IOException {
        UUID ownerId = UUID.fromString(request.get("owner").getAsString());
        String message = request.get("message").getAsString();
        Path receipt = null;
        JsonObject evidence = new JsonObject();
        if (request.has("deliveryId")) {
            UUID id = UUID.fromString(request.get("deliveryId").getAsString());
            String kind = request.get("deliveryKind").getAsString();
            if (!java.util.Set.of("turn","order","place","guide","survival").contains(kind)) return status("review");
            Path directory = Path.of("mc-agent-orders","private-notices",kind);
            Files.createDirectories(directory);
            receipt = directory.resolve(id + ".json");
            evidence.addProperty("owner", ownerId.toString());
            evidence.addProperty("world", settings.world);
            evidence.addProperty("message", message);
            if (Files.exists(receipt)) {
                var saved = JSON.fromJson(Files.readString(receipt), JsonObject.class);
                var state = saved.remove("state");
                return status(state != null && "sent".equals(state.getAsString()) &&
                    evidence.equals(saved) ? "sent" : "review");
            }
        }
        ServerPlayer owner = server.getPlayerList().getPlayer(ownerId);
        if (!authenticated(owner)) return status("offline");
        if (request.has("adminOnly") && request.get("adminOnly").getAsBoolean() && !admin(owner))
            return status("offline");
        // Departure and wait messages are only meaningful to the original
        // party. A terminal report can safely follow its owner across logins.
        if (request.has("session") && !session(owner).toString().equals(request.get("session").getAsString()))
            return status("offline");
        if (receipt != null) {
            // A JVM crash during chat dispatch gives no client acknowledgement.
            // Leave that attempt for review rather than deliver the message twice.
            evidence.addProperty("state", "dispatching");
            DeliveryLedger.write(receipt, evidence, false);
        }
        owner.sendSystemMessage(Component.literal(message));
        if (receipt != null) {
            evidence.addProperty("state", "sent");
            DeliveryLedger.write(receipt, evidence, true);
        }
        return status("sent");
    }

    @Override public void onInitialize() {
        pilotActions.register();
        ServerPlayConnectionEvents.JOIN.register((handler, sender, s) -> {
            if (farm != null) farm.join(handler.player);
        });
        ServerTickEvents.END_SERVER_TICK.register(s -> {
            if (farm != null) farm.tick();
            if (garden != null) garden.observe(null);
        });
        PlayerBlockBreakEvents.AFTER.register((level, player, at, state, entity) -> {
            if (garden != null && level == server.overworld()) garden.observe(at);
        });
        CommandRegistrationCallback.EVENT.register((dispatcher, registries, environment) ->
            dispatcher.register(Commands.literal("lofii")
                .executes(ctx -> command(ctx.getSource().getPlayerOrException(), ""))
                .then(Commands.argument("text",StringArgumentType.greedyString())
                    .executes(ctx -> command(ctx.getSource().getPlayerOrException(), StringArgumentType.getString(ctx,"text"))))));
        ServerLifecycleEvents.SERVER_STARTED.register(this::start);
        ServerLifecycleEvents.SERVER_STOPPING.register(s -> {
            if (listener != null) listener.stop(0);
            if (threads != null) threads.shutdownNow();
            settings = null;
            handoffs = null;
            garden = null;
            farm = null;
            pilotActions.garden = null;
        });
    }
    private void start(MinecraftServer running) {
        server = running;
        Path file = FabricLoader.getInstance().getConfigDir().resolve("mc-agent-orders.json");
        if (!Files.exists(file)) return;
        try {
            var raw = JSON.fromJson(Files.readString(file), JsonObject.class);
            settings = JSON.fromJson(raw, Settings.class);
            if (raw.has("restockLimit") && (settings.at() == null || settings.restockLimit() == null ||
                !JSON.toJsonTree(settings.restockLimit()).equals(raw.get("restockLimit"))))
                throw new IllegalArgumentException("Invalid restock limit");
            if (raw.has("wheatTable") && (!settings.campGarden() || settings.wheatTable() == null ||
                !JSON.toJsonTree(settings.wheatTable()).equals(raw.get("wheatTable")) ||
                !PilotActions.inside(server, GardenLedger.pos(settings.wheatTable()))))
                throw new IllegalArgumentException("Invalid wheat workstation");
            if (raw.has("farmShift") && (settings.wheatTable() == null || settings.farmShift() == null ||
                !JSON.toJsonTree(settings.farmShift()).equals(raw.get("farmShift"))))
                throw new IllegalArgumentException("Invalid farm shift");
            if (raw.has("gardenLimits") && (!settings.campGarden() || settings.gardenLimits() == null ||
                !JSON.toJsonTree(settings.gardenLimits()).equals(raw.get("gardenLimits"))))
                throw new IllegalArgumentException("Invalid garden limits");
            if (settings.token == null || !settings.token.matches("[A-Za-z0-9_-]{32,128}") ||
                settings.agent == null || settings.agent.isBlank() || settings.world == null || settings.world.isBlank() ||
                (settings.at != null && (settings.dimension == null || settings.dimension.isBlank())) || settings.agentPort < 1 || settings.bridgePort < 1)
                throw new IllegalArgumentException("Invalid order configuration");
            pilotActions.open();
            assistance = new Assistance(server, settings, this::session);
            if (settings.campGarden() && (!settings.campHandoff() || settings.pilotVersion() == null ||
                settings.pilotVersion().isBlank())) throw new IllegalArgumentException("Garden requires pilot and handoff");
            garden = new CampGarden(server, settings, pilotActions, this::session, this::admin,
                () -> handoffs == null || handoffs.blocked(), data ->
                client.sendAsync(request("garden", data), HttpResponse.BodyHandlers.ofString())
                    .thenApply(response -> response.statusCode() == 200
                        ? JSON.fromJson(response.body(), JsonObject.class) : status("review")));
            if (settings.farmShift() != null) farm = new FarmShift(server, settings);
            pilotActions.garden = garden;
            handoffs = new CampHandoff(server, settings, this::session, garden, data ->
                client.sendAsync(request("handoff", data), HttpResponse.BodyHandlers.ofString())
                    .thenApply(response -> response.statusCode() == 200
                        ? JSON.fromJson(response.body(), JsonObject.class) : status("review")));
            if (settings.rations != null && settings.at == null)
                throw new IllegalArgumentException("Rations require the registered delivery chest");
            if (settings.at != null) {
                ledger = new DeliveryLedger(server, settings);
                restocks = new RestockLedger(server, settings, ledger);
                if (settings.rations != null) rations = new RationLedger(server, settings, ledger);
            }
            listener = HttpServer.create(new InetSocketAddress("127.0.0.1", settings.bridgePort), 8);
            listener.createContext("/", this::handle);
            threads = Executors.newFixedThreadPool(2);
            listener.setExecutor(threads);
            listener.start();
        } catch (IOException e) { throw new IllegalStateException("Cannot start order bridge", e); }
    }
    private void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            String token = exchange.getRequestHeaders().getFirst("Authorization");
            if (!"POST".equals(exchange.getRequestMethod()) || token == null || !MessageDigest.isEqual(
                token.getBytes(StandardCharsets.UTF_8), ("Bearer " + settings.token).getBytes(StandardCharsets.UTF_8))) {
                exchange.sendResponseHeaders(403,-1);
                return;
            }
            byte[] bytes = exchange.getRequestBody().readNBytes(4097);
            if (bytes.length > 4096) { exchange.sendResponseHeaders(413,-1); return; }
            String path = exchange.getRequestURI().getPath();
            try {
                JsonObject request = JSON.fromJson(new String(bytes,StandardCharsets.UTF_8),JsonObject.class);
                JsonObject response = CompletableFuture.supplyAsync(() -> {
                    if ("/farm/start".equals(path))
                        return farm == null || garden.blocked() || handoffs.blocked() ? status("changed") : farm.begin(request);
                    if ("/farm/canopy".equals(path))
                        return farm == null || garden.blocked() || handoffs.blocked() ? status("changed") :
                            farm.canopy(request, garden);
                    if (path.startsWith("/garden/")) return garden.process(path, request, farm);
                    // Even a delayed ordinary dispatch cannot use a solo login.
                    if (farm != null && farm.exclusive() && !"/presence".equals(path))
                        return status("unavailable");
                    if (path.startsWith("/handoff/")) return handoffs.process(path, request);
                    if("/pilot/permit".equals(path))return pilotActions.permit(server,request);
                    if(settings.pilotVersion()!=null && (path.equals("/deliver") || path.equals("/restock/deliver") || path.equals("/aid/give"))){
                        var worker=server.getPlayerList().getPlayerByName(settings.agent);
                        if(!authenticated(worker) || worker.level()!=server.overworld() || !PilotActions.inside(server,worker.blockPosition()) || presence().getAsJsonArray("players").isEmpty())return status("unavailable");
                    }
                    if (path.startsWith("/aid/")) {
                        try { return assistance.process(path, request); } catch(IOException e) { return status("review"); }
                    }
                    if (request.has("requiresCompany") && request.get("requiresCompany").getAsBoolean() &&
                        (path.equals("/deliver") || path.equals("/restock/deliver")) && presence().getAsJsonArray("players").isEmpty()) return status("unavailable");
                    if ("/presence".equals(path))
                        return presence(request);
                    if (path.startsWith("/rations/")) {
                        if (rations == null || presence().getAsJsonArray("players").isEmpty())
                            return status("unavailable");
                        return rations.process(path, request);
                    }
                    if ("/speaker".equals(path)) {
                        var identity = new net.minecraft.server.players.NameAndId(
                            UUID.fromString(request.get("owner").getAsString()), request.get("player").getAsString());
                        var result = status("observed");
                        result.addProperty("admin",server.getPlayerList().isOp(identity) &&
                            server.getProfilePermissions(identity).level().isEqualOrHigherThan(LevelBasedPermissionSet.ADMIN.level()));
                        return result;
                    }
                    if (ledger == null && !"/notify".equals(path) && !"/light".equals(path) && !path.startsWith("/aid/")) return status("unavailable");
                    if ("/capacity".equals(path)) {
                        var target = ledger.destination(true);
                        if (target == null || target.chest() == null || !settings.world.equals(request.get("world").getAsString()) ||
                            !settings.dimension.equals(request.get("dimension").getAsString()) || !JSON.toJsonTree(settings.at).equals(request.get("at"))) return status("unavailable");
                        var sample = DeliveryLedger.sample(request.get("item").getAsString());
                        JsonObject v = status("observed");
                        v.addProperty("space",DeliveryLedger.capacity(target.chest(), sample));
                        v.addProperty("stock",DeliveryLedger.stock(target.chest(), sample));
                        return v;
                    }
                    if ("/inventory".equals(path)) {
                        ServerPlayer worker = server.getPlayerList().getPlayerByName(settings.agent);
                        if (!authenticated(worker) || !settings.world.equals(request.get("world").getAsString()) ||
                            !worker.level().dimension().identifier().getPath().equals(request.get("dimension").getAsString())) return status("unavailable");
                        var items = new JsonObject();
                        for (int slot=0; slot<36; slot++) {
                            var stack = worker.getInventory().getItem(slot);
                            if (stack.isEmpty()) continue;
                            var name = net.minecraft.core.registries.BuiltInRegistries.ITEM.getKey(stack.getItem()).getPath();
                            items.addProperty(name, stack.getCount() + (items.has(name) ? items.get(name).getAsInt() : 0));
                        }
                        var result = status("observed");
                        result.add("items", items);
                        return result;
                    }
                    if ("/light".equals(path)) {
                        ServerPlayer worker = server.getPlayerList().getPlayerByName(settings.agent);
                        if (!authenticated(worker) || !settings.world.equals(request.get("world").getAsString()) ||
                            !worker.level().dimension().identifier().toString().equals("minecraft:" + request.get("dimension").getAsString())) return status("unavailable");
                        JsonObject at = request.getAsJsonObject("at");
                        var pos = new net.minecraft.core.BlockPos(at.get("x").getAsInt(), at.get("y").getAsInt(), at.get("z").getAsInt());
                        if (!worker.level().hasChunkAt(pos) || worker.blockPosition().distSqr(pos) > 4096) return status("unavailable");
                        JsonObject light = status("observed");
                        light.addProperty("light",worker.level().getBrightness(net.minecraft.world.level.LightLayer.BLOCK,pos));
                        return light;
                    }
                    if ("/notify".equals(path)) {
                        try { return notifyPlayer(request); } catch(IOException e) { return status("review"); }
                    }
                    if ("/receipt".equals(path) || "/deliver".equals(path))
                        return ledger.process(request, path.equals("/deliver"));
                    if (path.startsWith("/restock/")) {
                        try {
                            return restocks.process(path.substring("/restock/".length()), request);
                        } catch (IOException e) {
                            System.getLogger("mc_agent_orders").log(System.Logger.Level.ERROR, "Restock ledger could not be persisted", e);
                            return status("review");
                        }
                    }
                    throw new IllegalArgumentException();
                }, server).get(15, java.util.concurrent.TimeUnit.SECONDS);
                byte[] reply = JSON.toJson(response).getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type","application/json; charset=utf-8");
                exchange.sendResponseHeaders(200,reply.length);
                exchange.getResponseBody().write(reply);
            } catch (Exception e) { exchange.sendResponseHeaders(409,-1); }
        }
    }
}
