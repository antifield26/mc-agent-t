package mcagent;

import java.time.Instant;

public final class GardenBudgetTest {
    private static void reject(Runnable action) {
        try {
            action.run();
            throw new AssertionError("Overdrawn or inconsistent garden history accepted");
        } catch (IllegalStateException expected) {}
    }
    public static void main(String[] args) {
        long start = Instant.parse("2026-02-28T15:59:59Z").toEpochMilli();
        long now = start + 4*86400000;
        var book = new GardenBudget(now);
        var first = BreadBudget.date(start).toString();
        book.account(start, first, 0, 0, false);
        assert book.used() == 0;
        for (int d = 0; d < 4; ++d) {
            long time = start + d*86400000;
            String day = BreadBudget.date(time).toString();
            int prior = d * 4;
            reject(() -> book.account(time, day, 1, prior, true));
            for (int n = 0; n < 4; ++n)
                book.account(time + n, day, n, prior + n, true);
            assert book.today() == 0 && book.used() == prior + 4;
            reject(() -> book.account(time + 4, day, 4, prior+4, true));
        }
        reject(() -> book.account(now, book.day.toString(), 0, 16, true));
        reject(() -> book.account(now, book.day.toString(), 0, 16, false));
        var edge = new GardenBudget(start+1000);
        edge.account(start, first, 0, 0, true);
        assert edge.today() == 0 && edge.used() == 1;
        reject(() -> edge.account(start+1000, first, 1, 1, true));
        reject(() -> edge.account(start+1000, edge.day.toString(), 0, 0, true));
        edge.account(start+1000, edge.day.toString(), 0, 1, true);
        assert edge.today() == 1 && edge.used() == 2;
        reject(() -> edge.account(start, first, 0, 2, true));
        reject(() -> edge.account(start+1001, edge.day.toString(), 1, 2, true));
        System.out.println("Garden budget verified across midnight, four days, 16 harvests and invalid quotes");
    }
}
