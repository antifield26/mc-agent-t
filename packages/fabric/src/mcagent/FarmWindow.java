package mcagent;

import java.time.Instant;
import java.time.ZoneId;
import java.util.List;

/** Only one login attempt per selected Beijing hour, up to four per day. */
record FarmWindow(List<Integer> hours, int minute, int duration, boolean requireSync,
                  Boolean retreat, Boolean phantomWatch, Boolean phantomPair, Boolean phantomRecheck, Boolean canopyWait) {
    private static final ZoneId ZONE = ZoneId.of("Asia/Shanghai");
    record Stamp(long start, int count) {
        Stamp {
            if (start <= 0 || start % 60000L != 0 || count < 1 || count > 4)
                throw new IllegalArgumentException("Invalid farm shift marker");
        }
    }
    // Keep absent options absent when round-tripping earlier attempt markers.
    FarmWindow(List<Integer> hours, int minute, int duration, boolean requireSync) {
        this(hours, minute, duration, requireSync, null, null, null, null);
    }
    FarmWindow(List<Integer> hours, int minute, int duration, boolean requireSync,
               Boolean retreat, Boolean phantomWatch) {
        this(hours, minute, duration, requireSync, retreat, phantomWatch, null, null);
    }
    FarmWindow(List<Integer> hours, int minute, int duration, boolean requireSync,
               Boolean retreat, Boolean phantomWatch, Boolean phantomPair) {
        this(hours, minute, duration, requireSync, retreat, phantomWatch, phantomPair, null);
    }
    FarmWindow(List<Integer> hours, int minute, int duration, boolean requireSync,
               Boolean retreat, Boolean phantomWatch, Boolean phantomPair, Boolean phantomRecheck) {
        this(hours, minute, duration, requireSync, retreat, phantomWatch, phantomPair, phantomRecheck, null);
    }
    boolean allowCanopy() { return Boolean.TRUE.equals(canopyWait); }
    boolean allowRetreat() { return Boolean.TRUE.equals(retreat); }
    boolean allowWatch() { return Boolean.TRUE.equals(phantomWatch); }
    boolean allowPair() { return Boolean.TRUE.equals(phantomPair); }
    boolean allowRecheck() { return Boolean.TRUE.equals(phantomRecheck); }
    boolean canRecheck(Stamp prior, Stamp next) {
        return allowRecheck() && prior != null && next.start() > prior.start() &&
            next.start() - prior.start() <= 86_400_000L && attempt(prior.start(), null) != null &&
            prior.count() <= hours.size() && next.equals(attempt(next.start(), prior));
    }
    FarmWindow {
        hours = List.copyOf(hours);
        if ((Boolean.TRUE.equals(phantomPair) || Boolean.TRUE.equals(phantomRecheck)) && !Boolean.TRUE.equals(phantomWatch))
            throw new IllegalArgumentException("Extended observation requires phantomWatch");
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
