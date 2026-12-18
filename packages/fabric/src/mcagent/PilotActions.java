package mcagent;

import com.google.gson.JsonObject;
import net.fabricmc.fabric.api.event.player.PlayerBlockBreakEvents;
import net.fabricmc.fabric.api.event.player.UseBlockCallback;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.level.Level;
import java.util.function.Supplier;

/** One bounded interaction grant on the server's main thread. */
final class PilotActions {
    private record Grant(ServerPlayer player, BlockPos at, String action, String item, long expires) {}
    private final Supplier<OrdersMod.Settings> settings;
    private Grant pending;
    CampGarden garden;
    private final java.util.Set<Long> changed = new java.util.HashSet<>();
    private java.nio.file.Path changes;
    void open() throws java.io.IOException {
        changed.clear(); pending=null; changes=null;
        if(!configured())return;
        changes=java.nio.file.Path.of("mc-agent-orders","pilot-asset-columns.log");
        java.nio.file.Files.createDirectories(changes.getParent());
        if(java.nio.file.Files.exists(changes))try(var lines=java.nio.file.Files.lines(changes)){
            lines.forEach(s->changed.add(Long.parseLong(s)));
        }
    }
    private static long column(int x,int z){return ((long)x<<32)|(z&0xffffffffL);}
    boolean undisturbed(BlockPos at) { return changes != null && !buffered(at); }
    private boolean buffered(BlockPos at){
        for(int x=at.getX()-4;x<=at.getX()+4;x++)for(int z=at.getZ()-4;z<=at.getZ()+4;z++)
            if(changed.contains(column(x,z)))return true;
        return false;
    }
    private void observePlayerPlacement(Player p,Level level,BlockPos at){
        if(!configured() || !(p instanceof ServerPlayer human) || !OrdersMod.authenticated(human) || level!=human.level().getServer().overworld())return;
        var origin=human.level().getServer().getRespawnData().pos();
        if(Math.abs(origin.getX()-at.getX())>100 || Math.abs(origin.getZ()-at.getZ())>100)return;
        long key=column(at.getX(),at.getZ());
        if(changed.contains(key))return;
        try {
            java.nio.file.Files.writeString(changes,Long.toString(key)+"\n",java.nio.file.StandardOpenOption.CREATE,java.nio.file.StandardOpenOption.APPEND,java.nio.file.StandardOpenOption.SYNC);
            changed.add(key);
        } catch(java.io.IOException error){changes=null;System.getLogger("mc_agent_orders").log(System.Logger.Level.ERROR,"Player asset journal unavailable",error);}
    }
    PilotActions(Supplier<OrdersMod.Settings> settings) { this.settings = settings; }
    private boolean configured() {
        var s = settings.get();
        return s != null && s.pilotVersion() != null && !s.pilotVersion().isBlank();
    }
    private boolean worker(Player p) { return configured() && p.getGameProfile().name().equals(settings.get().agent()); }
    static boolean inside(MinecraftServer server, BlockPos pos) {
        var spawn = server.getRespawnData();
        long dx = (long)pos.getX()-spawn.pos().getX(), dz = (long)pos.getZ()-spawn.pos().getZ();
        return Level.OVERWORLD.equals(spawn.dimension()) && dx*dx+dz*dz<=96L*96;
    }
    private boolean allowed(ServerPlayer p) {
        var server=p.level().getServer();
        return OrdersMod.authenticated(p) && p.level()==server.overworld() && inside(server,p.blockPosition())
            && server.getPlayerList().getPlayers().stream().anyMatch(other->other!=p && OrdersMod.authenticated(other));
    }
    JsonObject permit(MinecraftServer server, JsonObject req) {
        pending=null;
        if(!configured() || changes==null || !settings.get().pilotVersion().equals(req.get("version").getAsString()))return OrdersMod.status("unavailable");
        var p=server.getPlayerList().getPlayerByName(settings.get().agent());
        if(p==null || !allowed(p))return OrdersMod.status("unavailable");
        var loc=req.getAsJsonObject("at");
        var at=new BlockPos(loc.get("x").getAsInt(),loc.get("y").getAsInt(),loc.get("z").getAsInt());
        if(!inside(server,at)||!p.level().hasChunkAt(at)||p.blockPosition().distSqr(at)>64)return OrdersMod.status("unavailable");
        var action=req.get("action").getAsString();
        String item=req.get("item").getAsString();
        boolean workstation=action.equals("use") && (item.equals("furnace") || item.equals("crafting_table"));
        if(!workstation && (buffered(at) || (garden != null && garden.protects(at))))return OrdersMod.status("protected");
        if(req.has("footprint")){
            var site=req.getAsJsonObject("footprint");
            var a=site.getAsJsonObject("anchor");var d=site.getAsJsonObject("door");
            int x=a.get("x").getAsInt(),z=a.get("z").getAsInt(),y=a.get("y").getAsInt(),dx=d.get("x").getAsInt(),dz=d.get("z").getAsInt();
            if(Math.abs((long)dx-x)>5 || Math.abs((long)dz-z)>5)return OrdersMod.status("unavailable");
            for(int i=Math.min(x,dx);i<=Math.max(x+4,dx);i++)for(int j=Math.min(z,dz);j<=Math.max(z+4,dz);j++){
                var cell=new BlockPos(i,y,j);
                if(!inside(server,cell)||buffered(cell)||(garden!=null && garden.protects(cell)))return OrdersMod.status("protected");
            }
        }
        pending=new Grant(p,at,action,req.get("item").getAsString(),server.getTickCount()+160);
        return OrdersMod.status("permitted");
    }
    private boolean consume(Player p,BlockPos at,String action,String item) {
        var before=pending;
        if(before==null || before.player()!=p || !before.at().equals(at) || !before.action().equals(action) || !before.item().equals(item))return false;
        pending=null;
        return changes!=null && allowed(before.player()) && before.expires()>=before.player().level().getServer().getTickCount();
    }
    void register() {
        PlayerBlockBreakEvents.BEFORE.register((level,p,at,state,entity)->{
            if(!worker(p)){invalidateNear(at);return true;}
            var block=BuiltInRegistries.BLOCK.getKey(state.getBlock()).getPath();
            return consume(p,at,"break",block);
        });
        UseBlockCallback.EVENT.register((p,level,hand,hit)->{
            if(!worker(p)){
                invalidateNear(hit.getBlockPos());
                if(changes!=null && p.getItemInHand(hand).getItem() instanceof net.minecraft.world.item.BlockItem)
                    observePlayerPlacement(p,level,hit.getBlockPos().relative(hit.getDirection()));
                return InteractionResult.PASS;
            }
            var at=hit.getBlockPos();
            var block=BuiltInRegistries.BLOCK.getKey(level.getBlockState(at).getBlock()).getPath();
            var item=BuiltInRegistries.ITEM.getKey(p.getItemInHand(hand).getItem()).getPath();
            if(consume(p,at,"use",block) || consume(p,at.relative(hit.getDirection()),"place",item))return InteractionResult.PASS;
            return InteractionResult.FAIL;
        });
    }
    private void invalidateNear(BlockPos at) {
        if(pending!=null && Math.abs(at.getX()-pending.at().getX())<=10 && Math.abs(at.getZ()-pending.at().getZ())<=10) pending=null;
    }
}
