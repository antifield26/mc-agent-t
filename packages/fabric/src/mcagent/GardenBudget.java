package mcagent;

import java.time.LocalDate;

/** Replay immutable pre-action quotes. Only harvesting spends a plant. */
final class GardenBudget {
    record Policy(int daily, int total) {
        Policy {
            if (daily < 1 || daily > 64 || total < daily || total > 4096)
                throw new IllegalArgumentException("Invalid garden limits");
        }
    }
    static final Policy DEFAULT = new Policy(4, 16);
    static Policy effective(Policy policy) { return policy == null ? DEFAULT : policy; }
    final LocalDate day;
    private final long now;
    private long last;
    private int used;
    private int today;
    private String date = "";

    GardenBudget(long now) {
        this.now = now;
        this.day = BreadBudget.date(now);
    }
    void account(long time, String claimedDay, int priorToday, int priorTotal, boolean harvest) {
        account(time, claimedDay, priorToday, priorTotal, harvest, DEFAULT);
    }
    // Old receipts have no policy and were issued under the original 4/16 cap.
    // Replay each receipt under its own terms, including after a later reduction.
    void account(long time, String claimedDay, int priorToday, int priorTotal, boolean harvest, Policy issued) {
        account(time, claimedDay, priorToday, priorTotal, harvest, issued, false);
    }
    // Already harvested grain may still be used after the last allowed reap.
    void account(long time, String claimedDay, int priorToday, int priorTotal, boolean harvest, Policy issued, boolean bread) {
        Policy cap = effective(issued);
        if (time < last || time > now || !BreadBudget.date(time).toString().equals(claimedDay) ||
            priorTotal != used || priorToday != (date.equals(claimedDay) ? today : 0) ||
            (!bread && used >= cap.total() || bread && harvest) || (harvest && priorToday >= cap.daily()))
            throw new IllegalStateException("Inconsistent garden history");
        date = claimedDay;
        last = time;
        today = priorToday + (harvest ? 1 : 0);
        if (harvest) ++used;
    }
    int today() { return day.toString().equals(date) ? today : 0; }
    int used() { return used; }
}
