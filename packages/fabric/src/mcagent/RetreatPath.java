package mcagent;

import java.util.ArrayDeque;
import java.util.HashSet;
import java.util.List;
import java.util.function.Predicate;

/** A single, level escape. All times are elapsed milliseconds from the first warning. */
final class RetreatPath {
    static final int LIMIT = 12, DEADLINE = 15_000, HOLD = 4_000;
    static final double MIN = 7, WARNING = 9, ARRIVAL = 12, SAFE = 11;

    record Cell(int x, int y, int z) {}
    record Point(double x, double y, double z) {
        double distance(Cell c) { return distance(c.x + 0.5, c.y, c.z + 0.5); }
        double distance(double px, double py, double pz) {
            return Math.sqrt(square(x - px) + square(y - py) + square(z - pz));
        }
        private static double square(double d) { return d*d; }
    }

    private record Node(Cell cell, Node parent, int depth, double range) {}
    private static final int[][] SIDES = {{1,0}, {0,1}, {-1,0}, {0,-1}};

    // Each edge must improve the separation. No partial or diagonal path,
    // even if the first cell would already clear the warning radius.
    static List<Cell> plan(Cell start, double separation, Point enemy, Predicate<Cell> walkable) {
        if (!(separation >= MIN && separation <= WARNING) || !walkable.test(start)) return List.of();
        var seen = new HashSet<Cell>();
        var queue = new ArrayDeque<Node>();
        seen.add(start);
        queue.add(new Node(start, null, 0, Math.max(separation, enemy.distance(start))));
        Node best = null;
        while (!queue.isEmpty()) {
            Node n = queue.removeFirst();
            if (best != null && n.depth >= best.depth) break;
            if (n.depth == LIMIT) continue;
            for (var side : SIDES) {
                var c = new Cell(n.cell.x + side[0], start.y, n.cell.z + side[1]);
                double range = enemy.distance(c);
                if (!(range > n.range + 0.05) || !seen.add(c) || !walkable.test(c)) continue;
                var next = new Node(c, n, n.depth + 1, range);
                if (range >= ARRIVAL) {
                    if (best == null || range > best.range) best = next;
                } else queue.add(next);
            }
        }
        var path = new ArrayDeque<Cell>();
        for (var n = best; n != null; n = n.parent) path.addFirst(n.cell);
        return List.copyOf(path);
    }

    final List<Cell> cells;
    private int index;
    private long arrived = -1, elapsed = -1;
    private boolean clear;

    RetreatPath(List<Cell> cells) {
        if (cells.size() < 2 || cells.size() > LIMIT + 1) throw new IllegalArgumentException();
        this.cells = List.copyOf(cells);
    }

    int index() { return index; }
    boolean clear() { return clear; }
    String phase() { return clear ? "clear" : arrived < 0 ? "moving" : "checking"; }

    // Presence reads may also call this function between ticks. Re-reading an
    // observation cannot accrue distance or accelerate the quiet interval.
    boolean observe(Cell feet, double separation, long ms) {
        if (clear || ms < 0 || ms < elapsed || ms >= DEADLINE || !(separation >= MIN)) return false;
        elapsed = ms;
        if (!feet.equals(cells.get(index))) {
            if (index + 1 == cells.size() || !feet.equals(cells.get(index + 1))) return false;
            index++;
        }
        if (index + 1 == cells.size()) {
            if (separation < SAFE) return false;
            if (arrived < 0) arrived = ms;
            clear = ms - arrived >= HOLD;
        }
        return arrived >= 0 || ms < DEADLINE - HOLD;
    }
}
