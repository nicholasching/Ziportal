import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Issue } from './planner.js';
import { assert, covers, sorted, supports, targetKey, targetsFor } from './recipe.js';
import { matches, select } from './rules.js';
import type { Finding, Plan, Recipe, Review } from './types.js';

type Row = Record<string, unknown>;

export class Reviews {
  constructor(
    private db: DatabaseSync,
    private clock: () => number,
  ) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS policy_gaps (' +
        'id TEXT PRIMARY KEY, project_id TEXT NOT NULL, cause TEXT NOT NULL, state TEXT NOT NULL, ' +
        'detail TEXT NOT NULL, reservation TEXT, runner_ms INTEGER NOT NULL DEFAULT 0);' +
        "CREATE UNIQUE INDEX IF NOT EXISTS policy_open_gap ON policy_gaps(project_id,cause) WHERE state='open';" +
        'CREATE TABLE IF NOT EXISTS policy_gap_sources (' +
        'gap TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY(gap,snapshot));' +
        'CREATE TABLE IF NOT EXISTS policy_gap_paths (' +
        'gap TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY(gap,path));',
    );
  }

  private read(row: Row): Review {
    const item = JSON.parse(String(row.detail)) as Review;
    item.state = row.state as Review['state'];
    item.runnerMinutes = Number(row.runner_ms) / 60_000;
    item.snapshots = this.db
      .prepare('SELECT snapshot FROM policy_gap_sources WHERE gap=? ORDER BY rowid')
      .all(item.id)
      .map((r) => String(r.snapshot));
    item.fallbackCount = row.reservation === null ? 0 : 1;
    return item;
  }

  list(projectId: string, includeClosed = false): Review[] {
    return this.db
      .prepare('SELECT * FROM policy_gaps WHERE project_id=? AND (? OR state=?) ORDER BY rowid')
      .all(projectId, Number(includeClosed), 'open')
      .map((row) => this.read(row));
  }

  private findOrOpen(plan: Plan, issue: Issue): Row {
    const cause = JSON.stringify([
      issue.code === 'uncovered' ? 'mapping' : 'suite',
      issue.subsystem,
      targetKey(issue.target),
    ]);
    const existing = this.db
      .prepare("SELECT * FROM policy_gaps WHERE project_id=? AND cause=? AND state='open'")
      .get(plan.projectId, cause);
    const prior = existing ? (JSON.parse(String(existing.detail)) as Review) : undefined;
    const detail: Review = {
      id: prior?.id ?? randomUUID(),
      projectId: plan.projectId,
      subsystem: issue.subsystem,
      target: issue.target,
      reason: issue.reason,
      code: issue.code,
      ruleId: prior?.ruleId ?? issue.ruleId,
      paths: sorted([...(prior?.paths ?? []), ...issue.paths]).slice(0, 32),
      suggestions: issue.suggestions,
      snapshots: [],
      state: 'open',
      fallbackCount: 0,
      runnerMinutes: 0,
      createdAt: prior?.createdAt ?? plan.createdAt,
      updatedAt: plan.createdAt,
    };
    this.db
      .prepare(
        'INSERT INTO policy_gaps(id,project_id,cause,state,detail) VALUES (?,?,?,?,?) ' +
          'ON CONFLICT(id) DO UPDATE SET detail=excluded.detail',
      )
      .run(detail.id, plan.projectId, cause, detail.state, JSON.stringify(detail));
    this.db
      .prepare('INSERT OR IGNORE INTO policy_gap_sources(gap,snapshot) VALUES (?,?)')
      .run(detail.id, plan.snapshotId);
    // The UI shows bounded examples. Keep the entire set for repair validation.
    if (issue.code === 'uncovered') {
      this.db
        .prepare('INSERT OR IGNORE INTO policy_gap_paths(gap,path) SELECT ?,value FROM json_each(?)')
        .run(detail.id, JSON.stringify(issue.paths));
    }
    return this.db.prepare('SELECT * FROM policy_gaps WHERE id=?').get(detail.id)!;
  }

  /** Called inside the planning transaction. Reserve every cause of the broader run together or none. */
  assess(plan: Plan, issues: Issue[], spend: boolean): { reviews: Review[]; permitted: boolean } {
    const rows = issues.map((issue) => this.findOrOpen(plan, issue));
    const reservation = JSON.stringify([plan.version, plan.lineage, plan.snapshotId]);
    const permitted = rows.every((row) => row.reservation === null || row.reservation === reservation);
    if (plan.reserved && spend && permitted) {
      for (const row of rows) {
        this.db
          .prepare('UPDATE policy_gaps SET reservation=? WHERE id=? AND reservation IS NULL')
          .run(reservation, String(row.id));
        row.reservation = reservation;
      }
    }
    return { permitted, reviews: rows.map((row) => this.read(row)) };
  }

  charge(ids: string[], durationMs: number): void {
    // Split the cost among the causes. Summing review times must not count one job multiple times.
    ids.forEach((id, i) => {
      const share = Math.floor(durationMs / ids.length) + Number(i < durationMs % ids.length);
      this.db.prepare('UPDATE policy_gaps SET runner_ms=runner_ms+? WHERE id=?').run(share, id);
    });
  }

  private close(review: Review, state: 'resolved' | 'retired'): Review {
    review.state = state;
    review.updatedAt = this.clock();
    this.db
      .prepare('UPDATE policy_gaps SET state=?,detail=? WHERE id=?')
      .run(state, JSON.stringify(review), review.id);
    return review;
  }

  retire(projectId: string, reviewId: string): Review {
    const row = this.db
      .prepare("SELECT * FROM policy_gaps WHERE project_id=? AND id=? AND state='open'")
      .get(projectId, reviewId);
    assert(row, 'Unknown open review');
    return this.close(this.read(row), 'retired');
  }

  resolveRepairs(projectId: string, recipe: Recipe, warnings: Finding[]): void {
    const unavailable = new Set(warnings.filter((w) => w.code !== 'unreachable').map((w) => w.checkId));
    const suites = new Map(recipe.suites.map((s) => [s.id, s]));
    for (const review of this.list(projectId)) {
      const usable = (id: string) => {
        const suite = suites.get(id);
        return !!suite && !suite.manualOnly && !unavailable.has(id) && supports(suite, review.target);
      };
      const examples = recipe.examples.filter((example) =>
        targetsFor(recipe, example.targets).some(
          (target) => covers(target, review.target) || covers(review.target, target),
        ),
      );
      let repaired: boolean;
      if (review.code === 'uncovered') {
        const paths = new Set(review.paths);
        for (const row of this.db.prepare('SELECT path FROM policy_gap_paths WHERE gap=?').all(review.id)) {
          paths.add(String(row.path));
        }
        const tested = new Set<string>();
        for (const example of examples) {
          const relevant = example.paths.filter((path) => paths.has(path));
          if (!relevant.length) continue;
          const decision = select(recipe, relevant, (path) => example.css?.[path]);
          for (const [id, rules] of decision.matched) {
            if (usable(id) && example.expected.includes(id)) rules.forEach((rule) => tested.add(rule.ruleId));
          }
        }
        // A restricted visual exception alone cannot cover an unclassified edit.
        const rules = recipe.rules.filter((rule) => !rule.visualSelectors && tested.has(rule.id));
        repaired = [...paths].every((path) =>
          rules.some((rule) => rule.paths.some((pattern) => matches(pattern, path))),
        );
      } else {
        const id = review.suggestions[0];
        repaired = usable(id) && examples.some((example) => example.expected.includes(id));
      }
      if (repaired) this.close(review, 'resolved');
    }
  }
}
