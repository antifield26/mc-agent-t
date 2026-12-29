package mcagent;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.time.OffsetDateTime;
import java.util.Arrays;
import java.util.List;

public final class FarmWindowTest {
    private static final FarmWindow POLICY = new FarmWindow(List.of(9, 13, 17, 21), 15, 20, true);
    static long time(String local) {
        return OffsetDateTime.parse(local + "+08:00").toInstant().toEpochMilli();
    }
    static void invalid(List<Integer> hours, int minute, int duration) {
        try {
            new FarmWindow(hours, minute, duration, false);
            throw new AssertionError("invalid schedule accepted");
        } catch (IllegalArgumentException expected) {}
    }
    public static void main(String[] args) throws Exception {
        if (args.length == 1 && args[0].equals("--compare")) {
            var in = new BufferedReader(new InputStreamReader(System.in));
            String line;
            while ((line = in.readLine()) != null) {
                var values = line.split(" ");
                var hours = Arrays.stream(values[0].split(",")).map(Integer::valueOf).toList();
                var rule = new FarmWindow(hours, Integer.parseInt(values[1]), Integer.parseInt(values[2]), true);
                long previous = Long.parseLong(values[4]);
                var last = previous == 0 ? null : new FarmWindow.Stamp(previous, Integer.parseInt(values[5]));
                var attempt = rule.attempt(Long.parseLong(values[3]), last);
                System.out.println(attempt == null ? "-" :
                    attempt.start() + " " + attempt.count() + " " + rule.end(attempt));
            }
            return;
        }
        assert !POLICY.allowCanopy();
        assert new FarmWindow(List.of(9), 15, 20, true, null, null, null, null, true).allowCanopy();
        assert !POLICY.allowWatch() && !POLICY.allowRetreat() && !POLICY.allowPair();
        var retreatOnly = new FarmWindow(List.of(9), 15, 20, true, true, null);
        var watchOnly = new FarmWindow(List.of(9), 15, 20, true, null, true);
        assert !retreatOnly.allowWatch() && retreatOnly.allowRetreat();
        assert watchOnly.allowWatch() && !watchOnly.allowRetreat();
        assert !new FarmWindow(List.of(9), 15, 20, false, true, false).allowWatch();
        assert !retreatOnly.equals(new FarmWindow(List.of(9), 15, 20, true, true, true));
        var pair = new FarmWindow(List.of(9), 15, 20, true, null, true, true);
        var disabled = new FarmWindow(List.of(9), 15, 20, true, null, true, false);
        assert pair.allowPair() && pair.allowWatch() && !pair.allowRetreat();
        assert !disabled.allowPair() && disabled.allowWatch();
        assert watchOnly.phantomPair() == null && !watchOnly.allowPair();
        assert !pair.equals(watchOnly) && !pair.equals(disabled) && !watchOnly.equals(disabled);
        for (Boolean watch : new Boolean[] {null, false}) {
            try {
                new FarmWindow(List.of(9), 15, 20, true, true, watch, true);
                throw new AssertionError("paired observation without watch permission accepted");
            } catch (IllegalArgumentException expected) {}
        }
        invalid(List.of(), 10, 4);
        invalid(List.of(-1), 10, 4);
        invalid(List.of(24), 10, 4);
        invalid(List.of(9,9), 10, 4);
        invalid(List.of(12,0), 10, 4);
        invalid(List.of(9,10,11,12,13), 10, 4);
        invalid(List.of(9), -1, 1);
        invalid(List.of(9), 41, 20);
        invalid(List.of(9), 15, 0);
        invalid(List.of(9), 15, 21);
        invalid(List.of(9), Integer.MAX_VALUE, 20);
        long opening = time("2028-02-29T09:15:00");
        assert POLICY.attempt(opening - 1, null) == null;
        var first = POLICY.attempt(opening + 4999, null);
        var option = new FarmWindow(POLICY.hours(), 15, 20, true, null, true, true, true);
        var second = option.attempt(opening + 14400000L, first);
        assert !POLICY.canRecheck(first, second) && option.canRecheck(first, second);
        assert !option.canRecheck(null, second) && !option.canRecheck(second, first);
        assert !option.canRecheck(new FarmWindow.Stamp(opening - 60000, 1), second);
        assert !option.canRecheck(first, new FarmWindow.Stamp(second.start(), 1));
        assert !option.canRecheck(first, option.attempt(opening + 100800000L, first));
        assert option.canRecheck(first, option.attempt(opening + 86400000L, first));
        try {
            new FarmWindow(POLICY.hours(), 15, 20, true, null, false, null, true);
            throw new AssertionError("recheck without observation");
        } catch (IllegalArgumentException expected) {}
        assert first.count() == 1 && first.start() == opening && POLICY.end(first) == time("2028-02-29T09:35:00");
        assert POLICY.attempt(opening + 5000, null) == null;
        assert POLICY.attempt(opening, first) == null;
        assert new FarmWindow(List.of(9), 36, 2, false).attempt(time("2028-02-29T09:36:00"), first) == null;
        var last = first;
        for (int i = 1; i < 4; i++) {
            last = POLICY.attempt(opening + i * 14400000L, last);
            assert last.count() == i + 1;
        }
        assert POLICY.attempt(opening, last) == null;
        assert new FarmWindow(List.of(0, 1, 2, 23), 0, 20, true).attempt(time("2028-02-29T23:00:00"), last) == null;
        assert POLICY.attempt(opening + 86400000L, last).count() == 1;
        var night = new FarmWindow(List.of(0,23), 40, 20, false);
        var dec = night.attempt(time("2026-12-31T23:40:00"), null);
        assert night.end(dec) == time("2027-01-01T00:00:00");
        assert night.attempt(time("2027-01-01T00:40:00"), dec).count() == 1;
        int eligible = 0;
        for (int i=0;i<86400;i++)
            if (POLICY.attempt(timeOfDay(opening,i), null) != null) eligible++;
        assert eligible == 20;
        System.out.println("Farm schedule, 86400 seconds, retries, daily cap and rollover passed");
    }
    static long timeOfDay(long opening,int i) { return opening + i * 1000L; }
}
