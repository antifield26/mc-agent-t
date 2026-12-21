package mcagent;

public final class GrainTest {
    public static void main(String[] args) {
        var empty = new Grain(0, 0, 0, -1, 0, 0, 36);
        var seed = new Grain(1, 0, 0, -1, 0, 0, 35);
        var log = new Grain(1, 0, 1, -1, 0, 0, 34);
        var ready = new Grain(1, 0, 0, 0, 2, 0, 33);
        var sown = new Grain(0, 0, 0, 1, 2, 0, 34);
        assert empty.matches(null) && !log.matches(null);
        assert empty.verifies("seed", 0, empty);
        assert !empty.verifies("seed", 0, seed);
        assert empty.verifies("seed", 1, seed);
        assert !seed.available("seed");
        assert seed.verifies("timber", 1, log);
        assert !log.available("timber");
        assert log.verifies("hoe", 1, ready);
        assert !log.verifies("hoe", 1, new Grain(1, 0, 0, 0, 4, 0, 33));
        assert ready.verifies("sow", 0, sown);
        assert !sown.available("sow");
        for (int i = 1; i <= 4; i++) {
            var gathered = new Grain(i-1, 1, 0, 1, 2, 0, i==1?33:32);
            assert sown.verifies("reap", i, gathered);
            assert !sown.verifies("reap", i+1, gathered);
            assert !sown.verifies("reap", i-1, gathered);
        }
        var full = new Grain(2, 3, 0, 2, 2, 0, 32);
        var loaf = new Grain(2, 0, 0, 2, 2, 1, 32);
        assert !full.available("sow") && !full.available("reap");
        assert full.verifies("bread", 1, loaf);
        assert !loaf.available("bread");
        assert !loaf.matches(full);
        assert !new Grain(2, 3, 1, 2, 2, 0, 32).valid();
        assert !new Grain(0, 3, 0, 2, 2, 0, 0).available("bread");
        long now = 1_800_000_000_000L;
        var shared = new GardenBudget(now);
        var cap = new GardenBudget.Policy(4, 4);
        for (int i = 0; i < 4; ++i) shared.account(now, shared.day.toString(), i, i, true, cap);
        shared.account(now, shared.day.toString(), 4, 4, false, cap, true);
        assert shared.used() == 4 && shared.today() == 4;
        try {
            shared.account(now, shared.day.toString(), 4, 4, true, cap, true);
            throw new AssertionError("A bread operation cannot reap a plant");
        } catch (IllegalStateException expected) {}
        System.out.println("Wheat stock, zero drops, replant and final bread verified");
    }
}
