package mcagent;

import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;

// Rebuild allowance from immutable claims rather than periodically resetting
// a counter. An operator can raise a ceiling without erasing earlier debits.
final class BreadBudget {
    private static final ZoneId ZONE = ZoneId.of("Asia/Shanghai");
    static final int TARGET = 4;
    private final int floor;
    private final int daily;
    private final int total;
    final LocalDate day;
    private LocalDate lastDay;
    private int dayUsed;
    private int used;

    static LocalDate date(long time) {
        return Instant.ofEpochMilli(time).atZone(ZONE).toLocalDate();
    }

    static void validate(int floor, int daily, int total) {
        if (floor < 1 || floor > 1728 || daily < 1 || daily > 64 || total < daily || total > 4096)
            throw new IllegalArgumentException("Invalid bread limits");
    }

    BreadBudget(int floor, int daily, int total, long time) {
        validate(floor, daily, total);
        this.floor = floor;
        this.daily = daily;
        this.total = total;
        this.day = date(time);
    }

    void account(LocalDate date, int count, int expectedDay, int expectedTotal) {
        if (date.isAfter(day) || lastDay != null && date.isBefore(lastDay) || count < 1 || count > TARGET)
            throw new IllegalStateException("Unconfirmed claim date or quantity");
        int next = date.equals(lastDay) ? dayUsed + count : count;
        if (next != expectedDay || used + count != expectedTotal || expectedTotal > 4096)
            throw new IllegalStateException("Inconsistent claim sequence");
        dayUsed = next;
        used = expectedTotal;
        lastDay = date;
    }

    int used() { return used; }
    int today() { return day.equals(lastDay) ? dayUsed : 0; }
    int available(int stock, int held, int room) {
        if (stock < 0 || held < 0 || room < 0) return 0;
        return Math.max(0, Math.min(Math.min(TARGET - held, room),
            Math.min(stock - floor, Math.min(daily - today(), total - used))));
    }
}
