package mcagent;

import java.time.LocalDate;

/** Replay immutable pre-action quotes. Only harvesting spends a plant. */
final class GardenBudget {
    static final int DAILY = 4, TOTAL = 16;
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
        if (time < last || time > now || !BreadBudget.date(time).toString().equals(claimedDay) ||
            priorTotal != used || priorToday != (date.equals(claimedDay) ? today : 0) ||
            used >= TOTAL || (harvest && priorToday >= DAILY))
            throw new IllegalStateException("Inconsistent garden history");
        date = claimedDay;
        last = time;
        today = priorToday + (harvest ? 1 : 0);
        if (harvest) ++used;
    }
    int today() { return day.toString().equals(date) ? today : 0; }
    int used() { return used; }
}
