package mcagent;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.io.IOException;
import java.nio.file.*;
import java.util.*;
import java.util.function.Function;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.*;

final class Assistance {
    private final MinecraftServer server;
    private final OrdersMod.Settings config;
    private final Function<ServerPlayer,UUID> session;
    private final Map<UUID,Offer> offers = new HashMap<>();
    private final Path directory = Path.of("mc-agent-orders","gifts");
    private static final long GRACE_MS = 15_000;
    private static final class Offer {
        final UUID owner, session;
        final String kind, dimension;
        final long expires;
        boolean accepted, grace, followStarted;
        UUID latestMessage, acceptedMessage, endedMessage;
        final SequencedMap<UUID,Long> captured = new LinkedHashMap<>();

        Offer(UUID owner, UUID session, String kind, String dimension, long expires) {
            this.owner = owner;
            this.session = session;
            this.kind = kind;
            this.dimension = dimension;
            this.expires = expires;
        }
        long executionDeadline() { return grace ? expires + GRACE_MS : expires; }
    }
    private static final Map<String,Item> FOOD = Map.of("bread",Items.BREAD,"cooked_beef",Items.COOKED_BEEF,
        "cooked_porkchop",Items.COOKED_PORKCHOP,"baked_potato",Items.BAKED_POTATO,"apple",Items.APPLE,"sweet_berries",Items.SWEET_BERRIES,"carrot",Items.CARROT);
    Assistance(MinecraftServer server, OrdersMod.Settings config, Function<ServerPlayer,UUID> session) throws IOException {
        this.server=server; this.config=config; this.session=session; Files.createDirectories(directory);
    }
    private boolean legacyReply(ServerPlayer who,String input,UUID message,long at) {
        String[] parts=input.strip().split("\\s+");
        if(parts.length!=2 || !Set.of("接受","拒绝","停止").contains(parts[0]))return false;
        UUID id;
        try {id=UUID.fromString(parts[1]);} catch(IllegalArgumentException e){return false;}
        Offer o=offers.get(id);
        if(o==null || o.endedMessage != null || !o.owner.equals(who.getUUID()) || !o.session.equals(session.apply(who)) ||
            !o.dimension.equals(who.level().dimension().identifier().getPath()) ||
            (parts[0].equals("接受") ? o.expires : o.executionDeadline()) < at)return false;
        if(parts[0].equals("接受")) {
            // A numbered affirmation is an explicit new choice about this
            // offer. Earlier, as yet uninterpreted replies cannot reverse it.
            o.accepted=true;
            o.latestMessage=message;
            o.acceptedMessage=message;
            o.captured.clear();
        }
        else offers.remove(id);
        return true;
    }
    // This snapshot and the command payload are created together on the game thread.
    // An Agent retry must not attach a different offer or acquire a new deadline.
    void capture(ServerPlayer who, JsonObject command) {
        long at = command.get("issuedAt").getAsLong();
        offers.values().removeIf(o -> at > o.expires + GRACE_MS);
        String input = command.get("text").getAsString().strip();
        UUID message = UUID.fromString(command.get("requestId").getAsString());
        if (input.matches("(接受|拒绝|停止)\\s+[a-fA-F0-9-]{36}")) {
            legacyReply(who, input, message, at);
            return;
        }
        UUID owner = who.getUUID(), sid = session.apply(who);
        String dimension = who.level().dimension().identifier().getPath();
        var snapshot = new JsonArray();
        for (var entry : offers.entrySet()) {
            Offer o = entry.getValue();
            if (o.endedMessage != null || !o.owner.equals(owner) || !o.session.equals(sid) || !o.dimension.equals(dimension)) continue;
            // Later speech supersedes a still-unexecuted natural consent. This
            // takes effect even if the Agent is busy interpreting the older turn.
            o.latestMessage = message;
            if (at > (o.accepted ? o.executionDeadline() : o.expires)) continue;
            if (o.captured.size() >= 128) o.captured.pollFirstEntry();
            o.captured.put(message, at);
            var candidate = new JsonObject();
            candidate.addProperty("id", entry.getKey().toString());
            candidate.addProperty("kind", o.kind);
            candidate.addProperty("active", o.accepted);
            snapshot.add(candidate);
        }
        if (!snapshot.isEmpty()) command.add("aidOffers", snapshot);
    }
    JsonObject process(String path,JsonObject req) throws IOException {
        UUID id=UUID.fromString(req.get("id").getAsString()), owner=UUID.fromString(req.get("owner").getAsString());
        UUID sid=UUID.fromString(req.get("session").getAsString());
        Path record=directory.resolve(id+".json");
        if((path.equals("/aid/receipt") || path.equals("/aid/give")) && Files.exists(record)){
            JsonObject saved=OrdersMod.JSON.fromJson(Files.readString(record),JsonObject.class);
            for(String key:List.of("owner","session","item","world","dimension")) if(!saved.get(key).equals(req.get(key)))return OrdersMod.status("review");
            return saved;
        }
        if(path.equals("/aid/receipt"))return OrdersMod.status("review");
        var worker=server.getPlayerList().getPlayerByName(config.agent());
        var player=server.getPlayerList().getPlayer(owner);
        if(!OrdersMod.authenticated(worker)|| !OrdersMod.authenticated(player) || player==worker || !session.apply(player).equals(sid) ||
            player.level()!=worker.level() || !config.world().equals(req.get("world").getAsString()) ||
            !player.level().dimension().identifier().getPath().equals(req.get("dimension").getAsString()))return OrdersMod.status("unavailable");
        long now=System.currentTimeMillis();
        offers.values().removeIf(o -> now > o.expires + GRACE_MS);
        if(path.equals("/aid/offer")){
            String kind=req.get("kind").getAsString();
            long expires=req.get("expires").getAsLong();
            if(!Set.of("gift","follow").contains(kind) || expires<=now || expires>now+120000 || offers.size()>=128 || offers.containsKey(id))return OrdersMod.status("unavailable");
            offers.put(id,new Offer(owner,sid,kind,req.get("dimension").getAsString(),expires));
            String text=kind.equals("gift")?"需要一份口粮吗？":"需要我短程随行吗？";
            String example=kind.equals("gift")?"给我一份":"跟我一段";
            player.sendSystemMessage(Component.literal(req.get("reason").getAsString()+" · "+text+" 可以回 /lofii "+example+"，或说不用了。（邀请 "+id+"）"));
            return OrdersMod.status("sent");
        }
        Offer offer=offers.get(id);
        if (offer == null || !offer.owner.equals(owner) || !offer.session.equals(sid)
                || !offer.dimension.equals(req.get("dimension").getAsString())) return OrdersMod.status("unavailable");
        if (path.equals("/aid/respond")) {
            UUID message = UUID.fromString(req.get("requestId").getAsString());
            if (offer.endedMessage != null)
                return OrdersMod.status(message.equals(offer.endedMessage) ? "ended" : "unavailable");
            Long issuedAt = offer.captured.get(message);
            if (issuedAt == null || issuedAt != req.get("issuedAt").getAsLong()) return OrdersMod.status("superseded");
            String op = req.get("operation").getAsString();
            if ("accept".equals(op)) {
                if (!message.equals(offer.latestMessage)) return OrdersMod.status("superseded");
                if (issuedAt > offer.expires || now > offer.expires + GRACE_MS
                        || !offer.kind.equals(req.get("kind").getAsString())
                        || worker.distanceToSqr(player) > (offer.kind.equals("gift") ? 16 : 576)
                        || player.isSpectator() || worker.isSpectator()) return OrdersMod.status("unavailable");
                if (offer.accepted && !message.equals(offer.acceptedMessage)) return OrdersMod.status("unavailable");
                offer.accepted = true;
                offer.grace = true;
                offer.acceptedMessage = message;
                offer.captured.clear();
                offer.captured.put(message, issuedAt);
                return OrdersMod.status("accepted");
            }
            if (!Set.of("stop","decline").contains(op)) return OrdersMod.status("unavailable");
            offer.endedMessage = message;
            return OrdersMod.status("ended");
        }
        if (offer.endedMessage != null || now > offer.executionDeadline() || !offer.accepted)
            return OrdersMod.status("unavailable");
        if (path.equals("/aid/active")) {
            if (!offer.kind.equals("follow") || worker.distanceToSqr(player) > 576
                    || player.isSpectator() || worker.isSpectator()
                    || (!offer.followStarted && !offer.acceptedMessage.equals(offer.latestMessage)))
                return OrdersMod.status("unavailable");
            // Only the first authorization starts the physical follow. Once it
            // is under way, a stock question is not a withdrawal of consent.
            offer.followStarted = true;
            return OrdersMod.status("accepted");
        }
        if(!path.equals("/aid/give") || !offer.kind.equals("gift") || !offer.acceptedMessage.equals(offer.latestMessage) || worker.distanceToSqr(player)>16 ||
            player.isSpectator() || worker.isCreative() || worker.isSpectator())return OrdersMod.status("unavailable");
        Item item=FOOD.get(req.get("item").getAsString());
        if(item==null)return OrdersMod.status("unavailable");
        var sample=new ItemStack(item); var src=worker.getInventory(); var dst=player.getInventory();
        int before=DeliveryLedger.count(src,36,sample), received=DeliveryLedger.count(dst,36,sample), from=-1,to=-1,total=0;
        for(int i=0;i<36;i++){
            var s=src.getItem(i);var d=dst.getItem(i);
            if(FOOD.containsValue(s.getItem()))total+=s.getCount();
            if(from<0 && ItemStack.isSameItemSameComponents(s,sample))from=i;
            if(to<0 && (d.isEmpty() || (ItemStack.isSameItemSameComponents(d,sample) && d.getCount()<d.getMaxStackSize())))to=i;
        }
        if(from<0 || to<0 || total<=req.get("reserve").getAsInt())return OrdersMod.status("unavailable");
        JsonObject saved=req.deepCopy(); saved.addProperty("status","prepared");
        DeliveryLedger.write(record,saved,false);
        src.removeItem(from,1); dst.setItem(to,sample.copyWithCount(dst.getItem(to).getCount()+1));
        src.setChanged();dst.setChanged();worker.inventoryMenu.broadcastChanges();player.inventoryMenu.broadcastChanges();
        if(DeliveryLedger.count(src,36,sample)!=before-1 || DeliveryLedger.count(dst,36,sample)!=received+1 ||
            !server.saveEverything(true,true,true))return OrdersMod.status("review");
        saved.addProperty("status","delivered");saved.addProperty("debited",1);saved.addProperty("received",1);
        saved.addProperty("time",System.currentTimeMillis()); DeliveryLedger.write(record,saved,true);offers.remove(id);return saved;
    }
}
