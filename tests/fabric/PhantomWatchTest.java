package mcagent;

import mcagent.PhantomWatch.Sight;

public final class PhantomWatchTest {
    private static final long LOGIN = 1_800_000_000_000L;
    private static final String READY = Long.toString(LOGIN);
    private static final long MS = 1_000_000L;
    private static PhantomWatch start() {
        return new PhantomWatch(LOGIN, 0, 64, 5);
    }

    private static void sample(PhantomWatch w, int millis, double squared) {
        assert w.observe(LOGIN + millis, millis * MS, squared, 5) == null;
    }

    private static PhantomWatch pair() {
        return new PhantomWatch(LOGIN, 0, new Sight(81, 5), new Sight(144, 8));
    }

    private static void visibility() {
        var near = new Sight(64, 5);
        var far = new Sight(144, 8);
        try {
            new PhantomWatch(LOGIN, 0, near, far, true);
            throw new AssertionError("blind pair accepted");
        } catch (IllegalArgumentException expected) {}
        assert "watchOccluded".equals(start().observe(LOGIN, 0, near, null, READY, false));
        assert "watchOccluded".equals(pair().observe(LOGIN, 0, new Sight(81, 5), far, READY, false));
        for (int i = 0; i < 8; i++) {
            var w = new PhantomWatch(LOGIN, 0, near, null, true);
            for (int ms : new int[]{0, 1000, 2000}) {
                assert w.observe(LOGIN + ms, ms * MS, near, null, READY, false) == null;
                assert w.phase().equals("occluded") && !w.allows(LOGIN + ms);
            }
            switch (i) {
                case 0, 1 -> {
                    var result = w.observe(LOGIN + (i == 0 ? 3000 : 2999),
                        (i == 0 ? 2999 : 3000) * MS, far, null, READY, true);
                    assert "watchOccluded".equals(result);
                    assert w.observe(LOGIN + 3001, 3001 * MS, far, null, READY, true).equals(result);
                }
                case 2 -> {
                    assert w.observe(LOGIN + 2100, 2100 * MS, near, null, null, true) == null;
                    assert "watchOccluded".equals(w.observe(LOGIN + 2200, 2200 * MS, near, null, READY, false));
                }
                case 3 -> {
                    assert w.observe(LOGIN + 2999, 2999 * MS, far, null, READY, true) == null;
                    for (int ms : new int[]{3900, 4900, 5900, 6898, 6998}) {
                        assert w.observe(LOGIN + ms, ms * MS, far, null, READY, true) == null;
                        assert w.phase().equals("checking") && !w.clear();
                    }
                    assert w.observe(LOGIN + 6999, 6999 * MS, far, null, READY, true) == null && w.clear();
                }
                case 4 -> { assert "watchMissing".equals(w.observe(LOGIN + 2100, 2100 * MS, null, null, null, false)); }
                case 5 -> { assert "approaching".equals(w.observe(LOGIN + 2100, 2100 * MS, new Sight(63, 5), null, null, false)); }
                case 6 -> { assert "additional".equals(w.observe(LOGIN + 2100, 2100 * MS, near, far, null, false)); }
                case 7 -> { assert "approaching".equals(w.observe(LOGIN + 2100, 2100 * MS, new Sight(64, 4), null, null, false)); }
            }
        }
    }

    private static void pairedWatch() {
        visibility();
        var near = new Sight(64, 5);
        var far = new Sight(144, 8);
        assert far.eligibleSecond() && new Sight(289, 8).eligibleSecond();
        for (var bad : new Sight[] {near, new Sight(Math.nextDown(144d), 8),
                new Sight(Math.nextUp(289d), 8), new Sight(169, Math.nextDown(8d)),
                new Sight(Double.NaN, 9), new Sight(169, Double.POSITIVE_INFINITY)}) {
            assert !bad.eligibleSecond();
            try {
                new PhantomWatch(LOGIN, 0, near, bad);
                throw new AssertionError("invalid second phantom accepted");
            } catch (IllegalArgumentException expected) {}
        }
        assert "additional".equals(start().observe(LOGIN, 0, near, far, READY));
        assert "watchMissing".equals(pair().observe(LOGIN, 0, far, null, READY));
        assert "watchMissing".equals(pair().observe(LOGIN, 0, null, far, READY));
        assert "watchMissing".equals(pair().observe(LOGIN, 0, far, new Sight(1025, 8), READY));
        assert "watchMissing".equals(pair().observe(LOGIN, 0, far, new Sight(196, Double.NaN), READY));
        assert "watchStale".equals(pair().observe(LOGIN + 1001, 1001 * MS, far, far, READY));
        // A companion already at twelve cannot start the hold. Once bound,
        // it can recede beyond seventeen without switching the login mode.
        var w = pair();
        var outer = new Sight(1024, 8);
        for (int i = 1; i <= 5; i++) {
            assert w.observe(LOGIN + i * 1000, i * 1000 * MS, new Sight(100, 6), outer, READY) == null;
            assert w.phase().equals("watching");
        }
        for (int i = 6; i <= 9; i++) {
            assert w.observe(LOGIN + i * 1000, i * 1000 * MS, far, outer, READY) == null;
            assert w.phase().equals("checking");
        }
        assert w.observe(LOGIN + 10000, 10000 * MS, far, outer, null) == null && !w.clear();
        assert w.observe(LOGIN + 10000, 10000 * MS, far, outer, READY) == null && w.clear();
        assert !w.allows(LOGIN + 10000) && w.allows(LOGIN + 10001);
        // Either target can veto the release even on the acknowledging tick.
        var high = new Sight(196, 9);
        for (int i = 0; i < 4; i++) {
            w = pair();
            for (int s = 0; s < 4; s++)
                assert w.observe(LOGIN + s * 1000, s * 1000 * MS, far, high, null) == null;
            var a = i == 0 ? new Sight(143, 5) : i == 1 ? new Sight(144, 4.99) : far;
            var b = i == 2 ? new Sight(Math.nextDown(196d), 9) : i == 3 ? new Sight(196, 7.99) : high;
            assert "approaching".equals(w.observe(LOGIN + 4000, 4000 * MS, a, b, READY));
            assert "approaching".equals(w.observe(LOGIN + 4001, 4001 * MS, far, high, READY));
            assert !w.clear() && !w.allows(LOGIN + 4002);
        }
        w = pair();
        for (int i = 1; i <= 14; i++)
            assert w.observe(LOGIN + i * 1000, i * 1000 * MS, i < 11 ? new Sight(81, 5) : far, far, null) == null;
        assert "watchTimeout".equals(w.observe(LOGIN + 15000, 15000 * MS, far, far, READY));
        assert !w.clear();
    }

    public static void main(String[] args) {
        pairedWatch();
        assert PhantomWatch.eligible(64, 5);
        assert PhantomWatch.eligible(81, 5);
        assert !PhantomWatch.eligible(Math.nextDown(64d), 5);
        assert !PhantomWatch.eligible(Math.nextUp(81d), 5);
        assert !PhantomWatch.eligible(72, Math.nextDown(5d));
        assert !PhantomWatch.eligible(Double.NaN, 6);
        var w = start();
        assert w.phase().equals("watching") && !w.allows(LOGIN);
        sample(w, 1_000, Math.nextDown(144d));
        assert w.phase().equals("watching");
        sample(w, 2_000, 144);
        for (int i = 0; i < 200; ++i) sample(w, 2_000, 144);
        assert w.phase().equals("checking");
        for (int i = 3; i <= 5; ++i) sample(w, i * 1_000, 144);
        assert w.observe(LOGIN + 6_000, 6_000 * MS - 1, 144, 5, READY) == null;
        assert !w.clear() && !w.allows(LOGIN + 6_000);
        sample(w, 6_000, 144);
        assert w.phase().equals("checking") && !w.allows(LOGIN + 7_000);
        for (String wrong : new String[] {Long.toString(LOGIN - 1), READY + ".1", READY + "e0", ""}) {
            assert w.observe(LOGIN + 6_000, 6_000 * MS, 144, 5, wrong) == null;
            assert !w.clear();
        }
        assert w.observe(LOGIN + 6_000, 6_000 * MS, 144, 5, READY) == null;
        assert w.clear() && w.phase().equals("clear");
        assert !w.allows(LOGIN + 5_999) && !w.allows(LOGIN + 6_000);
        assert w.allows(LOGIN + 6_001);

        // The monotonic clock alone cannot grant a permit either.
        w = start();
        for (int i = 0; i <= 3; ++i) sample(w, i * 1_000, 144);
        assert w.observe(LOGIN + 3_999, 4_000 * MS, 144, 5, READY) == null;
        assert !w.clear();
        sample(w, 4_000, 144);
        assert !w.clear();
        assert w.observe(LOGIN + 4_000, 4_000 * MS, 144, 5, READY) == null;
        assert w.clear();

        // The server finishes its four seconds first, keeps tracking and
        // rejects even a valid acknowledgement if the target closes in.
        w = start();
        for (int i = 0; i <= 6; ++i) sample(w, i * 1_000, 169);
        assert w.phase().equals("checking") && !w.allows(LOGIN + 6_001);
        assert "approaching".equals(w.observe(LOGIN + 6_001, 6_001 * MS, 168, 5, READY));
        assert !w.clear();

        for (int i = 0; i < 2; ++i) {
            w = start();
            for (int s = 1; s <= 14; ++s) sample(w, s * 1_000, s < 11 ? 64 : 144);
            assert !w.clear();
            assert "watchTimeout".equals(w.observe(LOGIN + 15_000 - i, (14_999 + i) * MS, 144, 5, READY));
            assert !w.allows(LOGIN + 15_001);
        }
        w = start();
        for (int s = 1; s <= 10; ++s) sample(w, s * 1_000, 64);
        for (int s = 11; s <= 15; ++s) sample(w, s * 1_000 - 1, 144);
        assert !w.clear();
        assert w.observe(LOGIN + 14_999, 14_999 * MS, 144, 5, READY) == null;
        assert w.clear();

        w = start();
        sample(w, 400, 100);
        assert "approaching".equals(w.observe(LOGIN + 500, 500 * MS, Math.nextDown(100d), 5));
        assert "approaching".equals(w.observe(LOGIN + 600, 600 * MS, 144, 5));
        assert !w.allows(LOGIN + 10_000);
        assert "approaching".equals(start().observe(LOGIN, 0, 120, 4.99));
        assert "watchMissing".equals(start().observe(LOGIN, 0, Double.NaN, 6));
        assert "watchMissing".equals(start().observe(LOGIN, 0, 1025, 6));
        assert "watchStale".equals(start().observe(LOGIN + 1001, 1000 * MS, 90, 6));
        assert "watchStale".equals(start().observe(LOGIN + 1000, 1000 * MS + 1, 90, 6));
        assert "watchStale".equals(start().observe(LOGIN - 1, 0, 90, 6));
        assert "watchStale".equals(start().observe(LOGIN, -1, 90, 6));
        System.out.println("Phantom distance, approach, loss, dual clocks and stale permits passed for single and paired watches");
    }
}
