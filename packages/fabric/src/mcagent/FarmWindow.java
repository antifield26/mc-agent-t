package mcagent;

import java.time.Instant;
import java.time.ZoneId;
import java.util.List;

/** Only one login attempt per selected Beijing hour, up to four per day. */
record FarmWindow(List<Integer> hours, int minute, int duration, boolean requireSync,
                  Boolean retreat, Boolean phantomWatch) {
    private static final ZoneId ZONE = ZoneId.of("Asia/Shanghai");
    record Stamp(long start, int count) {
        Stamp {
            if (start <= 0 || start % 60000L != 0 || count < 1 || count > 4)
                throw new IllegalArgumentException("Invalid farm shift marker");
        }
    }
    // Keep absent options absent when round-tripping earlier attempt markers.
    FarmWindow(List<Integer> hours, int minute, int duration, boolean requireSync) {
        this(hours, minute, duration, requireSync, null, null);
    }
    boolean allowRetreat() { return Boolean.TRUE.equals(retreat); }
    boolean allowWatch() { return Boolean.TRUE.equals(phantomWatch); }
    FarmWindow {
        hours = List.copyOf(hours);
        if (hours.isEmpty() || hours.size() > 4 || minute < 0 || minute >= 60 || duration < 1 ||
            duration > 20 || minute + duration > 60)
            throw new IllegalArgumentException("Invalid farm schedule");
        int prior = -1;
        for (int h : hours) {
            if (h <= prior || h > 23) throw new IllegalArgumentException("Invalid farm hour");
            prior = h;
        }
    }
    Stamp attempt(long now, Stamp last) {
        var local = Instant.ofEpochMilli(now).atZone(ZONE);
        if (!hours.contains(local.getHour()) || local.getMinute() != minute || local.getSecond() >= 5)
            return null;
        long start = now - Math.floorMod(now, 60000L);
        if (last != null && last.start() / 3600000L >= start / 3600000L) return null;
        int n = last != null && Instant.ofEpochMilli(last.start()).atZone(ZONE).toLocalDate().equals(local.toLocalDate())
            ? last.count() + 1 : 1;
        return n > hours.size() ? null : new Stamp(start, n);
    }
    long end(Stamp stamp) {
        return stamp.start() + duration * 60000L;
    }
}
