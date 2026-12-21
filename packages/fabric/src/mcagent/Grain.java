package mcagent;

/** The first four balances are marked for this garden. Plain bread and the
 * two spare sticks from a hoe batch return to normal inventory. */
record Grain(int seeds, int wheat, int timber, int hoe, int sticks, int bread, int slots) {
    static boolean action(String name) {
        return switch (name) {
            case "seed", "timber", "hoe", "sow", "reap", "bread" -> true;
            default -> false;
        };
    }

    boolean valid() {
        return seeds >= 0 && seeds <= 2304 && wheat >= 0 && wheat <= 3 &&
            timber >= 0 && timber <= 1 && hoe >= -1 && hoe <= 2 && (timber == 0 || hoe == -1) &&
            sticks >= 0 && sticks <= 2304 && bread >= 0 && bread <= 2304 && slots >= 0 && slots <= 36;
    }

    boolean matches(Grain prior) {
        return prior == null ? seeds == 0 && wheat == 0 && timber == 0 && hoe == -1 :
            seeds == prior.seeds && wheat == prior.wheat && timber == prior.timber && hoe == prior.hoe;
    }

    boolean available(String action) {
        return valid() && switch (action) {
            case "seed" -> seeds == 0 && slots >= 1;
            case "timber" -> seeds > 0 && timber == 0 && hoe == -1 && slots >= 2;
            case "hoe" -> timber == 1 && hoe == -1 && slots >= 1;
            case "sow" -> seeds > 0 && hoe >= 0 && hoe < 2;
            case "reap" -> wheat < 3 && slots >= 2;
            case "bread" -> wheat == 3 && slots >= 1;
            default -> false;
        };
    }

    // Reap gross is the actual seed yield, including the replant. A bare
    // hand always gets one unit of wheat from a mature vanilla wheat crop.
    boolean verifies(String action, int gross, Grain after) {
        if (!available(action) || after == null || !after.valid()) return false;
        int ds = 0, dw = 0, dt = 0, dh = 0, dk = 0, db = 0;
        switch (action) {
            case "seed" -> { if (gross != 0 && gross != 1) return false; ds = gross; }
            case "timber" -> { if (gross != 1) return false; dt = 1; }
            case "hoe" -> { if (gross != 1) return false; dt = -1; dh = 1; dk = 2; }
            case "sow" -> { if (gross != 0) return false; ds = -1; dh = 1; }
            case "reap" -> { if (gross < 1 || gross > 4) return false; ds = gross - 1; dw = 1; }
            case "bread" -> { if (gross != 1) return false; dw = -3; db = 1; }
            default -> { return false; }
        }
        int freed = after.slots - slots;
        boolean space = switch (action) {
            case "seed", "timber" -> freed == -gross;
            case "hoe" -> freed >= -1 && freed <= 0;
            case "sow" -> freed >= 0 && freed <= 1;
            case "reap" -> freed >= -2 && freed <= 0;
            case "bread" -> freed >= 0 && freed <= 3;
            default -> false;
        };
        return space && after.seeds == seeds + ds && after.wheat == wheat + dw && after.timber == timber + dt &&
            after.hoe == hoe + dh && after.sticks == sticks + dk && after.bread == bread + db;
    }
}
